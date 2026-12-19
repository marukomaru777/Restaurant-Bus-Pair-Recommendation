// 喚醒後端：Render 免費方案 15 分鐘沒人用會休眠，醒來約一分鐘。推薦頁和追蹤頁共用。
import { pingServer, waitForServer } from "./backend.js";
import { $, el } from "./dom.js";
import { waitText } from "../chat/chat.js";

const AWAKE_MS = 10 * 60000;   // Render 15 分鐘沒人用才休眠：10 分鐘內連過就不再確認
let awakeAt = 0;
let waking = null;             // 正在等：同時好幾個動作要用後端，只等一次

/** 等待動畫：跳動的三個點＋已等秒數；訊息被換掉就自己停。 */
export function waiting(text) {
  const secs = el("span", { class: "wait-secs", "aria-hidden": "true" });
  const node = el("div", { class: "waiting meta" },
    el("span", { class: "dots", "aria-hidden": "true" }, el("i"), el("i"), el("i")), el("span", {}, text), secs);
  const from = Date.now();
  const timer = setInterval(() => {
    if (!node.isConnected) return clearInterval(timer);
    secs.textContent = waitText(Math.round((Date.now() - from) / 1000));
  }, 1000);
  return node;
}

/** 後端沒醒就鎖住整個畫面，等它回應才解鎖。 */
export function ensureAwake(apiBase) {
  if (Date.now() - awakeAt < AWAKE_MS) return Promise.resolve();
  waking ||= wake(apiBase).finally(() => (waking = null));
  return waking;
}

/** 喚醒畫面：頁面上沒有就自己加一個。 */
function wakeDialog() {
  if (!$("wake")) document.body.append(el("dialog", { id: "wake", closedby: "none", "aria-labelledby": "wakeTitle" }, el("h2", { id: "wakeTitle" }), el("div", { id: "wakeBody", role: "status" })));
  return $("wake");
}

async function wake(apiBase) {
  const dialog = wakeDialog();
  const keepOpen = (e) => e.preventDefault();          // 按 Esc 不能關
  const reopen = () => dialog.open || dialog.showModal();             // 瀏覽器硬關（連按 Esc）就再打開
  let shown = false;
  const lock = () => {
    if (shown) return;
    shown = true;
    $("wakeTitle").textContent = "正在喚醒伺服器";
    $("wakeBody").replaceChildren(waiting("請稍候，準備好會自動解鎖"),
      el("p", { class: "meta" }, "免費主機一陣子沒人用會休眠，醒來大約要一分鐘。"));
    reopen();
  };
  dialog.addEventListener("cancel", keepOpen);
  dialog.addEventListener("close", reopen);
  while (!(await waitForServer({ ping: () => pingServer(apiBase), onSlow: lock }))) {
    await new Promise((again) => {
      const btn = el("button", { type: "button" }, "再試一次");
      btn.onclick = again;
      $("wakeTitle").textContent = "伺服器沒有回應";
      $("wakeBody").replaceChildren(el("p", {}, `連不上 ${apiBase}。`), btn);
    });
    shown = false;
    lock();
  }
  dialog.removeEventListener("cancel", keepOpen);
  dialog.removeEventListener("close", reopen);
  if (dialog.open) dialog.close();
  awakeAt = Date.now();
}
