# 考量臺中公車交通便利性的用餐情境餐廳推薦

![系統功能](docs/images/features.png)

## Demo 影片

[![系統 Demo 影片](https://img.youtube.com/vi/V6yg1AYhRdo/maxresdefault.jpg)](https://youtu.be/V6yg1AYhRdo)

## 期末繳交

檔案都在 [期末繳交資料夾](Proposal%20doc/期末/)。

| 項目                        | 位置                                                                                                                                                                      |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. GitHub with demo site  | [GitHub](https://github.com/marukomaru777/restaurant-bus-recommend)、[Demo 版](https://demo-restaurant-bus.vercel.app)、[正式版](https://restaurant-bus.vercel.app) |
| 2. Conference style draft | [draft.pdf](Proposal%20doc/期末/2.draft.pdf)、[LaTeX 原始檔](Proposal%20doc/conference_paper/)                                                                                |
| 3. video 10 min           | [10分鐘報告影片](https://youtu.be/im7gGpzb2zg)                                                                                                                                |
| 4. ppt 20 pages           | [ppt 20 pages.pdf](Proposal%20doc/期末/4.ppt-20%20pages.pdf)                                                                                                              |
| 5. Report：專案解析（DIC3）＋資訊圖表 | [專案解析.pdf](Proposal%20doc/期末/5.專案解析.pdf)、[資訊圖表](Proposal%20doc/期末/5.資訊圖表.png)                                                                                           |
| 6. 對話開發 log 匯出            | [開發對話紀錄.pdf](Proposal%20doc/期末/6.開發對話紀錄.pdf)、[決策紀錄.pdf](Proposal%20doc/期末/6.決策紀錄.pdf)                                                                                   |

## 期中繳交

檔案都在 [期中繳交資料夾](Proposal%20doc/期中/)。

| 項目 | 位置 |
| --- | --- |
| Proposal Document | [Proposal Document.pdf](Proposal%20doc/期中/Proposal%20Document.pdf) |
| Proposal PPT | [Proposal PPT.pdf](Proposal%20doc/期中/Proposal%20PPT.pdf) |
| GitHub Repository | [GitHub](https://github.com/marukomaru777/Restaurant-Bus-Pair-Recommendation) |
| DESIGN.md | [docs/DESIGN.md](docs/DESIGN.md) |

## 專案簡介

輸入一句用餐需求，找出臺中符合情境、預算與營業時間，而且搭得到公車的餐廳，並追蹤要搭的那班公車。

情境由 Gemini 讀餐廳評論判斷；預算、營業時間、公車與轉乘由程式查核，AI 不能推翻程式的判定。

| 部分 | 技術 |
| --- | --- |
| 後端 | Python、FastAPI、Uvicorn |
| 前端 | HTML、CSS、JavaScript（ES modules，無框架）、Leaflet、MapLibre GL |
| AI | Gemini（google-genai） |
| 知識圖譜 | Neo4j；連不上時改讀 JSON 檔 |
| 外部資料 | TDX（公車路線、即時到站與公車位置）、HERE/Google Place（店家資料） |
| 部署 | Vercel（前端）、Render（後端）、GitHub Actions（測試） |

## 核心功能

- **一句話推薦**：解析情境、時間、預算與人數，缺的資料逐一詢問，推薦與暫定合計最多 5 家。
- **附評論依據**：每家店列出當作依據的評論原文；情境判斷引用的評論由程式核對，對不上就改判為資料不足。
- **六項查核**：情境、預算、步行與路線、上車、轉乘、營業時間，各自判定為通過、不符合或資料不足。程式查的項目有一項不符合就排除，情境不符合則列為暫定。
- **追蹤公車**：列出可搭的公車與到站時間，每分鐘更新，下車前提醒。也能不經推薦單獨使用，自己搜尋站牌、餐廳或地標當起訖點。
- **Demo 模式**：重播錄好的結果，不需要金鑰。

使用者使用流程、系統架構與系統流程見 [docs/SYSTEM_OVERVIEW.md](docs/SYSTEM_OVERVIEW.md)。

## 快速開始

需要 Python 3.11 以上、Node.js 18 以上。前端沒有套件要安裝。

### 1. 安裝

```bash
git clone https://github.com/marukomaru777/Restaurant-Bus-Pair-Recommendation.git
cd Restaurant-Bus-Pair-Recommendation
python3 -m venv .venv
source .venv/bin/activate
pip install -r api/requirements.txt
cp .env.example .env
```

Windows 的最後三行改成 `.venv\Scripts\activate`、`pip install -r api/requirements.txt`、`copy .env.example .env`。

### 2. 啟動

開兩個終端機，都在專案根目錄。第一個啟動後端：

```bash
source .venv/bin/activate
python api/server.py
```

第二個啟動前端：

```bash
node web/serve.js
```

打開 <http://localhost:5173>。API 文件在 <http://127.0.0.1:8000/docs>。

`.env.example` 預設是 Demo 模式（`MOCK=true`），點右邊的範例句就能試。要即時查詢，填好金鑰後把 `MOCK` 改成 `false`，再重開後端。

### 3. 使用範例

不開畫面，用離線樣本跑一次推薦：

```bash
python api/core/proto.py --context 慶生 --budget 600 --dine-at 2026-12-23T19:00 --origin 24.1372,120.6869 --offline
```

呼叫 API（離線樣本，不查 TDX；需要 `MOCK=false`）：

```bash
curl -X POST http://127.0.0.1:8000/recommend -H 'Content-Type: application/json' -d '{"context":"慶生","budget":600,"dine_at":"2026-12-23T19:00","origin":[24.1372,120.6869],"offline":true}'
```

其他端點見 [docs/開發說明.md](docs/開發說明.md#api)。

### 4. 測試

測試不呼叫 Gemini 與 TDX。

```bash
python -m unittest discover -s tests
node --test tests/ui.test.mjs
```

## 環境變數與設定

`.env` 放金鑰與系統設定，不進 git。已存在的環境變數優先於 `.env`。

| 變數 | 用途 | 何時需要 |
| --- | --- | --- |
| `MOCK` | `true` 重播錄好的結果；`false` 即時查詢 | 預設 `true` |
| `RECORD` | `true` 時把即時查詢的結果錄下來，供 Demo 模式重播 | 選填 |
| `TDX_CLIENT_ID`、`TDX_CLIENT_SECRET` | 查公車路線與即時到站 | `MOCK=false` |
| `GEMINI_API_KEY` | 解析需求、挑選餐廳、產生推薦理由 | `MOCK=false` |
| `HERE_API_KEY` | 補店家的營業時間、座標與地址 | 選填 |
| `NEO4J_URI`、`NEO4J_USERNAME`、`NEO4J_PASSWORD` | 連線知識圖譜；沒填就讀 JSON 檔 | 選填 |
| `GOOGLE_MAPS_API_KEY` | 重新抽取餐廳資料時查座標 | 選填 |
| `API_BASE` | 前端呼叫的後端網址 | 預設 `http://127.0.0.1:8000` |
| `API_HOST`、`API_PORT` | 後端的主機與連接埠 | 預設 `127.0.0.1`、`8000` |
| `WEB_ORIGINS` | 允許呼叫後端的網站 | 部署時 |

步行上限、排序權重、Gemini 模型等參數在 [config.toml](config.toml)。部署步驟見 [docs/開發說明.md](docs/開發說明.md#部署cicd)。

## 目錄結構

```text
.
├── api/                  後端
│   ├── server.py         API 入口
│   ├── core/             解析、召回、agent、查核與排序
│   └── tdx/              TDX 呼叫程式與回應樣本
├── web/                  前端
│   ├── home/             首頁
│   ├── chat/             推薦對話
│   ├── track/            追蹤公車
│   └── shared/           共用程式與樣式
├── offline-data/         餐廳、評論、公車路網，以及產生它們的程式
├── tests/                前後端測試
├── docs/                 系統總覽、設計與開發文件
├── Proposal doc/         期中、期末繳交檔案與論文 LaTeX
├── config.toml           演算法與 API 參數
└── render.yaml           後端部署設定
```

## 常見問題

**線上版第一次打開要等很久**
免費後端 15 分鐘沒人用就會休眠，喚醒約需一分鐘，畫面會顯示「正在喚醒伺服器」。

**Demo 模式說沒有錄到**
Demo 模式只能重播錄過的句子與條件，請點畫面上的範例句。

**查公車要等一分鐘左右**
TDX 免費方案每分鐘限 5 次查詢，超過要排隊。

**收不到公車提醒**
網頁要開著，並允許通知。手機鎖定或關掉網頁就不會提醒。

**Windows 安裝套件時出現編碼錯誤**
在 PowerShell 先執行 `$env:PYTHONUTF8 = "1"`，再安裝。
