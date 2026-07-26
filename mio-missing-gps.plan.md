# MIO 缺少 GPS 時仍輸出照片：實作計劃

## 目標

讓 MIO 擷取流程在缺少 NMEA 檔案，或 NMEA 時間軸中缺少 GPS 點位時，仍能輸出照片。

照片輸出與時間軸獨立於 GPS 座標：

- 有 GPS：寫入時間與 GPS EXIF。
- 無 GPS：仍輸出照片，只寫入時間 EXIF。
- 不得以舊座標、`0,0` 或其他假座標填補。

## CLI

```text
--gps-policy require|optional|missing
--sample-interval <秒>
```

| 選項 | 預設 | 說明 |
|---|---|---|
| `--gps-policy` | `require` | 缺 GPS／缺 NMEA 時的輸出策略；預設維持現況 |
| `--sample-interval` | `1` | 缺 GPS 時時間軸的**秒**間隔（備援值） |

與既有校正選項的差異：

| 選項 | 單位 | 用途 |
|---|---|---|
| `--sample-step` | RMC **索引**間隔 | 校正模式：每隔 N 筆有效 RMC 抽一張 |
| `--sample-duration` / `--sample-start` | 筆數／秒 | 校正模式範圍 |
| `--sample-interval` | **秒** | 一般模式：缺 GPS 時時間往後長的間隔 |

`--sample-step` **不**用於缺 GPS 時間軸。

## Policy 行為

### `require`（現況，不變）

- 必須有 NMEA，且至少一筆有效 `$xxRMC`（狀態 `A`）。
- 僅輸出有效 GPS 點；寫入時間 + GPS EXIF。
- 無 NMEA 或無有效點：不輸出（單檔錯誤／batch 略過）。

### `optional`

- 時間軸上**每一點**都嘗試輸出。
- 有 GPS：時間 + GPS EXIF。
- 無 GPS：只寫時間 EXIF。
- GPS 恢復後繼續輸出並重新寫入 GPS。

### `missing`

- **只**輸出無 GPS 的時間點；有 GPS 的點不輸出。
- 輸出照片只寫時間 EXIF。
- GPS 恢復後停止輸出，直到下一段缺口。

## 時間軸規則

### 範圍（定案）

以**影片 duration** 為準建立時間軸（`t = 0 … duration`）：

1. 決定間隔 `intervalSec`（見下節）。
2. 候選時間點：`t = 0, intervalSec, 2*intervalSec, …`，且 `t < duration`（最後一點不超過影片長度）。
3. 有 NMEA 時：若某候選秒（或對應 UTC）落在有效 RMC 上，掛上該筆 GPS；否則 `gps: null`。
4. 無 NMEA 時：全部 `gps: null`，UTC 從 `1900-01-01 00:00:00 UTC` 起算。

有效 RMC 的 UTC 對應影片時間仍沿用現況：

```text
utc0 = 第一筆有效 RMC 的 utcMs
t_base = (rmc.utcMs - utc0) / 1000
```

無 NMEA：

```text
utcMs(t) = Date.UTC(1900, 0, 1) + t * 1000
timeSource = 'default-1900'
```

### 間隔 `intervalSec`（定案）

1. 收集連續有效 RMC 的 Δt（秒）。
2. 若 ≥ 80% 的 Δt 落在同一值（容差 50ms）→ 用該值。
3. 否則 → 使用 `--sample-interval`（預設 1）。
4. 缺口內每一步：`前一 utcMs + intervalSec * 1000`，**不得**重複前一時間。
5. 單次前後兩點的偶然 Δt 不直接採用；要用整段「可可靠推算的典型間隔」。

有 NMEA 且點落在有效 RMC：`timeSource = 'nmea'`。  
有 NMEA 但該點無 GPS（填補）：`timeSource = 'continued'`。

### Job 結構

```js
{
  frameIndex,
  t,          // 影片時間（秒），相對 t=0
  utcMs,
  timeSource: 'nmea' | 'continued' | 'default-1900',
  gps: null | { latDec, lonDec, course, speedKnots },
  gga: null | { altitudeM, hdop }
}
```

`optional`：輸出全部合法 frame 的 job。  
`missing`：只保留 `gps === null` 的 job。  
`require`：不走此時間軸填補；維持「只遍歷有效 RMC」的現況路徑。

## Frame index 規則

沿用現況：

- 整數 fps：`floor(t) * fps`（該曆秒第一幀）。
- 非整數 fps：`floor(t * fps)`。
- 套用 `--frame-offset`，結果 clamp ≥ 0。
- 重複 frame index：只輸出一次並警告。
- 超過 `maxFrame`：略過並警告。

## 與現有選項的交互（定案）

| 選項 | 行為 |
|---|---|
| 校正模式（`--sample-step` / `--sample-duration`） | **不套用** `gps-policy`；仍強制要 NMEA 與有效 RMC（現況不變） |
| `--gps-offset` | 僅作用於**有 GPS** 的點（改 EXIF 用的 RMC 索引）；`gps: null` 的點不套用、也不因此略過 |
| `--nmea`（單檔） | `require`：必填且檔案存在。`optional`/`missing`：可省略；省略或檔不存在 → 整片無 GPS + 1900 時間軸，並警告 |
| Batch `--nmea` 目錄 | 仍必填（配對用）。找不到同名 NMEA 時依 policy：`require` 略過；`optional`/`missing` 呼叫 extract 且不帶／不要求該檔 |

## EXIF 規則

所有輸出照片寫入：

- `DateTimeOriginal`、`CreateDate`、`ModifyDate`
- `OffsetTimeOriginal`（及現況同等 Offset 欄位）
- `Software`
- 既有 `Make` / `Model` / `Artist`（若有）

有 GPS 時才寫入：

- `GPSLatitude` / `GPSLatitudeRef`
- `GPSLongitude` / `GPSLongitudeRef`
- `GPSDateStamp`
- `GPSTrack` / `GPSImgDirection`
- `GPSAltitude` / `GPSDOP` / `GPSSpeed`（資料齊才寫）

無 GPS 時：上述 GPS 欄位必須不存在。  
覆寫既有 JPEG 時須先清除殘留 GPS（例如 ExifTool `-GPS:all=`），不可留下舊座標。

檔名：仍用當地牆上時間 + frame index。無 NMEA 時會出現 `1900-01-01T…` 檔名（預期行為）。

## Batch 行為

| Policy | 無對應 NMEA |
|---|---|
| `require` | 略過並警告（現況） |
| `optional` | 執行擷取；全無 GPS；1900 起算 |
| `missing` | 同上（全部視為缺 GPS） |

`batch-extract.js` 須轉發 `--gps-policy`、`--sample-interval`。

## 錯誤與摘要

- `require` 缺 NMEA／無有效 RMC：維持現況錯誤或略過。
- `optional`/`missing` 缺 NMEA：警告，註明起始時間為 `1900-01-01 00:00:00 UTC`。
- 結束摘要：`輸出總數`、`有 GPS 數`、`缺 GPS 數`、`略過數`。

## 實作切分（Node.js）

1. **`inferSampleInterval(rmcList, fallbackSec)`**  
   依 Δt 眾數（≥80%、容差 50ms）推算，否則回傳 fallback。

2. **`buildTimelineJobs({ duration, intervalSec, rmcList, gga…, policy })`**  
   產出 job 陣列；`require` 可走既有 RMC 迴圈以降低回歸風險。

3. **`buildExifTags` / `writeGpsExif`**  
   支援無 GPS；寫入前清除 `-GPS:all=`。

4. **`extract.js` CLI**  
   解析 `--gps-policy`、`--sample-interval`；一般模式接上時間軸；校正模式不動。

5. **`batch-extract.js`**  
   轉發新選項；依 policy 處理無 NMEA。

6. **測試**（`node:test`）  
   - 間隔推算與 fallback  
   - 中間缺口 `continued` 時間不重複  
   - `optional` 全輸出 / `missing` 只缺 GPS  
   - 無 GPS 時 EXIF 無 GPS 欄位  
   - `require` 行為回歸  

## 驗收條件

1. `require` 既有輸出與錯誤行為不變。
2. `optional`：有／無 GPS 時間點都輸出。
3. `missing`：只輸出無 GPS；不輸出有 GPS。
4. 中間缺口時間連續，不重複前一時間。
5. GPS 恢復後：`optional` 再寫 GPS；`missing` 停止輸出。
6. 無 NMEA：`optional`/`missing` 從 1900-01-01 00:00:00 UTC、依 `intervalSec` 覆蓋整段影片。
7. 無 GPS 照片無任何 GPS EXIF；不複製前一張座標。
8. Frame 去重、上限、`--frame-offset` 維持現況。
9. Batch 三種 policy 正確處理無對應 NMEA。
10. 校正模式不受 `gps-policy` 影響。

## 非目標（本階段不做）

- 用假座標或前一點座標填補。
- 改變校正模式行為。
- 將 `--sample-step` 複用為時間間隔。
- MOV／Sony 等非 NMEA 擷取路徑。
