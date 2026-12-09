// Agent 過程（D019）：把 /agent 回傳的 trace 轉成給人看的步驟。每一步都是程式紀錄，判定由程式產生。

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
