# 推薦 API（給前端）

## 啟動

```bash
cd api
pip install -r requirements.txt   # 第一次：FastAPI、uvicorn
python server.py                  # http://127.0.0.1:8000
```

- 需要 Python 3.11 以上。
- 不是離線模式時要查 TDX，所以 repo 根目錄 `.env` 要有 TDX 金鑰（範本 `.env.example`）。`/parse` 另外要 `GEMINI_API_KEY`。
- **http://127.0.0.1:8000/docs**：Swagger 文件，每個欄位都有說明。按「Try it out」就能直接送請求看回傳，**建議先從這裡開始**。
- **Demo 模式**：API 在 `/demo/parse`、`/demo/agent` 等，一律重播錄好的回應。
- 跨來源（CORS）：本機任何 port 都能呼叫；部署時只開放 `WEB_ORIGINS` 列的網站。

## 開發畫面時請用離線模式

在請求裡加上 `"offline": true`：

- **不查 TDX，馬上回傳**。
- 所有店都套用同一條公車路線樣本，所以交通結果不是真的，但格式和真的一模一樣。

真的查 TDX 時，**免費方案每分鐘 5 次**，前 5 家幾秒就好，超過要等滿一分鐘。畫面一定要有「查詢中」的狀態。

## `GET /health`

確認伺服器活著。

```json
{ "ok": true, "data": "offline-data/restaurants.json" }
```

`data` 表示目前用哪份餐廳資料：

- `offline-data/restaurants.json`：真實影片資料。
- `api/core/restaurants_sample.json`：示意資料，有 5 家假餐廳。

## `POST /recommend`

### 請求

```json
{
  "context": "慶生",
  "budget": 600,
  "dine_at": "2026-11-20T19:00",
  "origin": [24.1372, 120.6869],
  "offline": true
}
```

| 欄位 | 必填 | 型別 | 說明 |
|---|---|---|---|
| `context` | ✅ | 字串 | 用餐情境，例如 `慶生`、`約會`、`朋友聚餐`；好幾個用「、」隔開，例如 `約會、慶生` |
| `budget` | ✅ | 正整數或 `null` | 每人預算（元）；`null` 表示不限預算（不看價格，排序也不扣） |
| `dine_at` | ✅ | 字串 | 訂位（用餐）時間，出發時間由程式回推 `YYYY-MM-DDTHH:MM`，可直接用 `<input type="datetime-local">` 的值。**不是離線模式時，必須晚於現在** |
| `origin` | ✅ | `[緯度, 經度]` | 出發地。**緯度在前**（台中約 24.1、120.6），寫反會回 400 |
| `offline` | | 布林 | 預設 `false`；開發畫面時用 `true` |
| `meal_min` | | 整數 10–300 | 用餐分鐘，預設 90 |
| `walk_min` | | 整數 1–30 | 單段步行上限分鐘，預設 10 |
| `recall_k` | | 整數 1–10 | 先依情境挑幾家再查交通，預設 5。越多越慢 |

### 回應（200）

```json
{
  "request": { "context": "慶生", "budget": 600, "dine_at": "2026-11-20T19:00", "origin": [24.1372, 120.6869],
               "meal_min": 90, "walk_min": 10, "recall_k": 5, "offline": true },
  "recommended": [ /* 餐廳，最多 3 間，已排序 */ ],
  "uncertain":   [ /* 餐廳：有條件查不到，請使用者自行確認 */ ],
  "rejected":    [ /* 餐廳：有條件不符合 */ ],
  "notes": ["offline：所有店套用同一份路線樣本，交通結果不是真的", "用餐時長未指定，假設 90 分鐘"],
  "data": "api/core/restaurants_sample.json"
}
```

- 三組都要顯示，**不要只顯示 `recommended`**。`uncertain` 的店可能其實可以去，只是缺資料，例如影片沒講價格。
- `notes` 是要讓使用者看到的提醒，請照原文顯示。
- 三組都空的時候，`notes` 最後一則會說明原因，例如語料沒有提到這個情境。

### 一間餐廳

```json
{
  "id": "R1",
  "name": "示意餐廳 A（勤美）",
  "address": "台中市西區…",
  "lat": 24.151, "lng": 120.6635,
  "state": "T",
  "relevance": 1.0,
  "score": 0.21,
  "explanation": "示意餐廳 A 的包廂「很適合慶生」，每人 450–580 元在預算內。",
  "explanation_source": "llm",
  "evidence": "包廂很適合慶生，店家會幫忙準備蛋糕",
  "counter_evidence": [],
  "price": [450, 580],
  "hours": [["11:30", "21:30"]],
  "closed_weekdays": [],
  "checks": {
    "budget":  { "state": "T", "reason": "450–580 元，在 600 元內" },
    "transit":  { "state": "T", "reason": "全程公車＋步行" },
    "boarding": { "state": "T", "reason": "309 班表 19:06 到「臺中車站(A月台)」，你 19:03 可上車；尚未確認即時到站" },
    "transfer": { "state": "T", "reason": "轉乘 0 次，每次至少留 3 分緩衝" },
    "hours":    { "state": "T", "reason": "19:23 到、20:53 吃完，21:30 打烊前" }
  },
  "route": {
    "leave_by": "2026-11-20T18:58:00", "depart": "2026-11-20T19:00:00", "arrive": "2026-11-20T19:23:32",
    "travel_min": 24, "transfers": 0, "fare": 18,
    "summary": "走 1 分，19:01 搭 309 到 中正國小(專用道)，走 8 分（19:23 到店，0 次轉乘）",
    "sections": [
      { "type": "walk", "minutes": 1, "depart": "…", "arrive": "…", "from": null, "to": "臺中車站(A月台)",
        "from_location": {"lat": 24.137199, "lng": 120.686897}, "to_location": {"lat": 24.137749, "lng": 120.686462} },
      { "type": "bus", "minutes": 14, "depart": "…", "arrive": "…", "from": "臺中車站(A月台)", "to": "中正國小(專用道)",
        "bus": "309", "headsign": "梧棲觀光漁港",
        "from_location": {"lat": 24.137749, "lng": 120.686462}, "to_location": {"lat": 24.152529, "lng": 120.667992} },
      { "type": "walk", "minutes": 8, "depart": "…", "arrive": "…", "from": "中正國小(專用道)", "to": null,
        "from_location": {"lat": 24.152529, "lng": 120.667992}, "to_location": {"lat": 24.150999, "lng": 120.663498} }
    ]
  },
  "sources": [ { "video": "https://www.youtube.com/watch?v=…", "published_at": "2025-05-28", "transcript_source": "人工字幕" } ]
}
```

| 欄位 | 說明 |
|---|---|
| `state` | `T` 通過（六項加權分數過門檻，情境查不到扣得少，見 `config.toml [checks]`）、`U` 查不到的太多、`F` 有條件不符合 |
| `explanation` | 推薦說明，只講餐廳本身（交通看 `route`），可直接顯示。**只有 `recommended` 有**，其他組是 `null`，請改顯示 `checks.*.reason` |
| `explanation_source` | `llm`：Gemini 寫的，已由程式查核數字、時間與「」引文都出自紀錄；`template`：固定模板（離線模式、Gemini 失敗或查核沒過） |
| `evidence` | 支持這個情境的原文引文，例如影片裡怎麼說，建議顯示成引號。開頭的 `【面向｜標籤】` 是標籤，可以拆開來顯示成標籤徽章 |
| `counter_evidence` | 反面的評論，例如「口味稍微偏鹹」，可以收合顯示 |
| `neutral_evidence` | 中立的評論，例如「要提早訂位」；不算優點也不算缺點 |
| `price` | `[最低, 最高]` 或 `null`（查不到） |
| `hours` | 當天營業時段，可能有多段；打烊早於開店表示營業到隔天 |
| `closed_weekdays` | 公休日，`0`＝週一、`6`＝週日 |
| `score` | 式 4.4 排序分數：情境加分，減去比預算便宜的程度、步行、候車、乘車與轉乘負擔；**只有通過的店有**，其他是 `null`。權重在 `config.toml [ranking]`，是暫定值（O006） |
| `checks` | `budget` 預算、`transit` 步行與路線、`boarding` 上車（式 4.1：趕得上且候車不超過上限，出發時間在即時範圍內用 N1 即時到站，否則用表定發車）、`transfer` 轉乘（式 4.2：次數上限與轉乘緩衝）、`hours` 營業 |
| `boarding_basis` | 上車判定的依據：`timetable` 班表（請標明尚未確認即時到站）、`live` 即時到站；沒查或不用搭公車是 `null` |
| `checks.*.reason` | 給使用者看的判定理由，請照原文顯示 |
| `route` | 公車方案；查不到時是 `null`（看 `checks.transit.reason`）。預算或營業已確定不符的店**不會去查公車**（省時間），`route` 是 `null`、`checks.transit.reason` 是「未查（其他條件已不符）」 |
| `route.sections` | 依序的每一段：`walk` 走路、`bus` 公車（`bus` 路線號、`headsign` 往哪個方向）。要畫地圖就用 `from_location` → `to_location` 連線 |
| `sources` | 資料來源影片，可以做成「看原影片」連結 |

時間都是台灣時間、不帶時區，格式 `YYYY-MM-DDTHH:MM:SS`。

### 錯誤

| 狀態碼 | 何時 | 內容 |
|---|---|---|
| 400 | 欄位缺漏或格式錯 | `{"error": "budget（每人預算，元）要是正整數，不限預算給 null"}`，可以直接顯示給使用者 |
| 404 | 路徑錯誤 | `{"error": "…"}` |
| 500 | 伺服器錯誤 | `{"error": "伺服器錯誤：…"}` |

## `POST /parse`（可選：一句話輸入）

讓使用者打一句話，例如「明天晚上七點跟女友慶生，兩個人預算一千五」，後端用 Gemini 解析成 `/recommend` 的欄位。**不想做這個也沒關係，表單照樣能用。**

```json
{ "text": "明天晚上七點跟女友慶生，兩個人預算一千五" }
```

回應：

```json
{
  "request": { "context": "慶生", "budget": 750, "dine_at": "2026-11-20T19:00" },
  "tags": { "occasions": ["慶生"], "companions": ["情侶"], "aspects": [] },
  "people": 2,
  "origin_text": null,
  "questions": [],
  "ready": true,
  "notes": ["預算 1500 元是 2 人總共，換算每人 750 元"]
}
```

- `request` 只放**確定的**欄位，可以拿來預填表單。`origin` 不會出現，出發地一樣要用定位。
- `questions` 不是空的，就依序顯示給使用者回答（`question` 可直接顯示）。使用者回答後，**把回答接在原句後面再送一次**，例如 `"原句\n每人"`。後端不記狀態。寫法見 `web/chat/app.js` 的 `runParse()`。
- `ready` 是 `true` 時，`request` 加上 `origin` 就能送 `/recommend`。
- 預算說「總共」又沒說幾個人、或沒講每人還是總共，會補問，不會亂猜。
- 每次約 5–15 秒（呼叫 Gemini），畫面要有「解析中」。
- 錯誤：`400` text 空的或超過 500 字；`502` Gemini 忙線（請使用者稍後再試或直接填表單）；`503` 伺服器沒設 `GEMINI_API_KEY`。

## `POST /agent`（選餐 agent，D019）

請求欄位同 `/recommend`，多一個 `planner`：`llm`（預設，Gemini 決定下一步）或 `rule`（固定策略：關鍵字召回 → 查前 `recall_k` 家 → 結束，不需要 Gemini）。

agent 每一步呼叫一個工具：`retrieve_candidates`（`llm`：列出所有可選的店與評論，由 Gemini 挑；`rule`：關鍵字召回）、`get_evidence`（證據圖譜）、`check_restaurants`（驗證 agent 判斷情境，程式查公車並判定 T／U／F；情境在 `checks.context`，固定流程、`rule` 與離線模式為 `null`）、`ask_user`（補問或提替代方案）、`finish`（程式依式 4.4 排序）。判定與排序都由程式產生；agent 不能自己放寬條件，要改需求只能用 `ask_user` 提議，使用者同意才套用。

回應：

| 欄位 | 說明 |
|---|---|
| `session_id` | 這次對話的 id，回答問題時要用 |
| `status` | `asking` 等使用者回答；`done` 完成；`step_limit` 步數用完，回傳目前已查證的結果 |
| `question`、`options` | `asking` 時的問題與按鈕；有 `proposal` 時按鈕固定為「同意」「不要」 |
| `proposal` | 替代方案 `{field, value}`，例如 `{"field": "dine_at", "value": "2026-11-20T19:15"}` |
| `query` | 目前的需求（同意提議後會變） |
| `trace` | Agent 過程：每一步的 `tool`、`args`、`result`；違反護欄的步驟有 `error`、沒有執行 |
| `recommended`、`uncertain`、`rejected` | 同 `/recommend`，`done`／`step_limit` 時才有 |

### `POST /agent/{session_id}/answer`

```json
{ "text": "同意", "accept": true }
```

`accept` 只在有 `proposal` 時給。回應格式同 `/agent`。對話存在伺服器記憶體，重開伺服器就沒了（回 404，請重新開始）。

## `POST /recheck`（儲存的推薦重查交通）

欄位同 `/recommend`，另加 `id`（餐廳，必填）、`relevance`（先前的情境分數，選填）與 `leave_at`（選填，改查這個時間出發的公車）。只查這一家，不呼叫 Gemini。

回應：`{ "item": 一間餐廳（格式同上）, "options": [搭法…] }`。`options` 是所有搭得到的公車，格式同 `route`。店家不存在或已停業回 404。

`to`（`[緯度, 經度]`）與 `to_name` 選填：目的地是使用者自己搜尋的地點，不是店家，這時 `id` 隨意、不看店家資料。

## `GET /direct?lat=&lng=&to_lat=&to_lng=&walk=&from_walk=`（直達的公車）

回 `{ "rides": [{ "bus", "toward", "from", "to", "from_location", "to_location", "walk_in", "walk", "minutes" }] }`：從這裡走得到的每一站，搭一班車就到目的地的公車，走路少的在前。`from_walk`（選填）：上車站最多走幾分，沒給同 `walk`。`walk_in`、`walk` 是上車前、下車後走幾分，`minutes` 是估的車程。只看知識圖譜的路網，不呼叫 TDX，有沒有車要再問 `/live`。

## `GET /shops?q=`（用店名找店）

回 `{ "shops": [{ "id", "name", "address", "lat", "lng" }] }`，最多 5 家；追蹤公車搜尋目的地用。

## `POST /live`（即時到站）

請求 `{ "buses": [{ "bus": "89", "from": "臺中車站(復興路)", "to": "興大郵局" }] }`，1–100 條，只呼叫 TDX 一次：還沒上車的只抓上車站和下車站，已經上車的（帶 `plate`）抓整條路線。回應 `updated`（HH:MM）與同順序的 `buses`，每條多 `minutes`（幾分鐘後）、`time`（還沒發車時的下一班時刻）、`status`（即將進站、末班車已過、沒有即時資料…），三者只有一個有值。另有 `plate`（下一班的車牌，沒有是 `null`）；請求帶 `plate`（已經搭上的車牌）時，多回 `ride_minutes`（那台車幾分鐘後到 `to`，TDX 沒資料是 `null`）。只查市區公車，公路客運沒有即時資料。`arrivals` 是接下來每一班的 `plate`、`minutes`（到上車站）、`to_minutes`（那台車到下車站，不知道是 `null`）。`line` 是上車站到下車站的站序（請求有帶 `plate` 才有）：`plate`、`at`（那台車下一個要到第幾站，負的＝還差幾站到上車站）、`stops`（每站 `name`、`minutes`）。

## `GET /stops?bus=&from=&to=`（經過哪些站）

回 `{ "stops": ["上車站", …, "下車站"], "points": [{ "lat", "lng" }, …], "others": [{ "bus", "toward", "to", "lat", "lng", "walk" }, …] }`，`points` 是各站座標（畫地圖用），`others` 是同一站上車、一班就能到的其他公車（`to` 在哪一站下車、`walk` 下車後走到店幾分，沒給店的座標是 `null`）；多給 `shop_lat`、`shop_lng`、`walk`（最多走幾分）時，下車後走得到店的車也算；讀離線路網 `offline-data/bus_network.json`，不呼叫 TDX；查不到就只有上下車兩站。

## 直接複製的範例

```js
async function recommend({ context, budget, dine_at, origin, offline = true }) {
  const res = await fetch("http://127.0.0.1:8000/recommend", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ context, budget, dine_at, origin, offline }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);   // 400 的訊息可以直接給使用者看
  return data;                                // { recommended, uncertain, rejected, notes, ... }
}

// 用法
const data = await recommend({ context: "慶生", budget: 600, dine_at: "2026-11-20T19:00", origin: [24.1372, 120.6869] });
console.log(data.recommended.map(r => `${r.name}：${r.route?.summary}`));
```

## 目前限制

- **出發地只吃經緯度，不要讓使用者自己打**。用瀏覽器的 `navigator.geolocation` 取得目前位置；使用者拒絕定位時，改讓他從常用地點選。寫法見 `web/chat/app.js`。定位只在 **https 或 localhost** 能用。需要輸入地址的話跟後端說。
- **情境預設是字面比對（BM25）**：`context` 用語料裡的說法比較容易對到，例如 `慶生`、`約會`、`聚餐`、`水餃`。後端可改成語意檢索（`config.toml` `[retrieval] method = "hybrid"`），查「甜點」這種評論沒寫到的詞也找得到，每次多約 1.5–4 秒（呼叫 Gemini）。召回有退回字面比對時，`notes` 會說明。
- 伺服器一次只處理一個請求，因為 TDX 免費額度的限制，所以不適合多人同時測。
