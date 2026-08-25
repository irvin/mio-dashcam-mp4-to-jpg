#!/usr/bin/env node
/**
 * 依 NMEA 從 MP4 擷取 JPEG，並寫入 EXIF GPS（幀率由 ffprobe 偵測；整數 fps：取該曆秒**第一**幀；非整數 fps：floor(t×fps)）。
 * --gps-offset：同一擷取幀，GPS 改用軌跡上前／後第 N 筆 RMC（整數索引位移）。
 * --frame-offset：在算出的 frame_index 上加減整數幀（再 clamp ≥0）。
 * --rotate-deg：擷取後先以 sharp 順時針旋轉指定角度，再進行 --crop。
 * --crop：擷取後以 sharp 自左上角 (0,0) 裁出寬×高（一般／校正皆可用；校正時在疊字前裁切）。
 * 僅寫 EXIF／GPS；寫入時移除 **全部 XMP**（`-XMP:all=`），避免平台誤讀 XMP 時間。
 * 截圖：以 frame index 用 ffmpeg select 一次解碼（見 PLAN §3.1）。
 * 需 PATH 中有 ffmpeg、ffprobe。
 */

const fs = require('fs');
const path = require('path');
const {
  cropTopLeftIfNeeded,
  ffmpegQvToSharpQuality,
  rotateJpegIfNeeded,
  transformJpeg,
} = require('./tools/image-transform');
const {
  formatCaptureTimeRfc3339,
  writePanoramaxCsv,
} = require('./tools/panoramax-csv');
const { spawnSync } = require('child_process');
const { exiftool } = require('exiftool-vendored');

const pkg = require('./package.json');
/** EXIF Software：與 package.json 的 name、version 一致 */
const EXIF_SOFTWARE = `${pkg.name} ${pkg.version}`;

/** 疊字／校正用座標小數位數 */
const OVERLAY_GEO_DECIMALS = 8;

/**
 * 未指定 `--out` 時：`_out/<MP4 主檔名>/`（主檔名＝不含副檔名，例如 FILE260403-103546F）。
 */
function defaultOutDirFromVideo(videoPath) {
  if (!videoPath || typeof videoPath !== 'string') return null;
  const base = path.basename(videoPath, path.extname(videoPath));
  if (!base) return null;
  return path.join('_out', base);
}

function printHelp() {
  console.log(`
用法:
  node extract.js --video <檔.mp4> [--nmea <檔.nmea>] [選項]
  未指定 --out 時，輸出至 ./_out/<MP4主檔名>/

選項:
  --out <目錄>           輸出目錄（省略則 ./_out/<MP4主檔名>/）
  --gps-policy <mode>    require|optional|missing（預設 require）。require 須 --nmea；optional／missing 缺 NMEA 時仍輸出（時間自 1900-01-01 UTC）
  --sample-interval <秒> 缺 GPS 時時間軸間隔秒數（預設 1）。與校正用 --sample-step（RMC 索引間隔）不同
  --gps-offset <N>       整數；GPS 用「錨點 RMC 索引 ±N」（預設 0）。例：-1＝更早一筆 RMC
  --frame-offset <N|-N>  整數；在算出的 frame_index 上加 N 幀（預設 0）。正數寫 5，負數寫 -3。例：5 則 f15→f20
  --rotate-deg <deg>     擷取後先順時針旋轉指定角度，再裁切/疊字/寫 EXIF（預設 0）。例：--rotate-deg 2
  --crop <w>x<h>        擷取後自左上角 (0,0) 裁出寬 w、高 h（預設不裁）。例：--crop 2560x1355；超出圖面則裁至圖內並警告
  --crop-origin <x>x<y> 裁切起點；搭配 --crop 使用（預設 0x0）。例：--crop-origin 36x67
  --offset <±HH:MM>      當地時區（DateTimeOriginal 用），預設 +09:00
  --jpeg-quality <n>     MJPEG -q:v（1 最佳畫質，預設 1）
  --write-parallel <N>   擷取後寫檔（rename/crop/EXIF）平行數，整數 ≥1（預設 4）
  --gga-max-delta-ms <n> 與 GGA 合併最大時間差（預設 1000），超過則海拔／HDOP 略過
  --make <字串>          EXIF Make（選填）
  --model <字串>         EXIF Model（選填）
  --artist <字串>        EXIF Artist（選填）
  --sample-start <秒>    校正：只取 t_base≥此秒之 RMC（預設 0）
  --sample-duration <N>  校正：有設定時最多輸出 **N** 筆（整數≥1）；依 --sample-step 掃 RMC 索引，自 t_base≥--sample-start 起算。**未設定**且命令列有 --sample-step → 全片 RMC。**須 --nmea**（另疊字；EXIF 與一般模式相同）
  --sample-step <N>      校正：RMC **索引**間隔（整數 ≥1，預設 1）。例：N=2 → 第 0,2,4… 筆（1-based 即 1,3,5…）。**全片**時**須**出現在命令列
  --panoramax-csv-only   只產生 panoramax.csv（不抽圖／不改 JPEG）；不可與校正參數併用
  --strict               檔名／capture_time 無效時改為非零結束（預設僅警告）
  --help                 顯示此說明

說明:
  一般模式完成後會在輸出目錄寫入 panoramax.csv（file,capture_time；RFC 3339＋時區），供 Panoramax CLI 覆寫拍攝時間。校正模式不產生此檔。

範例:
  node extract.js --video ./FILE260403-103546F.mp4 --nmea ./FILE260403-103546F.NMEA --offset +09:00 --gps-offset -1
  node extract.js --video ./FILE260403-103546F.mp4 --gps-policy optional --sample-interval 1 --offset +09:00
  node extract.js --video ./FILE260403-103546F.mp4 --nmea ./FILE260403-103546F.NMEA --out ./_out/FILE260403-103546F --offset +12:00 --panoramax-csv-only
  node extract.js --video ./FILE260403-103546F.mp4 --nmea ./FILE260403-103546F.NMEA --out ./_out/FILE260403-103546F/calibrate --sample-duration 5 --sample-step 1 --offset +09:00 --frame-offset 7 --crop 2560x1355 --make Mio --model "MiVu 868W"
  node extract.js --video ./FILE260403-103546F.mp4 --nmea ./FILE260403-103546F.NMEA --out ./_out/FILE260403-103546F/sparse --sample-step 2 --offset +09:00
`);
}

const GPS_POLICIES = new Set(['require', 'optional', 'missing']);
/** 無 NMEA 時時間軸起點（UTC） */
const DEFAULT_1900_UTC_MS = Date.UTC(1900, 0, 1);

function parseArgs(argv) {
  const opts = {
    video: null,
    nmea: null,
    outDir: null,
    gpsPolicy: 'require',
    sampleInterval: 1,
    gpsOffset: 0,
    frameOffset: 0,
    rotateDeg: 0,
    /** @type {{ width: number; height: number } | null} */
    crop: null,
    jpegQuality: 1,
    writeParallel: 4,
    tzOffsetStr: '+09:00',
    ggaMaxDeltaMs: 1000,
    make: null,
    model: null,
    artist: null,
    sampleStart: 0,
    sampleDuration: null,
    sampleStep: 1,
    panoramaxCsvOnly: false,
    strict: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') {
      opts.help = true;
      continue;
    }
    if (a === '--panoramax-csv-only') {
      opts.panoramaxCsvOnly = true;
      continue;
    }
    if (a === '--strict') {
      opts.strict = true;
      continue;
    }
    if (a === '--video') opts.video = argv[++i];
    else if (a === '--nmea') opts.nmea = argv[++i];
    else if (a === '--out') opts.outDir = argv[++i];
    else if (a === '--gps-policy') {
      const v = String(argv[++i] ?? '')
        .trim()
        .toLowerCase();
      if (!GPS_POLICIES.has(v)) {
        console.error('--gps-policy 須為 require|optional|missing');
        process.exit(1);
      }
      opts.gpsPolicy = v;
    } else if (a === '--sample-interval') {
      const v = parseFloat(argv[++i]);
      if (!Number.isFinite(v) || v <= 0) {
        console.error('--sample-interval 須為正數（秒）');
        process.exit(1);
      }
      opts.sampleInterval = v;
    } else if (a === '--gps-offset') {
      const v = parseInt(argv[++i], 10);
      opts.gpsOffset = Number.isNaN(v) ? 0 : v;
    }
    else if (a === '--frame-offset') {
      const raw = String(argv[++i] ?? '').trim();
      const v = parseInt(raw, 10);
      opts.frameOffset = Number.isNaN(v) ? 0 : v;
    }
    else if (a === '--rotate-deg') {
      const raw = String(argv[++i] ?? '').trim();
      const v = parseFloat(raw);
      opts.rotateDeg = Number.isNaN(v) ? 0 : v;
    }
    else if (a === '--crop') {
      const raw = String(argv[++i] ?? '').trim();
      const m = raw.match(/^(\d+)\s*[xX]\s*(\d+)$/);
      if (!m) {
        console.error('--crop 須為 <寬>x<高> 正整數，例如 2560x1355');
        process.exit(1);
      }
      const cw = parseInt(m[1], 10);
      const ch = parseInt(m[2], 10);
      if (cw < 1 || ch < 1) {
        console.error('--crop 寬高須為正整數');
        process.exit(1);
      }
      opts.crop = {
        ...(opts.crop || {}),
        width: cw,
        height: ch,
      };
    }
    else if (a === '--crop-origin') {
      const raw = String(argv[++i] ?? '').trim();
      const m = raw.match(/^(\d+)\s*[xX,]\s*(\d+)$/);
      if (!m) {
        console.error('--crop-origin 須為 <x>x<y> 非負整數，例如 36x67');
        process.exit(1);
      }
      if (!opts.crop) opts.crop = {};
      opts.crop.left = parseInt(m[1], 10);
      opts.crop.top = parseInt(m[2], 10);
    }
    else if (a === '--jpeg-quality') opts.jpegQuality = parseInt(argv[++i], 10);
    else if (a === '--write-parallel') {
      const v = parseInt(argv[++i], 10);
      opts.writeParallel = Number.isNaN(v) ? 4 : Math.max(1, v);
    }
    else if (a === '--offset') opts.tzOffsetStr = argv[++i];
    else if (a === '--gga-max-delta-ms') opts.ggaMaxDeltaMs = parseInt(argv[++i], 10);
    else if (a === '--make') opts.make = argv[++i];
    else if (a === '--model') opts.model = argv[++i];
    else if (a === '--artist') opts.artist = argv[++i];
    else if (a === '--sample-start') opts.sampleStart = parseFloat(argv[++i]);
    else if (a === '--sample-duration') opts.sampleDuration = parseFloat(argv[++i]);
    else if (a === '--sample-step') {
      const v = parseInt(argv[++i], 10);
      opts.sampleStep = Number.isNaN(v) ? 1 : Math.max(1, v);
    }
    else {
      console.error('未知參數:', a);
      process.exit(1);
    }
  }
  return opts;
}

/** 解析 +09:00 / -05:30 → 相對 UTC 的分鐘數 */
function parseTzOffsetToMinutes(offsetStr) {
  const m = String(offsetStr).trim().match(/^([+-])(\d{1,2}):(\d{2})$/);
  if (!m) return 9 * 60;
  const sign = m[1] === '-' ? -1 : 1;
  const h = parseInt(m[2], 10);
  const min = parseInt(m[3], 10);
  return sign * (h * 60 + min);
}

/**
 * 影片時間 t（秒）→ 擷取幀 index（CFR）。
 * **整數 fps**（如 15）：令 s=⌊t⌋，取該曆秒**第一**幀，即 `s*fps`。
 * **非整數 fps**：維持 `⌊t*fps⌋`（與舊版一致，避免每秒幀數非整數時定義曖昧）。
 */
function frameIndexFromVideoTime(t, fps) {
  const f = Number(fps);
  if (!Number.isFinite(f) || f <= 0) return 0;
  if (!Number.isFinite(t)) return 0;
  const fInt = Math.round(f);
  if (Math.abs(f - fInt) < 1e-6 && fInt >= 1) {
    const s = Math.floor(t + 1e-9);
    const idx = s * fInt;
    return idx < 0 ? 0 : idx;
  }
  const legacy = Math.floor(t * f + 1e-9);
  return legacy < 0 ? 0 : legacy;
}

/**
 * 在 `frameIndexFromVideoTime` 結果上套用 `--frame-offset`（整數），再 clamp 至 ≥0。
 */
function applyFrameOffset(frameIndex, frameOffset) {
  let idx = frameIndex;
  if (frameOffset != null && Number.isFinite(frameOffset) && frameOffset !== 0) {
    idx += frameOffset;
  }
  if (idx < 0) idx = 0;
  return idx;
}

/**
 * 由連續有效 RMC 的 Δt 推算典型間隔；≥80% 落在同一值（容差 50ms）才採用，否則用 fallback。
 * @param {{ utcMs: number }[]} rmcList
 * @param {number} fallbackSec
 */
function inferSampleInterval(rmcList, fallbackSec) {
  const fallback =
    Number.isFinite(fallbackSec) && fallbackSec > 0 ? Number(fallbackSec) : 1;
  if (!Array.isArray(rmcList) || rmcList.length < 2) return fallback;
  const deltas = [];
  for (let i = 1; i < rmcList.length; i++) {
    const dt = (rmcList[i].utcMs - rmcList[i - 1].utcMs) / 1000;
    if (Number.isFinite(dt) && dt > 0) deltas.push(dt);
  }
  if (deltas.length === 0) return fallback;
  const TOL = 0.05;
  /** @type {Map<string, { value: number, count: number }>} */
  const buckets = new Map();
  for (const dt of deltas) {
    const rounded = Math.round(dt / TOL) * TOL;
    const key = rounded.toFixed(3);
    const prev = buckets.get(key);
    if (prev) prev.count += 1;
    else buckets.set(key, { value: rounded, count: 1 });
  }
  let best = null;
  for (const b of buckets.values()) {
    if (!best || b.count > best.count) best = b;
  }
  if (best && best.count / deltas.length >= 0.8 && best.value > 0) {
    return best.value;
  }
  return fallback;
}

/**
 * @param {{ utcMs: number }[]} rmcList
 * @param {number} targetUtcMs
 * @param {number} maxDeltaSec
 * @param {Set<number>} [usedIndices]
 */
function findRmcNearUtc(rmcList, targetUtcMs, maxDeltaSec, usedIndices) {
  let bestIdx = -1;
  let bestDiff = Infinity;
  for (let i = 0; i < rmcList.length; i++) {
    if (usedIndices && usedIndices.has(i)) continue;
    const diff = Math.abs(rmcList[i].utcMs - targetUtcMs);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestIdx = i;
    }
  }
  if (bestIdx < 0) return null;
  if (bestDiff / 1000 > maxDeltaSec + 1e-9) return null;
  return { index: bestIdx, rmc: rmcList[bestIdx], deltaMs: bestDiff };
}

/**
 * 依影片 duration 建立時間軸 jobs（optional／missing）。
 * require 維持既有「只遍歷有效 RMC」路徑，不經此函式。
 */
function buildTimelineJobs({
  durationSec,
  intervalSec,
  rmcList = [],
  ggaUtc = [],
  ggaMaxDeltaMs = 1000,
  gpsOffset = 0,
  policy = 'optional',
  fps,
  maxFrame,
  frameOffset = 0,
  onWarn = () => {},
}) {
  const interval =
    Number.isFinite(intervalSec) && intervalSec > 0 ? Number(intervalSec) : 1;
  const duration =
    Number.isFinite(durationSec) && durationSec > 0 ? Number(durationSec) : 0;
  const hasNmea = Array.isArray(rmcList) && rmcList.length > 0;
  const utc0 = hasNmea ? rmcList[0].utcMs : DEFAULT_1900_UTC_MS;
  const half = interval / 2;
  const intervalMs = Math.round(interval * 1000);

  const usedFrames = new Set();
  const usedRmc = new Set();
  const jobs = [];
  let skippedDuplicate = 0;
  let skippedOverMax = 0;
  let skippedGpsOffset = 0;
  let prevUtcMs = null;

  for (let t = 0; t < duration - 1e-9; t += interval) {
    let utcMs;
    let timeSource;
    let gps = null;
    let gga = null;
    let hasGpsAtTime = false;

    if (!hasNmea) {
      utcMs = DEFAULT_1900_UTC_MS + Math.round(t * 1000);
      timeSource = 'default-1900';
    } else {
      const targetUtc = utc0 + t * 1000;
      const near = findRmcNearUtc(rmcList, targetUtc, half, usedRmc);
      if (near) {
        hasGpsAtTime = true;
        usedRmc.add(near.index);
        utcMs = near.rmc.utcMs;
        timeSource = 'nmea';

        const gi = near.index + gpsOffset;
        if (gi < 0 || gi >= rmcList.length) {
          onWarn(
            `略過 t=${t.toFixed(3)}s GPS：gps-offset 後索引 ${gi} 超出 0…${rmcList.length - 1}`
          );
          skippedGpsOffset += 1;
        } else {
          const rmcGps = rmcList[gi];
          gps = {
            latDec: rmcGps.latDec,
            lonDec: rmcGps.lonDec,
            course: rmcGps.course,
            speedKnots: rmcGps.speedKnots,
          };
          const { gga: gNear, deltaMs } = nearestGga(rmcGps.utcMs, ggaUtc);
          if (gNear && deltaMs <= ggaMaxDeltaMs) {
            gga = {
              altitudeM: gNear.altitudeM,
              hdop: gNear.hdop,
            };
          }
        }
      } else {
        utcMs =
          prevUtcMs != null ? prevUtcMs + intervalMs : Math.round(targetUtc);
        timeSource = 'continued';
      }
    }

    if (prevUtcMs != null && utcMs <= prevUtcMs) {
      utcMs = prevUtcMs + intervalMs;
    }
    prevUtcMs = utcMs;

    if (policy === 'missing' && hasGpsAtTime) {
      continue;
    }

    let frameIndex = frameIndexFromVideoTime(t, fps);
    frameIndex = applyFrameOffset(frameIndex, frameOffset);
    if (frameIndex > maxFrame) {
      onWarn(
        `略過 t=${t.toFixed(3)}s：frame_index ${frameIndex} 超過上限 ${maxFrame}`
      );
      skippedOverMax += 1;
      continue;
    }
    if (usedFrames.has(frameIndex)) {
      onWarn(`略過重複 frame_index ${frameIndex}（t=${t.toFixed(3)}s）`);
      skippedDuplicate += 1;
      continue;
    }
    usedFrames.add(frameIndex);

    jobs.push({
      frameIndex,
      t,
      utcMs,
      timeSource,
      gps,
      gga,
    });
  }

  jobs.sort((a, b) => a.frameIndex - b.frameIndex);
  return {
    jobs,
    stats: {
      skippedDuplicate,
      skippedOverMax,
      skippedGpsOffset,
      withGps: jobs.filter((j) => j.gps != null).length,
      withoutGps: jobs.filter((j) => j.gps == null).length,
    },
  };
}

function stripChecksum(line) {
  const star = line.indexOf('*');
  return star >= 0 ? line.slice(0, star) : line;
}

function nmeaLatToDecimal(raw, hemi) {
  const v = parseFloat(raw);
  if (Number.isNaN(v)) return null;
  const deg = Math.floor(v / 100);
  const min = v - deg * 100;
  let dec = deg + min / 60;
  if (hemi === 'S') dec = -dec;
  return dec;
}

function nmeaLonToDecimal(raw, hemi) {
  const v = parseFloat(raw);
  if (Number.isNaN(v)) return null;
  const deg = Math.floor(v / 100);
  const min = v - deg * 100;
  let dec = deg + min / 60;
  if (hemi === 'W') dec = -dec;
  return dec;
}

function parseNmeaDateParts(ddmmyy) {
  const s = String(ddmmyy).padStart(6, '0');
  const d = parseInt(s.slice(0, 2), 10);
  const mo = parseInt(s.slice(2, 4), 10);
  const y = 2000 + parseInt(s.slice(4, 6), 10);
  return { y, mo, d };
}

function parseNmeaTimeParts(timeStr) {
  const [whole, frac = '0'] = String(timeStr).trim().split('.');
  const w = whole.padStart(6, '0');
  const h = parseInt(w.slice(0, 2), 10);
  const mi = parseInt(w.slice(2, 4), 10);
  const secInt = parseInt(w.slice(4, 6), 10);
  const s = secInt + parseFloat(`0.${frac}`);
  return { h, m: mi, s };
}

function utcMsFromNmeaDateTime(dateStr, timeStr) {
  const { y, mo, d } = parseNmeaDateParts(dateStr);
  const { h, m, s } = parseNmeaTimeParts(timeStr);
  return Date.UTC(y, mo - 1, d, h, m, s);
}

function parseNmeaFile(text) {
  const rmcList = [];
  const ggaList = [];
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const L = line.trim();
    if (!L.startsWith('$')) continue;
    const body = stripChecksum(L);
    const parts = body.split(',');
    const id = parts[0];
    if (id.endsWith('RMC')) {
      const time = parts[1];
      const status = parts[2];
      const lat = parts[3];
      const ns = parts[4];
      const lon = parts[5];
      const ew = parts[6];
      const speedKnots = parts[7];
      const course = parts[8];
      const date = parts[9];
      if (status !== 'A' || !date || !time) continue;
      const utcMs = utcMsFromNmeaDateTime(date, time);
      const latDec = nmeaLatToDecimal(lat, ns);
      const lonDec = nmeaLonToDecimal(lon, ew);
      if (latDec == null || lonDec == null) continue;
      rmcList.push({
        utcMs,
        time,
        date,
        latDec,
        lonDec,
        speedKnots: parseFloat(speedKnots) || 0,
        course: parseFloat(course) || 0,
      });
    } else if (id.endsWith('GGA')) {
      const time = parts[1];
      const lat = parts[2];
      const ns = parts[3];
      const lon = parts[4];
      const ew = parts[5];
      const fixQ = parts[6];
      const numSats = parts[7];
      const hdop = parts[8];
      const alt = parts[9];
      if (!time) continue;
      ggaList.push({
        time,
        latDec: lat ? nmeaLatToDecimal(lat, ns) : null,
        lonDec: lon ? nmeaLonToDecimal(lon, ew) : null,
        fixQuality: fixQ,
        numSats: parseInt(numSats, 10) || 0,
        hdop: parseFloat(hdop),
        altitudeM: parseFloat(alt),
      });
    }
  }
  return { rmcList, ggaList };
}

/** NMEA 時間字串 → 當日秒數（可含小數秒） */
function nmeaTimeToSecOfDay(timeStr) {
  const { h, m, s } = parseNmeaTimeParts(timeStr);
  return h * 3600 + m * 60 + s;
}

/**
 * GGA 依檔案順序建立單調 UTC；遇時間「回捲」（跨 UTC 午夜）則日序 +1。
 * 基準曆日取自第一筆 RMC 的 ddmmyy（與 RMC 錨點一致）。
 */
function attachGgaUtcMsMonotonic(ggaList, refRmc) {
  const { y, mo, d } = parseNmeaDateParts(refRmc.date);
  let dayOffset = 0;
  let prevSec = null;
  return ggaList.map((g) => {
    const { h, m, s } = parseNmeaTimeParts(g.time);
    const secOfDay = nmeaTimeToSecOfDay(g.time);
    if (prevSec !== null && secOfDay + 1e-6 < prevSec) {
      dayOffset += 1;
    }
    prevSec = secOfDay;
    const utcMs = Date.UTC(y, mo - 1, d + dayOffset, h, m, s);
    return { ...g, utcMs };
  });
}

function nearestGga(rmcMs, ggaWithUtc) {
  let best = null;
  let bestAbs = Infinity;
  for (const g of ggaWithUtc) {
    if (g.utcMs == null) continue;
    const diff = Math.abs(g.utcMs - rmcMs);
    if (diff < bestAbs) {
      bestAbs = diff;
      best = g;
    }
  }
  return { gga: best, deltaMs: bestAbs };
}

function ffprobeVideoMeta(videoPath) {
  const r = spawnSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=nb_frames,r_frame_rate,avg_frame_rate,duration',
      '-show_entries',
      'format=duration',
      '-of',
      'json',
      videoPath,
    ],
    { encoding: 'utf8' }
  );
  if (r.status !== 0) {
    throw new Error(`ffprobe 失敗: ${r.stderr || r.stdout}`);
  }
  const j = JSON.parse(r.stdout);
  const st = j.streams && j.streams[0];
  const fmtDur = j.format && parseFloat(j.format.duration);
  const nbFrames = st && st.nb_frames != null ? parseInt(st.nb_frames, 10) : null;
  const streamDur = st && st.duration != null ? parseFloat(st.duration) : null;
  const duration = streamDur || fmtDur;
  let fps = 15;
  if (st && st.r_frame_rate && st.r_frame_rate.includes('/')) {
    const [a, b] = st.r_frame_rate.split('/').map(Number);
    if (b) fps = a / b;
  }
  return { duration, nbFrames, fps };
}

/** 當地牆上時間 + SubSec（3 位毫秒字串） */
function utcMsToLocalExif(utcMs, offsetMinutes) {
  const localMs = utcMs + offsetMinutes * 60 * 1000;
  const d = new Date(localMs);
  const pad = (n) => String(n).padStart(2, '0');
  const y = d.getUTCFullYear();
  const mo = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  const h = d.getUTCHours();
  const mi = d.getUTCMinutes();
  const s = d.getUTCSeconds();
  const ms = d.getUTCMilliseconds();
  const dateTime = `${y}:${pad(mo)}:${pad(day)} ${pad(h)}:${pad(mi)}:${pad(s)}`;
  const subSec = String(ms).padStart(3, '0');
  return { dateTime, subSec };
}

function formatOffsetExif(offsetMinutes) {
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  return `${sign}${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/** 疊字用：單行 UTC（毫秒） */
function formatUtcOverlayLine(utcMs) {
  const d = new Date(utcMs);
  const pad = (n) => String(n).padStart(2, '0');
  const ms = String(d.getUTCMilliseconds()).padStart(3, '0');
  return `UTC ${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.${ms}`;
}

/** 疊字用：單行本地牆上時間 + 偏移 */
function formatLocalOverlayLine(utcMs, offsetMinutes) {
  const { dateTime } = utcMsToLocalExif(utcMs, offsetMinutes);
  const off = formatOffsetExif(offsetMinutes);
  return `本地 ${dateTime} (${off})`;
}

function nearestRmcIndexByUtcMs(rmcList, utcMsTarget) {
  let bestI = 0;
  let bestAbs = Infinity;
  for (let i = 0; i < rmcList.length; i++) {
    const diff = Math.abs(rmcList[i].utcMs - utcMsTarget);
    if (diff < bestAbs) {
      bestAbs = diff;
      bestI = i;
    }
  }
  return bestI;
}

function nearestRmcByUtcMs(rmcList, utcMsTarget) {
  return rmcList[nearestRmcIndexByUtcMs(rmcList, utcMsTarget)];
}

/**
 * 校正模式左下角：時間 + WGS84（與機台疊字對照）。
 * utcMs：與 **rmcForGps** 一致之 UTC（NMEA 曆元）。
 * rmcForGps：本張圖寫入／顯示之 $xxRMC（可為 --gps-offset 後之筆）。
 */
function buildCalibrationOverlayLines(j, utcMs, offsetMinutes, rmcForGps) {
  const tShow = j.t;
  const lines = [
    `t=${tShow.toFixed(3)}s  f=${String(j.frameIndex).padStart(5, '0')}`,
    formatUtcOverlayLine(utcMs),
    formatLocalOverlayLine(utcMs, offsetMinutes),
  ];
  const latStr = rmcForGps.latDec.toFixed(OVERLAY_GEO_DECIMALS);
  const lonStr = rmcForGps.lonDec.toFixed(OVERLAY_GEO_DECIMALS);
  lines.push(`WGS84 lat ${latStr}`);
  lines.push(`lon ${lonStr}`);
  return lines;
}

function formatGpsDateStamp(utcMs) {
  const d = new Date(utcMs);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}:${pad(d.getUTCMonth() + 1)}:${pad(d.getUTCDate())}`;
}

function formatGpsTimeStamp(utcMs) {
  const d = new Date(utcMs);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

/** 檔名用：當地牆上時間（與 --offset 一致）+ 時區後綴，避免 UTC（Z）造成跨日與直覺不符 */
function formatIsoFilenameLocal(utcMs, offsetMinutes) {
  const localMs = utcMs + offsetMinutes * 60 * 1000;
  const d = new Date(localMs);
  const pad = (n) => String(n).padStart(2, '0');
  const y = d.getUTCFullYear();
  const mo = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  const h = d.getUTCHours();
  const mi = d.getUTCMinutes();
  const s = d.getUTCSeconds();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  const oh = Math.floor(abs / 60);
  const om = abs % 60;
  const off = `${sign}${pad(oh)}${pad(om)}`;
  return `${y}-${pad(mo)}-${pad(day)}T${pad(h)}-${pad(mi)}-${pad(s)}${off}`;
}

/** 一般模式 JPEG basename（與實際輸出檔名一致） */
function jpegBasenameForJob(utcMs, offsetMinutes, frameIndex) {
  const iso = formatIsoFilenameLocal(utcMs, offsetMinutes);
  return `${iso}_f${String(frameIndex).padStart(5, '0')}.jpg`;
}

/**
 * 由 job 產生 panoramax.csv 列；default-1900 略過。
 * @returns {{ file: string, capture_time: string } | null}
 */
function panoramaxCsvRowFromJob(job, offsetMinutes, { strict = false, onWarn = console.warn } = {}) {
  if (!job || job.timeSource === 'default-1900') return null;
  const file = jpegBasenameForJob(job.utcMs, offsetMinutes, job.frameIndex);
  const capture_time = formatCaptureTimeRfc3339(job.utcMs, offsetMinutes);
  if (!capture_time) {
    const msg = `檔名／capture_time 無效：frame=${job.frameIndex} utcMs=${job.utcMs}`;
    if (strict) {
      throw new Error(msg);
    }
    onWarn(msg);
    return null;
  }
  return { file, capture_time };
}

function knotsToKmh(kn) {
  return kn * 1.852;
}

/** 由單一 metadata 物件產生 ExifTool 寫入欄位（單一真相來源） */
function buildExifTags(meta) {
  const {
    latDec,
    lonDec,
    altM,
    utcMs,
    hdop,
    speedKmh,
    course,
    offsetMinutes,
    make,
    model,
    artist,
  } = meta;

  const { dateTime: localDt, subSec } = utcMsToLocalExif(utcMs, offsetMinutes);
  const offStr = formatOffsetExif(offsetMinutes);
  const hasGps = Number.isFinite(latDec) && Number.isFinite(lonDec);

  const tags = {
    // 時間欄位盡量對齊參考圖（Mapillary downloader 產物）的寫法與群組分佈
    DateTimeOriginal: localDt,
    DateTimeDigitized: localDt,
    CreateDate: localDt,
    ModifyDate: localDt,
    'IFD0:ModifyDate': localDt,
    'EXIF:DateTimeOriginal': localDt,
    'EXIF:DateTimeDigitized': localDt,
    'EXIF:CreateDate': localDt,
    'EXIF:ModifyDate': localDt,
    OffsetTime: offStr,
    'EXIF:OffsetTime': offStr,
    OffsetTimeOriginal: offStr,
    'EXIF:OffsetTimeOriginal': offStr,
    OffsetTimeDigitized: offStr,
    'EXIF:OffsetTimeDigitized': offStr,
    SubSecTimeOriginal: subSec,
    SubSecTimeDigitized: subSec,
    Software: EXIF_SOFTWARE,
  };

  if (hasGps) {
    // 必須寫入帶正負號的十進位；若用 Math.abs 再配 Ref，ExifTool 會依正值覆寫成 N/E
    tags.GPSLatitude = latDec;
    tags.GPSLongitude = lonDec;
    tags.GPSLatitudeRef = latDec >= 0 ? 'N' : 'S';
    tags.GPSLongitudeRef = lonDec >= 0 ? 'E' : 'W';
    tags.GPSMapDatum = 'WGS-84';
    // 逐步回補測試（第 1 組）：先只加回日期，不加 GPS 時分秒
    tags.GPSDateStamp = formatGpsDateStamp(utcMs);
    // 第 3 組：確認 GPSTimeStamp 會觸發 Panoramax UTC 顯示，故維持不寫入
    tags.GPSVersionID = '2 3 0 0';
    tags.GPSTrack = course;
    tags.GPSTrackRef = 'T';
    tags.GPSImgDirection = course;
    tags.GPSImgDirectionRef = 'T';
    if (Number.isFinite(altM)) {
      tags.GPSAltitude = Math.abs(altM);
      tags.GPSAltitudeRef = altM >= 0 ? 0 : 1;
    }
    if (Number.isFinite(hdop)) {
      tags.GPSDOP = hdop;
    }
    if (Number.isFinite(speedKmh)) {
      tags.GPSSpeed = String(Math.round(speedKmh * 1000) / 1000);
      tags.GPSSpeedRef = 'K';
    }
  }

  if (make) tags.Make = make;
  if (model) tags.Model = model;
  if (artist) tags.Artist = artist;

  return tags;
}

function exifHasGps(meta) {
  return Number.isFinite(meta?.latDec) && Number.isFinite(meta?.lonDec);
}

/** 單次 select 串接過長時 ffmpeg 會解析／記憶體失敗，故分批 */
const FFMPEG_SELECT_CHUNK = 25;

/**
 * 以 frame index 合併 select，解碼輸出序列圖（PLAN §3.1）。
 * jobs 須依 frameIndex 遞增排序；多批時會再命名成連續 _seq_00001.jpg …
 */
function runFfmpegExtractBatch(videoPath, frameIndices, outPattern, qv) {
  const q = Math.min(31, Math.max(1, Number(qv) || 1));
  if (frameIndices.length === 0) return;

  const dir = path.dirname(outPattern);
  const bn = path.basename(outPattern);
  const ext = path.extname(bn);
  const withoutExt = bn.slice(0, -ext.length);
  const basePrefix = withoutExt.replace('%05d', '');

  let outSeq = 1;
  for (let c = 0; c < frameIndices.length; c += FFMPEG_SELECT_CHUNK) {
    const chunk = frameIndices.slice(c, c + FFMPEG_SELECT_CHUNK);
    const partPattern = path.join(dir, `${basePrefix}part${c}_%05d${ext}`);
    const selectExpr = chunk.map((n) => `eq(n\\,${n})`).join('+');
    const vf = `select=${selectExpr}`;
    const args = [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-i',
      videoPath,
      '-vf',
      vf,
      '-vsync',
      '0',
      '-f',
      'image2',
      '-q:v',
      String(q),
      partPattern,
    ];
    const r = spawnSync('ffmpeg', args, { encoding: 'utf8' });
    if (r.status !== 0) {
      throw new Error(`ffmpeg 失敗: ${r.stderr || r.stdout}`);
    }
    for (let i = 0; i < chunk.length; i++) {
      const from = path.join(
        dir,
        `${basePrefix}part${c}_${String(i + 1).padStart(5, '0')}${ext}`
      );
      const to = path.join(
        dir,
        `${basePrefix}${String(outSeq).padStart(5, '0')}${ext}`
      );
      fs.renameSync(from, to);
      outSeq++;
    }
  }
}

function escapeXmlText(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 依字元數粗估 sans-serif 數字／英文寬度（px） */
function approxTextWidthPx(charCount, fontSize) {
  return Math.ceil(charCount * fontSize * 0.52);
}

/**
 * 左下角多行文字疊字（底色僅包住文字區塊）。
 * lines 由上而下排列。
 */
async function overlayMultiLineTextOnJpeg(jpegPath, lines, jpegQuality) {
  let sharp;
  try {
    sharp = require('sharp');
  } catch (e) {
    throw new Error('需要安裝 sharp（請在專案目錄執行 npm install）');
  }
  if (!lines || lines.length === 0) return;
  const sharpQ = ffmpegQvToSharpQuality(jpegQuality);
  const meta = await sharp(jpegPath).metadata();
  const w = meta.width;
  const h = meta.height;
  if (!w || !h) {
    throw new Error('無法讀取圖片尺寸');
  }
  const pad = Math.max(10, Math.round(Math.min(w, h) * 0.012));
  const fontSize = Math.max(16, Math.round(Math.min(w, h) * 0.02));
  const textPadX = 8;
  const textPadY = 6;
  const lineHeight = Math.round(fontSize * 1.22);
  const innerW = Math.max(
    ...lines.map((line) => approxTextWidthPx(line.length, fontSize))
  );
  const boxW = Math.min(w - 2 * pad, innerW + textPadX * 2);
  const boxH = lineHeight * lines.length + textPadY * 2;
  const boxLeft = pad;
  const boxTop = h - pad - boxH;
  const xText = boxLeft + textPadX;
  const textNodes = lines
    .map((line, i) => {
      const yy = boxTop + textPadY + fontSize + i * lineHeight;
      return `<text x="${xText}" y="${yy}" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="${fontSize}" fill="#ffffff">${escapeXmlText(line)}</text>`;
    })
    .join('');
  const svg = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">
      <rect x="${boxLeft}" y="${boxTop}" width="${boxW}" height="${boxH}" fill="rgba(0,0,0,0.78)" rx="4"/>
      ${textNodes}
    </svg>`
  );

  const tmpPath = `${jpegPath}.overlay.tmp.jpg`;
  await sharp(jpegPath)
    .composite([{ input: svg, top: 0, left: 0 }])
    .jpeg({ quality: sharpQ, mozjpeg: true })
    .toFile(tmpPath);

  try {
    fs.copyFileSync(tmpPath, jpegPath);
  } finally {
    try {
      fs.unlinkSync(tmpPath);
    } catch (_) {
      /* ignore */
    }
  }
}

async function writeGpsExif(jpegPath, meta) {
  const tags = buildExifTags(meta);
  // 補齊 EXIF 子 IFD 尺寸欄位（部分平台/工具會優先讀這組）
  try {
    const sharp = require('sharp');
    const dim = await sharp(jpegPath).metadata();
    if (Number.isFinite(dim.width) && dim.width > 0) {
      tags.ExifImageWidth = dim.width;
    }
    if (Number.isFinite(dim.height) && dim.height > 0) {
      tags.ExifImageHeight = dim.height;
    }
  } catch (_) {
    // 讀不到尺寸時不阻斷主流程，維持原有 EXIF/GPS 寫入
  }
  const writeArgs = ['-overwrite_original', '-XMP:all='];
  // 無 GPS 時清除可能殘留的整組 GPS，避免覆寫舊檔留下座標
  if (!exifHasGps(meta)) {
    writeArgs.push('-GPS:all=');
  }
  await exiftool.write(jpegPath, tags, writeArgs);
}

async function runWithConcurrency(items, limit, worker) {
  const n = Math.max(1, Number(limit) || 1);
  let idx = 0;
  const runners = new Array(Math.min(n, items.length)).fill(0).map(async () => {
    while (true) {
      const i = idx;
      idx += 1;
      if (i >= items.length) break;
      await worker(items[i], i);
    }
  });
  await Promise.all(runners);
}

/** 與一般模式相同之 EXIF GPS（含 GGA 合併規則）；疊字後呼叫以免被 sharp 洗掉。 */
async function writeGpsExifForJob(
  jpegPath,
  j,
  opts,
  offsetMinutes,
  ggaUtc,
  ggaMax
) {
  const { gga, deltaMs } = nearestGga(j.rmc.utcMs, ggaUtc);
  const ggaOk = gga && deltaMs <= ggaMax;
  const payload = {
    latDec: j.rmc.latDec,
    lonDec: j.rmc.lonDec,
    utcMs: j.rmc.utcMs,
    course: j.rmc.course,
    speedKmh: knotsToKmh(j.rmc.speedKnots),
    altM:
      ggaOk && gga && Number.isFinite(gga.altitudeM) ? gga.altitudeM : undefined,
    hdop: ggaOk && gga && Number.isFinite(gga.hdop) ? gga.hdop : undefined,
    offsetMinutes,
    make: opts.make,
    model: opts.model,
    artist: opts.artist,
  };
  await writeGpsExif(jpegPath, payload);
}

/**
 * PLAN §2.3：校正——依 **RMC 索引** 間隔抽樣（`i += sampleStep`）；錨點索引 `i` 決定 `t_base` 與擷取幀。
 * 有 `--sample-duration` 時最多輸出 **N** 筆（先略過 `t_base < sample-start`，再依序收錄成功之 job）；否則全片。
 * **另**疊印 t、UTC、本地、WGS84（須 --nmea）。
 */
async function runCalibrationSample(opts, fps, maxFrame) {
  const pointStep =
    opts.sampleStep != null &&
    Number.isFinite(opts.sampleStep) &&
    opts.sampleStep > 0
      ? Math.max(1, Math.floor(opts.sampleStep))
      : 1;
  const startSec = Math.max(0, opts.sampleStart || 0);

  const nmeaText = fs.readFileSync(opts.nmea, 'utf8');
  const { rmcList, ggaList } = parseNmeaFile(nmeaText);
  if (rmcList.length === 0) {
    console.error('校正模式：NMEA 中沒有有效的 $xxRMC（狀態 A）');
    process.exit(1);
  }
  const utc0 = rmcList[0].utcMs;

  const isWindow =
    opts.sampleDuration != null &&
    Number.isFinite(opts.sampleDuration) &&
    opts.sampleDuration > 0;
  const maxPoints = isWindow
    ? Math.max(1, Math.floor(opts.sampleDuration))
    : Infinity;

  const ggaUtc = attachGgaUtcMsMonotonic(ggaList, rmcList[0]);
  const ggaMax = Number.isFinite(opts.ggaMaxDeltaMs)
    ? opts.ggaMaxDeltaMs
    : 1000;

  const offsetMinutes = parseTzOffsetToMinutes(opts.tzOffsetStr);

  const usedFrames = new Set();
  const jobs = [];
  const go = opts.gpsOffset;
  for (let i = 0; i < rmcList.length; i += pointStep) {
    const tBase = (rmcList[i].utcMs - utc0) / 1000;
    if (tBase + 1e-9 < startSec) continue;

    const gi = i + go;
    if (gi < 0 || gi >= rmcList.length) {
      console.warn(
        `略過 RMC 索引 ${i}：gps-offset 後索引 ${gi} 超出 0…${rmcList.length - 1}`
      );
      continue;
    }
    const rmcGps = rmcList[gi];

    let frameIndex = frameIndexFromVideoTime(tBase, fps);
    if (frameIndex < 0) frameIndex = 0;
    frameIndex = applyFrameOffset(frameIndex, opts.frameOffset);
    if (frameIndex > maxFrame) continue;
    if (usedFrames.has(frameIndex)) continue;
    usedFrames.add(frameIndex);
    jobs.push({ frameIndex, t: tBase, rmc: rmcGps });
    if (isWindow && jobs.length >= maxPoints) break;
  }
  jobs.sort((a, b) => a.frameIndex - b.frameIndex);

  if (jobs.length === 0) {
    console.error(
      '校正模式：無有效幀（請檢查 --sample-start／--sample-duration／--sample-step／--frame-offset 或影片長度）'
    );
    process.exit(1);
  }

  const tmpPrefix = '_cal_';
  const tmpPattern = path.join(opts.outDir, `${tmpPrefix}%05d.jpg`);

  const indices = jobs.map((j) => j.frameIndex);
  runFfmpegExtractBatch(opts.video, indices, tmpPattern, opts.jpegQuality);

  for (let i = 0; i < jobs.length; i++) {
    const j = jobs[i];
    const seqPath = path.join(opts.outDir, `${tmpPrefix}${String(i + 1).padStart(5, '0')}.jpg`);
    if (!fs.existsSync(seqPath)) {
      throw new Error(`預期輸出不存在: ${seqPath}`);
    }
    const finalName = `calibrate_f${String(j.frameIndex).padStart(5, '0')}_t${j.t.toFixed(3)}s.jpg`;
    const finalPath = path.join(opts.outDir, finalName);
    fs.renameSync(seqPath, finalPath);

    await transformJpeg({ input: finalPath, rotateDeg: opts.rotateDeg, crop: opts.crop, jpegQuality: opts.jpegQuality });

    const lines = buildCalibrationOverlayLines(
      j,
      j.rmc.utcMs,
      offsetMinutes,
      j.rmc
    );
    await overlayMultiLineTextOnJpeg(finalPath, lines, opts.jpegQuality);

    await writeGpsExifForJob(
      finalPath,
      j,
      opts,
      offsetMinutes,
      ggaUtc,
      ggaMax
    );

    console.log(finalName);
  }

  const modeLabel = isWindow ? `前 ${maxPoints} 筆` : '全片';
  let tMin = Infinity;
  let tMax = -Infinity;
  for (const j of jobs) {
    if (j.t < tMin) tMin = j.t;
    if (j.t > tMax) tMax = j.t;
  }
  const foNote =
    opts.frameOffset != null && opts.frameOffset !== 0
      ? `，frame-offset=${opts.frameOffset}`
      : '';
  const cropNote =
    opts.crop != null
      ? `，crop=${opts.crop.width}x${opts.crop.height}`
      : '';
  console.log(
    `完成（校正·${modeLabel}）：${jobs.length} 張（fps=${fps}，RMC 索引間隔=${pointStep}，t≈${tMin.toFixed(3)}…${tMax.toFixed(3)}s${foNote}${cropNote}）（已疊印；已寫 EXIF GPS）`
  );
}

/**
 * 一般模式：建立與抽圖相同的 jobs（供一般轉檔與 --panoramax-csv-only 共用）。
 */
function buildNormalModeJobs(opts, { fps, durationSec, maxFrame, rmcList, ggaUtc, offsetMinutes }) {
  const gpsPolicy = opts.gpsPolicy || 'require';
  const ggaMax = Number.isFinite(opts.ggaMaxDeltaMs) ? opts.ggaMaxDeltaMs : 1000;
  /** @type {any[]} */
  let jobs = [];
  let skippedCount = 0;
  let withGpsCount = 0;
  let withoutGpsCount = 0;
  let intervalUsed = opts.sampleInterval;

  if (gpsPolicy === 'require') {
    const utc0 = rmcList[0].utcMs;
    const usedFrames = new Set();
    const go = opts.gpsOffset;
    for (let i = 0; i < rmcList.length; i++) {
      const rmc = rmcList[i];
      const tBase = (rmc.utcMs - utc0) / 1000;

      const gi = i + go;
      if (gi < 0 || gi >= rmcList.length) {
        console.warn(
          `略過 RMC #${i}：gps-offset 後索引 ${gi} 超出 0…${rmcList.length - 1}`
        );
        skippedCount += 1;
        continue;
      }
      const rmcGps = rmcList[gi];

      let frameIndex = frameIndexFromVideoTime(tBase, fps);
      if (frameIndex < 0) frameIndex = 0;
      frameIndex = applyFrameOffset(frameIndex, opts.frameOffset);
      if (frameIndex > maxFrame) {
        console.warn(
          `略過 RMC #${i}：frame_index ${frameIndex} 超過上限 ${maxFrame}（t=${tBase.toFixed(3)}s）`
        );
        skippedCount += 1;
        continue;
      }
      if (usedFrames.has(frameIndex)) {
        console.warn(`略過重複 frame_index ${frameIndex}（RMC #${i}）`);
        skippedCount += 1;
        continue;
      }
      usedFrames.add(frameIndex);

      const { gga, deltaMs } = nearestGga(rmcGps.utcMs, ggaUtc);
      const ggaOk = gga && deltaMs <= ggaMax;

      jobs.push({
        frameIndex,
        t: tBase,
        utcMs: rmcGps.utcMs,
        timeSource: 'nmea',
        gps: {
          latDec: rmcGps.latDec,
          lonDec: rmcGps.lonDec,
          course: rmcGps.course,
          speedKnots: rmcGps.speedKnots,
        },
        gga: ggaOk ? gga : null,
        deltaMs,
        ggaSkipped: gga && !ggaOk,
      });
    }
    withGpsCount = jobs.length;
    withoutGpsCount = 0;
  } else {
    intervalUsed = inferSampleInterval(rmcList, opts.sampleInterval);
    const built = buildTimelineJobs({
      durationSec,
      intervalSec: intervalUsed,
      rmcList,
      ggaUtc,
      ggaMaxDeltaMs: ggaMax,
      gpsOffset: opts.gpsOffset,
      policy: gpsPolicy,
      fps,
      maxFrame,
      frameOffset: opts.frameOffset,
      onWarn: (msg) => console.warn(msg),
    });
    jobs = built.jobs;
    withGpsCount = built.stats.withGps;
    withoutGpsCount = built.stats.withoutGps;
    skippedCount =
      built.stats.skippedDuplicate +
      built.stats.skippedOverMax +
      built.stats.skippedGpsOffset;
  }

  jobs.sort((a, b) => a.frameIndex - b.frameIndex);
  return {
    jobs,
    skippedCount,
    withGpsCount,
    withoutGpsCount,
    intervalUsed,
    gpsPolicy,
    offsetMinutes,
  };
}

function collectPanoramaxCsvRows(jobs, offsetMinutes, { strict = false } = {}) {
  const rows = [];
  for (const job of jobs) {
    const row = panoramaxCsvRowFromJob(job, offsetMinutes, { strict });
    if (row) rows.push(row);
  }
  return rows;
}

async function main() {
  const opts = parseArgs(process.argv);
  if (opts.help) {
    printHelp();
    process.exit(0);
  }
  if (!opts.video) {
    console.error('請提供 --video');
    printHelp();
    process.exit(1);
  }
  if (!opts.outDir) {
    opts.outDir = defaultOutDirFromVideo(opts.video);
  }
  if (!opts.outDir) {
    console.error('無法決定輸出目錄（請指定 --out）');
    printHelp();
    process.exit(1);
  }

  const windowCal =
    opts.sampleDuration != null &&
    Number.isFinite(opts.sampleDuration) &&
    opts.sampleDuration > 0;
  const fullCalByStep =
    process.argv.includes('--sample-step') && !windowCal;
  const sampleMode = windowCal || fullCalByStep;
  const gpsPolicy = opts.gpsPolicy || 'require';
  const allowMissingNmea = !sampleMode && (gpsPolicy === 'optional' || gpsPolicy === 'missing');

  if (opts.panoramaxCsvOnly) {
    const calFlags = ['--sample-duration', '--sample-start', '--sample-step'];
    const used = calFlags.filter((f) => process.argv.includes(f));
    if (used.length > 0) {
      console.error(
        `--panoramax-csv-only 不可與校正參數同時使用（${used.join(', ')}）`
      );
      process.exit(1);
    }
  }

  if (!opts.nmea) {
    if (!allowMissingNmea) {
      console.error(
        sampleMode
          ? '請提供 --nmea（校正模式必須搭配 NMEA）'
          : '請提供 --nmea'
      );
      printHelp();
      process.exit(1);
    }
  }
  if (!fs.existsSync(opts.video)) {
    console.error('找不到影片:', opts.video);
    process.exit(1);
  }
  if (opts.nmea && !fs.existsSync(opts.nmea)) {
    if (!allowMissingNmea) {
      console.error('找不到 NMEA:', opts.nmea);
      process.exit(1);
    }
    console.warn(
      `找不到 NMEA: ${opts.nmea}；改以 1900-01-01 00:00:00 UTC 建立時間軸（gps-policy=${gpsPolicy}）`
    );
    opts.nmea = null;
  } else if (!opts.nmea && allowMissingNmea) {
    console.warn(
      `未提供 NMEA；使用 1900-01-01 00:00:00 UTC 作為起始時間（gps-policy=${gpsPolicy}）`
    );
  }

  if (sampleMode) {
    const probe = ffprobeVideoMeta(opts.video);
    const fps = probe.fps;
    const maxFrame =
      probe.nbFrames != null && probe.nbFrames > 0
        ? probe.nbFrames - 1
        : Math.max(0, Math.floor((probe.duration || 0) * fps) - 1);
    fs.mkdirSync(opts.outDir, { recursive: true });
    await runCalibrationSample(opts, fps, maxFrame);
    await exiftool.end();
    process.exit(0);
  }

  const offsetMinutes = parseTzOffsetToMinutes(opts.tzOffsetStr);

  let rmcList = [];
  let ggaList = [];
  let ggaUtc = [];
  if (opts.nmea) {
    const nmeaText = fs.readFileSync(opts.nmea, 'utf8');
    ({ rmcList, ggaList } = parseNmeaFile(nmeaText));
    if (rmcList.length === 0) {
      if (gpsPolicy === 'require') {
        console.error('NMEA 中沒有有效的 $xxRMC（狀態 A）');
        process.exit(1);
      }
      console.warn(
        `NMEA 無有效 $xxRMC（狀態 A）；改以 1900-01-01 00:00:00 UTC 建立時間軸（gps-policy=${gpsPolicy}）`
      );
    } else {
      ggaUtc = attachGgaUtcMsMonotonic(ggaList, rmcList[0]);
    }
  }

  const probe = ffprobeVideoMeta(opts.video);
  const fps = probe.fps;
  const durationSec = Number.isFinite(probe.duration) ? probe.duration : 0;
  const maxFrame =
    probe.nbFrames != null && probe.nbFrames > 0
      ? probe.nbFrames - 1
      : Math.max(0, Math.floor(durationSec * fps) - 1);

  try {
    fs.mkdirSync(opts.outDir, { recursive: true });
  } catch (err) {
    console.error('無法建立輸出目錄:', opts.outDir, err.message || err);
    process.exit(1);
  }

  const built = buildNormalModeJobs(opts, {
    fps,
    durationSec,
    maxFrame,
    rmcList,
    ggaUtc,
    offsetMinutes,
  });
  const {
    jobs,
    skippedCount,
    withGpsCount,
    withoutGpsCount,
    intervalUsed,
  } = built;

  if (opts.panoramaxCsvOnly) {
    let csvRows;
    try {
      csvRows = collectPanoramaxCsvRows(jobs, offsetMinutes, {
        strict: opts.strict,
      });
    } catch (err) {
      console.error(err.message || err);
      process.exit(1);
    }
    try {
      const csvPath = writePanoramaxCsv(opts.outDir, csvRows);
      console.log(
        `完成（panoramax-csv-only）：${csvRows.length} 列 → ${csvPath}（jobs=${jobs.length}，有 GPS ${withGpsCount}、缺 GPS ${withoutGpsCount}、略過 ${skippedCount}；未抽圖）`
      );
    } catch (err) {
      console.error('無法寫入 panoramax.csv:', err.message || err);
      process.exit(1);
    }
    return;
  }

  const tmpPrefix = '_seq_';
  const tmpPattern = path.join(opts.outDir, `${tmpPrefix}%05d.jpg`);

  if (jobs.length === 0) {
    try {
      writePanoramaxCsv(opts.outDir, []);
    } catch (err) {
      console.error('無法寫入 panoramax.csv:', err.message || err);
      process.exit(1);
    }
    console.log('無可輸出項目。');
    process.exit(0);
  }

  const indices = jobs.map((j) => j.frameIndex);
  runFfmpegExtractBatch(opts.video, indices, tmpPattern, opts.jpegQuality);

  /** @type {{ file: string, capture_time: string }[]} */
  const csvRows = [];
  let writeFailCount = 0;

  await runWithConcurrency(
    jobs.map((j, i) => ({ j, i })),
    opts.writeParallel,
    async ({ j, i }) => {
      const seqPath = path.join(opts.outDir, `${tmpPrefix}${String(i + 1).padStart(5, '0')}.jpg`);
      const iso = formatIsoFilenameLocal(j.utcMs, offsetMinutes);
      const finalName = `${iso}_f${String(j.frameIndex).padStart(5, '0')}.jpg`;
      try {
        if (!fs.existsSync(seqPath)) {
          throw new Error(`預期輸出不存在: ${seqPath}`);
        }
        const finalPath = path.join(opts.outDir, finalName);
        fs.renameSync(seqPath, finalPath);

        await transformJpeg({ input: finalPath, rotateDeg: opts.rotateDeg, crop: opts.crop, jpegQuality: opts.jpegQuality });

        const hasGps = j.gps != null;
        const payload = {
          latDec: hasGps ? j.gps.latDec : undefined,
          lonDec: hasGps ? j.gps.lonDec : undefined,
          utcMs: j.utcMs,
          course: hasGps ? j.gps.course : undefined,
          speedKmh: hasGps ? knotsToKmh(j.gps.speedKnots) : undefined,
          altM:
            hasGps && j.gga && Number.isFinite(j.gga.altitudeM)
              ? j.gga.altitudeM
              : undefined,
          hdop:
            hasGps && j.gga && Number.isFinite(j.gga.hdop) ? j.gga.hdop : undefined,
          offsetMinutes,
          make: opts.make,
          model: opts.model,
          artist: opts.artist,
        };

        await writeGpsExif(finalPath, payload);

        const row = panoramaxCsvRowFromJob(j, offsetMinutes, {
          strict: opts.strict,
        });
        if (row) csvRows.push(row);

        const gpsNote = hasGps ? 'GPS' : 'no-GPS';
        const srcNote = j.timeSource || 'nmea';
        const ggaNote = hasGps
          ? j.ggaSkipped
            ? `GGA略過(Δ${j.deltaMs}ms)`
            : j.deltaMs != null
              ? `GGAΔ=${j.deltaMs}ms`
              : j.gga
                ? 'GGA'
                : 'no-GGA'
          : '';
        console.log(
          `${finalName}  frame=${j.frameIndex}  ${gpsNote}  ${srcNote}${ggaNote ? `  ${ggaNote}` : ''}`
        );
      } catch (err) {
        writeFailCount += 1;
        console.error(`失敗: ${finalName}`, err.message || err);
        if (opts.strict && /檔名／capture_time 無效/.test(String(err.message || err))) {
          throw err;
        }
      }
    }
  );

  try {
    const csvPath = writePanoramaxCsv(opts.outDir, csvRows);
    console.log(`已寫入 ${csvPath}（${csvRows.length} 列）`);
  } catch (err) {
    console.error('無法寫入 panoramax.csv:', err.message || err);
    await exiftool.end().catch(() => {});
    process.exit(1);
  }

  await exiftool.end();
  const foNote =
    opts.frameOffset != null && opts.frameOffset !== 0
      ? `，frame-offset=${opts.frameOffset}`
      : '';
  const cropNote =
    opts.crop != null ? `，crop=${opts.crop.width}x${opts.crop.height}` : '';
  const rotateNote =
    opts.rotateDeg != null && opts.rotateDeg !== 0
      ? `，rotate-deg=${opts.rotateDeg}`
      : '';
  const intervalNote =
    gpsPolicy === 'require' ? '' : `，sample-interval=${intervalUsed}`;
  console.log(
    `完成：輸出 ${jobs.length - writeFailCount}/${jobs.length}（有 GPS ${withGpsCount}、缺 GPS ${withoutGpsCount}、略過 ${skippedCount}）（gps-policy=${gpsPolicy}${intervalNote}，fps=${fps}，maxFrame=${maxFrame}，tz=${opts.tzOffsetStr}，gps-offset=${opts.gpsOffset}，write-parallel=${opts.writeParallel}${foNote}${rotateNote}${cropNote}）`
  );
  if (writeFailCount > 0) {
    process.exit(1);
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    exiftool.end().catch(() => {});
    process.exit(1);
  });
}

module.exports = {
  DEFAULT_1900_UTC_MS,
  applyFrameOffset,
  buildExifTags,
  buildTimelineJobs,
  collectPanoramaxCsvRows,
  cropTopLeftIfNeeded,
  defaultOutDirFromVideo,
  ffprobeVideoMeta,
  formatIsoFilenameLocal,
  frameIndexFromVideoTime,
  inferSampleInterval,
  jpegBasenameForJob,
  knotsToKmh,
  panoramaxCsvRowFromJob,
  parseTzOffsetToMinutes,
  rotateJpegIfNeeded,
  transformJpeg,
  runFfmpegExtractBatch,
  runWithConcurrency,
  writeGpsExif,
};
