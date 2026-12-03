// 长回复上限的补充测试：按 bridge 真实发送顺序验证每段转成 HTML 后不超 Telegram 4096。
import { describe, expect, test } from "bun:test";

import { splitTelegramChunks } from "./output-relay.js";
import { markdownToTelegramHTML } from "./markdown-to-tg.js";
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
