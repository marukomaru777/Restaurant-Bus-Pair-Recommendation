// UI 與後端之間唯一的接點。
//
// 畫面一律呼叫 api/server.py；.env 的 MOCK=true 時由後端重播錄好的回應（加上 replayed: true）。
// source "mock" 只剩測試在用：讀 tests/mock_result.json（/recommend 回應格式，含實測與推導樣本）。
// 另外首頁的目前氣溫查 Open-Meteo（fetchWeather）。
// 不論哪一種，都先經 normalize() 轉成 UI 用的結構，app.js 只看轉換後的結果。
// API 格式見 docs/開發說明.md「API」；relevance 分級見「前端」。
import { readWeather } from "../chat/chat.js";
import { mockParse } from "./mock_parse.js";

export const DEFAULT_API = "http://127.0.0.1:8000";
export const CHECK_LABELS = { context: "情境", budget: "預算", transit: "交通", boarding: "上車", transfer: "轉乘", hours: "營業" };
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

/** 後端醒著嗎（Render 免費方案沒人用會休眠，醒來約一分鐘；期間可能卡住或直接失敗）。 */
export const pingServer = (baseUrl) => fetch(`${baseUrl.replace(/\/+$/, "")}/health`, { signal: AbortSignal.timeout(90000) }).then((r) => r.ok, () => false);

/** 等後端醒來 → true；等超過 giveUpMs → false。1.5 秒內沒回應就呼叫 onSlow（鎖畫面）。 */
export async function waitForServer({ ping, onSlow, giveUpMs = 240000, retryMs = 3000, now = Date.now,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), slowTimer = () => sleep(1500) }) {
  const start = now();
  let done = false;
  slowTimer().then(() => done || onSlow());
  while (!(await ping())) {
    onSlow();
    if (now() - start > giveUpMs) return !(done = true);
    await sleep(retryMs);
  }
  return (done = true);
}

/** 使用者自己的 Gemini API key 和選的模型 → 請求標頭（不放內容：後端錄音會存內容）。沒設定就不帶。 */
export const geminiHeaders = (g) => ({ ...(g?.key && { "X-Gemini-Key": g.key }), ...(g?.model && { "X-Gemini-Model": g.model }) });

async function post(baseUrl, path, body, timeoutMs, headers = {}) {
  let res, data;
  try {
    res = await fetch(baseUrl.replace(/\/+$/, "") + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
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
  return Object.entries(item.checks).filter(([, c]) => c).map(([key, c]) => ({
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
    boarding_basis: x.boarding_basis ?? null,   // 上車判定依據：timetable 班表／live 即時到站
    style: x.style ?? null,   // 保守／大膽（AI 挑店時才有）
    // 固定模板只是把下面的欄位串成一句，沒有新資訊；只有通過事實查核的 LLM 說明才顯示
    explanation: x.explanation_source === "llm" ? x.explanation : null,
    evidence: x.evidence ? splitReview(x.evidence, x.evidence_summary) : null,
    counter_evidence: (x.counter_evidence || []).map((c, i) => splitReview(c, x.counter_summaries?.[i])),
    neutral_evidence: (x.neutral_evidence || []).map((c, i) => splitReview(c, x.neutral_summaries?.[i])),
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
const perPersonBudget = (b) => (b.unit === "none" ? null : b.unit === "group" ? Math.max(1, Math.floor(b.amount / b.party_size)) : Math.trunc(b.amount));

// ---------------- 對外介面 ----------------
/** 一句話 → /recommend 欄位與補問。mock 用簡單規則；api 會呼叫 Gemini，免費方案一天只有 20 次。 */
export async function parseRequest(text, { source = "api", baseUrl = DEFAULT_API, gemini } = {}) {
  // 後端忙線時會重試，所以等久一點
  return source === "api" ? post(baseUrl, "/parse", { text }, 150000, geminiHeaders(gemini)) : mockParse(text);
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
    raw = await post(baseUrl, "/recommend", body, 300000); // 真的查 TDX 時每分鐘 5 次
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
    result: done ? normalize({ request: { meal_min: raw.query?.meal ?? mealMin, dine_at: raw.query?.leave_at ? null : raw.query?.dine_at }, ...raw }) : null,
    replayed: Boolean(raw.replayed),
  };
}

/** 開始一次 agent 查詢。api：POST /agent（可能先回 asking）；mock（測試用的假資料）：固定流程一次完成。 */
export async function runAgent(query, opts = {}) {
  const { offline = true, planner = "llm", prefs } = opts;
  const body = {
    context: query.context,
    budget: perPersonBudget(query.budget),
    dine_at: query.dine_at, origin: [query.origin.lat, query.origin.lng],
    offline: Boolean(offline), walk_min: query.walk_max_min, planner,
  };
  if (query.meal_min) body.meal_min = query.meal_min;
  if (query.leave_at) body.leave_at = query.leave_at;   // 現在就出發
  if (query.cap_only) body.cap_only = true;            // 預算只當上限
  // 使用者偏好（喜歡吃／避開）給 agent 挑候選時參考；沒設定就不帶（錄音的請求內容不變）
  if (prefs?.likes?.length || prefs?.avoids?.length) Object.assign(body, { likes: prefs.likes, avoids: prefs.avoids });
  if (opts.source === "api") return agentView(await post(opts.baseUrl || DEFAULT_API, "/agent", body, 600000, geminiHeaders(opts.gemini)), query.meal_min);
  const result = await getRecommendations(query, opts);
  return { sessionId: null, status: "done", question: null, options: [], proposal: null,
    query, trace: fixedTrace(result), result, replayed: false };
}

/** 回答 agent 的問題。accept 只在有 proposal 時給（true 同意、false 不要）。 */
export async function answerAgent(sessionId, text, accept, { baseUrl = DEFAULT_API, gemini } = {}) {
  const body = accept === undefined || accept === null ? { text } : { text, accept };
  return agentView(await post(baseUrl, `/agent/${encodeURIComponent(sessionId)}/answer`, body, 600000, geminiHeaders(gemini)));
}

/** 從現在位置到一家店：所有搭得到的公車，加上現在去不了的原因（例如公休）。不呼叫 AI。 */
export async function recheckShop(item, plan, { dine_at, leave_at }, { baseUrl = DEFAULT_API, offline = false } = {}) {
  const raw = await post(baseUrl, "/recheck", {
    id: item.id, ...(item.to && { to: [item.to.lat, item.to.lng], to_name: item.name }), relevance: item.relevance ?? 0, context: plan.context, budget: plan.budget, dine_at, ...(leave_at && { leave_at }),
    origin: [plan.origin.lat, plan.origin.lng], walk_min: plan.walk, meal_min: plan.meal, offline: Boolean(offline),
  }, 120000);
  const { hours, transit } = raw.item.checks;
  const failed = [hours, !raw.options.length && !/^未查/.test(transit.reason) && transit].filter((c) => c && (c.state === "F" || c === transit));
  return { options: raw.options.map((r) => normalizeRoute(r, item, plan.meal, leave_at ? null : dine_at)), warnings: failed.map((c) => `${leave_at ? "現在出發的話：" : ""}${c.reason}`) };
}

/** 可以選的 Gemini 模型：{ models: [{ id, label }], default }；查不到回 null，畫面就不給選。 */
export async function fetchModels(baseUrl = DEFAULT_API) {
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/models`, { signal: AbortSignal.timeout(8000) });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

/** 範例句：後端給；MOCK=true 時只有錄好回應的。 */
export async function fetchExamples(baseUrl = DEFAULT_API) {
  let res;
  try {
    res = await fetch(`${baseUrl.replace(/\/+$/, "")}/examples`);
  } catch {
    throw new ApiError(null, `連不上後端（${baseUrl}），請確認 api/server.py 已啟動`);
  }
  if (!res.ok) throw new ApiError(res.status, "後端還是舊版，請重開 api/server.py");
  return res.json();
}

/** 每條公車的即時到站：[{bus, from, to}] → { updated, buses }，順序相同。 */
export const liveArrivals = (buses, { baseUrl = DEFAULT_API } = {}) => post(baseUrl, "/live", { buses }, 120000);

/** 這路車離 at 最近的幾台（TDX 公車 GPS，由近到遠）；查不到或連不上回 []。 */
export async function nearBus(bus, at, { baseUrl = DEFAULT_API } = {}) {
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/near_bus?${new URLSearchParams({ bus, lat: at.lat, lng: at.lng })}`, { signal: AbortSignal.timeout(20000) });
    return res.ok ? (await res.json()).buses : [];
  } catch {
    return [];
  }
}

/** 用店名找店；查不到或連不上回 []。 */
export async function fetchShops(q, { baseUrl = DEFAULT_API } = {}) {
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/shops?${new URLSearchParams({ q })}`, { signal: AbortSignal.timeout(8000) });
    return res.ok ? (await res.json()).shops : [];
  } catch {
    return [];
  }
}

/** 用站名找公車站牌（公車路網，不用 TDX）；查不到回 []。 */
export async function fetchStations(q, { baseUrl = DEFAULT_API } = {}) {
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/stations?${new URLSearchParams({ q })}`, { signal: AbortSignal.timeout(8000) });
    return res.ok ? (await res.json()).stations : [];
  } catch {
    return [];
  }
}

/** 從 origin 走得到的站，搭一班車就到 to 的公車（知識圖譜，不用 TDX）；查不到回 []。fromWalk：上車站最多走幾分，沒給同 walk。 */
export async function fetchDirect(origin, to, walk, { baseUrl = DEFAULT_API, fromWalk } = {}) {
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/direct?${new URLSearchParams({ lat: origin.lat, lng: origin.lng, to_lat: to.lat, to_lng: to.lng, walk, ...(fromWalk && { from_walk: fromWalk }) })}`, { signal: AbortSignal.timeout(20000) });
    return res.ok ? (await res.json()).rides : [];
  } catch {
    return [];
  }
}

/** 這路車從上車站到下車站的站名（stops）、座標（points）、同一站一班就能到的其他公車（others，查知識圖譜）；查不到就只有這兩站。
 *  shop：餐廳座標，給了就連「下車後走得到餐廳」的車也算。 */
export async function fetchStops({ bus, from, to }, { baseUrl = DEFAULT_API, shop = null, walk = 10 } = {}) {
  const none = { stops: [from, to], points: [], others: [] };
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/stops?${new URLSearchParams({ bus, from, to, ...(shop && { shop_lat: shop.lat, shop_lng: shop.lng, walk }) })}`, { signal: AbortSignal.timeout(90000) });
    return res.ok ? await res.json() : none;
  } catch {
    return none;
  }
}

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
