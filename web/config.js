// 畫面設定（D021）：系統設定（MOCK、RECORD、API_BASE）在 repo 根目錄 .env；
// 呼叫 API 時傳的參數（agent 規劃器）在 config.toml [agent]。
// serve.js 以 /config.json 提供給畫面，畫面只顯示、不能切換。只挑下面這幾個欄位送到瀏覽器，.env 裡的金鑰不會外流。

// 畫面不分真假，一律呼叫後端：mock = true 時後端重播錄好的回應（api/recordings.py），false 時用 Gemini 與即時 TDX
const PLANNERS = ["llm", "rule"];   // agent 規劃器：llm（Gemini 決定下一步）／rule（固定策略，不用 Gemini）

/** KEY=VALUE 一行一個；# 開頭為註解；值可加引號（同 settings.py 的 _load_dotenv）。 */
export function parseDotenv(text) {
  const env = {};
  for (const raw of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const i = line.indexOf("=");
    env[line.slice(0, i).trim()] = line.slice(i + 1).trim().replace(/^(["'])(.*)\1$/, "$2");
  }
  return env;
}

/** 讀 config.toml 某個區段的簡單 key = value（字串、數字、布林；不支援陣列與多行），鍵轉成大寫。 */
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

/** 從設定（鍵為大寫）取出畫面要用的設定；沒設或不合法就當 mock。 */
export function uiConfig(env) {
  const mock = String(env.MOCK).toLowerCase() !== "false";
  return {
    mock,
    record: !mock && String(env.RECORD).toLowerCase() === "true",   // 後端正在錄 AI 回應；畫面只用來標示
    apiBase: env.API_BASE || "http://127.0.0.1:8000",
    planner: PLANNERS.includes(env.PLANNER) ? env.PLANNER : PLANNERS[0],
  };
}

/** serve.js 用：.env 的系統設定＋config.toml [agent] 的規劃器；行程環境變數最優先。 */
export function screenConfig({ dotenv, toml, env }) {
  return uiConfig({ ...tomlSection(toml, "agent"), ...parseDotenv(dotenv), ...env });
}

/** /demo 用：不管 .env 的 MOCK，一律重播錄音。 */
export function demoConfig(c) {
  return { ...c, mock: true, record: false, apiBase: c.apiBase.replace(/\/+$/, "") + "/demo" };
}

/** 畫面上的唯讀模式字樣（改設定請改 .env 的 MOCK）。 */
export function modeText(c) {
  if (c.mock) return "模式：Demo（重播錄好的查詢，不呼叫 Gemini 與 TDX）";
  return `模式：真實（Gemini 解析與 agent＋即時查 TDX）${c.record ? "・錄音中" : ""}`;
}
