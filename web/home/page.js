// 首頁：切換外觀、Demo 版的說明，並先叫醒後端（Render 免費版會休眠），等使用者點進功能時比較快。
import { pingServer } from "../shared/backend.js";
import { $ } from "../shared/dom.js";

$("themeBtn").onclick = () => {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem("theme", next); } catch {}
};

// 功能卡片的動畫：捲到看得到才播，離開就停
const watch = new IntersectionObserver((cards) => cards.forEach((c) => c.target.classList.toggle("play", c.isIntersecting)), { threshold: 0.3 });
document.querySelectorAll(".features li").forEach((card) => watch.observe(card));

try {
  const cfg = await (await fetch("config.json")).json();
  for (const node of document.querySelectorAll("[data-only]")) node.hidden = (node.dataset.only === "demo") !== cfg.mock;
  pingServer(cfg.apiBase);
} catch {
  // 讀不到設定時，首頁的介紹和連結照樣能用
}
