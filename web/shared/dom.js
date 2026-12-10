// 兩個頁面共用的小工具。
export const $ = (id) => document.getElementById(id);

/** 建立元素：el("p", {class: "meta"}, "文字", 子元素…)。字串一律變成文字節點。 */
export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== false && v != null) node.setAttribute(k, v);
  node.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}

export const note = (text, kind = "") => el("p", { class: `note ${kind}` }, text);

/** 這台瀏覽器的儲存空間；/demo/ 分開存，不和真的資料混在一起。 */
export const store = location.pathname.startsWith("/demo/") ? sessionStorage : localStorage;
