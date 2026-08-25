/**
 * Panoramax CLI 外部 metadata：`panoramax.csv`（file, capture_time）。
 * @see https://docs.panoramax.fr/cli/USAGE/#external-metadata
 */

const fs = require('fs');
const path = require('path');

const PANORAMAX_CSV_FILENAME = 'panoramax.csv';
const CSV_HEADER = 'file,capture_time';

/**
 * @param {number} offsetMinutes
 * @returns {string} 例如 `+12:00`、`-05:30`
 */
function formatOffsetRfc3339(offsetMinutes) {
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  return `${sign}${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/**
 * 以 utcMs + offsetMinutes 產生含時區的 RFC 3339。
 * 非零毫秒時保留 fractional seconds。
 * @param {number} utcMs
 * @param {number} offsetMinutes
 * @returns {string | null} 無效輸入時回傳 null
 */
function formatCaptureTimeRfc3339(utcMs, offsetMinutes) {
  if (!Number.isFinite(utcMs) || !Number.isFinite(offsetMinutes)) {
    return null;
  }
  const localMs = utcMs + offsetMinutes * 60 * 1000;
  const d = new Date(localMs);
  if (Number.isNaN(d.getTime())) {
    return null;
  }
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  const y = d.getUTCFullYear();
  const mo = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  const h = d.getUTCHours();
  const mi = d.getUTCMinutes();
  const s = d.getUTCSeconds();
  const ms = d.getUTCMilliseconds();
  const frac = ms === 0 ? '' : `.${pad(ms, 3)}`;
  const off = formatOffsetRfc3339(offsetMinutes);
  return `${y}-${pad(mo)}-${pad(day)}T${pad(h)}:${pad(mi)}:${pad(s)}${frac}${off}`;
}

/**
 * @param {{ file: string, capture_time: string }[]} rows
 * @returns {{ file: string, capture_time: string }[]}
 */
function sortPanoramaxCsvRows(rows) {
  return [...rows].sort((a, b) =>
    String(a.file).localeCompare(String(b.file), 'en')
  );
}

/**
 * @param {{ file: string, capture_time: string }[]} rows
 * @returns {string} UTF-8、LF、無 BOM
 */
function buildPanoramaxCsvText(rows) {
  const sorted = sortPanoramaxCsvRows(rows);
  const lines = [CSV_HEADER];
  for (const row of sorted) {
    lines.push(`${row.file},${row.capture_time}`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * 以暫存檔 + rename 原子寫入 `<outDir>/panoramax.csv`。
 * @param {string} outDir
 * @param {{ file: string, capture_time: string }[]} rows
 * @returns {string} 寫入路徑
 */
function writePanoramaxCsv(outDir, rows) {
  if (!outDir || typeof outDir !== 'string') {
    throw new Error('無法寫入 panoramax.csv：輸出目錄無效');
  }
  fs.mkdirSync(outDir, { recursive: true });
  const target = path.join(outDir, PANORAMAX_CSV_FILENAME);
  const tmp = path.join(
    outDir,
    `.panoramax.csv.${process.pid}.${Date.now()}.tmp`
  );
  const text = buildPanoramaxCsvText(rows);
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8' });
    fs.renameSync(tmp, target);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch (_) {
      /* ignore */
    }
    throw err;
  }
  return target;
}

/**
 * @param {string} text
 * @returns {{ file: string, capture_time: string }[]}
 */
function parsePanoramaxCsv(text) {
  const raw = String(text ?? '').replace(/^\uFEFF/, '');
  const lines = raw.split(/\r?\n/);
  while (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  if (lines.length === 0) {
    throw new Error('panoramax.csv 缺少 header');
  }
  const headerCells = lines[0].split(',').map((c) => c.trim());
  const fileIdx = headerCells.indexOf('file');
  if (fileIdx < 0) {
    throw new Error('panoramax.csv header 缺少 file');
  }
  const timeIdx = headerCells.indexOf('capture_time');
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const cells = line.split(',');
    const file = cells[fileIdx]?.trim();
    if (!file) continue;
    const capture_time =
      timeIdx >= 0 ? String(cells[timeIdx] ?? '').trim() : '';
    rows.push({ file, capture_time });
  }
  return rows;
}

module.exports = {
  CSV_HEADER,
  PANORAMAX_CSV_FILENAME,
  buildPanoramaxCsvText,
  formatCaptureTimeRfc3339,
  formatOffsetRfc3339,
  parsePanoramaxCsv,
  sortPanoramaxCsvRows,
  writePanoramaxCsv,
};
