// 主人 ID 的配置校验要和 bridge.js 的启动判断同一口径：bridge 要求 Number(值) 是正整数，
// 配置检查阶段就该把它会拒绝的值报出来，而不是 doctor 说没问题、bridge 一启动就退出。
import { describe, expect, test } from "bun:test";

import { createDefaultConfig, validateConfig, validateResolvedEnv } from "./config.js";

function sharedIssue(value) {
  const config = createDefaultConfig();
  config.shared.ownerTelegramId = value;
  return validateConfig(config).some((i) => i.path === "shared.ownerTelegramId");
}

function envIssue(value) {
  return validateResolvedEnv({ OWNER_TELEGRAM_ID: value }).some((i) => i.path === "OWNER_TELEGRAM_ID");
}

// 与 bridge.js 启动判断相同
function bridgeAccepts(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0;
}

describe("OWNER_TELEGRAM_ID / shared.ownerTelegramId 校验", () => {
  const rejected = ["0", "00", "", "   ", "abc", "12ab", "-5", "1.5", "1 2 3"];
  const accepted = ["123456789", " 123456789 ", "0123", 123456789];

  test.each(rejected)("拒绝 %p（bridge 也会拒绝启动）", (value) => {
    expect(bridgeAccepts(value)).toBe(false);
    expect(sharedIssue(value)).toBe(true);
    expect(envIssue(value)).toBe(true);
  });

  test.each(accepted)("接受 %p（bridge 也接受）", (value) => {
    expect(bridgeAccepts(value)).toBe(true);
    expect(sharedIssue(value)).toBe(false);
    expect(envIssue(value)).toBe(false);
  });
});
