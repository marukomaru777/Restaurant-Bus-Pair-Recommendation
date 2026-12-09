// 轉換與 mock 解析的檢查：cd ui && node --test
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ApiError, getRecommendations, parseRequest } from "./backend.js";
import { queryVariants, searchPlaces } from "./geocode.js";
import { mockParse } from "./mock_parse.js";

const mock = JSON.parse(readFileSync(new URL("./mock_result.json", import.meta.url), "utf-8"));
const query = { context: "慶生", depart: "2026-12-10T19:00", origin: { lat: 24.1372, lng: 120.6869 },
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
  assert.deepEqual(r.request, { context: "慶生", budget: 750, depart: "2026-12-05T19:00" });
  assert.equal(r.ready, true);
});

test("缺欄位時追問，回答接在後面再解析", () => {
  assert.deepEqual(mockParse("三個人朋友聚餐 預算1200", now).questions.map((q) => q.field), ["budget", "depart"]);
  const r = mockParse("三個人朋友聚餐 預算1200\n每人\n明天晚上7點", now);
  assert.deepEqual(r.request, { context: "朋友聚餐", budget: 1200, depart: "2026-12-05T19:00" });
});

test("沒說幾個人預設 1 人", () => {
  for (const text of ["朋友聚餐 預算1200", "朋友聚餐 總共1200"]) {
    const r = mockParse(text, now);
    assert.equal(r.request.budget, 1200);
    assert.match(r.notes[0], /預設 1 人/);
    assert.deepEqual(r.questions.map((q) => q.field), ["depart"]);
  }
});

test("只是解決晚餐也算有情境", () => {
  const r = mockParse("今天晚上7點想簡單解決晚餐，200以內", now);
  assert.deepEqual(r.request, { context: "晚餐", budget: 200, depart: "2026-12-04T19:00" });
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

test("只有一個開關 mock：true 用規則解析＋假資料；false 用 Gemini 與即時 TDX；沒設當 true", async () => {
  const { uiConfig } = await import("./config.js");
  const base = { mockScenario: "all_kinds", apiBase: "http://127.0.0.1:8000", planner: "llm" };
  assert.deepEqual(uiConfig({}), { mock: true, record: false, parseSource: "mock", dataSource: "mock", offline: true, ...base });
  assert.equal(uiConfig({ MOCK: "false", RECORD: "true" }).record, true);   // 錄音開關（.env 的 RECORD），預設關
  assert.equal(uiConfig({ MOCK: "true", RECORD: "true" }).record, false);   // mock 沒有 AI 回應可錄
  assert.deepEqual(uiConfig({ MOCK: "true" }), uiConfig({}));
  assert.deepEqual(uiConfig({ MOCK: "false" }), { mock: false, record: false, parseSource: "api", dataSource: "api", offline: false, ...base });
  assert.equal(uiConfig({ MOCK: "false", PLANNER: "rule" }).planner, "rule");
  assert.ok(!JSON.stringify(uiConfig({ MOCK: "false", TDX_CLIENT_ID: "secret" })).includes("secret"), "機密不能送到瀏覽器");
});

test("畫面上的唯讀模式字樣", async () => {
  const { modeText, uiConfig } = await import("./config.js");
  assert.equal(modeText(uiConfig({})), "模式：Mock（規則解析＋假資料，不呼叫任何服務）");
  assert.equal(modeText(uiConfig({ MOCK: "false" })), "模式：真實（Gemini 解析與 agent＋即時查 TDX）");
  assert.equal(modeText(uiConfig({ MOCK: "false", RECORD: "true" })), "模式：真實（Gemini 解析與 agent＋即時查 TDX）・🔴 錄音中");
  assert.equal(modeText(uiConfig({})), "模式：Mock（規則解析＋假資料，不呼叫任何服務）"); // 有錄音的請求會重播，畫面另外標示
});

test("系統設定（mock、mock_scenario、api_base）讀 .env；呼叫 API 的參數（agent 規劃器）讀 config.toml [agent]", async () => {
  const { parseDotenv, tomlSection, screenConfig } = await import("./config.js");
  assert.deepEqual(parseDotenv('\uFEFF# 註解\nMOCK = "false"\n\nTDX_CLIENT_SECRET=a=b\n'), { MOCK: "false", TDX_CLIENT_SECRET: "a=b" });
  const toml = '[api]\nport = 8000\n\n[agent]   # 註解\nplanner = "rule"   # 行尾註解\n[x]\nplanner = "llm"\n';
  assert.deepEqual(tomlSection(toml, "agent"), { PLANNER: "rule" });
  const c = screenConfig({ dotenv: "MOCK=false\nAPI_BASE=http://x:1\nGEMINI_API_KEY=secret\n", toml, env: {} });
  assert.deepEqual([c.mock, c.apiBase, c.planner], [false, "http://x:1", "rule"]);
  assert.ok(!JSON.stringify(c).includes("secret"), "機密不能送到瀏覽器");
  assert.equal(screenConfig({ dotenv: "MOCK=false\n", toml: "", env: { MOCK: "true" } }).mock, true); // 行程環境變數最優先
});

test("agent（mock 資料）：一次完成，Agent 過程列出召回、查核、結束", async () => {
  const { runAgent } = await import("./backend.js");
  const res = await runAgent(query, { mock, scenario: "rich" });
  assert.equal(res.status, "done");
  assert.deepEqual(res.trace.map((t) => t.tool), ["retrieve_candidates", "check_restaurants", "finish"]);
  assert.equal(res.result.groups.recommended.length, (await getRecommendations(query, { mock, scenario: "rich" })).groups.recommended.length);
});

test("agent（API）：先問問題，回答後完成；回答時帶 accept", async () => {
  const { runAgent, answerAgent } = await import("./backend.js");
  const sent = [];
  const replies = [
    { session_id: "s1", status: "asking", question: "改 19:15？", options: ["同意", "不要"],
      proposal: { field: "depart", value: "2026-12-10T19:15" }, query: {}, trace: [{ tool: "ask_user", args: {} }], notes: [] },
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
  const { traceLines } = await import("./agent_view.js");
  const lines = traceLines([
    { tool: "retrieve_candidates", args: {}, result: { candidates: [{ id: "R1", name: "A" }, { id: "R2", name: "B" }] } },
    { tool: "check_restaurants", args: { ids: ["R1"] }, error: "要先召回" },
    { tool: "check_restaurants", args: { ids: ["R1", "R2"] }, result: { results: [{ id: "R1", state: "T" }, { id: "R2", state: "F" }] } },
    { tool: "ask_user", args: { question: "改 19:15？", proposal: { field: "depart", value: "2026-12-10T19:15" } }, result: { asked: true } },
    { tool: "user_answer", args: { text: "同意", accept: true }, result: { applied: true } },
    { tool: "finish", args: {}, result: null },
  ]);
  assert.deepEqual(lines.map((l) => l.title), ["召回候選", "查公車與條件", "查公車與條件", "問你", "你的回答", "排序並結束"]);
  assert.equal(lines[0].detail, "找到 2 家：A、B");
  assert.ok(lines[1].blocked && lines[1].detail.includes("要先召回"));
  assert.equal(lines[2].detail, "A 通過、B 不通過");   // 用召回時的店名
  assert.equal(lines[3].detail, "改 19:15？（提議：出發時間 → 2026-12-10T19:15）");
  assert.equal(lines[4].detail, "同意（已套用，重新召回與查核）");
});

test("agent 的提問：有提議時附上要改哪一項、改成什麼", async () => {
  const { agentNote } = await import("./agent_view.js");
  assert.equal(agentNote({ question: "從哪裡出發？", proposal: null }), "從哪裡出發？");
  assert.equal(agentNote({ question: "都要走太遠，放寬一點？", proposal: { field: "walk", value: 15 } }),
    "都要走太遠，放寬一點？（提議：單段步行上限 → 15 分）");
  assert.equal(agentNote({ question: "晚一點出發？", proposal: { field: "depart", value: "2026-12-10T19:15" } }),
    "晚一點出發？（提議：出發時間 → 12/10 19:15）");
});

test("「一個人500元」的一個人是預算人數，不是用餐場合", () => {
  assert.equal(mockParse("後天晚上六點半從勤美出發去聚餐，一個人500元", now).request.context, "聚餐");
  assert.equal(mockParse("今天晚上一個人吃飯，預算最多三百", now).request.context, "一個人"); // 單純說一個人吃飯仍是場合
});

test("聊天框：agent 查完後的回覆說明各組家數與第一名", async () => {
  const { resultMessage } = await import("./agent_view.js");
  const groups = (r, u, x) => ({ recommended: Array(r).fill({ name: "示意餐廳 B" }), uncertain: Array(u).fill({}), rejected: Array(x).fill({}) });
  assert.equal(resultMessage({ status: "ok", groups: groups(2, 1, 1) }),
    "查好了：推薦 2 家、暫定 1 家、排除 1 家。第一名是「示意餐廳 B」，詳細路線在下面。");
  assert.equal(resultMessage({ status: "ok", groups: groups(0, 1, 2) }),
    "查好了：推薦 0 家、暫定 1 家、排除 2 家。沒有全部條件都通過的店，我不會自己放寬條件；可以看下面的暫定，或換個條件再問我。");
  // 第一名有 AI 寫的推薦理由（已通過事實查核）就接在後面；排序仍是程式決定的
  const withWhy = groups(1, 0, 0);
  withWhy.recommended = [{ name: "示意餐廳 B", explanation: "「學生聚餐首選」，搭 309 約 14 分到。" }];
  assert.equal(resultMessage({ status: "ok", groups: withWhy }),
    "查好了：推薦 1 家、暫定 0 家、排除 0 家。第一名是「示意餐廳 B」：「學生聚餐首選」，搭 309 約 14 分到。詳細路線在下面。");
  assert.equal(resultMessage({ status: "no_candidates", groups: groups(0, 0, 0), empty_reason: "沒有情境相符的餐廳。" }),
    "沒有情境相符的餐廳。換個說法或情境再問我看看。");
});

test("聊天框只有一個輸入框：agent 在問就回 agent，解析在追問就當回答，否則是新需求", async () => {
  const { chatTarget } = await import("./agent_view.js");
  assert.equal(chatTarget({ agentAsking: true, pendingQuestion: true }), "agent");
  assert.equal(chatTarget({ agentAsking: false, pendingQuestion: true }), "answer");
  assert.equal(chatTarget({ agentAsking: false, pendingQuestion: false }), "new");
});

test("右側範例：從 demo_sentences.json 取句子，照編號排", async () => {
  const { exampleSentences } = await import("./demo.js");
  const json = JSON.parse(readFileSync(new URL("./demo_sentences.json", import.meta.url), "utf-8"));
  const list = exampleSentences(json);
  assert.equal(list.length, json.sentences.length);
  assert.deepEqual(list[0], { id: "01", text: "明天晚上七點跟女友慶生，兩個人預算一千五" });
  assert.deepEqual(exampleSentences({ sentences: [{ id: "02", text: "b" }, { id: "01", text: "a" }] }).map((s) => s.text), ["a", "b"]);
});

test("訊息裡提到的出發地對到常用地點：簡稱、台／臺都認得，認不得回 null", async () => {
  const { matchPlace } = await import("./places.js");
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
  const { ORIGIN_CHOICES, PRESETS, matchPlace } = await import("./places.js");
  assert.deepEqual(ORIGIN_CHOICES.map((c) => c.label), ["現在位置", "中興大學（國光路）", "台中火車站", "勤美誠品"]);
  assert.deepEqual(PRESETS["中興大學（國光路）"], [24.1213, 120.6793]); // TDX 站牌「中興大學(國光路)」兩個方向的中點
  assert.equal(ORIGIN_CHOICES[0].place, null); // 現在位置用瀏覽器定位
  for (const c of ORIGIN_CHOICES.slice(1)) assert.ok(PRESETS[c.place], `${c.place} 要有座標`);
  assert.equal(matchPlace("中興大學"), "中興大學（國光路）");
  assert.equal(matchPlace("興大"), "中興大學（國光路）");
});

test("追問時 AI 先給建議答案，而且接回原句後解析得出來", async () => {
  const { suggestAnswer } = await import("./agent_view.js");
  const s = (field, question, sentence = "") => suggestAnswer({ field, question }, sentence);
  assert.equal(s("budget", "每人預算大概多少元？"), "每人500元");
  assert.equal(s("budget", "預算 1500 元是每人還是總共？"), "總共");
  assert.equal(s("people", "預算 1500 元是總共的話，一共幾個人？"), "2個人");
  assert.equal(s("depart", "12/11（週五）幾點出發？"), "晚上七點");
  assert.equal(s("depart", "12/11（週五）幾點出發？", "週五中午想吃拉麵"), "中午十二點");
  assert.equal(s("depart", "哪一天 19:00 出發？今天、明天，或其他日期？"), "明天");
  assert.equal(s("depart", "哪一天幾點出發？"), "明天晚上七點");
  assert.equal(s("depart", "12/01 19:00 已經過了，要哪一天幾點出發？"), "明天晚上七點");
  assert.equal(s("context", "想吃什麼或什麼場合？"), "聚餐");
  // 建議接回原句後 mock 解析要能補齊
  for (const [sentence, q] of [["朋友聚餐，明天晚上七點", { field: "budget", question: "每人預算大概多少元？" }],
    ["明天晚上七點約會，每人500", { field: "context", question: "想吃什麼或什麼場合？" }],
    ["朋友聚餐，每人500", { field: "depart", question: "哪一天幾點出發？" }]]) {
    const r = mockParse(`${sentence}\n${suggestAnswer(q, sentence)}`, now);
    assert.ok(!r.questions.some((x) => x.field === q.field), `${sentence} → ${JSON.stringify(r.questions)}`);
  }
});

test("補問的建議答案跟著解析結果回來（API 由 Gemini 給，mock 用規則代替），畫面只讀 question.suggestion", () => {
  const r = mockParse("朋友聚餐", now);
  assert.deepEqual(r.questions.map((q) => [q.field, q.suggestion]), [["budget", "每人500元"], ["depart", "明天晚上七點"]]);
});

test("錄音：AI 模式的回應存下來，mock 用同樣的請求就重播；offline 不算在請求裡", async () => {
  const { makeTape } = await import("./tape.js");
  const saved = [];
  const tape = makeTape([], (e) => saved.push(e));
  tape.record("/agent", { context: "慶生", offline: false, depart: "2026-12-10T19:00" }, { status: "done" });
  assert.deepEqual(tape.lookup("/agent", { depart: "2026-12-10T19:00", context: "慶生", offline: true }), { status: "done" });
  assert.equal(tape.lookup("/agent", { context: "約會", depart: "2026-12-10T19:00" }), null);
  assert.deepEqual(saved.map((e) => [e.path, e.body.context, e.response.status]), [["/agent", "慶生", "done"]]);
  assert.equal(makeTape(saved).size(), 1); // 從存檔載回來
});

test("mock 解析：有錄音就重播 AI 的解析（含建議答案），沒有才用規則", async () => {
  const { makeTape } = await import("./tape.js");
  const recorded = { request: { context: "拉麵" }, questions: [{ field: "budget", question: "預算？", suggestion: "每人300元" }], ready: false, notes: [] };
  const tape = makeTape([{ path: "/parse", body: { text: "想吃拉麵" }, response: recorded }]);
  const r = await parseRequest("想吃拉麵", { source: "mock", tape });
  assert.equal(r.replayed, true);
  assert.equal(r.questions[0].suggestion, "每人300元");
  assert.notEqual((await parseRequest("朋友聚餐", { source: "mock", tape })).replayed, true);
});

test("mock agent：有錄音就重播（含追問與回答），回答沒錄到就明說，不亂編", async () => {
  const { makeTape } = await import("./tape.js");
  const { runAgent, answerAgent } = await import("./backend.js");
  const query = { context: "慶生", depart: "2026-12-10T19:00", origin: { lat: 24.15, lng: 120.66 },
    budget: { amount: 600, unit: "per_person" }, walk_max_min: 10, k: 5, meal_min: null };
  const body = { context: "慶生", budget: 600, depart: "2026-12-10T19:00", origin: [24.15, 120.66], walk_min: 10, recall_k: 5, planner: "llm" };
  const asking = { session_id: "s1", status: "asking", question: "改 19:15？", options: ["同意", "不要"], proposal: { field: "depart" }, query: body, trace: [] };
  const done = { session_id: "s1", status: "done", query: body, trace: [], recommended: [], uncertain: [], rejected: [], notes: [] };
  const tape = makeTape([{ path: "/agent", body, response: asking },
    { path: "/agent/s1/answer", body: { text: "同意", accept: true }, response: done }]);
  const opts = { source: "mock", tape, planner: "llm" };
  const a = await runAgent(query, opts);
  assert.equal(a.status, "asking");
  assert.equal(a.replayed, true);
  assert.equal((await answerAgent("s1", "同意", true, opts)).status, "done");
  await assert.rejects(answerAgent("s1", "不要", false, opts), /沒有錄到/);
});

test("serve.js 的錄音存檔：同一個請求只留最新一筆，其他照舊", async () => {
  const { addRecording } = await import("./tape.js");
  const a = { path: "/parse", body: { text: "a" }, response: { v: 1 } };
  const b = { path: "/parse", body: { text: "b" }, response: { v: 1 } };
  const a2 = { path: "/parse", body: { text: "a" }, response: { v: 2 } };
  assert.deepEqual(addRecording({ entries: [a, b] }, a2), { entries: [b, a2] });
  assert.deepEqual(addRecording(null, a), { entries: [a] });
});
