// 常用出發地與「訊息裡提到的地點」對照。座標與 app.js 原本的常用地點相同。

export const PRESETS = {
  臺中車站: [24.1372, 120.6869],
  勤美誠品: [24.151, 120.6635],
  審計新村: [24.144, 120.662],
  一中街: [24.1496, 120.6853],
  逢甲夜市: [24.1797, 120.6462],
  "中興大學（國光路）": [24.1213, 120.6793], // TDX 站牌「中興大學(國光路)」兩個方向的中點
};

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
  "中興大學（國光路）": ["中興大學", "興大", "國光路"],
};

/** 句子提到的出發地（例如「逢甲」）對到哪個常用地點；認不得回 null。 */
export function matchPlace(text) {
  const t = (text || "").trim().replaceAll("台", "臺");
  if (t.length < 2) return null; // 單一個字太容易誤配
  return Object.keys(ALIASES).find((name) => ALIASES[name].some((a) => t.includes(a) || a.includes(t))) || null;
}
