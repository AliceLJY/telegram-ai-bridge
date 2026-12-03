// 场景：Discuss 白名单群（DISCUSS_CHAT_IDS 含本群）里，真实 bridge.js 中间件对各种「bot 身份」的放行判定。
// 需要用 env DISCUSS_CHAT_IDS=<GROUP.id> 跑。返回 { 用例名: 是否放行 }。
import { makeCtx, passesMiddleware, textMessage } from "../fake-ctx.js";

const OWNER = Number(process.env.OWNER_TELEGRAM_ID);
export const DISCUSS_GROUP_ID = -1001234567890;
const GROUP = { id: DISCUSS_GROUP_ID, type: "supergroup", title: "g" };
const CHANNEL = { id: -1009999, type: "channel", title: "c" };
// 下面三个是测试数据里的 Telegram 服务账号身份，业务代码不按这些 ID 判断
const ANON_ADMIN = { id: 1087968824, is_bot: true, first_name: "Group", username: "GroupAnonymousBot" };
const CHANNEL_BOT = { id: 136817688, is_bot: true, first_name: "Channel", username: "Channel_Bot" };
const SERVICE_USER = { id: 777000, is_bot: false, first_name: "Telegram" };
const PEER_BOT = { id: 880001, is_bot: true, first_name: "peer", username: "peer_helper_bot" };

export default async function (bot) {
  const at = `@${bot.botInfo.username}`;
  const replyTo = { reply_to_message: { message_id: 5, from: { id: bot.botInfo.id, is_bot: true } } };
  const cases = {};
  const check = async (name, from, text, extra = {}) => {
    cases[name] = await passesMiddleware(bot, makeCtx({ chat: GROUP, from, message: textMessage(text, extra) }));
  };

  await check("anon_admin_mention", ANON_ADMIN, `${at} 帮我跑一下`, { sender_chat: GROUP });
  await check("anon_admin_reply_to_bot", ANON_ADMIN, "继续", { sender_chat: GROUP, ...replyTo });
  await check("channel_identity_mention", CHANNEL_BOT, `${at} 帮我跑一下`, { sender_chat: CHANNEL });
  await check("channel_identity_reply_to_bot", CHANNEL_BOT, "继续", { sender_chat: CHANNEL, ...replyTo });
  await check("auto_forward_channel_post_mention", SERVICE_USER, `${at} 帮我跑一下`, { sender_chat: CHANNEL, is_automatic_forward: true });
  // 服务账号用户名但消息没带 sender_chat（防御：按用户名也不算「其他 bot」）
  await check("service_username_without_sender_chat", { ...ANON_ADMIN }, `${at} hi`);
  await check("channel_bot_username_without_sender_chat", { ...CHANNEL_BOT }, `${at} hi`);
  // 普通 bot 账号点名本 bot：仓里没有同伴 bot 名单，现状仍放行（剩余敞口，记录在案）
  await check("plain_bot_mention", PEER_BOT, `${at} 你怎么看`);
  await check("plain_bot_reply_to_bot", PEER_BOT, "补充一点", replyTo);
  // 普通 bot 带 sender_chat（代表某个聊天发言）也不走这条放行
  await check("plain_bot_with_sender_chat", PEER_BOT, `${at} hi`, { sender_chat: CHANNEL });
  // 对照：人类陌生人不放行；主人照常
  await check("human_stranger_mention", { id: 777001, is_bot: false, first_name: "s" }, `${at} hi`);
  await check("owner_mention", { id: OWNER, is_bot: false, first_name: "o" }, `${at} hi`);
  return cases;
}
