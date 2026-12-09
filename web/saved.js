// 儲存的推薦：每次查完自動存在這台瀏覽器（localStorage），用餐當天點開可以重查即時交通。不送到後端。
const KEY = "saved";
const MAX = 20;
const pad = (n) => String(n).padStart(2, "0");
const localDay = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

export function loadSaved(storage) {
  try {
    const list = JSON.parse(storage.getItem(KEY) || "[]");
    if (!Array.isArray(list)) return [];
    // 舊資料的時間欄位叫 depart；使用者當時說的時間現在當成訂位時間
    return list.map((s) => (s.plan?.depart ? { ...s, plan: { ...s.plan, dine_at: s.plan.depart } } : s));
  } catch {
    return [];
  }
}

function write(storage, list) {
  try {
    storage.setItem(KEY, JSON.stringify(list));
    return true;
  } catch {
    return false; // 空間滿了或無痕模式：存不了也不影響推薦
  }
}

/** 新的放最前面，最多 20 筆。回傳有沒有存成功。 */
export const addSaved = (storage, entry) => write(storage, [entry, ...loadSaved(storage)].slice(0, MAX));

export const removeSaved = (storage, id) => write(storage, loadSaved(storage).filter((s) => s.id !== id));

/** 查詢條件 → 用餐計畫。agent 回傳的（origin 是字串）和表單的（origin 是物件、預算可能是整團）都收。 */
export function toPlan(query, originLabel) {
  const b = query.budget;
  const [lat, lng] = typeof query.origin === "string" ? query.origin.split(",").map(Number) : [query.origin.lat, query.origin.lng];
  return {
    context: query.context,
    budget: typeof b === "number" ? b : b.unit === "group" ? Math.max(1, Math.floor(b.amount / b.party_size)) : Math.trunc(b.amount),
    dine_at: query.dine_at.slice(0, 16),
    origin: { lat, lng }, originLabel,
    walk: query.walk ?? query.walk_max_min,
    meal: query.meal ?? query.meal_min ?? 90,
  };
}

/** 一次推薦 → 要存的內容；沒有推薦也沒有暫定的店就不存（null）。Agent 過程很大，不存。 */
export function toSaved(res, originLabel, now = new Date()) {
  const { recommended, uncertain } = res.result.groups;
  if (!recommended.length && !uncertain.length) return null;
  return { id: `s${now.getTime()}`, at: now.getTime(), plan: toPlan(res.query, originLabel), result: res.result };
}

/** 用餐日是今天／明天／已過；其他日期回空字串。 */
export function dayLabel(plan, now = new Date()) {
  const day = plan.dine_at.slice(0, 10);
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  return day < localDay(now) ? "已過" : day === localDay(now) ? "今天" : day === localDay(tomorrow) ? "明天" : "";
}

/** 重查用的時間：查那天（過了就今天）同一個訂位時間，由後端回推出發；
 *  離訂位不到一小時或已過，就改查 2 分鐘後出發（leave_at），因為回推的班次多半已經開走。 */
export function recheckTimes(plan, now = new Date()) {
  const day = plan.dine_at.slice(0, 10);
  const dine_at = `${day < localDay(now) ? localDay(now) : day}T${plan.dine_at.slice(11)}`;
  if (new Date(dine_at) - now > 3600000) return { dine_at, leave_at: null };
  const t = new Date(now.getTime() + 2 * 60000);
  return { dine_at, leave_at: `${localDay(t)}T${pad(t.getHours())}:${pad(t.getMinutes())}` };
}
