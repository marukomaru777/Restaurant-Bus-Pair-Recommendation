// 轉換與 mock 解析的檢查：cd ui && node --test
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { ApiError, getRecommendations, parseRequest } from "../web/shared/backend.js";
import { queryVariants, searchPlaces } from "../web/shared/places.js";
import { mockParse } from "../web/shared/mock_parse.js";

const mock = JSON.parse(readFileSync(new URL("./mock_result.json", import.meta.url), "utf-8"));
const query = { context: "慶生", dine_at: "2026-12-10T19:00", origin: { lat: 24.1372, lng: 120.6869 },
  budget: { amount: 600, unit: "per_person" }, walk_max_min: 10, meal_min: null, k: 5 };
const now = new Date(2026, 11, 4, 15, 0); // 週五

test("轉乘路線算得出候車時間，各段加總等於全程", async () => {
  const res = await getRecommendations(query, { mock, scenario: "rich" });
  const route = res.groups.recommended[1].route;
  assert.deepEqual(route.sections.map((s) => s.wait_min), [0, 0, 4, 0]);
  assert.equal(route.sections.reduce((sum, s) => sum + s.minutes + s.wait_min, 0), route.travel_min);
});

test("整團預算換算成每人", async () => {
  const res = await getRecommendations({ ...query, budget: { amount: 1000, unit: "group", party_size: 3 } }, { mock });
  assert.equal(res.notes[0], "預算 1000 元是 3 人總共，換算每人 333 元");
});

test("後端錯誤情境丟 ApiError", async () => {
  await assert.rejects(getRecommendations(query, { mock, scenario: "http_400" }), (e) => e instanceof ApiError && e.status === 400);
});

test("完整的一句話", () => {
  const r = mockParse("明天晚上七點跟女友慶生，兩個人預算一千五", now);
  assert.deepEqual(r.request, { context: "約會、慶生", budget: 750, dine_at: "2026-12-05T19:00" });
  assert.equal(r.ready, true);
});

test("缺欄位時追問，回答接在後面再解析", () => {
  assert.deepEqual(mockParse("三個人朋友聚餐 預算1200", now).questions.map((q) => q.field), ["budget", "dine_at"]);
  const r = mockParse("三個人朋友聚餐 預算1200\n每人\n明天晚上7點", now);
  assert.deepEqual(r.request, { context: "朋友聚餐", budget: 1200, dine_at: "2026-12-05T19:00" });
});

test("沒說幾個人預設 1 人", () => {
  for (const text of ["朋友聚餐 預算1200", "朋友聚餐 總共1200"]) {
    const r = mockParse(text, now);
    assert.equal(r.request.budget, 1200);
    assert.match(r.notes[0], /預設 1 人/);
    assert.deepEqual(r.questions.map((q) => q.field), ["dine_at"]);
  }
});

test("只是解決晚餐也算有情境", () => {
  const r = mockParse("今天晚上7點想簡單解決晚餐，200以內", now);
  assert.deepEqual(r.request, { context: "晚餐", budget: 200, dine_at: "2026-12-04T19:00" });
  assert.equal(r.ready, true);
  assert.equal(mockParse("隨便吃個飯", now).request.context, "吃飯");
  assert.equal(mockParse("慶生晚餐", now).request.context, "慶生"); // 有明確場合時優先
  assert.ok(mockParse("午餐1點", now).questions.some((q) => q.question.includes("13:00")));
});

test("門牌查不到時退而查路段，並標示是近似位置", async () => {
  assert.deepEqual(queryVariants("臺中市西區公益路68號"), ["臺中市西區公益路68號", "臺中市西區公益路", "公益路"]);
  assert.deepEqual(queryVariants("台灣大道三段99號"), ["台灣大道三段99號", "台灣大道三段", "台灣大道"]);
  const asked = [];
  const fetchFn = async (url) => { // 假服務：只認得「公益路」
    const q = new URL(url).searchParams.get("q");
    asked.push(q);
    return { ok: true, json: async () => (q === "公益路" ? [{ display_name: "公益路, 公正里, 西區", lat: "24.15", lon: "120.65" }] : []) };
  };
  const r = await searchPlaces("臺中市西區公益路68號", { fetchFn, interval: 0 });
  assert.equal(r.approximate, true);
  assert.equal(r.used, "公益路");
  assert.equal(r.places[0].lat, 24.15);
  await searchPlaces("臺中市西區公益路68號", { fetchFn, interval: 0 });
  assert.equal(asked.length, 3); // 查過的不重打
});

test("只有一個開關 mock：true 由後端重播錄音；false 用 Gemini 與即時 TDX；沒設當 true", async () => {
  const { uiConfig } = await import("../web/shared/config.js");
  const base = { apiBase: "http://127.0.0.1:8000", planner: "llm" };
  assert.deepEqual(uiConfig({}), { mock: true, record: false, ...base });
  assert.equal(uiConfig({ MOCK: "false", RECORD: "true" }).record, true);   // 錄音開關（.env 的 RECORD），預設關
  assert.equal(uiConfig({ MOCK: "true", RECORD: "true" }).record, false);   // mock 沒有 AI 回應可錄
  assert.deepEqual(uiConfig({ MOCK: "true" }), uiConfig({}));
  assert.deepEqual(uiConfig({ MOCK: "false" }), { mock: false, record: false, ...base });
  assert.equal(uiConfig({ MOCK: "false", PLANNER: "rule" }).planner, "rule");
  assert.ok(!JSON.stringify(uiConfig({ MOCK: "false", TDX_CLIENT_ID: "secret" })).includes("secret"), "機密不能送到瀏覽器");
});

test("Vercel 打包：只放畫面的檔案，設定由環境變數寫進 config.json；沒設後端網址就失敗", async () => {
  const { build } = await import("../web/build.js");
  const { mkdtemp, readdir, readFile, rm } = await import("node:fs/promises");
  const out = await mkdtemp(new URL("_tmp_dist_", import.meta.url).pathname);
  try {
    await build(out, { API_BASE: "https://bus.onrender.com", MOCK: "false" });
    const files = await readdir(out, { recursive: true });
    for (const f of ["index.html", "home/style.css", "home/page.js", "chat/index.html", "chat/app.js", "shared/style.css", "shared/config.js", "config.json", "track/index.html", "track/page.js", "track/style.css", "track/sw.js"]) assert.ok(files.includes(f), f);
    for (const f of ["serve.js", "build.js", "package.json"]) assert.ok(!files.includes(f), f);
    const cfg = JSON.parse(await readFile(`${out}/config.json`, "utf-8"));
    assert.deepEqual([cfg.apiBase, cfg.mock], ["https://bus.onrender.com", false]);
    await assert.rejects(build(out, { MOCK: "false" }), /API_BASE/);
    await assert.rejects(build(out, { API_BASE: "https://bus.onrender.com" }), /MOCK/);
  } finally {
    await rm(out, { recursive: true });
  }
});

test("後端休眠時等它醒來：馬上有回應就不打擾，太慢或沒回應才鎖畫面，等太久就放棄", async () => {
  const { waitForServer } = await import("../web/shared/backend.js");
  const never = () => new Promise(() => {});
  const run = async (answers, extra = {}) => {
    let slow = 0, at = 0;
    const ok = await waitForServer({ ping: async () => answers.shift() ?? false, onSlow: () => slow++, sleep: async (ms) => { at += ms; },
      now: () => at, slowTimer: never, ...extra });
    return [ok, slow > 0];
  };
  assert.deepEqual(await run([true]), [true, false]);
  assert.deepEqual(await run([false, false, true]), [true, true]);
  assert.deepEqual(await run([]), [false, true]);
  assert.deepEqual(await run([true], { slowTimer: async () => {}, ping: () => new Promise((r) => setTimeout(() => r(true), 5)) }), [true, true]);   // 有回應但很慢
});

test("/demo 一律重播錄音，不管 MOCK 設定", async () => {
  const { demoConfig, uiConfig } = await import("../web/shared/config.js");
  const c = demoConfig(uiConfig({ MOCK: "false", RECORD: "true", API_BASE: "http://x:1/" }));
  assert.deepEqual([c.mock, c.record, c.apiBase], [true, false, "http://x:1/demo"]);
});

test("畫面上的唯讀模式字樣", async () => {
  const { modeText, uiConfig } = await import("../web/shared/config.js");
  assert.equal(modeText(uiConfig({})), "模式：Demo（重播錄好的查詢，不呼叫 Gemini 與 TDX）");
  assert.equal(modeText(uiConfig({ MOCK: "false" })), "模式：真實（Gemini 解析與 agent＋即時查 TDX）");
  assert.equal(modeText(uiConfig({ MOCK: "false", RECORD: "true" })), "模式：真實（Gemini 解析與 agent＋即時查 TDX）・錄音中");
  assert.equal(modeText(uiConfig({})), "模式：Demo（重播錄好的查詢，不呼叫 Gemini 與 TDX）"); // 有錄音的請求會重播，畫面另外標示
});

test("系統設定（mock、mock_scenario、api_base）讀 .env；呼叫 API 的參數（agent 規劃器）讀 config.toml [agent]", async () => {
  const { parseDotenv, tomlSection, screenConfig } = await import("../web/shared/config.js");
  assert.deepEqual(parseDotenv('\uFEFF# 註解\nMOCK = "false"\n\nTDX_CLIENT_SECRET=a=b\n'), { MOCK: "false", TDX_CLIENT_SECRET: "a=b" });
  const toml = '[api]\nport = 8000\n\n[agent]   # 註解\nplanner = "rule"   # 行尾註解\n[x]\nplanner = "llm"\n';
  assert.deepEqual(tomlSection(toml, "agent"), { PLANNER: "rule" });
  const c = screenConfig({ dotenv: "MOCK=false\nAPI_BASE=http://x:1\nGEMINI_API_KEY=secret\n", toml, env: {} });
  assert.deepEqual([c.mock, c.apiBase, c.planner], [false, "http://x:1", "rule"]);
  assert.ok(!JSON.stringify(c).includes("secret"), "機密不能送到瀏覽器");
  assert.equal(screenConfig({ dotenv: "MOCK=false\n", toml: "", env: { MOCK: "true" } }).mock, true); // 行程環境變數最優先
});

test("agent（mock 資料）：一次完成，Agent 過程列出召回、查核、結束", async () => {
  const { runAgent } = await import("../web/shared/backend.js");
  const res = await runAgent(query, { mock, scenario: "rich" });
  assert.equal(res.status, "done");
  assert.deepEqual(res.trace.map((t) => t.tool), ["retrieve_candidates", "check_restaurants", "finish"]);
  assert.equal(res.result.groups.recommended.length, (await getRecommendations(query, { mock, scenario: "rich" })).groups.recommended.length);
});

test("agent（API）：先問問題，回答後完成；回答時帶 accept", async () => {
  const { runAgent, answerAgent } = await import("../web/shared/backend.js");
  const sent = [];
  const replies = [
    { session_id: "s1", status: "asking", question: "改 19:15？", options: ["同意", "不要"],
      proposal: { field: "dine_at", value: "2026-12-10T19:15" }, query: {}, trace: [{ tool: "ask_user", args: {} }], notes: [] },
    { session_id: "s1", status: "done", question: null, options: [], proposal: null, query: { meal: 90 },
      trace: [], recommended: [], uncertain: [], rejected: [], notes: ["n"] },
  ];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    sent.push([url, JSON.parse(init.body)]);
    return { ok: true, status: 200, json: async () => replies.shift() };
  };
  try {
    const asking = await runAgent(query, { source: "api", baseUrl: "http://x" });
    assert.equal(asking.status, "asking");
    assert.deepEqual(asking.options, ["同意", "不要"]);
    assert.equal(sent[0][0], "http://x/agent");
    assert.equal(sent[0][1].budget, 600);
    const done = await answerAgent(asking.sessionId, "同意", true, { baseUrl: "http://x" });
    assert.equal(sent[1][0], "http://x/agent/s1/answer");
    assert.deepEqual(sent[1][1], { text: "同意", accept: true });
    assert.equal(done.status, "done");
    assert.deepEqual(done.result.notes, ["n"]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("Agent 過程轉成給人看的步驟；護欄擋下的步驟標示出來", async () => {
  const { traceLines } = await import("../web/chat/chat.js");
  const lines = traceLines([
    { tool: "retrieve_candidates", args: {}, result: { candidates: [{ id: "R1", name: "A" }, { id: "R2", name: "B" }] } },
    { tool: "check_restaurants", args: { ids: ["R1"] }, error: "要先召回" },
    { tool: "check_restaurants", args: { ids: ["R1", "R2"] }, result: { results: [{ id: "R1", state: "T" }, { id: "R2", state: "F" }] } },
    { tool: "ask_user", args: { question: "改 19:15？", proposal: { field: "dine_at", value: "2026-12-10T19:15" } }, result: { asked: true } },
    { tool: "user_answer", args: { text: "同意", accept: true }, result: { applied: true } },
    { tool: "finish", args: {}, result: null },
  ]);
  assert.deepEqual(lines.map((l) => l.title), ["召回候選", "驗證情境、店家資料與交通", "驗證情境、店家資料與交通", "問你", "你的回答", "排序並結束"]);
  assert.equal(lines[0].detail, "找到 2 家：A、B");
  const read = traceLines([{ tool: "retrieve_candidates", args: {}, result: { candidates: [{ id: "R1", name: "A", reviews: [] }], notes: ["程式先排除 3 家：停業 3"] } }]);
  assert.equal(read[0].detail, "讀了 1 家的評論，由 AI 挑選｜程式先排除 3 家：停業 3");   // AI 自己挑時不把上百家店名列出來
  assert.ok(lines[1].blocked && lines[1].detail.includes("要先召回"));
  const again = traceLines([{ tool: "retrieve_candidates", args: {}, result: { candidates: [{ id: "ext-a1", name: "A" }] } }, { tool: "check_restaurants", args: {}, error: "ext-a1、ext-b2 已經查過" }]);
  assert.equal(again[1].detail, "護欄擋下：A、某家店 已經查過");   // 店家代號不給使用者看
  assert.equal(lines[2].detail, "A 通過、B 不通過");   // 用召回時的店名
  assert.equal(lines[3].detail, "改 19:15？（提議：訂位時間 → 2026-12-10T19:15）");
  assert.equal(lines[4].detail, "同意（已套用，重新召回與查核）");
});

test("agent 的提問：有提議時附上要改哪一項、改成什麼", async () => {
  const { agentNote } = await import("../web/chat/chat.js");
  assert.equal(agentNote({ question: "從哪裡出發？", proposal: null }), "從哪裡出發？");
  assert.equal(agentNote({ question: "都要走太遠，放寬一點？", proposal: { field: "walk", value: 15 } }),
    "都要走太遠，放寬一點？（提議：單段步行上限 → 15 分）");
  assert.equal(agentNote({ question: "晚一點出發？", proposal: { field: "dine_at", value: "2026-12-10T19:15" } }),
    "晚一點出發？（提議：訂位時間 → 12/10 19:15）");
});

test("「一個人500元」的一個人是預算人數，不是用餐場合", () => {
  assert.equal(mockParse("後天晚上六點半從勤美出發去聚餐，一個人500元", now).request.context, "聚餐");
  assert.equal(mockParse("今天晚上一個人吃飯，預算最多三百", now).request.context, "一個人"); // 單純說一個人吃飯仍是場合
});

test("聊天框：agent 查完後的回覆說明各組家數與第一名", async () => {
  const { resultMessage } = await import("../web/chat/chat.js");
  const groups = (r, u, x) => ({ recommended: Array(r).fill({ name: "示意餐廳 B" }), uncertain: Array(u).fill({}), rejected: Array(x).fill({}) });
  assert.equal(resultMessage({ status: "ok", groups: groups(2, 1, 1) }),
    "查好了：推薦 2 家、暫定 1 家、排除 1 家。第一名是「示意餐廳 B」，詳細路線在下面。");
  assert.equal(resultMessage({ status: "ok", groups: groups(0, 1, 2) }),
    "查好了：推薦 0 家、暫定 1 家、排除 2 家。沒有分數過門檻的店，我不會自己放寬條件；可以看下面的暫定，或換個條件再問我。");
  // 第一名有 AI 寫的推薦理由（已通過事實查核）就接在後面；排序仍是程式決定的
  const withWhy = groups(1, 0, 0);
  withWhy.recommended = [{ name: "示意餐廳 B", explanation: "評論提到「學生聚餐首選」。" }];
  assert.equal(resultMessage({ status: "ok", groups: withWhy }),
    "查好了：推薦 1 家、暫定 0 家、排除 0 家。第一名是「示意餐廳 B」：評論提到「學生聚餐首選」。詳細路線在下面。");
  assert.equal(resultMessage({ status: "no_candidates", groups: groups(0, 0, 0), empty_reason: null }),
    "沒有情境相符的餐廳。換個說法或情境再問我看看。");
  // 後端說明原因（例如資料裡沒有這類店、所以沒查公車）就照著說，不叫使用者換說法
  assert.equal(resultMessage({ status: "no_candidates", groups: groups(0, 0, 0), empty_reason: "資料裡沒有和「咖啡廳」相符的餐廳。" }),
    "資料裡沒有和「咖啡廳」相符的餐廳。");
});

test("聊天框只有一個輸入框：agent 在問就回 agent，解析在追問就當回答，否則是新需求", async () => {
  const { chatTarget } = await import("../web/chat/chat.js");
  assert.equal(chatTarget({ agentAsking: true, pendingQuestion: true }), "agent");
  assert.equal(chatTarget({ agentAsking: false, pendingQuestion: true }), "answer");
  assert.equal(chatTarget({ agentAsking: false, pendingQuestion: false }), "new");
});

test("右側範例：從 demo_sentences.json 取句子，照編號排", async () => {
  const { exampleSentences } = await import("../web/chat/chat.js");
  const json = JSON.parse(readFileSync(new URL("../offline-data/demo_sentences.json", import.meta.url), "utf-8"));
  const list = exampleSentences(json);
  assert.equal(list.length, json.sentences.length);
  assert.deepEqual(list[0], { id: "01", text: "明天晚上七點跟女友慶生，兩個人預算一千五" });
  assert.deepEqual(exampleSentences({ sentences: [{ id: "18", text: "b" }, { id: "02", text: "a" }] }), [{ id: "01", text: "a" }, { id: "02", text: "b" }]); // 重新編號
});

test("訊息裡提到的出發地對到常用地點：簡稱、台／臺都認得，認不得回 null", async () => {
  const { matchPlace } = await import("../web/shared/places.js");
  assert.equal(matchPlace("逢甲"), "逢甲夜市");
  assert.equal(matchPlace("勤美"), "勤美誠品");
  assert.equal(matchPlace("台中車站"), "臺中車站");
  assert.equal(matchPlace("台中火車站"), "臺中車站");
  assert.equal(matchPlace("一中"), "一中街");
  assert.equal(matchPlace("審計新村"), "審計新村");
  assert.equal(matchPlace("火星"), null);
  assert.equal(matchPlace(""), null);
  assert.equal(matchPlace(null), null);
});

test("出發地選項：現在位置、中興大學、台中火車站、勤美誠品；訊息提到中興也認得", async () => {
  const { ORIGIN_CHOICES, PRESETS, matchPlace } = await import("../web/shared/places.js");
  assert.deepEqual(ORIGIN_CHOICES.map((c) => c.label), ["現在位置", "中興大學（國光路）", "台中火車站", "勤美誠品"]);
  assert.deepEqual(PRESETS["中興大學（國光路）"], [24.1213, 120.6793]); // TDX 站牌「中興大學(國光路)」兩個方向的中點
  assert.equal(ORIGIN_CHOICES[0].place, null); // 現在位置用瀏覽器定位
  for (const c of ORIGIN_CHOICES.slice(1)) assert.ok(PRESETS[c.place], `${c.place} 要有座標`);
  assert.equal(matchPlace("中興大學"), "中興大學（國光路）");
  assert.equal(matchPlace("興大"), "中興大學（國光路）");
});

test("追問時 AI 先給建議答案，而且接回原句後解析得出來", async () => {
  const { suggestAnswer } = await import("../web/chat/chat.js");
  const s = (field, question, sentence = "") => suggestAnswer({ field, question }, sentence);
  assert.equal(s("budget", "每人預算大概多少元？"), "每人500元");
  assert.equal(s("budget", "預算 1500 元是每人還是總共？"), "總共");
  assert.equal(s("people", "預算 1500 元是總共的話，一共幾個人？"), "2個人");
  assert.equal(s("dine_at", "12/11（週五）幾點用餐？"), "晚上七點");
  assert.equal(s("dine_at", "12/11（週五）幾點用餐？", "週五中午想吃拉麵"), "中午十二點");
  assert.equal(s("dine_at", "哪一天 19:00 用餐？今天、明天，或其他日期？"), "明天");
  assert.equal(s("dine_at", "哪一天幾點用餐？"), "明天晚上七點");
  assert.equal(s("dine_at", "12/01 19:00 已經過了，要哪一天幾點用餐？"), "明天晚上七點");
  assert.equal(s("context", "想吃什麼或什麼場合？"), "聚餐");
  // 建議接回原句後 mock 解析要能補齊
  for (const [sentence, q] of [["朋友聚餐，明天晚上七點", { field: "budget", question: "每人預算大概多少元？" }],
    ["明天晚上七點約會，每人500", { field: "context", question: "想吃什麼或什麼場合？" }],
    ["朋友聚餐，每人500", { field: "dine_at", question: "哪一天幾點用餐？" }]]) {
    const r = mockParse(`${sentence}\n${suggestAnswer(q, sentence)}`, now);
    assert.ok(!r.questions.some((x) => x.field === q.field), `${sentence} → ${JSON.stringify(r.questions)}`);
  }
});

test("補問的建議答案跟著解析結果回來（API 由 Gemini 給，mock 用規則代替），畫面只讀 question.suggestion", () => {
  const r = mockParse("朋友聚餐", now);
  assert.deepEqual(r.questions.map((q) => [q.field, q.suggestion]), [["budget", "每人500元"], ["dine_at", "明天晚上七點"]]);
});

test("重播的追問：「明天」從錄音那天算，哪天打開都組得出同一個查詢", async () => {
  const { followUp } = await import("../web/shared/mock_parse.js");
  const r = { request: { context: "朋友聚餐", budget: 300 }, notes: [], recorded_at: "2026-12-10T06:30:00.000Z",
    questions: [{ field: "dine_at", question: "哪一天幾點用餐？", suggestion: "明天晚上七點" }] };
  assert.equal(followUp(r, "朋友聚餐\n明天晚上七點", new Date(r.recorded_at)).request.dine_at, "2026-12-11T19:00");
});

test("後端重播的回應，畫面標示「重播」", async () => {
  const { runAgent } = await import("../web/shared/backend.js");
  const old = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ replayed: true, status: "asking", trace: [] }) });
  try {
    assert.equal((await runAgent(query, { source: "api", baseUrl: "http://x" })).replayed, true);
  } finally {
    globalThis.fetch = old;
  }
});

test("追問的回答由程式解析：AI 第一次解析的欄位保留，只補缺的；不再呼叫 AI", async () => {
  const { followUp } = await import("../web/shared/mock_parse.js");
  const now = new Date(2026, 11, 9, 23, 0);
  const ai = { request: { context: "咖啡廳" }, tags: { occasions: [], companions: ["朋友"], aspects: [] }, people: null, origin_text: null,
    questions: [{ field: "budget", question: "每人預算大概多少元？", suggestion: "每人300元" },
      { field: "dine_at", question: "12/10（週四）幾點用餐？", suggestion: "下午三點" }], ready: false, notes: [] };
  let r = followUp(ai, "明天下午要和朋友去咖啡廳\n每人300元", now);
  assert.deepEqual(r.request, { context: "咖啡廳", budget: 300 });       // AI 的情境保留
  assert.deepEqual(r.questions.map((q) => q.field), ["dine_at"]);
  assert.equal(r.questions[0].suggestion, "下午三點");                      // 程式給建議，依「下午」
  assert.deepEqual(r.tags, ai.tags);
  r = followUp(ai, "明天下午要和朋友去咖啡廳\n每人300元\n4點", now);
  assert.deepEqual(r.request, { context: "咖啡廳", budget: 300, dine_at: "2026-12-10T16:00" });
  assert.equal(r.ready, true);
});

test("程式的建議時間依句子裡的時段：下午 → 下午三點、早上 → 早上九點", async () => {
  const { suggestAnswer } = await import("../web/chat/chat.js");
  assert.equal(suggestAnswer({ field: "dine_at", question: "12/10（週四）幾點用餐？" }, "明天下午要和朋友去咖啡廳"), "下午三點");
  assert.equal(suggestAnswer({ field: "dine_at", question: "12/10（週四）幾點用餐？" }, "明天早上吃早餐"), "早上九點");
});

test("第一次 AI 解析就給每個缺的欄位預測答案；AI 沒給的由程式補；之後逐一確認沿用 AI 的預測", async () => {
  const { followUp, withSuggestions } = await import("../web/shared/mock_parse.js");
  const now = new Date(2026, 11, 9, 23, 0);
  const sentence = "明天下午要和朋友去咖啡廳";
  const ai = { request: { context: "咖啡廳" }, tags: { occasions: [], companions: ["朋友"], aspects: [] }, people: null, origin_text: null,
    questions: [{ field: "budget", question: "每人預算大概多少元？", suggestion: "每人300元" },
      { field: "dine_at", question: "12/10（週四）幾點用餐？" }], ready: false, notes: [] };
  const first = withSuggestions(ai, sentence);
  assert.deepEqual(first.questions.map((q) => q.suggestion), ["每人300元", "下午三點"]);   // 一開始全部都有預測
  const ai2 = { ...ai, questions: [ai.questions[0], { ...ai.questions[1], suggestion: "下午兩點" }] };
  const r = followUp(withSuggestions(ai2, sentence), `${sentence}\n每人300元`, now);
  assert.deepEqual(r.questions, [{ field: "dine_at", question: "12/10（週四）幾點用餐？", suggestion: "下午兩點" }]); // 沿用 AI 的問題與預測
  const done = followUp(withSuggestions(ai2, sentence), `${sentence}\n每人300元\n下午兩點`, now);
  assert.deepEqual(done.request, { context: "咖啡廳", budget: 300, dine_at: "2026-12-10T14:00" });
  assert.equal(done.ready, true);
});

test("AI 的建議答案程式看不懂時改用程式的建議，按「是」才不會一直問同一題", async () => {
  const { followUp, withSuggestions } = await import("../web/shared/mock_parse.js");
  const sentence = "朋友聚餐，每人500元", recorded_at = "2026-12-23T04:00:00.000Z";
  const ai = { request: { context: "朋友聚餐", budget: 500 }, recorded_at, notes: [],
    questions: [{ field: "dine_at", question: "哪一天幾點用餐？", suggestion: "晚餐七點" }] };   // 沒說哪一天
  const first = withSuggestions(ai, sentence);
  assert.equal(first.questions[0].suggestion, "明天晚上七點");
  assert.equal(followUp(first, `${sentence}\n明天晚上七點`, new Date(recorded_at)).request.dine_at, "2026-12-24T19:00");
});

test("首頁：目前時間與氣溫；天氣讀不到也照樣顯示時間", async () => {
  const { homeHeader, readWeather } = await import("../web/chat/chat.js");
  const w = readWeather({ current: { temperature_2m: 22.5, weather_code: 53 } });
  assert.deepEqual(w, { temp: 22.5, text: "毛毛雨" });
  const at = new Date(2026, 11, 10, 18, 7);
  assert.equal(homeHeader(at, w), "12/10（週四）18:07｜臺中 22.5°C 毛毛雨");
  assert.equal(homeHeader(at, null), "12/10（週四）18:07｜氣溫讀不到");
});

test("首頁：依時段與氣溫產生當下的查詢；從現在（5 分鐘後）出發、預算是標明的假設", async () => {
  const { nowQuery } = await import("../web/chat/chat.js");
  const at = new Date(2026, 11, 10, 18, 7);
  const q = nowQuery(at, { temp: 24 });
  assert.equal(q.context, "晚餐");
  assert.equal(q.leave_at, "2026-12-10T18:12");    // 現在就出發：挑店要幾分鐘，所以留 5 分
  assert.equal(q.dine_at, "2026-12-10T18:42");     // 估半小時後到，只用來先排除沒開的店
  assert.equal(q.budget, 300);                    // 首頁只推 300 元以下
  assert.match(q.why, /24°C.*晚餐/);
  assert.equal(nowQuery(at, { temp: 15 }).context, "火鍋");          // 冷天正餐 → 火鍋
  assert.equal(nowQuery(at, null).context, "晚餐");
  assert.equal(nowQuery(new Date(2026, 11, 10, 12, 0), null).context, "午餐");
  assert.equal(nowQuery(new Date(2026, 11, 10, 15, 0), { temp: 15 }).context, "下午茶"); // 非正餐不改火鍋
  assert.equal(nowQuery(new Date(2026, 11, 10, 23, 0), null).context, "宵夜");
  assert.equal(nowQuery(new Date(2026, 11, 10, 0, 33), null).context, "宵夜");   // 半夜不是早餐
  assert.equal(nowQuery(new Date(2026, 11, 10, 7, 0), null).context, "早餐");
});

test("首頁天氣：向 Open-Meteo 查出發地附近（座標只到小數 2 位）；失敗回 null 不擋畫面", async () => {
  const { fetchWeather } = await import("../web/shared/backend.js");
  let url = "";
  const ok = async (u) => { url = u; return { ok: true, json: async () => ({ current: { temperature_2m: 19, weather_code: 0 } }) }; };
  assert.deepEqual(await fetchWeather([24.13721, 120.68694], ok), { temp: 19, text: "晴" });
  assert.match(url, /^https:\/\/api\.open-meteo\.com\/v1\/forecast\?latitude=24\.14&longitude=120\.69&/);
  assert.equal(await fetchWeather([24, 120], async () => { throw new Error("offline"); }), null);
  assert.equal(await fetchWeather([24, 120], async () => ({ ok: false })), null);
});

test("畫面上不用 emoji（使用者要求）：介面程式、HTML、範例句都不含 emoji", () => {
  const EMOJI = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{23E9}-\u{23FA}\u{2328}\u{231A}\u{231B}\u{26F6}]/u;
  for (const f of [...["home", "chat", "track", "shared"].flatMap((d) => readdirSync(new URL(`../web/${d}`, import.meta.url)).map((f) => `${d}/${f}`)), "index.html", "../offline-data/demo_sentences.json"]) {
    const lines = readFileSync(new URL(`../web/${f}`, import.meta.url), "utf-8").split("\n");
    const bad = lines.map((l, i) => [i + 1, l]).filter(([, l]) => EMOJI.test(l));
    assert.deepEqual(bad, [], `${f} 還有 emoji`);
  }
});

test("Agent 過程：查交通前查店家資料（HERE）補了什麼要寫出來", async () => {
  const { traceLines } = await import("../web/chat/chat.js");
  const lines = traceLines([
    { tool: "retrieve_candidates", args: {}, result: { candidates: [{ id: "R1", name: "甲" }, { id: "R2", name: "乙" }] } },
    { tool: "check_restaurants", args: { ids: ["R1", "R2"] },
      result: { lookup: [{ id: "R2", filled: ["營業時間", "座標"] }], results: [{ id: "R1", state: "T" }, { id: "R2", state: "U" }] } },
  ]);
  assert.equal(lines[1].title, "驗證情境、店家資料與交通");
  assert.equal(lines[1].detail, "補上：乙 營業時間、座標｜甲 通過、乙 不確定");
});

test("推薦時刻表：每列是名次、餐廳、路線號、上車站與時間、抵達、每人價位", async () => {
  const { timetableRows } = await import("../web/chat/chat.js");
  const walk = (start, end, minutes, from, to) => ({ type: "walk", start, end, minutes, from, to, bus: null });
  const bus = (start, end, minutes, from, to, b) => ({ type: "bus", start, end, minutes, from, to, bus: b });
  const items = [
    { name: "森川燒肉", level: "高", price: [600, 800], route: { arrive: "18:51", travel_min: 27,
      sections: [walk("18:25", "18:28", 3, "出發地", "國光路口"), bus("18:28", "18:45", 17, "國光路口", "公益忠明路口", "35"),
        bus("18:48", "18:49", 1, "公益忠明路口", "向上路", "300"), walk("18:49", "18:51", 2, "向上路", "森川燒肉")] } },
    { name: "沒路線的店", level: "中", price: null, route: null },
    { name: "隔壁的店", level: "中", price: [500, 500], route: { arrive: "18:55", travel_min: 9, sections: [walk("18:46", "18:55", 9, "出發地", "隔壁的店")] } },
  ];
  assert.deepEqual(timetableRows(items), [
    { rank: 1, name: "森川燒肉", sub: "情境符合度 高", buses: ["35", "300"], board: "國光路口 18:28", arrive: "18:51", price: "約 600–800" },
    { rank: 2, name: "沒路線的店", sub: "情境符合度 中", buses: [], board: "未取得公車方案", arrive: "—", price: "價格未知" },
    { rank: 3, name: "隔壁的店", sub: "情境符合度 中", buses: [], board: "走路 9 分", arrive: "18:55", price: "約 500" },   // 上下限一樣只寫一個數字
  ]);
});

test("第一名的路線步驟：步行、搭車（站名與時間）、抵達", async () => {
  const { routeSteps } = await import("../web/chat/chat.js");
  const route = { arrive: "18:51", sections: [
    { type: "walk", start: "18:25", minutes: 3, from: "出發地", to: "國光路口" },
    { type: "bus", start: "18:28", minutes: 17, from: "國光路口", to: "公益忠明路口", bus: "35" },
    { type: "walk", start: "18:45", minutes: 4, from: "公益忠明路口", to: "森川燒肉" }] };
  assert.equal(routeSteps(route, "中興大學（國光路）")[0].time, "18:25 中興大學（國光路）出發");
  assert.deepEqual(routeSteps(route), [
    { time: "18:25", label: "步行 3 分" },
    { time: "18:28 國光路口", bus: "35", label: "坐到 公益忠明路口・17 分" },
    { time: "18:45 公益忠明路口", label: "步行 4 分" },
    { time: "18:51", label: "抵達餐廳", end: true },
  ]);
});

test("個人化：偏好存在瀏覽器（localStorage），讀不到或格式壞了就用預設", async () => {
  const { loadPrefs, savePrefs, DEFAULT_PREFS } = await import("../web/chat/prefs.js");
  const mem = (init = {}) => { const d = { ...init }; return { getItem: (k) => d[k] ?? null, setItem: (k, v) => { d[k] = v; }, d }; };
  assert.deepEqual(loadPrefs(mem()), DEFAULT_PREFS);
  assert.deepEqual(loadPrefs(mem({ prefs: "{壞掉" })), DEFAULT_PREFS);
  const s = mem();
  savePrefs(s, { ...DEFAULT_PREFS, likes: ["火鍋", "拉麵"] });
  assert.deepEqual(loadPrefs(s).likes, ["火鍋", "拉麵"]);
  assert.deepEqual(DEFAULT_PREFS, { likes: [], avoids: [], budget: null, favorites: [], history: [], links: [] });
});

test("個人化：喜歡／避開只標示在結果上，不改程式排序（式 4.4）", async () => {
  const { prefMarks } = await import("../web/chat/prefs.js");
  const item = { name: "好日子鍋物", evidence: "湯頭很濃，適合慶生", counter_evidence: ["有點辣"], neutral_evidence: ["冬天要先訂位"] };
  assert.deepEqual(prefMarks(item, { likes: ["冬天"], avoids: [] }).likes, ["冬天"]);   // 中立的評論也看
  assert.deepEqual(prefMarks(item, { likes: ["鍋", "拉麵"], avoids: ["辣"] }), { likes: ["鍋"], avoids: ["辣"] });
  assert.deepEqual(prefMarks(item, { likes: [], avoids: [] }), { likes: [], avoids: [] });
});

test("個人化：收藏可切換；最近推薦記最新 20 筆、同一家只留最新", async () => {
  const { toggleFavorite, addHistory } = await import("../web/chat/prefs.js");
  let p = { favorites: [], history: [] };
  p = toggleFavorite(p, { id: "R1", name: "甲" });
  assert.deepEqual(p.favorites, [{ id: "R1", name: "甲" }]);
  p = toggleFavorite(p, { id: "R1", name: "甲" });
  assert.deepEqual(p.favorites, []);
  for (let i = 0; i < 25; i++) p = addHistory(p, { id: `R${i % 22}`, name: `店${i % 22}`, at: `2026-12-${String(i + 1).padStart(2, "0")}` });
  assert.equal(p.history.length, 20);
  assert.deepEqual(p.history[0], { id: "R2", name: "店2", at: "2026-12-25" });
  assert.equal(p.history.filter((h) => h.id === "R2").length, 1);
});

test("個人化：偏好的摘要（給條件與結果上方顯示）", async () => {
  const { prefsSummary } = await import("../web/chat/prefs.js");
  assert.equal(prefsSummary({ likes: ["火鍋", "拉麵"], avoids: ["辣"] }), "喜歡 火鍋、拉麵・避開 辣");
  assert.equal(prefsSummary({ likes: [], avoids: [] }), "");
});

test("個人化：收藏的影片／文章網址只收 http(s)，同網址不重複，可刪除；標出來源類型", async () => {
  const { addLink, removeLink, linkKind } = await import("../web/chat/prefs.js");
  let p = { links: [] };
  let r = addLink(p, { url: "javascript:alert(1)", note: "" }, "2026-12-10");
  assert.equal(r.error, "請貼 http 或 https 開頭的網址");
  r = addLink(p, { url: " https://www.youtube.com/watch?v=abc ", note: "想去" }, "2026-12-10");
  assert.equal(r.error, undefined);
  p = r.prefs;
  assert.deepEqual(p.links, [{ url: "https://www.youtube.com/watch?v=abc", note: "想去", at: "2026-12-10", status: "未處理" }]);
  assert.equal(addLink(p, { url: "https://www.youtube.com/watch?v=abc" }, "2026-12-11").error, "這個網址已經收藏過了");
  p = addLink(p, { url: "https://example.com/post" }, "2026-12-11").prefs;
  assert.equal(p.links[0].url, "https://example.com/post");
  assert.equal(removeLink(p, "https://www.youtube.com/watch?v=abc").links.length, 1);
  assert.equal(linkKind("https://youtu.be/x"), "影片");
  assert.equal(linkKind("https://www.youtube.com/watch?v=x"), "影片");
  assert.equal(linkKind("https://example.com/a"), "文章");
});

test("個人化：喜歡吃／避開用標籤新增，可一次貼多個（頓號、逗號、空白分開），重複的不再加", async () => {
  const { addTags } = await import("../web/chat/prefs.js");
  assert.deepEqual(addTags(["火鍋"], " 拉麵、火鍋, 燒肉  壽司 "), ["火鍋", "拉麵", "燒肉", "壽司"]);
  assert.deepEqual(addTags(["火鍋"], "   "), ["火鍋"]);
});

test("個人化：喜歡吃／避開一起送給 agent（/agent 的 likes、avoids）；沒設定就不帶", async () => {
  const { runAgent } = await import("../web/shared/backend.js");
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    sent.push(JSON.parse(init.body));
    return { ok: true, status: 200, json: async () => ({ session_id: "s", status: "done", options: [], query: {}, trace: [],
      recommended: [], uncertain: [], rejected: [], notes: [] }) };
  };
  try {
    await runAgent(query, { source: "api", baseUrl: "http://x", prefs: { likes: ["火鍋"], avoids: ["辣"] } });
    await runAgent(query, { source: "api", baseUrl: "http://x", prefs: { likes: [], avoids: [] } });
    await runAgent(query, { source: "api", baseUrl: "http://x" });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.deepEqual([sent[0].likes, sent[0].avoids], [["火鍋"], ["辣"]]);
  assert.ok(!("likes" in sent[1]) && !("avoids" in sent[1]));
  assert.ok(!("likes" in sent[2]));
});

test("評論開頭的【面向｜標籤】拆成標籤，不混在心得文字裡；沒有標籤、反證也一樣", async () => {
  const { splitReview } = await import("../web/shared/backend.js");
  assert.deepEqual(splitReview("【用餐氛圍｜約會、情侶（推論）】環境優美"), { aspect: "用餐氛圍", tags: ["約會", "情侶（推論）"], text: "環境優美" });
  assert.deepEqual(splitReview("【料理風味】湯很好喝"), { aspect: "料理風味", tags: [], text: "湯很好喝" });
  assert.deepEqual(splitReview("【料理風味】那個湯…很好喝齁", "湯頭很好喝。"), { aspect: "料理風味", tags: [], text: "湯頭很好喝。", original: "那個湯…很好喝齁" });
  assert.deepEqual(splitReview("沒有標籤"), { aspect: null, tags: [], text: "沒有標籤" });
});

test("路線步驟：要等車時在上車前多一步「候車 N 分」，不用等就不寫", async () => {
  const { routeSteps } = await import("../web/chat/chat.js");
  const route = { arrive: "18:56", sections: [
    { type: "walk", start: "18:22", end: "18:25", minutes: 3, wait_min: 0, from: "出發地", to: "國光路口" },
    { type: "bus", start: "18:28", end: "18:45", minutes: 17, wait_min: 3, from: "國光路口", to: "公益路口", bus: "35" },
    { type: "bus", start: "18:45", end: "18:56", minutes: 11, wait_min: 0, from: "公益路口", to: "勤美", bus: "81" }] };
  assert.deepEqual(routeSteps(route).map((s) => `${s.time}｜${s.label}`), [
    "18:22｜步行 3 分", "18:25 國光路口｜候車 3 分", "18:28 國光路口｜坐到 公益路口・17 分",
    "18:45 公益路口｜坐到 勤美・11 分", "18:56｜抵達餐廳"]);
});

test("搭公車那一步寫出往哪個方向", async () => {
  const { routeSteps } = await import("../web/chat/chat.js");
  const route = { arrive: "18:51", sections: [{ type: "bus", start: "18:28", minutes: 17, from: "國光路口", to: "公益忠明路口", bus: "35", headsign: "僑光科技大學" }] };
  assert.equal(routeSteps(route)[0].label, "往僑光科技大學，坐到 公益忠明路口・17 分");
});

test("沒說預算：問的時候可以選不限預算、用建議的金額、或自己輸入；建議金額以「我的偏好」優先", async () => {
  const { budgetChoices } = await import("../web/chat/chat.js");
  const ask = { field: "budget", question: "每人預算大概多少元？", suggestion: "每人150元" };
  assert.deepEqual(budgetChoices(ask, { budget: null }), [["不限預算", "不限預算"], ["用每人 150 元", "每人150元"], ["其他", null]]);
  assert.deepEqual(budgetChoices(ask, { budget: 250 })[1], ["用每人 250 元", "每人250元"]);
  // 有寫金額但不清楚是每人還是總共、幾個人：照原本的方式問
  assert.equal(budgetChoices({ field: "budget", question: "預算 800 元是每人還是總共？", suggestion: "總共" }, {}), null);
  assert.equal(budgetChoices({ field: "people", question: "預算 800 元是總共的話，一共幾個人？" }, {}), null);
});

test("回答不限預算：預算是 null，不再追問，送給後端也是 null", async () => {
  const { followUp, mockParse } = await import("../web/shared/mock_parse.js");
  const { runAgent } = await import("../web/shared/backend.js");
  const { toPlan } = await import("../web/chat/saved.js");
  const ai = { request: { context: "約會", dine_at: "2026-12-24T19:00" }, questions: [{ field: "budget", question: "每人預算大概多少元？" }], notes: [] };
  const r = followUp(ai, "明天晚上七點約會\n不限預算", new Date(2026, 11, 23, 12));
  assert.deepEqual([r.request.budget, r.ready], [null, true]);
  assert.equal(mockParse("約會，預算不限", new Date(2026, 11, 23)).request.budget, null);
  for (const t of ["不限預算\n12:00", "預算不限 中午12點", "不限預算，十二點"]) assert.equal(mockParse(`明天吃小吃\n${t}`, new Date(2026, 11, 23)).request.budget, null, t);   // 時間不是金額
  assert.equal(mockParse("約會 不限預算\n每人500元", new Date(2026, 11, 23)).request.budget, 500);   // 改口以金額為準
  const q = { ...query, budget: { amount: null, unit: "none" } };
  assert.equal(toPlan({ ...q, dine_at: "2026-12-24T19:00" }, "勤美").budget, null);
  assert.equal(toPlan({ ...q, budget: null, dine_at: "2026-12-24T19:00" }, "勤美").budget, null);
  const real = globalThis.fetch;
  let sent;
  globalThis.fetch = async (_, o) => { sent = JSON.parse(o.body); throw new Error("stop"); };
  try { await runAgent(q, { source: "api", baseUrl: "http://x" }).catch(() => {}); } finally { globalThis.fetch = real; }
  assert.equal(sent.budget, null);
});

test("首頁自動推薦：預算只當上限，送給後端；一般查詢不帶", async () => {
  const { nowQuery } = await import("../web/chat/chat.js");
  const { runAgent } = await import("../web/shared/backend.js");
  assert.equal(nowQuery(new Date(2026, 11, 10, 18, 0), null).cap_only, true);
  const real = globalThis.fetch, sent = [];
  globalThis.fetch = async (_, o) => { sent.push(JSON.parse(o.body)); throw new Error("stop"); };
  try { for (const q of [{ ...query, cap_only: true }, query]) await runAgent(q, { source: "api", baseUrl: "http://x" }).catch(() => {}); } finally { globalThis.fetch = real; }
  assert.equal(sent[0].cap_only, true);
  assert.equal("cap_only" in sent[1], false);
});

test("首頁自動推薦：偏好有設預算就用偏好的", async () => {
  const { nowQuery, HOME_BUDGET } = await import("../web/chat/chat.js");
  const at = new Date(2026, 11, 10, 18, 0);
  assert.equal(nowQuery(at, null, 250).budget, 250);
  assert.equal(nowQuery(at, null).budget, HOME_BUDGET);
});

const memStore = (d = {}) => ({ getItem: (k) => d[k] ?? null, setItem: (k, v) => { d[k] = v; }, d });

test("儲存推薦：agent 與固定流程的查詢都整理成同一種用餐計畫", async () => {
  const { toPlan } = await import("../web/chat/saved.js");
  const plan = { context: "約會", budget: 500, dine_at: "2026-12-11T18:00", origin: { lat: 24.15, lng: 120.66 }, originLabel: "勤美", walk: 10, meal: 90 };
  assert.deepEqual(toPlan({ context: "約會", budget: 500, dine_at: "2026-12-11T18:00", origin: "24.15,120.66", walk: 10, meal: 90 }, "勤美"), plan);
  assert.deepEqual(toPlan({ context: "約會", budget: { amount: 1000, unit: "group", party_size: 2 }, dine_at: "2026-12-11T18:00",
    origin: { lat: 24.15, lng: 120.66 }, walk_max_min: 10, meal_min: null }, "勤美"), plan);
});

test("儲存推薦：新的放前面、最多 20 筆、可刪除；壞掉或存不下不影響推薦", async () => {
  const { addSaved, loadSaved, removeSaved } = await import("../web/chat/saved.js");
  const s = memStore();
  for (let i = 0; i < 25; i++) addSaved(s, { id: `s${i}` });
  assert.equal(loadSaved(s).length, 20);
  assert.equal(loadSaved(s)[0].id, "s24");
  removeSaved(s, "s24");
  assert.equal(loadSaved(s)[0].id, "s23");
  assert.deepEqual(loadSaved(memStore({ saved: "{壞掉" })), []);
  assert.deepEqual(loadSaved(memStore({ saved: '{"a":1}' })), []);
  assert.equal(addSaved({ getItem: () => null, setItem: () => { throw new Error("滿了"); } }, { id: "x" }), false);
});

test("儲存推薦：只存有推薦或暫定店家的結果，不存很大的 Agent 過程", async () => {
  const { toSaved } = await import("../web/chat/saved.js");
  const at = new Date(2026, 11, 10, 5, 0);
  const query = { context: "約會", budget: 500, dine_at: "2026-12-11T18:00", origin: "24.15,120.66", walk: 10, meal: 90 };
  const res = (groups) => ({ query, trace: [{ tool: "x" }], result: { notes: [], groups: { recommended: [], uncertain: [], rejected: [], ...groups } } });
  assert.equal(toSaved(res({ rejected: [{ id: "R1" }] }), "勤美", at), null);
  const s = toSaved(res({ recommended: [{ id: "R1" }] }), "勤美", at);
  assert.equal(s.plan.context, "約會");
  assert.equal(s.result.groups.recommended[0].id, "R1");
  assert.equal(s.at, at.getTime());
  assert.ok(!("trace" in s));
});

test("儲存推薦：標今天、明天；查公車一律從現在出發", async () => {
  const { dayLabel, loadSaved } = await import("../web/chat/saved.js");
  const { recheckTimes } = await import("../web/track/track.js");
  const plan = { dine_at: "2026-12-11T18:00" };
  assert.equal(dayLabel(plan, new Date(2026, 11, 11, 8, 0)), "今天");
  assert.equal(dayLabel(plan, new Date(2026, 11, 10, 8, 0)), "明天");
  assert.equal(dayLabel(plan, new Date(2026, 11, 12, 8, 0)), "已過");
  assert.equal(dayLabel(plan, new Date(2026, 11, 1, 8, 0)), "");
  // 2 分鐘後：TDX 不收過去的時間，查詢本身也要幾秒
  assert.deepEqual(recheckTimes(new Date(2026, 11, 10, 14, 50, 30)), { dine_at: "2026-12-10T14:52", leave_at: "2026-12-10T14:52" });
  // 改名前存的（depart）照樣讀得到
  assert.equal(loadSaved(memStore({ saved: '[{"id":"a","plan":{"depart":"2026-12-11T19:00"}}]' }))[0].plan.dine_at, "2026-12-11T19:00");
});

test("查公車：先問有哪些搭法；店家條件不符（例如沒開）才提醒", async () => {
  const { recheckShop } = await import("../web/shared/backend.js");
  const raw = mock.scenarios.all_kinds.recommended[0];
  const item = { id: raw.id, name: raw.name, relevance: 0.8 };
  const plan = { context: "約會", budget: 500, origin: { lat: 24.15, lng: 120.66 }, walk: 10, meal: 60 };
  let sent, checks = {};
  const old = globalThis.fetch;
  globalThis.fetch = async (url, o) => { sent = { url, body: JSON.parse(o.body) }; return { ok: true, status: 200,
    json: async () => ({ options: [raw.route], item: { ...raw, checks: { ...raw.checks, ...checks } } }) }; };
  try {
    let r = await recheckShop(item, plan, { dine_at: "2026-12-11T18:00", leave_at: "2026-12-11T17:12" }, { baseUrl: "http://x" });
    assert.equal(sent.url, "http://x/recheck");
    assert.deepEqual(sent.body, { id: raw.id, relevance: 0.8, context: "約會", budget: 500, dine_at: "2026-12-11T18:00", leave_at: "2026-12-11T17:12", origin: [24.15, 120.66], walk_min: 10, meal_min: 60, offline: false });
    assert.equal(r.options.length, 1);
    assert.ok(r.options[0].sections.some((s) => s.bus));
    assert.deepEqual(r.warnings, []);
    checks = { hours: { state: "F", reason: "週五公休" } };
    r = await recheckShop(item, plan, { dine_at: "2026-12-11T18:00", leave_at: "2026-12-11T17:12" }, { baseUrl: "http://x" });
    assert.deepEqual(r.warnings, ["現在出發的話：週五公休"]);
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ options: [], item: { ...raw, checks: { ...raw.checks, ...checks, transit: { state: "U", reason: "未查（其他條件已不符）" } } } }) });
    r = await recheckShop(item, plan, { dine_at: "2026-12-11T18:00", leave_at: "2026-12-11T17:12" }, { baseUrl: "http://x" });
    assert.deepEqual(r.warnings, ["現在出發的話：週五公休"]);   // 「未查」對使用者沒有用
  } finally {
    globalThis.fetch = old;
  }
});

test("現在出發的查詢：leave_at 送給後端，結果不寫訂位時間", async () => {
  const { runAgent } = await import("../web/shared/backend.js");
  const route = mock.scenarios.all_kinds.recommended[0];
  const old = globalThis.fetch;
  let sent;
  globalThis.fetch = async (url, o) => { sent = JSON.parse(o.body); return { ok: true, status: 200, json: async () => ({ session_id: "s", status: "done", trace: [],
    query: { meal: 90, dine_at: "2026-12-10T18:42", leave_at: "2026-12-10T18:12" }, recommended: [route], uncertain: [], rejected: [], notes: [] }) }; };
  try {
    const r = await runAgent({ ...query, dine_at: "2026-12-10T18:42", leave_at: "2026-12-10T18:12" }, { source: "api", baseUrl: "http://x" });
    assert.equal(sent.leave_at, "2026-12-10T18:12");
    assert.equal(r.result.groups.recommended[0].route.dine, null);
  } finally {
    globalThis.fetch = old;
  }
});

test("面板像 Google 地圖：快速上滑到 98%、快速下滑只露出時間；慢慢拉就停在最近的高度", async () => {
  const { sheetSnap } = await import("../web/track/track.js");
  const heights = { peek: 80, half: 528, full: 835 };
  assert.equal(sheetSnap(560, -1, heights), "full");   // 速度：每毫秒幾 px，往上是負的
  assert.equal(sheetSnap(700, 1, heights), "peek");
  assert.equal(sheetSnap(760, 0.1, heights), "full");
  assert.equal(sheetSnap(500, 0.1, heights), "half");
  assert.equal(sheetSnap(150, -0.1, heights), "peek");
  const css = readFileSync(new URL("../web/track/style.css", import.meta.url), "utf8");
  const z = (rule) => Number(css.match(new RegExp(`${rule} \\{[^}]*z-index: (\\d)`))[1]);
  assert.ok(z("#sheet") > z("\\n\\.ends"));   // 拉高時蓋住起訖點
  assert.match(css, /#map \{[^}]*position: absolute; inset: 0/);   // 地圖鋪滿整頁，在面板下層
  assert.match(css, /\.full #sheet \{[^}]*height: 98%/);
});

test("追蹤頁只留圓形箭頭重整，沒有「重新查路線」「搜尋從現在位置出發的路線」按鈕", () => {
  const page = readFileSync(new URL("../web/track/page.js", import.meta.url), "utf8");
  assert.doesNotMatch(page, /button\("(重新查路線|搜尋從現在位置)/);
  assert.match(page, /"aria-label": polling \? "查詢中" : "重整"/);
});

test("追蹤：別路車照 TDX 的上車站到下車站（或轉乘站）查知識圖譜，不是查到餐廳附近", () => {
  const page = readFileSync(new URL("../web/track/page.js", import.meta.url), "utf8");
  assert.match(page, /found\(ride\.from_location, ride\.to_location, /);
  assert.doesNotMatch(page, /found\(at, shop/);
  assert.doesNotMatch(page, /fetchStops\([^;]*shop:/);
});

test("追蹤頁固定一個手機畫面：整頁不捲，按鈕固定在底部，長的內容在中間那塊自己捲", () => {
  const read = (f) => readFileSync(new URL(`../web/track/${f}`, import.meta.url), "utf8");
  const html = read("index.html"), css = read("style.css");
  assert.match(css, /\.track-page \{[^}]*height: 100dvh[^}]*overflow: hidden/);
  assert.match(css, /#panel \{[^}]*overflow-y: auto/);
  const at = (s) => html.indexOf(s);
  // 像 Google Maps：起訖點浮在地圖上，標題和按鈕都在底部可拉動的面板裡
  assert.match(css, /\.ends \{[^}]*position: absolute/);
  assert.ok(at('id="map"') < at('id="sheet"') && at('id="sheet"') < at('id="grip"') && at('id="grip"') < at('id="shop"'));
  assert.ok(at('id="panel"') < at('id="buses"') && at('id="alts"') < at("<footer") && at("<footer") < at('id="actions"'));
});

test("儲存的推薦卡片不再有「查即時交通」，改用追蹤公車", () => {
  const app = readFileSync(new URL("../web/chat/app.js", import.meta.url), "utf8");
  assert.doesNotMatch(app, /查即時交通|recheckView|liveArrivals/);
});

test("公車時間只有班表依據時，卡片標明尚未確認即時到站", async () => {
  const { boardingNote } = await import("../web/chat/chat.js");
  const { normalize } = await import("../web/shared/backend.js");
  assert.equal(boardingNote({ route: {}, boarding_basis: "timetable" }), "公車時間依班表，尚未確認即時到站");
  assert.equal(boardingNote({ route: {}, boarding_basis: "live" }), null);
  assert.equal(boardingNote({ route: null, boarding_basis: "timetable" }), null);
  const { response } = JSON.parse(readFileSync(new URL("../offline-data/recordings.json", import.meta.url), "utf-8"))
    .entries.find((e) => e.response.recommended?.length);
  const raw = { ...response, request: { meal_min: 90, dine_at: "2026-12-23T19:00" } };
  assert.equal(normalize(raw).groups.recommended[0].boarding_basis, "timetable");
});

test("驗證 agent 的情境判斷：徽章叫「情境」，沒有這項的舊資料照樣顯示", async () => {
  const { normalize } = await import("../web/shared/backend.js");
  const { traceLines } = await import("../web/chat/chat.js");
  const item = (checks) => ({ id: "R1", name: "甲", state: "U", relevance: 0.8, route: null, checks: { ...checks, budget: { state: "T", reason: "在預算內" } } });
  const show = (checks) => normalize({ request: { meal_min: 90 }, recommended: [], rejected: [], uncertain: [item(checks)] }).groups.uncertain[0];
  const seen = show({ context: { state: "U", reason: "評論沒提到約會" } });
  assert.deepEqual(seen.checks.map((c) => c.label), ["情境", "預算"]);
  assert.deepEqual(seen.unknowns, ["評論沒提到約會"]);
  assert.deepEqual(show({ context: null }).checks.map((c) => c.label), ["預算"]);
  const lines = traceLines([{ tool: "check_restaurants", args: {}, result: { results: [{ id: "R1", state: "F", checks: { 情境: "F 只賣飲料" } }] } }]);
  assert.equal(lines[0].detail, "驗證 agent 看情境：R1 不通過（只賣飲料）｜R1 不通過");
});

test("卡片只標出緩衝內的提醒，其他通過的條件不顯示", async () => {
  const { slackNotes } = await import("../web/chat/chat.js");
  assert.deepEqual(slackNotes([{ state: "T", reason: "400 元，在 500 元內" }, { state: "T", reason: "會比訂位晚 4 分到（緩衝內）" },
    { state: "T", reason: "轉乘 0 次，每次至少留 3 分緩衝" }]), ["會比訂位晚 4 分到"]);
});

test("等待時間用幾分幾秒顯示，不到一分鐘只寫秒", async () => {
  const { waitText } = await import("../web/chat/chat.js");
  assert.equal(waitText(45), "已等 45 秒");
  assert.equal(waitText(60), "已等 1 分 0 秒");
  assert.equal(waitText(136), "已等 2 分 16 秒");
});

test("mock 解析：情境可以有好幾個，同行對象帶出對應的場合", () => {
  const context = (text) => mockParse(text, now).request.context;
  assert.equal(context("跟朋友慶生"), "朋友聚餐、慶生");
  assert.equal(context("跟爸媽慶生"), "家庭聚餐、慶生");
  assert.equal(context("跟女友吃火鍋"), "約會、火鍋");
  assert.equal(context("朋友聚餐"), "朋友聚餐");
  assert.equal(context("想約會\n改成慶生"), "慶生"); // 後面的回答為準
});

test("店名連到 Google 地圖：用店名＋地址找", async () => {
  const { mapUrl } = await import("../web/chat/chat.js");
  const url = new URL(mapUrl({ name: "台灣陳沙茶火鍋", address: "400臺中市中區綠川里台灣大道一段81巷23號" }));
  assert.equal(url.origin + url.pathname, "https://www.google.com/maps/search/");
  assert.equal(url.searchParams.get("query"), "台灣陳沙茶火鍋 400臺中市中區綠川里台灣大道一段81巷23號");
  assert.equal(new URL(mapUrl({ name: "甲店", address: null })).searchParams.get("query"), "甲店 台中");
});

test("路線寫出建議幾點出發、訂位幾點；早到的話從訂位時間開始算吃完", async () => {
  const { routeLine } = await import("../web/chat/chat.js");
  const res = await getRecommendations(query, { mock, scenario: "rich" });
  const route = res.groups.recommended[0].route;
  assert.equal(route.dine, res.request.dine_at.slice(11, 16));
  assert.equal(routeLine({ start: "18:32", arrive: "18:53", dine: "19:00" }), "建議 18:32 出發，18:53 到（訂位 19:00）");
  assert.equal(routeLine({ start: "18:32", arrive: "18:53", dine: null }), "18:32 出發，18:53 到");
});

test("提醒只跳通知、沒有聲音；同一件事時間變了也不重複提醒；首頁不放真實店名", async () => {
  const { makeTrip, status } = await import("../web/track/track.js");
  const page = readFileSync(new URL("../web/track/page.js", import.meta.url), "utf8");
  assert.doesNotMatch(page, /AudioContext|beep|vibrate/);
  assert.match(page, /silent: true/);
  const t = makeTrip(trackItem, trackRoute, trackPlan), later = { ...t, legs: t.legs.map((l) => ({ ...l, boardAt: l.boardAt + 60000 })) };
  const key = (trip, at) => status(trip, null, clock(at)).alert.key;
  assert.equal(key(t, "18:55"), key(later, "18:56"));   // 即時到站每分鐘都會改發車時間，還是同一班趕不上
  assert.doesNotMatch(readFileSync(new URL("../web/index.html", import.meta.url), "utf8"), /祥戎華|到店/);
});

test("追蹤的目的地不一定是餐廳：字樣用抵達、目的地", () => {
  const page = readFileSync(new URL("../web/track/page.js", import.meta.url), "utf8").replace(/\/\/.*|\/\*\*[\s\S]*?\*\//g, "");
  assert.doesNotMatch(page, /到店|下車後到餐廳/);
});

test("首頁：介紹功能，連到推薦和追蹤公車；兩頁都能回首頁", () => {
  const read = (f) => readFileSync(new URL(`../web/${f}`, import.meta.url), "utf8");
  for (const href of ['href="chat/"', 'href="track/"']) assert.ok(read("index.html").includes(href), href);
  for (const f of ["chat/index.html", "track/index.html"]) assert.match(read(f), /href="\.\.\/"/, f);
  assert.match(read("track/index.html"), /href="\.\.\/chat\/"/);
});

test("外觀：預設淺色，不跟隨系統；按過切換才用記住的選擇", async () => {
  const html = readFileSync(new URL("../web/index.html", import.meta.url), "utf8");
  const script = html.match(/<script>([\s\S]*?localStorage\.getItem\("theme"\)[\s\S]*?)<\/script>/)[1];
  const themeWhen = (getItem) => {
    const document = { documentElement: { dataset: {} } };
    new Function("document", "localStorage", "matchMedia", script)(document, { getItem }, () => ({ matches: true }));   // 系統是深色
    return document.documentElement.dataset.theme;
  };
  assert.equal(themeWhen(() => null), "light");
  assert.equal(themeWhen(() => "dark"), "dark");
  assert.equal(themeWhen(() => { throw new Error("無痕模式"); }), "light");
});

// ---------------- 追蹤公車（web/track.js）----------------
// 走 8 分到「甲站」，18:50 搭 89（10 分）→ 走 2 分 → 19:05 轉 51（6 分）→ 走 3 分，19:14 到，訂位 19:20
const trackRoute = { start: "18:40", arrive: "19:14", dine: "19:20", sections: [
  { type: "walk", minutes: 8, start: "18:40", end: "18:50", from: "出發地", to: "甲站" },
  { type: "bus", bus: "89", headsign: "火車站", minutes: 10, start: "18:50", end: "19:00", from: "甲站", to: "乙站", from_location: { lat: 24.12, lng: 120.67 }, to_location: { lat: 24.13, lng: 120.68 } },
  { type: "walk", minutes: 2, start: "19:00", end: "19:02", from: "乙站", to: "丙站" },
  { type: "bus", bus: "51", headsign: "大坑", minutes: 6, start: "19:05", end: "19:11", from: "丙站", to: "丁站", from_location: { lat: 24.13, lng: 120.68 }, to_location: { lat: 24.14, lng: 120.69 } },
  { type: "walk", minutes: 3, start: "19:11", end: "19:14", from: "丁站", to: "好店" }] };
const trackPlan = { context: "約會", budget: 500, dine_at: "2026-12-10T19:20", origin: { lat: 24.12, lng: 120.67 }, originLabel: "中興大學", walk: 10, meal: 90 };
const trackItem = { id: "R1", name: "好店", address: "某路", relevance: 0.8 };
const clock = (hm, s = 0) => new Date(2026, 11, 10, ...hm.split(":").map(Number), s).getTime();
const liveAt = (now, minutes, status = null, time = null) => ({ minutes, status, time, at: now });

test("追蹤：路線變成每一段要搭的車，跨日也算得對", async () => {
  const { makeTrip } = await import("../web/track/track.js");
  const t = makeTrip(trackItem, trackRoute, trackPlan);
  assert.equal(t.stage, "leave");
  assert.deepEqual(t.legs.map((l) => [l.bus, l.from, l.to, l.walk, l.boardAt, l.ride]), [["89", "甲站", "乙站", 8, clock("18:50"), 10], ["51", "丙站", "丁站", 2, clock("19:05"), 6]]);
  assert.deepEqual([t.lastWalk, t.arriveAt, t.dineAt], [3, clock("19:14"), clock("19:20")]);
  const late = makeTrip(trackItem, { ...trackRoute, arrive: "00:10", dine: null }, { ...trackPlan, dine_at: "2026-12-10T23:50" });
  assert.deepEqual([late.arriveAt, late.dineAt], [new Date(2026, 11, 11, 0, 10).getTime(), null]);
  assert.equal(makeTrip(trackItem, { ...trackRoute, sections: [trackRoute.sections[0]] }, trackPlan), null); // 不用搭公車
  assert.equal(makeTrip(trackItem, null, trackPlan), null);                        // 沒有公車方案（暫定的店）：不能壞掉
});

test("追蹤：該出門、車快到、該下車各提醒一次，轉乘接著追下一班", async () => {
  const { makeTrip, advance, status } = await import("../web/track/track.js");
  let t = makeTrip(trackItem, trackRoute, trackPlan);
  assert.equal(status(t, null, clock("18:20")).alert, null);
  assert.equal(status(t, liveAt(clock("18:20"), 4), clock("18:20")).alert, null); // 前面的車，不是我要搭的
  assert.equal(status(t, liveAt(clock("18:20"), 4), clock("18:20")).problem, null);
  const go = status(t, liveAt(clock("18:40"), 10), clock("18:40"));
  assert.deepEqual([go.alert.key, go.problem], ["leave", null]);
  assert.match(go.alert.text, /走過去 \d+ 分/);
  assert.doesNotMatch(go.title + go.alert.text, /出門/);   // 使用者不要這種說法
  t = advance(t, "left", clock("18:41"));
  assert.equal(status(t, liveAt(clock("18:45"), 6), clock("18:45")).alert, null);
  const near = status(t, liveAt(clock("18:48"), 2), clock("18:48"));
  assert.equal(near.alert.key, "bus0");
  assert.match(near.title, /89.*2 分/);
  assert.equal(status(t, liveAt(clock("18:46"), 4), clock("18:48")).alert.key, "bus0"); // 查完過了 2 分鐘，倒數要跟著扣
  t = advance(t, "boarded", clock("18:50"));
  assert.equal(status(t, null, clock("18:52")).alert, null);
  assert.equal(status(t, null, clock("18:58")).alert.key, "off0");              // 沒開定位：照班表，剩 2 分
  assert.equal(status(t, null, clock("18:58"), 3000).alert, null);              // 有定位：還有 3 公里，不提醒
  assert.equal(status(t, null, clock("18:53"), 400).alert.key, "off0");         // 有定位：快到了就提醒，不管時間
  t = advance(t, "alighted", clock("19:00"));
  assert.deepEqual([t.stage, t.leg], ["wait", 1]);
  assert.equal(status(t, liveAt(clock("19:03"), 2), clock("19:03")).alert.key, "bus1");
  t = advance(advance(t, "boarded", clock("19:05")), "alighted", clock("19:11"));
  assert.equal(t.stage, "walk");
  assert.equal(advance(t, "arrived", clock("19:14")).stage, "done");
});

test("追蹤：趕不上、會遲到或沒車時要說出來", async () => {
  const { makeTrip, advance, retarget, status } = await import("../web/track/track.js");
  const t = makeTrip(trackItem, trackRoute, trackPlan);
  const kind = (trip, live, hm) => status(trip, live, clock(hm)).problem?.kind ?? null;
  assert.equal(kind(t, liveAt(clock("18:44"), 3), "18:44"), "miss");             // 走要 8 分，車 3 分後到
  assert.match(status(t, liveAt(clock("18:44"), 3), clock("18:44")).alert.key, /^miss0/);
  assert.equal(kind(t, null, "18:47"), "miss");                                  // 沒有即時資料也看班表
  const walking = advance(t, "left", clock("18:40"));
  assert.equal(kind(walking, liveAt(clock("18:46"), 3), "18:46"), null);         // 已經走了 6 分，剩 2 分
  assert.equal(kind(walking, liveAt(clock("18:52"), 14), "18:52"), "late");      // 車過了，下一班 19:06，抵達 19:30
  assert.equal(kind(retarget(walking, clock("19:06")), liveAt(clock("18:52"), 14), "18:52"), null); // 使用者說要等這班
  assert.equal(kind(walking, liveAt(clock("18:48"), null, "末班車已過"), "18:48"), "none");
  assert.equal(kind(t, null, "18:10"), null);
});

test("追蹤：替代方案只留搭得到的，早到的排前面，標出會不會遲到", async () => {
  const { alternatives } = await import("../web/track/track.js");
  const now = clock("18:44");
  const opt = (bus, walk, start, arrive) => ({ start: "18:46", arrive, sections: [
    { type: "walk", minutes: walk, start: "18:46", end: start, from: "出發地", to: `${bus}站` },
    { type: "bus", bus, minutes: 10, start, end: arrive, from: `${bus}站`, to: "乙站" }] });
  const options = [opt("89", 8, "19:10", "19:30"), opt("50", 5, "18:55", "19:15"), opt("73", 4, "18:50", "19:08"), opt("33", 9, "18:49", "19:05")];
  const live = [liveAt(now, 3), liveAt(now, 9), liveAt(now, null, "沒有即時資料"), liveAt(now, null, "沒有即時資料")];
  // 和「查即時交通」同一份清單：搭不到的也列，寫明原因，但不能選
  const opts2 = [opt("23", 2, "18:30", "18:40"), opt("52副", 0, "18:30", "18:45"), opt("19", 2, "18:30", "18:40")];
  const said = [liveAt(now, null, "末班車已過"), liveAt(now, 7), { ...liveAt(now, null, null), time: "19:02" }];
  assert.deepEqual(alternatives(opts2, said, now, null).map((a) => [a.bus, a.when, a.ok]), [["52副", "7 分", true], ["19", "19:02", true], ["23", "末班車已過", false]]);
  const alts = alternatives(options, live, now, clock("19:20")).filter((a) => a.ok);
  assert.deepEqual(alts.map((a) => [a.bus, a.board, a.arrive, a.basis, a.lateMin]),
    [["73", clock("18:50"), clock("19:00"), "班表", 0], ["50", clock("18:53"), clock("19:03"), "即時", 0], ["89", clock("19:10"), clock("19:20"), "班表", 0]]);
});

test("追蹤：只在快出門到上車之間才問 TDX；搭車中和好幾小時前不問", async () => {
  const { makeTrip, advance, needsLive } = await import("../web/track/track.js");
  const t = makeTrip(trackItem, trackRoute, trackPlan);
  assert.deepEqual([needsLive(t, clock("15:00")), needsLive(t, clock("18:20")), needsLive(advance(t, "left", clock("18:40")), clock("18:45"))], [false, true, true]);
  assert.equal(needsLive(advance(advance(t, "left", clock("18:40")), "boarded", clock("18:50")), clock("18:55")), true);   // 車上也要查：後面轉乘接不接得到
});

test("追蹤：Demo 用模擬時間自動走完，三種提醒都會出現", async () => {
  const { demoStep, makeTrip, simLive, status } = await import("../web/track/track.js");
  let t = makeTrip(trackItem, trackRoute, trackPlan);
  const keys = new Set();
  for (let now = clock("18:34"); now < clock("19:20"); now += 30000) {
    t = demoStep(t, now);
    const s = status(t, simLive(t, now), now);
    assert.equal(s.problem, null, `${new Date(now)} ${t.stage}`);
    if (s.alert) keys.add(s.alert.key);
  }
  assert.equal(t.stage, "done");
  assert.deepEqual([...keys], ["leave", "bus0", "off0", "bus1", "off1"]);
});

test("追蹤：用現在的位置算走到站牌要多久", async () => {
  const { advance, makeTrip, meters, status, target } = await import("../web/track/track.js");
  const t = makeTrip(trackItem, trackRoute, trackPlan);
  assert.ok(Math.abs(meters({ lat: 24.12, lng: 120.67 }, { lat: 24.13, lng: 120.67 }) - 1112) < 5);
  assert.deepEqual(target(t), { lat: 24.12, lng: 120.67 });                           // 還沒上車：上車站
  assert.deepEqual(target(advance(advance(t, "left", 0), "boarded", 0)), { lat: 24.13, lng: 120.68 });   // 車上：下車站
  const at = clock("18:44");
  assert.equal(status(t, liveAt(at, 3), at).problem.kind, "miss");
  assert.equal(status(t, liveAt(at, 3), at, 60).problem, null);                       // 其實人就在站牌旁
  assert.equal(status(t, liveAt(clock("18:30"), 20), clock("18:30"), 3000).problem.kind, "miss");
});

test("追蹤：一次只追一個目的地，新的會蓋掉舊的；壞掉的紀錄當成沒有", async () => {
  const { loadTrip, makeTrip, saveTrip } = await import("../web/track/track.js");
  const box = {}, storage = { getItem: (k) => box[k] ?? null, setItem: (k, v) => (box[k] = v), removeItem: (k) => delete box[k] };
  assert.equal(loadTrip(storage), null);
  saveTrip(storage, makeTrip(trackItem, trackRoute, trackPlan));
  saveTrip(storage, makeTrip({ ...trackItem, id: "R2", name: "別家" }, trackRoute, trackPlan));
  assert.deepEqual([loadTrip(storage).item.name, Object.keys(box).length], ["別家", 1]);
  saveTrip(storage, null);
  assert.equal(loadTrip(storage), null);
  box.trip = "{壞的";
  assert.equal(loadTrip(storage), null);
});

test("追蹤：上車選了車牌，就照那台車到下車站的時間提醒", async () => {
  const { advance, makeTrip, needsLive, status } = await import("../web/track/track.js");
  let t = advance(makeTrip(trackItem, trackRoute, trackPlan), "left", clock("18:40"));
  t = advance(t, "boarded", clock("18:50"), "AAA-1");
  assert.equal(t.plate, "AAA-1");
  assert.equal(needsLive(t, clock("18:52")), true);                              // 選了車牌才要繼續查
  const ride = (min, hm, dist = null) => status(t, { ride_minutes: min, at: clock(hm) }, clock(hm), dist);
  assert.equal(ride(6, "18:59").alert, null);                                    // 塞車：班表說快到了，其實還要 6 分
  assert.match(ride(6, "18:59").detail, /AAA-1.*6 分/);
  assert.equal(ride(2, "18:54").alert.key, "off0");                              // 開得快：提早提醒
  assert.equal(ride(6, "18:54", 400).alert.key, "off0");                         // 定位說快到了也提醒
  assert.equal(ride(null, "18:59").alert.key, "off0");                           // 那台車沒有資料：退回班表
  assert.equal(advance(t, "alighted", clock("19:00")).plate, null);              // 轉乘要重新選
});

test("追蹤：路線圖列出上車站到下車站，每站幾點或還幾分，標出車在哪", async () => {
  const { advance, makeTrip, stopLine } = await import("../web/track/track.js");
  const trip = makeTrip(trackItem, trackRoute, trackPlan);
  const names = ["甲站", "中站", "乙站"];
  // 沒有即時資料：照班表平均分配，寫時刻，不知道車在哪
  const plan = stopLine(trip, null, names, clock("18:30"));
  assert.deepEqual(plan.stops.map((s) => [s.name, s.when, s.tag]), [["甲站", "18:50", "上車"], ["中站", "18:55", null], ["乙站", "19:00", "下車"]]);
  assert.equal(plan.at, null);
  // 有即時資料：還幾分（扣掉查了之後過的時間）和車牌；車還差 2 站到上車站
  const line = { plate: "AAA-1", at: -2, stops: [{ name: "甲站", minutes: 6 }, { name: "新站", minutes: 8 }, { name: "乙站", minutes: 14 }] };
  const live = stopLine(trip, { line, minutes: 6, at: clock("18:40") }, names, clock("18:42"));
  assert.deepEqual(live.stops.map((s) => s.when), ["4 分", "6 分", "12 分"]);
  assert.deepEqual([live.plate, live.at, live.stops[1].name], ["AAA-1", -2, "新站"]);
  // 車上：過了的站不寫時間
  const ride = advance(advance(trip, "left", clock("18:40")), "boarded", clock("18:50"), "AAA-1");
  const gone = stopLine(ride, { line: { plate: "AAA-1", at: 1, stops: [{ name: "甲站", minutes: null }, { name: "中站", minutes: 3 }, { name: "乙站", minutes: 8 }] }, at: clock("18:52") }, names, clock("18:52"));
  assert.deepEqual(gone.stops.map((s) => [s.when, s.passed]), [["", true], ["3 分", false], ["8 分", false]]);
  // 快到的站寫「進站」
  const near = stopLine(ride, { line: { plate: "AAA-1", at: 1, stops: [{ name: "甲站", minutes: null }, { name: "中站", minutes: 0 }, { name: "乙站", minutes: 8 }] }, at: clock("18:52") }, names, clock("18:52"));
  assert.equal(near.stops[1].when, "進站中");
  // 車上沒選車牌：從上車時刻估車在哪
  const guess = stopLine(advance(ride, "boarded", clock("18:52")), null, names, clock("18:58"));
  assert.deepEqual([guess.at, guess.plate, guess.stops[0].passed, guess.stops[2].when], [2, null, true, "19:02"]);
  // Demo：寫幾分，車會往上車站靠近
  const demo = stopLine({ ...trip, demo: true, stage: "wait" }, { minutes: 10, at: clock("18:40") }, names, clock("18:40"));
  assert.deepEqual([demo.stops[0].when, demo.at], ["10 分", -2]);
  // 班次已經過了、今天沒車了：不列過去的時間
  assert.equal(stopLine(trip, null, names, clock("22:20")), null);
  assert.equal(stopLine(trip, { status: "末班車已過", at: clock("18:40") }, names, clock("18:40")), null);
  // 不在等車或坐車：沒有路線圖
  assert.equal(stopLine({ ...trip, stage: "walk" }, null, names, clock("19:00")), null);
});

test("追蹤：一開始只有目的地，從現在的位置搜尋後選一班才開始追", async () => {
  const { choosing, makeTrip, needsLive, pick, status, stopLine, target } = await import("../web/track/track.js");
  const trip = choosing(makeTrip(trackItem, trackRoute, trackPlan));
  assert.equal(trip.stage, "pick");
  const now = clock("22:21");                                                    // 推薦的那班早就開走了：不提、不提醒
  const s = status(trip, null, now);
  assert.deepEqual([s.title, s.alert, s.problem], ["搜尋現在位置到餐廳的路線", null, null]);
  assert.deepEqual([needsLive(trip, now), stopLine(trip, null, ["甲站", "乙站"], now), target(trip)], [false, null, null]);
  const option = { ...trackRoute, start: "22:24", arrive: "22:50", sections: [{ ...trackRoute.sections[1], bus: "52副", start: "22:28", end: "22:43" }] };
  const on = pick(trip, { option, board: clock("22:30"), lateMin: 210 }, { lat: 24.1, lng: 120.6 }, now);
  assert.deepEqual([on.stage, on.legs[0].bus, on.legs[0].boardAt, on.dineAt, on.plan.origin.lat], ["leave", "52副", clock("22:30"), null, 24.1]);
  assert.equal(choosing(on), on);                                                // 選好了：重新整理不用再選
  assert.equal(pick({ ...on, stage: "wait", since: 1 }, { option, board: clock("22:40"), lateMin: 0 }, on.plan.origin, now).stage, "wait");
  assert.equal(on.legs[0].planAt, clock("22:28"));                              // 班表時刻留著，比早到或晚到用
  assert.equal(choosing({ ...trip, stage: "ride" }).stage, "ride");
  assert.equal(choosing(makeTrip(trackItem, trackRoute, trackPlan, { demo: true })).stage, "leave");
});

test("追蹤：轉乘接不接得到，用兩班車的即時到站算；沒有即時資料才用班表並標示", async () => {
  const { alternatives, choosing, makeTrip, pick, advance, status } = await import("../web/track/track.js");
  const now = clock("18:40");
  const A = (...list) => ({ arrivals: list.map(([minutes, to_minutes = null]) => ({ plate: null, minutes, to_minutes })), minutes: list[0][0], status: null, time: null, at: now });
  const none = { arrivals: [], minutes: null, status: "沒有即時資料", time: null, at: now };
  // 89 在 18:50 到甲站、19:04 到乙站（塞車，比班表慢 4 分），走 2 分；51 在 19:05 的接不到，下一班 19:12 接得到
  const [a] = alternatives([trackRoute], [[A([10, 24]), A([25], [32])]], now, null);
  assert.deepEqual([a.ok, a.basis, a.board, a.legs[1].board, a.legs[1].basis, a.arrive], [true, "即時", clock("18:50"), clock("19:12"), "即時", clock("19:21")]);
  // 第一班 2 分後就到，走 8 分趕不上：搭後面那班
  assert.equal(alternatives([trackRoute], [[A([2], [12]), none]], now, null)[0].board, clock("18:52"));
  // 第二段沒有即時資料：用班表，整趟標成班表
  assert.deepEqual(((x) => [x.ok, x.basis, x.legs[1].basis])(alternatives([trackRoute], [[A([10, 20]), none]], now, null)[0]), [true, "班表", "班表"]);
  // 第二段的末班車已過：不能搭，說明原因
  const dead = alternatives([trackRoute], [[A([10, 20]), { ...none, status: "末班車已過" }]], now, null)[0];
  assert.deepEqual([dead.ok, dead.why], [false, "51 末班車已過"]);
  // 追蹤中：89 誤點，51 唯一一班會先走：馬上提醒
  const trip = pick(choosing(makeTrip(trackItem, trackRoute, trackPlan)), { option: trackRoute, board: clock("18:50"), lateMin: 0 }, trackPlan.origin, now);
  const late = status(trip, [A([10, 40]), A([25])], now);
  assert.deepEqual([late.problem.kind, late.problem.text], ["transfer", "19:22 才到丙站，接不到 51"]);
  assert.equal(status(trip, [A([10, 20]), A([25])], now).problem, null);
  // 車上也一樣
  const riding = advance(advance(trip, "left", now), "boarded", now, "AAA-1");
  assert.equal(status(riding, [{ ...A([0]), ride_minutes: 30 }, A([25])], now).problem.kind, "transfer");
  // 車上改選後面怎麼轉：現在這班不變，只換後面
  const other = { ...trackRoute, sections: [{ ...trackRoute.sections[3], bus: "77", start: "19:14", end: "19:20" }, trackRoute.sections[4]] };
  const changed = pick(riding, { option: other, board: clock("19:14"), lateMin: 0 }, riding.legs[0].off, now);
  assert.deepEqual([changed.stage, changed.leg, changed.plate, changed.legs.map((l) => l.bus)], ["ride", 0, "AAA-1", ["89", "77"]]);
});

test("追蹤：列出到轉乘點可以搭的每一班公車和幾分到站，點了就算上車", async () => {
  const { board, busRows, choosing, makeTrip, pick } = await import("../web/track/track.js");
  const now = clock("18:40");
  const trip = pick(choosing(makeTrip(trackItem, trackRoute, trackPlan)), { option: trackRoute, board: clock("18:50"), lateMin: 0 }, trackPlan.origin, now);
  const cands = [{ bus: "89", arrivals: [{ plate: "AAA-1", minutes: 10, to_minutes: 20 }, { plate: "AAA-2", minutes: 30, to_minutes: 41 }], minutes: 10, status: null, time: null, at: now },
    { bus: "50", arrivals: [{ plate: "BBB-1", minutes: 3, to_minutes: 12 }], minutes: 3, status: null, time: null, at: now },
    { bus: "73", arrivals: [], minutes: null, status: "末班車已過", time: null, at: now }];
  // 不算走到站牌要多久：每一班都列、都能點
  assert.deepEqual(busRows(trip, cands, now).map((r) => [r.bus, r.plate, r.when, r.ok]), [["50", "BBB-1", "3 分", true], ["89", "AAA-1", "10 分", true], ["89", "AAA-2", "30 分", true]]);
  // 進站中的車也列
  const inNow = busRows(trip, [{ ...cands[1], arrivals: [{ plate: "BBB-0", minutes: 0, to_minutes: 9 }, ...cands[1].arrivals] }], now);
  assert.deepEqual(inNow.slice(0, 1).map((r) => [r.plate, r.when, r.ok]), [["BBB-0", "進站中", true]]);
  // 剛進站、TDX 已經不列的那台，3 分鐘內還能點
  const seen = [{ bus: "50", plate: "BBB-1", at: clock("18:43") }, { bus: "33", plate: "CCC-1", at: clock("18:30") }];
  assert.deepEqual(busRows(trip, [{ ...cands[0], at: clock("18:44") }], clock("18:44"), null, seen).map((r) => [r.plate, r.when])[0], ["BBB-1", "剛到站"]);
  // 沒有即時資料：只列原本那路，寫班表時刻
  assert.deepEqual(busRows(trip, null, now).map((r) => [r.bus, r.plate, r.when, r.basis]), [["89", null, "10 分", "班表"]]);
  // 還沒發車的車也列：寫還有幾分，一小時以上寫時刻
  const later = (time) => busRows(trip, [...cands, { bus: "60", arrivals: [], minutes: null, status: null, time, at: now }], now).filter((r) => r.bus === "60").map((r) => [r.when, r.basis]);
  assert.deepEqual([later("19:05"), later("20:10")], [[["25 分", "班表"]], [["20:10", "班表"]]]);
  // 點了別路車：換成那一路，之後照那台車追
  const on = board(trip, { bus: "50", plate: "BBB-1" }, now);
  assert.deepEqual([on.stage, on.legs[0].bus, on.plate, on.legs[0].to, on.legs[1].bus], ["ride", "50", "BBB-1", "乙站", "51"]);
  // 直達到別的站、下車走得到店的車：下車站和步行跟著換
  const straight = makeTrip(trackItem, { ...trackRoute, sections: trackRoute.sections.filter((s) => s.bus !== "51") }, trackPlan), near = { bus: "60", plate: "DDD-1", to: "丁站", off: { lat: 24.2, lng: 120.7 }, walk: 3 };
  const via = board(straight, near, now);
  assert.deepEqual([via.legs[0].to, via.legs[0].off, via.lastWalk], ["丁站", near.off, 3]);
  assert.deepEqual(busRows(straight, [cands[0], { ...cands[1], to: "丁站", off: near.off, walk: 3 }], now).find((r) => r.bus === "50").walk, 3);
  // 每一列寫往哪裡：別路車用知識圖譜的終點，原本那路用 TDX 給的
  const signs = busRows(straight, [cands[0], { ...cands[1], toward: "高鐵站" }], now);
  assert.deepEqual(signs.slice(0, 2).map((r) => [r.bus, r.headsign]), [["50", "高鐵站"], ["89", straight.legs[0].headsign]]);
  assert.equal(board(straight, signs[0], now).legs[0].headsign, "高鐵站");
  assert.equal(board(trip, { bus: "89", plate: null }, now).legs[0].headsign, trip.legs[0].headsign);
});

test("追蹤：可以自己輸入出發地，選了就從那裡查；上車後照真正的位置", async () => {
  const { advance, choosing, makeTrip, pick, setFrom, startAt, status } = await import("../web/track/track.js");
  const now = clock("18:40"), me = { lat: 24.1, lng: 120.6 }, place = { label: "逢甲夜市", lat: 24.1797, lng: 120.6462 };
  const trip = makeTrip(trackItem, trackRoute, trackPlan);
  assert.deepEqual(startAt(trip, me), me);
  const set = setFrom(pick(choosing(trip), { option: trackRoute, board: clock("18:50"), lateMin: 0 }, trackPlan.origin, now), place);
  assert.deepEqual([set.stage, set.picked, startAt(set, me)], ["pick", false, place]);   // 重新選路線
  assert.equal(status(set, null, now).title, "搜尋逢甲夜市到餐廳的路線");
  const again = pick(set, { option: trackRoute, board: clock("18:50"), lateMin: 0 }, place, now);
  assert.deepEqual(startAt(again, me), place);                                            // 選好路線還是從那裡
  assert.deepEqual(startAt(advance(again, "boarded", now), me), me);
  assert.deepEqual(startAt(setFrom(again, null), me), me);                                // 改回你的位置
});

test("追蹤：目的地也能換成自己搜尋的地點，可以換回原本的餐廳", async () => {
  const { choosing, makeTrip, pick, setTo, status } = await import("../web/track/track.js");
  const now = clock("18:40"), start = choosing(makeTrip(trackItem, trackRoute, trackPlan));
  const place = { id: "place", name: "科博館", to: { lat: 24.157, lng: 120.666 } };
  const moved = setTo(start, place);
  assert.deepEqual([moved.stage, moved.item, moved.dineAt, moved.home.item.id], ["pick", place, null, trackItem.id]);   // 不是去餐廳：沒有訂位時間
  assert.equal(status(moved, null, now).title, "搜尋現在位置到科博館的路線");
  const on = pick(moved, { option: trackRoute, board: clock("18:50"), lateMin: 0 }, trackPlan.origin, now);
  assert.deepEqual([on.item.to, on.home.item.id], [place.to, trackItem.id]);
  const back = setTo(on, null);
  assert.deepEqual([back.item.id, back.dineAt], [trackItem.id, start.dineAt]);
});

test("追蹤：TDX 給的路線沒車了，同一站知識圖譜說能直達、即時有車的也算搭得到", async () => {
  const { alternatives, makeTrip, withDirect } = await import("../web/track/track.js");
  const now = clock("18:40"), option = { ...trackRoute, sections: trackRoute.sections.filter((s) => s.bus !== "51") };
  const all = withDirect([option], () => [{ bus: "50", to: "乙站", lat: 24.2, lng: 120.7, walk: 5 }, { bus: "60", to: "丁站", lat: 24.3, lng: 120.8, walk: 2 }, { bus: "70", to: "乙站", lat: 24.2, lng: 120.7, walk: 5 }]);
  const leg = makeTrip(trackItem, all[2], trackPlan);
  assert.deepEqual([all.length, leg.legs[0].bus, leg.legs[0].to, leg.legs[0].off.lat, all[2].sections[all[2].sections.findIndex((s) => s.bus) + 1].minutes], [4, "60", "丁站", 24.3, option.sections[option.sections.findIndex((s) => s.bus) + 1].minutes + 2]);   // 走到原本下車站 2 分，再照原路走
  const none = { minutes: null, time: null, arrivals: [], at: now };
  const lives = [[{ ...none, bus: "89", status: "末班車已過" }], [{ ...none, bus: "50", status: null, minutes: 12, arrivals: [{ plate: "B-1", minutes: 12, to_minutes: 20 }] }],
    [{ ...none, bus: "60", status: null, time: "19:20" }], [{ ...none, bus: "70", status: "沒有即時資料" }]];
  const rows = alternatives(all, lives, now, null);
  assert.deepEqual(rows.map((r) => [r.bus, r.ok, r.when]), [["50", true, "12 分"], ["60", true, "19:20"], ["89", false, "末班車已過"]]);   // 70 不知道有沒有車，不列
  // 轉乘：只換第一段，後面照舊
  assert.deepEqual(withDirect([trackRoute], (l) => (l.to === "乙站" ? [{ bus: "50", to: "乙站" }] : []))[1].sections.filter((s) => s.type === "bus").map((s) => s.bus), ["50", "51"]);
});

test("追蹤：附近每一站的直達車都能選，有即時資料才算", async () => {
  const { alternatives, rideOption, withDirect } = await import("../web/track/track.js");
  const now = clock("18:40"), ride = (bus, from) => ({ bus, from, to: "店前", from_location: { lat: 24.1, lng: 120.6 }, to_location: { lat: 24.2, lng: 120.7 }, walk_in: 5, walk: 2, minutes: 12 });
  const options = [rideOption(ride("333", "近站"), now), rideOption(ride("77", "遠站"), now)];
  const live = [[{ bus: "333", minutes: 8, arrivals: [{ plate: "K-1", minutes: 8, to_minutes: null }], time: null, status: null, at: now }], [{ bus: "77", minutes: null, arrivals: [], time: null, status: "末班車已過", at: now }]];
  const [row, ...rest] = alternatives(options, live, now, null);
  assert.deepEqual([row.bus, row.from, row.when, row.arrive, rest.length], ["333", "近站", "8 分", now + 22 * 60000, 0]);   // 8＋坐 12＋走 2
  assert.equal(alternatives(options, null, now, null).length, 0);                // 還沒有即時資料：不猜
  // 到轉乘站的別路車可以在旁邊的站牌上車：上車站、走到站牌的時間跟著換
  const [, other] = withDirect([trackRoute], () => [{ bus: "50", from: "隔壁站", from_location: { lat: 1, lng: 2 }, walk_in: 2, to: "乙站", lat: 24.2, lng: 120.7, walk: 1 }]);
  const i = other.sections.findIndex((x) => x.bus);
  assert.deepEqual([other.sections[i].from, other.sections[i].from_location.lat, other.sections[i - 1].minutes - trackRoute.sections[i - 1].minutes], ["隔壁站", 1, 2]);
});

test("追蹤：好幾條路線的第一班車相同，只問一次即時到站；問不完的先留前面的", async () => {
  const { askOnce } = await import("../web/track/track.js");
  const a = { bus: "89", from: "甲", to: "乙" }, b = { bus: "50", from: "甲", to: "乙" };
  const { asks, spread } = askOnce([[a, b], [b], [{ ...a, plate: "X" }], [{ ...b, to: "丙" }]], 3);
  assert.deepEqual(asks, [a, b, { ...a, plate: "X" }]);
  assert.deepEqual(spread([1, 2, 3]), [[1, 2], [2], [3], []]);
});

test("追蹤：要等一小時以上（例如隔天早上的班表）不算到得了", async () => {
  const { alternatives } = await import("../web/track/track.js");
  const now = clock("18:40"), at = (start) => ({ ...trackRoute, sections: trackRoute.sections.filter((s) => s.bus !== "51").map((s) => (s.bus ? { ...s, start } : s)) });
  assert.deepEqual(alternatives([at("20:30"), at("19:10")], [[null], [null]], now, null).map((r) => r.ok), [true, false]);
});

test("追蹤：換目的地，地圖的終點也跟著換", async () => {
  const { makeTrip, setTo } = await import("../web/track/track.js");
  const trip = makeTrip(trackItem, trackRoute, trackPlan), away = setTo(trip, { id: "place", name: "甲", to: { lat: 24.1, lng: 120.6 } });
  assert.deepEqual([away.shopAt, setTo(trip, { id: "R9", name: "乙店", lat: 24.3, lng: 120.5 }).shopAt, setTo(away, null).shopAt], [{ lat: 24.1, lng: 120.6 }, { lat: 24.3, lng: 120.5 }, trip.shopAt]);
  assert.equal(setTo({ ...away, home: { item: trip.item, dineAt: null } }, null).shopAt, null);   // 舊版存的行程沒記原本的座標：不能拿錯
});

test("追蹤：車開過目的地的前一站，就提醒下一站下車", async () => {
  const { advance, makeTrip, status } = await import("../web/track/track.js");
  const now = clock("18:52");
  const ride = advance(advance(makeTrip(trackItem, trackRoute, trackPlan), "left", now), "boarded", now, "AAA-1");
  const live = (at, prev) => ({ ride_minutes: 5, at: now, line: { plate: "AAA-1", at, stops: [{ name: "甲站", minutes: null }, { name: "中站", minutes: prev }, { name: "乙站", minutes: 5 }] } });
  assert.equal(status(ride, live(1, 2), now).alert, null);
  const soon = status(ride, live(2, null), now);                                 // 車已經離開中站，下一站就是乙站
  assert.deepEqual([soon.alert.key, soon.title], ["off0", "下一站下車：乙站"]);
  assert.match(soon.alert.text, /下一站.*乙站/);
  assert.equal(status(ride, live(1, 2), now + 2 * 60000).alert.key, "off0");     // 一分鐘才查一次：到中站的時間一到就提醒
});

test("追蹤：轉乘的車先到就算錯過，先換轉乘點其他公車；等太久或沒有才要重新查路線", async () => {
  const { advance, choosing, connect, makeTrip, pick, status } = await import("../web/track/track.js");
  const now = clock("18:52");
  const start = pick(choosing(makeTrip(trackItem, trackRoute, trackPlan)), { option: trackRoute, board: clock("18:50"), lateMin: 0 }, trackPlan.origin, now);
  const riding = { ...advance(advance(start, "left", now), "boarded", now, "AAA-1"), dineAt: null };
  const bus = (name, ...list) => ({ bus: name, arrivals: list.map(([plate, minutes]) => ({ plate, minutes, to_minutes: minutes + 6 })), minutes: list[0]?.[1] ?? null, status: list.length ? null : "沒有即時資料", time: null, at: now });
  const me = (n) => ({ bus: "89", arrivals: [], minutes: null, status: null, time: null, at: now, ride_minutes: n });
  // 我 10 分後到乙站、走 2 分；51 的 X 車 13 分後到丙站：接得到，記下來
  let t = connect(riding, [me(10), [bus("51", ["X", 13]), bus("60", ["Y", 12])]], now);
  assert.deepEqual([t.next.bus, t.next.plate, t.note ?? null], ["60", "Y", null]);
  t = { ...riding, next: { bus: "51", plate: "X", board: now + 13 * 60000 } };
  assert.equal(connect(t, [me(10), [bus("51", ["X", 13]), bus("60", ["Y", 12])]], now).next.bus, "51");     // 還接得到：不換
  // 塞車，我 15 分後才到：X 車會先開走，改搭 60
  const missed = connect(t, [me(15), [bus("51", ["X", 13], ["Z", 35]), bus("60", ["Y", 19])]], now);
  assert.deepEqual([missed.next.bus, missed.next.plate], ["60", "Y"]);
  assert.match(missed.note, /接不到 51.*改搭 60/);
  // 上方的路線標籤跟著換成改搭的車
  const lives = [me(15), [bus("51", ["X", 13], ["Z", 35]), bus("60", ["Y", 19])]];
  const { chips, outlook } = await import("../web/track/track.js");
  assert.deepEqual(chips(missed, outlook(missed, lives, now)).flatMap((c) => c.bus ?? []), ["89", "60"]);
  const s = status(missed, [me(15), [bus("51", ["X", 13], ["Z", 35]), bus("60", ["Y", 19])]], now);
  assert.deepEqual([s.problem, /^swap/.test(s.alert.key)], [null, true]);
  // 轉乘點其他車要等 20 分以上、或沒有車：要重新查
  const far = status(t, [me(15), [bus("51", ["X", 13], ["Z", 40])]], now);
  assert.equal(far.problem.kind, "transfer");
  assert.match(far.problem.text, /要等 23 分/);
  assert.equal(status(t, [me(15), [bus("51", ["X", 13]), bus("60")]], now).problem.kind, "transfer");
  // 下車在轉乘點等：同樣看所有能到的車
  const waiting = advance(missed, "alighted", now);
  assert.match(status(waiting, [[bus("51", ["Z", 35]), bus("60", ["Y", 6])]], now).title, /60 再 6 分/);
  assert.equal(status(waiting, [[bus("51", ["Z", 35])]], now).problem.kind, "transfer");
  // 使用者自己選了要等很久的路線：不算出問題
  const patient = pick(choosing(makeTrip(trackItem, trackRoute, trackPlan)), { option: trackRoute, board: clock("18:50"), lateMin: 0, legs: [{ wait: 0 }, { wait: 32 * 60000 }] }, trackPlan.origin, now);
  const later = { ...advance(advance(patient, "left", now), "boarded", now, "AAA-1"), dineAt: null };
  assert.equal(status(later, [me(15), [bus("51", ["Z", 40])]], now).problem, null);
  // 比預計早下車，選好的那班 51 還是同一班：等得比原本算的久，也不再重新規劃
  const chosen = pick(choosing(makeTrip(trackItem, trackRoute, trackPlan)), { option: trackRoute, board: clock("18:50"), lateMin: 0, legs: [{ wait: 0, board: clock("18:50") }, { wait: 25 * 60000, board: now + 40 * 60000 }] }, trackPlan.origin, now);
  const early = advance({ ...advance(advance(chosen, "left", now), "boarded", now, "AAA-1"), dineAt: null }, "alighted", now);
  assert.equal(status(early, [[bus("51", ["Z", 40])]], now).problem, null);
  assert.equal(status({ ...early, legs: early.legs }, [me(0), [bus("51", ["Z", 40])]], now).problem, null);
  assert.equal(status(early, [[bus("51", ["W", 70])]], now).problem.kind, "transfer");   // 選的那班沒了、下一班更晚：還是要重新查
});

test("追蹤：還沒出門時原本那班趕不上，先看同一站其他到得了的車", async () => {
  const { choosing, makeTrip, pick, soonest, status } = await import("../web/track/track.js");
  const now = clock("18:40"), live = (bus, m) => ({ bus, arrivals: [{ plate: bus, minutes: m, to_minutes: m + 10 }], minutes: m, status: null, time: null, at: now });
  const trip = { ...pick(choosing(makeTrip(trackItem, trackRoute, trackPlan)), { option: trackRoute, board: clock("18:42"), lateMin: 99 }, trackPlan.origin, now) };
  assert.equal(soonest(trip, [[live("89", 2), live("50", 9)]], now).trip.legs[0].bus, "50");
  assert.equal(status(trip, [[live("89", 2), live("50", 9)]], now).problem, null);
  assert.equal(soonest(trip, [[live("89", 12), live("50", 9)]], now).trip.legs[0].bus, "89");   // 原本那班趕得上就不換
});

test("追蹤：訂位時間已經過了就不再說會遲到；車早到，後面轉乘的班表不會跟著提早", async () => {
  const { choosing, makeTrip, pick, status } = await import("../web/track/track.js");
  const now = clock("22:21"), option = { ...trackRoute, sections: trackRoute.sections.map((s) => ({ ...s, start: s.start.replace("18:", "22:").replace("19:", "23:"), end: s.end })) };
  const trip = pick(choosing(makeTrip(trackItem, trackRoute, trackPlan)), { option, board: clock("22:45"), lateMin: 0 }, trackPlan.origin, now);
  assert.equal(status(trip, null, now).problem, null);
  assert.deepEqual(trip.legs.map((l) => l.boardAt), [clock("22:45"), clock("23:05")]);
});

test("追蹤：路線摘要（走幾分、搭哪些車）", async () => {
  const { chips, makeTrip } = await import("../web/track/track.js");
  const t = makeTrip(trackItem, trackRoute, trackPlan);
  assert.deepEqual(chips(t), [{ walk: 8 }, { bus: "89" }, { walk: 2 }, { bus: "51" }, { walk: 3 }]);
  assert.deepEqual(chips({ ...t, stage: "ride" }), [{ bus: "89" }, { walk: 2 }, { bus: "51" }, { walk: 3 }]);
});

test("追蹤：早到或晚到幾分（和班表比）", async () => {
  const { offBy } = await import("../web/track/track.js");
  assert.deepEqual([offBy(clock("22:47"), clock("22:53")), offBy(clock("22:55"), clock("22:53")), offBy(clock("22:53"), clock("22:53")), offBy(clock("23:30"), clock("22:53"))], ["早到 6 分", "晚到 2 分", null, null]);
});

test("沒選餐廳也能追蹤公車：自己輸入目的地", async () => {
  const { freeTrip, loadTrip, pick, saveTrip, setFrom, setTo, status } = await import("../web/track/track.js");
  const box = {}, storage = { getItem: (k) => box[k] ?? null, setItem: (k, v) => (box[k] = v), removeItem: (k) => delete box[k] };
  const blank = freeTrip();
  assert.deepEqual([blank.item.name, blank.legs, blank.stage, blank.plan.origin], ["", [], "pick", null]);
  const going = setTo(setFrom(blank, { label: "家", lat: 24.1, lng: 120.6 }), { id: "place", name: "甲地", to: { lat: 24.2, lng: 120.7 } });
  assert.equal(status(going, [null], 0).title, "搜尋家到甲地的路線");
  saveTrip(storage, going);
  assert.equal(loadTrip(storage).item.name, "甲地");   // 還沒選到車就重新整理，目的地還在
  const on = pick(going, { option: trackRoute, board: new Date(2026, 11, 10, 18, 0).getTime(), lateMin: 0 }, going.from, new Date(2026, 11, 10, 17, 50).getTime());
  assert.deepEqual([on.stage, on.free, on.item.name, on.dineAt], ["leave", true, "甲地", null]);
});

test("首頁功能卡片的插圖會動：看得到才播，設定成減少動態效果就不動", () => {
  const read = (f) => readFileSync(new URL(`../web/${f}`, import.meta.url), "utf8");
  assert.match(read("home/page.js"), /IntersectionObserver/);
  const [still, moving] = read("home/style.css").split("@media (prefers-reduced-motion: no-preference)");
  assert.match(moving, /@keyframes/);
  assert.doesNotMatch(still, /animation:/);
  assert.equal(read("index.html").match(/<svg class="art"/g).length, 6);
});

test("自己的 Gemini API key 和模型：只存瀏覽器，只跟會用到 AI 的請求一起送", async () => {
  const { loadGemini, saveGemini } = await import("../web/chat/prefs.js");
  const { geminiHeaders, parseRequest, fetchModels, liveArrivals } = await import("../web/shared/backend.js");
  const data = {}, box = { getItem: (k) => data[k] ?? null, setItem: (k, v) => { data[k] = v; }, removeItem: (k) => { delete data[k]; } };
  assert.deepEqual(loadGemini(box), { key: "", model: "" });
  assert.deepEqual(saveGemini(box, { key: " my-key ", model: "m1" }), { key: "my-key", model: "m1" });
  assert.deepEqual(loadGemini(box), { key: "my-key", model: "m1" });
  assert.match(saveGemini(box, { key: "中文 key", model: "" }).error, /key/);   // 不能放進標頭的字
  assert.deepEqual(loadGemini(box).key, "my-key");
  saveGemini(box, { key: "", model: "" });
  assert.deepEqual(data, {});                                                  // 清掉就不留
  assert.deepEqual(geminiHeaders({ key: "", model: "" }), {});
  assert.deepEqual(geminiHeaders({ key: "k", model: "m" }), { "X-Gemini-Key": "k", "X-Gemini-Model": "m" });

  const real = globalThis.fetch, calls = [];
  globalThis.fetch = async (url, opts) => { calls.push([url, opts?.headers ?? {}, opts?.body ?? ""]); return { ok: true, json: async () => ({ models: [], default: "m" }) }; };
  try {
    await parseRequest("火鍋", { baseUrl: "http://x", gemini: { key: "k", model: "m" } });
    await liveArrivals([], { baseUrl: "http://x" });
    await fetchModels("http://x");
  } finally { globalThis.fetch = real; }
  assert.equal(calls[0][1]["X-Gemini-Key"], "k");
  assert.ok(!calls.some(([url, , body]) => `${url}${body}`.includes('"k"')));   // key 不進網址和內容
  assert.ok(!calls[1][1]["X-Gemini-Key"]);
});

test("追蹤：走完全程顯示「已抵達目的地」", async () => {
  const { status } = await import("../web/track/track.js");
  assert.equal(status({ stage: "done", legs: [{}], leg: 0 }, [null], 0).title, "已抵達目的地");
});

test("輸入搭的公車號碼：離使用者最近、夠近的那台當成搭上的車", async () => {
  const { onBus } = await import("../web/track/track.js");
  assert.equal(onBus([{ plate: "A", meters: 40 }, { plate: "B", meters: 900 }]), "A");
  assert.equal(onBus([{ plate: "B", meters: 900 }]), null);   // 都太遠：不猜，只照路線追
  assert.equal(onBus([]), null);
});

test("重新規劃：原本的路線也一起比，多轉一次車當成晚 10 分到，沒有比較好就留原本的", async () => {
  const { bestRoute, keptOption, makeTrip } = await import("../web/track/track.js");
  const alt = (arrive, buses, kept = false) => ({ ok: true, arrive: clock(arrive), option: { kept, sections: buses.map((bus) => ({ type: "bus", bus })) } });
  const mine = alt("19:20", ["89"], true);
  assert.equal(bestRoute([alt("19:15", ["50", "51"]), mine]), mine);                     // 早 5 分但多轉一次：留原本的
  assert.equal(bestRoute([alt("19:05", ["50", "51"]), mine]).arrive, clock("19:05"));    // 早 15 分：換
  assert.equal(bestRoute([alt("19:19", ["50"]), mine]).arrive, clock("19:19"));          // 一樣不用轉乘、比較早：換
  assert.equal(bestRoute([alt("19:20", ["50"]), mine]), mine);                           // 一樣：留原本的
  assert.equal(bestRoute([{ ...mine, ok: false }, alt("19:40", ["50", "51"])]).arrive, clock("19:40"));   // 原本的搭不到了
  assert.equal(bestRoute([]), undefined);
  // 原本的路線換成查路線的格式：從這一段開始（車上就從下一段），同樣的車、同樣的站
  const trip = makeTrip(trackItem, trackRoute, trackPlan);
  const again = (t) => makeTrip(trackItem, keptOption(t), trackPlan, { base: clock("18:40") }).legs.map((l) => [l.bus, l.from, l.to, l.walk, l.ride]);
  assert.deepEqual(again(trip), [["89", "甲站", "乙站", 8, 10], ["51", "丙站", "丁站", 2, 6]]);
  assert.deepEqual(again({ ...trip, stage: "ride" }), [["51", "丙站", "丁站", 2, 6]]);
  assert.equal(keptOption({ ...trip, stage: "ride", leg: 1 }), null);                   // 最後一段已經在車上：沒有要比的
  assert.equal(keptOption({ ...trip, legs: [] }), null);
});

test("到了轉乘站：從轉乘站重新查一次到目的地的班次，每個轉乘站只查一次", async () => {
  const { advance, choosing, makeTrip, pick, transferCheck } = await import("../web/track/track.js");
  const now = clock("18:52");
  const start = pick(choosing(makeTrip(trackItem, trackRoute, trackPlan)), { option: trackRoute, board: clock("18:50"), lateMin: 0 }, trackPlan.origin, now);
  const riding = advance(advance(start, "left", now), "boarded", now);
  assert.equal(transferCheck(riding), null);                                  // 還在車上
  assert.equal(transferCheck(advance(start, "left", now)), null);             // 第一段的上車站不算轉乘
  const there = advance(riding, "alighted", clock("18:58"));
  const key = transferCheck(there);
  assert.ok(key);
  assert.equal(transferCheck(there, key), null);                              // 查過了
});
