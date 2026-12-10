// 打包給 Vercel：把畫面的檔案複製到 dist/，設定（後端網址、模式）由環境變數寫進 dist/config.json。
//   API_BASE=https://xxx.onrender.com MOCK=false node build.js
import { copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { screenConfig } from "./config.js";

const here = fileURLToPath(new URL(".", import.meta.url));
const LOCAL_ONLY = ["serve.js", "build.js"];

export async function build(out, env) {
  for (const name of ["API_BASE", "MOCK"]) {
    if (!env[name]) throw new Error(`沒設定環境變數 ${name}：請到 Vercel 專案的 Settings → Environment Variables 加上`);
  }
  await mkdir(out, { recursive: true });
  for (const f of await readdir(here)) {
    if ([".html", ".js", ".css"].includes(extname(f)) && !LOCAL_ONLY.includes(f)) await copyFile(join(here, f), join(out, f));
  }
  const toml = await readFile(join(here, "..", "config.toml"), "utf-8").catch(() => "");
  await writeFile(join(out, "config.json"), JSON.stringify(screenConfig({ dotenv: "", toml, env })));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await build(join(here, "dist"), process.env);
