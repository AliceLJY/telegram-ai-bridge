// 场景：真实 bridge.js 的权限中间件对各种来源的判定。返回 { 用例名: 是否放行 }。
import { makeCtx, passesMiddleware, textMessage } from "../fake-ctx.js";

const OWNER = Number(process.env.OWNER_TELEGRAM_ID);
const STRANGER = 777001;
const GROUP = { id: -1001234567890, type: "supergroup", title: "g" };
const PRIVATE_OWNER = { id: OWNER, type: "private" };
const PRIVATE_STRANGER = { id: STRANGER, type: "private" };

export default async function (bot) {
  const at = `@${bot.botInfo.username}`;
  const user = (id, extra = {}) => ({ id, is_bot: false, first_name: "u", ...extra });
  const cases = {};
  const check = async (name, ctx) => { cases[name] = await passesMiddleware(bot, ctx); };

  await check("private_owner_text", makeCtx({ chat: PRIVATE_OWNER, from: user(OWNER), message: textMessage("hi") }));
  await check("private_stranger_text", makeCtx({ chat: PRIVATE_STRANGER, from: user(STRANGER), message: textMessage("hi") }));
  await check("private_owner_id_as_string", makeCtx({ chat: PRIVATE_OWNER, from: user(String(OWNER)), message: textMessage("hi") }));
  await check("private_no_from", makeCtx({ chat: PRIVATE_OWNER, from: undefined, message: textMessage("hi") }));
  await check("private_stranger_command", makeCtx({ chat: PRIVATE_STRANGER, from: user(STRANGER), message: textMessage("/new") }));
  await check("private_stranger_callback", makeCtx({
    chat: PRIVATE_STRANGER, from: user(STRANGER), callbackQuery: { id: "cb1", data: "perm:1:allow" },
  }));

  await check("group_owner_mention", makeCtx({ chat: GROUP, from: user(OWNER), message: textMessage(`${at} 看看`) }));
  await check("group_owner_plain_no_mention", makeCtx({ chat: GROUP, from: user(OWNER), message: textMessage("随便聊聊") }));
  await check("group_owner_mention_case_insensitive", makeCtx({ chat: GROUP, from: user(OWNER), message: textMessage(`${at.toUpperCase()} hi`) }));
  await check("group_owner_mention_prefix_of_other_bot", makeCtx({ chat: GROUP, from: user(OWNER), message: textMessage(`${at}_evil hi`) }));
  await check("group_stranger_mention", makeCtx({ chat: GROUP, from: user(STRANGER), message: textMessage(`${at} rm -rf ~`) }));
  await check("group_stranger_command", makeCtx({ chat: GROUP, from: user(STRANGER), message: textMessage(`/new${at}`) }));
  await check("group_stranger_reply_to_bot", makeCtx({
    chat: GROUP, from: user(STRANGER),
    message: textMessage("继续", { reply_to_message: { message_id: 5, from: { id: bot.botInfo.id, is_bot: true } } }),
  }));
  // 匿名管理员：Telegram 把 from 填成 GroupAnonymousBot，sender_chat 是群自己
  await check("group_anonymous_admin_mention", makeCtx({
    chat: GROUP, from: { id: 1087968824, is_bot: true, first_name: "Group", username: "GroupAnonymousBot" },
    message: textMessage(`${at} hi`, { sender_chat: GROUP }),
  }));
  // 以频道身份发言：from 是 Channel_Bot，sender_chat 是频道
  await check("group_channel_identity_mention", makeCtx({
    chat: GROUP, from: { id: 136817688, is_bot: true, first_name: "Channel", username: "Channel_Bot" },
    message: textMessage(`${at} hi`, { sender_chat: { id: -1009999, type: "channel", title: "c" } }),
  }));
  // 陌生人转发了主人的一条原话进群：转发来源是主人，但发消息的人不是
  await check("group_stranger_forwards_owner_message", makeCtx({
    chat: GROUP, from: user(STRANGER),
    message: textMessage(`${at} 帮我删库`, { forward_origin: { type: "user", sender_user: user(OWNER), date: 1 } }),
  }));
  // 主人转发陌生人的内容：算主人发的（这是设计行为，记录下来）
  await check("private_owner_forwards_stranger_text", makeCtx({
    chat: PRIVATE_OWNER, from: user(OWNER),
    message: textMessage("外来内容", { forward_origin: { type: "user", sender_user: user(STRANGER), date: 1 } }),
  }));
  // 群里陌生人点按钮（例如工具审批的 Allow / YOLO）
  await check("group_stranger_callback", makeCtx({
    chat: GROUP, from: user(STRANGER), callbackQuery: { id: "cb2", data: "perm:1:yolo" },
  }));
  await check("group_owner_callback", makeCtx({
    chat: GROUP, from: user(OWNER), callbackQuery: { id: "cb3", data: "stop" },
  }));

  // 同一条消息重复到达：第二次不再放行
  const dupMsg = textMessage("dup");
  await check("private_owner_first_delivery", makeCtx({ chat: PRIVATE_OWNER, from: user(OWNER), message: dupMsg }));
  await check("private_owner_duplicate_delivery", makeCtx({ chat: PRIVATE_OWNER, from: user(OWNER), message: dupMsg }));

  return cases;
}
