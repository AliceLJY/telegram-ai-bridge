// 场景：按钮回调只接受主人。真实 bridge.js 中间件 + 真实注册的回调处理器，
// 各种来源按 10 种回调，记录是否穿过中间件、是否进了处理器、给按的人回了什么、有没有往聊天里发消息。
import { makeCtx, passesMiddleware } from "../fake-ctx.js";

const OWNER = Number(process.env.OWNER_TELEGRAM_ID);
const STRANGER = 777001;
const GROUP = { id: -1001234567890, type: "supergroup", title: "g" };
const DATAS = [
  "perm:1:yolo", "perm:1:allow", "stop", "queue:clear", "model:__default__",
  "effort:__default__", "resume:abc:claude", "peek:abc:claude", "reply:继续", "ask:0:选项A",
];

export default async function (bot) {
  const user = (id) => ({ id, is_bot: false, first_name: "u" });
  const sources = {
    group_stranger: { chat: GROUP, from: user(STRANGER) },
    group_no_from: { chat: GROUP, from: undefined },
    private_stranger: { chat: { id: STRANGER, type: "private" }, from: user(STRANGER) },
    private_no_from: { chat: { id: OWNER, type: "private" }, from: undefined },
  };
  const out = {};
  for (const [label, src] of Object.entries(sources)) {
    out[label] = {};
    for (const data of DATAS) {
      const answers = [];
      let handled = false;
      const ctx = makeCtx({ ...src, callbackQuery: { id: "x", data } });
      ctx.answerCallbackQuery = async (a) => { answers.push(a?.text ?? a ?? ""); };
      const passed = await passesMiddleware(bot, ctx);
      if (passed) {
        const cb = bot.callbacks.find((c) => (typeof c.trigger === "string" ? c.trigger === data : c.trigger.test(data)));
        if (cb) { try { await cb.fn(ctx); } catch {} handled = true; }
      }
      out[label][data] = { passed, handled, answers, replies: ctx.replies.length };
    }
  }
  // 主人在群里、私聊里按按钮照常进处理器（stop 无任务时回「没有运行中的任务」）
  for (const [label, chat] of [["group_owner", GROUP], ["private_owner", { id: OWNER, type: "private" }]]) {
    const answers = [];
    const ctx = makeCtx({ chat, from: user(OWNER), callbackQuery: { id: "y", data: "stop" } });
    ctx.answerCallbackQuery = async (a) => { answers.push(a?.text ?? a ?? ""); };
    const passed = await passesMiddleware(bot, ctx);
    if (passed) await bot.callbacks.find((c) => c.trigger === "stop").fn(ctx);
    out[label] = { passed, answers };
  }
  out.botApiSendCalls = bot.apiCalls.filter((c) => c.method.startsWith("send")).length;
  return out;
}
