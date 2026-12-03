// 边界与安全测试 ⑤：连发消息、取消、出错后的状态。
// 覆盖 flush-gate.js（合并与排队）、rate-limiter.js（入站限流），
// 以及 commands/index.js 里 /new、/cancel、Stop、取消排队这几个会动排队与在途任务的入口。
import { afterEach, describe, expect, spyOn, test } from "bun:test";

import { createFlushGate } from "./flush-gate.js";
import { createRateLimiter } from "./rate-limiter.js";
import { registerCommands } from "./commands/index.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

describe("FlushGate 排队", () => {
  test("处理函数抛错后闸门复位：错误不吞掉，处理中排进来的消息照样会处理，下一条消息照常进", async () => {
    const gate = createFlushGate({ batchDelayMs: 5 });
    const calls = [];
    const release = deferred();
    let first = true;
    const processFn = async (_ctx, prompt) => {
      calls.push(prompt);
      if (first) {
        first = false;
        await release.promise;
        throw new Error("boom");
      }
    };

    // 抛错发生在合并窗口的定时器回调里（真实进程里由 bridge.js 的 unhandledRejection 兜底记日志）。
    // 这里把那一个定时器接过来自己调，确认错误确实被抛出来，而不是悄悄吞掉
    const realSetTimeout = globalThis.setTimeout;
    let timerCb = null;
    globalThis.setTimeout = (fn) => { timerCb = fn; return 0; };
    try {
      await gate.enqueue(1, { ctx: { n: 1 }, prompt: "a" }, processFn);
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    const run = timerCb();
    expect(gate.isProcessing(1)).toBe(true);
    await gate.enqueue(1, { ctx: { n: 2 }, prompt: "b" }, processFn);
    expect(gate.getPendingCount(1)).toBe(1);
    release.resolve();
    await expect(run).rejects.toThrow("boom");
    expect(calls).toEqual(["a", "b"]);
    expect(gate.isProcessing(1)).toBe(false);

    await gate.enqueue(1, { ctx: { n: 3 }, prompt: "c" }, processFn);
    await sleep(20);
    expect(calls).toEqual(["a", "b", "c"]);
  });

  test("合并窗口里清空排队（/new 的做法）：窗口到点后什么都不处理", async () => {
    const gate = createFlushGate({ batchDelayMs: 10 });
    const calls = [];
    const processFn = async (_ctx, prompt) => { calls.push(prompt); };
    await gate.enqueue(7, { ctx: {}, prompt: "旧会话的话" }, processFn);
    expect(gate.clearBuffer(7)).toBe(1);
    await sleep(30);
    expect(calls).toEqual([]);
    expect(gate.isProcessing(7)).toBe(false);
  });

  test("处理中清空排队：当前任务结束后不再接着处理被清掉的消息", async () => {
    const gate = createFlushGate({ batchDelayMs: 5 });
    const calls = [];
    const release = deferred();
    const processFn = async (_ctx, prompt) => {
      calls.push(prompt);
      if (calls.length === 1) await release.promise;
    };
    await gate.enqueue(7, { ctx: {}, prompt: "第一条" }, processFn);
    await sleep(15);
    await gate.enqueue(7, { ctx: {}, prompt: "排队 1" }, processFn);
    await gate.enqueue(7, { ctx: {}, prompt: "排队 2" }, processFn);
    expect(gate.clearBuffer(7)).toBe(2);
    expect(gate.clearBuffer(7)).toBe(0);
    release.resolve();
    await sleep(20);
    expect(calls).toEqual(["第一条"]);
  });

  test("满了就丢新来的，已排的按到达顺序合并，回复用最后一条的上下文", async () => {
    const dropped = [];
    const buffered = [];
    const gate = createFlushGate({
      batchDelayMs: 5,
      maxBufferSize: 2,
      onBuffered: async (chatId) => buffered.push(chatId),
      onDropped: async (chatId, ctx) => dropped.push(ctx.tag),
    });
    const calls = [];
    const release = deferred();
    const processFn = async (ctx, prompt) => {
      calls.push({ tag: ctx.tag, prompt });
      if (calls.length === 1) await release.promise;
    };
    await gate.enqueue(3, { ctx: { tag: "m0" }, prompt: "m0" }, processFn);
    await sleep(15);
    for (const tag of ["m1", "m2", "m3", "m4"]) {
      await gate.enqueue(3, { ctx: { tag }, prompt: tag }, processFn);
    }
    expect(buffered).toEqual([3, 3]);
    expect(dropped).toEqual(["m3", "m4"]);
    release.resolve();
    await sleep(20);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual({ tag: "m2", prompt: "[消息 1]\nm1\n\n[消息 2]\nm2" });
  });

  test("不同聊天互不排队：一个群在处理时，另一个聊天的消息照常进", async () => {
    const gate = createFlushGate({ batchDelayMs: 5 });
    const calls = [];
    const release = deferred();
    const processFn = async (_ctx, prompt) => {
      calls.push(prompt);
      if (prompt === "群") await release.promise;
    };
    await gate.enqueue(-100, { ctx: {}, prompt: "群" }, processFn);
    await sleep(15);
    await gate.enqueue(42, { ctx: {}, prompt: "私聊" }, processFn);
    await sleep(15);
    expect(calls).toEqual(["群", "私聊"]);
    expect(gate.getPendingCount(-100)).toBe(0);
    release.resolve();
    await sleep(5);
  });

  test("回调抛错不影响排队（onBuffered / onDropped 出错被吃掉）", async () => {
    const gate = createFlushGate({
      batchDelayMs: 5,
      maxBufferSize: 1,
      onBuffered: async () => { throw new Error("send failed"); },
      onDropped: async () => { throw new Error("send failed"); },
    });
    const release = deferred();
    const calls = [];
    const processFn = async (_ctx, prompt) => {
      calls.push(prompt);
      if (calls.length === 1) await release.promise;
    };
    await gate.enqueue(5, { ctx: {}, prompt: "a" }, processFn);
    await sleep(15);
    await gate.enqueue(5, { ctx: {}, prompt: "b" }, processFn);
    await gate.enqueue(5, { ctx: {}, prompt: "c" }, processFn);
    release.resolve();
    await sleep(20);
    expect(calls).toEqual(["a", "b"]);
  });
});

describe("入站限流", () => {
  let nowSpy = null;
  afterEach(() => { nowSpy?.mockRestore(); nowSpy = null; });

  test("窗口内超过上限就挡，等最早一条过期后再放行；各聊天分开计数", () => {
    let now = 1_000_000;
    nowSpy = spyOn(Date, "now").mockImplementation(() => now);
    const rl = createRateLimiter({ maxRequests: 3, windowMs: 1000 });
    expect([rl.isAllowed(1), rl.isAllowed(1), rl.isAllowed(1)]).toEqual([true, true, true]);
    expect(rl.isAllowed(1)).toBe(false);
    expect(rl.isAllowed(2)).toBe(true); // 别的聊天不受影响
    expect(rl.retryAfterMs(1)).toBe(1000);

    now += 400;
    expect(rl.isAllowed(1)).toBe(false); // 被挡的不计入
    expect(rl.retryAfterMs(1)).toBe(600);

    now += 601;
    expect(rl.isAllowed(1)).toBe(true);
    expect(rl.remaining(1)).toBe(2); // 前三条同一时刻进来、一起过期
    rl.reset(1);
    expect(rl.remaining(1)).toBe(3);
  });

  test("现状：数字和字符串形式的同一个聊天 ID 分开计数", () => {
    const rl = createRateLimiter({ maxRequests: 1, windowMs: 60_000 });
    expect(rl.isAllowed(-100)).toBe(true);
    expect(rl.isAllowed(-100)).toBe(false);
    // bridge.js 只传 ctx.chat.id（数字），所以眼下不会被绕过；记下来防以后改调用方时踩到
    expect(rl.isAllowed("-100")).toBe(true);
  });
});

describe("/new、/cancel、Stop、取消排队（commands/index.js）", () => {
  function setup() {
    const commands = new Map();
    const callbacks = new Map();
    const bot = {
      command: (name, handler) => commands.set(name, handler),
      callbackQuery: (pattern, handler) => callbacks.set(String(pattern), handler),
    };
    const chatAbortControllers = new Map();
    const pendingPermissions = new Map();
    const chatPermState = new Map();
    const gate = createFlushGate({ batchDelayMs: 5 });
    const deleted = [];
    const rejectedTasks = [];
    registerCommands(bot, {
      chatAbortControllers,
      pendingPermissions,
      chatPermState,
      flushGate: gate,
      deleteSession: (chatId, reason) => deleted.push({ chatId, reason }),
      getAdapter: () => ({ label: "Claude", icon: "🟣" }),
      markTaskRejected: (taskId) => rejectedTasks.push(taskId),
    });
    function ctxFor(chatId) {
      const ctx = { chat: { id: chatId }, from: { id: 1 }, replies: [], answers: [], edits: [] };
      ctx.reply = async (text) => { ctx.replies.push(text); };
      ctx.answerCallbackQuery = async (a) => { ctx.answers.push(a); };
      ctx.editMessageReplyMarkup = async () => {};
      ctx.editMessageText = async (t) => { ctx.edits.push(t); };
      return ctx;
    }
    function addPerm(id, chatId, taskId = null) {
      const decisions = [];
      pendingPermissions.set(id, {
        chatId, taskId, toolName: "Bash", toolUseID: `t${id}`,
        cleanup: () => {},
        resolve: (d) => decisions.push(d),
      });
      return decisions;
    }
    return { commands, callbacks, chatAbortControllers, pendingPermissions, chatPermState, gate, deleted, rejectedTasks, ctxFor, addPerm };
  }

  async function busyGate(gate, chatId, queued) {
    const release = deferred();
    const calls = [];
    const fn = async (_ctx, prompt) => { calls.push(prompt); if (calls.length === 1) await release.promise; };
    await gate.enqueue(chatId, { ctx: {}, prompt: "在跑的" }, fn);
    await sleep(15);
    for (const p of queued) await gate.enqueue(chatId, { ctx: {}, prompt: p }, fn);
    return { release, calls };
  }

  test("/new：停掉在跑的任务、拒掉挂着的审批、清空排队、解绑会话，别的聊天不受影响", async () => {
    const s = setup();
    const ac = new AbortController();
    const other = new AbortController();
    s.chatAbortControllers.set(10, ac);
    s.chatAbortControllers.set(20, other);
    s.chatPermState.set(10, { yolo: true });
    const mine = s.addPerm(1, 10, "task-1");
    const theirs = s.addPerm(2, 20);
    const { release, calls } = await busyGate(s.gate, 10, ["排队 1", "排队 2"]);

    const ctx = s.ctxFor(10);
    await s.commands.get("new")(ctx);

    expect(ac.signal.aborted).toBe(true);
    expect(other.signal.aborted).toBe(false);
    expect(s.chatAbortControllers.has(10)).toBe(false);
    expect(mine).toEqual([{ behavior: "deny", message: "会话已重置", toolUseID: "t1" }]);
    expect(s.rejectedTasks).toEqual(["task-1"]);
    expect(theirs).toEqual([]);
    expect(s.pendingPermissions.has(2)).toBe(true);
    expect(s.chatPermState.has(10)).toBe(false);
    expect(s.deleted).toEqual([{ chatId: 10, reason: "/new-command" }]);
    expect(ctx.replies[0]).toContain("已清理 2 条排队消息");

    release.resolve();
    await sleep(20);
    expect(calls).toEqual(["在跑的"]); // 旧排队消息没有灌进新会话
  });

  test("/cancel：只停当前任务，排队与会话映射都保留", async () => {
    const s = setup();
    const ac = new AbortController();
    s.chatAbortControllers.set(10, ac);
    const decisions = s.addPerm(1, 10);
    const { release, calls } = await busyGate(s.gate, 10, ["接着问"]);

    const ctx = s.ctxFor(10);
    await s.commands.get("cancel")(ctx);
    expect(ac.signal.aborted).toBe(true);
    expect(decisions[0].behavior).toBe("deny");
    expect(s.deleted).toEqual([]);
    expect(ctx.replies[0]).toContain("已停止当前任务");

    // 没有在跑的任务时再按一次
    const again = s.ctxFor(10);
    await s.commands.get("cancel")(again);
    expect(again.replies[0]).toBe("当前没有运行中的任务。");

    release.resolve();
    await sleep(20);
    expect(calls).toEqual(["在跑的", "接着问"]);
  });

  test("Stop 按钮与取消排队按钮只作用于按下它的那个聊天", async () => {
    const s = setup();
    const a = new AbortController();
    const b = new AbortController();
    s.chatAbortControllers.set(10, a);
    s.chatAbortControllers.set(20, b);
    const gateA = await busyGate(s.gate, 10, ["A 排队"]);
    const gateB = await busyGate(s.gate, 20, ["B 排队"]);

    const stopCtx = s.ctxFor(20);
    await s.callbacks.get("stop")(stopCtx);
    expect(b.signal.aborted).toBe(true);
    expect(a.signal.aborted).toBe(false);
    expect(stopCtx.answers[0]).toEqual({ text: "⏹ 已停止" });

    const clearCtx = s.ctxFor(20);
    await s.callbacks.get("queue:clear")(clearCtx);
    expect(clearCtx.answers[0].text).toContain("已取消 1 条排队消息");
    expect(s.gate.getPendingCount(10)).toBe(1);

    const emptyCtx = s.ctxFor(20);
    await s.callbacks.get("queue:clear")(emptyCtx);
    expect(emptyCtx.answers[0]).toEqual({ text: "队列已空" });

    gateA.release.resolve();
    gateB.release.resolve();
    await sleep(20);
    expect(gateA.calls).toEqual(["在跑的", "A 排队"]);
    expect(gateB.calls).toEqual(["在跑的"]);
  });
});
