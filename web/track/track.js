// 追蹤公車的判斷（不碰畫面）：現在到哪個階段、要不要提醒、趕不趕得上、替代方案。
// 階段：leave 還沒出門 → wait 去站牌等車 → ride 車上 →（轉乘回到 wait）→ walk 走到餐廳 → done。時間一律是毫秒。

const MIN = 60000;
const LEAVE_BUFFER = 3;     // 比「走到站牌剛好」早幾分鐘提醒出門
const BUS_SOON = 3;         // 車幾分鐘內到就提醒
const OFF_SOON = 2;         // 不知道車在哪一站：剩幾分鐘提醒下車
const OFF_NEAR_M = 500;     // 有定位：離下車站幾公尺提醒
const EARLIER_BUS = 10;     // 即時到站比班表早超過這麼多分，當成前一班車
const TRANSFER_COST = 10;   // 重新規劃時，多轉一次車當成晚幾分到
const TRANSFER_WAIT = 20;   // 轉乘點要等超過幾分鐘，就重新查路線
const OFF_PLAN_MAX = 15;    // 和班表差超過幾分鐘，當成不是同一班
const WAIT_MAX = 60;        // 現在出發要等超過幾分鐘的車，當成搭不到
const ON_BUS_M = 300;       // 公車 GPS 離使用者幾公尺內，當成就是搭的那台
const SEEN_FOR = 3;         // 車到站後幾分鐘內還能點「上了這班」
const LATE_OK = 5;          // 比訂位晚幾分內不算遲到（同 config late_max_min）
const POLL_BEFORE = 30;     // 出門前幾分鐘開始查即時到站
const MISSED_AFTER = 3;     // 沒有即時資料時，過了班表幾分鐘當成車走了
const WALK_M_PER_MIN = 60;  // 直線距離換步行時間（走路約 80 公尺／分，街道比直線遠）
const NO_BUS = ["末班車已過", "今天沒開", "交管不停靠"];

export const minutesLeft = (ms, now) => Math.max(0, Math.floor((ms - now) / MIN));
export const hm = (ms) => new Date(ms).toTimeString().slice(0, 5);

/** "HH:MM" → 離 base 最近的那個時刻（跨日也對）。 */
function near(hhmm, base) {
  const [h, m] = hhmm.split(":").map(Number);
  const d = new Date(base);
  d.setHours(h, m, 0, 0);
  const diff = d.getTime() - base;
  return d.getTime() + (diff > 12 * 60 * MIN ? -24 * 60 * MIN : diff < -12 * 60 * MIN ? 24 * 60 * MIN : 0);
}

/** 店家＋路線 → 一趟行程；不用搭公車回 null。base：路線時刻是哪一天（預設訂位時間）。 */
export function makeTrip(item, route, plan, { base = new Date(plan.dine_at).getTime(), dineAt = route?.dine ? near(route.dine, base) : null, demo = false } = {}) {
  const legs = [];
  let walk = 0;
  for (const s of route?.sections || []) {
    if (s.type !== "bus") { walk += s.minutes; continue; }
    legs.push({ bus: s.bus, headsign: s.headsign, from: s.from, to: s.to, at: s.from_location, off: s.to_location, walk, boardAt: near(s.start, base), planAt: route.direct ? null : near(s.start, base), ride: s.minutes });
    walk = 0;
  }
  if (!legs.length) return null;
  const { id, name, address, relevance, to } = item;
  return { item: { id, name, address, relevance, ...(to && { to }) }, plan, legs, lastWalk: walk, shopAt: route.sections.at(-1).to_location ?? null, arriveAt: near(route.arrive, base), dineAt, demo, stage: "leave", leg: 0, since: null };
}

/** 沒有選餐廳：一趟空的行程，目的地由使用者自己輸入（setTo）。 */
export const freeTrip = () => ({ item: { name: "" }, plan: { context: "聚餐", budget: null, origin: null, walk: 10, meal: 90 }, legs: [], lastWalk: 0, dineAt: null, stage: "pick", leg: 0, free: true });

/** 開始追蹤：還沒選車的（不是 Demo）先進入 pick，從現在的位置搜尋後讓使用者選。 */
export const choosing = (trip) => trip.stage === "leave" && !trip.picked && !trip.demo ? { ...trip, stage: "pick" } : trip;

/** 換出發地（from：{ label, lat, lng }，null＝你的位置）：還沒開始或還沒上車都可以換，換了就重新選路線。 */
export const setFrom = (trip, from) => ({ ...trip, from, stage: "pick", leg: 0, picked: false, next: null, note: null });

/** 放開面板後停在哪：快速上滑 → full（98%）、快速下滑 → peek（只露出時間）；慢慢拉就停在最近的高度。speed：每毫秒幾 px，往上是負的。 */
export function sheetSnap(height, speed, heights) {
  if (Math.abs(speed) > 0.3) return speed < 0 ? "full" : "peek";
  return Object.keys(heights).sort((a, b) => Math.abs(heights[a] - height) - Math.abs(heights[b] - height))[0];
}

/** 換目的地（item：店家，或自己搜尋的地點 { id, name, to }；null＝原本追蹤的餐廳）。訂位時間只有原本的餐廳有。 */
export function setTo(trip, item) {
  const home = trip.home ?? { item: trip.item, dineAt: trip.dineAt, shopAt: trip.shopAt };
  const spot = item?.to ?? (item?.lat != null ? { lat: item.lat, lng: item.lng } : null);
  return { ...setFrom(trip, trip.from ?? null), home, item: item ?? home.item, dineAt: item ? null : home.dineAt, shopAt: item ? spot : home.shopAt ?? null };
}

/** 從哪裡出發：使用者輸入的地點，沒有就是定位。上車後只看定位。 */
export const startAt = (trip, pos) => (["pick", "leave"].includes(trip.stage) && trip.from) || pos;

/** 使用者選了一班。已經在車上時，現在這班不變，只換後面轉乘的。 */
export function pick(trip, { option, board, lateMin, legs }, origin, now) {
  const dineAt = lateMin > LATE_OK ? null : trip.dineAt;   // 會遲到使用者已經知道了，不再提醒
  const next = retarget(option ? makeTrip(trip.item, option, { ...trip.plan, origin }, { base: now }) : trip, board);
  const waitMax = Math.max(TRANSFER_WAIT, ...(legs ?? []).map((l) => Math.ceil((l.wait ?? 0) / MIN) + 5));   // 使用者自己選了要等比較久的
  const from = option && trip.stage === "ride" ? trip.leg + 1 : 0;
  const waitFor = Object.fromEntries((legs ?? []).flatMap((l, i) => (l.board != null ? [[from + i, l.board]] : [])));   // 第幾段選好要搭幾點的車：比預計早到、等比較久也不用再重新查
  if (option && trip.stage === "ride") return { ...trip, legs: [...trip.legs.slice(0, trip.leg + 1), ...next.legs], lastWalk: next.lastWalk, shopAt: next.shopAt, arriveAt: next.arriveAt, dineAt, waitMax, waitFor, next: null, note: null };
  return { ...next, ...(trip.from && { from: trip.from }), ...(trip.home && { home: trip.home }), ...(trip.free && { free: true }), stage: trip.stage === "pick" ? "leave" : trip.stage, leg: option ? 0 : trip.leg, since: now, plate: null, picked: true, demo: trip.demo, dineAt, waitMax, waitFor, next: null, note: null };
}

/** 使用者按了「我出門了」「上車了」「下車了」「我已抵達」。 */
export function advance(trip, event, now, plate = null) {
  if (event === "alighted" && trip.leg + 1 < trip.legs.length) return { ...trip, stage: "wait", leg: trip.leg + 1, since: now, plate: null, next: null, note: null };
  return { ...trip, stage: { left: "wait", boarded: "ride", alighted: "walk", arrived: "done" }[event], since: now, plate };
}

/** 使用者點了「我上了這班」：可能是同一段路的別路車，之後就照那一台追。 */
export function board(trip, { plate, ...got }, now) {
  return advance(swapBus(trip, got), "boarded", now, plate);
}

/** 使用者輸入搭的公車號碼：那路車離使用者最近的幾台（/near_bus，由近到遠）→ 搭上的車牌；最近的也太遠（GPS 誤差以外）回 null。 */
export const onBus = (buses) => (buses[0]?.meters <= ON_BUS_M ? buses[0].plate : null);

/** 這一段改搭別路車。to、off、walk：它停的下車站不一樣時（走得到餐廳的另一站）也跟著換。 */
function swapBus(trip, { bus, to, off, walk, toward }) {
  const leg = trip.legs[trip.leg];
  if (bus === leg.bus) return trip;
  const moved = to && to !== leg.to;
  const legs = trip.legs.map((l, i) => (i === trip.leg ? { ...l, bus, headsign: toward ?? null, ...(moved && { to, off }) } : l));
  return { ...trip, legs, lastWalk: moved && walk != null ? walk : trip.lastWalk };
}

/** 從這個上車站到這一段下車站，每一班能搭的公車（進站中的也列）：幾分到站。cands：同一段路每一路車的 /live（原本那路在最前面）；
 *  seen：在站牌看到過的車（剛進站的 TDX 就不列了，幾分鐘內還能點）。 */
export function busRows(trip, cands, now, distM = null, seen = []) {
  if (!["leave", "wait"].includes(trip.stage)) return [];
  const list = [cands].flat().filter(Boolean), leg = trip.legs[trip.leg];
  const stopOf = (bus) => { const { to, off, walk, toward } = list.find((c) => c.bus === bus) ?? {}; return { to: to ?? leg.to, off, walk, toward, headsign: bus === leg.bus ? leg.headsign : toward }; };
  const row = (bus, plate, ms, basis) => ({ bus, plate, ms, basis, ...stopOf(bus), when: minutesLeft(ms, now) < 60 ? inMinutes(minutesLeft(ms, now)) : hm(ms), ok: true });   // 不算走到站牌要多久，每一班都能點
  const rows = list.flatMap((c) => coming(c).map((a) => row(c.bus ?? leg.bus, a.plate ?? null, c.at + a.minutes * MIN, trip.demo ? "模擬" : "即時")));
  if (!rows.some((r) => r.bus === leg.bus) && !NO_BUS.includes(list[0]?.status)) {
    const { ms } = busAt(trip, list[0], now, distM);
    if (ms >= now - MISSED_AFTER * MIN) rows.push(row(leg.bus, null, ms, "班表"));
  }
  for (const c of list) {   // 還沒發車的別路車：只有班表時刻
    if (c.bus && c.bus !== leg.bus && c.time && !coming(c).length) rows.push(row(c.bus, null, near(c.time, c.at), "班表"));
  }
  for (const x of seen) {
    if (x.plate && now - x.at <= SEEN_FOR * MIN && !rows.some((r) => r.plate === x.plate)) rows.push({ ...row(x.bus, x.plate, x.at, "即時"), when: "剛到站" });
  }
  return rows.sort((a, b) => a.ms - b.ms);
}

/** 改等 ms 這班車：後面的時間一起往後移，遲到使用者已經知道了就不再提醒。 */
export function retarget(trip, ms) {
  const shift = ms - trip.legs[trip.leg].boardAt;
  return { ...trip, arriveAt: trip.arriveAt + shift, dineAt: null,
    legs: trip.legs.map((l, i) => (i < trip.leg ? l : { ...l, boardAt: l.boardAt + (i === trip.leg ? shift : Math.max(0, shift)) })) };
}

/** /live 的一筆（加上查的時間 at）→ 車到站的時刻；沒有資料回 null。 */
function liveTime(live) {
  if (!live) return null;
  if (live.status === "即將進站") return live.at;
  if (live.minutes != null) return live.at + live.minutes * MIN;
  return live.time ? near(live.time, live.at) : null;
}

/** /live 的一筆 → 接下來到上車站的每一班。 */
const coming = (live) => live?.arrivals?.length ? live.arrivals : live?.minutes != null || live?.status === "即將進站" ? [{ minutes: live.minutes ?? 0 }] : [];

/** 最早 ready 這個時刻能上車，搭得到哪一班 → { board, off, basis }；接不到回 null。strict：班表的車過了就是沒了（第一段），不然沒有即時資料時當作有下一班。 */
function catchBus(leg, live, ready, strict) {
  if (NO_BUS.includes(live?.status)) return null;
  const list = coming(live);
  for (const a of list) {
    const board = live.at + a.minutes * MIN;
    if (board >= ready) return { bus: live.bus ?? leg.bus, stop: live, plate: a.plate ?? null, board, off: a.to_minutes != null ? live.at + a.to_minutes * MIN : board + leg.ride * MIN, basis: "即時", wait: board - ready };
  }
  const known = list.length || live?.time;
  const planned = [live?.time ? near(live.time, live.at) : null, leg.boardAt].filter((t) => t != null && t >= ready);
  const board = planned.length ? Math.min(...planned) : !strict && !known ? ready : null;
  return board == null ? null : { bus: leg.bus, plate: null, board, off: board + leg.ride * MIN, basis: "班表", wait: board - ready };
}

/** 同一段路有好幾路車能搭：即時到站裡最早到的；都沒有才看原本那路（第一個）的班表。 */
function catchAny(leg, lives, ready, strict) {
  const list = [lives].flat();
  const now = list.map((live) => catchBus(leg, live, ready, strict)).filter((g) => g?.basis === "即時").sort((a, b) => a.off - b.off);
  return now[0] ?? catchBus(leg, list[0], ready, strict);
}

/** 等的是使用者選好的那班（晚個幾分也算）：等再久都不算出問題。 */
const chosen = (board, ms) => board != null && ms <= board + LATE_OK * MIN;

/** waitMax：轉乘最多等幾分鐘；next：已經說好要轉乘的那台車，接得到就不換。
 *  一段一段接下去：每班車的即時到站、到下車站的時間、走路，算出接不接得到和幾點抵達。first：第一段已經確定的 { board, off, basis }。 */
export function journey(legs, lastWalk, lives, start, first = null, waitMax = Infinity, next = null, waitFor = []) {
  const out = [];
  let t = start;
  for (const [i, leg] of legs.entries()) {
    const ready = t + leg.walk * MIN;
    const planned = i === 1 && next?.board >= ready ? [lives?.[i]].flat().map((live) => live?.bus === next.bus ? catchBus(leg, live, next.board, false) : null).find((g) => g?.plate === next.plate) : null;
    const got = i === 0 && first ? first : planned ?? catchAny(leg, lives?.[i], ready, i === 0);
    if (got && got.wait > waitMax * MIN && !chosen(waitFor[i], got.board)) return { legs: out, arrive: null, fail: `${hm(ready)} 到${leg.from}，下一班 ${got.bus} 要等 ${Math.round(got.wait / MIN)} 分`, basis: null };
    if (!got) {
      const gone = [lives?.[i]].flat()[0]?.status;
      return { legs: out, arrive: null, fail: NO_BUS.includes(gone) ? `${leg.bus} ${gone}` : `${hm(ready)} 才到${leg.from}，接不到 ${leg.bus}`, basis: null };
    }
    out.push(got);
    t = got.off;
  }
  return { legs: out, arrive: t + lastWalk * MIN, fail: null, basis: out.every((l) => l.basis === "即時") ? "即時" : "班表" };
}

/** 追蹤中的這一趟，從現在這一段開始接下去會怎樣；不在等車或坐車回 null。lives 從現在這一段開始。 */
export function outlook(trip, lives, now, distM = null) {
  const legs = trip.legs.slice(trip.leg), leg = legs[0], live = [lives?.[0]].flat()[0];
  let first;
  if (trip.stage === "ride") {
    const known = trip.plate && live?.ride_minutes != null;
    first = { board: trip.since, off: Math.max(now, known ? live.at + live.ride_minutes * MIN : trip.since + leg.ride * MIN), basis: known ? "即時" : "班表" };
  } else if (["leave", "wait"].includes(trip.stage)) {
    const bus = busAt(trip, live, now, distM);
    const a = live?.arrivals?.find((x) => x.to_minutes != null && live.at + x.minutes * MIN === bus.ms);
    first = { board: bus.ms, off: a ? live.at + a.to_minutes * MIN : bus.ms + leg.ride * MIN, basis: bus.basis };
  } else return null;
  return journey(legs, trip.lastWalk, lives, now, first, trip.waitMax ?? TRANSFER_WAIT, trip.next, legs.map((_, i) => trip.waitFor?.[trip.leg + i]));
}

/** 車上：記下要轉乘的那台車。它會比我先到轉乘點，就換成轉乘點其他接得到的，note 說明換成哪一班；沒有可以換的不動（status 會說要重新查）。 */
export function connect(trip, lives, now) {
  if (trip.stage !== "ride" || trip.leg + 1 >= trip.legs.length || !lives?.[1]) return trip;
  const old = trip.next, list = [lives[1]].flat();
  let known = old;
  if (old?.plate) {
    const live = list.find((l) => l?.bus === old.bus), seen = coming(live).find((a) => a.plate === old.plate);
    if (seen) known = { ...old, board: live.at + seen.minutes * MIN };
  }
  const go = outlook({ ...trip, next: known }, lives, now), got = go.legs[1];
  if (!got || got.basis !== "即時") return trip;
  const next = { bus: got.bus, plate: got.plate, board: got.board };
  const ready = go.legs[0].off + trip.legs[trip.leg + 1].walk * MIN;
  const missed = known && known.board < ready && (known.bus !== next.bus || known.plate !== next.plate);
  return { ...trip, next, note: missed ? `接不到 ${old.bus}，改搭 ${next.bus}，${hm(next.board)} 到${trip.legs[trip.leg + 1].from}` : trip.note ?? null };
}

/** 走到站牌還要幾分鐘：有定位照現在的位置算，沒有就照規劃的步行時間扣掉已經走的。 */
const walkLeft = (trip, now, distM = null) => distM != null ? distM / WALK_M_PER_MIN : Math.max(0, trip.legs[trip.leg].walk - (trip.stage === "wait" ? (now - trip.since) / MIN : 0));

/** 要搭的車幾點到：{ ms, basis }。 */
function busAt(trip, live, now, distM) {
  const { boardAt } = trip.legs[trip.leg];
  const ms = liveTime(live);
  const reachable = trip.stage === "wait" && ms - now >= walkLeft(trip, now, distM) * MIN;   // 人在站牌附近，早一班來了也能搭
  if (ms == null || (ms < boardAt - EARLIER_BUS * MIN && !reachable)) return { ms: boardAt, basis: "班表" };
  return { ms, basis: trip.demo ? "模擬" : live.minutes == null && live.time ? "班表" : "即時" };   // 還沒發車的只有班表時刻
}

function problemOf(trip, lives, now, bus, distM) {
  const live = lives[0];
  const wait = Math.round((bus.ms - now) / MIN - walkLeft(trip, now, distM));
  if (trip.stage === "wait" && trip.leg > 0 && wait > (trip.waitMax ?? TRANSFER_WAIT) && !chosen(trip.waitFor?.[trip.leg], bus.ms)) return { kind: "transfer", text: `下一班 ${trip.legs[trip.leg].bus} 要等 ${wait} 分` };
  const leg = trip.legs[trip.leg];
  if (live && NO_BUS.includes(live.status)) return { kind: "none", text: `${leg.bus} ${live.status}` };
  const need = walkLeft(trip, now, distM);
  const slack = bus.ms - now - Math.max(0, need - 1) * MIN;
  if (slack < (bus.basis === "班表" && need < 1 ? -MISSED_AFTER * MIN : 0)) {
    return { kind: "miss", text: need >= 1 ? `${leg.bus} ${bus.ms > now ? `${minutesLeft(bus.ms, now)} 分後到${leg.from}` : `${hm(bus.ms)} 就到${leg.from}了`}，走過去還要 ${Math.ceil(need)} 分，趕不上` : `${leg.bus} 應該已經開走了` };
  }
  const go = outlook(trip, lives, now, distM);
  if (go.fail) return { kind: "transfer", text: go.fail };
  const late = trip.dineAt > now && Math.round((go.arrive - trip.dineAt) / MIN);
  return late > LATE_OK ? { kind: "late", text: `照這班 ${leg.bus}，會比訂位晚 ${late} 分到` } : null;
}

/** 同一段路有好幾路車：等車時看最先來、走得到的那班；還沒出門時原本那班趕不上才換。回傳換好的 trip，和每一段只留那一路的 lives。 */
export function soonest(trip, lives, now, distM = null) {
  const cands = Array.isArray(lives) ? [lives[0]].flat() : [lives], rest = Array.isArray(lives) ? lives.slice(1) : [];
  if (trip.stage === "pick") return { trip, lives: [cands[0], ...rest] };   // 還沒選路線，沒有要搭的車
  const leg = trip.legs[trip.leg], ready = now + Math.max(0, walkLeft(trip, now, distM) - 1) * MIN;
  const open = trip.stage === "wait" || (trip.stage === "leave" && cands.length > 1 && !catchBus(leg, cands[0], ready, true));
  const got = open ? catchAny(leg, cands, ready, true) : null;
  if (got?.basis !== "即時" || got.bus === leg.bus) return { trip, lives: [cands[0], ...rest] };
  const next = swapBus(trip, { ...got.stop, bus: got.bus });
  return { trip: { ...next, legs: next.legs.map((l, i) => (i === trip.leg ? { ...l, boardAt: got.board } : l)) }, lives: [cands.find((c) => c?.bus === got.bus), ...rest] };
}

/** 路線摘要：走幾分、搭哪路車，一個接一個（車上就從這班車開始）。go：outlook 的結果；轉乘改搭別班時顯示改搭的車。 */
export function chips(trip, go = null) {
  const riding = trip.stage === "ride";
  return [...trip.legs.slice(trip.leg).flatMap((l, i) => [l.walk && !(riding && i === 0) && { walk: l.walk }, { bus: go?.legs?.[i]?.bus ?? l.bus }]), trip.lastWalk && { walk: trip.lastWalk }].filter(Boolean);
}

/** 即時到站和班表差幾分；差太多（不是同一班）或一樣就不說。 */
export function offBy(ms, plan) {
  const diff = Math.round((ms - plan) / MIN);
  return !diff || Math.abs(diff) > OFF_PLAN_MAX ? null : `${diff < 0 ? "早到" : "晚到"} ${Math.abs(diff)} 分`;
}

/** 畫面要顯示什麼、要不要提醒。distM：離 target(trip) 幾公尺（沒開定位是 null）。 */
export function status(trip, lives, now, distM = null) {
  ({ trip, lives } = soonest(trip, lives, now, distM));
  const live = lives[0];
  const leg = trip.legs[trip.leg];
  const out = (title, detail, alert = null, more = {}) => ({ title, detail, alert, problem: null, ...more });
  if (trip.stage === "pick") return out(`搜尋${trip.from?.label ?? "現在位置"}到${trip.home ? trip.item.name : "餐廳"}的路線`, "");
  if (trip.stage === "done") return out("已抵達目的地", "");
  if (trip.stage === "walk") return out(`走 ${trip.lastWalk} 分到${trip.item.name}`, trip.item.address || "");
  if (trip.stage === "ride") {
    const byPlate = trip.plate && live?.ride_minutes != null;   // 選了車牌：TDX 說那台車幾分後到下車站
    const left = byPlate ? live.at + live.ride_minutes * MIN - now : trip.since + leg.ride * MIN - now;
    const prev = live?.line?.stops.at(-2)?.minutes, at = live?.line?.at;   // 車開過目的地的前一站：下一站就要下車
    const past = byPlate && at != null && (at >= live.line.stops.length - 1 || (at === live.line.stops.length - 2 && prev != null && live.at + prev * MIN <= now));
    const onLine = byPlate && at != null;
    const soon = past || (distM != null && distM <= OFF_NEAR_M) || (!onLine && (byPlate || distM == null) && left <= OFF_SOON * MIN);
    const detail = byPlate ? `${trip.plate} 再 ${minutesLeft(left, 0)} 分到${leg.to}（即時）` : distM != null ? `離${leg.to}還有 ${distM < 1000 ? `${Math.round(distM / 50) * 50} 公尺` : `${(distM / 1000).toFixed(1)} 公里`}` : `照班表大約還有 ${minutesLeft(left, 0)} 分`;
    const go = outlook(trip, lives, now);
    if (go.fail && !soon) return out("轉乘會接不到", `${detail}；${go.fail}`, { key: `miss${trip.leg}-t`, text: go.fail }, { problem: { kind: "transfer", text: go.fail } });
    if (trip.note && !soon) return out(`在 ${leg.bus} 車上，到${leg.to}下車`, `${detail}；${trip.note}`, { key: `swap${trip.leg}`, text: trip.note });
    return out(soon ? `下一站下車：${leg.to}` : `在 ${leg.bus} 車上，到${leg.to}下車`, detail, soon ? { key: `off${trip.leg}`, text: `下一站${leg.to}，準備下車` } : null);
  }
  const bus = busAt(trip, live, now, distM);
  const problem = problemOf(trip, lives, now, bus, distM);
  const walk = Math.ceil(walkLeft(trip, now, distM));
  const more = { basis: bus.basis, busAt: bus.ms, problem };
  const detail = `${leg.bus}${leg.headsign ? ` 往${leg.headsign}` : ""}，${hm(bus.ms)} 到${leg.from}（${bus.basis}）`;
  if (problem) return out(problem.kind === "late" ? "會遲到" : problem.kind === "transfer" ? "轉乘會接不到" : problem.kind === "none" ? "這路車沒有了" : "趕不上這班車", problem.text, { key: `miss${trip.leg}-${leg.bus}-${problem.kind}`, text: problem.text }, more);
  const mins = minutesLeft(bus.ms, now);
  const title = mins < 1 ? `${leg.bus} 即將進站` : mins < 60 ? `${leg.bus} 再 ${mins} 分到${leg.from}` : `${leg.bus} ${hm(bus.ms)} 到${leg.from}`;
  if (trip.stage === "leave") {
    const spare = Math.floor((bus.ms - now) / MIN - walk - LEAVE_BUFFER);
    return out(title, detail, spare <= 0 ? { key: "leave", text: `${title}，走過去 ${walk} 分` } : null, more);
  }
  return out(title, detail, bus.ms - now <= BUS_SOON * MIN ? { key: `bus${trip.leg}`, text: `${leg.bus} 快到${leg.from}了` } : null, more);
}

const inMinutes = (m) => (m < 1 ? "進站中" : `${m} 分`);

/** 這班車從上車站到下車站的站序圖。names：站名（沒有即時資料時用）。at：車下一個要到第幾站（負的＝還差幾站到上車站，不知道是 null）。 */
export function stopLine(trip, live, names, now) {
  if (!["leave", "wait", "ride"].includes(trip.stage)) return null;
  const leg = trip.legs[trip.leg], riding = trip.stage === "ride";
  let { plate = null, at = null } = live?.line ?? {};
  let stops;
  if (live?.line) {
    const gone = Math.max(0, Math.floor((now - live.at) / MIN));
    stops = live.line.stops.map((s) => ({ name: s.name, when: s.minutes == null ? "" : inMinutes(s.minutes - gone) }));
  } else {
    const board = riding ? trip.since : busAt(trip, live, now).ms;
    if (!riding && (board < now - MISSED_AFTER * MIN || NO_BUS.includes(live?.status))) return null;   // 過去的班次不列
    const step = (leg.ride * MIN) / (names.length - 1);   // 沒有每站的時間，照班表的車程平均分
    const times = names.map((_, i) => board + i * step);
    const next = times.findIndex((t) => t > now);
    if (riding) at = next < 0 ? names.length - 1 : next;
    else if (trip.demo) at = Math.min(0, -Math.floor((board - now) / step));
    stops = times.map((t, i) => ({ name: names[i], when: riding && i < at ? "" : trip.demo ? inMinutes(minutesLeft(t, now)) : hm(t) }));
  }
  const last = stops.length - 1;
  return { plate, at, stops: stops.map((s, i) => ({ ...s, tag: i === 0 ? "上車" : i === last ? "下車" : null, passed: riding && at != null && i < at })) };
}

/** 兩點直線距離（公尺）。 */
export function meters(a, b) {
  const rad = Math.PI / 180;
  return Math.hypot((b.lng - a.lng) * Math.cos(((a.lat + b.lat) / 2) * rad), b.lat - a.lat) * rad * 6371000;
}

/** 現在要走去或坐去的地方：上車站，或車上時的下車站。 */
export const target = (trip) => trip.stage === "ride" ? trip.legs[trip.leg].off : ["leave", "wait"].includes(trip.stage) ? trip.legs[trip.leg].at : null;

// ---------------- 存在這台瀏覽器：一次只追一個目的地 ----------------
export function loadTrip(storage) {
  try {
    const trip = JSON.parse(storage.getItem("trip"));
    return trip?.legs?.length || trip?.free ? trip : null;
  } catch {
    return null;
  }
}

export function saveTrip(storage, trip) {
  try {
    if (trip) storage.setItem("trip", JSON.stringify(trip));
    else storage.removeItem("trip");
  } catch { /* 無痕模式存不了：關掉頁面就沒了 */ }
}

/** 現在要不要問 TDX（每分鐘 5 次的額度要省）。 */
export function needsLive(trip, now) {
  const leg = trip.legs[trip.leg];
  return trip.stage === "wait" || (trip.stage === "ride" && (Boolean(trip.plate) || trip.leg + 1 < trip.legs.length)) || (trip.stage === "leave" && now >= leg.boardAt - (leg.walk + POLL_BEFORE) * MIN);
}

/** 知識圖譜的一種直達搭法 → 和 TDX 路線同樣的格式。只有即時資料說有車才算數（direct）。 */
export function rideOption(r, now) {
  const at = hm(now);
  return { direct: true, start: at, arrive: at, sections: [{ type: "walk", minutes: r.walk_in },
    { type: "bus", bus: r.bus, headsign: r.toward ?? null, minutes: r.minutes, start: at, end: at, from: r.from, to: r.to, from_location: r.from_location, to_location: r.to_location },
    { type: "walk", minutes: r.walk, to_location: r.shop ?? null }] };
}

const rideKey = (o) => o.sections.filter((s) => s.type === "bus").map((s) => [s.bus, s.from]).join("|");

/** 每個搭法的第一段，加上同一站也能直達的其他公車（othersOf(段) 查知識圖譜）。多出來的標 direct：只有即時資料說有車才算數。 */
export function withDirect(options, othersOf) {
  const out = [...options], known = new Set(out.map(rideKey));
  for (const option of options) {
    const i = option.sections.findIndex((s) => s.type === "bus"), ride = option.sections[i];
    for (const o of ride ? othersOf(ride) : []) {
      const moved = o.to !== ride.to;
      const sections = option.sections.map((s, k) => k === i ? { ...s, bus: o.bus, headsign: o.toward ?? null, from: o.from ?? s.from, from_location: o.from_location ?? s.from_location, to: o.to, to_location: moved ? { lat: o.lat, lng: o.lng } : s.to_location }
        : k === i + 1 && moved && s.type !== "bus" ? { ...s, minutes: s.minutes + o.walk } : k === i - 1 ? { ...s, minutes: s.minutes + (o.walk_in ?? 0) } : s);
      const next = { ...option, sections, direct: true };
      if (!known.has(rideKey(next))) { known.add(rideKey(next)); out.push(next); }
    }
  }
  return out;
}

/** 現在出發的各種搭法→ 搭得到的排前面、早抵達的先；搭不到的也列，ok 是 false、why 是原因。
 *  lives：每個搭法、每一段公車的 /live 結果（null＝還在查）；只有一段時也可以直接給那一筆。start：從哪個時刻開始（車上是下車的時刻）。 */
export function alternatives(options, lives, now, dineAt, start = now) {
  return options.map((option, i) => {
    const trip = makeTrip({}, option, {}, { base: start, dineAt: null });
    if (!trip) return null;
    const live = [lives?.[i]].flat();
    if (option.direct) {
      const at = liveTime(live[0]);
      if (at == null) return null;
      trip.legs[0].boardAt = at;
    }
    const go = journey(trip.legs, trip.lastWalk, live, start, null, WAIT_MAX);
    const [{ bus, headsign, from, walk }] = trip.legs, base = { bus, headsign, from, walk, option };
    if (go.fail) return { ...base, ok: false, why: go.fail, when: !live[0] ? "…" : live[0].minutes == null && live[0].status || "趕不上", arrive: Infinity };
    const [first] = go.legs;
    return { ...base, ok: true, why: null, when: first.basis === "即時" ? inMinutes(minutesLeft(first.board, now)) : hm(first.board), board: first.board, arrive: go.arrive, basis: go.basis,
      legs: go.legs.map((l, k) => ({ ...l, bus: trip.legs[k].bus, from: trip.legs[k].from })), lateMin: dineAt ? Math.max(0, Math.round((go.arrive - dineAt) / MIN)) : 0 };
  }).filter(Boolean).sort((a, b) => b.ok - a.ok || a.arrive - b.arrive);
}

/** 到了轉乘站（下車在等下一段）：要從轉乘站重新查一次到目的地的班次 → 這次的代號；不用查或 done 已經查過回 null。 */
export function transferCheck(trip, done = null) {
  if (trip.stage !== "wait" || trip.leg === 0) return null;
  const key = `${trip.leg}|${trip.legs[trip.leg].from}|${trip.since}`;
  return key === done ? null : key;
}

/** 重新規劃時，原本的路線（從這一段開始，車上就從下一段）換成查路線的格式，和新查到的一起比；沒有要比的回 null。 */
export function keptOption(trip) {
  const legs = trip.legs.slice(trip.leg + (trip.stage === "ride" ? 1 : 0));
  if (!legs.length) return null;
  const sections = legs.flatMap((l) => [{ type: "walk", minutes: l.walk },
    { type: "bus", bus: l.bus, headsign: l.headsign, minutes: l.ride, start: hm(l.boardAt), end: hm(l.boardAt + l.ride * MIN), from: l.from, to: l.to, from_location: l.at, to_location: l.off }]);
  return { kept: true, start: hm(legs[0].boardAt - legs[0].walk * MIN), arrive: hm(trip.arriveAt), sections: [...sections, { type: "walk", minutes: trip.lastWalk, to_location: trip.shopAt }] };
}

/** 搭得到的路線裡選一條：多轉一次車當成晚 TRANSFER_COST 分到，算起來一樣就留原本的路線（keptOption）。 */
export function bestRoute(alts) {
  const cost = (a) => a.arrive + (a.option.sections.filter((x) => x.type === "bus").length - 1) * TRANSFER_COST * MIN;
  return alts.filter((a) => a.ok).sort((a, b) => cost(a) - cost(b) || Boolean(b.option.kept) - Boolean(a.option.kept))[0];
}

// ---------------- Demo：模擬時間 ----------------
/** 模擬的即時到站：車照班表時間來。 */
export function simLive(trip, now) {
  if (!needsLive(trip, now)) return null;
  const minutes = (trip.legs[trip.leg].boardAt - now) / MIN;
  return { minutes: minutes >= 1 ? Math.floor(minutes) : null, status: minutes >= 1 ? null : "即將進站", time: null, at: minutes >= 1 ? trip.legs[trip.leg].boardAt - Math.floor(minutes) * MIN : now };
}

/** 模擬的人：提醒後自動出門、上車、下車、走到目的地。 */
export function demoStep(trip, now) {
  const leg = trip.legs[trip.leg];
  if (trip.stage === "leave" && now >= leg.boardAt - (leg.walk + 1) * MIN) return advance(trip, "left", now);
  if (trip.stage === "wait" && now >= leg.boardAt) return advance(trip, "boarded", now);
  if (trip.stage === "ride" && now >= trip.since + leg.ride * MIN) return advance(trip, "alighted", now);
  if (trip.stage === "walk" && now >= trip.since + trip.lastWalk * MIN) return advance(trip, "arrived", now);
  return trip;
}

/** 要問 /live 的公車（分組）→ 不重複的清單 asks（最多 max 條），和把結果分回各組的 spread。沒問到的那組是空的。 */
export function askOnce(groups, max) {
  const all = groups.flat().map((x) => JSON.stringify(x)), keys = [...new Set(all)].slice(0, max);
  return { asks: keys.map((k) => JSON.parse(k)),
    spread: (results) => groups.map((g) => g.map((x) => results[keys.indexOf(JSON.stringify(x))]).filter((x) => x !== undefined)) };
}

/** 從現在出發查路線用的時間。取 2 分鐘後，因為 TDX 不收過去的時間；營業時間也用這個時間查。 */
export function recheckTimes(now = new Date()) {
  const t = new Date(now.getTime() + 2 * MIN), pad = (n) => String(n).padStart(2, "0");
  const leave_at = `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}T${hm(t.getTime())}`;
  return { dine_at: leave_at, leave_at };
}
