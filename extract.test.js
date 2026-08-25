const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { after, describe, it } = require('node:test');
const { exiftool } = require('exiftool-vendored');
const sharp = require('sharp');

const {
  DEFAULT_1900_UTC_MS,
  applyFrameOffset,
  buildExifTags,
  buildTimelineJobs,
  collectPanoramaxCsvRows,
  cropTopLeftIfNeeded,
  frameIndexFromVideoTime,
  inferSampleInterval,
  jpegBasenameForJob,
  panoramaxCsvRowFromJob,
  rotateJpegIfNeeded,
  transformJpeg,
  writeGpsExif,
} = require('./extract');

const { parsePanoramaxCsv } = require('./tools/panoramax-csv');

function rmcAt(utcMs, lat = 35.0, lon = 139.0) {
  return {
    utcMs,
    latDec: lat,
    lonDec: lon,
    course: 90,
    speedKnots: 10,
  };
}

describe('extract helper exports', () => {
  it('keeps legacy image transform helpers loadable', () => {
    assert.strictEqual(typeof cropTopLeftIfNeeded, 'function');
    assert.strictEqual(typeof rotateJpegIfNeeded, 'function');
    assert.strictEqual(typeof transformJpeg, 'function');
  });
});

describe('inferSampleInterval', () => {
  it('uses fallback when fewer than 2 points', () => {
    assert.strictEqual(inferSampleInterval([], 1), 1);
    assert.strictEqual(inferSampleInterval([rmcAt(0)], 2), 2);
  });

  it('infers 1s when ≥80% deltas agree', () => {
    const t0 = Date.UTC(2026, 3, 3, 1, 35, 46);
    const list = [];
    for (let i = 0; i < 10; i++) {
      list.push(rmcAt(t0 + i * 1000));
    }
    assert.strictEqual(inferSampleInterval(list, 3), 1);
  });

  it('falls back when deltas disagree', () => {
    const t0 = Date.UTC(2026, 3, 3, 1, 35, 46);
    const list = [
      rmcAt(t0),
      rmcAt(t0 + 1000),
      rmcAt(t0 + 1000 + 2000),
      rmcAt(t0 + 1000 + 2000 + 5000),
    ];
    assert.strictEqual(inferSampleInterval(list, 1), 1);
  });
});

describe('buildTimelineJobs', () => {
  const t0 = Date.UTC(2026, 3, 3, 1, 35, 46);

  it('optional fills GPS gaps with continued times and restores GPS', () => {
    // t=0,1,2 have GPS; gap at 3,4; GPS back at 5. duration 6s → slots 0..5
    const rmcList = [
      rmcAt(t0 + 0 * 1000, 35.0, 139.0),
      rmcAt(t0 + 1 * 1000, 35.01, 139.01),
      rmcAt(t0 + 2 * 1000, 35.02, 139.02),
      rmcAt(t0 + 5 * 1000, 35.05, 139.05),
    ];
    const { jobs, stats } = buildTimelineJobs({
      durationSec: 6,
      intervalSec: 1,
      rmcList,
      policy: 'optional',
      fps: 15,
      maxFrame: 15 * 6,
      frameOffset: 0,
    });

    assert.strictEqual(jobs.length, 6);
    assert.strictEqual(stats.withGps, 4);
    assert.strictEqual(stats.withoutGps, 2);

    assert.strictEqual(jobs[0].timeSource, 'nmea');
    assert.ok(jobs[0].gps);
    assert.strictEqual(jobs[2].timeSource, 'nmea');

    assert.strictEqual(jobs[3].timeSource, 'continued');
    assert.strictEqual(jobs[3].gps, null);
    assert.strictEqual(jobs[3].utcMs, jobs[2].utcMs + 1000);

    assert.strictEqual(jobs[4].timeSource, 'continued');
    assert.strictEqual(jobs[4].gps, null);
    assert.strictEqual(jobs[4].utcMs, jobs[3].utcMs + 1000);
    assert.notStrictEqual(jobs[4].utcMs, jobs[3].utcMs);

    assert.strictEqual(jobs[5].timeSource, 'nmea');
    assert.ok(jobs[5].gps);
    assert.strictEqual(jobs[5].gps.latDec, 35.05);
  });

  it('missing only emits gap slots', () => {
    const rmcList = [
      rmcAt(t0 + 0 * 1000),
      rmcAt(t0 + 1 * 1000),
      rmcAt(t0 + 2 * 1000),
      rmcAt(t0 + 5 * 1000),
    ];
    const { jobs, stats } = buildTimelineJobs({
      durationSec: 6,
      intervalSec: 1,
      rmcList,
      policy: 'missing',
      fps: 15,
      maxFrame: 90,
      frameOffset: 0,
    });

    assert.strictEqual(jobs.length, 2);
    assert.strictEqual(stats.withGps, 0);
    assert.strictEqual(stats.withoutGps, 2);
    assert.ok(jobs.every((j) => j.gps == null));
    assert.ok(jobs.every((j) => j.timeSource === 'continued'));
    assert.strictEqual(jobs[1].utcMs, jobs[0].utcMs + 1000);
  });

  it('no NMEA uses 1900 timeline for optional', () => {
    const { jobs, stats } = buildTimelineJobs({
      durationSec: 3,
      intervalSec: 1,
      rmcList: [],
      policy: 'optional',
      fps: 15,
      maxFrame: 100,
      frameOffset: 0,
    });

    assert.strictEqual(jobs.length, 3);
    assert.strictEqual(stats.withGps, 0);
    assert.strictEqual(stats.withoutGps, 3);
    assert.strictEqual(jobs[0].utcMs, DEFAULT_1900_UTC_MS);
    assert.strictEqual(jobs[1].utcMs, DEFAULT_1900_UTC_MS + 1000);
    assert.strictEqual(jobs[2].utcMs, DEFAULT_1900_UTC_MS + 2000);
    assert.ok(jobs.every((j) => j.timeSource === 'default-1900'));
    assert.ok(jobs.every((j) => j.gps == null));
  });

  it('gps-offset shifts only EXIF GPS source, not capture time', () => {
    const rmcList = [
      rmcAt(t0 + 0 * 1000, 35.0, 139.0),
      rmcAt(t0 + 1 * 1000, 35.01, 139.01),
      rmcAt(t0 + 2 * 1000, 35.02, 139.02),
    ];
    const { jobs, stats } = buildTimelineJobs({
      durationSec: 2,
      intervalSec: 1,
      rmcList,
      gpsOffset: 1,
      policy: 'optional',
      fps: 15,
      maxFrame: 90,
      frameOffset: 0,
    });

    assert.strictEqual(jobs.length, 2);
    assert.strictEqual(stats.withGps, 2);
    assert.strictEqual(jobs[0].utcMs, t0);
    assert.strictEqual(jobs[0].gps.latDec, 35.01);
    assert.strictEqual(jobs[1].utcMs, t0 + 1000);
    assert.strictEqual(jobs[1].gps.latDec, 35.02);
  });

  it('missing does not emit GPS anchor slots when gps-offset is out of range', () => {
    const warnings = [];
    const { jobs, stats } = buildTimelineJobs({
      durationSec: 1,
      intervalSec: 1,
      rmcList: [rmcAt(t0)],
      gpsOffset: 1,
      policy: 'missing',
      fps: 15,
      maxFrame: 90,
      frameOffset: 0,
      onWarn: (m) => warnings.push(m),
    });

    assert.strictEqual(jobs.length, 0);
    assert.strictEqual(stats.skippedGpsOffset, 1);
    assert.ok(warnings.some((m) => m.includes('gps-offset')));
  });

  it('applies frame-offset and skips over-max frames', () => {
    const warnings = [];
    const { jobs, stats } = buildTimelineJobs({
      durationSec: 2,
      intervalSec: 1,
      rmcList: [],
      policy: 'optional',
      fps: 15,
      maxFrame: 10,
      frameOffset: 20,
      onWarn: (m) => warnings.push(m),
    });
    assert.strictEqual(jobs.length, 0);
    assert.ok(stats.skippedOverMax >= 1);
    assert.ok(warnings.length >= 1);
  });
});

describe('buildExifTags without GPS', () => {
  it('omits all GPS fields when lat/lon missing', () => {
    const tags = buildExifTags({
      utcMs: DEFAULT_1900_UTC_MS,
      offsetMinutes: 9 * 60,
    });
    const gpsKeys = Object.keys(tags).filter((k) => /GPS/i.test(k));
    assert.deepStrictEqual(gpsKeys, []);
    assert.ok(tags.DateTimeOriginal);
    assert.ok(tags.Software);
  });

  it('includes GPS fields when lat/lon present', () => {
    const tags = buildExifTags({
      latDec: 35.1,
      lonDec: 139.2,
      utcMs: Date.UTC(2026, 3, 3, 1, 35, 46),
      course: 45,
      speedKmh: 18.52,
      offsetMinutes: 9 * 60,
    });
    assert.ok(tags.GPSLatitude != null);
    assert.ok(tags.GPSLongitude != null);
    assert.strictEqual(tags.GPSLatitudeRef, 'N');
    assert.strictEqual(tags.GPSLongitudeRef, 'E');
  });

  it('keeps signed latitude/longitude for S/W hemispheres', () => {
    const southEast = buildExifTags({
      latDec: -43.516,
      lonDec: 172.626,
      utcMs: Date.UTC(2026, 7, 16, 21, 48, 13),
      offsetMinutes: 12 * 60,
    });
    assert.strictEqual(southEast.GPSLatitude, -43.516);
    assert.strictEqual(southEast.GPSLongitude, 172.626);
    assert.strictEqual(southEast.GPSLatitudeRef, 'S');
    assert.strictEqual(southEast.GPSLongitudeRef, 'E');

    const northWest = buildExifTags({
      latDec: 43.516,
      lonDec: -172.626,
      utcMs: Date.UTC(2026, 7, 16, 21, 48, 13),
      offsetMinutes: -12 * 60,
    });
    assert.strictEqual(northWest.GPSLatitude, 43.516);
    assert.strictEqual(northWest.GPSLongitude, -172.626);
    assert.strictEqual(northWest.GPSLatitudeRef, 'N');
    assert.strictEqual(northWest.GPSLongitudeRef, 'W');
  });
});

describe('writeGpsExif JPEG round-trip', () => {
  after(async () => {
    await exiftool.end();
  });

  async function writeAndReadGps(latDec, lonDec) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mio-exif-rt-'));
    const jpegPath = path.join(dir, 'frame.jpg');
    try {
      await sharp({
        create: {
          width: 16,
          height: 16,
          channels: 3,
          background: { r: 0, g: 0, b: 0 },
        },
      })
        .jpeg()
        .toFile(jpegPath);

      await writeGpsExif(jpegPath, {
        latDec,
        lonDec,
        utcMs: Date.UTC(2026, 7, 16, 21, 48, 13),
        course: 295.09,
        offsetMinutes: 12 * 60,
      });

      return await exiftool.read(jpegPath, {
        readArgs: ['-n', '-GPSLatitude', '-GPSLongitude', '-GPSLatitudeRef', '-GPSLongitudeRef'],
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it('round-trips south latitude / east longitude', async () => {
    const tags = await writeAndReadGps(-43.516, 172.626);
    assert.ok(tags.GPSLatitude < 0, `expected south lat, got ${tags.GPSLatitude}`);
    assert.ok(tags.GPSLongitude > 0, `expected east lon, got ${tags.GPSLongitude}`);
    assert.ok(Math.abs(tags.GPSLatitude - -43.516) < 1e-4);
    assert.ok(Math.abs(tags.GPSLongitude - 172.626) < 1e-4);
    assert.strictEqual(tags.GPSLatitudeRef, 'S');
    assert.strictEqual(tags.GPSLongitudeRef, 'E');
  });

  it('round-trips north latitude / west longitude', async () => {
    const tags = await writeAndReadGps(43.516, -172.626);
    assert.ok(tags.GPSLatitude > 0, `expected north lat, got ${tags.GPSLatitude}`);
    assert.ok(tags.GPSLongitude < 0, `expected west lon, got ${tags.GPSLongitude}`);
    assert.ok(Math.abs(tags.GPSLatitude - 43.516) < 1e-4);
    assert.ok(Math.abs(tags.GPSLongitude - -172.626) < 1e-4);
    assert.strictEqual(tags.GPSLatitudeRef, 'N');
    assert.strictEqual(tags.GPSLongitudeRef, 'W');
  });
});

describe('frame helpers still work', () => {
  it('integer fps uses first frame of calendar second', () => {
    assert.strictEqual(frameIndexFromVideoTime(2.9, 15), 30);
    assert.strictEqual(applyFrameOffset(30, 7), 37);
  });
});

describe('batch CLI validation', () => {
  it('rejects invalid gps-policy before running extraction', () => {
    const script = path.join(__dirname, 'batch-extract.js');
    const result = spawnSync(process.execPath, [script, '--gps-policy', 'nope'], {
      cwd: __dirname,
      encoding: 'utf8',
    });

    assert.notStrictEqual(result.status, 0);
    assert.match(result.stderr, /--gps-policy 須為 require\|optional\|missing/);
  });

  it('forwards --panoramax-csv-only in dry-run command line', () => {
    const script = path.join(__dirname, 'batch-extract.js');
    const videoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mio-batch-v-'));
    const nmeaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mio-batch-n-'));
    try {
      fs.writeFileSync(path.join(videoDir, 'DEMO.mp4'), 'x');
      fs.writeFileSync(path.join(nmeaDir, 'DEMO.nmea'), '$GNRMC,000000.000,V,,,,,,,,,,,\n');
      const result = spawnSync(
        process.execPath,
        [
          script,
          '--video',
          videoDir,
          '--nmea',
          nmeaDir,
          '--dry-run',
          '--panoramax-csv-only',
          '--offset',
          '+12:00',
        ],
        { cwd: __dirname, encoding: 'utf8' }
      );
      assert.strictEqual(result.status, 0, result.stderr);
      assert.match(result.stdout, /--panoramax-csv-only/);
    } finally {
      fs.rmSync(videoDir, { recursive: true, force: true });
      fs.rmSync(nmeaDir, { recursive: true, force: true });
    }
  });
});

describe('panoramax csv rows from jobs', () => {
  it('matches f00157 example for UTC 06:06:32 +12:00', () => {
    const utcMs = Date.UTC(2026, 7, 14, 6, 6, 32);
    const offsetMinutes = 12 * 60;
    const job = {
      frameIndex: 157,
      utcMs,
      timeSource: 'nmea',
    };
    const row = panoramaxCsvRowFromJob(job, offsetMinutes);
    assert.deepStrictEqual(row, {
      file: '2026-08-14T18-06-32+1200_f00157.jpg',
      capture_time: '2026-08-14T18:06:32+12:00',
    });
    assert.strictEqual(
      jpegBasenameForJob(utcMs, offsetMinutes, 157),
      '2026-08-14T18-06-32+1200_f00157.jpg'
    );
  });

  it('skips default-1900 timeline rows', () => {
    const rows = collectPanoramaxCsvRows(
      [
        {
          frameIndex: 0,
          utcMs: DEFAULT_1900_UTC_MS,
          timeSource: 'default-1900',
        },
        {
          frameIndex: 15,
          utcMs: Date.UTC(2026, 7, 14, 6, 6, 32),
          timeSource: 'nmea',
        },
      ],
      12 * 60
    );
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].file, '2026-08-14T18-06-32+1200_f00015.jpg');
  });
});

describe('panoramax-csv-only CLI', () => {
  it('rejects calibrate flags', () => {
    const script = path.join(__dirname, 'extract.js');
    const result = spawnSync(
      process.execPath,
      [
        script,
        '--video',
        'dummy.mp4',
        '--nmea',
        'dummy.nmea',
        '--panoramax-csv-only',
        '--sample-duration',
        '5',
      ],
      { cwd: __dirname, encoding: 'utf8' }
    );
    assert.notStrictEqual(result.status, 0);
    assert.match(result.stderr, /--panoramax-csv-only 不可與校正參數/);
  });

  it('writes csv without creating jpeg when sample video exists', (t) => {
    const video = path.join(__dirname, 'MIO', 'F', 'EMER260816-094812F.mp4');
    const nmea = path.join(__dirname, 'MIO', 'NMEA', 'EMER260816-094812F.NMEA');
    if (!fs.existsSync(video) || !fs.existsSync(nmea)) {
      t.skip('sample EMER260816-094812F not present');
    }
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mio-csv-only-'));
    try {
      const before = new Set(fs.readdirSync(outDir));
      const result = spawnSync(
        process.execPath,
        [
          path.join(__dirname, 'extract.js'),
          '--video',
          video,
          '--nmea',
          nmea,
          '--out',
          outDir,
          '--offset',
          '+12:00',
          '--panoramax-csv-only',
        ],
        { cwd: __dirname, encoding: 'utf8' }
      );
      assert.strictEqual(result.status, 0, result.stderr + result.stdout);
      const after = fs.readdirSync(outDir);
      assert.ok(after.includes('panoramax.csv'));
      assert.ok(
        after.every((name) => name === 'panoramax.csv' || before.has(name)),
        `unexpected new files: ${after.join(',')}`
      );
      const rows = parsePanoramaxCsv(
        fs.readFileSync(path.join(outDir, 'panoramax.csv'), 'utf8')
      );
      assert.ok(rows.length > 0);
      assert.match(rows[0].file, /\.jpg$/);
      assert.match(rows[0].capture_time, /^\d{4}-\d{2}-\d{2}T.+\+\d{2}:\d{2}$/);
      assert.ok(!after.some((n) => n.endsWith('.jpg')));
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });
});
