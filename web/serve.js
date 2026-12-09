// 只用 Node 內建模組的靜態檔案伺服器（不用 npm install）。
//   node web/serve.js       → http://localhost:5173
// 需要透過伺服器開啟：直接雙擊 index.html 時，瀏覽器不會載入 JS 模組，也不能定位。
import { readFile, rename, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { screenConfig } from "./config.js";
import { addRecording } from "./backend.js";

const root = resolve(fileURLToPath(new URL(".", import.meta.url)));
const port = Number(process.env.PORT) || 5173;
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

/** 畫面設定（D021）：.env 的 MOCK 等系統設定、config.toml [agent] 的規劃器；每次請求都重讀，改了重新整理頁面即可。 */
async function config() {
  const read = (name) => readFile(resolve(root, "..", name), "utf-8").catch(() => "");
  return screenConfig({ dotenv: await read(".env"), toml: await read("config.toml"), env: process.env });
}

const RECORDINGS = join(root, "recordings.json");
const MAX_BODY = 5 * 1024 * 1024;

/** 錄下一筆 AI 回應（.env 的 RECORD=true 且 MOCK=false 才收）；先寫暫存檔再改名，避免寫到一半壞掉。 */
async function record(req) {
  if (!(await config()).record) return 403;
  let text = "";
  for await (const chunk of req) {
    text += chunk;
    if (text.length > MAX_BODY) return 413;
  }
  const entry = JSON.parse(text);
  if (typeof entry.path !== "string" || !entry.body || !entry.response) return 400;
  const file = await readFile(RECORDINGS, "utf-8").then(JSON.parse).catch(() => null);
  await writeFile(RECORDINGS + ".tmp", JSON.stringify(addRecording(file, entry), null, 1));
  await rename(RECORDINGS + ".tmp", RECORDINGS);
  return 204;
}

createServer(async (req, res) => {
  try {
    const path = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
    if (path === "/record" && req.method === "POST") {
      res.writeHead(await record(req).catch(() => 400)).end();
      return;
    }
    if (path === "/config.json") {
      res.writeHead(200, { "Content-Type": TYPES[".json"], "Cache-Control": "no-store" }).end(JSON.stringify(await config()));
      return;
    }
    const file = resolve(join(root, path === "/" ? "index.html" : path));
    const type = TYPES[extname(file)];
    if (!file.startsWith(root + sep) || !type) throw new Error("not found");
    const body = await readFile(file);
    res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-store" }).end(body);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("404");
  }
}).listen(port, "127.0.0.1", () => console.log(`UI：http://localhost:${port}`));
