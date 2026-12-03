import { existsSync, readFileSync, realpathSync } from "fs";
import { homedir } from "os";
import { basename, isAbsolute, parse, relative, sep } from "path";

import { markdownToTelegramHTML } from "./markdown-to-tg.js";

const SENDABLE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".pdf", ".docx", ".xlsx", ".csv", ".html", ".svg"]);
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
const DOC_EXTS = new Set([".pdf", ".docx", ".xlsx", ".csv", ".html", ".txt", ".md", ".json", ".js", ".ts", ".py", ".sh", ".yaml", ".yml", ".xml", ".log", ".zip", ".tar", ".gz"]);

export function extractFilePathsFromText(text, fileList, options = {}) {
  const home = options.home ?? process.env.HOME ?? "";
  const exists = options.exists ?? existsSync;
  const existing = new Set(fileList.map(f => f.filePath));
  const extGroup = "png|jpg|jpeg|gif|webp|pdf|docx|xlsx|csv|html|svg|txt|md|json|js|ts|py|sh|yaml|yml|xml|log|zip|tar|gz";

  const absPattern = new RegExp(`(\\/(?:[\\w.\\-\\u4e00-\\u9fff]+\\/)*[\\w.\\-\\u4e00-\\u9fff\\u3000-\\u303f\\uff00-\\uffef ]+\\.(?:${extGroup}))`, "gi");
  const tildePattern = new RegExp(`(~\\/(?:[\\w.\\-\\u4e00-\\u9fff]+\\/)*[\\w.\\-\\u4e00-\\u9fff\\u3000-\\u303f\\uff00-\\uffef ]+\\.(?:${extGroup}))`, "gi");

  function addPath(path) {
    const resolved = path.startsWith("~/") ? path.replace("~", home) : path.trim();
    if (!existing.has(resolved) && exists(resolved)) {
      existing.add(resolved);
      fileList.push({ filePath: resolved, source: "text_scan" });
    }
  }

  for (const match of text.match(absPattern) || []) addPath(match);
  for (const match of text.match(tildePattern) || []) addPath(match);
}

// 把后端（Codex / Claude SDK）的原始错误 stderr 压成用户能看懂的一句话。
// 满屏 TLS handshake / rmcp / apply_patch / rollout trace 对用户没有行动价值，
// 原样发到 Telegram 只会吓人——完整 stderr 只进后台日志，这里只回传归类后的人话。
const BACKEND_ERROR_PATTERNS = [
  {
    re: /tls handshake|failed to connect to websocket|http\/?request failed|transport channel closed|wham\/apps|backend-api\/codex\/responses|websocket|ECONNRESET|ETIMEDOUT|ENOTFOUND|socket hang up/i,
    msg: "与模型后端的连接中断了一次（网络或 TLS 握手失败）",
  },
  {
    re: /apply_patch verification failed|failed to find expected lines/i,
    msg: "某次文件修改的上下文已过期，该次改动被自动跳过（不影响其他结果）",
  },
  {
    re: /thread .*not found|failed to record rollout items/i,
    msg: "会话记录层出现一次短暂不一致（本地会话文件仍在）",
  },
  {
    re: /rate.?limit|\b429\b|quota|usage limit/i,
    msg: "触发了模型用量限制，建议稍后重试",
  },
  {
    re: /not installed|ENOENT|command not found|cannot find module/i,
    msg: "后端依赖缺失或未正确安装",
  },
  {
    re: /exited with code|exit code|non-zero|Codex Exec/i,
    msg: "后端进程异常退出了一次",
  },
];

export function sanitizeBackendError(rawText, { maxLen = 200 } = {}) {
  const raw = String(rawText || "").replace(/\r/g, "").trim();
  if (!raw) return "后端未返回错误详情";

  const hits = [];
  for (const { re, msg } of BACKEND_ERROR_PATTERNS) {
    if (re.test(raw) && !hits.includes(msg)) hits.push(msg);
  }
  if (hits.length > 0) {
    return `${hits.join("；")}。完整日志见后台。`;
  }

  // 未识别模式：只取首条非空行 + 长度上限，绝不把整屏 trace 回传给用户
  const firstLine = raw.split("\n").map((l) => l.trim()).find(Boolean) || raw;
  const short = firstLine.length > maxLen ? `${firstLine.slice(0, maxLen - 3)}...` : firstLine;
  return `${short}（完整日志见后台）`;
}

export function estimateCodeRatio(text) {
  const codeBlocks = text.match(/```[\s\S]*?```/g) || [];
  const codeLen = codeBlocks.reduce((sum, block) => sum + block.length, 0);
  return text.length > 0 ? codeLen / text.length : 0;
}

export function detectCodeLang(text) {
  const match = text.match(/```(\w+)/);
  const lang = match?.[1]?.toLowerCase();
  const map = { javascript: "js", typescript: "ts", python: "py", bash: "sh", shell: "sh", ruby: "rb" };
  return map[lang] || lang || "txt";
}

// 群聊范围判断：realpath 后用 path.relative 判断是否在某个根目录之内；解析失败按不在范围内
function realOrNull(p, realpath) {
  if (!p) return null;
  try { return realpath(p); } catch { return null; }
}
function isInside(root, target) {
  const rel = relative(root, target);
  return Boolean(rel) && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export async function sendCapturedOutputs({
  chatId,
  chatType,
  workDir,
  resultSuccess,
  capturedImages,
  capturedFiles,
  imageFloodSuppressed,
  fileDir,
  sendPhoto,
  sendDocument,
  logger = console,
  home = process.env.HOME ?? "",
  exists = existsSync,
  readFile = readFileSync,
  basenameFn = basename,
  realpath = realpathSync,
  homeDir = homedir(),
  sleepMs = 300,
}) {
  // 群聊判别：优先用明确的聊天类型，拿不到才退到 chatId 为负数
  const isGroup = chatType ? chatType === "group" || chatType === "supergroup" : Number(chatId) < 0;
  let allowedRoots = null;
  if (isGroup) {
    // 工作目录取真实路径后是家目录或文件系统根目录时，范围太宽，不算；这时群聊只认 FILE_DIR
    const realWork = realOrNull(workDir, realpath);
    const realHome = realOrNull(homeDir, realpath);
    const tooBroad = realWork && (realWork === realHome || realWork === parse(realWork).root);
    allowedRoots = [realOrNull(fileDir, realpath), tooBroad ? null : realWork].filter(Boolean);
  }
  let skippedOutOfScope = 0;
  if (capturedImages.length > 0 || capturedFiles.length > 0) {
    logger.log(`[Bridge] 输出回传: ${capturedImages.length} 张图片${imageFloodSuppressed ? " (防刷已触发，部分跳过)" : ""}, ${capturedFiles.length} 个文件`);
  }

  if (resultSuccess && capturedImages.length > 0) {
    let sentImageCount = 0;
    for (const img of capturedImages) {
      if (img.source === "tool_result") {
        logger.log(`[Bridge] 跳过工具结果图片 (toolUseId: ${img.toolUseId || "?"})`);
        continue;
      }
      try {
        const buf = Buffer.from(img.data, "base64");
        if (buf.length > 10 * 1024 * 1024) continue;
        const ext = (img.mediaType || "image/png").split("/")[1] || "png";
        await sendPhoto(chatId, buf, `output.${ext}`);
        sentImageCount++;
        if (sentImageCount < capturedImages.length) {
          await new Promise(resolve => setTimeout(resolve, sleepMs));
        }
      } catch (error) {
        logger.error(`[Bridge] sendPhoto failed: ${error.message}`);
      }
    }
  }

  if (resultSuccess && capturedFiles.length > 0) {
    const sentPaths = new Set();
    for (const file of capturedFiles) {
      if (!file.filePath) continue;
      const resolved = file.filePath.startsWith("~/") ? file.filePath.replace("~", home) : file.filePath;
      if (fileDir && isInside(fileDir, resolved)) continue; // 用户上传目录里的文件不回传（path.relative 判断，不误伤同前缀兄弟目录）
      if (sentPaths.has(resolved)) continue;
      const ext = resolved.slice(resolved.lastIndexOf(".")).toLowerCase();
      if (!IMAGE_EXTS.has(ext) && !DOC_EXTS.has(ext)) continue;
      if (!exists(resolved)) continue;
      if (allowedRoots) {
        const real = realOrNull(resolved, realpath);
        if (!real || !allowedRoots.some((root) => isInside(root, real))) {
          skippedOutOfScope++;
          continue;
        }
      }
      sentPaths.add(resolved);
      logger.log(`[Bridge] 发送文件: ${basenameFn(resolved)} (来源: ${file.source})`);
      try {
        if (IMAGE_EXTS.has(ext)) {
          await sendPhoto(chatId, readFile(resolved), basenameFn(resolved));
        } else {
          await sendDocument(chatId, readFile(resolved), basenameFn(resolved));
        }
      } catch (error) {
        logger.error(`[Bridge] sendFile failed (${basenameFn(resolved)}): ${error.message}`);
      }
    }
    if (skippedOutOfScope > 0) {
      logger.log(`[Bridge] 群聊(${chatType || "chatId<0"}) 跳过 ${skippedOutOfScope} 个工作目录与收文件目录之外的文件`);
    }
  }
}

export async function sendFinalResult({
  ctx,
  chatId,
  adapterLabel,
  resultText,
  resultSuccess,
  finalizeSuccess,
  finalizeFailure,
  summarizeText,
  detectQuickReplies,
  InlineKeyboard,
  sendLong,
  sendDocument,
  protectFileReferences,
  hasMarkdownFormatting,
  markdownToTelegramHTML,
  withRetry,
}) {
  let text = resultText ? protectFileReferences(resultText) : resultText;

  // 让最终结果在 Telegram 上 quote 触发本次任务的原消息，对齐"提问↔答案"视觉关系
  const _mid = ctx?.message?.message_id;
  const quote = _mid
    ? { reply_parameters: { message_id: _mid, allow_sending_without_reply: true } }
    : {};

  if (!resultSuccess) {
    finalizeFailure(summarizeText(text, 240), "RESULT_ERROR");
    // 不把后端整屏 raw stderr 发给用户，只发归类后的人话；完整 stderr 已在 bridge 日志里
    await sendLong(ctx, `${adapterLabel} 出错：${sanitizeBackendError(text)}`);
    return text;
  }

  if (!text) {
    finalizeSuccess("");
    await ctx.reply(`${adapterLabel} 无输出。`, quote);
    return text;
  }

  finalizeSuccess(summarizeText(text, 240));
  const replies = detectQuickReplies(text);
  if (replies && text.length <= 4000) {
    const kb = new InlineKeyboard();
    for (const reply of replies) {
      let cbSuffix = reply;
      while (Buffer.byteLength(`reply:${cbSuffix}`, "utf-8") > 64) {
        cbSuffix = cbSuffix.slice(0, -1);
      }
      kb.text(reply, `reply:${cbSuffix}`);
    }
    const useHTML = hasMarkdownFormatting(text);
    if (useHTML && markdownToTelegramHTML(text).length > TG_MESSAGE_LIMIT) {
      // 原文不超 4000、转成 HTML 却超 4096：按同一套切段逻辑分段发，按钮只挂在最后一段，只有第一段引用原消息
      const chunks = splitTelegramChunks(text, 4000, { measure: (s) => markdownToTelegramHTML(s).length });
      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];
        const opts = { ...(i === chunks.length - 1 ? { reply_markup: kb } : {}), ...(i === 0 ? quote : {}) };
        await withRetry(
          () => ctx.reply(markdownToTelegramHTML(chunk), { ...opts, parse_mode: "HTML" }),
          { onParseFallback: () => ctx.reply(chunk, opts) },
        );
      }
    } else if (useHTML) {
      await withRetry(
        () => ctx.reply(markdownToTelegramHTML(text), { reply_markup: kb, parse_mode: "HTML", ...quote }),
        { onParseFallback: () => ctx.reply(text, { reply_markup: kb, ...quote }) },
      );
    } else {
      await ctx.reply(text, { reply_markup: kb, ...quote });
    }
  } else if (text.length > 4000 && estimateCodeRatio(text) > 0.6) {
    const ext = detectCodeLang(text) || "txt";
    await sendDocument(chatId, Buffer.from(text, "utf-8"), `output.${ext}`);
    const preview = text.slice(0, 300).replace(/```\w*\n?/, "");
    await ctx.reply(`${preview}\n\n📎 完整输出 (${text.length} 字符) 见附件`, quote);
  } else {
    await sendLong(ctx, text);
  }

  return text;
}

// 把长文本按 Telegram 4096 字符限制切成多段：智能切段（优先空行/换行）+ 跨段代码块修补。
// 纯函数，由 sendLong（带 ctx）和 A2A handler（只有 bot.api，无 ctx）共用——
// 避免 A2A 回复裸 sendMessage 超长被 Telegram 400 拒绝、用户看不到（与静默吞同类临床问题）。
//
// 每段除了原文不超 maxLen，还要按「转成 Telegram HTML 之后」的长度不超 limit：
// sendLong 会对每段做 Markdown→HTML，< > & 扩成实体、加标签，4000 字的原文可以变成上万字。
// 纯文本发送时 HTML 长度只会 ≥ 原文，按它量偏保守但不会超。
const TG_MESSAGE_LIMIT = 4096;
function telegramHTMLLength(s) {
  // 只量 sendLong 对每段实际做的那一步。调用方切段前已经对全文做过 protectFileReferences，
  // 这里不能再套一次：它遇到不成对的反引号时不幂等，会让量出来的长度比真正发出去的短。
  return markdownToTelegramHTML(s).length;
}

export function splitTelegramChunks(text, maxLen = 4000, { measure = telegramHTMLLength, limit = TG_MESSAGE_LIMIT } = {}) {
  if (text.length <= maxLen && measure(text) <= limit) return [text];
  const chunks = [];
  let remaining = text;
  let prevUnclosed = false; // 上一段是否有未闭合的代码块

  function pickCut(budget) {
    let cut = remaining.lastIndexOf("\n\n", budget); // 优先段落
    if (cut < budget * 0.3) {
      cut = remaining.lastIndexOf("\n", budget);     // 其次换行
    }
    if (cut < budget * 0.3 || cut <= 0) {
      cut = budget;                                   // 兜底硬切
      // 不把 emoji 等四字节字符劈成两个半截代理对
      const code = remaining.charCodeAt(cut - 1);
      if (code >= 0xd800 && code <= 0xdbff) cut = cut > 1 ? cut - 1 : cut + 1;
    }
    return cut;
  }

  while (remaining) {
    const prefix = prevUnclosed ? "```\n" : "";
    if (remaining.length <= maxLen && measure(prefix + remaining) <= limit) {
      chunks.push(prefix + remaining);
      break;
    }
    let budget = Math.min(maxLen, remaining.length);
    let cut;
    let chunk;
    let unclosed;
    for (;;) {
      cut = pickCut(budget);
      chunk = prefix + remaining.slice(0, cut);
      unclosed = (chunk.match(/^```/gm) || []).length % 2 !== 0;
      if (unclosed) chunk += "\n```";
      const size = measure(chunk);
      if (size <= limit || budget <= 1) break;
      // 转换后超了：按超出比例缩小这一段的预算再切
      budget = Math.max(1, Math.min(budget - 1, Math.floor((budget * limit) / size)));
    }
    prevUnclosed = unclosed;
    chunks.push(chunk);
    remaining = remaining.slice(cut).replace(/^\n+/, "");
  }
  return chunks;
}

export { SENDABLE_EXTS };
