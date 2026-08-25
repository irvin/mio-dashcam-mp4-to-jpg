# Panoramax CSV 輸出：開發規格

## 1. 背景

MIO 輸出的 JPEG 內同時有：

- `DateTimeOriginal`：拍攝地當地牆上時間，例如 `18:06:32`。
- `OffsetTimeOriginal`：拍攝地時區，例如 `+12:00`。
- GPS 日期／時間：GPS 時間為 UTC，例如 `06:06:32Z`。

Panoramax 的 metadata reader 會優先讀取 GPS 日期／時間，再讀取
`DateTimeOriginal`。因此，僅修正 JPEG 的 `DateTimeOriginal` 仍可能使 Panoramax
顯示 UTC 時間。

Panoramax CLI 支援放在圖片目錄中的 `panoramax.csv`，其中的
`capture_time` 可覆寫圖片的拍攝時間：

<https://docs.panoramax.fr/cli/USAGE/#external-metadata>

## 2. 目標

1. 一般轉檔預設產生 `panoramax.csv`，不需要額外參數。
2. CSV 的時間使用含時區的 RFC 3339 格式，讓 Panoramax 使用拍攝地當地時間。
3. 新增 CSV-only 模式，只計算並產生 CSV，不實際擷取或寫入 JPEG。
4. 不改變現有 JPEG 檔名、GPS 座標、一般轉檔選項與缺 GPS policy 的既有語意。

## 3. 範圍

### 3.1 本次納入

- `extract.js` 的 MIO NMEA/MP4 一般模式。
- `batch-extract.js` 的參數轉發與批次行為。
- CSV 共用格式化、解析、寫入與測試。
- README、package script 與本規格文件。

### 3.2 本次不納入

- 不直接呼叫 Panoramax API 或 CLI 上傳。
- 不刪除或修改已上傳的 Panoramax 序列。
- 不在 CSV 中加入座標；座標仍由 JPEG EXIF 提供。
- 不處理校正模式的 `calibrate_*.jpg`。
- 不把 `GPSTimeStamp` 改成當地時間。GPS 時間仍須遵守 UTC 語意。

## 4. CSV 格式

檔名固定為：

```text
panoramax.csv
```

內容至少包含以下兩欄：

```csv
file,capture_time
2026-08-14T18-06-32+1200_f00157.jpg,2026-08-14T18:06:32+12:00
```

### 4.1 欄位規則

| 欄位 | 規則 |
|---|---|
| `file` | JPEG 的 basename；不得寫絕對路徑或其他目錄的相對路徑 |
| `capture_time` | RFC 3339 datetime，必須包含時區 offset |
| 編碼 | UTF-8、無 BOM |
| 換行 | LF |
| 排序 | 依輸出檔名的字典序，確保重複執行結果穩定 |

檔名中的 `+1200` 只屬於檔名格式；CSV 必須轉為 `+12:00`。

### 4.2 時間來源

自動輸出時，時間必須直接使用 job 的 `utcMs` 與 `--offset` 計算：

```text
capture_time = utcMs + offsetMinutes
```

不得使用：

- 作業系統本地時區。
- JPEG 的檔案修改時間。
- GPS `GPSDateTime` 或 `GPSTimeStamp` 作為當地時間。

若 `utcMs` 含有非零毫秒，CSV 應保留 RFC 3339 fractional seconds。

## 5. 一般轉檔：預設產生 CSV

### 5.1 CLI 行為

不新增啟用參數。現有命令完成後自動產生 CSV：

```bash
node batch-extract.js \
  --video ./MIO/F \
  --nmea ./MIO/NMEA \
  --offset +12:00 \
  --jpeg-quality 3 \
  --frame-offset 7 \
  --crop 2560x1355 \
  --make Mio \
  --model "MiVu 868W"
```

### 5.2 輸出位置

`extract.js`：

```text
<outDir>/panoramax.csv
```

`batch-extract.js`：

```text
<outBase>/<video-stem>/panoramax.csv
```

若未指定 `--out`，沿用目前的 `_out/<video-stem>/` 結構。

批次模式不跨影片子目錄合併 CSV。

### 5.3 資料列內容

- 僅列入實際成功完成 JPEG 擷取、轉換與 EXIF 寫入的檔案。
- 任一 JPEG 寫入失敗，不得列入 CSV。
- 若批次部分成功、部分失敗，仍寫出成功檔案的 CSV，程式最後以非零狀態結束。
- 正常模式沒有成功輸出時，CSV 仍可建立，但只包含 header。
- `default-1900` 時間軸不得產生 CSV 資料列，避免輸出虛假的 `1900` 時間。

### 5.4 既有 CSV

一般轉檔的 CSV 是轉檔產物，預設以本次成功輸出的檔案重建，並以暫存檔加 rename
方式取代舊檔。

## 6. CSV-only 模式

### 6.1 新增參數

```text
--panoramax-csv-only
```

範例：

```bash
node extract.js \
  --video ./FILE260814-180621F.mp4 \
  --nmea ./FILE260814-180621F.NMEA \
  --out ./MIO \
  --offset +12:00 \
  --panoramax-csv-only
```

### 6.2 行為

CSV-only 模式：

- 讀取影片 metadata 與 NMEA。
- 建立與一般模式相同的 jobs。
- 使用與一般模式相同的 frame index、檔名、時間與 GPS policy。
- 產生 `panoramax.csv`。
- 不呼叫 ffmpeg。
- 不建立、覆寫、裁切、旋轉或修改任何 JPEG。
- 不刪除輸出目錄中既有的 JPEG。
- 仍可使用 `--gps-policy`、`--gps-offset`、`--frame-offset`。

CSV-only 產生的是「預計輸出清單」，因為 JPEG 尚未存在，不能直接拿該目錄上傳
到 Panoramax。

### 6.3 禁止組合

以下參數與 `--panoramax-csv-only` 同時使用時必須報錯：

- `--sample-duration`
- `--sample-start`
- `--sample-step`

原因是這些參數會進入校正模式，而校正檔名不是正式 Panoramax 圖片檔名。

### 6.4 執行需求

- 仍需 `ffprobe` 取得影片長度與幀率。
- 不需執行 `ffmpeg`。
- 不需執行 JPEG transform 或 EXIF write。
- 若無法建立有效時間軸，應以非零狀態結束且不產生誤導性的 CSV 資料列。

## 7. 錯誤處理

- 無法建立輸出目錄：非零結束。
- CSV 無法寫入：非零結束。
- CSV header 缺少 `file`：非零結束。
- 時區格式錯誤：沿用既有 `--offset` 驗證規則並非零結束。
- 檔名時間無效：警告；`--strict` 模式下改為非零結束。
- 不得因 CSV 失敗而刪除或回復已成功輸出的 JPEG。

## 8. 測試要求

### 8.1 單元測試

- `UTC 06:06:32 +12:00` → `2026-08-14T18:06:32+12:00`。
- 正確處理跨日與負時區。
- `+1200` 正確轉為 `+12:00`。
- 正確保留 fractional seconds。
- CSV header、欄位順序、UTF-8 與 LF。
- 檔名排序穩定。
- 無效時間軸與 CSV 寫入錯誤的處理。

### 8.2 CLI／整合測試

- 一般轉檔不加參數也會產生 `panoramax.csv`。
- `--panoramax-csv-only` 不呼叫 ffmpeg。
- CSV-only 不產生或修改 JPEG。
- CSV-only 與實際轉檔產生相同檔名與時間資料列。
- 校正參數與 CSV-only 同時使用時失敗。
- `batch-extract.js` 正確傳遞 CSV-only 行為。
- 使用 `f00157` 驗證資料列為：

  ```csv
  2026-08-14T18-06-32+1200_f00157.jpg,2026-08-14T18:06:32+12:00
  ```

## 9. 預計修改檔案

- `/Users/Irvin/Coding/360-street-view-photos-processing/mio-dashcam-mp4-to-jpg/extract.js`
- `/Users/Irvin/Coding/360-street-view-photos-processing/mio-dashcam-mp4-to-jpg/batch-extract.js`
- 新增 CSV helper 與測試
- `/Users/Irvin/Coding/360-street-view-photos-processing/mio-dashcam-mp4-to-jpg/README.md`
- `/Users/Irvin/Coding/360-street-view-photos-processing/mio-dashcam-mp4-to-jpg/package.json`

## 10. 驗收標準

1. 使用既有轉檔命令，不加任何新參數，會產生可供 Panoramax CLI 使用的
   `panoramax.csv`。
2. `--panoramax-csv-only` 只產生 CSV，不會建立或修改 JPEG。
3. CSV 的 `capture_time` 顯示為拍攝地當地時間並包含正確 offset。
4. 所有既有測試通過，且不改變既有 JPEG 輸出與 GPS 座標行為。
