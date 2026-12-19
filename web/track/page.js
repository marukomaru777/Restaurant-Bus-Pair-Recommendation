// 追蹤頁：每秒更新畫面、每分鐘問一次 TDX 即時到站，該提醒就跳通知（沒有聲音）。判斷都在 track.js。
import { fetchDirect, fetchShops, nearBus, fetchStations, fetchStops, liveArrivals, recheckShop } from "../shared/backend.js";
import { uiConfig } from "../shared/config.js";
import { $, el, note } from "../shared/dom.js";
import { ensureAwake } from "../shared/wake.js";
import { addBase } from "../shared/map.js";
import { ORIGIN_CHOICES, PRESETS, matchPlace, searchPlaces } from "../shared/places.js";
import { advance, alternatives, askOnce, bestRoute, board as boardBus, busRows, chips, choosing, connect, demoStep, freeTrip, hm, keptOption, loadTrip, meters, minutesLeft, needsLive, offBy, onBus, outlook, pick, recheckTimes, retarget, rideOption, saveTrip, setFrom, setTo, sheetSnap, simLive, soonest, startAt, status, stopLine, target, transferCheck, withDirect } from "./track.js";

const POLL_MS = 60000;          // 一次一個 TDX 呼叫；額度是每分鐘 5 次
const SAME_STOP = 3;            // 走幾分鐘內的站牌當成同一站
const ASK_MAX = 100;            // /live 一次最多問幾條
const STALE_MS = 150000;        // 查失敗時，上一次的即時資料最多再用多久
const SEARCHING = ["pick", "leave", "wait", "ride"];   // 這些階段可以（改）選搭哪一班
const REFIND_MS = 5 * 60000;    // 一直搭不到車時，多久重新找一次路線
const RETRY_MS = 2 * 60000;     // 剛查完路線又出問題，至少隔多久才自動再查
const NEAR_MIN = 3;             // 幾分鐘內到站的車，倒數框跳得比較快
const SIM_SPEED = 40;           // Demo：1 秒當 40 秒
const NEXT = { ride: ["我下車了", "alighted"], walk: ["我已抵達", "arrived"] };

const store = localStorage;   // 行程一律放這裡，開著的追蹤頁才收得到換目的地的通知
let trip = loadTrip(store) ?? freeTrip();
let cfg = uiConfig({});
let running = false;
let live = null;                       // 從現在這一段開始，每一段能搭的每一路車的 /live 結果；null＝沒有
let polling = false, polledAt = 0;
let pos = null, located = false;       // located：定位有結果了（成功或失敗）
let board = null, boardFor = null;     // 現在搭得到的公車：{ options, warnings, origin, live, at } 或 "loading"；為了哪個提醒找的（manual＝使用者要看）
let simNow = 0, simFrozen = false;
let alerted = new Set();
let seen = [];                          // 在上車站看到快進站的車（TDX 一進站就不列了）
const stopInfo = new Map();             // 每一段經過的站、座標、同一段路的其他公車
let checked = null;                    // 哪一個轉乘站已經重新查過班次
let lastFind = 0, finding = 0;                       // 上次從現在位置查路線的時間
const opened = new Set(["preview"]);    // 展開了哪些；「大概的走法」一開始就展開
let view = null;   // 地圖要對準的點
let map = null, layer = null, mapped = "";
let worker = null, drawn = "";

const now = () => (trip?.demo ? simNow : Date.now());
const baseUrl = () => cfg.apiBase;

function setTrip(next) {
  if (next && (next.stage !== trip?.stage || next.leg !== trip?.leg)) { live = null; polledAt = 0; board = boardFor = null; seen = []; }
  trip = next;
  saveTrip(store, trip);
}

// ---------------- 提醒 ----------------
/** 跳通知（沒有聲音）；沒開通知、或瀏覽器不支援，就在頁面上方跳出來，點一下關掉。 */
function alertUser(text) {
  document.title = `提醒：${text}`;
  if (globalThis.Notification?.permission !== "granted") return showToast(text);
  const options = { body: text, tag: "bus", renotify: true, silent: true };
  if (worker) worker.showNotification("追蹤公車", options);
  else try { new Notification("追蹤公車", options); } catch { showToast(text); }
}

let toastTimer;
function showToast(text) {
  const box = $("toast");
  box.textContent = text;
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { box.hidden = true; }, 15000);
  box.onclick = () => { box.hidden = true; };
}

/** 使用者按下開始：通知、定位都要在這一下點擊裡要求。 */
async function start() {
  running = true;
  if (globalThis.Notification?.permission === "default") Notification.requestPermission().then(draw, () => {});
  navigator.serviceWorker?.register("sw.js").then(() => navigator.serviceWorker.ready).then((r) => (worker = r), () => {});
  navigator.wakeLock?.request("screen").catch(() => {});   // 螢幕先別暗掉，不然收不到提醒
  if (trip.demo || !navigator.geolocation) located = true;
  else {
    navigator.geolocation.watchPosition(
      (p) => { pos = { lat: p.coords.latitude, lng: p.coords.longitude }; located = true; },
      () => { pos = null; located = true; }, { enableHighAccuracy: true, maximumAge: 15000, timeout: 15000 });
  }
  setTrip(choosing(trip));
  if (trip.demo) simNow = trip.legs[0].boardAt - (trip.legs[0].walk + 6) * 60000;
  tick();
}

// ---------------- 查詢 ----------------
async function poll() {
  if (trip.demo) {
    const sim = simFrozen ? null : simLive(trip, now());
    return void (live = sim && [[{ ...sim, bus: trip.legs[trip.leg].bus }]]);
  }
  const others = board?.options && SEARCHING.includes(trip.stage) ? board.options : [];
  if (!needsLive(trip, now()) && !others.length) return void (live = null);
  if (polling || Date.now() - polledAt < POLL_MS) return;
  polling = true;
  const asked = board, { stage, leg, plate } = trip, legs = trip.legs.slice(leg);
  const ask = ({ bus, from, to }) => ({ bus, from, to }), rides = others.map((o) => o.sections.filter((x) => x.type === "bus").map(ask));
  // 這一段和下一段：同一段路的其他公車也一起問（可以改搭）；車上就只問搭的那台
  const mine = !needsLive(trip, now()) ? [] : trip.legs.slice(leg).map((l, i) => [ask(l), ...(i > 1 || (i === 0 && stage === "ride") ? [] : infoOf(l).others.map((o) => ask({ ...l, ...o })))]);
  if (stage === "ride" && plate && mine.length) mine[0][0].plate = plate;
  const groups = [...mine, ...rides];
  const { asks, spread } = askOnce(groups, ASK_MAX);
  try {
    const { buses } = await liveArrivals(asks, { baseUrl: baseUrl() });
    const spot = (b) => { const o = infoOf(legs[0]).others.find((x) => x.bus === b.bus); return o && { off: { lat: o.lat, lng: o.lng }, walk: o.walk, toward: o.toward }; };   // 別路車的下車站在哪、走到目的地幾分
    const got = spread(buses.map((b) => ({ ...b, at: Date.now() })));
    if (trip?.stage === stage && trip.leg === leg && trip.plate === plate) {
      live = mine.length ? got.slice(0, mine.length).map((g, i) => (i ? g : g.map((b) => ({ ...b, ...spot(b) })))) : null;
      if (live && stage !== "ride") {
        for (const b of live[0]) for (const a of b.arrivals) if (a.plate && a.minutes <= 2) seen = [...seen.filter((x) => x.plate !== a.plate), { bus: b.bus, plate: a.plate, at: b.at + a.minutes * 60000 }];
      }
      if (live) setTrip(connect(trip, firsts(), now()));
    }
    if (others.length) Object.assign(asked, { live: got.slice(mine.length), error: null });
  } catch (e) {
    if (live && Date.now() - live[0][0].at > STALE_MS) live = null;   // 太舊才退回班表
    if (others.length) asked.error = e.message;
  }
  polledAt = board === asked ? Date.now() : 0;   // 查的途中才找到其他搭法：馬上再查一次
  polling = false;
}

const legKey = (l) => [l.bus, l.from, l.to].join("|");
const infoOf = (l) => stopInfo.get(legKey(l)) ?? { stops: [l.from, l.to], points: [], others: [] };
/** 這一段只留搭的那路車；下一段保留全部，才知道轉乘點還有什麼車。 */
const firsts = () => live?.map((g, i) => (i ? g : g[0])) ?? null;

/** 每一段公車經過哪些站、同一段路還有哪些車：一段只查一次（後端的離線路網，不用 TDX 額度）。 */
async function loadStops() {
  if (trip.stage === "pick") return;
  for (const l of trip.legs.slice(trip.leg)) {
    const key = legKey(l);
    if (stopInfo.has(key)) continue;
    stopInfo.set(key, null);
    stopInfo.set(key, await fetchStops(l, { baseUrl: baseUrl() }));
    polledAt = 0;   // 多了可以搭的車：馬上問
  }
}

/** 照使用者指定的順序：TDX 規劃起點到終點的路線 → 用每條路線的上車站、下車站查知識圖譜，還有哪些公車也到得了 → poll 問上車站的即時到站，篩出能搭的。
 *  在車上時，從這台車的下車站、那台車到站的時刻接著找，不當成人還站在原地。fallback：沒有定位時從哪裡找。 */
async function findBoard(key, fallback = trip.plan.origin) {
  boardFor = key;
  if (trip.demo) return;
  lastFind = Date.now();
  const mine = ++finding;   // 途中又換了出發地：這次的結果就不要了
  board = "loading";
  for (let i = 0; i < (fallback ? 16 : 120) && !located && !trip.from; i++) await new Promise((r) => setTimeout(r, 500));   // 等定位，最多 8 秒；沒有別的出發地可用就等 1 分鐘（使用者還在回答要不要開定位）
  try {
    const riding = trip.stage === "ride", start = riding ? outlook(trip, firsts(), now()).legs[0].off : now();
    const origin = riding ? trip.legs[trip.leg].off : startAt(trip, pos) ?? fallback;
    if (!origin) throw new Error("沒有定位，請在上面輸入出發地");
    const failed = [];
    const { options: planned, warnings } = await recheckShop(trip.item, { ...trip.plan, origin }, recheckTimes(new Date(start)), { baseUrl: baseUrl() })
      .catch((e) => (failed.push(e), { options: [], warnings: [] }));
    const options = withKept(await alsoRides(planned, origin, riding));
    if (!boardFor || mine !== finding) return;
    if (!options.length && failed.length) throw failed[0];
    board = { options, warnings: options.length ? [] : warnings, origin, start: riding ? start : null, live: null, error: null, at: Date.now() };
    polledAt = 0;
  } catch (e) {
    if (!boardFor || mine !== finding) return;
    board = { options: [], warnings: [], error: e.message, at: Date.now() };
  }
}

/** 原本的路線也放進去一起比（新查到一樣的就不重複列）。 */
function withKept(options) {
  const kept = keptOption(trip), rides = (o) => o.sections.filter((x) => x.type === "bus").map((x) => `${x.bus}|${x.from}|${x.to}`).join();
  return kept ? [kept, ...options.filter((o) => rides(o) !== rides(kept))] : options;
}

/** TDX 給的路線，加上知識圖譜裡從同一個上車站到同一個下車站（要轉乘就是到轉乘站）的其他公車。TDX 沒給路線：看附近每一站到餐廳的直達車。 */
async function alsoRides(planned, origin, riding) {
  const found = (from, to, walk, fromWalk) => fetchDirect(from, to, walk, { baseUrl: baseUrl(), fromWalk });
  const rides = new Map(planned.map((o) => o.sections.find((x) => x.type === "bus")).filter((x) => x?.from_location).map((x) => [legKey(x), x]));
  if (!rides.size) return riding ? planned : [...planned, ...await nearby(found, origin)];
  const others = new Map(await Promise.all([...rides].map(async ([key, ride]) => [key, (await found(ride.from_location, ride.to_location, SAME_STOP, SAME_STOP)).map((r) => ({ ...r, ...r.to_location }))])));
  return withDirect(planned, (ride) => others.get(legKey(ride)) ?? []);
}

/** 走得到的每一站，搭一班就到餐廳的公車。 */
async function nearby(found, origin) {
  const goal = trip.shopAt ?? trip.item.to ?? (await fetchShops(trip.item.name, { baseUrl: baseUrl() })).find((x) => x.id === trip.item.id && x.lat != null);
  if (!goal) return [];
  const shop = { lat: goal.lat, lng: goal.lng };
  return (await found(origin, shop, trip.plan.walk)).map((r) => rideOption({ ...r, shop }, now()));
}

/** 現在可以改搭的公車。 */
function choices() {
  if (trip.demo) {
    if (!boardFor) return [];
    const leg = trip.legs[trip.leg], rest = trip.arriveAt - leg.boardAt;
    return [5, 15].map((m) => now() + (leg.walk + m) * 60000).map((at) => ({ ok: true, when: hm(at), headsign: leg.headsign, detail: `${leg.walk ? `走 ${leg.walk} 分到站，` : ""}坐 ${leg.ride} 分到${leg.to}`,
      bus: leg.bus, from: leg.from, walk: leg.walk, board: at, arrive: at + rest, basis: "模擬", lateMin: trip.dineAt ? Math.max(0, Math.round((at + rest - trip.dineAt) / 60000)) : 0 }));
  }
  return board?.options ? alternatives(board.options, board.live, now(), trip.dineAt > now() ? trip.dineAt : null, board.start ?? now()) : [];
}

/** 改走這條路線；在車上時現在這班不變，只換後面轉乘的。 */
function choose(alt) {
  const keep = board;
  setTrip(pick(trip, alt, keep?.origin, now()));
  live = trip.stage === "ride" && live ? live.slice(0, 1) : null;   // 搭的這台車沒變，即時資料還能用
  board = boardFor = null;
  if (trip.stage === "leave" && keep?.options) [board, boardFor] = [keep, "manual"];   // 還沒上車：其他路線留著給使用者換
  simFrozen = false;
  polledAt = 0;
}

// ---------------- 畫面 ----------------
const button = (text, onclick, primary = false) => {
  const b = el("button", { type: "button", class: `big${primary ? " primary" : ""}` }, text);
  b.onclick = onclick;
  return b;
};

const badge = (bus) => el("span", { class: "rt" }, bus);
const chipRow = (list) => el("div", { class: "chips" }, list.flatMap((c, i) => [i > 0 && el("span", { class: "chip-sep" }, "›"),
  c.bus ? badge(c.bus) : el("span", { class: "chip-walk" }, `走 ${c.walk} 分`)]));

/** 公車列表的一列：膠囊倒數（一小時以上寫時刻）、路線往哪裡。pulse：即時的車邊框有一段亮色繞著跑，快到（3 分內、進站中）框變實心、跑得更快。 */
function whenPill(text, pulse = false) {
  const [, n] = text.match(/^(\d+) 分$/) ?? [];
  const near = pulse && (!n ? !/:/.test(text) : Number(n) <= NEAR_MIN);
  return el("span", { class: ["live-when", n && "soon", pulse && "pulse", near && "near"].filter(Boolean).join(" ") }, n ? [n, el("small", {}, "分")] : text);
}
const busName = ({ bus, headsign }) => el("div", { class: "bus-name" }, bus, headsign && el("span", {}, ` 往${headsign}`));

/** 列表標題，右邊放「重整」：馬上向 TDX 再問一次即時到站。 */
function heading(text, canRefresh, detail, refresh = () => { polledAt = 0; tick(); }) {
  const b = el("button", { type: "button", class: `refresh${polling ? " busy" : ""}`, "aria-label": polling ? "查詢中" : "重整", title: "重整", disabled: polling && "" });
  b.onclick = refresh;
  return el("div", { class: "list-head" }, el("div", {}, el("h2", {}, text), detail), canRefresh && b);
}

/** 收合的一塊；展開過的重畫後照樣開著。 */
function fold(key, summary, ...children) {
  const box = el("details", { class: "preview" }, el("summary", {}, summary), ...children);
  box.open = opened.has(key);
  box.ontoggle = () => (box.open ? opened.add(key) : opened.delete(key));
  return box;
}

/** 從現在位置出發的其他路線。 */
function boardView(s, rows) {
  if (!SEARCHING.includes(trip.stage) || (["ride", "wait"].includes(trip.stage) && !s.problem)) return [];
  const late = s.problem?.kind === "late" && button("會晚到也沒關係", () => { choose({ board: s.busAt, lateMin: 99 }); tick(); });
  if (!boardFor) return late && !trip.demo ? [late] : [];
  const search = () => { findBoard(boardFor).then(draw); draw(); };   // 一條路線都沒有：重整就重新查路線
  if (board === "loading") return [note(trip.stage === "ride" ? "正在搜尋下車後到目的地的路線，最多約 1 分鐘…" : `正在查從${trip.from?.label ?? "你現在的位置"}到${trip.home ? trip.item.name : "餐廳"}的路線，已經 ${Math.floor((Date.now() - lastFind) / 5000) * 5} 秒。TDX 每分鐘只能查 5 次，額度用完要排隊，通常 1 分鐘內會好。`)];
  // 正在走的這條，和同一站只換第一班車的（已經列在上車站那裡了）
  const same = (a) => trip.stage === "leave" && a.from === trip.legs[0].from && a.legs?.slice(1).map((l) => l.bus).join() === trip.legs.slice(1).map((l) => l.bus).join();
  rows = rows.filter((a) => a.ok && !same(a) && (trip.demo || board?.live)).sort((a, b) => a.board - b.board);   // 只列到得了的，先來的排前面
  const routes = (list) => list.map((a) => {
    const go = el("button", { type: "button" }, "改走這條");
    go.onclick = () => { choose(a); tick(); };
    return el("li", {}, whenPill(a.when), el("div", { class: "live-main" }, busName(a), el("strong", {}, a.from),
      (a.legs ?? []).slice(1).map((l) => el("div", { class: "meta" }, `轉乘 ${l.bus}：${hm(l.board)} 在${l.from}（${l.basis}）`)),
      el("div", { class: "meta" }, `${hm(a.arrive)} 抵達${a.lateMin ? `，晚 ${a.lateMin} 分` : ""}（${a.basis}）${a.option.kept ? "・原本的路線" : ""}`)), go);
  });
  const waitingLive = board && board.options.length > 0 && !board.live && !board.error;
  return [trip.stage !== "leave" && heading(trip.stage === "pick" ? `從${trip.from?.label ?? "現在位置"}出發的路線` : "其他路線", !trip.demo && Boolean(board), null, board?.options?.length ? undefined : search),
    board?.error && note(`${board.options.length ? "查不到即時到站" : "查不到路線"}：${board.error}`, "warn"),
    ...(board?.warnings ?? []).map((w) => note(w, "warn")),
    waitingLive && note("正在查每一班的即時到站…"),
    !board?.error && !waitingLive && !rows.some((a) => a.ok) && trip.stage !== "leave" && note("現在沒有搭得到的公車。", "warn"),
    ...(trip.stage === "leave" && rows.length ? [fold("alts", `其他路線（${rows.length}）`, el("ul", { class: "live buses" }, routes(rows)))] : [el("ul", { class: "live buses" }, routes(rows))]),
    late].filter(Boolean);
}

/** 最上面：還要多久、幾點到、怎麼走。 */
function routeView(eff, go) {
  if (["pick", "done"].includes(trip.stage)) return [];
  if (trip.stage === "walk") return [el("p", { class: "route-total" }, `走 ${trip.lastWalk} 分鐘`), el("p", { class: "meta" }, `抵達時間：${hm(trip.since + trip.lastWalk * 60000)}`)];
  const arrive = go?.arrive, left = arrive && minutesLeft(arrive, now());
  return [el("div", { class: "route-top" }, el("p", { class: "route-total" }, arrive ? `${left >= 60 ? `${Math.floor(left / 60)} 小時 ` : ""}${left % 60} 分鐘` : "接不上"),
    arrive && el("p", { class: "meta" }, `抵達時間：${hm(arrive)}${trip.dineAt && trip.dineAt > now() ? `・訂位 ${hm(trip.dineAt)}` : ""}`)),
    chipRow(chips(eff, go))].filter(Boolean);
}

/** 可以搭的公車：左邊幾分到站（一小時以上寫時刻），右邊路線往哪裡、在哪一站上車。按「上車了」就照那台車追。 */
function busList(buses, leg, clock) {
  const tap = (text, r, label) => {
    const x = el("button", { type: "button", "aria-label": label }, text);
    x.onclick = () => { setTrip(boardBus(trip, r, now())); polledAt = 0; tick(); };
    return x;
  };
  const rows = buses.map((r) => el("li", {},
    whenPill(r.when, r.basis !== "班表"),
    el("div", { class: "live-main" }, busName(r), el("strong", {}, leg.from),
      r.to !== leg.to && el("div", { class: "meta" }, `到${r.to}下車，走 ${r.walk} 分`),
      r.basis === "班表" && el("div", { class: "meta" }, "班表")),
    tap("上車了", r, `上了 ${r.bus} ${r.plate ?? ""}`)));
  return [heading(trip.leg + 1 < trip.legs.length ? `可以搭到轉乘站${leg.to}的公車` : "可以搭的公車", !trip.demo, clock),
    !buses.length && el("p", { class: "meta" }, live ? "目前查不到會來的車。" : "正在查即時到站…"),
    el("ul", { class: "live buses" }, rows),
    otherBus()];
}

/** 列表裡沒有搭的那班：輸入公車號碼（不是車牌），用使用者的位置找那路車最近的一台。每分鐘重畫時沿用同一個，打到一半的字才不會不見。 */
let otherForm = null;
const otherBus = () => (otherForm ??= busForm());
function busForm() {
  const input = el("input", { type: "text", inputmode: "text", maxlength: "20", placeholder: "例如 304、155副", "aria-label": "搭的公車號碼", autocomplete: "off" });
  const go = el("button", { type: "submit" }, "我上了這路");
  const msg = el("p", { class: "meta", "aria-live": "polite" });
  const form = el("form", { class: "other-bus" }, el("label", {}, "上面沒有你搭的車？輸入公車號碼"), el("div", { class: "other-row" }, input, go), msg);
  form.onsubmit = async (e) => {
    e.preventDefault();
    const bus = input.value.trim().replace(/\s+/g, "");
    if (!bus) return void input.focus();
    go.disabled = input.disabled = true;
    msg.textContent = pos ? `正在找你附近的 ${bus}…` : "";
    const plate = pos && !trip.demo ? onBus(await nearBus(bus, pos, { baseUrl: baseUrl() })) : null;
    setTrip(boardBus(trip, { bus, plate }, now()));
    input.value = msg.textContent = "";
    go.disabled = input.disabled = false;
    polledAt = 0;
    tick();
  };
  return form;
}

// ---------------- 出發地 ----------------
const fromLabel = () => trip.from?.label ?? (pos || !trip.plan.originLabel ? "你的位置" : trip.plan.originLabel);

/** 換出發地（null＝你的位置）或目的地（null＝原本的餐廳）：馬上重新查。 */
function change(end, value) {
  closeLists();
  stopInfo.clear();
  setTrip(end === "from" ? setFrom(trip, value) : setTo(trip, value));
  live = board = boardFor = null;
  if (!trip.item.name) draw();   // 還沒輸入目的地
  else if (running) tick();
  else start();
}

const placeItem = (end, icon, name, detail, value) => {
  const b = el("button", { type: "button", class: "from-item" }, el("span", { class: `from-icon${end === "to" ? " to" : ""}` }, icon), el("span", {}, el("strong", {}, name), detail && el("span", { class: "meta" }, detail)));
  b.onclick = () => change(end, value);
  return b;
};
/** 清單選到的地點 → 出發地或目的地要的格式。 */
const spotOf = (end, name, lat, lng) => end === "from" ? { label: name, lat, lng } : { id: "place", name, to: { lat, lng } };
const inputOf = (end) => $(`${end}Input`), listOf = (end) => $(`${end}List`);
const ENDS = ["from", "to"];

function closeLists() {
  clearTimeout(typing);
  typing = null;
  for (const end of ENDS) { listOf(end).replaceChildren(); inputOf(end).blur(); }
}

/** 站牌的清單：站名和停哪幾路車。 */
const stationItems = (end, found) => found.map((s) => placeItem(end, end === "to" ? "" : "●", s.name, `公車站牌・${s.buses.slice(0, 4).join("、")}${s.buses.length > 4 ? ` 等 ${s.buses.length} 路` : ""}`, spotOf(end, s.name, s.lat, s.lng)));

/** 打字時就列出站牌（查自己的路網，不受「地標按 Enter 才查」限制）。停一下才查；查的途中又打了字、按了 Enter 或選了就不要。 */
let typing = null;
function suggestStations(end) {
  clearTimeout(typing);
  const text = inputOf(end).value.trim();
  if (!text) return;
  const mine = typing = setTimeout(async () => {
    const found = await fetchStations(text, { baseUrl: baseUrl() });
    if (mine === typing && document.activeElement === inputOf(end) && inputOf(end).value.trim() === text) listOf(end).prepend(...stationItems(end, found));
  }, 250);
}

/** 輸入框下面的清單：預設的（你的位置／原本的餐廳）、常用地點，打字時多列認得的地點。 */
function suggest(end) {
  const text = inputOf(end).value.trim(), hit = text && matchPlace(text), home = trip.home?.item ?? trip.item;
  const names = [...new Set([hit, ...ORIGIN_CHOICES.map((c) => c.place)].filter(Boolean))];
  listOf(end).replaceChildren(...[end === "from" ? placeItem(end, "◎", "你的位置", "用定位", null) : home.name && placeItem(end, "", home.name, "追蹤的餐廳", null),
    ...names.map((n) => placeItem(end, end === "to" ? "" : "●", n, null, spotOf(end, n, ...PRESETS[n]))),
    el("p", { class: "meta" }, `可以打公車站牌名稱。${end === "to" ? "餐廳、" : ""}地標或路名打完按 Enter（地標用 OpenStreetMap 查）`)].filter(Boolean));
}

/** 查店名、站牌、地標、路名：按下 Enter 才查（服務規範不可邊打邊查）。 */
async function searchPlace(end) {
  const text = inputOf(end).value.trim(), list = listOf(end);
  if (!text) return suggest(end);
  clearTimeout(typing);
  typing = null;
  list.replaceChildren(note("搜尋中…"));
  const [shops, stations, spots] = await Promise.all([end === "to" ? fetchShops(text, { baseUrl: baseUrl() }) : [], fetchStations(text, { baseUrl: baseUrl() }), searchPlaces(text).catch((e) => ({ places: [], error: e.message }))]);
  if (inputOf(end).value.trim() !== text) return;
  const { places, approximate, used, error } = spots;
  list.replaceChildren(...[...shops.map((x) => placeItem(end, end === "to" ? "" : "●", x.name, "餐廳", x)), ...stationItems(end, stations),
    !stations.length && approximate && note(`找不到完整地址，以下是「${used}」的位置。`, "warn"),
    !shops.length && !stations.length && !places.length && note(error ? `地點查詢失敗：${error}` : "找不到這個地點，請改打站牌、地標或路名。", "warn"),
    ...places.map((p) => placeItem(end, end === "to" ? "" : "●", p.name, p.detail, spotOf(end, approximate ? `${p.name}（路段位置）` : p.name, p.lat, p.lng)))].filter(Boolean));
}

function drawEnds() {
  $("ends").hidden = !trip || trip.demo || !["pick", "leave"].includes(trip.stage);
  if ($("ends").hidden) return;
  const texts = { from: trip.from || running ? fromLabel() : "你的位置", to: trip.item.name };
  for (const end of ENDS) if (document.activeElement !== inputOf(end) && !listOf(end).children.length) inputOf(end).value = texts[end];
}

$("ends").onsubmit = (e) => { e.preventDefault(); if (ENDS.some((end) => document.activeElement === inputOf(end))) searchPlace(document.activeElement === inputOf("to") ? "to" : "from"); };
for (const end of ENDS) {
  inputOf(end).onfocus = () => { listOf(end === "to" ? "from" : "to").replaceChildren(); inputOf(end).select(); suggest(end); };
  inputOf(end).oninput = () => { suggest(end); suggestStations(end); };
}
document.addEventListener("pointerdown", (e) => { if (!$("ends").contains(e.target)) { closeLists(); drawEnds(); } });

/** 還沒開始追蹤：推薦時的走法（沒有時間、不能按）。按下開始後就只列 TDX 查到的。 */
function previewView(t) {
  const row = (kind, ...main) => el("li", { class: `tl-${kind}` }, el("div", { class: "tl-row" }, el("span", {}, ...main)));
  if (!t.legs.length) return [];
  return [chipRow(chips(t)), fold("preview", "大概的走法",
    el("ol", { class: "timeline" }, row("me", fromLabel()),
      t.legs.flatMap((l) => [l.walk > 0 && row("walk", `步行 ${l.walk} 分鐘`), row("bus", el("strong", {}, l.from), " ", badge(l.bus)), row("off", el("strong", {}, l.to))]).filter(Boolean),
      row("shop", el("strong", {}, t.item.name))))];
}

/** 一段一段的時間軸：步行、上車站、公車、經過幾站、下車站、餐廳。 */
function timelineView(eff, go, line) {
  if (!["leave", "wait", "ride"].includes(trip.stage)) return [];
  const item = (kind, main, time, ...more) => el("li", { class: `tl-${kind}` }, el("div", { class: "tl-row" }, main, time && el("span", { class: "tl-time" }, time)), ...more);
  const items = [];
  if (trip.stage === "leave") items.push(item("me", el("strong", {}, fromLabel()), hm(now())));
  eff.legs.forEach((l, i) => {
    if (i < trip.leg) return;
    const at = go?.legs[i - trip.leg], current = i === trip.leg, riding = current && trip.stage === "ride", bus = at?.bus ?? l.bus, plan = trip.legs[i];
    if (l.walk && !riding) items.push(item("walk", `步行 ${l.walk} 分鐘`));
    const { stops } = infoOf(l), key = legKey(l);
    const through = fold(key, stops.length > 2 ? `經 ${stops.length - 1} 站（${l.ride} 分鐘）` : `約 ${l.ride} 分鐘`, el("ol", { class: "tl-stops" }, stops.slice(1, -1).map((n) => el("li", {}, n))));
    const off = !current && at?.basis === "即時" && bus === plan.bus && offBy(at.board, plan.planAt);
    items.push(item("bus", el("strong", {}, l.from), riding ? "" : hm(at?.board ?? l.boardAt),
      riding ? el("div", {}, ...lineView(line)) :
        el("div", {}, badge(bus), el("span", { class: "meta" }, `${l.headsign && bus === l.bus ? `往${l.headsign}・` : ""}${at?.basis ?? "班表"}`), off && el("div", { class: "off-by" }, `${off}・`, el("s", {}, hm(plan.planAt)))),
      !riding && through));
    if (!riding || !line) items.push(item("off", el("strong", {}, l.to), at ? hm(at.off) : ""));
  });
  if (trip.lastWalk) items.push(item("walk", `步行 ${trip.lastWalk} 分鐘`));
  items.push(item("shop", el("strong", {}, trip.item.name), go?.arrive ? hm(go.arrive) : ""));
  const steps = el("ol", { class: "timeline" }, items);
  return [trip.stage === "ride" ? steps : fold("steps", "路線細節", steps)];
}

/** 地圖：搭乘的路段、步行（虛線）、你的位置、車的位置（TDX 只給到站，畫在下一站）；抵達後只留目的地。 */
function drawMap(line, trip) {
  const box = $("map");
  box.hidden = !globalThis.L;
  if (box.hidden) return;
  const legs = trip.legs.slice(trip.leg).filter((l) => l.at && l.off && !["walk", "done"].includes(trip.stage)), shop = trip.shopAt;
  const points = legs.map((l) => infoOf(l).points), busAt = trip.stage === "ride" && line?.at >= 0 ? points[0]?.[line.at] : null;
  const shape = JSON.stringify([trip.stage, trip.legs.length ? 0 : startAt(trip, pos), legs.map(legKey), points.map((x) => x.length)]), state = JSON.stringify([shape, pos, trip.from, busAt]);
  if (state === mapped) return;
  const refit = !mapped || JSON.parse(mapped)[0] !== shape;   // 路線變了才重新對準，不然使用者拖的視角會被拉走
  mapped = state;
  if (!map) {
    map = L.map(box, { maxZoom: 19, zoomControl: false }).setView([24.137, 120.686], 14);
    addBase(map);
    for (const type of ["pointerdown", "wheel"]) box.addEventListener(type, () => { view = null; }, { passive: true });   // 使用者自己動過地圖，就不再自動對準
    new ResizeObserver(() => { map.invalidateSize(); fitView(); }).observe(box);
  }
  layer?.remove();
  layer = L.layerGroup().addTo(map);
  const xy = (p) => [p.lat, p.lng], all = [], blue = "#1a73e8";
  const walk = (a, b) => a && b && L.polyline([xy(a), xy(b)], { color: blue, weight: 4, dashArray: "1 9", lineCap: "round" }).addTo(layer);
  const dot = (p, opt, text) => { const m = L.circleMarker(xy(p), { radius: 7, color: "#202124", weight: 2, fillColor: "#fff", fillOpacity: 1, ...opt }).addTo(layer); if (text) m.bindTooltip(text); };
  let from = ["ride", "done"].includes(trip.stage) ? null : trip.stage === "walk" ? trip.legs.at(-1).off : startAt(trip, pos) ?? (trip.stage === "leave" ? trip.plan.origin : null);
  if (from) all.push(xy(from));
  legs.forEach((l, i) => {
    const path = points[i].length ? points[i] : [l.at, l.off];
    walk(from, path[0]);
    L.polyline(path.map(xy), { color: i % 2 ? "#7cb305" : blue, weight: 7, opacity: 0.9 }).addTo(layer);
    path.slice(1, -1).forEach((p) => dot(p, { radius: 3, weight: 1 }));
    dot(path[0], {}, `${l.from}（搭 ${l.bus}）`);
    dot(path.at(-1), {}, `${l.to}（下車）`);
    all.push(...path.map(xy));
    from = path.at(-1);
  });
  if (shop) { walk(from, shop); L.marker(xy(shop), { title: trip.item.name }).addTo(layer); all.push(xy(shop)); }
  const spot = startAt(trip, pos);
  if (spot && spot !== pos) dot(spot, {}, spot.label);
  if (pos) dot(pos, { radius: 8, color: "#fff", fillColor: blue, weight: 3 }, "你的位置");
  if (busAt) L.marker(xy(busAt), { icon: L.divIcon({ className: "map-bus", html: "車", iconSize: [30, 30] }), title: "公車大概在這" }).addTo(layer);
  map.invalidateSize();
  if (refit && all.length) { view = all; fitView(); }
}

/** 整條路線放進看得到的地方：上面要避開起訖點，下面要避開面板。 */
function fitView() {
  const top = $("ends").hidden ? 24 : $("ends").offsetTop + $("ends").offsetHeight + 24;
  if (view) map.fitBounds(view, { paddingTopLeft: [24, top], paddingBottomRight: [24, (parseFloat($("sheet").parentElement.style.getPropertyValue("--sheet")) || 0) + 24], maxZoom: 16, animate: false });
}

/** 底部面板，像 Google 地圖：上滑 full（98%）、點一下把手 half（預設，最多 62%）、下滑 peek（只露出時間）。地圖在下面鋪滿整頁。 */
function bindSheet() {
  const sheet = $("sheet"), grip = $("grip"), panel = $("panel"), page = sheet.parentElement;
  const state = () => ["full", "peek"].find((c) => page.classList.contains(c)) ?? "half";
  const setState = (name) => { for (const c of ["full", "peek"]) page.classList.toggle(c, c === name); };
  let settling;

  /** 滑到某個高度；停好之後高度交給 CSS，內容變多變少會自己調整。 */
  const snap = (name) => {
    const from = sheet.offsetHeight;
    page.classList.remove("dragging", "sliding");
    setState(name);
    if (name !== "full") panel.scrollTop = 0;
    sheet.style.height = "";
    const to = sheet.offsetHeight;
    sheet.style.height = `${from}px`;
    sheet.getBoundingClientRect();   // 先套用起點的高度，才有滑動的動畫
    page.classList.add("sliding");
    sheet.style.height = `${to}px`;
    clearTimeout(settling);
    settling = setTimeout(() => { page.classList.remove("sliding"); sheet.style.height = ""; sheetMoved(); }, 280);
  };

  let drag = null, dragged = false;
  const begin = (y, t) => { dragged = false; drag = { y, h: sheet.offsetHeight, last: [y, t], speed: 0, heights: null }; };
  const move = (y, t) => {
    if (!drag.heights) {   // 真的開始拉了：先量好三種高度
      clearTimeout(settling);
      page.classList.remove("sliding");
      sheet.style.height = "";
      const now = state(), heights = {};
      for (const name of ["peek", "half", "full"]) { setState(name); heights[name] = sheet.offsetHeight; }
      setState(now);
      Object.assign(drag, { heights, scrolled: panel.scrollTop });
      setState("half");                    // 拉的時候內容都露出來
      page.classList.add("dragging");
      panel.scrollTop = drag.scrolled;
      dragged = true;
    }
    if (t > drag.last[1]) { drag.speed = (y - drag.last[0]) / (t - drag.last[1]); drag.last = [y, t]; }
    sheet.style.height = `${Math.max(drag.heights.peek, Math.min(drag.heights.full, drag.h + drag.y - y))}px`;
  };
  const end = (t) => {
    const d = drag;
    drag = null;
    if (d?.heights) snap(sheetSnap(sheet.offsetHeight, t - d.last[1] > 100 ? 0 : d.speed, d.heights));   // 停了一下才放開，不算滑
  };

  // 手機：整個面板都能滑。拉到最高時先捲內容，捲到頂再往下才收起來
  // 畫面會定時重畫，手指按著的東西可能被換掉：事件綁在按到的那個元素上，換掉了也收得到
  const touchMove = (e) => {
    if (!drag || drag.scrolling) return;
    const y = e.touches[0].clientY, dy = y - drag.y;
    if (!drag.heights) {
      if (Math.abs(dy) < 4) return;
      if (state() === "full" && drag.inPanel && (dy < 0 || panel.scrollTop > 0)) return void (drag.scrolling = true);
    }
    if (e.cancelable) e.preventDefault();
    move(y, e.timeStamp);
  };
  sheet.addEventListener("touchstart", (e) => {
    if (e.touches.length > 1) return end(e.timeStamp);
    begin(e.touches[0].clientY, e.timeStamp);
    drag.inPanel = panel.contains(e.target);
    const gone = new AbortController(), { signal } = gone;
    e.target.addEventListener("touchmove", touchMove, { passive: false, signal });
    for (const type of ["touchend", "touchcancel"]) e.target.addEventListener(type, (up) => { gone.abort(); end(up.timeStamp); }, { signal });
  }, { passive: true });

  // 電腦：拉把手
  grip.onpointerdown = (e) => { if (e.pointerType === "mouse") { grip.setPointerCapture(e.pointerId); begin(e.clientY, e.timeStamp); } };
  grip.onpointermove = (e) => { if (e.pointerType === "mouse" && drag && (drag.heights || Math.abs(e.clientY - drag.y) >= 5)) move(e.clientY, e.timeStamp); };
  grip.onpointerup = grip.onpointercancel = (e) => { if (e.pointerType === "mouse") end(e.timeStamp); };

  // 點一下把手回到預設大小；收起來時點面板哪裡都可以。拉完放開不算點
  sheet.addEventListener("click", (e) => {
    if (dragged) { e.stopPropagation(); e.preventDefault(); }
    else if (state() === "peek" || e.target === grip) { e.stopPropagation(); snap("half"); }
    dragged = false;
  }, true);
  new ResizeObserver(() => { if (!page.classList.contains("dragging") && !page.classList.contains("sliding")) sheetMoved(); }).observe(sheet);
  return { open: () => { if (state() === "peek") snap("half"); } };
}

/** 面板高度變了：地圖的版權字樣和路線避開面板。拉到最高時蓋住地圖，不用調。 */
function sheetMoved() {
  const page = $("sheet").parentElement;
  if (page.classList.contains("full")) return;
  page.style.setProperty("--sheet", `${$("sheet").offsetHeight}px`);
  if (map) fitView();
}
const sheet = bindSheet();

function lineView(line) {
  if (!line) return [];
  const leg = trip.legs[trip.leg], label = line.plate ?? (trip.demo ? "模擬的車" : "大概在這");
  const away = line.at < 0 && `${label === "大概在這" ? "車" : label} 還有 ${-line.at} 站到${line.stops[0].name}`;
  return [el("h2", {}, el("span", { class: "rt" }, leg.bus), leg.headsign ? ` 往${leg.headsign}` : ""),
    away && el("p", { class: "meta stop-away" }, away),
    el("ol", { class: "stops" }, line.stops.map((s, i) => (s.passed && !s.tag ? null : el("li", { class: [s.tag && "end", s.passed && "passed", i === line.at && "bus"].filter(Boolean).join(" ") },
      el("span", { class: "stop-when" }, s.when || (s.passed ? "已過" : "—")),
      el("span", { class: "stop-name" }, s.name, s.tag && el("span", { class: "stop-tag" }, s.tag), i === 0 && line.at > 1 && el("span", { class: "meta" }, `　已過 ${line.at - 1} 站`)),
      i === line.at && el("span", { class: "stop-bus" }, label)))))].filter(Boolean);
}

function draw() {
  drawEnds();
  if (!trip.item.name) {
    $("now").replaceChildren(note(cfg.mock ? "Demo 版只能追蹤推薦的餐廳：回到推薦，在店家卡片按「選這家，開始追蹤公車」。自己輸入目的地請用正式版。" : "在上面輸入目的地，就會查現在怎麼搭公車過去。會問你要不要開定位和通知，不開定位就自己輸入出發地。"));
    for (const id of ["route", "buses", "actions", "alts", "legs", "place", "end"]) $(id).replaceChildren();
    $("shop").textContent = document.title = "追蹤公車";
    drawMap(null, { ...trip, stage: "leave" });
    return;
  }
  $("shop").textContent = `到${trip.item.name}`;
  if (!running) {
    $("now").replaceChildren(note(trip.demo ? "這是 Demo：用模擬時間快轉，會自動走完一趟。" : "開始後會問你要不要開定位和通知。位置只拿來查公車（送到後端和 TDX），不會存。"));
    $("actions").replaceChildren(button("開始追蹤", start, true));
    const draft = { ...trip, stage: "leave", leg: 0, legs: trip.home ? [] : trip.legs };   // 還沒開始：先看推薦時的走法
    drawMap(null, draft);
    $("legs").replaceChildren(...previewView(draft));
    $("place").textContent = "";
    $("end").replaceChildren(button("不追蹤了", stop));
    return;
  }
  const to = target(trip), at = startAt(trip, pos), dist = at && to ? meters(at, to) : null;
  const s = status(trip, live, now(), dist), eff = soonest(trip, live, now(), dist);
  const dead = s.problem && ["miss", "none"].includes(s.problem.kind) && trip.stage !== "ride";   // 這班搭不到了：不列舊的班次
  const go = dead ? null : outlook(eff.trip, eff.lives, now(), dist);
  const leg = trip.legs[trip.leg];
  const line = trip.stage === "ride" ? stopLine(trip, eff.lives[0], infoOf(leg).stops, now()) : null;
  const buses = busRows(trip, live?.[0] ?? null, now(), dist, seen), rows = choices();
  const picking = trip.stage === "pick";
  drawMap(line, picking ? { ...trip, stage: "leave", leg: 0, legs: [] } : trip);   // 還沒選好路線：地圖只有起點和終點
  const waited = board === "loading" ? Math.floor((Date.now() - lastFind) / 5000) * 5 : null;
  const key = JSON.stringify([trip, s, line, buses, waited, boardFor, board === "loading" || board?.error, polling, Boolean(board?.live), rows.map((a) => [a.bus, a.when, a.ok, a.why, a.lateMin, a.legs]), go, [...stopInfo.values()].map(Boolean), hm(now()), Boolean(live), Boolean(pos), trip.from?.label, globalThis.Notification?.permission]);
  if (key === drawn) return s;   // 沒變就不重畫，按鈕才不會按到一半被換掉
  drawn = key;
  if (!s.alert) document.title = s.title;
  const step = NEXT[trip.stage];
  const waiting = ["leave", "wait"].includes(trip.stage);
  const clock = el("p", { class: "meta" }, `${trip.demo ? "模擬時間" : "現在"} ${hm(now())}${live?.[0]?.[0]?.at && !trip.demo ? `・公車位置 ${hm(live[0][0].at)} 更新，每分鐘一次` : ""}`);
  // 等車時看下面的公車列表就好，有狀況（趕不上、會遲到…）才跳這個框
  $("now").replaceChildren(...(picking || (waiting && !s.problem) ? [] : [el("div", { class: `track-now${s.problem ? " warn" : ""}` }, el("p", { class: "track-title" }, s.title), s.detail && el("p", { class: "meta" }, s.detail), !waiting && clock)]));
  $("buses").replaceChildren(...(waiting ? busList(buses, leg, clock).filter(Boolean) : []));
  $("route").replaceChildren(...routeView(eff.trip, go));
  $("actions").replaceChildren(...[
    step && !trip.demo && button(step[0], () => { setTrip(advance(trip, step[1], now())); tick(); }, true),
    trip.demo && ["leave", "wait"].includes(trip.stage) && !simFrozen && button("模擬趕不上這班車", () => {
      simFrozen = true;
      setTrip({ ...retarget(trip, now() - 4 * 60000), dineAt: trip.dineAt });
    })].filter(Boolean));
  $("alts").replaceChildren(...boardView(s, rows));
  $("legs").replaceChildren(...(dead || picking ? [] : timelineView(eff.trip, go, line)));
  const blocked = globalThis.Notification?.permission !== "granted";
  $("place").textContent = trip.demo ? "" : [pos ? "定位已開" : located ? "沒有定位" : "正在定位…",
    blocked && "沒開通知", "鎖屏或關掉就不會提醒"].filter(Boolean).join("・");
  $("end").replaceChildren(button(trip.stage === "done" ? "結束" : "不追蹤了", stop));
  return s;
}

function stop() {
  saveTrip(store, null);
  location.reload();
}

let ticking = null;
async function tick() {
  clearTimeout(ticking);
  if (!trip || !running) return draw();
  if (trip.demo && !simFrozen) {
    simNow += SIM_SPEED * 1000;
    setTrip(demoStep(trip, now()));
  }
  loadStops();
  poll();
  const s = draw();
  // 第一次即時到站和定位有結果之後才提醒，免得拿班表誤報趕不上
  const ready = trip.demo || (located && (!needsLive(trip, now()) || polledAt));
  if (ready && s?.alert) {
    const { key, text } = s.alert;
    if (!alerted.has(key)) {
      alerted.add(key);
      alertUser(text);
      sheet.open();   // 面板收起來時有提醒：打開來看
    }
    if (trip.demo && key.startsWith("miss") && !boardFor) findBoard(key);
  } else if (ready && s && !s.problem && boardFor && !["manual", "transfer"].includes(boardFor)) board = boardFor = null;
  // 這班搭不到、轉乘接不到而且同一站沒有別的車：重新查路線，重新跑一次（在車上就從這台車的下車站接著查）
  const dead = ready && !trip.demo && ["miss", "none", "transfer"].includes(s?.problem?.kind);
  if (dead && board !== "loading" && Date.now() - lastFind > (board?.at ? REFIND_MS : RETRY_MS)) {
    const at = trip.stage === "leave" ? trip.plan.origin : trip.legs[trip.leg].at;
    if (trip.stage !== "ride") setTrip({ ...trip, stage: "pick" });
    findBoard("miss", at).then(draw);
  }
  if (trip.stage === "pick" && (!boardFor || (board?.at && Date.now() - board.at > REFIND_MS))) findBoard("manual").then(draw);
  // 到了轉乘站：從這裡重新查一次到目的地的班次，和原本選的那班一起比，沒有比較好就照原本的
  const check = ready && !trip.demo && !boardFor && transferCheck(trip, checked);
  if (check) { checked = check; findBoard("transfer", trip.legs[trip.leg].at).then(draw); }
  if (boardFor === "transfer" && trip.stage === "wait" && (board?.error || (board?.options && !board.options.length))) board = boardFor = null;
  if (board?.options && polledAt && (board.live || board.error) && (trip.stage === "pick" || (trip.stage === "ride" && boardFor === "miss") || (trip.stage === "wait" && boardFor === "transfer"))) {
    const best = bestRoute(choices());   // 先走最快抵達的（多轉一次車算晚 10 分，一樣就留原本的）；還沒上車時其他路線列在下面，可以換
    if (boardFor === "transfer" && (!best || best.option.kept)) { board = boardFor = null; return tick(); }   // 轉乘站重新查：原本的還是最好就不換
    if (best) {
      const riding = trip.stage === "ride", transfer = boardFor === "transfer";
      choose(best);
      if (transfer) setTrip({ ...trip, note: `在轉乘站重新查過，改搭 ${best.bus}，${hm(best.board)} 到${best.from}` });
      if (riding) setTrip({ ...trip, note: `原本的轉乘接不到，下車後${best.option.kept ? "等下一班" : "改搭"} ${best.bus}，${hm(best.board)} 到${best.from}` });
      return tick();
    }
  }
  if (trip.stage !== "done") ticking = setTimeout(tick, 1000);
}

// 另一個分頁換了目的地：這一頁跟著換，一次只追一個
addEventListener("storage", (e) => { if (e.key === "trip" && loadTrip(store)?.item.id !== trip?.item.id) location.reload(); });

try {
  cfg = await (await fetch("../config.json")).json();
} catch { /* 用預設 */ }
draw();
await ensureAwake(baseUrl());   // 後端在休眠：先鎖住畫面等它醒來，查站牌、公車才不會一直失敗
if (trip.item.name) loadStops().then(() => running || draw());   // 地圖上的路線照站牌畫
