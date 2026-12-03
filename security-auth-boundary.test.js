// 边界与安全测试 ①：谁能用这个桥。
// 权限中间件写在 bridge.js 里、不单独导出，所以这里用 test-support/bridge-harness.js
// 在子进程里加载真实的 bridge.js（grammy 桩掉、HOME 与各库指到临时目录、不联网），
// 再把各种来源的假消息喂给真实中间件，看它放不放行。
//
// 约定：test.failing 写的是「应当如此」的安全性质，现状不满足所以预期失败；
// 修好之后它会转红，提醒把 test.failing 改回 test。
import { describe, expect, test } from "bun:test";
import { join } from "path";

import { HARNESS_OWNER_ID, runBridgeScenario } from "./test-support/bridge-harness.js";
import { registerCommands } from "./commands/index.js";
import {
  getDiscussTargeting,
  shouldAllowBotDiscussDirectMessage,
  shouldProbeDiscussMessage,
} from "./discuss-mode.js";

const SCENARIOS = join(import.meta.dir, "test-support", "scenarios");

let authCache = null;
function authCases() {
  if (!authCache) {
    const run = runBridgeScenario(join(SCENARIOS, "auth-middleware.js"));
    if (!run.result?.ok) {
      throw new Error(`bridge harness failed (exit ${run.exitCode}): ${run.result?.error || run.stderr.slice(-2000)}`);
    }
    authCache = run.result.data;
  }
  return authCache;
}

describe("权限中间件（真实 bridge.js）", () => {
  test("私聊：只有主人能用，陌生人的文字、命令、按钮都不放行", () => {
    const c = authCases();
    expect(c.private_owner_text).toBe(true);
    expect(c.private_stranger_text).toBe(false);
    expect(c.private_stranger_command).toBe(false);
    expect(c.private_stranger_callback).toBe(false);
  });

  test("ID 类型与缺字段：字符串形式的主人 ID、没有 from 的消息都不放行", () => {
    const c = authCases();
    expect(c.private_owner_id_as_string).toBe(false);
    expect(c.private_no_from).toBe(false);
  });

  test("群聊：主人要 @ 本 bot 才触发，@ 的匹配不吃别的 bot 名字的前缀", () => {
    const c = authCases();
    expect(c.group_owner_mention).toBe(true);
    expect(c.group_owner_mention_case_insensitive).toBe(true);
    expect(c.group_owner_plain_no_mention).toBe(false);
    expect(c.group_owner_mention_prefix_of_other_bot).toBe(false);
  });

  test("群聊：陌生人 @、命令、回复 bot 都不放行", () => {
    const c = authCases();
    expect(c.group_stranger_mention).toBe(false);
    expect(c.group_stranger_command).toBe(false);
    expect(c.group_stranger_reply_to_bot).toBe(false);
  });

  test("群聊：匿名管理员、以频道身份发言都不放行", () => {
    const c = authCases();
    expect(c.group_anonymous_admin_mention).toBe(false);
    expect(c.group_channel_identity_mention).toBe(false);
  });

  test("转发：看发消息的人，不看转发来源（陌生人转发主人原话不放行；主人转发外来内容放行）", () => {
    const c = authCases();
    expect(c.group_stranger_forwards_owner_message).toBe(false);
    expect(c.private_owner_forwards_stranger_text).toBe(true);
  });

  test("同一条消息重复送达只放行一次", () => {
    const c = authCases();
    expect(c.private_owner_first_delivery).toBe(true);
    expect(c.private_owner_duplicate_delivery).toBe(false);
  });

  test("群聊：主人点按钮放行", () => {
    expect(authCases().group_owner_callback).toBe(true);
  });

  // 疑似 bug：bridge.js 中间件里 `if (ctx.callbackQuery) return next();` 在主人检查之前，
  // 群里任何成员点按钮（包括工具审批的 Allow / YOLO）都会被放行。
  test("群聊：陌生人点按钮应当不放行", () => {
    expect(authCases().group_stranger_callback).toBe(false);
  });
});

describe("按钮回调只接受主人（真实中间件 + 真实回调处理器）", () => {
  let cache = null;
  function cbCases() {
    if (!cache) {
      const run = runBridgeScenario(join(SCENARIOS, "callback-auth.js"));
      if (!run.result?.ok) {
        throw new Error(`bridge harness failed (exit ${run.exitCode}): ${run.result?.error || run.stderr.slice(-2000)}`);
      }
      cache = run.result.data;
    }
    return cache;
  }

  test("群里非主人按 10 种回调都进不了处理器，只回一句提示、不往群里发消息", () => {
    const g = cbCases().group_stranger;
    expect(Object.keys(g)).toHaveLength(10);
    for (const [data, r] of Object.entries(g)) {
      expect({ data, passed: r.passed, handled: r.handled }).toEqual({ data, passed: false, handled: false });
      expect(r.answers).toHaveLength(1);
      expect(r.replies).toBe(0);
    }
    expect(cbCases().botApiSendCalls).toBe(0);
  });

  test("没有 from 的回调（群聊、私聊）都被拒", () => {
    for (const label of ["group_no_from", "private_no_from"]) {
      for (const r of Object.values(cbCases()[label])) {
        expect(r.passed).toBe(false);
        expect(r.handled).toBe(false);
      }
    }
  });

  test("私聊陌生人按按钮仍然不放行", () => {
    for (const r of Object.values(cbCases().private_stranger)) {
      expect(r.passed).toBe(false);
      expect(r.handled).toBe(false);
      expect(r.replies).toBe(0);
    }
  });

  test("主人在群里、私聊里按按钮照常进处理器", () => {
    for (const label of ["group_owner", "private_owner"]) {
      expect(cbCases()[label].passed).toBe(true);
      expect(cbCases()[label].answers).toEqual(["没有运行中的任务"]);
    }
  });
});

describe("OWNER_TELEGRAM_ID 配置", () => {
  const probe = join(SCENARIOS, "noop.js");

  test("缺失或不是数字时拒绝启动", () => {
    for (const value of [undefined, "abc", "12a"]) {
      const run = runBridgeScenario(probe, { env: { OWNER_TELEGRAM_ID: value } });
      expect(run.exitCode).toBe(1);
      expect(run.stderr).toContain("FATAL: OWNER_TELEGRAM_ID");
      expect(run.result).toBeNull();
    }
  });

  test("正常数字（含首尾空格）能启动", () => {
    const run = runBridgeScenario(probe, { env: { OWNER_TELEGRAM_ID: ` ${HARNESS_OWNER_ID} ` } });
    expect(run.result?.ok).toBe(true);
  });

  // 疑似 bug：Number("") === 0、Number("0") === 0 都是整数，bridge.js:83 的检查放过了，
  // bot 照常启动但谁也用不了（直接跑 bridge.js、不经 config.js 校验时会遇到）。
  test.failing("空字符串或 0 应当拒绝启动", () => {
    for (const value of ["", "0"]) {
      const run = runBridgeScenario(probe, { env: { OWNER_TELEGRAM_ID: value } });
      expect(run.exitCode).toBe(1);
    }
  });
});

describe("工具审批按钮（commands/index.js 的 perm 回调）", () => {
  function setup() {
    const callbacks = [];
    const bot = {
      command: () => {},
      callbackQuery: (pattern, handler) => callbacks.push({ pattern: String(pattern), handler }),
    };
    const pendingPermissions = new Map();
    const permStates = new Map();
    registerCommands(bot, {
      pendingPermissions,
      getPermState: (chatId) => {
        if (!permStates.has(chatId)) permStates.set(chatId, { alwaysAllowed: new Set(), yolo: false });
        return permStates.get(chatId);
      },
      markTaskApproved: () => {},
      markTaskRejected: () => {},
    });
    const perm = callbacks.find((c) => c.pattern === "/^perm:/").handler;
    const decisions = [];
    function addPending(id, chatId, toolName = "Bash") {
      pendingPermissions.set(id, {
        resolve: (d) => decisions.push({ id, ...d }),
        cleanup: () => {},
        toolName,
        chatId,
        taskId: null,
        toolUseID: `tool-${id}`,
      });
    }
    function press(data, { chatId, fromId }) {
      const answers = [];
      return perm({
        chat: { id: chatId },
        from: { id: fromId },
        callbackQuery: { data },
        answerCallbackQuery: async (a) => answers.push(a),
        editMessageReplyMarkup: async () => {},
      }).then(() => answers);
    }
    return { pendingPermissions, permStates, decisions, addPending, press };
  }

  test("同一个审批只能被决定一次，第二次按显示已过期", async () => {
    const s = setup();
    s.addPending(1, 100);
    await s.press("perm:1:deny", { chatId: 100, fromId: HARNESS_OWNER_ID });
    const second = await s.press("perm:1:allow", { chatId: 100, fromId: HARNESS_OWNER_ID });
    expect(s.decisions).toHaveLength(1);
    expect(s.decisions[0].behavior).toBe("deny");
    expect(second[0].text).toBe("已过期");
  });

  test("畸形的回调数据（非数字 ID、未知动作）不会批准任何东西", async () => {
    const s = setup();
    s.addPending(2, 100);
    await s.press("perm:abc:allow", { chatId: 100, fromId: HARNESS_OWNER_ID });
    await s.press("perm::allow", { chatId: 100, fromId: HARNESS_OWNER_ID });
    expect(s.decisions).toHaveLength(0);
    expect(s.pendingPermissions.has(2)).toBe(true);
  });

  // 疑似 bug：回调只按 permId 找审批，不核对按按钮的是哪个聊天。ID 是从 1 递增的，
  // 配合上面「群里陌生人点按钮也放行」，别的聊天里的回调能批掉这里的工具调用并开 YOLO。
  test("审批应当只能在发出审批的那个聊天里被决定", async () => {
    const s = setup();
    s.addPending(3, 100);
    await s.press("perm:3:yolo", { chatId: -100999, fromId: 777001 });
    expect(s.decisions).toHaveLength(0);
    expect(s.permStates.get(100)?.yolo ?? false).toBe(false);
  });

  test("别的聊天按下时审批原样保留、超时不被清；回到原聊天按照常生效", async () => {
    const s = setup();
    let cleaned = 0;
    s.addPending(4, 100);
    s.pendingPermissions.get(4).cleanup = () => { cleaned += 1; };
    const answers = await s.press("perm:4:allow", { chatId: 200, fromId: HARNESS_OWNER_ID });
    expect(answers[0].text).toBe("不是这个聊天的审批");
    expect(s.pendingPermissions.has(4)).toBe(true);
    expect(cleaned).toBe(0);
    await s.press("perm:4:allow", { chatId: 100, fromId: HARNESS_OWNER_ID });
    expect(s.decisions).toEqual([{ id: 4, behavior: "allow", toolUseID: "tool-4" }]);
    expect(cleaned).toBe(1);
  });

  test("不认识的动作直接拒绝，审批和超时原样保留；之后合法动作照常生效", async () => {
    const s = setup();
    let cleaned = 0;
    s.addPending(5, 100);
    s.pendingPermissions.get(5).cleanup = () => { cleaned += 1; };
    for (const data of ["perm:5:zzz", "perm:5:", "perm:5"]) {
      await s.press(data, { chatId: 100, fromId: HARNESS_OWNER_ID });
    }
    expect(s.pendingPermissions.has(5)).toBe(true);
    expect(cleaned).toBe(0);
    expect(s.decisions).toHaveLength(0);
    await s.press("perm:5:deny", { chatId: 100, fromId: HARNESS_OWNER_ID });
    expect(s.decisions.map((d) => d.behavior)).toEqual(["deny"]);
    expect(cleaned).toBe(1);
  });
});

describe("Discuss 模式的放行判定（bot 直接点名）", () => {
  const discussSession = { session_type: "discuss", session_type_explicit: true };
  const group = { id: -1001, type: "supergroup" };

  test("只有白名单群 + discuss 会话 + 明确点名的 bot 才能直接触发", () => {
    const base = {
      chat: group,
      from: { id: 5, is_bot: true },
      session: discussSession,
      discussChatIds: new Set(["-1001"]),
      text: "@harness_bridge_bot 你怎么看",
      botUsername: "harness_bridge_bot",
    };
    expect(shouldAllowBotDiscussDirectMessage(base)).toBe(true);
    expect(shouldAllowBotDiscussDirectMessage({ ...base, from: { id: 5, is_bot: false } })).toBe(false);
    expect(shouldAllowBotDiscussDirectMessage({ ...base, discussChatIds: new Set() })).toBe(false);
    expect(shouldAllowBotDiscussDirectMessage({ ...base, discussChatIds: new Set(["-1002"]) })).toBe(false);
    expect(shouldAllowBotDiscussDirectMessage({ ...base, text: "没点名" })).toBe(false);
    expect(shouldAllowBotDiscussDirectMessage({ ...base, text: "/new@harness_bridge_bot" })).toBe(false);
    expect(shouldAllowBotDiscussDirectMessage({ ...base, chat: { id: -1001, type: "private" } })).toBe(false);
  });

  test("白名单里的群 ID 写成字符串、数字、带空格、逗号串都能对上", () => {
    const base = {
      chat: group,
      from: { id: 5, is_bot: true },
      session: discussSession,
      text: "@harness_bridge_bot hi",
      botUsername: "@harness_bridge_bot",
    };
    for (const ids of [new Set([-1001]), new Set([" -1001 "]), [-1001], "-1002, -1001"]) {
      expect(shouldAllowBotDiscussDirectMessage({ ...base, discussChatIds: ids })).toBe(true);
    }
    expect(shouldAllowBotDiscussDirectMessage({ ...base, discussChatIds: "" })).toBe(false);
    expect(shouldAllowBotDiscussDirectMessage({ ...base, discussChatIds: null })).toBe(false);
  });

  test("bot 发的消息不会被 discuss 探测当成人类发言", () => {
    const args = { chat: group, session: discussSession, discussChatIds: new Set(["-1001"]), text: "hi" };
    expect(shouldProbeDiscussMessage({ ...args, from: { id: 1, is_bot: false } })).toBe(true);
    expect(shouldProbeDiscussMessage({ ...args, from: { id: 1, is_bot: true } })).toBe(false);
  });

  test("点名匹配：用户名里的正则特殊字符被转义，邮件地址里的 @ 不算点名", () => {
    expect(getDiscussTargeting({ text: "@a.b_bot hi", botUsername: "a.b_bot" }).mentioned).toBe(true);
    expect(getDiscussTargeting({ text: "@aXb_bot hi", botUsername: "a.b_bot" }).mentioned).toBe(false);
    expect(getDiscussTargeting({ text: "me@harness_bridge_bot", botUsername: "harness_bridge_bot" }).mentioned).toBe(false);
    expect(getDiscussTargeting({ text: "@harness_bridge_bot", botUsername: "" }).mentioned).toBe(false);
  });
});

describe("Discuss 白名单群里的 bot 身份放行（真实 bridge.js）", () => {
  let cache = null;
  function cases() {
    if (!cache) {
      const run = runBridgeScenario(join(SCENARIOS, "discuss-whitelist.js"), {
        env: { DISCUSS_CHAT_IDS: "-1001234567890" },
      });
      if (!run.result?.ok) {
        throw new Error(`bridge harness failed (exit ${run.exitCode}): ${run.result?.error || run.stderr.slice(-2000)}`);
      }
      cache = run.result.data;
    }
    return cache;
  }

  test("匿名管理员 @bot、回复 bot 都不放行", () => {
    expect(cases().anon_admin_mention).toBe(false);
    expect(cases().anon_admin_reply_to_bot).toBe(false);
  });

  test("以频道身份 @bot、回复 bot 都不放行", () => {
    expect(cases().channel_identity_mention).toBe(false);
    expect(cases().channel_identity_reply_to_bot).toBe(false);
  });

  test("自动转发的频道帖、任何带 sender_chat 的消息都不放行", () => {
    expect(cases().auto_forward_channel_post_mention).toBe(false);
    expect(cases().plain_bot_with_sender_chat).toBe(false);
  });

  test("用户名是 Telegram 服务账号的不算「其他 bot」", () => {
    expect(cases().service_username_without_sender_chat).toBe(false);
    expect(cases().channel_bot_username_without_sender_chat).toBe(false);
  });

  // 剩余敞口：仓里没有同伴 bot 名单配置，被拉进白名单群的普通 bot 账号点名或回复本 bot 仍会放行。
  test("现状：普通 bot 账号点名、回复本 bot 仍放行（没有同伴名单，记录在案）", () => {
    expect(cases().plain_bot_mention).toBe(true);
    expect(cases().plain_bot_reply_to_bot).toBe(true);
  });

  test("对照：人类陌生人不放行，主人照常", () => {
    expect(cases().human_stranger_mention).toBe(false);
    expect(cases().owner_mention).toBe(true);
  });
});
