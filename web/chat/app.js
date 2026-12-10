// 臺中餐廳＋公車推薦介面。整個畫面是一個和 AI 的對話窗（結果也在對話裡）：一句話 → 解析 → 追問 → 確認條件 → agent 推薦（D021）。
// 畫面上的文字一律用 textContent 放入（el() 不吃 HTML 字串），後端或影片內容不會被當成 HTML。
import { addBase } from "../shared/map.js";
import { agentNote, boardingNote, budgetChoices, chatTarget, exampleSentences, firstBus, homeHeader, liveRows, mapUrl, nowQuery, resultMessage, routeLine, routeSteps, slackNotes, timetableRows, traceLines, waitText } from "./chat.js";
import { ApiError, DEFAULT_API, answerAgent, fetchExamples, fetchWeather, liveArrivals, parseRequest, pingServer, recheckShop, runAgent, waitForServer } from "../shared/backend.js";
import { modeText, uiConfig } from "../shared/config.js";
import { $, el, note, store } from "../shared/dom.js";
import { followUp, withSuggestions } from "../shared/mock_parse.js";
import { ORIGIN_CHOICES, PRESETS, DEFAULT_ORIGIN, matchPlace, searchPlaces } from "../shared/places.js";
import { addHistory, addLink, addTags, linkKind, loadPrefs, removeLink, prefMarks, prefsSummary, savePrefs, toggleFavorite } from "./prefs.js";
import { addSaved, dayLabel, loadSaved, recheckTimes, removeSaved, toPlan, toSaved } from "./saved.js";
import { loadTrip, makeTrip, saveTrip } from "../track/track.js";
// 地點搜尋（OpenStreetMap）：地標、路名找得到；臺中門牌資料少，查不到門牌時退而給路段位置（標示出來）。

// ---------------- 聊天框 ----------------
let examples = [];  // 右邊範例的句子；送出範例一定是新需求，就算上一題還沒答完
let request = "";   // 使用者這次的需求原句
let parsed = null;
let firstParse = null; // AI 對原句的解析；之後的追問回答由程式補上（followUp），不再呼叫 AI
let answers = [];   // 回答追問的句子（接在原句後面，由程式解析）
let agentAsking = null; // agent 正在問的那一輪回應（/agent 的 asking）
let busy = false;

/** 在聊天框加一則訊息；who 是 "me" 或 "agent"。 */
function say(who, ...children) {
  const bubble = el("div", { class: `bubble ${who}` }, ...children.filter(Boolean));
  $("chat").append(bubble);
  $("chat").scrollTop = $("chat").scrollHeight;
  return bubble;
}

/** 訊息裡的按鈕；按過一次整組就停用，避免重複送。 */
function choices(labels, onPick) {
  const row = el("div", { class: "choices" });
  labels.forEach((label, i) => {
    const btn = el("button", { type: "button" }, label);
    btn.onclick = () => {
      if (busy) return;
      row.querySelectorAll("button").forEach((b) => (b.disabled = true));
      onPick(label, i);
    };
    row.append(btn);
  });
  return row;
}

function setBusy(on) {
  busy = on;
  $("sendBtn").disabled = on;
}

function greet() {
  $("chat").replaceChildren();
  say("agent", "嗨！告訴我幾點吃（訂位時間）、跟誰吃、預算多少，我幫你找搭公車到得了的餐廳。");
}

/** 首頁：一打開就顯示目前時間與氣溫；按「幫我找一間」才用「現在出發」的條件查（省 Gemini／TDX 額度，假設都標明）。 */
async function home() {
  const now = new Date();
  const head = say("agent", el("strong", {}, homeHeader(now, null)));
  const weather = await fetchWeather(origin.point);
  if (cfg.mock) return head.replaceChildren(el("strong", {}, homeHeader(now, weather)), el("div", {}, "這是 Demo 模式，點右邊的範例就能看推薦結果。"));
  const q = nowQuery(new Date(), weather, prefs.budget);
  head.replaceChildren(el("strong", {}, homeHeader(now, weather)),
    el("div", {}, `${q.why}，要我找一間等等就能去吃的嗎？`),
    el("div", { class: "meta" }, `只推每人 ${q.budget} 元以下；現在就從「${origin.label}」出發；也可以直接告訴我你想吃什麼。`),
    choices(["幫我找一間"], () => {
      const fresh = nowQuery(new Date(), weather, prefs.budget);   // 按下時才算出發時間
      say("me", "幫我找一間");
      applyParsed(fresh);
      refresh();
      submit();
    }));
}

/** 解析結果填入表單。句子沒說清楚的欄位清空，不留上一次的值，也不套預設。 */
let leaveAt = null; // 「幫我找一間」：現在就出發，沒有訂位時間；改了日期或時間就不算
let capOnly = false; // 「幫我找一間」：預算只當上限；自己改了預算就不算

function applyParsed(req) {
  $("context").value = req.context || "";
  $("amount").value = req.budget ?? "";
  $("unit").value = req.budget === null ? "none" : "per_person"; // null＝不限預算；金額後端已換算成每人
  const [day, time] = (req.dine_at || "T").split("T");
  $("day").value = day;
  $("time").value = time.slice(0, 5);
  leaveAt = req.leave_at || null;
  capOnly = Boolean(req.cap_only);
  $("mealGiven").checked = "meal_min" in req;
  if ("meal_min" in req) $("meal").value = req.meal_min;
}

const sentText = () => [request, ...answers].join("\n");

/** 訊息裡有寫出發地就以訊息為主（D021），對得到常用地點就直接換過去，不再問一次。 */
function useMentionedOrigin(text) {
  const name = matchPlace(text);
  if (!name) return { matched: false };
  setOrigin(PRESETS[name], name);
  return { matched: true, name };
}

/** 解析還在追問、而使用者還沒在表單自己補上的那一題。 */
function pendingQuestion() {
  const filled = {
    context: $("context").value.trim(),
    budget: $("amount").value || $("unit").value === "none",
    people: $("amount").value,
    dine_at: $("day").value && $("time").value,
  };
  return parsed?.questions.find((q) => !filled[q.field]) || null;
}

/** 原句交給 AI 解析一次；追問的回答由程式解析，保留 AI 已解析的欄位（D021）。 */
async function runParse() {
  await ensureAwake();
  const ask = !(firstParse && answers.length);
  setBusy(true);
  const thinking = say("agent", waiting("正在理解你的需求"));
  try {
    parsed = ask ? withSuggestions(await parseRequest(sentText(), { baseUrl: cfg.apiBase }), request)
      : followUp(firstParse, sentText(), firstParse.recorded_at ? new Date(firstParse.recorded_at) : new Date()); // 重播：「明天」從錄音那天算
    if (parsed.blocked) return askAnother(thinking);
    if (ask) firstParse = parsed;
    applyParsed(parsed.request);
    if (ask && parsed.replayed && !parsed.origin_text) {   // 重播：沒說出發地的，用錄音時的出發地才對得到
      setOrigin(PRESETS[DEFAULT_ORIGIN], DEFAULT_ORIGIN);
    }
    const place = useMentionedOrigin(parsed.origin_text);
    const notes = parsed.notes.filter((x) => !x.startsWith("你提到從"));
    if (parsed.origin_text && !place.matched) {
      notes.push(`你提到從「${parsed.origin_text}」出發，這不是常用地點，我在下方「搜尋地點」幫你查了，請選一個；沒選前先用「${origin.label}」`);
      $("address").value = parsed.origin_text;
      $("formBox").open = true;
      searchAddress();
    }
    if (ask && parsed.replayed) notes.unshift("這是錄下的 AI 解析（重播）");
    const who = parsed.tags?.companions?.length ? `｜和${parsed.tags.companions.join("、")}` : "";
    thinking.replaceChildren(...[`我理解的是：${summaryText(readQuery())}${who}`,
      place.matched && el("div", { class: "meta" }, `出發地照你說的：${place.name}`),
      ...notes.map((n) => el("div", { class: "meta" }, `${n}`))].filter(Boolean));
    askNext();
  } catch (e) {
    if (!(e instanceof ApiError)) throw e;
    parsed = null;
    thinking.replaceChildren(`${e.message}。可以換個說法，或直接填下面的「修改條件」。`);
    $("formBox").open = true;
  } finally {
    setBusy(false);
    refresh();
  }
}

/** 需求太奇怪：理解時就擋下，不往下推薦；原句放回輸入框讓使用者改，下一則當成新需求。 */
function askAnother(bubble) {
  applyParsed(parsed.request);
  bubble.replaceChildren(parsed.blocked,
    el("div", { class: "meta" }, "我把原句放回輸入框了，改好再送出。"),
    ...(parsed.replayed ? [el("div", { class: "meta" }, "這是錄下的 AI 解析（重播）")] : []));
  parsed = firstParse = null;
  $("sentence").value = request;
  $("sentence").focus();
}

/** 解析後：還缺就追問，齊了就問要不要開始推薦。 */
function askNext() {
  const q = pendingQuestion();
  if (q) {
    // 預測答案在第一次 AI 解析時一起給（缺的由程式補）；之後由程式逐一確認，按「是」才採用（D007）
    const budget = budgetChoices(q, cfg.mock ? {} : prefs);   // 重播時不套用偏好，否則請求和錄音對不上
    if (budget) {
      return say("agent", `你沒說預算，要怎麼抓？`, choices(budget.map(([label]) => label), (_, i) => (budget[i][1] ? sendText(budget[i][1]) : askOwnAnswer())));
    }
    const guess = q.suggestion;
    if (!guess) return say("agent", `${q.question}`);
    say("agent", `${q.question}`, el("div", { class: "suggest" }, `我先建議：「${guess}」，可以嗎？`),
      choices(["是", "否，我自己輸入"], (_, i) => (i === 0 ? sendText(guess) : askOwnAnswer())));
    return;
  }
  say("agent", `條件齊了，出發地是「${origin.label}」（可以在下方「條件與出發地」換）。要開始找嗎？`,
    choices(["開始推薦"], () => submit()));
}

function askOwnAnswer() {
  say("agent", "好，請直接在下面輸入你的答案。");
  $("sentence").focus();
}

/** 聊天框送出：依目前狀態交給 agent、當成追問的回答，或當成新需求。 */
function sendText(text) {
  if (!text || busy) return;
  say("me", text);
  const target = examples.includes(text) ? "new" : chatTarget({ agentAsking: Boolean(agentAsking), pendingQuestion: Boolean(pendingQuestion()) });
  if (target === "agent") return replyAgent(text, null);
  if (target === "new") {
    agentAsking = null;
    request = text;
    answers = [];
    parsed = firstParse = null;
  } else {
    answers.push(text);
  }
  runParse();
}

function send() {
  const text = $("sentence").value.trim();
  if (!text || busy) return;
  $("sentence").value = "";
  sendText(text);
}

// ---------------- 表單 ----------------
function readQuery() {
  const num = (id, fallback) => Number($(id).value) || fallback;
  const day = $("day").value, time = $("time").value;
  const group = $("unit").value === "group";
  return {
    context: $("context").value.trim(),
    dine_at: day && time ? `${day}T${time.slice(0, 5)}` : null,
    budget: { amount: Number($("amount").value) || null, unit: $("unit").value, ...(group ? { party_size: num("party", 1) } : {}) },
    walk_max_min: num("walk", 10),
    meal_min: $("mealGiven").checked ? num("meal", 90) : null,
    origin: { lat: origin.point[0], lng: origin.point[1] },
    ...(leaveAt && { leave_at: leaveAt }),
    ...(capOnly && { cap_only: true }),
  };
}

function missingFields(q) {
  return [!q.context && "用餐情境", q.budget.unit !== "none" && !(q.budget.amount > 0) && "預算", !q.dine_at && "訂位時間"].filter(Boolean);
}

function summaryText(q) {
  const budget = q.budget.unit === "none" ? "不限預算" : q.budget.amount ? `${q.budget.unit === "group" ? "整團" : "每人"} ${q.budget.amount} 元` : "預算未填";
  const at = q.leave_at || q.dine_at;
  const when = at ? `${at.slice(5, 10).replace("-", "/")} ${at.slice(11)} ${q.leave_at ? "出發" : "用餐"}` : "訂位時間未填";
  const meal = q.meal_min ? `｜用餐 ${q.meal_min} 分` : "";
  return `${q.context || "情境未填"}｜${budget}｜${when}${meal}`;
}

const settings = () => ({
  source: "api",
  baseUrl: cfg.apiBase || DEFAULT_API,
  offline: false,
});

let shownInputs = null; // 目前畫面上的結果是用哪組輸入查的
const signature = () => JSON.stringify([readQuery(), settings()]);

/** 任何輸入改變後重畫跟它有關的部分。 */
function refresh() {
  const group = $("unit").value === "group";
  for (const b of $("unitChips").children) b.setAttribute("aria-pressed", String(b.dataset.unit === $("unit").value));
  $("partyRow").hidden = $("partyHint").hidden = !group;
  $("meal").disabled = !$("mealGiven").checked;
  $("parseHint").hidden = !cfg.mock;
  $("summary").textContent = summaryText(readQuery());
}

// ---------------- 出發地 ----------------
const origin = { point: PRESETS[DEFAULT_ORIGIN], label: DEFAULT_ORIGIN };
let map = null;
let marker = null;

function setOrigin(point, label, { recenter = true } = {}) {
  origin.point = point.map((v) => Math.round(v * 1e5) / 1e5);
  origin.label = label;
  $("originText").replaceChildren(`${label}　${origin.point.join(", ")}`);
  renderOriginChips();
  if (map) {
    marker.setLatLng(origin.point);
    if (recenter) map.setView(origin.point, map.getZoom());
  }
  refresh();
}

/** 出發地選項（膠囊按鈕）；目前選到的那個標成按下。 */
function renderOriginChips() {
  $("originChips").replaceChildren(...ORIGIN_CHOICES.map(({ label, place }) => {
    const current = place ? origin.label.startsWith(place) : origin.label === "目前位置";
    const btn = el("button", { type: "button", class: "chip", "aria-pressed": String(current) },
      place ? label : `${label}`);
    btn.onclick = () => {
      if (!place) return locate();
      setOrigin(PRESETS[place], place);
    };
    return btn;
  }));
}

/** 瀏覽器定位。只在 https 或 localhost 能用。 */
function locate() {
  const fail = (why) => ($("locateMsg").textContent = `${why}，請改選其他地點`);
  if (!navigator.geolocation) return fail("這個瀏覽器不支援定位");
  $("locateMsg").textContent = "定位中…";
  navigator.geolocation.getCurrentPosition(
    (p) => {
      $("locateMsg").textContent = "";
      setOrigin([p.coords.latitude, p.coords.longitude], "目前位置");
    },
    (e) => fail(e.code === e.PERMISSION_DENIED ? "你拒絕了定位權限" : "抓不到位置"),
    { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 },
  );
}

/** 地址／地標搜尋：只在按下按鈕或 Enter 時查（服務規範禁止邊打邊查），由使用者選結果。 */
async function searchAddress() {
  const text = $("address").value.trim();
  if (!text || $("searchBtn").disabled) return;
  const out = $("places");
  $("searchBtn").disabled = true;
  out.replaceChildren(el("span", { class: "meta" }, "搜尋中…"));
  try {
    const { places, approximate, used } = await searchPlaces(text);
    if (!places.length) {
      out.replaceChildren(note("找不到這個地點。可以改打地標或路名，或在地圖上點選。", "warn"));
      return;
    }
    out.replaceChildren(
      ...(approximate ? [note(`找不到完整地址，以下是「${used}」的位置（不是門牌位置），選完可在地圖上微調。`, "warn")] : []),
      ...places.map((p) => {
        const button = el("button", { type: "button", class: "place" },
          el("strong", {}, p.name), " ", el("span", { class: "meta" }, p.detail));
        button.onclick = () => {
          setOrigin([p.lat, p.lng], approximate ? `${p.name}（路段位置）` : p.name);
          out.replaceChildren();
        };
        return button;
      }));
  } catch (e) {
    out.replaceChildren(note(`地址查詢失敗：${e.message}。請改用地圖或常用地點。`, "error"));
  } finally {
    $("searchBtn").disabled = false;
  }
}

function createMap() {
  if (!window.L) {
    $("map").textContent = "地圖載入失敗（需要網路連線），請改用常用地點或定位。";
    return;
  }
  map = L.map("map", { maxZoom: 19 }).setView(origin.point, 15);
  addBase(map);
  L.control.scale().addTo(map);
  marker = L.marker(origin.point, { title: "出發地" }).addTo(map);
  map.on("click", (e) => {
    setOrigin([e.latlng.lat, e.latlng.lng], "地圖選取", { recenter: false }); // 保留使用者的視角
  });

  const control = L.control({ position: "topright" });
  control.onAdd = () => {
    const button = el("button", { type: "button", class: "map-btn", title: "全螢幕" }, "全螢幕");
    L.DomEvent.disableClickPropagation(button);
    button.onclick = () => (document.fullscreenElement ? document.exitFullscreen() : $("map").requestFullscreen());
    return button;
  };
  control.addTo(map);
  // 進入與離開全螢幕時都把地圖中心移到出發地標記
  document.addEventListener("fullscreenchange", () =>
    setTimeout(() => {
      map.invalidateSize();
      map.setView(marker.getLatLng(), map.getZoom(), { animate: false });
    }, 200));
}

function toggleMap() {
  if (!$("mapBox").open) return;
  if (!map) createMap();
  if (map) {
    map.invalidateSize(); // 收合時地圖量不到大小
    map.setView(origin.point, map.getZoom());
  }
}

// ---------------- 右欄：結果 ----------------
function badge(check) {
  const cls = check.skipped ? "skip" : ["T", "F"].includes(check.state) ? check.state : "U";
  return el("span", { class: `badge ${cls}` }, check.skipped ? `${check.label} 未查` : check.label);
}

/** 推薦卡的路程：預設收起來只留一行摘要，點了才展開時間軸。 */
function foldedRoute(route, from) {
  if (!route) return el("p", { class: "meta" }, "未取得公車方案");
  return el("details", { class: "route" }, el("summary", { class: "meta" }, routeSummary(route)), stepsView(route, from));
}

function routeView(route, from) {
  return el("div", {}, stepsView(route, from), el("p", { class: "meta" }, routeSummary(route)));
}

function routeSummary(route) {
  const leave = route.leave ? `，${route.leave} 吃完離店` : "";
  const fare = route.fare != null ? `票價 ${route.fare} 元` : "票價未知";
  return `${routeLine(route)}${leave}・${route.transfers} 次轉乘・${fare}・全程 ${route.travel_min} 分`;
}

function stepsView(route, from) {
  return el("ol", { class: "steps" }, routeSteps(route, from?.replace("（預設）", "")).map((st) => el("li", { class: st.end ? "end" : st.bus ? "ride" : "" },
      el("div", { class: "meta" }, st.time), st.bus && el("span", { class: "rt" }, st.bus), st.bus ? ` ${st.label}` : st.label)));
}

/** 推薦時刻表：一眼比較各家幾點上車、幾點到、多少錢；點哪一列，下面就換成那一間。 */
function timetable(items, plan, saved) {
  const cards = items.map((item, i) => el("div", {}, itemCard(item, { rank: i + 1, plan, saved })));
  const picks = [];
  const rows = timetableRows(items).map((r, i) => {
    const pick = el("button", { type: "button", class: "pick" }, r.name);
    picks.push(pick);
    const row = el("tr", {},
      el("td", { class: "rank" }, String(r.rank)),
      el("td", {}, pick, el("div", { class: "meta" }, r.sub)),
      el("td", {}, r.buses.length ? r.buses.map((b) => el("span", { class: "rt" }, b)) : "—"),
      el("td", {}, r.board),
      el("td", { class: "arrive" }, r.arrive),
      el("td", {}, r.price));
    row.onclick = () => select(i);   // 店名按鈕的點擊（含鍵盤）也會冒泡到這裡
    return row;
  });
  const select = (i) => {
    rows.forEach((row, k) => row.classList.toggle("selected", k === i));
    picks.forEach((b, k) => b.setAttribute("aria-pressed", String(k === i)));
    cards.forEach((c, k) => (c.hidden = k !== i));
  };
  select(0);
  return [el("div", { class: "table-wrap" }, el("table", { class: "timetable" },
    el("thead", {}, el("tr", {}, ["#", "餐廳", "路線", "上車", "抵達", "每人"].map((h) => el("th", { scope: "col" }, h)))),
    el("tbody", {}, rows))), ...cards];
}

/** 一則心得：上面一排情境標籤，下面一個對話框。 */
function reviewView(review, negative = false) {
  const tags = [review.aspect, ...review.tags].filter(Boolean);
  // 預設收起，點標籤那一排展開
  return el("details", { class: `review${negative ? " neg" : ""}` },
    el("summary", { class: "review-tags" }, (tags.length ? tags : ["心得"]).map((t) => el("span", { class: "review-tag" }, t))),
    el("div", { class: "review-bubble" }, review.text),
    review.original && el("details", { class: "review-original" }, el("summary", {}, "看原文"), el("p", { class: "meta" }, review.original)));
}

function evidenceView(item) {
  if (!item.evidence) return el("p", { class: "meta" }, "沒有評論依據");
  const counter = item.counter_evidence.length > 0 && el("details", {},
    el("summary", {}, `反證（${item.counter_evidence.length}）`),
    item.counter_evidence.map((c) => reviewView(c, true)));
  return el("div", {}, reviewView(item.evidence), counter);
}

function sourceView(source, i) {
  // 只允許 http(s) 連結，避免 javascript: 之類的網址
  const url = /^https?:\/\//.test(source.video || "") ? source.video : null;
  return el("div", { class: "src" },
    url ? el("a", { href: url, target: "_blank", rel: "noopener noreferrer" }, `▶ 看原影片 ${i + 1}`) : `影片 ${i + 1} · `,
    el("span", { class: "meta" }, `${source.transcript_source || "來源未標示"} · ${source.published_at || "發布時間未知"}`));
}

/** 店名：點了在新分頁開 Google 地圖。 */
const shopLink = (item) => el("a", { class: "shop-link", href: mapUrl(item), target: "_blank", rel: "noopener noreferrer", title: "在 Google 地圖開啟" }, item.name);

function itemCard(item, { rank, plan, saved } = {}) {
  const rt = item.route;
  return el("article", { class: "card" },
    el("div", { class: "card-head" },
      el("div", {},
        el("h3", {}, rank && `${rank}　`, shopLink(item),
          item.style && el("span", { class: `style-tag${item.style === "大膽" ? " bold" : ""}` }, item.style === "大膽" ? "大膽嘗試" : "保守選擇")),
        item.address && el("p", { class: "meta" }, item.address)),
      favButton(item),
      el("div", { class: "level meta" }, "情境符合度", el("br"), el("strong", {}, item.level))),
    marksView(item),
    item.explanation && el("p", {}, item.explanation),
    evidenceView(item),
    foldedRoute(rt, plan?.originLabel ?? origin.label),
    boardingNote(item) && note(boardingNote(item)),
    slackNotes(item.checks).map((n) => note(n)),
    item.sources.map(sourceView),
    // 有未知項時，警示框已經把原因講完；再放「看原因」會重複同一件事
    item.unknowns.length
      ? item.unknowns.map((u) => note(`未知：${u}`, "warn"))
      : el("details", {}, el("summary", {}, "看原因"),
        item.checks.map((c) => el("p", {}, badge(c), ` ${c.reason}`))),
    plan && trackButton(item, rt, plan),
    saved && recheckView(item, plan));
}

/** 選這家：存成要追蹤的行程，開追蹤頁。一次只追一個目的地，換一家要再按一次確認。base：路線時刻是哪一天（預設訂位那天）。 */
function trackButton(item, route, plan, base) {
  const trip = () => {
    const made = makeTrip(item, route, plan, { demo: cfg.mock, ...(base && { base }) });
    return made && { ...made, picked: Boolean(base) };   // 從「查即時交通」選的：已經選好車了
  };
  if (!trip()) return null;
  const btn = el("button", { type: "button", class: "track-btn" }, "選這家，開始追蹤公車");
  btn.onclick = () => {
    const old = loadTrip(localStorage);
    if (old && old.stage !== "done" && old.item.id !== item.id && !btn.dataset.sure) {
      btn.dataset.sure = "1";
      btn.textContent = `正在追蹤「${old.item.name}」，再按一次改追這家`;
      return;
    }
    saveTrip(localStorage, trip());
    if (!window.open("track/", "track")) location.href = "track/";   // 同名視窗：不會越開越多；被擋就同一頁開
    delete btn.dataset.sure;
    btn.textContent = "選這家，開始追蹤公車";
  };
  return btn;
}

const LIVE_EVERY_MS = 60000;
const LIVE_TIMES = 15;    // 自動更新 15 次（約 15 分鐘）就停，省 TDX 額度
let liveBoard = null;     // 正在更新的看板；同時只更新一個，按別家的就換成那家

/** 儲存的推薦才有：「查即時交通」按鈕 → 列出所有搭得到的公車與即時到站，每分鐘更新。 */
function recheckView(item, plan) {
  const slot = el("div", { "aria-live": "polite" });
  const btn = el("button", { type: "button", class: "recheck-btn" }, "查即時交通");
  btn.onclick = async () => {
    const when = recheckTimes();
    const { baseUrl, offline } = settings();
    if (cfg.mock) return slot.replaceChildren(note("mock 模式不能查即時交通（改 .env 的 MOCK=false）。", "warn"));
    btn.disabled = true;
    liveBoard = null;
    slot.replaceChildren(waiting("正在找搭得到的公車"));
    try {
      const r = await recheckShop(item, plan, when, { baseUrl, offline });
      const warnings = r.warnings.map((w) => note(w, "warn"));
      if (!r.options.length) return slot.replaceChildren(...warnings);
      const board = el("div", {});
      slot.replaceChildren(...warnings, board);
      await runLive(board, r.options, baseUrl, plan.originLabel, (option) => trackButton(item, option, plan, Date.now()));
    } catch (e) {
      slot.replaceChildren(note(`查不到：${e.message}`, "warn"));
      if (!(e instanceof ApiError)) console.error(e);
    } finally {
      btn.disabled = false;
    }
  };
  return el("div", { class: "recheck" }, btn, slot);
}

/** 更新看板：第一次查完就返回，之後每分鐘自動更新，到次數、換別家或畫面不見就停。 */
async function runLive(board, options, baseUrl, from, track) {
  liveBoard = board;
  const draw = (live, message) => {
    const opened = new Set([...board.querySelectorAll("details[open]")].map((d) => d.dataset.bus));
    board.replaceChildren(el("p", { class: "meta" }, message),
      el("ul", { class: "live" }, liveRows(options, live).map((r) => el("li", {},
        el("span", { class: "live-when" }, r.when),
        el("div", { class: "live-main" },
          el("div", {}, el("span", { class: "rt" }, r.bus), r.headsign && el("span", { class: "meta" }, `往${r.headsign}`)),
          el("strong", {}, r.stop),
          el("div", { class: "meta" }, r.detail),
          el("details", { "data-bus": r.bus + r.stop, open: opened.has(r.bus + r.stop) ? "" : null },
            el("summary", {}, "現在出發的路程"), routeView(r.option, from), track(r.option)))))));
  };
  const update = async (n) => {
    const { updated, buses } = await liveArrivals(options.map(firstBus), { baseUrl });
    const more = n < LIVE_TIMES;
    if (liveBoard !== board) return;
    draw(buses, `現在的即時到站（${updated} 更新，${more ? "每分鐘自動更新" : "已停止，要繼續請再按一次"}）`);
    if (more) setTimeout(() => next(n + 1), LIVE_EVERY_MS);
  };
  const next = (n) => {
    if (liveBoard !== board || !board.isConnected) return;
    if (document.hidden) return setTimeout(() => next(n), LIVE_EVERY_MS); // 分頁在背景時不查
    update(n).catch((e) => liveBoard === board && board.prepend(note(`更新失敗：${e.message}`, "warn")));
  };
  draw(null, "正在查即時到站…");
  await update(1);
}

function rejectedCard(item) {
  // 被淘汰的店，其餘項目多半只是沒必要再查；不當成「不確定」顯示
  const skipped = item.checks.filter((c) => c.skipped).map((c) => c.label);
  return el("article", { class: "card" },
    el("p", {}, el("strong", {}, shopLink(item))),
    item.checks.filter((c) => c.state === "F").map((c) => el("p", {}, badge(c), ` ${c.reason}`)),
    skipped.length > 0 && el("p", { class: "meta" }, `未查：${skipped.join("、")}（已有條件不符，不再查詢）`));
}

/** 右欄分頁（D021）：推薦／暫定／排除／Agent 過程。 */
function tabs(pages, initial) {
  const bodies = pages.map((pg) => el("div", { class: "tab-body" }, pg.body));
  const buttons = pages.map((pg, i) => el("button", { type: "button", class: "tab", role: "tab" }, pg.label));
  const select = (i) => {
    buttons.forEach((btn, j) => btn.setAttribute("aria-selected", String(i === j)));
    bodies.forEach((body, j) => (body.hidden = i !== j));
  };
  buttons.forEach((btn, i) => (btn.onclick = () => select(i)));
  select(initial);
  return el("div", {}, el("div", { class: "tabs", role: "tablist" }, buttons), bodies);
}

function traceView(trace) {
  if (!trace.length) return el("p", { class: "meta" }, "還沒有步驟");
  return el("ol", { class: "trace" }, traceLines(trace).map((l) =>
    el("li", { class: l.blocked ? "blocked" : "" }, el("strong", {}, l.title), ` ${l.detail}`)));
}

/** plan：用餐計畫（追蹤公車要用）。saved：儲存的推薦，卡片多「查即時交通」，沒有 Agent 過程。 */
function resultView(res, trace, plan, saved = false) {
  const top = [
    ...res.notes.filter((n) => n !== res.empty_reason).map((n) => note(`${n}`)),   // 找不到店的原因已經寫在上面那句
    res.derived && el("p", { class: "meta" }, `（開發提醒：此為推導樣本，非實測。${res.derived}）`),
  ];
  const { recommended: rec, uncertain: unc, rejected: rej } = res.groups;
  const empty = res.status === "no_candidates" && el("p", { class: "meta" }, "沒有");
  return [
    ...top,
    tabs([
      { label: `推薦 ${rec.length}`, body: empty || (!rec.length
        ? note("沒有全部條件通過的餐廳，系統不會自行放寬條件。", "warn")
        : [
          personalNote(rec),
          ...timetable(rec, plan, saved),
        ]) },
      { label: `暫定 ${unc.length}`, body: unc.length ? unc.map((item) => itemCard(item, { plan, saved })) : el("p", { class: "meta" }, "沒有") },
      { label: `排除 ${rej.length}`, body: rej.length ? rej.map(rejectedCard) : el("p", { class: "meta" }, "沒有") },
      !saved && { label: `Agent 過程 ${trace.length}`, body: traceView(trace) },
    ].filter(Boolean), !rec.length && unc.length ? 1 : 0),
  ];
}

// 查詢結果放在對話裡的一則 AI 訊息；同一輪查詢（含 agent 提問前後）各自一則
let resultBubble = null;
function show(...nodes) {
  if (!resultBubble) resultBubble = say("agent result");
  resultBubble.replaceChildren(...nodes.flat().filter(Boolean));
  $("chat").scrollTop = $("chat").scrollHeight;
}

// 畫面設定：.env 的 MOCK 等（serve.js 的 /config.json，D021）；畫面只顯示
let cfg = uiConfig({});
/** 右側範例：點了填進輸入框（不直接送出，可以先改）。 */
function renderExamples(list) {
  examples = list.map((x) => x.text);
  $("exampleList").replaceChildren(...list.map(({ id, text }) => {
    const btn = el("button", { type: "button", class: "example" }, el("span", { class: "meta" }, id), text);
    btn.onclick = () => {
      $("sentence").value = text;
      $("sentence").focus();
    };
    return btn;
  }));
}

async function loadExamples() {
  try {
    renderExamples(exampleSentences(await fetchExamples(cfg.apiBase)));
  } catch (e) {
    $("exampleList").replaceChildren(el("p", { class: "meta" }, `讀不到範例：${e.message}`));
  }
}

async function submit() {
  const query = readQuery();
  const options = settings();
  const errors = [];
  const missing = missingFields(query);
  if (missing.length) {
    errors.push(`還缺：${missing.join("、")}。請補在「修改條件」或回答追問。`);
    $("formBox").open = true;
  }
  if (!cfg.mock && query.dine_at && new Date(query.dine_at) <= new Date()) {
    errors.push("訂位時間要晚於現在（TDX 不收過去的時間）");
  }
  if (errors.length) {
    shownInputs = null;
    say("agent", `還不能開始：${errors.join("；")}`);
    return;
  }
  await ensureAwake();
  const inputs = signature();
  shownInputs = null;
  $("submitBtn").disabled = true;
  setBusy(true);
  agentAsking = null;
  $("formBox").open = false;
  say("agent", `好，我開始找：${summaryText(query)}。先找情境相符的店，再查公車和營業時間。`);
  resultBubble = null;
  show(waiting(cfg.mock ? "正在挑店、查公車" : "正在挑店、查公車，大約要 2–4 分鐘"));
  try {
    renderAgent(await runAgent(query, { ...options, planner: cfg.planner, prefs: cfg.mock ? null : prefs }), options);
  } catch (e) {
    showError(e);
  } finally {
    shownInputs = inputs;
    $("submitBtn").disabled = false;
    setBusy(false);
    refresh();
  }
}


/** 等待動畫：跳動的三個點＋已等秒數；訊息被換掉就自己停。 */
function waiting(text) {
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

function showError(e) {
  show(`查詢失敗：${e.message}`, e.status === 429 && el("div", { class: "meta" }, "超過每分鐘 5 次，稍後重試。"));
  if (!(e instanceof ApiError)) console.error(e);
}

// ---------------- 喚醒伺服器 ----------------
const AWAKE_MS = 10 * 60000;   // Render 15 分鐘沒人用才休眠：10 分鐘內連過就不再確認
let awakeAt = 0;
let waking = null;             // 正在等：同時好幾個動作要用後端，只等一次

/** 後端沒醒就鎖住整個畫面，等它回應才解鎖。 */
function ensureAwake() {
  if (Date.now() - awakeAt < AWAKE_MS) return Promise.resolve();
  waking ||= wake().finally(() => (waking = null));
  return waking;
}

async function wake() {
  const dialog = $("wake");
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
  while (!(await waitForServer({ ping: () => pingServer(cfg.apiBase), onSlow: lock }))) {
    await new Promise((again) => {
      const btn = el("button", { type: "button" }, "再試一次");
      btn.onclick = again;
      $("wakeTitle").textContent = "伺服器沒有回應";
      $("wakeBody").replaceChildren(el("p", {}, `連不上 ${cfg.apiBase}。`), btn);
    });
    shown = false;
    lock();
  }
  dialog.removeEventListener("cancel", keepOpen);
  dialog.removeEventListener("close", reopen);
  if (dialog.open) dialog.close();
  awakeAt = Date.now();
}

let agentOptions = null; // 這次查詢的資料來源設定，回答 agent 時沿用

/** 回答 agent 的提問；accept 是按「同意」「不要」時的明確表態，自己打字時為 null。 */
async function replyAgent(text, accept) {
  await ensureAwake();
  const res = agentAsking;
  agentAsking = null;
  setBusy(true);
  resultBubble = null;
  show(waiting("繼續查詢"));
  try {
    renderAgent(await answerAgent(res.sessionId, text, accept, agentOptions), agentOptions);
  } catch (e) {
    showError(e);
  } finally {
    setBusy(false);
  }
}

/** agent 回應：asking → 聊天框出現提問與按鈕（也可以直接打字回答）；done → 右欄分頁結果。 */
function renderAgent(res, options) {
  agentOptions = options;
  if (res.status === "asking") {
    agentAsking = res;
    show(el("details", {}, el("summary", {}, `到目前的 Agent 過程（${res.trace.length} 步）`), traceView(res.trace)));
    say("agent", agentNote(res),
      choices(res.options, (label, i) => {
        say("me", label);
        replyAgent(label, res.proposal ? i === 0 : null); // 有提議時按鈕固定為「同意」「不要」
      }),
      !res.proposal && el("div", { class: "meta" }, "也可以直接在下面打字回答"));
    return;
  }
  const replayed = res.replayed && el("p", { class: "meta" }, "這是錄下的 AI 查詢結果（重播），不是即時查詢");
  const limit = res.status === "step_limit" && note("agent 步數用完，以下是目前已查證的結果。", "warn");
  const applied = res.trace.some((t) => t.tool === "user_answer" && t.result?.applied);
  const changed = applied &&
    note("已依你的同意修改條件後重新查詢（「條件與出發地」裡是原本輸入的；修改內容見「Agent 過程」）。");
  const saved = saveResult(res) && el("p", { class: "meta" }, "已存到左邊「我的偏好」下方的「儲存的推薦」，用餐當天點開可以查即時交通");
  show(el("p", {}, resultMessage(res.result)), saved, replayed, limit, changed, resultView(res.result, res.trace, toPlan(res.query, origin.label)));
  const top = res.result.groups?.recommended?.[0];
  if (top) updatePrefs(addHistory(prefs, { id: top.id, name: top.name, at: new Date().toLocaleDateString("zh-TW") }));
}

// ---------------- 個人化（我的偏好、收藏、最近推薦；只存在這台瀏覽器） ----------------
// /demo 是展示用：偏好與儲存的推薦只留到分頁關閉，不和真實模式混在一起
let prefs = loadPrefs(store);
// 收藏店家、最近推薦、收藏網址先隱藏（使用者要求）；程式保留，改成 true 就會出現
const SHOW_SAVED = false;

function updatePrefs(next) {
  prefs = next;
  savePrefs(store, prefs);
  renderSideLists();
  renderTags();
  document.querySelectorAll("button.fav").forEach((b) => markFav(b, b.dataset.id));
}

function markFav(btn, id) {
  const on = prefs.favorites.some((f) => f.id === id);
  btn.setAttribute("aria-pressed", String(on));
  btn.textContent = on ? "已收藏" : "收藏";
}

function favButton(item) {
  if (!SHOW_SAVED) return null;
  const btn = el("button", { type: "button", class: "fav", "data-id": item.id });
  markFav(btn, item.id);
  btn.onclick = () => updatePrefs(toggleFavorite(prefs, item));
  return btn;
}

/** 這間店碰到你的「喜歡／避開」就標出來（只標示，不改排序）。 */
function marksView(item) {
  const m = prefMarks(item, prefs);
  return [
    m.likes.length > 0 && el("p", { class: "mark like" }, `符合你喜歡的：${m.likes.join("、")}`),
    m.avoids.length > 0 && el("p", { class: "mark avoid" }, `注意，評論提到你想避開的：${m.avoids.join("、")}`),
  ];
}

/** 推薦結果上方的「依你的偏好」；沒設定偏好就不顯示。 */
function personalNote(rec) {
  const summary = prefsSummary(prefs);
  if (!summary) return null;
  const liked = rec.filter((item) => prefMarks(item, prefs).likes.length).length;
  return el("div", { class: "personal-slot" },
    el("strong", {}, "依你的偏好"), `　${summary}`,
    el("div", { class: "meta" }, `已一起交給 AI 挑候選餐廳；${liked} 間符合你喜歡的。條件判定與排序仍由程式決定。`));
}

// ---------------- 儲存的推薦 ----------------
function saveResult(res) {
  const entry = toSaved(res, origin.label);
  const ok = Boolean(entry) && addSaved(store, entry);
  renderSaved();
  return ok;
}

const planTitle = (p) => `${Number(p.dine_at.slice(5, 7))}/${Number(p.dine_at.slice(8, 10))} ${p.dine_at.slice(11)} ${p.context}`;

function renderSaved() {
  const list = loadSaved(store);
  $("savedList").replaceChildren(...(list.length ? list.map((s) => {
    const { recommended: rec, uncertain: unc } = s.result.groups;
    const day = dayLabel(s.plan);
    const open = el("button", { type: "button", class: "saved-open" },
      el("strong", {}, planTitle(s.plan)), day && el("span", { class: `day-tag${day === "今天" ? " today" : ""}` }, day),
      el("span", { class: "meta" }, rec.length ? `${rec[0].name}${rec.length > 1 ? ` 等 ${rec.length} 家` : ""}` : `暫定 ${unc.length} 家`));
    open.onclick = () => openSaved(s);
    const rm = el("button", { type: "button", class: "link", "aria-label": `刪除 ${planTitle(s.plan)}` }, "刪除");
    rm.onclick = () => { removeSaved(store, s.id); renderSaved(); };
    return el("li", {}, open, rm);
  }) : [el("li", { class: "meta" }, "還沒有；查完推薦會自動存在這裡")]));
}

/** 點開儲存的推薦：在對話裡顯示當時的結果，每張卡片可以重查即時交通。 */
function openSaved(s) {
  $("scrim").click(); // 窄螢幕：收起左欄
  const bubble = say("agent result",
    el("p", {}, el("strong", {}, `儲存的推薦：${planTitle(s.plan)}`)),
    el("p", { class: "meta" }, `${s.plan.budget ? `每人 ${s.plan.budget} 元` : "不限預算"}・從${s.plan.originLabel}出發・${new Date(s.at).toLocaleDateString("zh-TW")} 查的，交通請按卡片上的「查即時交通」更新`),
    ...resultView(s.result, [], s.plan, true).filter(Boolean));
  bubble.scrollIntoView({ block: "start" });
}

function renderSideLists() {
  const list = (id, items, empty, line) => $(id).replaceChildren(...(items.length
    ? items.map((x) => el("li", {}, line(x)))
    : [el("li", { class: "meta" }, empty)]));
  list("favList", prefs.favorites, "還沒有收藏；在推薦卡片上按「收藏」", (f) => {
    const rm = el("button", { type: "button", class: "link", "aria-label": `取消收藏 ${f.name}` }, "移除");
    rm.onclick = () => updatePrefs(toggleFavorite(prefs, f));
    return [el("span", {}, f.name), rm];
  });
  list("historyList", prefs.history, "還沒有推薦紀錄", (h) => [el("span", {}, h.name), el("span", { class: "meta" }, h.at)]);
  $("linkCount").textContent = prefs.links.length ? `共 ${prefs.links.length} 筆，尚未處理` : "還沒有收藏網址";
  renderLinks();
}

/** 管理收藏網址的畫面：新增、列出、刪除（之後抽取成個人語料，見 DESIGN.md）。 */
function renderLinks() {
  $("linkList").replaceChildren(...(prefs.links.length ? prefs.links.map((l) => {
    const rm = el("button", { type: "button", class: "link", "aria-label": `刪除 ${l.url}` }, "刪除");
    rm.onclick = () => updatePrefs(removeLink(prefs, l.url));
    return el("li", {},
      el("div", { class: "link-main" },
        el("span", { class: "kind" }, linkKind(l.url)),
        el("a", { href: l.url, target: "_blank", rel: "noopener noreferrer" }, l.url),
        l.note && el("div", { class: "meta" }, l.note),
        el("div", { class: "meta" }, `${l.at} 加入・${l.status}`)),
      rm);
  }) : [el("li", { class: "meta" }, "還沒有收藏網址")]));
}

function setupLinks() {
  $("linksBtn").onclick = () => $("linksDialog").showModal();
  $("linksClose").onclick = () => $("linksDialog").close();
  $("linkForm").onsubmit = (e) => {
    e.preventDefault();
    const r = addLink(prefs, { url: $("linkUrl").value, note: $("linkNote").value }, new Date().toLocaleDateString("zh-TW"));
    $("linkMsg").textContent = r.error || "已加入";
    if (r.error) return;
    updatePrefs(r.prefs);
    $("linkForm").reset();
  };
}

/** 喜歡吃／避開的標籤：輸入框＋新增鈕，每個標籤有移除鈕；改了就存。 */
function renderTags() {
  document.querySelectorAll(".tag-field").forEach((field) => {
    const key = field.dataset.key;
    field.querySelector(".tag-count").textContent = prefs[key].length ? `${prefs[key].length} 個` : "";
    field.querySelector(".tag-box").replaceChildren(...(prefs[key].length ? prefs[key].map((word) => {
      const rm = el("button", { type: "button", "aria-label": `移除 ${word}` }, "×");
      rm.onclick = () => updatePrefs({ ...prefs, [key]: prefs[key].filter((w) => w !== word) });
      return el("li", { class: "tag" }, word, rm);
    }) : [el("li", { class: "meta" }, "還沒有")]));
  });
}

function setupPrefs() {
  document.querySelectorAll(".tag-field").forEach((field) => {
    const key = field.dataset.key;
    const input = field.querySelector("input");
    const add = () => {
      updatePrefs({ ...prefs, [key]: addTags(prefs[key], input.value) });
      input.value = "";
      input.focus();
    };
    field.querySelector(".tag-add button").onclick = add;
    input.onkeydown = (e) => {
      if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); add(); }
    };
  });
  $("prefForm").onsubmit = (e) => e.preventDefault();
  $("prefBudget").value = prefs.budget ?? "";
  $("prefBudget").onchange = (e) => updatePrefs({ ...prefs, budget: Number(e.target.value) > 0 ? Math.trunc(Number(e.target.value)) : null });
  const drawer = (open) => {
    document.body.classList.toggle("drawer-open", open);
    $("scrim").hidden = !open;
    $("profileBtn").setAttribute("aria-expanded", String(open));
  };
  $("profileBtn").onclick = () => drawer(!document.body.classList.contains("drawer-open"));
  $("profileClose").onclick = () => drawer(false);
  $("scrim").onclick = () => drawer(false);
  renderSideLists();
  renderSaved();
  renderTags();
}


// ---------------- 外觀 ----------------
// 圖示由 CSS 依 data-theme 切換；提示文字說明按了會換成什麼
function setTheme(theme) {
  document.documentElement.dataset.theme = theme;
  const label = theme === "dark" ? "切換成淺色外觀" : "切換成深色外觀";
  $("themeBtn").title = label;
  $("themeBtn").setAttribute("aria-label", label);
}

function toggleTheme() {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  setTheme(next);
  try {
    localStorage.setItem("theme", next); // 只記在這個瀏覽器；無痕模式等情況存不了也沒關係
  } catch {}
}

// ---------------- 啟動 ----------------
async function main() {
  setTheme(document.documentElement.dataset.theme);
  $("themeBtn").onclick = toggleTheme;
  $("sendBtn").onclick = send;
  $("sentence").onkeydown = (e) => {
    // Enter 送出、Shift+Enter 換行；isComposing：中文輸入法選字的 Enter 不算
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      send();
    }
  };
  for (const b of $("unitChips").children) {
    b.onclick = () => {
      $("unit").value = b.dataset.unit;
      capOnly = false;
      if (b.dataset.unit === "none") $("amount").value = "";
      refresh();
    };
  }
  $("form").onsubmit = (e) => e.preventDefault();
  $("submitBtn").onclick = submit;
  $("searchBtn").onclick = searchAddress;
  $("address").onkeydown = (e) => {
    if (e.key === "Enter" && !e.isComposing) {
      e.preventDefault(); // 不送出表單
      searchAddress();
    }
  };
  $("mapBox").ontoggle = toggleMap;
  $("amount").addEventListener("input", () => {
    capOnly = false;
    if ($("unit").value === "none") $("unit").value = "per_person";   // 填了金額就不是不限
  });
  for (const id of ["day", "time"]) $(id).addEventListener("input", () => (leaveAt = null));
  document.addEventListener("input", refresh);
  document.addEventListener("change", refresh);

  try {
    cfg = await (await fetch("config.json")).json();
  } catch (e) {
    say("agent", `讀不到畫面設定 config.json（本機請用 node web/serve.js 開啟），改用預設：${e.message}`);
  }
  $("mode").textContent = modeText(cfg);
  greet();
  setOrigin(origin.point, origin.label);
  setupPrefs();
  setupLinks();
  document.querySelectorAll(".saved-area").forEach((sec) => (sec.hidden = !SHOW_SAVED));
  await ensureAwake();
  loadExamples();
  home();
}

main();
