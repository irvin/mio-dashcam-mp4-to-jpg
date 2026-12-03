#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { parseArgs } = require('node:util');
const sharp = require('sharp');
const { exiftool } = require('exiftool-vendored');
const {
  ffprobeVideoMeta,
  formatIsoFilenameLocal,
  parseTzOffsetToMinutes,
  runWithConcurrency,
  writeGpsExif,
} = require('./extract');

const videoPattern = /B\.mov$/i;
// 選取每個原始秒數的第一張可解碼畫面，再讓 image2 用秒數命名。
const secondFilter = [
  "select='gte(t,0)*if(isnan(prev_selected_t),1,gt(floor(t+0.000001),floor(prev_selected_t+0.000001)))'",
  'setpts=floor(T+0.000001)/TB',
  'settb=1/1',
].join(',');

function parseWatermark(text) {
  const match = /^(\d{4}-\d{2}-\d{2})\s+(\d{2})[:-]?(\d{2})[:-]?(\d{2})$/.exec(text.trim());
  if (!match) return null;
  const [, date, hour, minute, second] = match;
  const localIso = `${date}T${hour}:${minute}:${second}`;
  const localMs = Date.parse(`${localIso}Z`);
  if (!Number.isFinite(localMs) || new Date(localMs).toISOString().slice(0, 19) !== localIso) {
    return null;
  }
  return localIso;
}

async function readWatermark(video) {
  const frame = execFileSync('ffmpeg', [
    '-v', 'error', '-i', video, '-map', '0:v:0', '-frames:v', '1',
    '-vf', 'crop=384:64:0:0', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1',
  ]);
  const candidates = new Set();
  for (const threshold of [null, 170]) {
    let image = sharp(frame).greyscale().resize({ width: 1152 });
    if (threshold != null) image = image.threshold(threshold);
    const text = execFileSync('tesseract', [
      'stdin', 'stdout', '--psm', '7',
      '-c', 'tessedit_char_whitelist=0123456789-: ',
    ], { input: await image.negate().png().toBuffer(), encoding: 'utf8' });
    const timestamp = parseWatermark(text);
    if (timestamp) candidates.add(timestamp);
  }
  if (candidates.size !== 1) {
    throw new Error(candidates.size === 0
      ? '無法從首幀辨識有效的日期時間'
      : `兩次浮水印辨識的日期時間不同（${[...candidates].join('、')}）`);
  }
  return candidates.values().next().value;
}

function readStartTimes(file) {
  const timestamps = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!timestamps || typeof timestamps !== 'object' || Array.isArray(timestamps)) {
    throw new Error('--start-times 須為影片檔名對應當地時間的 JSON 物件');
  }
  for (const [name, timestamp] of Object.entries(timestamps)) {
    if (!videoPattern.test(name) || path.basename(name) !== name ||
        typeof timestamp !== 'string' || parseWatermark(timestamp.replace('T', ' ')) !== timestamp) {
      throw new Error(`--start-times 的項目無效：${name}，時間格式須為 YYYY-MM-DDTHH:mm:ss`);
    }
  }
  return timestamps;
}

function recoverFirstUnindexedFrame(video, output) {
  // CARDV 的 mdat 以三個長度前綴的 NAL 開頭：SPS、PPS、IDR。
  // 缺少 moov 時沒有時間表，只能確定這一幀對應影片起點。
  const buffer = Buffer.alloc(512 * 1024);
  const fd = fs.openSync(video, 'r');
  let bytesRead;
  try {
    bytesRead = fs.readSync(fd, buffer, 0, buffer.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (buffer.toString('ascii', 4, 8) !== 'ftyp' || buffer.toString('ascii', 40, 44) !== 'mdat') {
    throw new Error('MOV 缺少索引，未找到 CARDV 的影像資料起點');
  }
  const nals = [];
  let offset = 44;
  for (const type of [7, 8, 5]) {
    if (offset + 5 > bytesRead) throw new Error('缺少首幀的 H.264 資料');
    const length = buffer.readUInt32BE(offset);
    const end = offset + 4 + length;
    if (length === 0 || end > bytesRead || (buffer[offset + 4] & 31) !== type) {
      throw new Error('缺少首幀的完整 H.264 資料');
    }
    nals.push(Buffer.from([0, 0, 0, 1]), buffer.subarray(offset + 4, end));
    offset = end;
  }
  execFileSync('ffmpeg', [
    '-v', 'error', '-xerror', '-f', 'h264', '-i', 'pipe:0',
    '-frames:v', '1', '-q:v', '3', '-update', '1', output,
  ], { input: Buffer.concat(nals), stdio: ['pipe', 'ignore', 'pipe'] });
}

function extractReadableFrames(video, stage) {
  let duration;
  try {
    ({ duration } = ffprobeVideoMeta(video));
  } catch (err) {
    if (!err.message.includes('moov atom not found')) throw err;
    recoverFirstUnindexedFrame(video, path.join(stage, 'frame-000000.jpg'));
    return { expectedSeconds: null, decodeIssue: 'MOV 缺少索引，僅從原始影像資料取出首幀' };
  }

  const result = spawnSync('ffmpeg', [
    '-v', 'error', '-fflags', '+discardcorrupt', '-err_detect', 'explode',
    '-i', video, '-map', '0:v:0', '-vf', secondFilter, '-q:v', '3',
    '-fps_mode', 'passthrough', '-enc_time_base', '1:1', '-frame_pts', '1',
    path.join(stage, 'frame-%06d.jpg'),
  ], { encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'], maxBuffer: 8 * 1024 * 1024 });
  if (result.error) throw result.error;
  const stderr = result.stderr.trim();
  const corruption = stderr.match(/^.*(?:Invalid NAL unit size|corrupt input packet|Decoding error|partial file).*$/im)?.[0];
  if (result.signal || (result.status !== 0 && !corruption)) {
    throw new Error(stderr || `FFmpeg 中止（${result.signal ?? result.status}）`);
  }
  return {
    expectedSeconds: Number.isFinite(duration) && duration > 0 ? Math.ceil(duration) : null,
    decodeIssue: corruption ?? (stderr.split('\n')[0] || null),
  };
}

function findMissingSeconds(seconds, expectedSeconds) {
  if (expectedSeconds == null) return null;
  const ranges = [];
  let next = 0;
  for (const second of seconds) {
    if (second >= expectedSeconds) break;
    if (second > next) ranges.push([next, second - 1]);
    next = second + 1;
  }
  if (next < expectedSeconds) ranges.push([next, expectedSeconds - 1]);
  return ranges;
}

async function extractVideo(video, outRoot, target, offset, manualStart) {
  const start = manualStart ?? await readWatermark(video);
  const startUtcMs = Date.parse(start + offset);
  const offsetMinutes = parseTzOffsetToMinutes(offset);
  const source = manualStart ? '人工確認' : 'OCR';
  console.log(`[${path.basename(video)}] 首幀時間 ${start}${offset}（${source}）`);

  const stage = fs.mkdtempSync(path.join(outRoot, '.cardv-b-'));
  try {
    const { expectedSeconds, decodeIssue } = extractReadableFrames(video, stage);
    const frames = fs.readdirSync(stage).flatMap((name) => {
      const match = /^frame-(\d+)\.jpg$/.exec(name);
      return match ? [{ name, second: Number(match[1]) }] : [];
    }).sort((a, b) => a.second - b.second);
    if (frames.length === 0) throw new Error(decodeIssue || '沒有成功擷取任何影格');
    const missingSecondRanges = findMissingSeconds(frames.map((frame) => frame.second), expectedSeconds);
    const partial = Boolean(decodeIssue || missingSecondRanges == null || missingSecondRanges.length);

    // 所有 EXIF 寫入結束後才發布該支影片的目錄。
    let writeError;
    await runWithConcurrency(frames, 4, async ({ name, second }) => {
      try {
        const utcMs = startUtcMs + second * 1000;
        const file = path.join(stage, `${formatIsoFilenameLocal(utcMs, offsetMinutes)}.jpg`);
        fs.renameSync(path.join(stage, name), file);
        await writeGpsExif(file, { utcMs, offsetMinutes });
      } catch (err) {
        writeError ??= err;
      }
    });
    if (writeError) throw writeError;
    if (partial) {
      const report = {
        video: path.basename(video),
        start: start + offset,
        extractedImages: frames.length,
        expectedSeconds,
        missingSecondRanges,
        decodeIssue,
      };
      fs.writeFileSync(path.join(stage, 'recovery.json'), JSON.stringify(report, null, 2) + '\n');
    }
    fs.renameSync(stage, target);
    return { count: frames.length, partial };
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      video: { type: 'string', default: './MIO/CARDV' },
      out: { type: 'string', default: './cardv-b-jpg' },
      only: { type: 'string' },
      'start-times': { type: 'string' },
      offset: { type: 'string', default: '+09:00' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log('node batch-extract-cardv-b.js [--video <CARDV 目錄>] [--out <輸出目錄>] [--offset <±HH:MM>] [--only <檔名B.MOV>] [--start-times <JSON>]');
    return;
  }
  if (!/^[+-](?:[01]\d|2[0-3]):[0-5]\d$/.test(values.offset)) {
    throw new Error('--offset 須為 ±HH:MM，例如 +09:00');
  }

  const startTimes = values['start-times'] ? readStartTimes(values['start-times']) : null;
  const videos = fs.readdirSync(values.video, { withFileTypes: true })
    .filter((entry) => entry.isFile() && videoPattern.test(entry.name))
    .map((entry) => entry.name)
    .filter((name) => (!values.only || name === values.only) && (!startTimes || Object.hasOwn(startTimes, name)))
    .sort();
  if (videos.length === 0) throw new Error('找不到符合條件的 *B.MOV');

  fs.mkdirSync(values.out, { recursive: true });
  let failed = 0;
  let skipped = 0;
  let partialCount = 0;
  let images = 0;
  for (const name of videos) {
    const target = path.join(values.out, path.basename(name, path.extname(name)));
    if (fs.existsSync(target)) {
      console.log(`[${name}] 已有輸出目錄，略過`);
      skipped++;
      continue;
    }
    try {
      const { count, partial } = await extractVideo(path.join(values.video, name), values.out, target, values.offset, startTimes?.[name]);
      images += count;
      if (partial) {
        partialCount++;
        console.warn(`[${name}] 部分救回，輸出 ${count} 張 JPEG，詳見 recovery.json`);
      } else {
        console.log(`[${name}] 完成，輸出 ${count} 張 JPEG`);
      }
    } catch (err) {
      failed++;
      console.error(`[${name}] 失敗：${err.message}`);
    }
  }
  console.log(`批次完成：完整 ${videos.length - failed - skipped - partialCount} 支、部分救回 ${partialCount} 支、失敗 ${failed} 支、略過 ${skipped} 支，共 ${images} 張 JPEG`);
  if (failed) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
}).finally(() => exiftool.end());
