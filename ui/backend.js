// UI 與後端之間唯一的接點。
//
// 兩種資料來源：
//   - mock：讀 mock_result.json（/recommend 回應格式，含實測與推導樣本）
//   - api ：呼叫 api/server.py（POST /recommend、POST /parse）
// 不論哪一種，都先經 normalize() 轉成 UI 用的結構，app.js 只看轉換後的結果。
// API 格式見 api/API.md；轉換規則與 relevance 分級見 ui/README.md。
import { demoParse, demoRecommend } from "./demo.js";
import { mockParse } from "./mock_parse.js";

export const DEFAULT_API = "http://127.0.0.1:8000";
export const CHECK_LABELS = { budget: "預算", transit: "交通", boarding: "上車", transfer: "轉乘", hours: "營業" };
const GROUPS = ["recommended", "uncertain", "rejected"];

// relevance 分級（暫定，待與組員討論）。relevance 是 BM25 除以理論上限、夾在 0–1，
// 數值天生偏低（示意資料查「慶生」只有 0.32–0.37），所以不直接顯示數字或星等。
const RELEVANCE_HIGH = 0.6;
const RELEVANCE_MID = 0.3;

/** 後端回錯誤。status 為 HTTP 狀態碼；連不上時為 null。message 可直接給使用者看。 */
export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function post(baseUrl, path, body, timeoutMs) {
  let res, data;
  try {
    res = await fetch(baseUrl.replace(/\/+$/, "") + path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new ApiError(null, `連不上後端（${baseUrl}），請確認 api/server.py 已啟動：${e.message}`);
  }
  try {
    data = await res.json();
  } catch {
    throw new ApiError(res.status, `後端回應 HTTP ${res.status}`);
  }
  if (!res.ok) throw new ApiError(res.status, data.error || `後端回應 HTTP ${res.status}`);
  return data;
}

// ---------------- 轉換 ----------------
const TAG = /^【([^｜】]*)｜([^】]*)】\s*([\s\S]*)$/;

export function relevanceLevel(x) {
  if (x == null) return "—";
  return x >= RELEVANCE_HIGH ? "高" : x >= RELEVANCE_MID ? "中" : "低";
}

const hhmm = (iso) => (iso ? iso.slice(11, 16) : null);
const pad = (n) => String(n).padStart(2, "0");

// checks 物件 → 陣列，並標出「未查」：
// 被判 F 的店，其餘 U 多半只是沒必要再查（例如「未查（其他條件已不符）」），不是真的不確定。
function checkList(item) {
  return Object.entries(item.checks).map(([key, c]) => ({
    key,
    label: CHECK_LABELS[key] || key,
    state: c.state,
    reason: c.reason,
    skipped: c.state === "U" && (item.state === "F" || c.reason.startsWith("未查")),
  }));
}

function normalizeRoute(route, item, mealMin) {
  if (!route) return null;
  let prevEnd = route.depart;
  const last = route.sections.length - 1;
  const sections = route.sections.map((s, i) => {
    // API 沒有候車時間：用「這段出發 − 上一段抵達」算，帶秒數相減後才四捨五入
    const waitMin = Math.max(0, Math.round((new Date(s.depart) - new Date(prevEnd)) / 60000));
    prevEnd = s.arrive;
    return {
      wait_min: waitMin,
      type: s.type,
      minutes: s.minutes,
      start: hhmm(s.depart),
      end: hhmm(s.arrive),
      // 出發地與餐廳在 API 裡是 null，由 UI 補名稱
      from: s.from || (i === 0 ? "出發地" : null),
      to: s.to || (i === last ? item.name : null),
      bus: s.bus ?? null,
      headsign: s.headsign ?? null,
      from_location: s.from_location,
      to_location: s.to_location,
    };
  });
  // API 沒有離店時間：到店 + 用餐時長
  let leave = null;
  if (mealMin) {
    const t = new Date(new Date(route.arrive).getTime() + mealMin * 60000);
    leave = `${pad(t.getHours())}:${pad(t.getMinutes())}`;
  }
  return {
    start: hhmm(route.depart),
    arrive: hhmm(route.arrive),
    leave,
    travel_min: route.travel_min, // 不要用 sections 加總：各段分別四捨五入，加起來可能差 1 分
    transfers: route.transfers,
    fare: route.fare ?? null,
    summary: route.summary,
    sections,
  };
}

function normalizeItem(x, mealMin) {
  const m = x.evidence ? TAG.exec(x.evidence) : null;
  const checks = checkList(x);
  return {
    id: x.id,
    name: x.name,
    address: x.address ?? null,
    lat: x.lat,
    lng: x.lng,
    state: x.state,
    relevance: x.relevance,
    level: relevanceLevel(x.relevance),
    // 固定模板只是把下面的欄位串成一句，沒有新資訊；只有通過事實查核的 LLM 說明才顯示
    explanation: x.explanation_source === "llm" ? x.explanation : null,
    evidence: m ? m[3] : (x.evidence ?? null),
    evidence_aspect: m ? m[1] : null,
    evidence_tag: m ? m[2] : null,
    counter_evidence: x.counter_evidence || [],
    price: x.price ?? null,
    hours: x.hours ?? null,
    closed_weekdays: x.closed_weekdays || [],
    checks,
    unknowns: checks.filter((c) => c.state === "U" && !c.skipped).map((c) => c.reason),
    route: normalizeRoute(x.route, x, mealMin),
    sources: x.sources || [],
  };
}

export function normalize(raw, extraNotes = []) {
  const meal = raw.request.meal_min;
  const groups = Object.fromEntries(GROUPS.map((g) => [g, raw[g].map((x) => normalizeItem(x, meal))]));
  const rawNotes = raw.notes || [];
  const empty = GROUPS.every((g) => groups[g].length === 0);
  return {
    request: raw.request,
    groups,
    notes: [...extraNotes, ...rawNotes],
    // 有候選但被淘汰的店會出現在 rejected，所以三組全空 = 沒有情境相符的店；原因在最後一則 notes
    status: empty ? "no_candidates" : "ok",
    empty_reason: empty && rawNotes.length ? rawNotes[rawNotes.length - 1] : null,
    derived: raw._derived ?? null,
  };
}

// ---------------- 對外介面 ----------------
/** 一句話 → /recommend 欄位與補問。mock 用簡單規則；api 會呼叫 Gemini，免費方案一天只有 20 次。 */
export async function parseRequest(text, { source = "mock", baseUrl = DEFAULT_API, demo } = {}) {
  if (source === "mock") return mockParse(text);
  if (source === "demo") {
    const hit = demoParse(demo, text);
    if (!hit) throw new ApiError(null, "這句沒有預存的解析結果，請從例句挑一句");
    return hit;
  }
  return post(baseUrl, "/parse", { text }, 150000); // 後端忙線時會重試
}

/** query 欄位：context、depart、origin{lat,lng}、budget{amount,unit,party_size?}、walk_max_min、meal_min?、k。 */
export async function getRecommendations(query, { source = "mock", mock, demo, scenario = "all_kinds", baseUrl = DEFAULT_API, offline = true } = {}) {
  const b = query.budget;
  const extra = [];
  let perPerson = Math.trunc(b.amount);
  // API 只收每人預算（整數）；整團時換算並提醒使用者（無條件捨去，不超過原預算）
  if (b.unit === "group") {
    perPerson = Math.max(1, Math.floor(b.amount / b.party_size));
    extra.push(`預算 ${b.amount} 元是 ${b.party_size} 人總共，換算每人 ${perPerson} 元`);
  }
  let raw;
  if (source === "mock") {
    raw = mock.scenarios[scenario];
    if (raw._http_error) throw new ApiError(raw._http_error.status, raw._http_error.error);
  } else if (source === "demo") {
    // 進階設定沒有跟著快取存，改過就視為沒有預存結果
    raw = query.walk_max_min === 10 && query.k === 5 && demoRecommend(demo, {
      context: query.context, budget: perPerson, depart: query.depart,
      origin: [query.origin.lat, query.origin.lng], meal_min: query.meal_min,
    });
    if (!raw) throw new ApiError(null, "這組條件沒有預存結果。請重新選例句並按「解析」，不要修改條件或出發地");
  } else {
    const body = {
      context: query.context,
      budget: perPerson,
      depart: query.depart,
      origin: [query.origin.lat, query.origin.lng],
      offline: Boolean(offline),
      walk_min: query.walk_max_min,
      recall_k: query.k,
    };
    if (query.meal_min) body.meal_min = query.meal_min; // 不帶才會由後端標示「用餐時長為假設」
    raw = await post(baseUrl, "/recommend", body, 300000); // 真的查 TDX 時每家店約 13 秒
  }
  return normalize(raw, extra);
}

// ---------------- 選餐 agent（D019） ----------------
/** mock／demo 沒有 agent：用固定流程的結果，補上對應的 Agent 過程（召回 → 查核 → 結束）。 */
function fixedTrace(res) {
  const all = GROUPS.flatMap((g) => res.groups[g]);
  return [
    { tool: "retrieve_candidates", args: {}, result: { candidates: all.map((x) => ({ id: x.id, name: x.name, relevance: x.relevance })) } },
    { tool: "check_restaurants", args: { ids: all.map((x) => x.id) },
      result: { results: all.map((x) => ({ id: x.id, state: x.state })) } },
    { tool: "finish", args: {}, result: null },
  ];
}

function agentView(raw, mealMin) {
  const done = raw.status !== "asking";
  return {
    sessionId: raw.session_id, status: raw.status,
    question: raw.question, options: raw.options || [], proposal: raw.proposal || null,
    query: raw.query, trace: raw.trace || [],
    result: done ? normalize({ request: { meal_min: raw.query?.meal ?? mealMin }, ...raw }) : null,
  };
}

/** 開始一次 agent 查詢。api：POST /agent（可能先回 asking）；mock／demo：固定流程，一次完成。 */
export async function runAgent(query, opts = {}) {
  const { source = "mock", baseUrl = DEFAULT_API, offline = true, planner = "llm" } = opts;
  if (source !== "api") {
    const result = await getRecommendations(query, opts);
    return { sessionId: null, status: "done", question: null, options: [], proposal: null,
      query, trace: fixedTrace(result), result };
  }
  const b = query.budget;
  const body = {
    context: query.context,
    budget: b.unit === "group" ? Math.max(1, Math.floor(b.amount / b.party_size)) : Math.trunc(b.amount),
    depart: query.depart, origin: [query.origin.lat, query.origin.lng],
    offline: Boolean(offline), walk_min: query.walk_max_min, recall_k: query.k, planner,
  };
  if (query.meal_min) body.meal_min = query.meal_min;
  return agentView(await post(baseUrl, "/agent", body, 600000), query.meal_min);
}

/** 回答 agent 的問題。accept 只在有 proposal 時給（true 同意、false 不要）。 */
export async function answerAgent(sessionId, text, accept, { baseUrl = DEFAULT_API } = {}) {
  const body = accept === undefined || accept === null ? { text } : { text, accept };
  return agentView(await post(baseUrl, `/agent/${encodeURIComponent(sessionId)}/answer`, body, 600000));
}
