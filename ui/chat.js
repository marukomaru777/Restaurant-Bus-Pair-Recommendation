// 對話內容：Agent 過程（D019）把 /agent 回傳的 trace 轉成給人看的步驟、AI 的回覆文字、右側範例句。每一步都是程式紀錄，判定由程式產生。

const TITLES = {
  retrieve_candidates: "召回候選", get_evidence: "查評論證據", check_restaurants: "查公車與條件",
  ask_user: "問你", user_answer: "你的回答", finish: "排序並結束",
};
const FIELDS = { context: "用餐情境", budget: "每人預算", depart: "出發時間", walk: "單段步行上限", meal: "用餐時長" };
const STATES = { T: "通過", U: "不確定", F: "不通過" };

/** 回傳 [{ title, detail, blocked }]；blocked 表示被護欄擋下、沒有執行。 */
export function traceLines(trace) {
  const names = {};
  return trace.map((t) => {
    const title = TITLES[t.tool] || t.tool;
    if (t.error) return { title, detail: `⛔ 護欄擋下：${t.error}`, blocked: true };
    const r = t.result || {};
    let detail = "";
    if (t.tool === "retrieve_candidates") {
      for (const c of r.candidates || []) names[c.id] = c.name;
      detail = r.candidates?.length ? `找到 ${r.candidates.length} 家：${r.candidates.map((c) => c.name).join("、")}` : "沒有情境相符的店";
    } else if (t.tool === "get_evidence") {
      detail = `${names[t.args.restaurant_id] || t.args.restaurant_id}：${(r.evidence || []).length} 則片段`;
    } else if (t.tool === "check_restaurants") {
      detail = (r.results || []).map((x) => `${names[x.id] || x.id} ${STATES[x.state] || x.state}`).join("、");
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

/** 給使用者看的提議值：出發時間只留月日時分。 */
function proposalValue(p) {
  if (p.field === "depart") return String(p.value).slice(5, 16).replace("-", "/").replace("T", " ");
  return `${p.value}${UNITS[p.field] || ""}`;
}

/** agent 提問的顯示文字；有提議時附上要改哪一項、改成什麼（使用者同意才會套用，D007）。 */
export function agentNote(res) {
  const p = res.proposal;
  return p ? `${res.question}（提議：${FIELDS[p.field] || p.field} → ${proposalValue(p)}）` : res.question;
}

/** 聊天框裡 agent 查完後的回覆：各組家數，加上第一名或下一步建議。 */
export function resultMessage(result) {
  if (result.status === "no_candidates") return `${result.empty_reason || "沒有情境相符的餐廳。"}換個說法或情境再問我看看。`;
  const { recommended: rec, uncertain: unc, rejected: rej } = result.groups;
  const counts = `查好了：推薦 ${rec.length} 家、暫定 ${unc.length} 家、排除 ${rej.length} 家。`;
  return counts + (rec.length
    ? `第一名是「${rec[0].name}」${rec[0].explanation ? `：${rec[0].explanation}` : "，"}詳細路線在下面。`
    : "沒有全部條件都通過的店，我不會自己放寬條件；可以看下面的暫定，或換個條件再問我。");
}

/** 聊天框只有一個輸入框，送出的文字要給誰：agent 的提問優先，再來是解析的追問，否則當成新需求。 */
export function chatTarget({ agentAsking, pendingQuestion }) {
  if (agentAsking) return "agent";
  return pendingQuestion ? "answer" : "new";
}

/** 追問時 AI 先給的建議答案（使用者按「是」才用，D007 不自行代答）。回傳的文字會接回原句重新解析。 */
export function suggestAnswer(question, sentence = "") {
  const q = question.question;
  const lunch = /中午|午餐|午飯/.test(sentence);
  switch (question.field) {
    case "budget":
      return q.includes("每人還是總共") ? "總共" : "每人500元";
    case "people":
      return "2個人";
    case "context":
      return "聚餐";
    case "depart":
      if (q.includes("已經過了") || !/\d+\/\d+/.test(q) && !/\d+:\d+/.test(q)) return lunch ? "明天中午十二點" : "明天晚上七點";
      if (/\d+:\d+/.test(q) && !/\d+\/\d+/.test(q)) return "明天";
      return lunch ? "中午十二點" : "晚上七點";
    default:
      return null;
  }
}

/** 右側範例清單：demo_sentences.json 的句子，照編號排。 */
export function exampleSentences(json) {
  return [...json.sentences].sort((a, b) => a.id.localeCompare(b.id)).map(({ id, text }) => ({ id, text }));
}
