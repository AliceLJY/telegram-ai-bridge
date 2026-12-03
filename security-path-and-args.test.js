// 边界与安全测试 ②：用户发来的文字进到目录切换、命令行参数时会不会跑出预期范围。
// - /dir 走 dir-manager.js：用真实临时目录（含符号链接）测。
// - 发给 CLI 后端的 prompt 走 adapters/cli-agent.js 的 spawn（不经 shell）：
//   用一个假的 kimi 可执行文件把收到的 argv 和 cwd 原样写下来，看 prompt 是不是只占一个参数位。
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { createDirManager } from "./dir-manager.js";

let root;
beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "tg-bridge-sec-dirs-")));
  mkdirSync(join(root, "home"));
  mkdirSync(join(root, "work", "sub"), { recursive: true });
  mkdirSync(join(root, "-dash"));
  writeFileSync(join(root, "plain.txt"), "x");
  symlinkSync(join(root, "work"), join(root, "link-to-work"));
  symlinkSync(join(root, "plain.txt"), join(root, "link-to-file"));
  symlinkSync(join(root, "nowhere"), join(root, "dangling"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("/dir 目录切换（dir-manager）", () => {
  test("不存在、是文件、悬空链接、指向文件的链接都拒绝，当前目录不变", () => {
    const dm = createDirManager(join(root, "home"));
    for (const target of [join(root, "nope"), join(root, "plain.txt"), join(root, "dangling"), join(root, "link-to-file")]) {
      const r = dm.switchDir(1, target);
      expect(r.ok).toBe(false);
      expect(dm.current(1)).toBe(join(root, "home"));
    }
  });

  test("带换行的输入不会被拆成两个路径，按整串找不到就拒绝", () => {
    const dm = createDirManager(join(root, "home"));
    const r = dm.switchDir(1, `${join(root, "work")}\n${join(root, "home")}`);
    expect(r.ok).toBe(false);
    expect(dm.current(1)).toBe(join(root, "home"));
  });

  test("以横杠开头的目录名按普通路径处理；单独一个 - 才是回到上一个目录", () => {
    const dm = createDirManager(join(root, "home"));
    expect(dm.switchDir(1, "-").ok).toBe(false); // 还没有上一个
    expect(dm.switchDir(1, join(root, "-dash")).current).toBe(join(root, "-dash"));
    expect(dm.switchDir(1, "-").current).toBe(join(root, "home"));
    expect(dm.switchDir(1, "-").current).toBe(join(root, "-dash"));
  });

  test("指向目录的符号链接可以切过去，记录的是链接路径本身（不解析成真实路径）", () => {
    const dm = createDirManager(join(root, "home"));
    const r = dm.switchDir(1, join(root, "link-to-work"));
    expect(r.ok).toBe(true);
    expect(r.current).toBe(join(root, "link-to-work"));
  });

  test("不同聊天的当前目录互不影响；历史去重、最多 10 条", () => {
    const dm = createDirManager(join(root, "home"));
    dm.switchDir(1, join(root, "work"));
    expect(dm.current(2)).toBe(join(root, "home"));
    for (let i = 0; i < 12; i++) {
      const d = join(root, "hist", String(i));
      mkdirSync(d, { recursive: true });
      dm.switchDir(1, d);
    }
    dm.switchDir(1, join(root, "hist", "5"));
    const hist = dm.history(1);
    expect(hist).toHaveLength(10);
    expect(new Set(hist).size).toBe(10);
    expect(hist[0]).toBe(join(root, "hist", "5"));
  });

  test("现状：没有允许范围，能切到根目录（只有主人能发 /dir，记录在案）", () => {
    const dm = createDirManager(join(root, "home"));
    expect(dm.switchDir(1, "/").ok).toBe(true);
  });

  // 疑似 bug：dir-manager.js 用 resolve(expanded) 解析相对路径，基准是 bridge 进程的 cwd，
  // 而不是这个聊天当前所在的目录。在 /a 里发 `/dir sub` 会去找 <bridge 进程目录>/sub。
  test.failing("相对路径应当相对于聊天当前目录解析", () => {
    const dm = createDirManager(join(root, "work"));
    const r = dm.switchDir(1, "sub");
    expect(r.ok).toBe(true);
    expect(r.current).toBe(join(root, "work", "sub"));
  });
});

describe("prompt 进 CLI 后端的命令行参数（kimi 适配器 + 真 spawn）", () => {
  let binDir;
  let argvFile;
  let createAdapter;

  beforeAll(async () => {
    binDir = mkdtempSync(join(tmpdir(), "tg-bridge-sec-bin-"));
    argvFile = join(binDir, "argv.json");
    const fake = join(binDir, "fake-kimi");
    // 假 CLI：把 argv 和 cwd 写成 JSON，再吐一帧正常回复
    writeFileSync(fake, [
      "#!/usr/bin/env bun",
      `require("fs").writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));`,
      `console.log(JSON.stringify({ role: "assistant", content: "ok" }));`,
    ].join("\n") + "\n");
    chmodSync(fake, 0o755);
    process.env.KIMI_BIN = fake;
    ({ createAdapter } = await import(`./adapters/kimi.js?sec=${Date.now()}`));
  });
  afterAll(() => {
    rmSync(binDir, { recursive: true, force: true });
    delete process.env.KIMI_BIN;
  });

  async function runPrompt(prompt, cwd) {
    const adapter = createAdapter({ cwd });
    for await (const _ev of adapter.streamQuery(prompt, null, new AbortController().signal)) { /* drain */ }
    return JSON.parse(readFileSync(argvFile, "utf8"));
  }

  test("以横杠开头、带换行和 shell 元字符的 prompt 原样占一个参数位，紧跟在 -p 后面", async () => {
    const nasty = "--yolo\n$(touch /tmp/pwned) ; rm -rf ~ `id` 'q\" \\ 中文";
    const got = await runPrompt(nasty, join(root, "work"));
    const i = got.argv.indexOf("-p");
    expect(i).toBe(0);
    expect(got.argv[i + 1]).toBe(nasty);
    expect(got.argv.filter((a) => a === "--yolo")).toHaveLength(0);
  });

  test("子进程的工作目录就是传进来的 cwd", async () => {
    const got = await runPrompt("hi", join(root, "work", "sub"));
    expect(realpathSync(got.cwd)).toBe(join(root, "work", "sub"));
  });
});
