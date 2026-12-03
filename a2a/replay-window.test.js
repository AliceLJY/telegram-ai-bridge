// 重放窗口：入站允许时间戳超前 MAX_CLOCK_SKEW_MS、ttl 最大 MAX_TTL_SECONDS，
// 去重表必须至少记住这么久，否则同一个包在有效期内还能被处理第二次。
import { afterEach, describe, expect, test } from "bun:test";

import { MAX_CLOCK_SKEW_MS, MAX_TTL_SECONDS, createEnvelope, validateEnvelope } from "./envelope.js";
import { LoopGuard } from "./loop-guard.js";

const realNow = Date.now;
afterEach(() => { Date.now = realNow; });

// 与 bus.js handleInbound 相同的顺序：先校验，再过 loop-guard
function inbound(guard, envelope) {
  if (validateEnvelope(envelope)) return "rejected";
  return guard.shouldProcess(envelope).allow ? "processed" : "blocked";
}

describe("A2A 去重窗口覆盖整个有效期", () => {
  for (const [label, aheadMs] of [["时间戳不超前", 0], ["时间戳超前到上限", MAX_CLOCK_SKEW_MS]]) {
    test(`${label}、ttl 取上限：有效期内任何时刻重放都不会被处理第二次`, () => {
      const t0 = realNow();
      let now = t0;
      Date.now = () => now;
      const guard = new LoopGuard();
      try {
        const env = {
          ...createEnvelope({ sender: "codex", chatId: -1001, generation: 0, content: "hi", ttlSeconds: MAX_TTL_SECONDS }),
          timestamp: new Date(t0 + aheadMs).toISOString(),
        };
        expect(inbound(guard, env)).toBe("processed");
        const expiresAt = t0 + aheadMs + MAX_TTL_SECONDS * 1000;
        const seen = [];
        for (now = t0 + 1000; now < expiresAt; now += 1000) seen.push(inbound(guard, { ...env }));
        expect(seen.filter((s) => s === "processed")).toEqual([]);
        now = expiresAt;
        expect(inbound(guard, { ...env })).toBe("rejected");
      } finally {
        guard.stop();
      }
    });
  }
});
