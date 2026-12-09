// 開發設定（D021）：預設值在 repo 根目錄 config.toml 的 [ui]，.env 用沒前綴的名稱（DEMO、OFFLINE…）覆寫；
// serve.js 以 /config.json 提供給畫面，畫面只顯示、不能切換。只挑下面這幾個欄位送到瀏覽器，.env 裡的金鑰不會外流。

const CHOICES = {
  PARSE_SOURCE: ["mock", "api"],   // 需求解析：mock 規則／API /parse（Gemini）
  DATA_SOURCE: ["mock", "api"],    // 推薦資料：mock_result.json／API
  PLANNER: ["llm", "rule"],        // data_source=api 時的 agent 規劃器：llm（Gemini）／rule（固定策略，不用 Gemini）
};

/** KEY=VALUE 一行一個；# 開頭為註解；值可加引號（同 settings.py 的 _load_dotenv）。 */
export function parseDotenv(text) {
  const env = {};
  for (const raw of text.replace(/^﻿/, "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const i = line.indexOf("=");
    env[line.slice(0, i).trim()] = line.slice(i + 1).trim().replace(/^(["'])(.*)\1$/, "$2");
  }
  return env;
}

/** 讀 config.toml 某個區段的簡單 key = value（字串、數字、布林；不支援陣列與多行），鍵轉成大寫，同 .env 名稱。 */
export function tomlSection(text, section) {
  const out = {};
  let inside = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, "").trim();
    if (line.startsWith("[")) {
      inside = line.replace(/#.*$/, "").trim() === `[${section}]`;
      continue;
    }
    const m = inside && line.match(/^(\w+)\s*=\s*(.+)$/);
    if (m) out[m[1].toUpperCase()] = m[2].replace(/^"(.*)"$/, "$1");
  }
  return out;
}

const bool = (v, fallback) => (v === undefined ? fallback : ["1", "true", "yes", "on"].includes(String(v).toLowerCase()));
const choice = (env, key) => (CHOICES[key].includes(env[key]) ? env[key] : CHOICES[key][0]);

/** 從環境變數（.env 加上行程環境）取出畫面要用的設定；沒設或不合法就用預設。 */
export function uiConfig(env) {
  return {
    demo: bool(env.DEMO, false),
    parseSource: choice(env, "PARSE_SOURCE"),
    dataSource: choice(env, "DATA_SOURCE"),
    mockScenario: env.MOCK_SCENARIO || "all_kinds",
    apiBase: env.API_BASE || "http://127.0.0.1:8000",
    offline: bool(env.OFFLINE, true),
    planner: choice(env, "PLANNER"),
  };
}

/** 畫面上的唯讀模式字樣（改設定請改 .env）。 */
export function modeText(c) {
  if (c.demo) return "模式：Demo（預存資料）";
  const name = (s) => (s === "api" ? "API" : "Mock");
  const data = c.dataSource === "api" ? (c.offline ? "・離線（不查 TDX）" : "・即時查 TDX") : `（mock 情境 ${c.mockScenario}）`;
  return `模式：解析 ${name(c.parseSource)}・資料 ${name(c.dataSource)}${data}`;
}
