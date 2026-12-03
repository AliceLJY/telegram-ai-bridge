// 边界与安全测试 ④：长回复切分（output-relay.js 的 splitTelegramChunks / sendFinalResult）。
// Telegram 单条消息上限 4096 字符（按 UTF-16 计），bridge 以 4000 为切分阈值。
import { describe, expect, test } from "bun:test";

import { sendFinalResult, splitTelegramChunks } from "./output-relay.js";
import { hasMarkdownFormatting, markdownToTelegramHTML } from "./markdown-to-tg.js";
import { protectFileReferences } from "./file-ref-protect.js";

const TG_LIMIT = 4096;

function hasLoneSurrogate(s) {
  return /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);
}

describe("splitTelegramChunks", () => {
  test("不超阈值原样一段；空字符串也是一段空串（调用方要自己挡）", () => {
    expect(splitTelegramChunks("x".repeat(4000))).toEqual(["x".repeat(4000)]);
    expect(splitTelegramChunks("")).toEqual([""]);
  });

  test("超长纯文本：每段都不超上限，拼回去内容不丢（只去掉切点处的换行）", () => {
    const lines = Array.from({ length: 900 }, (_, i) => `第 ${i} 行，一些内容 some text`);
    const text = lines.join("\n");
    const chunks = splitTelegramChunks(text);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(TG_LIMIT);
    expect(chunks.join("\n")).toBe(text);
  });

  test("没有任何换行的超长文本硬切，每段不超上限、总长不变", () => {
    const text = "a".repeat(12345);
    const chunks = splitTelegramChunks(text);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(4000);
    expect(chunks.join("")).toBe(text);
  });

  test("切在代码块中间：每段的 ``` 都成对，补上的围栏也不让单段超过上限", () => {
    const code = Array.from({ length: 600 }, (_, i) => `const v${i} = ${i}; // ${"x".repeat(5)}`).join("\n");
    const text = `说明\n\n\`\`\`js\n${code}\n\`\`\`\n\n结尾`;
    const chunks = splitTelegramChunks(text);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect((c.match(/^```/gm) || []).length % 2).toBe(0);
      expect(c.length).toBeLessThanOrEqual(TG_LIMIT);
    }
  });

  // 疑似 bug：硬切按 UTF-16 下标切，emoji 这类四字节字符会被劈成两半，
  // 两段各留半个代理对，Telegram 会显示乱码或拒收。
  test.failing("硬切不应当把 emoji 劈成半个代理对", () => {
    const text = "x" + "😀".repeat(3000);
    for (const c of splitTelegramChunks(text)) expect(hasLoneSurrogate(c)).toBe(false);
  });

  // 疑似 bug：sendLong 先按 4000 字符切，再对每段做 Markdown→HTML 转换；
  // 转换会把 < > & 扩成实体，一段 4000 字符的文本可以变成远超 4096 的 HTML，
  // Telegram 回「message is too long」（不属于 parse 错误，不会降级纯文本），这一段就丢了。
  test.failing("转成 HTML 之后每段也不应当超过 Telegram 上限", () => {
    const text = "**比较结果**\n" + Array.from({ length: 800 }, () => "a<b && c>d").join("\n");
    expect(hasMarkdownFormatting(text)).toBe(true);
    for (const c of splitTelegramChunks(text, 4000)) {
      expect(markdownToTelegramHTML(protectFileReferences(c)).length).toBeLessThanOrEqual(TG_LIMIT);
    }
  });
});

describe("sendFinalResult 的边界", () => {
  function harness(resultText, { resultSuccess = true } = {}) {
    const replies = [];
    const longs = [];
    const docs = [];
    const finals = [];
    const ctx = { message: { message_id: 7 }, reply: async (t, o) => replies.push({ t, o }) };
    class KB {
      constructor() { this.buttons = []; }
      text(label, data) { this.buttons.push({ label, data }); return this; }
    }
    return sendFinalResult({
      ctx,
      chatId: 1,
      adapterLabel: "CC",
      resultText,
      resultSuccess,
      finalizeSuccess: (s) => finals.push(["ok", s]),
      finalizeFailure: (s, c) => finals.push(["fail", s, c]),
      summarizeText: (t) => String(t ?? "").slice(0, 20),
      detectQuickReplies: (t) => (t.endsWith("吗？") ? ["好", "x".repeat(80)] : null),
      InlineKeyboard: KB,
      sendLong: async (_ctx, t) => longs.push(t),
      sendDocument: async (_c, buf, name) => docs.push({ name, size: buf.length }),
      protectFileReferences,
      hasMarkdownFormatting: () => false,
      markdownToTelegramHTML: (t) => t,
      withRetry: (fn) => fn(),
    }).then(() => ({ replies, longs, docs, finals }));
  }

  test("空回复：发一句「无输出」而不是空消息，任务按成功收尾", async () => {
    for (const empty of ["", null, undefined]) {
      const r = await harness(empty);
      expect(r.replies).toHaveLength(1);
      expect(r.replies[0].t).toBe("CC 无输出。");
      expect(r.longs).toEqual([]);
      expect(r.finals[0][0]).toBe("ok");
    }
  });

  test("失败时只发归类后的一句话，不把整屏错误原样回传", async () => {
    const trace = `Error: boom\n${"    at frame (/srv/deploy-secret/path.js:1:1)\n".repeat(200)}`;
    const r = await harness(trace, { resultSuccess: false });
    expect(r.longs).toHaveLength(1);
    expect(r.longs[0].length).toBeLessThan(300);
    expect(r.longs[0]).not.toContain("/srv/deploy-secret");
    expect(r.finals[0][0]).toBe("fail");
  });

  test("快捷回复按钮的 callback_data 截到 64 字节以内（多字节字符也不超）", async () => {
    const r = await harness("要继续这样做吗？");
    const kb = r.replies[0].o.reply_markup;
    for (const b of kb.buttons) expect(Buffer.byteLength(b.data, "utf8")).toBeLessThanOrEqual(64);
  });

  test("代码占比高的超长回复改发附件，预览不超上限", async () => {
    const text = "```py\n" + "print(1)\n".repeat(800) + "```";
    const r = await harness(text);
    expect(r.docs).toEqual([{ name: "output.py", size: Buffer.byteLength(text) }]);
    expect(r.replies[0].t.length).toBeLessThanOrEqual(TG_LIMIT);
  });
});
