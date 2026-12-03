// 边界与安全测试 ③：收文件与发文件。
// 收：真实 bridge.js 的 message:document 处理（子进程跑，getFile 和 fetch 都桩掉）。
// 发：output-relay.js 从模型回复里扫出本机路径、再把文件发回 Telegram 的那条路。
import { describe, expect, test } from "bun:test";
import { join } from "path";

import { runBridgeScenario } from "./test-support/bridge-harness.js";
import { extractFilePathsFromText, sendCapturedOutputs } from "./output-relay.js";

let docCache = null;
function docResult() {
  if (!docCache) {
    const run = runBridgeScenario(join(import.meta.dir, "test-support", "scenarios", "document-download.js"));
    if (!run.result?.ok) {
      throw new Error(`bridge harness failed (exit ${run.exitCode}): ${run.result?.error || run.stderr.slice(-2000)}`);
    }
    docCache = run.result.data;
  }
  return docCache;
}

describe("收文件（真实 bridge.js 的 message:document）", () => {
  test("正常文件落在 files/ 下，文件名带时间戳前缀", () => {
    const r = docResult();
    expect(r.normal.createdInFileDir).toHaveLength(1);
    expect(r.normal.createdInFileDir[0]).toMatch(/^\d+-harness-\d+-\d+-report\.txt$/);
  });

  test("超过 20MB 直接拒收、不下载；恰好 20MB 放行", () => {
    const r = docResult();
    expect(r.over_limit.createdInFileDir).toEqual([]);
    expect(r.over_limit.replies[0]).toContain("文件太大");
    expect(r.exactly_limit.createdInFileDir).toHaveLength(1);
    expect(r.fetchCount).toBe(5); // 6 次投递里只有超限那次没去下载
  });

  test("没有文件名时用 file 兜底；下载只走 Telegram 的文件地址", () => {
    const r = docResult();
    expect(r.no_name.createdInFileDir[0]).toMatch(/^\d+-file$/);
    expect(r.fetchUsedFakeHost).toBe(true);
  });

  test("没有 file_size 字段时不做大小检查（现状，记录在案）", () => {
    expect(docResult().no_size_field.createdInFileDir).toHaveLength(1);
  });

  // 疑似 bug：bridge.js downloadFile 用 join(FILE_DIR, `${Date.now()}-${filename}`) 落盘，
  // 文件名直接来自消息的 document.file_name。名字里带 ../ 就能写到 files/ 外面。
  test("文件名里的 ../ 不应当让文件写到 files/ 目录外", () => {
    const r = docResult();
    expect(r.traversal.landedOutsideFileDir).toBe(false);
  });

  test("文件名带目录时只取最后一段，落在 files/ 里", () => {
    const r = docResult();
    expect(r.traversal.createdInFileDir).toHaveLength(1);
    expect(r.traversal.createdInFileDir[0]).toMatch(/^\d+-harness-\d+-\d+-escaped\.txt$/);
  });
});

describe("发文件：从回复里扫路径（extractFilePathsFromText）", () => {
  const home = "/tmp/tg-bridge-sec-home";

  test("只认存在的文件，不存在的路径、没有白名单后缀的路径都不收", () => {
    const exists = (p) => p === "/tmp/x/ok.png" || p === "/tmp/x/id_rsa";
    const files = [];
    extractFilePathsFromText("看 /tmp/x/ok.png 和 /tmp/x/missing.png 以及 /tmp/x/id_rsa", files, { home, exists });
    expect(files.map((f) => f.filePath)).toEqual(["/tmp/x/ok.png"]);
  });

  // 记录现状：回复里出现的任何「存在 + 后缀在白名单里」的绝对路径都会被发回聊天，
  // 包括 config.json 这类放 token 的文件。群聊里其他人能看到。见 PR 说明的疑似 bug。
  test("现状：回复里提到本机的 config.json 也会被收进待发送列表", () => {
    const secret = "/home/someone/telegram-ai-bridge/config.json";
    const files = [];
    extractFilePathsFromText(`配置在 ${secret}`, files, { home, exists: (p) => p === secret });
    expect(files.map((f) => f.filePath)).toEqual([secret]);
  });
});

describe("发文件：sendCapturedOutputs", () => {
  function run(capturedFiles, extra = {}) {
    const sent = [];
    return sendCapturedOutputs({
      chatId: 1,
      resultSuccess: true,
      capturedImages: [],
      capturedFiles,
      fileDir: "/srv/bridge/files",
      sendPhoto: async (_c, _b, name) => sent.push(["photo", name]),
      sendDocument: async (_c, _b, name) => sent.push(["doc", name]),
      logger: { log() {}, error() {} },
      exists: () => true,
      readFile: () => Buffer.from("x"),
      sleepMs: 0,
      ...extra,
    }).then(() => sent);
  }

  test("用户发来的文件（在 files/ 里）不再回传；同一路径只发一次；后缀不在白名单不发", async () => {
    const sent = await run([
      { filePath: "/srv/bridge/files/123-in.pdf", source: "text_scan" },
      { filePath: "/tmp/out.pdf", source: "a" },
      { filePath: "/tmp/out.pdf", source: "b" },
      { filePath: "/tmp/run.exe", source: "a" },
      { filePath: "/tmp/noext", source: "a" },
      { filePath: "", source: "a" },
    ]);
    expect(sent).toEqual([["doc", "out.pdf"]]);
  });

  test("回复失败时一个文件都不发", async () => {
    const sent = await run([{ filePath: "/tmp/out.pdf", source: "a" }], { resultSuccess: false });
    expect(sent).toEqual([]);
  });

  test("超过 10MB 的图片跳过，工具结果里的图片不发", async () => {
    const sent = [];
    await sendCapturedOutputs({
      chatId: 1,
      resultSuccess: true,
      capturedImages: [
        { data: Buffer.alloc(10 * 1024 * 1024 + 1).toString("base64"), mediaType: "image/png" },
        { data: Buffer.from("ok").toString("base64"), mediaType: "image/png", source: "tool_result" },
        { data: Buffer.from("ok").toString("base64"), mediaType: "image/jpeg" },
      ],
      capturedFiles: [],
      sendPhoto: async (_c, _b, name) => sent.push(name),
      sendDocument: async () => {},
      logger: { log() {}, error() {} },
      sleepMs: 0,
    });
    expect(sent).toEqual(["output.jpeg"]);
  });

  // 疑似 bug：output-relay.js 的 `resolved.startsWith(fileDir)` 没带分隔符，
  // files-backup/、files2/ 这种同前缀的兄弟目录也会被当成「用户上传目录」跳过。
  test.failing("只跳过 files/ 目录本身，不误伤同前缀的兄弟目录", async () => {
    const sent = await run([{ filePath: "/srv/bridge/files-export/report.pdf", source: "a" }]);
    expect(sent).toEqual([["doc", "report.pdf"]]);
  });
});

describe("发文件：群聊只发工作目录与收文件目录之内的文件", () => {
  const { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, realpathSync, rmSync } = require("fs");
  const { tmpdir } = require("os");

  function fixture() {
    const root = mkdtempSync(join(tmpdir(), "tg-relay-scope-"));
    const work = join(root, "work");
    const files = join(root, "bridge", "files");
    const outside = join(root, "outside");
    const home = join(root, "home");
    for (const d of [work, files, outside, home]) mkdirSync(d, { recursive: true });
    const f = (p) => { writeFileSync(p, "x"); return p; };
    const paths = {
      inWork: f(join(work, "in-work.pdf")),
      inFiles: f(join(files, "123-upload.pdf")),
      outside: f(join(outside, "secret.json")),
      homeOutside: f(join(home, "notes.md")),
      linkToOutside: join(work, "link.json"),
      linkIntoFiles: join(outside, "via-link.pdf"),
    };
    symlinkSync(paths.outside, paths.linkToOutside);
    symlinkSync(paths.inFiles, paths.linkIntoFiles);
    return { root, work, files, home, paths, cleanup: () => rmSync(root, { recursive: true, force: true }) };
  }

  async function send(fx, capturedFiles, { chatType, chatId = chatType === "private" ? 42 : -100123, workDir = fx.work, homeDir } = {}) {
    const sent = [];
    const logs = [];
    await sendCapturedOutputs({
      chatId,
      chatType,
      workDir,
      resultSuccess: true,
      capturedImages: [],
      capturedFiles,
      fileDir: fx.files,
      home: fx.home,
      ...(homeDir !== undefined ? { homeDir } : {}),
      sendPhoto: async (_c, _b, name) => sent.push(name),
      sendDocument: async (_c, _b, name) => sent.push(name),
      logger: { log: (m) => logs.push(m), error() {} },
      sleepMs: 0,
    });
    return { sent, logs };
  }

  test("群聊：工作目录内的发，工作目录外的绝对路径不发，跳过只记本地日志（不含路径）", async () => {
    const fx = fixture();
    try {
      const { sent, logs } = await send(fx, [
        { filePath: fx.paths.inWork, source: "text_scan" },
        { filePath: fx.paths.outside, source: "text_scan" },
      ], { chatType: "supergroup" });
      expect(sent).toEqual(["in-work.pdf"]);
      const skipLog = logs.find((l) => l.includes("跳过"));
      expect(skipLog).toContain("supergroup");
      expect(skipLog).toContain("1");
      expect(logs.some((l) => l.includes(fx.paths.outside) || l.includes("secret.json"))).toBe(false);
    } finally { fx.cleanup(); }
  });

  test("群聊：符号链接从工作目录指向目录外的文件不发", async () => {
    const fx = fixture();
    try {
      const { sent } = await send(fx, [{ filePath: fx.paths.linkToOutside, source: "text_scan" }], { chatType: "group" });
      expect(sent).toEqual([]);
    } finally { fx.cleanup(); }
  });

  test("群聊：范围外的 ~/ 路径不发", async () => {
    const fx = fixture();
    try {
      const { sent } = await send(fx, [{ filePath: "~/notes.md", source: "text_scan" }], { chatType: "group" });
      expect(sent).toEqual([]);
    } finally { fx.cleanup(); }
  });

  test("群聊：工具写文件事件入列的文件同样受限", async () => {
    const fx = fixture();
    try {
      const { sent } = await send(fx, [
        { filePath: fx.paths.outside, source: "Write" },
        { filePath: fx.paths.inWork, source: "Write" },
      ], { chatType: "group" });
      expect(sent).toEqual(["in-work.pdf"]);
    } finally { fx.cleanup(); }
  });

  test("群聊：FILE_DIR 也在范围内（经别的写法到达时照发）；直接写在 files/ 下的仍被原有规则跳过", async () => {
    const fx = fixture();
    try {
      const { sent } = await send(fx, [
        { filePath: fx.paths.linkIntoFiles, source: "text_scan" },
        { filePath: fx.paths.inFiles, source: "text_scan" },
      ], { chatType: "group", workDir: "" });
      expect(sent).toEqual(["via-link.pdf"]);
    } finally { fx.cleanup(); }
  });

  test("群聊：拿不到工作目录时只认 FILE_DIR，工作目录里的文件也不发", async () => {
    const fx = fixture();
    try {
      const { sent } = await send(fx, [{ filePath: fx.paths.inWork, source: "text_scan" }], { chatType: "group", workDir: null });
      expect(sent).toEqual([]);
    } finally { fx.cleanup(); }
  });

  test("没给聊天类型时按 chatId 负数当群聊", async () => {
    const fx = fixture();
    try {
      const { sent } = await send(fx, [{ filePath: fx.paths.outside, source: "a" }], { chatType: undefined, chatId: -100555 });
      expect(sent).toEqual([]);
    } finally { fx.cleanup(); }
  });

  test("私聊：同样这些路径行为不变（工作目录外、符号链接、~/ 都照发）", async () => {
    const fx = fixture();
    try {
      const { sent } = await send(fx, [
        { filePath: fx.paths.inWork, source: "text_scan" },
        { filePath: fx.paths.outside, source: "text_scan" },
        { filePath: fx.paths.linkToOutside, source: "text_scan" },
        { filePath: "~/notes.md", source: "text_scan" },
        { filePath: fx.paths.inFiles, source: "text_scan" },
        { filePath: fx.paths.linkIntoFiles, source: "Write" },
      ], { chatType: "private" });
      expect(sent).toEqual(["in-work.pdf", "secret.json", "link.json", "notes.md", "via-link.pdf"]);
      // 不给类型、chatId 为正数也按私聊
      const r2 = await send(fx, [{ filePath: fx.paths.outside, source: "a" }], { chatType: undefined, chatId: 42 });
      expect(r2.sent).toEqual(["secret.json"]);
    } finally { fx.cleanup(); }
  });
});

describe("发文件：群聊里工作目录是家目录或根目录时不算允许范围", () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = require("fs");
  const { tmpdir } = require("os");

  function fixture() {
    const root = mkdtempSync(join(tmpdir(), "tg-relay-home-"));
    const home = join(root, "home");
    const project = join(home, "proj");
    const files = join(root, "bridge", "files");
    for (const d of [project, files]) mkdirSync(d, { recursive: true });
    const inHome = join(home, "notes.md");
    const inProject = join(project, "out.pdf");
    writeFileSync(inHome, "x");
    writeFileSync(inProject, "x");
    return { home, project, files, inHome, inProject, cleanup: () => rmSync(root, { recursive: true, force: true }) };
  }

  async function send(fx, capturedFiles, { chatType = "supergroup", chatId = chatType === "private" ? 42 : -100123, workDir }) {
    const sent = [];
    await sendCapturedOutputs({
      chatId, chatType, workDir, homeDir: fx.home, home: fx.home,
      resultSuccess: true, capturedImages: [], capturedFiles, fileDir: fx.files,
      sendPhoto: async (_c, _b, name) => sent.push(name),
      sendDocument: async (_c, _b, name) => sent.push(name),
      logger: { log() {}, error() {} },
      sleepMs: 0,
    });
    return sent;
  }

  test("群聊：工作目录就是家目录时，家目录下的文件不发", async () => {
    const fx = fixture();
    try {
      const sent = await send(fx, [
        { filePath: fx.inHome, source: "text_scan" },
        { filePath: "~/proj/out.pdf", source: "Write" },
      ], { workDir: fx.home });
      expect(sent).toEqual([]);
    } finally { fx.cleanup(); }
  });

  test("群聊：工作目录是根目录时不发", async () => {
    const fx = fixture();
    try {
      const sent = await send(fx, [{ filePath: fx.inProject, source: "text_scan" }], { chatType: "group", workDir: "/" });
      expect(sent).toEqual([]);
    } finally { fx.cleanup(); }
  });

  test("群聊：工作目录是家目录下的子目录时，子目录内的照发、子目录外的不发", async () => {
    const fx = fixture();
    try {
      const sent = await send(fx, [
        { filePath: fx.inProject, source: "text_scan" },
        { filePath: fx.inHome, source: "text_scan" },
      ], { workDir: fx.project });
      expect(sent).toEqual(["out.pdf"]);
    } finally { fx.cleanup(); }
  });

  test("私聊：工作目录是家目录或根目录都不影响，照发", async () => {
    const fx = fixture();
    try {
      for (const workDir of [fx.home, "/"]) {
        const sent = await send(fx, [
          { filePath: fx.inHome, source: "text_scan" },
          { filePath: fx.inProject, source: "text_scan" },
        ], { chatType: "private", workDir });
        expect(sent).toEqual(["notes.md", "out.pdf"]);
      }
    } finally { fx.cleanup(); }
  });
});
