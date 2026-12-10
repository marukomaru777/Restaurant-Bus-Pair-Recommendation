// 地點：常用出發地、訊息裡提到的地點對照，以及地址／地標搜尋。

export const PRESETS = {
  臺中車站: [24.1372, 120.6869],
  勤美誠品: [24.151, 120.6635],
  審計新村: [24.144, 120.662],
  一中街: [24.1496, 120.6853],
  逢甲夜市: [24.1797, 120.6462],
  大坑圓環: [24.179, 120.7398],
  "中興大學（國光路）": [24.1213, 120.6793], // TDX 站牌「中興大學(國光路)」兩個方向的中點
};

/** 預設出發地；錄音裡沒說出發地的句子也是從這裡出發錄的。 */
export const DEFAULT_ORIGIN = "中興大學（國光路）";

/** 畫面上的出發地選項；place 為 null 表示用瀏覽器定位。 */
export const ORIGIN_CHOICES = [
  { label: "現在位置", place: null },
  { label: "中興大學（國光路）", place: "中興大學（國光路）" },
  { label: "台中火車站", place: "臺中車站" },
  { label: "勤美誠品", place: "勤美誠品" },
];

// 常見說法 → 常用地點
const ALIASES = {
  臺中車站: ["臺中車站", "臺中火車站", "火車站", "臺中站"],
  勤美誠品: ["勤美"],
  審計新村: ["審計"],
  一中街: ["一中"],
  逢甲夜市: ["逢甲"],
  大坑圓環: ["大坑"],
  "中興大學（國光路）": ["中興大學", "興大", "國光路"],
};

/** 句子提到的出發地（例如「逢甲」）對到哪個常用地點；認不得回 null。 */
export function matchPlace(text) {
  const t = (text || "").trim().replaceAll("台", "臺");
  if (t.length < 2) return null; // 單一個字太容易誤配
  return Object.keys(ALIASES).find((name) => ALIASES[name].some((a) => t.includes(a) || a.includes(t))) || null;
}

// ---------------- 地址／地標搜尋 ----------------
// 地址／地標 → 經緯度，用 OpenStreetMap 的 Nominatim（免金鑰）。
// 使用規範：每秒最多 1 次、不可邊打字邊查、需標示資料來源。搜尋的文字會送到該服務。
// 限制：臺中的門牌資料很少，查不到門牌時退而查路段（結果標 approximate）。

const ENDPOINT = "https://nominatim.openstreetmap.org/search";
const TAICHUNG = "120.45,24.45,121.05,23.99"; // 只找臺中範圍
const INTERVAL = 1100;

const seen = new Map(); // 查過的不重打
let lastCall = 0;

/** 依序要嘗試的查詢字串：原文 → 去掉門牌 → 去掉縣市區 → 去掉「幾段」。 */
export function queryVariants(text) {
  const full = text.trim();
  const road = full.replace(/[0-9０-９]+([之\-][0-9０-９]+)?[號巷弄].*$/, "").trim();
  const short = road.replace(/^[臺台]中市/, "").replace(/^[^路街道段]{1,2}區/, "").trim();
  const noSection = short.replace(/[一二三四五六七八九十]段$/, "");
  return [...new Set([full, road, short, noSection].filter((q) => q.length >= 2))];
}

async function lookup(q, fetchFn, interval) {
  if (seen.has(q)) return seen.get(q);
  const wait = lastCall + interval - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastCall = Date.now();
  const params = new URLSearchParams({ q, format: "jsonv2", limit: "5", countrycodes: "tw",
    "accept-language": "zh-TW", viewbox: TAICHUNG, bounded: "1" });
  const res = await fetchFn(`${ENDPOINT}?${params}`);
  if (!res.ok) throw new Error(`地址查詢服務回應 HTTP ${res.status}`);
  const places = (await res.json()).map((d) => {
    const parts = d.display_name.split(",").map((p) => p.trim());
    return { name: parts[0], detail: parts.slice(1, 4).join("、"), lat: Number(d.lat), lng: Number(d.lon) };
  });
  seen.set(q, places);
  return places;
}

/** 回傳 { places, approximate, used }。approximate 表示用縮短後的字串才找到，不是原本輸入的位置。 */
export async function searchPlaces(text, { fetchFn = fetch, interval = INTERVAL } = {}) {
  const variants = queryVariants(text);
  for (const [i, q] of variants.entries()) {
    const places = await lookup(q, fetchFn, interval);
    if (places.length) return { places, approximate: i > 0, used: q };
  }
  return { places: [], approximate: false, used: null };
}
