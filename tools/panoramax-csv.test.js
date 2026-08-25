const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { describe, it } = require('node:test');

const {
  CSV_HEADER,
  PANORAMAX_CSV_FILENAME,
  buildPanoramaxCsvText,
  formatCaptureTimeRfc3339,
  formatOffsetRfc3339,
  parsePanoramaxCsv,
  writePanoramaxCsv,
} = require('./panoramax-csv');

describe('formatCaptureTimeRfc3339', () => {
  it('maps UTC 06:06:32 +12:00 to local RFC 3339', () => {
    const utcMs = Date.UTC(2026, 7, 14, 6, 6, 32);
    assert.strictEqual(
      formatCaptureTimeRfc3339(utcMs, 12 * 60),
      '2026-08-14T18:06:32+12:00'
    );
  });

  it('handles day rollover and negative offsets', () => {
    const utcMs = Date.UTC(2026, 7, 14, 2, 30, 0);
    assert.strictEqual(
      formatCaptureTimeRfc3339(utcMs, -5 * 60),
      '2026-08-13T21:30:00-05:00'
    );
  });

  it('keeps fractional seconds when utcMs has non-zero ms', () => {
    const utcMs = Date.UTC(2026, 7, 14, 6, 6, 32, 250);
    assert.strictEqual(
      formatCaptureTimeRfc3339(utcMs, 12 * 60),
      '2026-08-14T18:06:32.250+12:00'
    );
  });

  it('returns null for invalid inputs', () => {
    assert.strictEqual(formatCaptureTimeRfc3339(NaN, 0), null);
    assert.strictEqual(formatCaptureTimeRfc3339(0, NaN), null);
  });
});

describe('formatOffsetRfc3339', () => {
  it('formats +1200 minutes style offset as +12:00', () => {
    assert.strictEqual(formatOffsetRfc3339(12 * 60), '+12:00');
    assert.strictEqual(formatOffsetRfc3339(-(5 * 60 + 30)), '-05:30');
  });
});

describe('panoramax csv text', () => {
  it('uses header order, UTF-8 LF, and stable filename sort', () => {
    const text = buildPanoramaxCsvText([
      {
        file: '2026-08-14T18-06-33+1200_f00158.jpg',
        capture_time: '2026-08-14T18:06:33+12:00',
      },
      {
        file: '2026-08-14T18-06-32+1200_f00157.jpg',
        capture_time: '2026-08-14T18:06:32+12:00',
      },
    ]);
    assert.ok(text.startsWith(`${CSV_HEADER}\n`));
    assert.ok(text.endsWith('\n'));
    assert.ok(!text.includes('\r'));
    assert.ok(!text.startsWith('\uFEFF'));
    const lines = text.trimEnd().split('\n');
    assert.strictEqual(lines[0], CSV_HEADER);
    assert.strictEqual(
      lines[1],
      '2026-08-14T18-06-32+1200_f00157.jpg,2026-08-14T18:06:32+12:00'
    );
    assert.strictEqual(
      lines[2],
      '2026-08-14T18-06-33+1200_f00158.jpg,2026-08-14T18:06:33+12:00'
    );
  });

  it('writes header-only when no rows', () => {
    assert.strictEqual(buildPanoramaxCsvText([]), `${CSV_HEADER}\n`);
  });
});

describe('writePanoramaxCsv / parsePanoramaxCsv', () => {
  it('atomically writes and round-trips', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mio-pano-csv-'));
    try {
      const rows = [
        {
          file: '2026-08-14T18-06-32+1200_f00157.jpg',
          capture_time: '2026-08-14T18:06:32+12:00',
        },
      ];
      const written = writePanoramaxCsv(dir, rows);
      assert.strictEqual(written, path.join(dir, PANORAMAX_CSV_FILENAME));
      const parsed = parsePanoramaxCsv(fs.readFileSync(written, 'utf8'));
      assert.deepStrictEqual(parsed, rows);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects CSV whose header lacks file', () => {
    assert.throws(
      () => parsePanoramaxCsv('capture_time\n2026-08-14T18:06:32+12:00\n'),
      /缺少 file/
    );
  });

  it('surfaces write errors for invalid outDir', () => {
    assert.throws(() => writePanoramaxCsv('', []), /輸出目錄無效/);
  });
});
