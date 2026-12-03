// A2A Envelope — 消息封装 + 验证
// 移植自 openclaw-a2a-gateway/src/internal/envelope.ts（简化版）

import crypto from "node:crypto";

/**
 * 协议版本标签。
 * - CURRENT_PROTOCOL_VERSION：出站消息使用的当前 tag。
 * - ACCEPTED_PROTOCOL_VERSIONS：入站 validateEnvelope 接受的 tag 集合。
 *
 * v1.1 把线上 tag 从 "a2a/v1" bump 到 "a2a-tg/v1"，让协议身份自证，
 * 跟官方 A2A 视觉上不再混淆。过渡期（至少保留两个次版本号的兼容窗口）
 * 内继续接受旧 tag，并在命中旧 tag 时打一次 deprecation 日志，以免所有
 * 在跑的 bot 实例升级前互相拒收。语义/字段均无变化，仅字符串替换。
 */
export const CURRENT_PROTOCOL_VERSION = "a2a-tg/v1";
export const LEGACY_PROTOCOL_VERSIONS = ["a2a/v1"];
export const ACCEPTED_PROTOCOL_VERSIONS = [
  CURRENT_PROTOCOL_VERSION,
  ...LEGACY_PROTOCOL_VERSIONS,
];

// 入站 envelope 的 ttl 上限和允许的时钟偏差
export const MAX_TTL_SECONDS = 300;
export const MAX_CLOCK_SKEW_MS = 60_000;
// 一个包从收到起最长还能通过校验的时间（时间戳最多超前 MAX_CLOCK_SKEW_MS，再加 ttl 上限），
// 去重表至少要记这么久，否则有效期内的重放会被当成新消息
export const REPLAY_WINDOW_SECONDS = MAX_TTL_SECONDS + MAX_CLOCK_SKEW_MS / 1000;

// 已打过 deprecation 日志的旧 tag 集合，避免同一 tag 刷屏。
const warnedLegacyVersions = new Set();

/** 生成时间有序唯一 ID: {timestamp_hex}-{random12} */
export function generateId() {
  const timestampHex = Date.now().toString(16);
  const uuid = crypto.randomUUID().replace(/-/g, "");
  return `${timestampHex}-${uuid.slice(-12)}`;
}

/**
 * 创建 A2A envelope
 * @param {object} opts
 * @param {string} opts.sender - 发送方 bot 名称 (claude/codex/gemini)
 * @param {string} opts.senderUsername - TG bot username
 * @param {number} opts.chatId - TG 群聊 ID
 * @param {number} opts.generation - 代际计数（用户触发=0, bot回复=1, bot对bot=2）
 * @param {string} opts.content - 完整回复内容
 * @param {string} [opts.originalPrompt] - 触发回复的原始提问（截断）
 * @param {number} [opts.telegramMessageId] - TG 消息 ID
 * @param {number} [opts.ttlSeconds] - 过期时间（默认 300s）
 * @param {string} [opts.correlationId] - 关联 ID
 */
export function createEnvelope(opts) {
  return {
    protocol_version: CURRENT_PROTOCOL_VERSION,
    message_id: generateId(),
    idempotency_key: generateId(),
    correlation_id: opts.correlationId || null,
    timestamp: new Date().toISOString(),
    ttl_seconds: opts.ttlSeconds ?? 300,
    sender: opts.sender,
    sender_username: opts.senderUsername || "",
    chat_id: opts.chatId,
    generation: opts.generation ?? 0,
    content: opts.content,
    original_prompt: opts.originalPrompt || "",
    telegram_message_id: opts.telegramMessageId || null,
  };
}

/**
 * 验证 envelope，返回 null（通过）或 { code, message }（失败）
 */
export function validateEnvelope(envelope, config = {}) {
  const maxGeneration = config.maxGeneration ?? 2;
  const maxPayloadBytes = config.maxPayloadBytes ?? 2 * 1024 * 1024;

  // 协议版本：接受当前 tag + 过渡期内的旧 tag。命中旧 tag 时每个 tag 打一次 deprecation 日志。
  if (!ACCEPTED_PROTOCOL_VERSIONS.includes(envelope.protocol_version)) {
    return { code: "INVALID_VERSION", message: `Unsupported protocol: ${envelope.protocol_version}` };
  }
  if (
    LEGACY_PROTOCOL_VERSIONS.includes(envelope.protocol_version) &&
    !warnedLegacyVersions.has(envelope.protocol_version)
  ) {
    warnedLegacyVersions.add(envelope.protocol_version);
    console.warn(
      `[a2a] deprecation: protocol_version "${envelope.protocol_version}" is legacy, migrate to "${CURRENT_PROTOCOL_VERSION}"`,
    );
  }

  // 必填字段
  for (const field of ["message_id", "idempotency_key", "timestamp", "sender", "chat_id", "content"]) {
    if (envelope[field] === undefined || envelope[field] === null || envelope[field] === "") {
      return { code: "MISSING_FIELD", message: `Missing required field: ${field}` };
    }
  }

  // chat_id 必须是整数（Telegram 聊天 ID）：字符串 "@频道名" 会绕过 bridge 里 `chatId > 0` 的私聊判断
  if (!Number.isSafeInteger(envelope.chat_id)) {
    return { code: "INVALID_FIELD", message: "chat_id must be an integer" };
  }
  if (typeof envelope.content !== "string") {
    return { code: "INVALID_FIELD", message: "content must be a string" };
  }

  // TTL 过期
  const envelopeTime = Date.parse(envelope.timestamp);
  if (isNaN(envelopeTime)) {
    return { code: "MISSING_FIELD", message: "Invalid timestamp format" };
  }
  // timestamp 和 ttl_seconds 都由发送方给：不收远未来的时间戳、不收超过去重窗口的 ttl，
  // 否则一个包可以永不过期，重放窗口无限长（IdempotencyStore 只记 300s）
  if (envelopeTime > Date.now() + MAX_CLOCK_SKEW_MS) {
    return { code: "INVALID_FIELD", message: "Envelope timestamp is in the future" };
  }
  const ttlSeconds = envelope.ttl_seconds || 300;
  if (typeof ttlSeconds !== "number" || ttlSeconds > MAX_TTL_SECONDS) {
    return { code: "INVALID_FIELD", message: `ttl_seconds must be a number <= ${MAX_TTL_SECONDS}` };
  }
  if (envelopeTime + ttlSeconds * 1000 <= Date.now()) {
    return { code: "EXPIRED", message: "Envelope TTL has expired" };
  }

  // Generation 上限（硬编码防死循环）；只收 0 起的整数，负数、小数绕不过去
  if (!Number.isInteger(envelope.generation) || envelope.generation < 0 || envelope.generation >= maxGeneration) {
    return { code: "GENERATION_LIMIT", message: `Generation ${envelope.generation} out of range [0, ${maxGeneration})` };
  }

  // Payload 大小
  const payloadSize = Buffer.byteLength(JSON.stringify(envelope.content), "utf8");
  if (payloadSize > maxPayloadBytes) {
    return { code: "PAYLOAD_TOO_LARGE", message: `Payload ${payloadSize} > limit ${maxPayloadBytes}` };
  }

  return null;
}
