#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { parseArgs } = require('node:util');
const sharp = require('sharp');
const { exiftool } = require('exiftool-vendored');
const {
  formatIsoFilenameLocal,
  parseTzOffsetToMinutes,
  runWithConcurrency,
  writeGpsExif,
} = require('./extract');

const videoPattern = /B\.mov$/i;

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

async function extractVideo(video, outRoot, target, offset, manualStart) {
  const start = manualStart ?? await readWatermark(video);
  const startUtcMs = Date.parse(start + offset);
  const offsetMinutes = parseTzOffsetToMinutes(offset);
  const source = manualStart ? '人工確認' : 'OCR';
  console.log(`[${path.basename(video)}] 首幀時間 ${start}${offset}（${source}）`);

  const stage = fs.mkdtempSync(path.join(outRoot, '.cardv-b-'));
  try {
    execFileSync('ffmpeg', [
      '-v', 'error', '-xerror', '-i', video, '-map', '0:v:0',
      '-vf', 'fps=1:start_time=0:round=up:eof_action=pass',
      '-q:v', '3', '-start_number', '0', path.join(stage, 'frame-%06d.jpg'),
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    const frames = fs.readdirSync(stage).filter((name) => /^frame-\d+\.jpg$/.test(name)).sort();
    if (frames.length === 0) throw new Error('沒有成功擷取任何影格');

    // FPS 濾鏡從第 0 秒開始輸出。所有 EXIF 寫入結束後才發布該支影片的目錄。
    let writeError;
    await runWithConcurrency(frames, 4, async (frame, second) => {
      try {
        const utcMs = startUtcMs + second * 1000;
        const file = path.join(stage, `${formatIsoFilenameLocal(utcMs, offsetMinutes)}.jpg`);
        fs.renameSync(path.join(stage, frame), file);
        await writeGpsExif(file, { utcMs, offsetMinutes });
      } catch (err) {
        writeError ??= err;
      }
    });
    if (writeError) throw writeError;
    fs.renameSync(stage, target);
    return frames.length;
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
  let images = 0;
  for (const name of videos) {
    const target = path.join(values.out, path.basename(name, path.extname(name)));
    if (fs.existsSync(target)) {
      console.log(`[${name}] 已有輸出目錄，略過`);
      skipped++;
      continue;
    }
    try {
      const count = await extractVideo(path.join(values.video, name), values.out, target, values.offset, startTimes?.[name]);
      images += count;
      console.log(`[${name}] 完成，輸出 ${count} 張 JPEG`);
    } catch (err) {
      failed++;
      console.error(`[${name}] 失敗：${err.message}`);
    }
  }
  console.log(`批次完成：成功 ${videos.length - failed - skipped} 支、失敗 ${failed} 支、略過 ${skipped} 支，共 ${images} 張 JPEG`);
  if (failed) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
}).finally(() => exiftool.end());
