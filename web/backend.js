// UI 與後端之間唯一的接點。
//
// 兩種資料來源：
//   - mock：讀 mock_result.json（/recommend 回應格式，含實測與推導樣本）
//   - api ：呼叫 api/server.py（POST /recommend、POST /parse）
// 另外首頁的目前氣溫查 Open-Meteo（fetchWeather）。
// 錄音（下方 makeTape）：api 時可把回應錄下；mock 時同樣的請求有錄音就重播，回應加上 replayed: true
// 不論哪一種，都先經 normalize() 轉成 UI 用的結構，app.js 只看轉換後的結果。
// API 格式見 docs/API.md；轉換規則與 relevance 分級見 docs/開發說明.md「畫面」。
import { readWeather } from "./chat.js";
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

// ---------------- AI 回應錄音 ----------------
// AI 回應錄音（D021）：.env 的 RECORD=true 且 MOCK=false 時，把 /parse、/agent、/agent/{id}/answer 的回應存進
// web/recordings.json；MOCK=true 時同樣的請求就重播錄到的回應（含 Gemini 解析、建議答案、agent 步驟、TDX 查核、推薦理由），
// 沒錄到才退回固定規則。offline 只是模式差異，不算在請求裡。

/** 同一個請求 → 同一把鑰匙（欄位順序不影響）。 */
export function tapeKey(path, body) {
  const { offline, ...rest } = body || {};
  const sorted = Object.fromEntries(Object.keys(rest).sort().map((k) => [k, rest[k]]));
  return `${path} ${JSON.stringify(sorted)}`;
}

/** entries：之前存的 [{path, body, response}]；save：每錄一筆就呼叫（寫檔）。後錄的蓋過先錄的。 */
export function makeTape(entries = [], save = () => {}) {
  const map = new Map(entries.map((e) => [tapeKey(e.path, e.body), e.response]));
  return {
    size: () => map.size,
    lookup: (path, body) => map.get(tapeKey(path, body)) ?? null,
    record(path, body, response) {
      map.set(tapeKey(path, body), response);
      save({ path, body, response, at: new Date().toISOString() });
    },
  };
}

/** serve.js 用：把一筆錄音加進 recordings.json 的內容；同一個請求只留最新一筆。 */
export function addRecording(file, entry) {
  const key = tapeKey(entry.path, entry.body);
  return { entries: [...(file?.entries || []).filter((e) => tapeKey(e.path, e.body) !== key), entry] };
}

/** api：呼叫後端並錄下（有 tape 時）；mock：回傳錄音，沒有就 null。 */
async function callOrReplay({ source, baseUrl = DEFAULT_API, tape }, path, body, timeoutMs) {
  if (source !== "api") {
    const hit = tape?.lookup(path, body);
    return hit && { ...hit, replayed: true };
  }
  const data = await post(baseUrl, path, body, timeoutMs);
  tape?.record(path, body, data);
  return data;
}

// ---------------- 轉換 ----------------
const TAG = /^【([^｜】]*)(?:｜([^】]*))?】\s*([\s\S]*)$/;

/** 「【面向｜標籤、標籤】心得」拆成標籤與心得；沒有【】的整段都是心得。 */
export function splitReview(review, summary = null) {
  const m = TAG.exec(review);
  const parts = m ? { aspect: m[1], tags: (m[2] || "").split("、").filter(Boolean), text: m[3] } : { aspect: null, tags: [], text: review };
  return summary ? { ...parts, text: summary, original: parts.text } : parts; // 有整理過的就顯示整理過的，原文另外留著
}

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

/** dine：訂位時間（ISO）；沒給就不比對（例如現在就出發的查詢）。 */
function normalizeRoute(route, item, mealMin, dine = null) {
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
      // 第一段走路從建議出門的時間算起（比方案早一個上車緩衝）
      start: hhmm(i === 0 && s.type === "walk" ? route.leave_by ?? s.depart : s.depart),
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
  // API 沒有離店時間：開始用餐（早到就等到訂位時間）+ 用餐時長
  let leave = null;
  if (mealMin) {
    const t = new Date(Math.max(new Date(route.arrive), dine ? new Date(dine) : 0) + mealMin * 60000);
    leave = `${pad(t.getHours())}:${pad(t.getMinutes())}`;
  }
  return {
    start: hhmm(route.leave_by ?? route.depart),
    dine: dine ? dine.slice(11, 16) : null,
    arrive: hhmm(route.arrive),
    leave,
    travel_min: route.travel_min, // 不要用 sections 加總：各段分別四捨五入，加起來可能差 1 分
    transfers: route.transfers,
    fare: route.fare ?? null,
    summary: route.summary,
    sections,
  };
}

function normalizeItem(x, mealMin, dine) {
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
    style: x.style ?? null,   // 保守／大膽（AI 挑店時才有）
    // 固定模板只是把下面的欄位串成一句，沒有新資訊；只有通過事實查核的 LLM 說明才顯示
    explanation: x.explanation_source === "llm" ? x.explanation : null,
    evidence: x.evidence ? splitReview(x.evidence, x.evidence_summary) : null,
    counter_evidence: (x.counter_evidence || []).map((c, i) => splitReview(c, x.counter_summaries?.[i])),
    price: x.price ?? null,
    hours: x.hours ?? null,
    closed_weekdays: x.closed_weekdays || [],
    checks,
    unknowns: checks.filter((c) => c.state === "U" && !c.skipped).map((c) => c.reason),
    route: normalizeRoute(x.route, x, mealMin, dine),
    sources: x.sources || [],
  };
}

export function normalize(raw, extraNotes = []) {
  const { meal_min: meal, dine_at: dine } = raw.request;
  const groups = Object.fromEntries(GROUPS.map((g) => [g, raw[g].map((x) => normalizeItem(x, meal, dine))]));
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

/** API 只收每人預算（整數）；整團時換算（無條件捨去，不超過原預算）。 */
const perPersonBudget = (b) => (b.unit === "group" ? Math.max(1, Math.floor(b.amount / b.party_size)) : Math.trunc(b.amount));

// ---------------- 對外介面 ----------------
/** 一句話 → /recommend 欄位與補問。mock 用簡單規則；api 會呼叫 Gemini，免費方案一天只有 20 次。 */
export async function parseRequest(text, { source = "mock", baseUrl = DEFAULT_API, tape } = {}) {
  // 後端忙線時會重試，所以等久一點
  return (await callOrReplay({ source, baseUrl, tape }, "/parse", { text }, 150000)) || mockParse(text);
}

/** query 欄位：context、dine_at、origin{lat,lng}、budget{amount,unit,party_size?}、walk_max_min、meal_min?。 */
export async function getRecommendations(query, { source = "mock", mock, scenario = "all_kinds", baseUrl = DEFAULT_API, offline = true } = {}) {
  const b = query.budget;
  const perPerson = perPersonBudget(b);
  const extra = b.unit === "group" ? [`預算 ${b.amount} 元是 ${b.party_size} 人總共，換算每人 ${perPerson} 元`] : [];
  let raw;
  if (source === "mock") {
    raw = mock.scenarios[scenario];
    if (raw._http_error) throw new ApiError(raw._http_error.status, raw._http_error.error);
  } else {
    const body = {
      context: query.context,
      budget: perPerson,
      dine_at: query.dine_at,
      origin: [query.origin.lat, query.origin.lng],
      offline: Boolean(offline),
      walk_min: query.walk_max_min,
    };
    if (query.meal_min) body.meal_min = query.meal_min; // 不帶才會由後端標示「用餐時長為假設」
    raw = await post(baseUrl, "/recommend", body, 300000); // 真的查 TDX 時每家店約 13 秒
  }
  return normalize(raw, extra);
}

// ---------------- 選餐 agent（D019） ----------------
/** mock 沒有 agent：用固定流程的結果，補上對應的 Agent 過程（召回 → 查核 → 結束）。 */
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
    result: done ? normalize({ request: { meal_min: raw.query?.meal ?? mealMin, dine_at: raw.query?.dine_at }, ...raw }) : null,
    replayed: Boolean(raw.replayed),
  };
}

/** 開始一次 agent 查詢。api：POST /agent（可能先回 asking）；mock：有錄音就重播，否則固定流程一次完成。 */
export async function runAgent(query, opts = {}) {
  const { offline = true, planner = "llm", prefs } = opts;
  const body = {
    context: query.context,
    budget: perPersonBudget(query.budget),
    dine_at: query.dine_at, origin: [query.origin.lat, query.origin.lng],
    offline: Boolean(offline), walk_min: query.walk_max_min, planner,
  };
  if (query.meal_min) body.meal_min = query.meal_min;
  // 使用者偏好（喜歡吃／避開）給 agent 挑候選時參考；沒設定就不帶（錄音的請求內容不變）
  if (prefs?.likes?.length || prefs?.avoids?.length) Object.assign(body, { likes: prefs.likes, avoids: prefs.avoids });
  const raw = await callOrReplay(opts, "/agent", body, 600000);
  if (raw) return agentView(raw, query.meal_min);
  const result = await getRecommendations(query, opts);
  return { sessionId: null, status: "done", question: null, options: [], proposal: null,
    query, trace: fixedTrace(result), result, replayed: false };
}

/** 回答 agent 的問題。accept 只在有 proposal 時給（true 同意、false 不要）。mock 只能重播錄到的回答。 */
export async function answerAgent(sessionId, text, accept, opts = {}) {
  const body = accept === undefined || accept === null ? { text } : { text, accept };
  // 只有 API 或重播錄音會走到追問，所以沒指定來源時當成 API
  const raw = await callOrReplay({ source: "api", ...opts }, `/agent/${encodeURIComponent(sessionId)}/answer`, body, 600000);
  if (!raw) throw new ApiError(null, "mock 沒有錄到這個回答：請照錄音時的回答，或改用 AI 模式（.env 的 MOCK=false）");
  return agentView(raw);
}

/** 儲存的推薦重查一家店：所有搭得到的公車，加上現在去不了的原因（例如公休）。不呼叫 AI。 */
export async function recheckShop(item, plan, { dine_at, leave_at }, { baseUrl = DEFAULT_API, offline = false } = {}) {
  const raw = await post(baseUrl, "/recheck", {
    id: item.id, relevance: item.relevance ?? 0, context: plan.context, budget: plan.budget, dine_at, ...(leave_at && { leave_at }),
    origin: [plan.origin.lat, plan.origin.lng], walk_min: plan.walk, meal_min: plan.meal, offline: Boolean(offline),
  }, 120000);
  const { hours, transit } = raw.item.checks;
  const failed = [hours, !raw.options.length && transit].filter((c) => c && (c.state === "F" || c === transit));
  return { options: raw.options.map((r) => normalizeRoute(r, item, plan.meal, leave_at ? null : dine_at)), warnings: failed.map((c) => c.reason) };
}

/** 每條公車的即時到站：[{bus, from, to}] → { updated, buses }，順序相同。 */
export const liveArrivals = (buses, { baseUrl = DEFAULT_API } = {}) => post(baseUrl, "/live", { buses }, 120000);

/** 首頁的目前氣溫：Open-Meteo（免金鑰）。座標只送到小數 2 位（約 1 公里）；查不到回 null，首頁照樣顯示時間。 */
export async function fetchWeather([lat, lng], fetchFn = fetch) {  // 座標同 places.js：[緯度, 經度]
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(2)}&longitude=${lng.toFixed(2)}` +
    "&current=temperature_2m,weather_code&timezone=Asia%2FTaipei";
  try {
    const res = await fetchFn(url);
    return res.ok ? readWeather(await res.json()) : null;
  } catch {
    return null;
  }
}
