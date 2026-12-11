// 個人化（我的偏好）：只存在這台瀏覽器（localStorage），沒有帳號、不送到後端。
// 「每人預算」：話裡沒寫預算時的建議金額（chat.js 的 budgetChoices）。「喜歡吃」「避開」：推薦時送給 agent 挑候選參考，並在結果上標示；不改程式判定與排序（式 4.4，D008）。

const KEY = "prefs";
export const DEFAULT_PREFS = { likes: [], avoids: [], budget: null, favorites: [], history: [], links: [] };
const HISTORY_MAX = 20;

/** 讀偏好；沒有或格式壞了就用預設。storage 是 localStorage 或測試用的假物件。 */
export function loadPrefs(storage) {
  try {
    const saved = JSON.parse(storage.getItem(KEY) || "null");
    return saved && typeof saved === "object" ? { ...DEFAULT_PREFS, ...saved } : { ...DEFAULT_PREFS };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

export function savePrefs(storage, prefs) {
  storage.setItem(KEY, JSON.stringify(prefs));
}

/** 一間店符合哪些「喜歡」、碰到哪些「避開」：看店名與全部評論。只標示，不排序。 */
export function prefMarks(item, prefs) {
  const text = [item.name, item.evidence?.text ?? item.evidence, ...[...(item.counter_evidence || []), ...(item.neutral_evidence || [])].map((c) => c.text ?? c)].filter(Boolean).join(" ");
  return {
    likes: prefs.likes.filter((w) => w && text.includes(w)),
    avoids: prefs.avoids.filter((w) => w && text.includes(w)),
  };
}

/** 收藏：已收藏就取消，沒有就加入。 */
export function toggleFavorite(prefs, shop) {
  const has = prefs.favorites.some((f) => f.id === shop.id);
  return { ...prefs, favorites: has ? prefs.favorites.filter((f) => f.id !== shop.id) : [...prefs.favorites, { id: shop.id, name: shop.name }] };
}

/** 最近推薦：最新的放最前面，同一家只留最新一次，最多 20 筆。 */
export function addHistory(prefs, entry) {
  return { ...prefs, history: [entry, ...prefs.history.filter((h) => h.id !== entry.id)].slice(0, HISTORY_MAX) };
}

/** 「喜歡 火鍋、拉麵・避開 辣」；沒設定回空字串。 */
export function prefsSummary(p) {
  return [
    p.likes.length && `喜歡 ${p.likes.join("、")}`,
    p.avoids.length && `避開 ${p.avoids.join("、")}`,
  ].filter(Boolean).join("・");
}

/** 收藏的影片／文章網址（個人語料的來源；之後才做抽取，目前狀態都是「未處理」）。 */
export function addLink(prefs, { url, note = "" }, at) {
  const clean = (url || "").trim();
  if (!/^https?:\/\/\S+$/.test(clean)) return { error: "請貼 http 或 https 開頭的網址" };
  if (prefs.links.some((l) => l.url === clean)) return { error: "這個網址已經收藏過了" };
  return { prefs: { ...prefs, links: [{ url: clean, note: note.trim(), at, status: "未處理" }, ...prefs.links] } };
}

export function removeLink(prefs, url) {
  return { ...prefs, links: prefs.links.filter((l) => l.url !== url) };
}

export const linkKind = (url) => (/^https?:\/\/([^/]+\.)?(youtube\.com|youtu\.be)\//.test(url) ? "影片" : "文章");

const GEMINI = "gemini";

/** 使用者自己的 Gemini API key 和選的模型；沒設定就是空字串。 */
export function loadGemini(storage) {
  try {
    const { key = "", model = "" } = JSON.parse(storage.getItem(GEMINI)) ?? {};
    return { key, model };
  } catch {
    return { key: "", model: "" };
  }
}

/** 存起來並回傳存的內容；key 有空白或中文就不存，回 { error }。兩個都空就從瀏覽器刪掉。 */
export function saveGemini(storage, { key, model }) {
  const clean = key.trim();
  if (!/^[\x21-\x7e]*$/.test(clean)) return { error: "API key 只會有英文、數字和符號，請重新複製" };
  if (clean || model) storage.setItem(GEMINI, JSON.stringify({ key: clean, model }));
  else storage.removeItem(GEMINI);
  return { key: clean, model };
}

/** 標籤輸入：一次可貼多個（頓號、逗號、空白分開），已有的不重複加。 */
export function addTags(tags, text) {
  const words = text.split(/[、，,\s]+/).map((w) => w.trim()).filter(Boolean);
  return [...new Set([...tags, ...words])];
}
