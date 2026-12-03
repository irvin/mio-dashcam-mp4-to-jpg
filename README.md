# mio-dashcam-mp4-to-jpg

處理 MIO 行車記錄器的 NMEA / MP4 檔案，依 NMEA 點位擷取 JPEG 並寫入 **EXIF GPS** 等 metadata 欄位。

## 需求

- **Node.js** 20 以上  
- **ffmpeg**、**ffprobe**（需在 `PATH` 內）  
- 安裝後會透過 npm 取得 **ExifTool**（`exiftool-vendored`）與 **sharp**（校正模式疊印；**`--crop`** 裁切亦使用）

## 安裝

```bash
cd mio-dashcam-mp4-to-jpg
npm install
```

## 使用

以下範例以配對檔 **`FILE260403-103546F.mp4`**／**`FILE260403-103546F.NMEA`** 為例（請換成你的檔名）。

### 一般模式

每筆有效 GPS RMC 點位輸出一張圖，將 GPS 資訊寫入 EXIF 欄位。完成後會在輸出目錄自動產生 **`panoramax.csv`**（`file,capture_time`），`capture_time` 為含時區的 RFC 3339（由 job 的 UTC + `--offset` 計算），供 [Panoramax CLI](https://docs.panoramax.fr/cli/USAGE/#external-metadata) 覆寫拍攝時間（避免平台優先讀 GPS UTC）。

```bash
node extract.js \
  --video ./FILE260403-103546F.mp4 \
  --nmea ./FILE260403-103546F.NMEA \
  --out ./_out/FILE260403-103546F \
  --offset +09:00 \
  --make Mio \
  --model "MiVu 868W"
```

（亦可省略 **`--out`**，等同 **`./_out/FILE260403-103546F`**。）

### 只產生 panoramax.csv

不抽圖、不修改既有 JPEG，仍用同一套 frame／檔名／時間軸與 GPS policy 計算預計輸出清單：

```bash
node extract.js \
  --video ./FILE260403-103546F.mp4 \
  --nmea ./FILE260403-103546F.NMEA \
  --out ./_out/FILE260403-103546F \
  --offset +12:00 \
  --panoramax-csv-only
```

（`npm run csv-only -- --video …` 等同帶入 `--panoramax-csv-only`。）不可與校正參數（`--sample-duration`／`--sample-start`／`--sample-step`）併用。CSV-only 產出的是預計清單，目錄內若尚無對應 JPEG，不能直接拿去上傳。

### 批次（資料夾）

**`batch-extract.js`** 的 **`--video`**、**`--nmea`** 為**目錄**：掃描影片目錄內頂層的 **`.mp4`**，依**主檔名**在 NMEA 目錄尋找同名檔（例如 `.NMEA`／`.nmea`），逐一呼叫 **`extract.js`**。其餘選項與 **`extract.js`** 相同；若帶 **`--out <基底目錄>`**，每支影片輸出至 **`<基底目錄>/<主檔名>/`**，未帶則仍為 **`./_out/<主檔名>/`**。可加 **`--dry-run`** 僅列出配對與將執行的指令。

```bash
node batch-extract.js \
  --video ./MIO/F \
  --nmea ./MIO/NMEA \
  --offset +09:00 \
  --jpeg-quality 3 \
  --frame-offset 7 \
  --crop 2560x1355 \
  --make Mio \
  --model "MiVu 868W"
```

### CARDV 後鏡頭（首幀浮水印）

`batch-extract-cardv-b.js` 掃描指定目錄頂層的 `*B.MOV`，需要 PATH 裡有 Tesseract 和 FFmpeg。它從首幀左上角辨識日期時間，以 `--offset` 指定浮水印的時區（預設 `+09:00`），從影片第 0 秒起每秒抽一張，將時間寫入 JPEG 檔名和 EXIF。每支影片各自輸出到同名子目錄。

```bash
node batch-extract-cardv-b.js \
  --video ./MIO/CARDV \
  --only M0002B.MOV \
  --offset +09:00 \
  --out ./cardv-b-jpg
```

拿掉 `--only` 即可處理整批。已有輸出子目錄的影片會略過。遇到損壞的影像資料時，會保留原始時間軸上每秒的第一張可解碼畫面。部分救回的影片會附上 `recovery.json`，其中 `missingSecondRanges` 是從影片起點算起的缺失秒數範圍，包含頭尾兩個端點。若缺少 MOV 索引且可從原始資料解出首幀，人工時間模式會保留該張，並記錄無法判定缺失範圍。辨識失敗或沒有可讀畫面的影片會列出失敗檔名，並繼續下一支。

已有人工讀取的首幀時間時，可加上 `--start-times ./cardv-start-times.json`。JSON 格式為 `{"M0002B.MOV":"2026-10-30T17:02:24"}`，時間以 `--offset` 解讀。這個模式只處理清單上的影片，可直接用於沒有 Tesseract 的環境。

JPEG 檔名與 EXIF 由首幀時間加上 MOV 的播放時間計算。若受損檔案的播放時間軸本身與畫面浮水印不同，兩者可能有秒差。

### MOV/MP4 內嵌 GPS（不用 NMEA 側檔）

若影片本身可用 `exiftool -G1 -a -s -ee "-*gps*" <檔.MOV>` 讀出
QuickTime GPS 軌跡，可改用 **`extract-mov-gps.js`**。它會先在輸出目錄
寫出 **`<影片主檔名>.gpx`**，再依同一批 GPS 點位抽出 JPEG 並寫入 EXIF GPS。

```bash
node extract-mov-gps.js \
  --video ./NOML000256.MOV \
  --out ./_out/NOML000256 \
  --offset +09:00 \
  --jpeg-quality 3 \
  --rotate-deg 2 \
  --crop-origin 36x67 \
  --crop 1890x870 \
  --make "Action Cam"
```

批次處理資料夾：

```bash
node batch-extract-mov-gps.js \
  --video "/Volumes/Action Cam Videos/行車紀錄 - 其他/20240811-13/NOML" \
  --out ./_out/NOML \
  --offset +09:00 \
  --jpeg-quality 3 \
  --make "Action Cam"
```

常用測試選項：

- **`--dry-run`**：只列出批次會處理哪些檔案。
- **`--gpx-only`**：只輸出 GPX，不抽 JPEG。
- **`--max-points <N>`**：每支影片最多抽 N 張，適合先做短測試。
- **`--point-step <N>`**：每 N 筆 GPS 點位抽一張，適合降低輸出張數。
- **`--rotate-deg <deg>`**：抽圖後先順時針旋轉指定角度，再套用 `--crop`。
- **`--crop-origin <x>x<y>`**：裁切起點，搭配 `--crop` 使用；預設 `0x0`。

### 校正模式

- 命令列帶有 `--sample-duration` 或 `--sample-step` 等參數時，進入校正模式，在 JPEG **左下角** 另印上 **`t`、UTC、本地時間、WGS84** 資訊。

**範例（前 5 筆錨點、幀位移）：**

```bash
node extract.js \
  --video ./FILE260403-103546F.mp4 \
  --nmea ./FILE260403-103546F.NMEA \
  --out ./_out/FILE260403-103546F/calibrate \
  --sample-duration 5 \
  --sample-step 1 \
  --offset +09:00 \
  --frame-offset 7 \
  --crop 2560x1355 \
  --make Mio \
  --model "MiVu 868W"
```

**範例（全片、每隔 2 筆 GPS RMC 取一錨點）：**

```bash
node extract.js \
  --video ./FILE260403-103546F.mp4 \
  --nmea ./FILE260403-103546F.NMEA \
  --out ./_out/FILE260403-103546F/sparse \
  --sample-step 2 \
  --offset +09:00 \
  --frame-offset 7 \
  --make Mio \
  --model "MiVu 868W"
```

## 輸出目錄

- **未指定 `--out`** 時，預設寫入 **`./_out/<MP4 主檔名>/`**（主檔名＝不含副檔名，例如 `FILE260403-103546F.mp4` → `./_out/FILE260403-103546F/`）。

### 主要選項

| 選項 | 說明 |
|------|------|
| `--video` | 影片路徑（H.264 MP4 等） |
| `--nmea` | NMEA 文字檔 |
| `--out` | 輸出目錄；**省略**時為 **`./_out/<MP4 主檔名>/`** |
| `--gps-offset` | 整數 **N**；擷取幀不變，**GPS／EXIF** 改用錨點 RMC 在軌跡上前／後第 **N** 筆（`-1`＝更早一筆） |
| `--frame-offset` | 整數；在依 `t_base` 算出的 **frame_index** 上加 **N** 幀（預設 `0`）。正數寫 **`5`**，負數寫 **`-3`**；結果小於 **0** 會視為 **0**，大於 **maxFrame** 則略過該張。例：`5` 則原本 f15→f20 |
| `--rotate-deg` | 擷取後先順時針旋轉指定角度，再裁切、疊字或寫 EXIF；例：`--rotate-deg 2`。 |
| `--crop-origin` | 裁切起點 **`<x>x<y>`**；搭配 `--crop` 使用，預設 `0x0`。 |
| `--crop` | **`<寬>x<高>`**（例：`--crop 2560x1355`）；擷取後自**左上角 (0,0)** 裁出該寬高矩形（預設不裁）。若寬或高大於圖面，則裁至圖內並警告。 |
| `--offset` | 當地時區，例如 `+09:00`；用於 `DateTimeOriginal`／`OffsetTimeOriginal`（預設 `+09:00`） |
| `--jpeg-quality` | MJPEG `-q:v`，**1** 畫質最佳（預設 **1**） |
| `--gga-max-delta-ms` | 與 `$GNGGA` 合併的最大時間差（預設 **1000** ms），超過則不寫海拔／HDOP |
| `--make` / `--model` / `--artist` | 選填，寫入 EXIF（Panoramax 等較友善） |
| `--sample-duration` | **校正**：有設定時最多輸出 **`N` 筆**（整數≥1）；依 **`--sample-step`** 走 RMC 索引，先略過 `t_base < sample-start` 的錨點，再依序收錄。**須 `--nmea`**（另疊字；EXIF 與一般模式相同） |
| `--sample-start` | 校正：以 **`t_base`（秒）** 篩掉開頭錨點（預設 `0`）；與 **`--sample-duration`** 搭配時，從第一個 **`t_base ≥ sample-start`** 的錨點起算筆數 |
| `--sample-step` | **校正**：**RMC 軌跡索引間隔**（整數 **N≥1**，預設 **1**）。依 `rmcList` 取 `i = 0, N, 2N, …`。**全片校正**時必須在命令列出現本參數（例如 `--sample-step 2`） |
| `--panoramax-csv-only` | 只寫 `panoramax.csv`，不呼叫 ffmpeg、不建立／修改 JPEG |
| `--strict` | 檔名／`capture_time` 無效時改為非零結束（預設僅警告） |
| `--help` | 顯示說明 |

## 輸出檔名

一般模式：`YYYY-MM-DDTHH-mm-ss±HHMM_f#####.jpg`（**當地牆上時間**＋**與 `--offset` 相同之時區後綴**，例如 `+0900`；**非** UTC 的 `Z`，以免排序／閱讀時跨日）

同目錄另有 **`panoramax.csv`**（一般模式預設產生；校正模式不產生）。例：

```csv
file,capture_time
2026-08-14T18-06-32+1200_f00157.jpg,2026-08-14T18:06:32+12:00
```

校正模式：`calibrate_f#####_t*.***s.jpg`（檔名含 frame index 與 t_base）。

## 校正建議

1. 使用 **校正模式**（**`--sample-duration`** 限制筆數，或全片僅 **`--sample-step`**）輸出 JPEG，對疊字試 **`--gps-offset`**（見上節）。  
2. 可搭配 **`--frame-offset`** 微調實際擷取之幀；**`--crop`** 自左上裁切畫面範圍。  
3. 檢視輸出 JPEG 的 **EXIF**（UTC、座標）與畫面是否一致。  
4. **`--offset`** 請與拍攝地**時區**一致（例如日本為 `+09:00`）。

## 指令範例

```bash
node extract.js \
  --video ./FILE260403-103546F.mp4 \
  --nmea ./FILE260403-103546F.NMEA \
  --out ./_out/FILE260403-103546F \
  --offset +09:00 \
  --jpeg-quality 3 \
  --make Mio \
  --model "MiVu 868W"

node extract.js \
  --video ./FILE260403-103546F.mp4 \
  --nmea ./FILE260403-103546F.NMEA \
  --out ./_out/FILE260403-103546F/calibrate \
  --sample-duration 5 \
  --sample-step 1 \
  --offset +09:00 \
  --jpeg-quality 3 \
  --frame-offset 7 \
  --crop 2560x1355 \
  --make Mio \
  --model "MiVu 868W"

node extract.js \
  --video ./FILE260403-103546F.mp4 \
  --nmea ./FILE260403-103546F.NMEA \
  --out ./_out/FILE260403-103546F/calibrate-full \
  --sample-step 2 \
  --offset +09:00 \
  --jpeg-quality 3 \
  --frame-offset 7 \
  --make Mio \
  --model "MiVu 868W"
```

## 授權

本工具以 MIT License 授權。
