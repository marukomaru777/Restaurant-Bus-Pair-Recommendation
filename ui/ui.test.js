// 轉換與 mock 解析的檢查：cd ui && node --test
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ApiError, getRecommendations, parseRequest } from "./backend.js";
import { demoSentences, nextAnswer, shiftDays } from "./demo.js";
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

const demo = JSON.parse(readFileSync(new URL("./demo_cache.fake.json", import.meta.url), "utf-8"));

test("預存日期換算成展示當天", () => {
  const collected = "2026-12-04T10:00:00"; // 週五
  const later = new Date(2026, 11, 14, 9, 0); // 10 天後
  assert.equal(shiftDays("明天晚上七點", collected, later), 10);
  assert.equal(shiftDays("週六中午", collected, later), 14); // 移整週，星期不變
  assert.equal(shiftDays("12/20 晚上七點", collected, later), 0);
});

test("每句例句都能解析到推薦結果", async () => {
  const list = demoSentences(demo);
  assert.equal(list.length, 20);
  for (const { id, text } of list) {
    let sent = text;
    let r = await parseRequest(sent, { source: "demo", demo });
    for (let reply; !r.ready && (reply = nextAnswer(demo, sent)); ) {
      sent += `\n${reply}`;
      r = await parseRequest(sent, { source: "demo", demo });
    }
    assert.ok(r.ready && r.demo_origin, `${id} 解析不完整`);
    const q = { ...query, context: r.request.context, depart: r.request.depart, meal_min: r.request.meal_min ?? null,
      budget: { amount: r.request.budget, unit: "per_person" }, origin: { lat: r.demo_origin[0], lng: r.demo_origin[1] } };
    await getRecommendations(q, { source: "demo", demo });
  }
});

test("改過條件就沒有預存結果，不拿別句充數", async () => {
  const r = await parseRequest(demoSentences(demo)[0].text, { source: "demo", demo });
  const q = { ...query, context: r.request.context, depart: r.request.depart,
    budget: { amount: r.request.budget + 13, unit: "per_person" }, origin: { lat: r.demo_origin[0], lng: r.demo_origin[1] } };
  await assert.rejects(getRecommendations(q, { source: "demo", demo }), /沒有預存結果/);
  await assert.rejects(parseRequest("沒存過的句子", { source: "demo", demo }), /沒有預存的解析結果/);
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

test("開發設定從 .env 讀（DEMO、PARSE_SOURCE…），沒設的用預設，不合法的值退回預設", async () => {
  const { parseDotenv, uiConfig } = await import("./config.js");
  const env = parseDotenv('# 註解\nDEMO=true\nPARSE_SOURCE="api"\nDATA_SOURCE=bogus\nOFFLINE=false\nTDX_CLIENT_ID=secret\n');
  assert.deepEqual(uiConfig(env), { demo: true, parseSource: "api", dataSource: "mock", mockScenario: "all_kinds",
    apiBase: "http://127.0.0.1:8000", offline: false, planner: "llm" });
  assert.equal(uiConfig({ PLANNER: "rule" }).planner, "rule");
  assert.equal(uiConfig({}).offline, true);
  assert.ok(!("TDX_CLIENT_ID" in uiConfig(env)), "機密不能送到瀏覽器");
});

test("畫面上的唯讀模式字樣", async () => {
  const { modeText, uiConfig } = await import("./config.js");
  assert.equal(modeText(uiConfig({ DEMO: "true" })), "模式：Demo（預存資料）");
  assert.equal(modeText(uiConfig({})), "模式：解析 Mock・資料 Mock（mock 情境 all_kinds）");
  assert.equal(modeText(uiConfig({ PARSE_SOURCE: "api", DATA_SOURCE: "api" })), "模式：解析 API・資料 API・離線（不查 TDX）");
  assert.equal(modeText(uiConfig({ DATA_SOURCE: "api", OFFLINE: "false" })), "模式：解析 Mock・資料 API・即時查 TDX");
});

test("預設值讀 config.toml 的 [ui]，.env 沒前綴的名稱可以覆寫", async () => {
  const { tomlSection, uiConfig } = await import("./config.js");
  const toml = '[api]\nport = 8000\n\n[ui]   # 註解\ndemo = false\ndata_source = "api"   # 行尾註解\noffline = true\n[x]\ndemo = true\n';
  const defaults = tomlSection(toml, "ui");
  assert.deepEqual(defaults, { DEMO: "false", DATA_SOURCE: "api", OFFLINE: "true" });
  assert.equal(uiConfig({ ...defaults, OFFLINE: "false" }).offline, false);
  assert.equal(uiConfig(defaults).dataSource, "api");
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
