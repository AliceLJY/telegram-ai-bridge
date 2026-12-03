// 长回复上限的补充测试：按 bridge 真实发送顺序验证每段转成 HTML 后不超 Telegram 4096。
import { describe, expect, test } from "bun:test";

import { sendFinalResult, splitTelegramChunks } from "./output-relay.js";
import { hasMarkdownFormatting, markdownToTelegramHTML } from "./markdown-to-tg.js";
import { protectFileReferences } from "./file-ref-protect.js";

const TG_LIMIT = 4096;

// 固定种子的线性同余随机数，结果可复现
function makeRandom(seed) {
  let s = seed;
  return () => {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    return s / 0x7fffffff;
  };
}

const PIECES = [
  "a", "b", " ", "\n", "\n\n", "*", "**", "_", "__", "~~", "`", "```", "```js\n",
  "[", "](", "http://x.io/?a=1&b=2", ")", "<", ">", "&", "😀", "🇨🇳", "中", "README.md", "> ", "# ",
];

describe("splitTelegramChunks 随机 Markdown", () => {
  // 曾经的 bug：量长度时对每段又套了一次 protectFileReferences，
  // 它遇到不成对的反引号时不是幂等的，量出来的 HTML 比真正发出去的短，个别段超过 4096。
  test("按 sendLong 的顺序（先保护全文、再切、每段只转 HTML）每段都不超过 4096", () => {
    const rnd = makeRandom(12345);
    const over = [];
    for (let k = 0; k < 400; k++) {
      const len = 3000 + Math.floor(rnd() * 30000);
      let s = "";
      while (s.length < len) s += PIECES[Math.floor(rnd() * PIECES.length)];
      const chunks = splitTelegramChunks(protectFileReferences(s), 4000);
      for (const c of chunks) {
        const size = markdownToTelegramHTML(c).length;
        if (size > TG_LIMIT) over.push({ doc: k, size });
      }
    }
    expect(over).toEqual([]);
  });
});

describe("sendFinalResult 带快捷回复按钮", () => {
  function harness(resultText) {
    const replies = [];
    const longs = [];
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
      resultSuccess: true,
      finalizeSuccess: () => {},
      finalizeFailure: () => {},
      summarizeText: (t) => String(t ?? "").slice(0, 20),
      detectQuickReplies: (t) => (/1\. 继续\n2\. 算了$/.test(t) ? ["1. 继续", "2. 算了"] : null),
      InlineKeyboard: KB,
      sendLong: async (_ctx, t) => longs.push(t),
      sendDocument: async () => {},
      protectFileReferences,
      hasMarkdownFormatting,
      markdownToTelegramHTML,
      withRetry: (fn) => fn(),
    }).then(() => ({ replies, longs }));
  }

  // 曾经的 bug：这一支只看原文 ≤4000 就整条转 HTML 发出，不分段；
  // 原文 3626 字的回复转成 HTML 有 6989 字，Telegram 拒收且不会降级，整条回复丢失。
  test("原文不超 4000 但转成 HTML 超 4096：分段发，按钮只挂在最后一段，每段不超 4096", async () => {
    const text = "**结果**\n" + "x < y && z > w\n".repeat(240) + "\n\n要继续吗？\n1. 继续\n2. 算了";
    expect(text.length).toBeLessThanOrEqual(4000);
    expect(markdownToTelegramHTML(text).length).toBeGreaterThan(TG_LIMIT);
    const r = await harness(text);
    expect(r.longs).toEqual([]);
    expect(r.replies.length).toBeGreaterThan(1);
    for (const m of r.replies) expect(m.t.length).toBeLessThanOrEqual(TG_LIMIT);
    const withKb = r.replies.filter((m) => m.o?.reply_markup);
    expect(withKb).toHaveLength(1);
    expect(withKb[0]).toBe(r.replies[r.replies.length - 1]);
    expect(withKb[0].o.reply_markup.buttons.map((b) => b.label)).toEqual(["1. 继续", "2. 算了"]);
    // 只有第一段引用原消息
    expect(r.replies[0].o.reply_parameters?.message_id).toBe(7);
    for (const m of r.replies.slice(1)) expect(m.o.reply_parameters).toBeUndefined();
    // 内容不丢：每段都是 HTML，最后一段带着选项
    expect(r.replies[r.replies.length - 1].t).toContain("2. 算了");
    expect(r.replies.every((m) => m.o.parse_mode === "HTML")).toBe(true);
  });

  test("不超长时与原来完全一致：一条 HTML 消息，带按钮、引用原消息", async () => {
    const text = "**结果**\n" + "x < y\n".repeat(20) + "\n\n要继续吗？\n1. 继续\n2. 算了";
    const r = await harness(text);
    expect(r.replies).toHaveLength(1);
    expect(r.replies[0].t).toBe(markdownToTelegramHTML(text));
    expect(r.replies[0].o.parse_mode).toBe("HTML");
    expect(r.replies[0].o.reply_parameters.message_id).toBe(7);
    expect(r.replies[0].o.reply_markup.buttons).toHaveLength(2);
    expect(r.longs).toEqual([]);
  });

  test("不超长且没有 Markdown：一条纯文本消息，带按钮", async () => {
    const text = "普通回复\n\n要继续吗？\n1. 继续\n2. 算了";
    const r = await harness(text);
    expect(r.replies).toHaveLength(1);
    expect(r.replies[0].t).toBe(text);
    expect(r.replies[0].o.parse_mode).toBeUndefined();
    expect(r.replies[0].o.reply_markup.buttons).toHaveLength(2);
  });
});
