// AI 回應錄音（D021）：.env 的 RECORD=true 且 MOCK=false 時，把 /parse、/agent、/agent/{id}/answer 的回應存進
// ui/recordings.json；MOCK=true 時同樣的請求就重播錄到的回應（含 Gemini 解析、建議答案、agent 步驟、TDX 查核、推薦理由），
// 沒錄到才退回固定規則。offline 只是模式差異，不算在請求裡。

/** 同一個請求 → 同一把鑰匙（欄位順序不影響）。 */
export function tapeKey(path, body) {
  const { offline, ...rest } = body || {};
  const sorted = Object.fromEntries(Object.keys(rest).sort().map((k) => [k, rest[k]]));
  return `${path} ${JSON.stringify(sorted)}`;
}

/** entries：之前存的 [{path, body, response}]；save：每錄一筆就呼叫（寫檔）。後錄的蓋過先錄的。 */
export function makeTape(entries = [], save = () => {}) {
  const map = new Map(entries.map((e) => [tapeKey(e.path, e.body), e.response]));
  return {
    size: () => map.size,
    lookup: (path, body) => map.get(tapeKey(path, body)) ?? null,
    record(path, body, response) {
      map.set(tapeKey(path, body), response);
      save({ path, body, response, at: new Date().toISOString() });
    },
  };
}

/** serve.js 用：把一筆錄音加進 recordings.json 的內容；同一個請求只留最新一筆。 */
export function addRecording(file, entry) {
  const key = tapeKey(entry.path, entry.body);
  return { entries: [...(file?.entries || []).filter((e) => tapeKey(e.path, e.body) !== key), entry] };
}
