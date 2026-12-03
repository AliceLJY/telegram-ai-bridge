// 测试专用：在子进程里加载真实的 bridge.js（grammy 被桩掉），跑一个场景模块，取回结果。
// 子进程的 HOME、会话库、任务库、共享上下文库都指到临时目录，不碰本机真实数据，也不联网。
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const REPO_DIR = join(import.meta.dir, "..");

export const HARNESS_OWNER_ID = 424242;

export function runBridgeScenario(scenarioPath, { env = {}, timeoutMs = 20000 } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), "tg-bridge-harness-"));
  try {
    const childEnv = {
      PATH: process.env.PATH,
      HOME: tmp,
      TELEGRAM_BOT_TOKEN: "000000:harness-fake-token",
      OWNER_TELEGRAM_ID: String(HARNESS_OWNER_ID),
      DEFAULT_BACKEND: "claude",
      ENABLED_BACKENDS: "claude",
      SESSIONS_DB: join(tmp, "sessions.db"),
      TASKS_DB: join(tmp, "tasks.db"),
      SHARED_CONTEXT_BACKEND: "sqlite",
      SHARED_CONTEXT_DB: join(tmp, "shared-context.db"),
      CRON_ENABLED: "false",
      A2A_ENABLED: "false",
      HARNESS_SCENARIO: scenarioPath,
      ...env,
    };
    for (const [key, value] of Object.entries(childEnv)) {
      if (value === undefined) delete childEnv[key];
    }
    const proc = Bun.spawnSync({
      cmd: [process.execPath, "--preload", join(import.meta.dir, "bridge-harness-preload.js"), join(REPO_DIR, "bridge.js")],
      cwd: REPO_DIR,
      env: childEnv,
      stdout: "pipe",
      stderr: "pipe",
      timeout: timeoutMs,
    });
    const stdout = proc.stdout.toString();
    const stderr = proc.stderr.toString();
    const line = stdout.split("\n").find((l) => l.startsWith("HARNESS_RESULT:"));
    return {
      exitCode: proc.exitCode,
      stdout,
      stderr,
      result: line ? JSON.parse(line.slice("HARNESS_RESULT:".length)) : null,
    };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
