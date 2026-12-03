// 场景：真实 bridge.js 收文件（message:document）时，文件名与大小怎么处理、文件落到哪。
// 网络被桩掉：getFile 返回假路径，fetch 返回固定字节。下载完的文件会进 FlushGate
// （800ms 后才真正跑后端），场景在那之前就结束进程，所以不会调真实模型。
import { existsSync, readdirSync, rmSync } from "fs";
import { join, resolve } from "path";
import { makeCtx } from "../fake-ctx.js";

const OWNER = Number(process.env.OWNER_TELEGRAM_ID);
const REPO_DIR = resolve(import.meta.dir, "..", "..");
const FILE_DIR = join(REPO_DIR, "files");

export default async function (bot) {
  const docHandler = bot.handlers.find((h) => h.filter === "message:document").fn;
  const fetchCalls = [];
  globalThis.fetch = async (url) => {
    fetchCalls.push(String(url));
    return new Response(new Uint8Array([104, 105]), { status: 200 });
  };
  const api = { getFile: async (fileId) => ({ file_id: fileId, file_path: `documents/${fileId}.bin` }) };
  const chat = { id: OWNER, type: "private" };
  const from = { id: OWNER, is_bot: false, first_name: "o" };
  const tag = `harness-${process.pid}-${Date.now()}`;
  const out = {};

  async function send(name, document) {
    const before = new Set(existsSync(FILE_DIR) ? readdirSync(FILE_DIR) : []);
    const ctx = makeCtx({ chat, from, api, message: { message_id: Math.floor(Math.random() * 1e9), document } });
    await docHandler(ctx);
    const created = (existsSync(FILE_DIR) ? readdirSync(FILE_DIR) : []).filter((f) => !before.has(f));
    for (const f of created) rmSync(join(FILE_DIR, f), { force: true });
    out[name] = { createdInFileDir: created, replies: ctx.replies.map((r) => r.text) };
  }

  await send("normal", { file_id: "f1", file_name: `${tag}-report.txt`, file_size: 2 });
  await send("over_limit", { file_id: "f2", file_name: `${tag}-big.bin`, file_size: 20 * 1024 * 1024 + 1 });
  await send("exactly_limit", { file_id: "f3", file_name: `${tag}-edge.bin`, file_size: 20 * 1024 * 1024 });
  await send("no_size_field", { file_id: "f4", file_name: `${tag}-nosize.bin` });
  await send("no_name", { file_id: "f5", file_size: 2 });

  // 文件名带 ../：落盘路径是 files/<时间戳>-<文件名>，看能不能逃出 files/
  const escapeName = `x/../../${tag}-escaped.txt`;
  const escapedTarget = join(REPO_DIR, `${tag}-escaped.txt`);
  await send("traversal", { file_id: "f6", file_name: escapeName, file_size: 2 });
  out.traversal.landedOutsideFileDir = existsSync(escapedTarget);
  rmSync(escapedTarget, { force: true });

  out.fetchCount = fetchCalls.length;
  out.fetchUsedFakeHost = fetchCalls.every((u) => u.startsWith("https://api.telegram.org/file/bot"));
  return out;
}
