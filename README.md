# 情境感知餐廳推薦與臺中公車分析

## 期末繳交

| 項目                                        | 位置                                                                                                                                                                      |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. github with demo site                  | [GitHub](https://github.com/marukomaru777/Restaurant-Bus-Pair-Recommendation)、[Demo 版](https://demo-restaurant-bus.vercel.app)、[正式版](https://restaurant-bus.vercel.app) |
| 2. conference style draft                 | [draft.pdf](<Proposal doc/期末/draft.pdf>)                                                                                                                                |
| 3. video 10 min                           | 待補                                                                                                                                                                      |
| 4. ppt 20 pages                           | 待補                                                                                                                                                                      |
| 5. report : 專案解析 (DIC3)+ Infograph (資訊圖表) | [專案解析.pdf](<Proposal doc/期末/5.專案解析.pdf>)、[資訊圖表](<Proposal doc/期末/5.資訊圖表.png>)                                                                                           |
| 6. 對話開發 log 匯出                            | [6.開發對話紀錄.pdf](<Proposal doc/期末/6.開發對話紀錄.pdf>)                                                                                                                          |

## Proposal 階段繳交

| 繳交檔案              | 位置                                                                               |
| ----------------- | -------------------------------------------------------------------------------- |
| Proposal Document | [Proposal doc/期中/Proposal Document.pdf](<Proposal doc/期中/Proposal Document.pdf>) |
| Proposal PPT      | [Proposal doc/Proposal PPT.pdf](<Proposal doc/Proposal PPT.pdf>)                 |
| GitHub Repository | https://github.com/marukomaru777/Restaurant-Bus-Pair-Recommendation              |
| DESIGN.md         | [docs/DESIGN.md](docs/DESIGN.md)                                                 |

## 線上試用

| 版本 | 網址 | 說明 |
| --- | --- | --- |
| Demo | https://demo-restaurant-bus.vercel.app | 重播錄好的真實結果，日期固定當作 12/23 |
| 真實版 | https://restaurant-bus.vercel.app | 使用 Gemini 與即時 TDX，會用到額度 |

後端 15 分鐘沒人用會休眠，第一次打開約等一分鐘。

## 專案簡介

Restaurant-Bus-Pair-Recommendation 是物聯網應用與資料分析課程專題。系統先將約會、慶生、朋友聚餐等需求與餐廳評論語意對齊，找出候選餐廳，再分析臺中公車的步行、候車、乘車與轉乘條件，選出情境合適且方便前往的餐廳。

最終推薦單位是餐廳。交通方案參與餐廳的篩選與排序，每間餐廳附上評論依據、建議公車方案、判定結果及未知項。

使用者流程、系統流程圖，以及和 Proposal 的差異，整理在 [docs/SYSTEM_OVERVIEW.md](docs/SYSTEM_OVERVIEW.md)。

## 核心流程

1. 理解需求並確認情境、出發地、時間與必要條件。
2. 從評論與有來源的描述召回餐廳，按餐廳去重。
3. 為候選餐廳取得公車方案，建立交通與用餐時間線。
4. 以通過、不通過、不確定三值查核預算、營業與搭乘條件。
5. 每間餐廳保留合適路線，再對不同餐廳排序，輸出最多三間。
6. 依來源與判定紀錄說明推薦理由，未知項另列。

初版聚焦單次查詢。行程中監控、延誤重規劃及回程檢查為後續擴充。

## 開發者快速開始

### 1. 需要的環境

| 工具 | 版本 | 用途 |
|---|---|---|
| Python | 3.11 以上（已用 3.12 測試；`api/settings.py` 用到 `tomllib`） | 後端 API、原型、agent |
| Node.js | 18 以上（只用內建模組，不用 `npm install`） | 畫面 `web/` |
| 瀏覽器 | Chrome 等現代瀏覽器 | 地圖需要網路（Leaflet、OpenStreetMap 圖磚） |

### 2. 安裝

```bash
git clone https://github.com/marukomaru777/Restaurant-Bus-Pair-Recommendation.git
cd Restaurant-Bus-Pair-Recommendation
python3 -m venv .venv
source .venv/bin/activate          # Windows：.venv\Scripts\activate
pip install -r api/requirements.txt
cp .env.example .env               # Windows：copy .env.example .env
```

Windows 中文環境請先設 `$env:PYTHONUTF8 = "1"`，否則 pip 讀中文註解會失敗。

### 3. 設定放哪裡

| 檔案 | 放什麼 | 進 git |
|---|---|---|
| `.env` | **金鑰與系統本身的設定**：`TDX_CLIENT_ID`、`TDX_CLIENT_SECRET`、`GEMINI_API_KEY`；畫面模式 `MOCK`、錄音開關 `RECORD`、後端位址與埠（範本 `.env.example`，沒填就用預設） | 不進 |
| `config.toml` | **呼叫 API 時傳的參數與演算法參數**：TDX 網址與呼叫間隔（`[tdx]`）、用餐 90 分、召回方法、Gemini 模型、排序權重（`[ranking]`）、上車與轉乘緩衝（`[defaults]`）、agent 上限與規劃器（`[agent]`） | 進 |

環境變數優先於 `.env`（部署時在平台上設定同名變數）。`config.toml` 的值必要時可用環境變數 `區段_鍵` 臨時覆寫（例如 `DEFAULTS_MEAL_MIN=120`）。程式都透過 `api/settings.py` 取設定（`secret`、`system`、`setting`），不要自己讀檔。

金鑰申請：TDX 到 [TDX 會員中心](https://tdx.transportdata.tw/) 註冊免費會員；Gemini 到 [Google AI Studio](https://aistudio.google.com/apikey)。**沒有金鑰也能跑**，見下面的模式。

### 4. 啟動

開兩個終端機，都在 repo 根目錄、已啟用 `.venv`：

```bash
cd api && python server.py         # 後端 http://127.0.0.1:8000，API 文件 /docs
```

```bash
node web/serve.js                   # 畫面 http://localhost:5173
```

畫面標題下方會顯示目前模式。改 `.env` 的 `MOCK` 後重新整理頁面即可；改 Python 設定要重開後端。

### 5. 兩種模式（`.env` 的 `MOCK`）

| `MOCK` | 需要後端 | 需要的金鑰 | 說明 |
|---|---|---|---|
| `true`（預設） | 要 | 無 | 後端重播 `offline-data/recordings.json` 錄好的回應，不連 Gemini 與 TDX；範例欄只列有錄音的句子 |
| `false` | 要 | Gemini、TDX | Gemini 解析、agent 決定下一步、真的查 TDX（每分鐘 5 次，前 5 次不用等，出發時間要晚於現在） |

**錄音重播**：`.env` 設 `MOCK=false`、`RECORD=true` 時，AI 的回應（Gemini 解析與建議答案、agent 每一步、TDX 查核、推薦理由）會由後端存進 `offline-data/recordings.json`。之後切回 `MOCK=true`，送出同樣的句子、照同樣的方式回答，就會重播錄到的結果（畫面標示「重播」）；句子或條件不同時會說沒有錄到。錄音裡有你輸入的句子和出發地座標（含「現在位置」），要不要進 git 請自行決定。

Gemini 免費方案一天約 20 次；一次 agent 查詢約用 4–8 次。沒有 Gemini 金鑰又想走後端，可把 `config.toml [agent]` 的 `planner` 改成 `"rule"`（固定策略）。

### 6. 不開畫面直接試

```bash
cd api/core
python proto.py --context 慶生 --budget 600 --depart 2026-11-20T19:00 --origin 24.1372,120.6869 --offline   # 固定流程
python agent.py --context 慶生 --budget 400 --depart 2026-11-20T19:00 --origin 24.1372,120.6869 --offline   # agent，需要 GEMINI_API_KEY
```

### 7. 測試

每次修改後跑全部測試（都不呼叫 TDX 與 Gemini）。測試都在 `tests/`，一個模組一個檔，正式程式裡沒有測試碼：

```bash
python -m unittest discover -s tests   # 後端
node --test tests/ui.test.mjs          # 畫面
```

開發流程依 `CLAUDE.md`：TDD（先寫失敗的測試）與 Tidy First（結構與行為的修改分開 commit）。

### 8. CI/CD

推到 `main`（或開 PR）→ GitHub Actions 跑全部測試（`.github/workflows/ci.yml`）→ 通過後自動部署。後端（只有 API）在 Render，畫面在 Vercel，各分兩個環境：

| 環境 | 後端（Render，`render.yaml`） | 畫面（Vercel 專案，`web/vercel.json`） |
|---|---|---|
| Production | 真實模式：Gemini＋即時 TDX＋Neo4j，會用到額度 | `API_BASE`＝Production 後端網址、`MOCK=false` |
| Demo | 只重播 `offline-data/recordings.json`，不用金鑰 | `API_BASE`＝Demo 後端網址、`MOCK=true` |

第一次設定：

1. **Render**：登入 [Render](https://dashboard.render.com) → New → Blueprint → 選這個 repo，兩個服務會一起建好。填 Production 的金鑰（`GEMINI_API_KEY`、`TDX_CLIENT_ID`、`TDX_CLIENT_SECRET`、`HERE_API_KEY`、`NEO4J_URI`、`NEO4J_USERNAME`、`NEO4J_PASSWORD`）；`WEB_ORIGINS` 先填 `https://localhost`，第 3 步再改。記下兩個後端網址。
2. **Vercel**：登入 [Vercel](https://vercel.com/new) → 匯入這個 repo **兩次**，各建一個專案。Root Directory 選 `web`，環境變數填上表的 `API_BASE`、`MOCK`。
3. **回 Render**：把兩個服務的 `WEB_ORIGINS` 改成對應的 Vercel 網址，例如 `https://專案名.vercel.app,https://專案名-*.vercel.app`（後面那個是 PR 的預覽網址）。
4. **CI 通過才上線**：Render 已設定好；Vercel 到專案的 Settings → Deployment Checks → Add Checks → GitHub，選 `test`。

金鑰不進 git。Render 兩個免費服務共用每月 750 小時；15 分鐘沒人用會休眠，下次打開約等一分鐘，畫面會鎖住並顯示「正在喚醒伺服器」，醒了自動解鎖。

本機照舊：`node web/serve.js` 的 `/` 照 `.env` 的 `MOCK`，`/demo/` 一律重播。

### 9. 程式在哪裡

| 路徑 | 內容 |
|---|---|
| `api/` | FastAPI：`/recommend`（固定流程，對照組）、`/agent`（選餐 agent，D019）、`/parse`（一句話解析）；格式見 `docs/API.md` |
| `api/core/` | `proto.py` 召回 → 公車 → 時間線 → T／F／U → 式 4.4 排序；`agent.py` agent 工具與護欄；`retrieve.py` 召回；`parse.py`、`explain.py` Gemini 解析與說明 |
| `web/` | 畫面：左 2/3 和 AI 的對話窗（推薦結果也在對話裡）、右 1/3 範例句（D021）；說明見 `docs/開發說明.md` |
| `offline-data/` | YouTube 影片 → 餐廳語料（notebook）；`build_graph.py` 餐廳＋公車路網 → 知識圖譜 |
| `api/tdx/` | TDX 呼叫程式與回應樣本 |
| `tests/` | 測試：後端 `test_*.py`、畫面 `ui.test.mjs` |
| `docs/` | 文件：`DESIGN.md` 設計與決策、`API.md` API 格式、`開發說明.md` 各模組細節（語料、原型、畫面）、`TDX實測紀錄.md` |

## 專案內容

| 路徑                                                   | 說明                                                           |
| ---------------------------------------------------- | ------------------------------------------------------------ |
| [docs/](docs/)                                       | 設計（`DESIGN.md`）、API 格式（`API.md`）、各模組開發說明（`開發說明.md`）、TDX 實測紀錄 |
| [docs/DESIGN.md](docs/DESIGN.md)                     | 自 Proposal 階段開始維護的系統設計、資料模型、規則、決策與未決事項                       |
| [Proposal doc/latex_doc/](<Proposal doc/latex_doc/>) | 已同步修訂的正式提案 LaTeX，主文件載入摘要與第一至四章                               |


尚未建立獨立的 `specs/spec.md`。`latex_doc/README.md` 是原論文模板的使用說明。

## 文件分工

| 文件 | 回答什麼 | 維護原則 |
|---|---|---|
| 論文 | 為什麼做、相關研究、研究問題與方法 | 研究內容大幅修訂先確認文稿，再同步 LaTeX；本輪已授權的勘誤直接修正 |
| `docs/DESIGN.md` | 系統怎麼設計、理由、判定規則、決策與未決項 | 系統行為與設計決策以此為主要依據；矛盾時回報並釐清 |
| 簡報 | 用非本科生也能理解的方式呈現研究故事與設計 | 與論文、設計文件同步，保留示例與研究結果的區別 |
| README | 文件入口、專案範圍、使用方式與實際進度 | 文件或階段改變時更新 |
| 未來開發規格 | 技術棧、欄位、模組介面與實作驗收 | 建立後須與 `docs/DESIGN.md` 一致，不把尚未決定事項寫成定案 |

## 資料來源

| 用途 | 預計來源與狀態 |
|---|---|
| 評論與情境語意 | 正式來源與可使用範圍待確認；YouTube 逐字稿與留言可作補充，須區分文字類型 |
| 價格、營業、分店 | 店家官方資訊與必要人工核對 |
| 餐廳座標 | 可追溯的位置資料或現場核對，Place ID 本身不能代替座標 |
| 地點對應 | Places API，現階段規劃只持久保存 Place ID |
| 公車方案 | TDX 公共運輸旅運規劃 |
| 即時到站與狀態 | TDX 公車預估到站 N1 |
| 站位、方向、服務日、班表與站間時間 | TDX 公車資料，實際欄位及版本待介接驗證 |

來源與時間欄位的要求見 [DESIGN.md §4](docs/DESIGN.md#4-資料來源與使用邊界) 及 §11。來源入口：[TDX 旅運規劃](https://tdx.transportdata.tw/api-service/swagger/maas/4513f9d6-caae-4cf7-a50c-e7887bec804e)、[TDX 公車](https://tdx.transportdata.tw/api-service/swagger/basic/2998e851-81d0-40f5-b26d-77e2f5ac4118)、[Places API 政策](https://developers.google.com/maps/documentation/places/web-service/policies)。

Google 評論不預設為可大量保存的向量語料。影片發布時間、來源更新或觀測時間與系統取得時間分開保存。上述來源為設計規劃，尚非已完成介接。

## 修改時要一起更新的地方

以下論文路徑均位於 `latex_doc/`。

| 改了什麼 | 一併檢查 |
|---|---|
| 目標、範圍與排名單位 | `docs/DESIGN.md` §1–2、README、`abs/`、第一／四章、簡報 |
| 資料來源、API 與時間欄位 | `docs/DESIGN.md` §4、§6、§11；第四章、`ch4_data_model_entities.tex`、書目及簡報來源頁 |
| 預算、營業、步行與搭乘規則 | `docs/DESIGN.md` §7–8、§15；第四章式 4.1–4.3、三值表、演算法、流程及示例 |
| 排序、尺度與權重 | `docs/DESIGN.md` §9、§15–16；第四章式 4.4、演算法及簡報排序頁 |
| 模組與架構 | `docs/DESIGN.md` §5、§10；第四章、架構 TikZ／PNG、流程圖及簡報 |
| 文獻資料或研究限制 | 第二／三章、`ch2_article_summary.tex`、`thesis.bib`、簡報文獻與講者備註 |
| 書目語言順序或引用 | `chapters/proposal_macros.tex` 的 `nocite`、正文 `[x]`、文獻表與簡報來源編號 |
| 未決事項定案 | `docs/DESIGN.md` §15 新增決策，更新 §16 狀態，再同步受影響內容 |
| 設計文件內容 | 每次於 `docs/DESIGN.md` §17 新增變更紀錄，註明論文及簡報是否需同步 |
| 階段、摘要或預期成果 | README 狀態、`abs/`、第一／四章與簡報 |

架構圖主流程統一由左至右。論文目前直接載入 TikZ，PNG 為同步預覽。主檔尚未載入的第五、六章及舊表格不得當成本次正式提案內容。

## 撰寫與引用規則

- 論文引用限 ACL、EMNLP／NAACL、NeurIPS、ICML、ICLR、AAAI、IJCAI 與 IEEE 期刊／會議；政府資料、新聞、資料集及適用官方技術文件可保留。正文不交代此篩選規則。
- 正文以 `[x]` 數字引用，文末中文文獻在前、英文文獻在後；透過引用鍵維持對應，不手寫固定編號。
- 文獻表 Limitation 描述原論文的方法、資料或驗證限制；本專題差異放在研究缺口。取得全文後更新先前「不足以判斷」的項目。
- 分析架構用於組織推理，正式正文採連貫文獻論證，不直接搬用「觀點 A／B、Evidence、Consensus」等寫作提示標籤。
- 年份採西元，圖、表與式使用 `4.1` 等點號格式。
- 不虛構數據、來源、作者或結果；資訊不足時如實說明。
- 實驗尚未執行，預期成果與示例不可寫成實驗結論；本輪不新增評估計畫及研究限制章節。
- 餐費中點只供顯示與評分，硬預算依區間查核；最後點餐未知時沿用用餐結束不晚於打烊並揭露未確認。變更前先於 `docs/DESIGN.md` §15 新增決策。

## LaTeX 與編譯

主檔：[latex_doc/main.tex](latex_doc/main.tex)。使用者以 Overleaf 編譯；保留原主檔、模板與字型設定。

LaTeX 修改範圍限 `abs/`、`alg/`、`bib/`、`chapters/`、`figures/`、`tables/`，沿用原本風格。本次另依要求更新根目錄 README、建立 `docs/DESIGN.md` 及簡報輸出。

## 狀態

目前處於 Proposal 階段。摘要及第一至四章已同步 LaTeX，文獻限制已核對，第三章改採正式論述，架構主流程已改為由左至右。簡報提供 19 頁 PDF，`docs/DESIGN.md` 自本階段開始維護。

已有可執行的原型（`api/core/`、`api/`、`web/`），包含固定流程與選餐 agent（D019）；店家資料仍是示意資料，尚未執行實驗。正式評論來源、TDX 實際回應、技術棧、參數、權重、緩衝及部分輸入定義仍待確認，詳見 [DESIGN.md §16](docs/DESIGN.md#16-待確認事項)。文件中的示例與計畫值均不代表實測成果。
