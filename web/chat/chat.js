// 對話內容：Agent 過程（D019）把 /agent 回傳的 trace 轉成給人看的步驟、AI 的回覆文字、右側範例句。每一步都是程式紀錄，判定由程式產生。

const TITLES = {
  retrieve_candidates: "召回候選", get_evidence: "查評論證據", check_restaurants: "驗證情境、店家資料與交通",
  ask_user: "問你", user_answer: "你的回答", finish: "排序並結束",
};
const FIELDS = { context: "用餐情境", budget: "每人預算", dine_at: "訂位時間", walk: "單段步行上限", meal: "用餐時長" };
const STATES = { T: "通過", U: "不確定", F: "不通過" };

/** 回傳 [{ title, detail, blocked }]；blocked 表示被護欄擋下、沒有執行。 */
export function traceLines(trace) {
  const names = {};
  return trace.map((t) => {
    const title = TITLES[t.tool] || t.tool;
    if (t.error) return { title, detail: `護欄擋下：${t.error}`, blocked: true };
    const r = t.result || {};
    let detail = "";
    if (t.tool === "retrieve_candidates") {
      for (const c of r.candidates || []) names[c.id] = c.name;
      if (r.candidates?.[0]?.reviews) detail = `讀了 ${r.candidates.length} 家的評論，由 AI 挑選` + (r.notes?.length ? `｜${r.notes.join("；")}` : "");
      else detail = r.candidates?.length ? `找到 ${r.candidates.length} 家：${r.candidates.map((c) => c.name).join("、")}` : "沒有情境相符的店";
    } else if (t.tool === "get_evidence") {
      detail = `${names[t.args.restaurant_id] || t.args.restaurant_id}：${(r.evidence || []).length} 則片段`;
    } else if (t.tool === "check_restaurants") {
      const filled = (r.lookup || []).map((x) => `${names[x.id] || x.id} ${x.filled.join("、")}`).join("；");
      // 情境由驗證 agent（AI）判斷，其他條件由程式判定
      const judged = (r.results || []).filter((x) => x.checks?.["情境"]).map((x) => {
        const [, state, reason] = /^(\S+) ([\s\S]*)$/.exec(x.checks["情境"]);
        return `${names[x.id] || x.id} ${STATES[state]}（${reason}）`;
      });
      detail = (judged.length ? `驗證 agent 看情境：${judged.join("、")}｜` : "") + (filled ? `補上：${filled}｜` : "") +
        (r.results || []).map((x) => `${names[x.id] || x.id} ${STATES[x.state] || x.state}`).join("、");
    } else if (t.tool === "ask_user") {
      const p = t.args.proposal;
      detail = t.args.question + (p ? `（提議：${FIELDS[p.field] || p.field} → ${p.value}）` : "");
    } else if (t.tool === "user_answer") {
      detail = t.args.text + (r.applied ? "（已套用，重新召回與查核）" : t.args.accept === false ? "（不採用）" : "");
    } else if (t.tool === "finish") {
      detail = "由程式依式 4.4 排序（情境加分、餐費與交通負擔扣分）";
    }
    return { title, detail, blocked: false };
  });
}

const UNITS = { budget: " 元", walk: " 分", meal: " 分" };

/** 給使用者看的提議值：訂位時間只留月日時分。 */
function proposalValue(p) {
  if (p.field === "dine_at") return String(p.value).slice(5, 16).replace("-", "/").replace("T", " ");
  return `${p.value}${UNITS[p.field] || ""}`;
}

/** agent 提問的顯示文字；有提議時附上要改哪一項、改成什麼（使用者同意才會套用，D007）。 */
export function agentNote(res) {
  const p = res.proposal;
  return p ? `${res.question}（提議：${FIELDS[p.field] || p.field} → ${proposalValue(p)}）` : res.question;
}

/** 聊天框裡 agent 查完後的回覆：各組家數，加上第一名或下一步建議。 */
export function resultMessage(result) {
  if (result.status === "no_candidates") return result.empty_reason || "沒有情境相符的餐廳。換個說法或情境再問我看看。";
  const { recommended: rec, uncertain: unc, rejected: rej } = result.groups;
  const counts = `查好了：推薦 ${rec.length} 家、暫定 ${unc.length} 家、排除 ${rej.length} 家。`;
  return counts + (rec.length
    ? `第一名是「${rec[0].name}」${rec[0].explanation ? `：${rec[0].explanation}` : "，"}詳細路線在下面。`
    : "沒有分數過門檻的店，我不會自己放寬條件；可以看下面的暫定，或換個條件再問我。");
}

/** 聊天框只有一個輸入框，送出的文字要給誰：agent 的提問優先，再來是解析的追問，否則當成新需求。 */
export function chatTarget({ agentAsking, pendingQuestion }) {
  if (agentAsking) return "agent";
  return pendingQuestion ? "answer" : "new";
}

/** 追問時 AI 先給的建議答案（使用者按「是」才用，D007 不自行代答）。回傳的文字會接回原句重新解析。 */
export function suggestAnswer(question, sentence = "") {
  const q = question.question;
  // 依句子裡的時段給時刻；都沒提就當晚餐
  const period = [[/早上|早餐|上午/, "早上九點"], [/中午|午餐|午飯/, "中午十二點"], [/下午|下午茶/, "下午三點"]]
    .find(([re]) => re.test(sentence))?.[1] || "晚上七點";
  switch (question.field) {
    case "budget":
      return q.includes("每人還是總共") ? "總共" : "每人500元";
    case "people":
      return "2個人";
    case "context":
      return "聚餐";
    case "dine_at":
      if (q.includes("已經過了") || !/\d+\/\d+/.test(q) && !/\d+:\d+/.test(q)) return `明天${period}`;
      if (/\d+:\d+/.test(q) && !/\d+\/\d+/.test(q)) return "明天";
      return period;
    default:
      return null;
  }
}

/** 右側範例清單：後端給的句子照編號排，再從 01 重新編號（Mock 模式後端只給有錄音的）。 */
export function exampleSentences(json) {
  return [...json.sentences].sort((a, b) => a.id.localeCompare(b.id))
    .map(({ text }, i) => ({ id: pad(i + 1), text }));
}

// ---------------- 首頁：目前時間、氣溫，自動推薦當下的一間 ----------------
const WEEK = "日一二三四五六";
const pad = (n) => String(n).padStart(2, "0");
// WMO 天氣代碼（Open-Meteo 的 weather_code）→ 中文
const WEATHER = [[0, "晴"], [3, "多雲"], [48, "有霧"], [57, "毛毛雨"], [67, "下雨"], [77, "下雪"], [82, "陣雨"], [86, "陣雪"], [99, "雷雨"]];

/** Open-Meteo 的回應 → { temp, text }。 */
export function readWeather(json) {
  const { temperature_2m: temp, weather_code: code } = json.current;
  return { temp, text: WEATHER.find(([max]) => code <= max)?.[1] ?? "" };
}

/** 首頁第一行：「12/10（週四）18:07｜臺中 22.5°C 毛毛雨」。 */
export function homeHeader(now, weather) {
  const time = `${now.getMonth() + 1}/${now.getDate()}（週${WEEK[now.getDay()]}）${pad(now.getHours())}:${pad(now.getMinutes())}`;
  return `${time}｜${weather ? `臺中 ${weather.temp}°C ${weather.text}` : "氣溫讀不到"}`;
}

export const HOME_BUDGET = 300; // 首頁「幫我找一間」的每人預算：「我的偏好」沒設時用

/** 沒說預算時的三個選項 [按鈕文字, 送出的回答]（null＝自己輸入）；建議金額以「我的偏好」優先。其他問題回 null，照一般方式問。 */
export function budgetChoices(question, prefs) {
  if (question.field !== "budget" || question.question.includes("總共")) return null;
  const guess = prefs.budget ? `每人${prefs.budget}元` : question.suggestion || suggestAnswer(question);
  return [["不限預算", "不限預算"], [`用${guess.replace(/\s*(\d+)\s*/, " $1 ")}`, guess], ["其他", null]];
}

const mealOf = (h) => (h < 5 ? "宵夜" : h < 10 ? "早餐" : h < 14 ? "午餐" : h < 17 ? "下午茶" : h < 21 ? "晚餐" : "宵夜");

/** 首頁自動推薦：時段＋氣溫 → 當下的查詢（情境、現在出發、假設預算）與一句說明。 */
export function nowQuery(now, weather, prefBudget = null) {
  const meal = mealOf(now.getHours());
  const context = weather && weather.temp < 18 && ["午餐", "晚餐", "宵夜"].includes(meal) ? "火鍋" : meal;
  const later = (min) => {
    const t = new Date(now.getTime() + min * 60000);
    return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}T${pad(t.getHours())}:${pad(t.getMinutes())}`;
  };
  const leave_at = later(5), dine_at = later(35);   // 挑店要幾分鐘，所以 5 分後出發；dine_at 只用來先排除沒開的店
  const why = `${weather ? `現在 ${weather.temp}°C，` : ""}這個時間適合${context}`;
  return { context, leave_at, dine_at, budget: prefBudget || HOME_BUDGET, cap_only: true, why };
}

// ---------------- 推薦時刻表（訊息風＋時刻表設計）----------------
/** 推薦清單 → 時刻表列：名次、餐廳、路線號、上車站與時間、抵達、每人價位。 */
export function timetableRows(items) {
  return items.map((item, i) => {
    const buses = (item.route?.sections || []).filter((s) => s.type === "bus");
    return {
      rank: i + 1,
      name: item.name,
      sub: `情境符合度 ${item.level}`,
      buses: buses.map((s) => s.bus || "公車"),
      board: buses.length ? `${buses[0].from} ${buses[0].start}` : item.route ? `走路 ${item.route.travel_min} 分` : "未取得公車方案",
      arrive: item.route?.arrive || "—",
      price: item.price ? `約 ${[...new Set(item.price)].join("–")}` : "價格未知",
    };
  });
}

/** 一條路線 → 步驟（步行／候車／搭車／抵達），給路線圖；不用等車就沒有候車那一步。origin 有給時，第一步寫出從哪裡出發。 */
export function routeSteps(route, origin) {
  const ride = (s) => (s.type === "bus"
    ? { time: `${s.start} ${s.from}`, bus: s.bus || "公車", label: `${s.headsign ? `往${s.headsign}，` : ""}坐到 ${s.to}・${s.minutes} 分` }
    : { time: s.from === "出發地" ? [s.start, origin && `${origin}出發`].filter(Boolean).join(" ") : `${s.start} ${s.from}`, label: `步行 ${s.minutes} 分` });
  const steps = route.sections.flatMap((s, i) => (s.wait_min > 0
    ? [{ time: `${route.sections[i - 1].end} ${s.from}`, label: `候車 ${s.wait_min} 分` }, ride(s)]
    : [ride(s)]));
  return [...steps, { time: route.arrive, label: "抵達餐廳", end: true }];
}

/** 路線的重點：建議幾點出發、幾點到、訂位幾點（現在就出發的查詢沒有訂位時間可比）。 */
export const routeLine = ({ start, arrive, dine }) => (dine ? `建議 ${start} 出發，${arrive} 到（訂位 ${dine}）` : `${start} 出發，${arrive} 到`);

/** 等待動畫旁的文字：「已等 2 分 16 秒」。 */
export const waitText = (secs) => `已等 ${secs >= 60 ? `${Math.floor(secs / 60)} 分 ` : ""}${secs % 60} 秒`;

/** 搭法的第一班公車：查即時到站用。 */
export function firstBus(option) {
  const { bus, from, to } = option.sections.find((s) => s.type === "bus");
  return { bus, from, to };
}

/** 即時到站看板的每一列，快到的排前面。live 是 /live 回的 buses（同 options 順序）；null 表示還在查。 */
export function liveRows(options, live, now = new Date()) {
  const rows = options.map((option, i) => {
    const at = option.sections.findIndex((s) => s.type === "bus");
    const ride = option.sections[at];
    const walk = option.sections.slice(0, at).reduce((sum, s) => sum + s.minutes, 0);
    const a = live?.[i];
    let order = Infinity;
    if (a?.status === "即將進站") order = 0;
    else if (a?.minutes != null) order = a.minutes;
    else if (a?.time) {
      const [h, m] = a.time.split(":").map(Number);
      order = (h * 60 + m - now.getHours() * 60 - now.getMinutes() + 1440) % 1440;
    }
    return { order, row: { bus: ride.bus, when: !a ? "…" : a.minutes != null ? `${a.minutes} 分` : a.time || a.status,
      headsign: ride.headsign, stop: ride.from, detail: `${walk ? `走 ${walk} 分到站，` : ""}坐 ${ride.minutes} 分到${ride.to}`, option } };
  });
  return rows.sort((x, y) => (x.order === y.order ? 0 : x.order - y.order)).map((x) => x.row);
}

/** 靠時間緩衝才通過的條件要提醒使用者（要早點出門、打烊前吃快點）。 */
export const slackNotes = (checks) => checks.filter((c) => c.state === "T" && c.reason.includes("（緩衝內）"))
  .map((c) => c.reason.replace("（緩衝內）", "").replace("全程公車＋步行，", ""));

/** 公車時間只有班表依據時要講明；有即時到站或沒有公車方案就不用。 */
export const boardingNote = (item) => (item.route && item.boarding_basis === "timetable" ? "公車時間依班表，尚未確認即時到站" : null);

/** 店名點下去開的 Google 地圖網址。 */
export const mapUrl = ({ name, address }) => `https://www.google.com/maps/search/?${new URLSearchParams({ api: "1", query: `${name} ${address || "台中"}` })}`;
