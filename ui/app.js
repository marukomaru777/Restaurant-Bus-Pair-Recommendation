// 臺中餐廳＋公車推薦介面。流程照 api/demo.html：一句話 → 解析 → 追問 → 確認條件 → 推薦。
// 畫面上的文字一律用 textContent 放入（el() 不吃 HTML 字串），後端或影片內容不會被當成 HTML。
import { agentNote, traceLines } from "./agent_view.js";
import { ApiError, DEFAULT_API, answerAgent, parseRequest, runAgent } from "./backend.js";
import { demoSentences, nextAnswer } from "./demo.js";
import { modeText, uiConfig } from "./config.js";
// 【地址搜尋：暫停】準確度不足（臺中門牌查不到）。要恢復：把本檔與 index.html 標有此字樣的段落取消註解。
// import { searchPlaces } from "./geocode.js";

const $ = (id) => document.getElementById(id);
const PRESETS = {
  臺中車站: [24.1372, 120.6869],
  勤美誠品: [24.151, 120.6635],
  審計新村: [24.144, 120.662],
  一中街: [24.1496, 120.6853],
  逢甲夜市: [24.1797, 120.6462],
};

/** 建立元素：el("p", {class: "meta"}, "文字", 子元素…)。字串一律變成文字節點。 */
function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== false && v != null) node.setAttribute(k, v);
  node.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}

const note = (text, kind = "") => el("p", { class: `note ${kind}` }, text);

// ---------------- 一句話解析 ----------------
let parsed = null;
let answers = [];

/** 解析結果填入表單。句子沒說清楚的欄位清空，不留上一次的值，也不套預設。 */
function applyParsed(req) {
  $("context").value = req.context || "";
  $("amount").value = req.budget ?? "";
  $("unit").value = "per_person"; // 後端已換算成每人
  const [day, time] = (req.depart || "T").split("T");
  $("day").value = day;
  $("time").value = time.slice(0, 5);
  $("mealGiven").checked = "meal_min" in req;
  if ("meal_min" in req) $("meal").value = req.meal_min;
}

const sentText = () => [$("sentence").value.trim(), ...answers].join("\n");

/** 預存結果是用固定出發地查的，解析後直接換過去（也避免自動定位蓋掉）。 */
function useDemoOrigin(point) {
  const name = Object.keys(PRESETS).find((n) => PRESETS[n].every((v, i) => Math.abs(v - point[i]) < 1e-4));
  origin.touched = true;
  setOrigin(point, name ? `${name}（Demo 出發地）` : "Demo 出發地");
}

async function runParse() {
  const sentence = $("sentence").value.trim();
  $("parseOut").replaceChildren();
  if (!sentence) {
    $("parseOut").append(note("請先輸入你的需求", "error"));
    return;
  }
  const source = cfg.demo ? "demo" : cfg.parseSource;
  const buttons = [$("parseBtn"), $("answerBtn")];
  buttons.forEach((b) => (b.disabled = true));
  $("parseOut").append(el("p", { class: "meta" }, source === "api" ? "解析中…（呼叫 Gemini，約 5–15 秒）" : "解析中…"));
  try {
    parsed = await parseRequest(sentText(), { source, baseUrl: cfg.apiBase, demo });
    applyParsed(parsed.request);
    if (parsed.demo_origin) useDemoOrigin(parsed.demo_origin);
    $("parseOut").replaceChildren(...parsed.notes.map((n) => note(`ℹ️ ${n}`)));
  } catch (e) {
    if (!(e instanceof ApiError)) throw e;
    parsed = null;
    $("parseOut").replaceChildren(note(`🚫 ${e.message}（可以直接填下面的表單）`, "error"));
    $("formBox").open = true;
  } finally {
    buttons.forEach((b) => (b.disabled = false));
    refresh();
  }
}

function startParse() {
  if ($("parseBtn").disabled) return; // 解析中再按 Enter 不重複送
  parsed = null;
  answers = [];
  runParse();
}

function answer() {
  const reply = $("answer").value.trim();
  if (!reply || $("answerBtn").disabled) return;
  answers.push(reply); // 後端不記狀態：回答接在原句後面重送
  $("answer").value = "";
  runParse();
}

function renderQuestion() {
  // 使用者已在表單自己補上的欄位，就不再追問
  const filled = {
    context: $("context").value.trim(),
    budget: $("amount").value,
    people: $("amount").value,
    depart: $("day").value && $("time").value,
  };
  const pending = parsed?.questions.find((q) => !filled[q.field]);
  $("ask").hidden = !pending;
  if (pending) $("question").textContent = `❓ ${pending.question}`;
  const reply = pending && cfg.demo && demo ? nextAnswer(demo, sentText()) : null;
  $("demoAnswer").hidden = !reply;
  if (reply) {
    $("demoAnswer").textContent = `用預存的回答：${reply}`;
    $("demoAnswer").onclick = () => {
      $("answer").value = reply;
      answer();
    };
  }
}

// ---------------- 表單 ----------------
function readQuery() {
  const num = (id, fallback) => Number($(id).value) || fallback;
  const day = $("day").value, time = $("time").value;
  const group = $("unit").value === "group";
  return {
    context: $("context").value.trim(),
    depart: day && time ? `${day}T${time.slice(0, 5)}` : null,
    budget: { amount: Number($("amount").value) || null, unit: $("unit").value, ...(group ? { party_size: num("party", 1) } : {}) },
    walk_max_min: num("walk", 10),
    meal_min: $("mealGiven").checked ? num("meal", 90) : null,
    k: num("k", 5),
    origin: { lat: origin.point[0], lng: origin.point[1] },
  };
}

function missingFields(q) {
  return [!q.context && "用餐情境", !(q.budget.amount > 0) && "預算", !q.depart && "出發時間"].filter(Boolean);
}

function summaryText(q) {
  const budget = q.budget.amount ? `${q.budget.unit === "group" ? "整團" : "每人"} ${q.budget.amount} 元` : "預算未填";
  const when = q.depart ? `${q.depart.slice(5, 10).replace("-", "/")} ${q.depart.slice(11)} 出發` : "出發時間未填";
  const meal = q.meal_min ? `｜用餐 ${q.meal_min} 分` : "";
  return `${q.context || "情境未填"}｜${budget}｜${when}${meal}`;
}

const settings = () => ({
  source: cfg.demo ? "demo" : cfg.dataSource,
  scenario: cfg.mockScenario,
  baseUrl: cfg.apiBase || DEFAULT_API,
  offline: cfg.offline,
});

let shownInputs = null; // 目前畫面上的結果是用哪組輸入查的
const signature = () => JSON.stringify([readQuery(), settings()]);

/** 任何輸入改變後重畫跟它有關的部分。 */
function refresh() {
  const group = $("unit").value === "group";
  $("partyRow").hidden = $("partyHint").hidden = !group;
  $("meal").disabled = !$("mealGiven").checked;
  const demoOn = cfg.demo;
  $("demoBox").hidden = !demoOn;
  // $("searchBox").hidden = demoOn; // Demo 的出發地固定，且不呼叫外部服務
  $("parseHint").hidden = demoOn || cfg.parseSource !== "mock";
  $("summary").replaceChildren(el("strong", {}, "目前條件"), `：${summaryText(readQuery())}`);
  renderQuestion();
  $("stale").hidden = shownInputs === null || shownInputs === signature();
}

// ---------------- 出發地 ----------------
const origin = { point: PRESETS["臺中車站"], label: "臺中車站（預設）", touched: false };
let map = null;
let marker = null;

function setOrigin(point, label, { recenter = true } = {}) {
  origin.point = point.map((v) => Math.round(v * 1e5) / 1e5);
  origin.label = label;
  $("originText").replaceChildren("📍 ", el("strong", {}, label), "　", el("span", { class: "meta" }, origin.point.join(", ")));
  if (map) {
    marker.setLatLng(origin.point);
    if (recenter) map.setView(origin.point, map.getZoom());
  }
  refresh();
}

/** 瀏覽器定位（同 api/demo.html 的 myLocation()）。只在 https 或 localhost 能用。 */
function locate(manual) {
  const fail = (why) => ($("locateMsg").textContent = `${why}，請用地圖或常用地點`);
  if (!navigator.geolocation) return fail("這個瀏覽器不支援定位");
  $("locateMsg").textContent = "定位中…";
  navigator.geolocation.getCurrentPosition(
    (p) => {
      $("locateMsg").textContent = "";
      // 載入時的自動定位不覆蓋使用者已經自己選的地點
      if (manual || !origin.touched) {
        origin.touched = true;
        setOrigin([p.coords.latitude, p.coords.longitude], "目前位置");
      }
    },
    (e) => fail(e.code === e.PERMISSION_DENIED ? "你拒絕了定位權限" : "抓不到位置"),
    { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 },
  );
}

// 【地址搜尋：暫停】
// /** 地址／地標搜尋：只在按下按鈕或 Enter 時查（服務規範禁止邊打邊查），由使用者選結果。 */
// async function searchAddress() {
  // const text = $("address").value.trim();
  // if (!text || $("searchBtn").disabled) return;
  // const out = $("places");
  // $("searchBtn").disabled = true;
  // out.replaceChildren(el("p", { class: "meta" }, "搜尋中…"));
  // try {
    // const { places, approximate, used } = await searchPlaces(text);
    // if (!places.length) {
      // out.replaceChildren(note("找不到這個地點。可以改打地標或路名，或在地圖上點選。", "warn"));
      // return;
    // }
    // out.replaceChildren(
      // ...(approximate ? [note(`找不到完整地址，以下是「${used}」的位置（不是門牌位置），選完可在地圖上微調。`, "warn")] : []),
      // ...places.map((p) => {
        // const button = el("button", { type: "button", class: "place" },
          // el("strong", {}, p.name), el("br"), el("span", { class: "meta" }, p.detail));
        // button.onclick = () => {
          // origin.touched = true; // 之後晚到的自動定位不蓋掉
          // setOrigin([p.lat, p.lng], approximate ? `${p.name}（路段位置）` : p.name);
          // out.replaceChildren();
        // };
        // return button;
      // }));
  // } catch (e) {
    // out.replaceChildren(note(`地址查詢失敗：${e.message}。請改用地圖或常用地點。`, "error"));
  // } finally {
    // $("searchBtn").disabled = false;
  // }
// }

function createMap() {
  if (!window.L) {
    $("map").textContent = "地圖載入失敗（需要網路連線），請改用常用地點或定位。";
    return;
  }
  map = L.map("map").setView(origin.point, 15);
  // Esri World Street Map：近 Google 的街道風格，免金鑰；須標示來源
  L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}", {
    attribution: "Tiles &copy; Esri &mdash; Esri, DeLorme, NAVTEQ, HERE, OpenStreetMap contributors",
    maxZoom: 19,
  }).addTo(map);
  L.control.scale().addTo(map);
  marker = L.marker(origin.point, { title: "出發地" }).addTo(map);
  map.on("click", (e) => {
    origin.touched = true;
    setOrigin([e.latlng.lat, e.latlng.lng], "地圖選取", { recenter: false }); // 保留使用者的視角
  });

  const control = L.control({ position: "topright" });
  control.onAdd = () => {
    const button = el("button", { type: "button", class: "map-btn", title: "全螢幕" }, "⛶");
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
  return el("span", { class: `badge ${cls}` }, `${check.label} ${check.skipped ? "未查" : check.state}`);
}

function routeView(route) {
  if (!route) return el("p", { class: "meta" }, "🚌 未取得公車方案");
  const chips = [];
  for (const s of route.sections) {
    if (s.wait_min) chips.push(el("span", { class: "chip wait" }, `⏳ 候車 ${s.wait_min} 分`));
    chips.push(s.type === "bus"
      ? el("span", { class: "chip bus" }, `🚌 ${s.bus || "公車"} · ${s.minutes} 分`)
      : el("span", { class: "chip" }, `🚶 ${s.minutes} 分`));
  }
  chips.push(el("span", { class: "chip" }, "🍽 用餐"));
  const leave = route.leave ? ` → ${route.leave} 離店` : "";
  const fare = route.fare != null ? `票價 ${route.fare} 元` : "票價未知";
  return el("div", {},
    el("p", {}, el("strong", {}, `🚌 ${route.start} 出發 → ${route.arrive} 到店${leave}`)),
    el("div", { class: "tl" }, chips.flatMap((c, i) => (i ? [el("span", { class: "arrow" }, "▶"), c] : [c]))),
    route.sections.filter((s) => s.type === "bus").map((s) =>
      el("p", { class: "meta" }, `${s.start} 搭 ${s.bus}${s.headsign ? `，往${s.headsign}` : ""}：${s.from} → ${s.to}`)),
    el("p", { class: "meta" }, `${route.transfers} 次轉乘 · ${fare} · 全程 ${route.travel_min} 分`));
}

function evidenceView(item) {
  if (!item.evidence) return el("p", { class: "meta" }, "沒有評論依據（店名符合情境）");
  const tag = item.evidence_tag && el("span", { class: "tag" }, `${item.evidence_aspect}｜${item.evidence_tag}`);
  const counter = item.counter_evidence.length > 0 && el("details", {},
    el("summary", {}, `反證（${item.counter_evidence.length}）`),
    item.counter_evidence.map((c) => el("div", { class: "quote neg" }, `「${c}」`)));
  return el("div", {}, el("div", { class: "quote" }, tag, `「${item.evidence}」`), counter);
}

function sourceView(source, i) {
  // 只允許 http(s) 連結，避免 javascript: 之類的網址
  const url = /^https?:\/\//.test(source.video || "") ? source.video : null;
  return el("div", { class: "src" },
    url ? el("a", { href: url, target: "_blank", rel: "noopener noreferrer" }, `▶ 看原影片 ${i + 1}`) : `影片 ${i + 1} · `,
    el("span", { class: "meta" }, `${source.transcript_source || "來源未標示"} · ${source.published_at || "發布時間未知"}`));
}

function itemCard(item, { rank, compact = false } = {}) {
  const rt = item.route;
  return el("article", { class: "card" },
    el("div", { class: "card-head" },
      el("div", {},
        el("h3", {}, `${rank ? `${rank}　` : ""}${item.name}`),
        item.address && el("p", { class: "meta" }, item.address)),
      el("div", { class: "level meta" }, "情境符合度", el("br"), el("strong", {}, item.level))),
    item.explanation && el("div", {}, el("p", {}, item.explanation),
      el("p", { class: "meta" }, "AI 撰寫，數字、時間與引文已由程式核對")),
    evidenceView(item),
    compact
      ? el("p", { class: "meta" }, rt ? `🚌 ${rt.start} 出發 → ${rt.arrive} 到店（${rt.transfers} 次轉乘）` : "🚌 未取得公車方案")
      : routeView(rt),
    el("div", {}, item.checks.map(badge)), // checks 用迴圈渲染，不寫死項目
    item.sources.map(sourceView),
    // 有未知項時，警示框已經把原因講完；再放「看原因」會重複同一件事
    item.unknowns.length
      ? item.unknowns.map((u) => note(`⚠️ 未知：${u}`, "warn"))
      : el("details", {}, el("summary", {}, "看原因"),
        item.checks.map((c) => el("p", {}, badge(c), ` ${c.reason}`))));
}

function rejectedCard(item) {
  // 被淘汰的店，其餘項目多半只是沒必要再查；不當成「不確定」顯示
  const skipped = item.checks.filter((c) => c.skipped).map((c) => c.label);
  return el("article", { class: "card" },
    el("p", {}, el("strong", {}, item.name)),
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

function resultView(res, trace) {
  const top = [
    ...res.notes.map((n) => note(`ℹ️ ${n}`)),
    // 開發提醒在 Demo（展示）時不顯示
    res.derived && !cfg.demo && el("p", { class: "meta" }, `（開發提醒：此為推導樣本，非實測。${res.derived}）`),
  ];
  const { recommended: rec, uncertain: unc, rejected: rej } = res.groups;
  const empty = res.status === "no_candidates" && note(res.empty_reason || "沒有情境相符的餐廳。", "warn");
  return [
    ...top,
    tabs([
      { label: `推薦 ${rec.length}`, body: empty || [
        !rec.length && note("沒有全部條件通過的餐廳，系統不會自行放寬條件。", "warn"),
        ...rec.map((item, i) => itemCard(item, { rank: i + 1 }))] },
      { label: `暫定 ${unc.length}`, body: unc.length ? unc.map((item) => itemCard(item, { compact: true })) : el("p", { class: "meta" }, "沒有") },
      { label: `排除 ${rej.length}`, body: rej.length ? rej.map(rejectedCard) : el("p", { class: "meta" }, "沒有") },
      { label: `Agent 過程 ${trace.length}`, body: traceView(trace) },
    ], !rec.length && unc.length ? 1 : 0),
  ];
}

const show = (...nodes) => $("out").replaceChildren(...nodes.flat().filter(Boolean));

let mock = null;
// 開發設定：config.toml [ui] 預設、.env 覆寫（serve.js 的 /config.json，D021）；畫面只顯示
let cfg = uiConfig({});
let demo = null; // Demo 快取
let demoIsFake = false;

/** 先找 collect.js 收集的 demo_cache.json，沒有才用假資料。 */
async function loadDemo() {
  for (const [file, fake] of [["demo_cache.json", false], ["demo_cache.fake.json", true]]) {
    const res = await fetch(file);
    if (res.ok) {
      demo = await res.json();
      demoIsFake = fake;
      return;
    }
  }
  throw new Error("找不到 demo_cache.json 或 demo_cache.fake.json");
}

/** 切換 Demo 模式時清掉前一個模式的輸入與結果。 */
async function toggleDemo() {
  parsed = null;
  answers = [];
  shownInputs = null;
  $("sentence").value = "";
  $("answer").value = "";
  $("parseOut").replaceChildren();
  applyParsed({});
  show(note("在左側輸入需求、按「解析」，確認條件後按「開始推薦」。"));
  if (cfg.demo && !demo) {
    try {
      await loadDemo();
      $("demoBanner").textContent = demoIsFake
        ? "🎭 Demo 模式（假資料）：解析與推薦都是假的，只用來確認流程。"
        : "🎭 Demo 模式：解析與推薦是預先儲存的結果，不是即時查詢。";
      $("demoPick").replaceChildren(el("option", { value: "" }, "選一句例句"),
        ...demoSentences(demo).map((s) => el("option", { value: s.text }, `${s.id}　${s.text}`)));
    } catch (e) {
      cfg.demo = false;
      $("mode").textContent = modeText(cfg);
      show(note(`Demo 資料讀取失敗：${e.message}`, "error"));
    }
  }
  refresh();
}

function pickDemoSentence() {
  if (!$("demoPick").value) return;
  parsed = null;
  answers = [];
  $("sentence").value = $("demoPick").value;
  $("parseOut").replaceChildren();
  applyParsed({});
  refresh();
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
  if (options.source === "api" && !options.offline && query.depart && new Date(query.depart) <= new Date()) {
    errors.push("出發時間要晚於現在（TDX 不收過去的時間）");
  }
  if (errors.length) {
    shownInputs = null;
    $("stale").hidden = true;
    show(errors.map((e) => note(e, "error")));
    return;
  }
  const inputs = signature();
  shownInputs = null;
  $("submitBtn").disabled = true;
  show(el("p", { class: "meta" }, "agent 查詢中…（真的查 TDX 時每家店約 13 秒）"));
  $("agentChat").replaceChildren();
  $("result").scrollIntoView({ behavior: "smooth", block: "start" }); // 結果在畫面下方時自動捲過去
  try {
    renderAgent(await runAgent(query, { ...options, mock, demo, planner: cfg.planner }), options);
  } catch (e) {
    showError(e);
  } finally {
    shownInputs = inputs;
    $("submitBtn").disabled = false;
    refresh();
  }
}

function showError(e) {
  show(note(`🚫 ${e.message}`, "error"), e.status === 429 && el("p", { class: "meta" }, "超過每分鐘 5 次，稍後重試。"));
  if (!(e instanceof ApiError)) console.error(e);
}

/** agent 回應：asking → 左欄出現提問與按鈕；done → 右欄分頁結果。 */
function renderAgent(res, options) {
  if (res.status === "asking") {
    show(note("🤖 agent 在左邊問你一個問題，回答後會繼續。"), tabs([{ label: `Agent 過程 ${res.trace.length}`, body: traceView(res.trace) }], 0));
    const reply = async (text, accept) => {
      $("agentChat").append(el("div", { class: "bubble me" }, text));
      $("agentChat").querySelectorAll("button, input").forEach((b) => (b.disabled = true));
      show(el("p", { class: "meta" }, "agent 繼續查詢中…"));
      try {
        renderAgent(await answerAgent(res.sessionId, text, accept, { baseUrl: options.baseUrl }), options);
      } catch (e) {
        showError(e);
      }
    };
    const free = el("input", { placeholder: "或自己打字回答，按 Enter" });
    free.onkeydown = (e) => {
      if (e.key === "Enter" && !e.isComposing && free.value.trim()) reply(free.value.trim(), null);
    };
    $("agentChat").append(
      el("div", { class: "bubble agent" }, `🤖 ${agentNote(res)}`),
      el("div", { class: "row" }, res.options.map((o, i) => {
        const btn = el("button", { type: "button" }, o);
        btn.onclick = () => reply(o, res.proposal ? i === 0 : null); // 有提議時按鈕固定為「同意」「不要」
        return btn;
      })),
      ...(res.proposal ? [] : [free]));
    return;
  }
  const label = options.source === "demo" &&
    el("p", { class: "meta" }, demoIsFake ? "🎭 Demo 假資料" : "🎭 Demo：預先儲存的結果");
  const limit = res.status === "step_limit" && note("agent 步數用完，以下是目前已查證的結果。", "warn");
  const changed = res.trace.some((t) => t.tool === "user_answer" && t.result?.applied) &&
    note("🤖 已依你的同意修改條件後重新查詢（左邊「目前條件」是原本輸入的；修改內容見「Agent 過程」）。");
  show(label, limit, changed, resultView(res.result, res.trace));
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
  for (const name of Object.keys(PRESETS)) $("preset").append(el("option", { value: name }, name));
  $("parseBtn").onclick = startParse;
  $("answerBtn").onclick = answer;
  $("sentence").onkeydown = (e) => {
    // Enter 解析、Shift+Enter 換行；isComposing：中文輸入法選字的 Enter 不算
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      startParse();
    }
  };
  $("answer").onkeydown = (e) => {
    if (e.key === "Enter" && !e.isComposing) answer(); // isComposing：中文輸入法選字的 Enter 不算
  };
  $("form").onsubmit = (e) => e.preventDefault();
  $("demoPick").onchange = pickDemoSentence;
  $("submitBtn").onclick = submit;
  $("locateBtn").onclick = () => locate(true);
  // 【地址搜尋：暫停】
  // $("searchBtn").onclick = searchAddress;
  // $("address").onkeydown = (e) => {
    // if (e.key === "Enter" && !e.isComposing) searchAddress();
  // };
  $("mapBox").ontoggle = toggleMap;
  $("preset").onchange = () => {
    const name = $("preset").value;
    if (!name) return;
    origin.touched = true;
    setOrigin(PRESETS[name], name);
    $("preset").value = ""; // 清空，之後再選同一個也會觸發
  };
  document.addEventListener("input", refresh);
  document.addEventListener("change", refresh);

  try {
    cfg = await (await fetch("config.json")).json();
  } catch (e) {
    show(note(`讀不到開發設定 /config.json（請用 node ui/serve.js 開啟），改用預設：${e.message}`, "error"));
  }
  $("mode").textContent = modeText(cfg);
  setOrigin(origin.point, origin.label);
  locate(false);
  try {
    const res = await fetch("mock_result.json");
    mock = await res.json();
    refresh();
  } catch (e) {
    show(note(`讀不到 mock_result.json：${e.message}`, "error"));
  }
  // 網址加 ?demo 直接進入 Demo 模式（展示用），不必改設定檔
  if (new URLSearchParams(location.search).has("demo")) {
    cfg.demo = true;
    $("mode").textContent = modeText(cfg);
  }
  if (cfg.demo) toggleDemo();
}

main();
