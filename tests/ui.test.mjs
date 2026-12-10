// 轉換與 mock 解析的檢查：cd ui && node --test
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ApiError, getRecommendations, parseRequest } from "../web/backend.js";
import { queryVariants, searchPlaces } from "../web/places.js";
import { mockParse } from "../web/mock_parse.js";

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
  const { uiConfig } = await import("../web/config.js");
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
    const files = await readdir(out);
    for (const f of ["index.html", "app.js", "style.css", "config.js", "config.json"]) assert.ok(files.includes(f), f);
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
  const { waitForServer } = await import("../web/backend.js");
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
  const { demoConfig, uiConfig } = await import("../web/config.js");
  const c = demoConfig(uiConfig({ MOCK: "false", RECORD: "true", API_BASE: "http://x:1/" }));
  assert.deepEqual([c.mock, c.record, c.apiBase], [true, false, "http://x:1/demo"]);
});

test("畫面上的唯讀模式字樣", async () => {
  const { modeText, uiConfig } = await import("../web/config.js");
  assert.equal(modeText(uiConfig({})), "模式：Demo（重播錄好的查詢，不呼叫 Gemini 與 TDX）");
  assert.equal(modeText(uiConfig({ MOCK: "false" })), "模式：真實（Gemini 解析與 agent＋即時查 TDX）");
  assert.equal(modeText(uiConfig({ MOCK: "false", RECORD: "true" })), "模式：真實（Gemini 解析與 agent＋即時查 TDX）・錄音中");
  assert.equal(modeText(uiConfig({})), "模式：Demo（重播錄好的查詢，不呼叫 Gemini 與 TDX）"); // 有錄音的請求會重播，畫面另外標示
});

test("系統設定（mock、mock_scenario、api_base）讀 .env；呼叫 API 的參數（agent 規劃器）讀 config.toml [agent]", async () => {
  const { parseDotenv, tomlSection, screenConfig } = await import("../web/config.js");
  assert.deepEqual(parseDotenv('\uFEFF# 註解\nMOCK = "false"\n\nTDX_CLIENT_SECRET=a=b\n'), { MOCK: "false", TDX_CLIENT_SECRET: "a=b" });
  const toml = '[api]\nport = 8000\n\n[agent]   # 註解\nplanner = "rule"   # 行尾註解\n[x]\nplanner = "llm"\n';
  assert.deepEqual(tomlSection(toml, "agent"), { PLANNER: "rule" });
  const c = screenConfig({ dotenv: "MOCK=false\nAPI_BASE=http://x:1\nGEMINI_API_KEY=secret\n", toml, env: {} });
  assert.deepEqual([c.mock, c.apiBase, c.planner], [false, "http://x:1", "rule"]);
  assert.ok(!JSON.stringify(c).includes("secret"), "機密不能送到瀏覽器");
  assert.equal(screenConfig({ dotenv: "MOCK=false\n", toml: "", env: { MOCK: "true" } }).mock, true); // 行程環境變數最優先
});

test("agent（mock 資料）：一次完成，Agent 過程列出召回、查核、結束", async () => {
  const { runAgent } = await import("../web/backend.js");
  const res = await runAgent(query, { mock, scenario: "rich" });
  assert.equal(res.status, "done");
  assert.deepEqual(res.trace.map((t) => t.tool), ["retrieve_candidates", "check_restaurants", "finish"]);
  assert.equal(res.result.groups.recommended.length, (await getRecommendations(query, { mock, scenario: "rich" })).groups.recommended.length);
});

test("agent（API）：先問問題，回答後完成；回答時帶 accept", async () => {
  const { runAgent, answerAgent } = await import("../web/backend.js");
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
  const { traceLines } = await import("../web/chat.js");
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
  assert.equal(lines[2].detail, "A 通過、B 不通過");   // 用召回時的店名
  assert.equal(lines[3].detail, "改 19:15？（提議：訂位時間 → 2026-12-10T19:15）");
  assert.equal(lines[4].detail, "同意（已套用，重新召回與查核）");
});

test("agent 的提問：有提議時附上要改哪一項、改成什麼", async () => {
  const { agentNote } = await import("../web/chat.js");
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
  const { resultMessage } = await import("../web/chat.js");
  const groups = (r, u, x) => ({ recommended: Array(r).fill({ name: "示意餐廳 B" }), uncertain: Array(u).fill({}), rejected: Array(x).fill({}) });
  assert.equal(resultMessage({ status: "ok", groups: groups(2, 1, 1) }),
    "查好了：推薦 2 家、暫定 1 家、排除 1 家。第一名是「示意餐廳 B」，詳細路線在下面。");
  assert.equal(resultMessage({ status: "ok", groups: groups(0, 1, 2) }),
    "查好了：推薦 0 家、暫定 1 家、排除 2 家。沒有全部條件都通過的店，我不會自己放寬條件；可以看下面的暫定，或換個條件再問我。");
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
  const { chatTarget } = await import("../web/chat.js");
  assert.equal(chatTarget({ agentAsking: true, pendingQuestion: true }), "agent");
  assert.equal(chatTarget({ agentAsking: false, pendingQuestion: true }), "answer");
  assert.equal(chatTarget({ agentAsking: false, pendingQuestion: false }), "new");
});

test("右側範例：從 demo_sentences.json 取句子，照編號排", async () => {
  const { exampleSentences } = await import("../web/chat.js");
  const json = JSON.parse(readFileSync(new URL("../offline-data/demo_sentences.json", import.meta.url), "utf-8"));
  const list = exampleSentences(json);
  assert.equal(list.length, json.sentences.length);
  assert.deepEqual(list[0], { id: "01", text: "明天晚上七點跟女友慶生，兩個人預算一千五" });
  assert.deepEqual(exampleSentences({ sentences: [{ id: "18", text: "b" }, { id: "02", text: "a" }] }), [{ id: "01", text: "a" }, { id: "02", text: "b" }]); // 重新編號
});

test("訊息裡提到的出發地對到常用地點：簡稱、台／臺都認得，認不得回 null", async () => {
  const { matchPlace } = await import("../web/places.js");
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
  const { ORIGIN_CHOICES, PRESETS, matchPlace } = await import("../web/places.js");
  assert.deepEqual(ORIGIN_CHOICES.map((c) => c.label), ["現在位置", "中興大學（國光路）", "台中火車站", "勤美誠品"]);
  assert.deepEqual(PRESETS["中興大學（國光路）"], [24.1213, 120.6793]); // TDX 站牌「中興大學(國光路)」兩個方向的中點
  assert.equal(ORIGIN_CHOICES[0].place, null); // 現在位置用瀏覽器定位
  for (const c of ORIGIN_CHOICES.slice(1)) assert.ok(PRESETS[c.place], `${c.place} 要有座標`);
  assert.equal(matchPlace("中興大學"), "中興大學（國光路）");
  assert.equal(matchPlace("興大"), "中興大學（國光路）");
});

test("追問時 AI 先給建議答案，而且接回原句後解析得出來", async () => {
  const { suggestAnswer } = await import("../web/chat.js");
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
  const { followUp } = await import("../web/mock_parse.js");
  const r = { request: { context: "朋友聚餐", budget: 300 }, notes: [], recorded_at: "2026-12-10T06:30:00.000Z",
    questions: [{ field: "dine_at", question: "哪一天幾點用餐？", suggestion: "明天晚上七點" }] };
  assert.equal(followUp(r, "朋友聚餐\n明天晚上七點", new Date(r.recorded_at)).request.dine_at, "2026-12-11T19:00");
});

test("後端重播的回應，畫面標示「重播」", async () => {
  const { runAgent } = await import("../web/backend.js");
  const old = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ replayed: true, status: "asking", trace: [] }) });
  try {
    assert.equal((await runAgent(query, { source: "api", baseUrl: "http://x" })).replayed, true);
  } finally {
    globalThis.fetch = old;
  }
});

test("追問的回答由程式解析：AI 第一次解析的欄位保留，只補缺的；不再呼叫 AI", async () => {
  const { followUp } = await import("../web/mock_parse.js");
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
  const { suggestAnswer } = await import("../web/chat.js");
  assert.equal(suggestAnswer({ field: "dine_at", question: "12/10（週四）幾點用餐？" }, "明天下午要和朋友去咖啡廳"), "下午三點");
  assert.equal(suggestAnswer({ field: "dine_at", question: "12/10（週四）幾點用餐？" }, "明天早上吃早餐"), "早上九點");
});

test("第一次 AI 解析就給每個缺的欄位預測答案；AI 沒給的由程式補；之後逐一確認沿用 AI 的預測", async () => {
  const { followUp, withSuggestions } = await import("../web/mock_parse.js");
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
  const { followUp, withSuggestions } = await import("../web/mock_parse.js");
  const sentence = "朋友聚餐，每人500元", recorded_at = "2026-12-23T04:00:00.000Z";
  const ai = { request: { context: "朋友聚餐", budget: 500 }, recorded_at, notes: [],
    questions: [{ field: "dine_at", question: "哪一天幾點用餐？", suggestion: "晚餐七點" }] };   // 沒說哪一天
  const first = withSuggestions(ai, sentence);
  assert.equal(first.questions[0].suggestion, "明天晚上七點");
  assert.equal(followUp(first, `${sentence}\n明天晚上七點`, new Date(recorded_at)).request.dine_at, "2026-12-24T19:00");
});

test("首頁：目前時間與氣溫；天氣讀不到也照樣顯示時間", async () => {
  const { homeHeader, readWeather } = await import("../web/chat.js");
  const w = readWeather({ current: { temperature_2m: 22.5, weather_code: 53 } });
  assert.deepEqual(w, { temp: 22.5, text: "毛毛雨" });
  const at = new Date(2026, 11, 10, 18, 7);
  assert.equal(homeHeader(at, w), "12/10（週四）18:07｜臺中 22.5°C 毛毛雨");
  assert.equal(homeHeader(at, null), "12/10（週四）18:07｜氣溫讀不到");
});

test("首頁：依時段與氣溫產生當下的查詢；從現在（5 分鐘後）出發、預算是標明的假設", async () => {
  const { nowQuery } = await import("../web/chat.js");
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
  const { fetchWeather } = await import("../web/backend.js");
  let url = "";
  const ok = async (u) => { url = u; return { ok: true, json: async () => ({ current: { temperature_2m: 19, weather_code: 0 } }) }; };
  assert.deepEqual(await fetchWeather([24.13721, 120.68694], ok), { temp: 19, text: "晴" });
  assert.match(url, /^https:\/\/api\.open-meteo\.com\/v1\/forecast\?latitude=24\.14&longitude=120\.69&/);
  assert.equal(await fetchWeather([24, 120], async () => { throw new Error("offline"); }), null);
  assert.equal(await fetchWeather([24, 120], async () => ({ ok: false })), null);
});

test("畫面上不用 emoji（使用者要求）：介面程式、HTML、範例句都不含 emoji", () => {
  const EMOJI = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{23E9}-\u{23FA}\u{2328}\u{231A}\u{231B}\u{26F6}]/u;
  for (const f of ["app.js", "chat.js", "config.js", "backend.js", "mock_parse.js", "places.js", "prefs.js", "saved.js", "index.html", "../offline-data/demo_sentences.json"]) {
    const lines = readFileSync(new URL(`../web/${f}`, import.meta.url), "utf-8").split("\n");
    const bad = lines.map((l, i) => [i + 1, l]).filter(([, l]) => EMOJI.test(l));
    assert.deepEqual(bad, [], `${f} 還有 emoji`);
  }
});

test("Agent 過程：查交通前查店家資料（HERE）補了什麼要寫出來", async () => {
  const { traceLines } = await import("../web/chat.js");
  const lines = traceLines([
    { tool: "retrieve_candidates", args: {}, result: { candidates: [{ id: "R1", name: "甲" }, { id: "R2", name: "乙" }] } },
    { tool: "check_restaurants", args: { ids: ["R1", "R2"] },
      result: { lookup: [{ id: "R2", filled: ["營業時間", "座標"] }], results: [{ id: "R1", state: "T" }, { id: "R2", state: "U" }] } },
  ]);
  assert.equal(lines[1].title, "驗證情境、店家資料與交通");
  assert.equal(lines[1].detail, "HERE 補上：乙 營業時間、座標｜甲 通過、乙 不確定");
});

test("推薦時刻表：每列是名次、餐廳、路線號、上車站與時間、抵達、每人價位", async () => {
  const { timetableRows } = await import("../web/chat.js");
  const walk = (start, end, minutes, from, to) => ({ type: "walk", start, end, minutes, from, to, bus: null });
  const bus = (start, end, minutes, from, to, b) => ({ type: "bus", start, end, minutes, from, to, bus: b });
  const items = [
    { name: "森川燒肉", level: "高", price: [600, 800], route: { arrive: "18:51", travel_min: 27,
      sections: [walk("18:25", "18:28", 3, "出發地", "國光路口"), bus("18:28", "18:45", 17, "國光路口", "公益忠明路口", "35"),
        bus("18:48", "18:49", 1, "公益忠明路口", "向上路", "300"), walk("18:49", "18:51", 2, "向上路", "森川燒肉")] } },
    { name: "沒路線的店", level: "中", price: null, route: null },
  ];
  assert.deepEqual(timetableRows(items), [
    { rank: 1, name: "森川燒肉", sub: "情境符合度 高", buses: ["35", "300"], board: "國光路口 18:28", arrive: "18:51", price: "約 600–800" },
    { rank: 2, name: "沒路線的店", sub: "情境符合度 中", buses: [], board: "未取得公車方案", arrive: "—", price: "價格未知" },
  ]);
});

test("第一名的路線步驟：步行、搭車（站名與時間）、抵達", async () => {
  const { routeSteps } = await import("../web/chat.js");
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
  const { loadPrefs, savePrefs, DEFAULT_PREFS } = await import("../web/prefs.js");
  const mem = (init = {}) => { const d = { ...init }; return { getItem: (k) => d[k] ?? null, setItem: (k, v) => { d[k] = v; }, d }; };
  assert.deepEqual(loadPrefs(mem()), DEFAULT_PREFS);
  assert.deepEqual(loadPrefs(mem({ prefs: "{壞掉" })), DEFAULT_PREFS);
  const s = mem();
  savePrefs(s, { ...DEFAULT_PREFS, likes: ["火鍋", "拉麵"] });
  assert.deepEqual(loadPrefs(s).likes, ["火鍋", "拉麵"]);
  assert.deepEqual(DEFAULT_PREFS, { likes: [], avoids: [], budget: null, favorites: [], history: [], links: [] });
});

test("個人化：喜歡／避開只標示在結果上，不改程式排序（式 4.4）", async () => {
  const { prefMarks } = await import("../web/prefs.js");
  const item = { name: "好日子鍋物", evidence: "湯頭很濃，適合慶生", counter_evidence: ["有點辣"] };
  assert.deepEqual(prefMarks(item, { likes: ["鍋", "拉麵"], avoids: ["辣"] }), { likes: ["鍋"], avoids: ["辣"] });
  assert.deepEqual(prefMarks(item, { likes: [], avoids: [] }), { likes: [], avoids: [] });
});

test("個人化：收藏可切換；最近推薦記最新 20 筆、同一家只留最新", async () => {
  const { toggleFavorite, addHistory } = await import("../web/prefs.js");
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
  const { prefsSummary } = await import("../web/prefs.js");
  assert.equal(prefsSummary({ likes: ["火鍋", "拉麵"], avoids: ["辣"] }), "喜歡 火鍋、拉麵・避開 辣");
  assert.equal(prefsSummary({ likes: [], avoids: [] }), "");
});

test("個人化：收藏的影片／文章網址只收 http(s)，同網址不重複，可刪除；標出來源類型", async () => {
  const { addLink, removeLink, linkKind } = await import("../web/prefs.js");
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
  const { addTags } = await import("../web/prefs.js");
  assert.deepEqual(addTags(["火鍋"], " 拉麵、火鍋, 燒肉  壽司 "), ["火鍋", "拉麵", "燒肉", "壽司"]);
  assert.deepEqual(addTags(["火鍋"], "   "), ["火鍋"]);
});

test("個人化：喜歡吃／避開一起送給 agent（/agent 的 likes、avoids）；沒設定就不帶", async () => {
  const { runAgent } = await import("../web/backend.js");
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
  const { splitReview } = await import("../web/backend.js");
  assert.deepEqual(splitReview("【用餐氛圍｜約會、情侶（推論）】環境優美"), { aspect: "用餐氛圍", tags: ["約會", "情侶（推論）"], text: "環境優美" });
  assert.deepEqual(splitReview("【料理風味】湯很好喝"), { aspect: "料理風味", tags: [], text: "湯很好喝" });
  assert.deepEqual(splitReview("【料理風味】那個湯…很好喝齁", "湯頭很好喝。"), { aspect: "料理風味", tags: [], text: "湯頭很好喝。", original: "那個湯…很好喝齁" });
  assert.deepEqual(splitReview("沒有標籤"), { aspect: null, tags: [], text: "沒有標籤" });
});

test("路線步驟：要等車時在上車前多一步「候車 N 分」，不用等就不寫", async () => {
  const { routeSteps } = await import("../web/chat.js");
  const route = { arrive: "18:56", sections: [
    { type: "walk", start: "18:22", end: "18:25", minutes: 3, wait_min: 0, from: "出發地", to: "國光路口" },
    { type: "bus", start: "18:28", end: "18:45", minutes: 17, wait_min: 3, from: "國光路口", to: "公益路口", bus: "35" },
    { type: "bus", start: "18:45", end: "18:56", minutes: 11, wait_min: 0, from: "公益路口", to: "勤美", bus: "81" }] };
  assert.deepEqual(routeSteps(route).map((s) => `${s.time}｜${s.label}`), [
    "18:22｜步行 3 分", "18:25 國光路口｜候車 3 分", "18:28 國光路口｜坐到 公益路口・17 分",
    "18:45 公益路口｜坐到 勤美・11 分", "18:56｜抵達餐廳"]);
});

test("搭公車那一步寫出往哪個方向", async () => {
  const { routeSteps } = await import("../web/chat.js");
  const route = { arrive: "18:51", sections: [{ type: "bus", start: "18:28", minutes: 17, from: "國光路口", to: "公益忠明路口", bus: "35", headsign: "僑光科技大學" }] };
  assert.equal(routeSteps(route)[0].label, "往僑光科技大學，坐到 公益忠明路口・17 分");
});

test("沒說預算：問的時候可以選不限預算、用建議的金額、或自己輸入；建議金額以「我的偏好」優先", async () => {
  const { budgetChoices } = await import("../web/chat.js");
  const ask = { field: "budget", question: "每人預算大概多少元？", suggestion: "每人150元" };
  assert.deepEqual(budgetChoices(ask, { budget: null }), [["不限預算", "不限預算"], ["用每人 150 元", "每人150元"], ["其他", null]]);
  assert.deepEqual(budgetChoices(ask, { budget: 250 })[1], ["用每人 250 元", "每人250元"]);
  // 有寫金額但不清楚是每人還是總共、幾個人：照原本的方式問
  assert.equal(budgetChoices({ field: "budget", question: "預算 800 元是每人還是總共？", suggestion: "總共" }, {}), null);
  assert.equal(budgetChoices({ field: "people", question: "預算 800 元是總共的話，一共幾個人？" }, {}), null);
});

test("回答不限預算：預算是 null，不再追問，送給後端也是 null", async () => {
  const { followUp, mockParse } = await import("../web/mock_parse.js");
  const { runAgent } = await import("../web/backend.js");
  const { toPlan } = await import("../web/saved.js");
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
  const { nowQuery } = await import("../web/chat.js");
  const { runAgent } = await import("../web/backend.js");
  assert.equal(nowQuery(new Date(2026, 11, 10, 18, 0), null).cap_only, true);
  const real = globalThis.fetch, sent = [];
  globalThis.fetch = async (_, o) => { sent.push(JSON.parse(o.body)); throw new Error("stop"); };
  try { for (const q of [{ ...query, cap_only: true }, query]) await runAgent(q, { source: "api", baseUrl: "http://x" }).catch(() => {}); } finally { globalThis.fetch = real; }
  assert.equal(sent[0].cap_only, true);
  assert.equal("cap_only" in sent[1], false);
});

test("首頁自動推薦：偏好有設預算就用偏好的", async () => {
  const { nowQuery, HOME_BUDGET } = await import("../web/chat.js");
  const at = new Date(2026, 11, 10, 18, 0);
  assert.equal(nowQuery(at, null, 250).budget, 250);
  assert.equal(nowQuery(at, null).budget, HOME_BUDGET);
});

const memStore = (d = {}) => ({ getItem: (k) => d[k] ?? null, setItem: (k, v) => { d[k] = v; }, d });

test("儲存推薦：agent 與固定流程的查詢都整理成同一種用餐計畫", async () => {
  const { toPlan } = await import("../web/saved.js");
  const plan = { context: "約會", budget: 500, dine_at: "2026-12-11T18:00", origin: { lat: 24.15, lng: 120.66 }, originLabel: "勤美", walk: 10, meal: 90 };
  assert.deepEqual(toPlan({ context: "約會", budget: 500, dine_at: "2026-12-11T18:00", origin: "24.15,120.66", walk: 10, meal: 90 }, "勤美"), plan);
  assert.deepEqual(toPlan({ context: "約會", budget: { amount: 1000, unit: "group", party_size: 2 }, dine_at: "2026-12-11T18:00",
    origin: { lat: 24.15, lng: 120.66 }, walk_max_min: 10, meal_min: null }, "勤美"), plan);
});

test("儲存推薦：新的放前面、最多 20 筆、可刪除；壞掉或存不下不影響推薦", async () => {
  const { addSaved, loadSaved, removeSaved } = await import("../web/saved.js");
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
  const { toSaved } = await import("../web/saved.js");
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

test("儲存推薦：標今天、明天；查即時交通一律從現在出發", async () => {
  const { dayLabel, loadSaved, recheckTimes } = await import("../web/saved.js");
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

test("查即時交通：先問有哪些搭法；店家條件不符（例如沒開）才提醒", async () => {
  const { recheckShop } = await import("../web/backend.js");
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
  } finally {
    globalThis.fetch = old;
  }
});

test("現在出發的查詢：leave_at 送給後端，結果不寫訂位時間", async () => {
  const { runAgent } = await import("../web/backend.js");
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

test("即時到站看板：快到的排前面，顯示幾分、下一班時刻或狀況", async () => {
  const { firstBus, liveRows } = await import("../web/chat.js");
  const opt = (bus, from) => ({ sections: [{ type: "walk", minutes: 4, from: "出發地", to: from }, { type: "bus", bus, headsign: "某地", from, to: "郵局", minutes: 8 }] });
  const options = [opt("89", "復興路"), opt("50", "成功路口"), opt("73", "成功路口"), opt("33", "臺灣大道")];
  assert.deepEqual(firstBus(options[0]), { bus: "89", from: "復興路", to: "郵局" });
  const live = [{ minutes: null, time: "18:30", status: null }, { minutes: 5, time: null, status: null },
    { minutes: null, time: null, status: "即將進站" }, { minutes: null, time: null, status: "末班車已過" }];
  const rows = liveRows(options, live, new Date(2026, 11, 10, 18, 0));
  assert.deepEqual(rows.map((r) => [r.bus, r.when]), [["73", "即將進站"], ["50", "5 分"], ["89", "18:30"], ["33", "末班車已過"]]);
  assert.deepEqual(rows[0], { bus: "73", when: "即將進站", headsign: "某地", stop: "成功路口", detail: "走 4 分到站，坐 8 分到郵局", option: options[2] });
  assert.equal(liveRows(options, null)[0].when, "…"); // 還在查
});

test("公車時間只有班表依據時，卡片標明尚未確認即時到站", async () => {
  const { boardingNote } = await import("../web/chat.js");
  const { normalize } = await import("../web/backend.js");
  assert.equal(boardingNote({ route: {}, boarding_basis: "timetable" }), "公車時間依班表，尚未確認即時到站");
  assert.equal(boardingNote({ route: {}, boarding_basis: "live" }), null);
  assert.equal(boardingNote({ route: null, boarding_basis: "timetable" }), null);
  const { response } = JSON.parse(readFileSync(new URL("../offline-data/recordings.json", import.meta.url), "utf-8"))
    .entries.find((e) => e.response.recommended?.length);
  const raw = { ...response, request: { meal_min: 90, dine_at: "2026-12-23T19:00" } };
  assert.equal(normalize(raw).groups.recommended[0].boarding_basis, "timetable");
});

test("驗證 agent 的情境判斷：徽章叫「情境」，沒有這項的舊資料照樣顯示", async () => {
  const { normalize } = await import("../web/backend.js");
  const { traceLines } = await import("../web/chat.js");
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
  const { slackNotes } = await import("../web/chat.js");
  assert.deepEqual(slackNotes([{ state: "T", reason: "400 元，在 500 元內" }, { state: "T", reason: "會比訂位晚 4 分到（緩衝內）" },
    { state: "T", reason: "轉乘 0 次，每次至少留 3 分緩衝" }]), ["會比訂位晚 4 分到"]);
});

test("等待時間用幾分幾秒顯示，不到一分鐘只寫秒", async () => {
  const { waitText } = await import("../web/chat.js");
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
  const { mapUrl } = await import("../web/chat.js");
  const url = new URL(mapUrl({ name: "台灣陳沙茶火鍋", address: "400臺中市中區綠川里台灣大道一段81巷23號" }));
  assert.equal(url.origin + url.pathname, "https://www.google.com/maps/search/");
  assert.equal(url.searchParams.get("query"), "台灣陳沙茶火鍋 400臺中市中區綠川里台灣大道一段81巷23號");
  assert.equal(new URL(mapUrl({ name: "甲店", address: null })).searchParams.get("query"), "甲店 台中");
});

test("路線寫出建議幾點出發、訂位幾點；早到的話從訂位時間開始算吃完", async () => {
  const { routeLine } = await import("../web/chat.js");
  const res = await getRecommendations(query, { mock, scenario: "rich" });
  const route = res.groups.recommended[0].route;
  assert.equal(route.dine, res.request.dine_at.slice(11, 16));
  assert.equal(routeLine({ start: "18:32", arrive: "18:53", dine: "19:00" }), "建議 18:32 出發，18:53 到（訂位 19:00）");
  assert.equal(routeLine({ start: "18:32", arrive: "18:53", dine: null }), "18:32 出發，18:53 到");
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
