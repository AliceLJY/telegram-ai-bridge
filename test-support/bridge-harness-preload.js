// 测试专用：把 grammy 换成假的 Bot，让 bridge.js 能在子进程里加载、但不连 Telegram。
// 用法（由 bridge-harness.js 代劳）：
//   HARNESS_SCENARIO=<场景模块路径> bun --preload ./test-support/bridge-harness-preload.js bridge.js
// bridge.js 跑到最后 await bot.start() 时，假 Bot 会 import 场景模块、把自己交给它，
// 场景跑完把结果按一行 JSON（前缀 HARNESS_RESULT:）打到 stdout，然后退出进程。
import { plugin } from "bun";

class FakeGrammyError extends Error {}

class FakeInlineKeyboard {
  constructor() { this.inline_keyboard = [[]]; }
  text(label, data) { this.inline_keyboard[this.inline_keyboard.length - 1].push({ text: label, callback_data: data }); return this; }
  row() { this.inline_keyboard.push([]); return this; }
}

class FakeInputFile {
  constructor(data, filename) { this.data = data; this.filename = filename; }
}

class FakeBot {
  constructor(token) {
    this.token = token;
    this.middlewares = [];
    this.handlers = [];
    this.commands = new Map();
    this.callbacks = [];
    this.botInfo = { id: 990001, is_bot: true, username: "harness_bridge_bot" };
    this.apiCalls = [];
    const calls = this.apiCalls;
    this.api = new Proxy({}, {
      get(_t, method) {
        return async (...args) => { calls.push({ method: String(method), args }); return { message_id: 1 }; };
      },
    });
  }
  use(fn) { this.middlewares.push(fn); }
  on(filter, fn) { this.handlers.push({ filter, fn }); }
  command(name, fn) {
    for (const n of Array.isArray(name) ? name : [name]) this.commands.set(n, fn);
  }
  callbackQuery(trigger, fn) { this.callbacks.push({ trigger, fn }); }
  catch() {}
  async init() {}
  stop() {}
  async start() {
    const scenarioPath = process.env.HARNESS_SCENARIO;
    let result;
    try {
      const mod = await import(scenarioPath);
      result = { ok: true, data: await mod.default(this) };
    } catch (error) {
      result = { ok: false, error: String(error?.stack || error) };
    }
    process.stdout.write(`\nHARNESS_RESULT:${JSON.stringify(result)}\n`);
    process.exit(0);
  }
}

plugin({
  name: "fake-grammy",
  setup(build) {
    build.module("grammy", () => ({
      loader: "object",
      exports: {
        Bot: FakeBot,
        InlineKeyboard: FakeInlineKeyboard,
        InputFile: FakeInputFile,
        GrammyError: FakeGrammyError,
      },
    }));
  },
});
