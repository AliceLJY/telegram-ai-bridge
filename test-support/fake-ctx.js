// 测试专用：造 grammy ctx 的最小替身，只带中间件和处理函数用得到的字段。
export function makeCtx({ chat, from, message = null, callbackQuery = null, api = {} } = {}) {
  const replies = [];
  return {
    chat,
    from,
    message,
    callbackQuery,
    replies,
    api,
    reply: async (text, opts) => { replies.push({ text, opts }); return { message_id: replies.length }; },
    answerCallbackQuery: async () => {},
    editMessageReplyMarkup: async () => {},
    editMessageText: async () => {},
  };
}

let nextMessageId = 1000;
export function textMessage(text, extra = {}) {
  nextMessageId += 1;
  return { message_id: nextMessageId, date: Math.floor(Date.now() / 1000), text, ...extra };
}

// 跑一遍 bridge.js 注册的全局中间件，返回它有没有放行（调用 next）。
export async function passesMiddleware(bot, ctx) {
  let passed = false;
  for (const mw of bot.middlewares) {
    passed = false;
    await mw(ctx, async () => { passed = true; });
    if (!passed) return false;
  }
  return passed;
}
