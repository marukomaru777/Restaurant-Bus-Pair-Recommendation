// mock 版的 /parse：用簡單規則解析一句話，開發畫面時不耗 Gemini 額度。
// 回傳格式、補問文字照 api/core/parse.py 的 finish()。只認得常見說法，
// 不代表真的 Gemini 能力；認不出來的欄位會變成補問。
// 和 parse.py 不同的地方（真的 /parse 目前沒有）：
//   - 沒說幾個人時預設 1 人，不追問
//   - 只說「解決晚餐」這類話也算有情境
import { suggestAnswer } from "../chat/chat.js";

const CONTEXTS = ["朋友聚餐", "家庭聚餐", "約會", "慶生", "聚餐", "商務", "一個人", "古早味", "火鍋", "牛排",
  "水餃", "甜點", "拉麵", "咖啡廳", "火星料理"];
const MEALS = ["早午餐", "早餐", "午餐", "晚餐", "宵夜", "消夜"]; // 沒有特定場合時，用用餐時段當情境
const COMPANIONS = [[/女友|男友|女朋友|男朋友|老婆|老公|情侶/, "約會"], [/(?<![女男])朋友|同學/, "朋友聚餐"], [/家人|爸|媽|家庭/, "家庭聚餐"]]; // 同行對象 → 場合
const CASUAL = /吃飯|吃個飯|隨便吃|簡單吃|解決.{0,2}一餐|填飽肚子/;
// 說了不限預算（和 api/core/parse.py 同一條）
const NO_BUDGET = /不限預算|無預算|沒有?預算|預算(不限|無限|沒有?限|無上限|隨便)|不[管看考慮]+預算/;
const PLACES = ["臺中車站", "台中車站", "勤美", "審計新村", "一中街", "逢甲"];
const WEEK = "一二三四五六日";
const DIGITS = { 一: 1, 二: 2, 兩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const UNITS = { 十: 10, 百: 100, 千: 1000 };
const NUM = "(?:\\d+|[一二兩三四五六七八九十百千]+)";

const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const md = (d) => `${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
const weekday = (d) => (d.getDay() + 6) % 7; // 0 = 週一
const dayOnly = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);

// 阿拉伯或中文數字 → 整數。支援「一千五」（=1500）、「十二」、「六百」。
function toNumber(s) {
  if (/^\d+$/.test(s)) return Number(s);
  let total = 0, digit = 0, lastUnit = 1;
  for (const ch of s) {
    if (ch in DIGITS) {
      digit = DIGITS[ch];
    } else {
      total += (digit || 1) * UNITS[ch];
      digit = 0;
      lastUnit = UNITS[ch];
    }
  }
  // 「一千五」的「五」是 500；「十二」的「二」是 2
  return total + digit * (lastUnit >= 100 ? lastUnit / 10 : 1);
}

// 取最後一次出現：補問的回答接在原句後面，以後說的為準。
function last(pattern, text, flags = "") {
  const found = [...text.matchAll(new RegExp(pattern, "g" + flags))];
  return found.length ? found[found.length - 1] : null;
}

function parseDate(text, now) {
  const m = last("今天|今晚|明天|明晚|後天|(\\d{1,2})[/月](\\d{1,2})[日號]?|(?:週|星期|禮拜)([一二三四五六日天])", text);
  if (!m) return null;
  if (m[1]) {
    const month = Number(m[1]) - 1, day = Number(m[2]);
    const d = new Date(now.getFullYear(), month, day);
    if (d.getMonth() !== month || d.getDate() !== day) return null;
    return d >= dayOnly(now) ? d : new Date(now.getFullYear() + 1, month, day);
  }
  if (m[3]) {
    const target = WEEK.indexOf(m[3] === "天" ? "日" : m[3]);
    return addDays(now, (target - weekday(now) + 7) % 7);
  }
  return addDays(now, { 今: 0, 明: 1, 後: 2 }[m[0][0]]);
}

function parseTime(text) {
  let h, mi;
  let m = last("(\\d{1,2})[:：](\\d{2})", text);
  if (m) {
    h = Number(m[1]);
    mi = Number(m[2]);
  } else {
    m = last(`(${NUM})\\s*[點时時](半)?`, text);
    if (!m) return null;
    h = toNumber(m[1]);
    mi = m[2] ? 30 : 0;
  }
  if ((h < 12 && /晚|下午|傍晚/.test(text)) || (h < 3 && text.includes("中午")) || (h < 4 && text.includes("午餐"))) h += 12;
  return h < 24 && mi < 60 ? [h, mi] : null;
}

export function mockParse(text, now = new Date()) {
  const request = {}, questions = [], notes = [];
  // 建議答案：API 由 Gemini 依語境給；mock 不呼叫 AI，用固定規則代替（suggestAnswer）
  const ask = (field, question) => questions.push({ field, question, suggestion: suggestAnswer({ field, question }, text) });

  // 情境：有追問時取最後一行說的
  // 「去聚餐，一個人 500 元」的「一個人」是在講預算人數，不是場合：後面緊接金額時不當情境
  const isOccasion = (c) => c !== "一個人" || !/一個人\s*[，,]?\s*(\d|[一二兩三四五六七八九十]+[百千元塊])/.test(text);
  // 情境可以有好幾個（「約會、慶生」）：同行對象帶出的場合放前面；包含在別的詞裡的（聚餐／朋友聚餐）不重複列
  const inLine = (line) => CONTEXTS.filter((c) => line.includes(c) && isOccasion(c)).sort((a, b) => line.indexOf(a) - line.indexOf(b));
  const line = text.split("\n").findLast((l) => inLine(l).length) || text;
  const said = [...COMPANIONS.filter(([re]) => re.test(line)).map(([, c]) => c), ...inLine(line)];
  const found = [...new Set(said)].filter((c) => !said.some((o) => o !== c && o.includes(c)));
  const mealWord = MEALS.find((w) => text.includes(w)) || (CASUAL.test(text) ? "吃飯" : null);
  if (found.length) request.context = found.join("、");
  else if (mealWord) {
    request.context = mealWord;
    notes.push(`沒有指定場合或料理，用「${mealWord}」查詢；目前後端是比對評論字詞，可能查不到，可在「修改條件」換成想吃的料理`);
  } else ask("context", "想吃什麼或什麼場合？例如 慶生、約會、火鍋、古早味");

  let m = last(`(${NUM})\\s*(?:個人|位|人)(?!均)`, text);
  let people = m ? toNumber(m[1]) : null;
  if (people === null && /女友|男友|女朋友|男朋友|老婆|老公/.test(text)) people = 2;

  m = last(`(?:預算|每人|一人|人均|總共)[^\\d\\n一二兩三四五六七八九十百千]{0,4}(${NUM})(?![\\d一二三四五六七八九十百千:：點時])|(${NUM})\\s*(?:元|塊|以內|以下|左右)`, text);
  let amount = m ? toNumber(m[1] || m[2]) : null;
  if (amount === null) { // 回答補問時常只打數字
    m = last("^\\s*(\\d{2,6})\\s*$", text, "m");
    amount = m ? Number(m[1]) : null;
  }
  const per = /每人|一人|人均|每個人|一個人(?!.*總共)/.test(text);
  const group = /總共|一共|合計|[兩二三四五六七八九十\d]+\s*(?:個人|人)(?:的)?預算/.test(text);
  if (!amount && NO_BUDGET.test(text)) request.budget = null;   // 有說不限，不是沒說
  else if (!amount) ask("budget", "每人預算大概多少元？");
  else if (per) request.budget = amount;
  else if (people === null) {
    request.budget = amount;
    notes.push(`沒說幾個人，預設 1 人：每人 ${amount} 元（多人的話請在「修改條件」改成整團並填人數）`);
  } else if (people === 1) request.budget = amount;
  else if (group) {
    request.budget = Math.floor(amount / people);
    notes.push(`預算 ${amount} 元是 ${people} 人總共，換算每人 ${request.budget} 元`);
  } else ask("budget", `預算 ${amount} 元是每人還是總共？`);

  const d = parseDate(text, now), t = parseTime(text);
  const clock = t && `${pad(t[0])}:${pad(t[1])}`;
  if (d && t) {
    const dine = new Date(d.getFullYear(), d.getMonth(), d.getDate(), t[0], t[1]);
    if (dine <= now) ask("dine_at", `${md(dine)} ${clock} 已經過了，要哪一天幾點用餐？`);
    else request.dine_at = `${ymd(d)}T${clock}`;
  } else if (d) ask("dine_at", `${md(d)}（週${WEEK[weekday(d)]}）幾點用餐？`);
  else if (t) ask("dine_at", `哪一天 ${clock} 用餐？今天、明天，或其他日期？`);
  else ask("dine_at", "哪一天幾點用餐？");

  m = last(`吃\\s*(${NUM})\\s*(小時|分)`, text);
  if (m) {
    const meal = toNumber(m[1]) * (m[2] === "小時" ? 60 : 1);
    if (meal >= 10 && meal <= 300) request.meal_min = meal;
  }

  const origin = PLACES.find((p) => text.includes(p)) || null;
  if (origin) notes.push(`你提到從「${origin}」出發，請在出發地確認位置`);

  return { request, people, origin_text: origin, questions, ready: questions.length === 0, notes };
}

const FIELD_OF = { context: "context", budget: "budget", people: "budget", dine_at: "dine_at" }; // 補問 → request 欄位

/** 追問的回答（D021）：AI 只解析第一句，之後的回答由程式解析。
 *  ai 是第一次 /parse 的結果；text 是原句加上各次回答。AI 解析到的欄位保留，只用規則補缺的欄位，
 *  補問與建議答案也由規則產生。 */
export function followUp(ai, text, now = new Date()) {
  const rule = mockParse(text, now);
  const request = { ...rule.request, ...ai.request };
  const fromAi = (q) => ai.questions.find((a) => a.field === q.field) || q;   // 沿用 AI 一開始的問題與預測答案
  const questions = rule.questions.filter((q) => !(FIELD_OF[q.field] in request)).map(fromAi);
  return { ...ai, request, questions, ready: questions.length === 0, notes: ai.notes };
}

/** 第一次解析後，每個補問都要有預測答案：AI 沒給（或給的是問句被濾掉）就由程式依原句補上。
 *  AI 給的程式看不懂（例如「晚餐七點」沒說哪天）也換成程式的：追問的回答是程式解析的，看不懂會一直問同一題。 */
export function withSuggestions(parsed, sentence) {
  const now = parsed.recorded_at ? new Date(parsed.recorded_at) : new Date();
  const understood = (q) => !followUp(parsed, `${sentence}\n${q.suggestion}`, now).questions.some((x) => x.field === q.field);
  const questions = parsed.questions.map((q) => (q.suggestion && understood(q) ? q : { ...q, suggestion: suggestAnswer(q, sentence) || undefined }));
  return { ...parsed, questions };
}
