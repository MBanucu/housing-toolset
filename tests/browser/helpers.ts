import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { sendRawRequest } from "../../src/browser/client.ts";

export const ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
export const WORKER_SCRIPT = path.join(ROOT, "src", "browser", "worker.ts");
export const CLI_SCRIPT = path.join(ROOT, "src", "browser", "cli.ts");
export const FAKE_SERVER = path.join(ROOT, "tests", "browser", "fake-mcp-server.ts");

// Safety net: if anything in a test accidentally lazy-starts a worker from this
// process without sandbox env, it must never reach the default real SSH transport.
process.env.HOUSING_TOOLSET_MCP_COMMAND = process.execPath;
process.env.HOUSING_TOOLSET_MCP_ARGS = JSON.stringify([FAKE_SERVER]);

export type Sandbox = {
  root: string;
  home: string;
  fakeDir: string;
  stateFile: string;
  logFile: string;
  extraEnv: Record<string, string>;
  env: (overrides?: Record<string, string | undefined>) => NodeJS.ProcessEnv;
};

export function makeSandbox(extraEnv: Record<string, string> = {}): Sandbox {
  const base = os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, "hb-"));
  const home = path.join(root, "home");
  const fakeDir = path.join(root, "fake");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(fakeDir, { recursive: true });
  const stateFile = path.join(fakeDir, "state.json");
  const logFile = path.join(fakeDir, "events.jsonl");
  const sandbox: Sandbox = {
    root,
    home,
    fakeDir,
    stateFile,
    logFile,
    extraEnv,
    env(overrides = {}) {
      const merged: NodeJS.ProcessEnv = {
        ...process.env,
        HOUSING_TOOLSET_HOME: home,
        HOUSING_TOOLSET_MCP_COMMAND: process.execPath,
        HOUSING_TOOLSET_MCP_ARGS: JSON.stringify([FAKE_SERVER]),
        FAKE_MCP_STATE: stateFile,
        FAKE_MCP_LOG: logFile,
        ...sandbox.extraEnv,
      };
      delete merged.HOUSING_TOOLSET_IDLE_MS;
      if (sandbox.extraEnv.HOUSING_TOOLSET_IDLE_MS) {
        merged.HOUSING_TOOLSET_IDLE_MS = sandbox.extraEnv.HOUSING_TOOLSET_IDLE_MS;
      }
      for (const [key, value] of Object.entries(overrides)) {
        if (value === undefined) delete merged[key];
        else merged[key] = value;
      }
      return merged;
    },
  };
  return sandbox;
}

export type WorkerProc = {
  child: ChildProcess;
  stdout: string;
  stderr: string;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null;
};

export function spawnWorkerProc(
  sandbox: Sandbox,
  extraEnv: Record<string, string> = {},
): WorkerProc {
  const child = spawn(process.execPath, [WORKER_SCRIPT], {
    cwd: ROOT,
    env: sandbox.env(extraEnv),
    stdio: ["ignore", "pipe", "pipe"],
  });
  const proc: WorkerProc = {
    child,
    stdout: "",
    stderr: "",
    exitInfo: null,
    exited: Promise.resolve({ code: null, signal: null }),
  };
  child.stdout!.setEncoding("utf8");
  child.stderr!.setEncoding("utf8");
  child.stdout!.on("data", (chunk: string) => {
    proc.stdout += chunk;
  });
  child.stderr!.on("data", (chunk: string) => {
    proc.stderr += chunk;
  });
  proc.exited = new Promise((resolve) => {
    child.on("exit", (code, signal) => {
      proc.exitInfo = { code, signal };
      resolve({ code, signal });
    });
  });
  return proc;
}

export async function waitForPing(
  sandbox: Sandbox,
  timeoutMs = 6000,
  proc?: WorkerProc,
): Promise<void> {
  const socketPath = path.join(sandbox.home, "worker.sock");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc?.exitInfo) {
      throw new Error(
        `worker exited early code=${proc.exitInfo.code} signal=${proc.exitInfo.signal} stderr=${proc.stderr}`,
      );
    }
    if (proc && !proc.stdout.includes("listening on")) {
      await sleep(30);
      continue;
    }
    try {
      const response = await sendRawRequest(socketPath, "ping", {}, 500);
      if (response?.ok) {
        if (proc?.exitInfo) {
          throw new Error(
            `worker exited early code=${proc.exitInfo.code} signal=${proc.exitInfo.signal} stderr=${proc.stderr}`,
          );
        }
        return;
      }
    } catch {
      // retry
    }
    await sleep(30);
  }
  throw new Error(`worker did not answer ping within ${timeoutMs}ms; stderr=${proc?.stderr ?? ""}`);
}

export async function startWorker(
  sandbox: Sandbox,
  extraEnv: Record<string, string> = {},
): Promise<WorkerProc> {
  const proc = spawnWorkerProc(sandbox, extraEnv);
  await waitForPing(sandbox, 6000, proc);
  return proc;
}

export async function stopWorkerProc(proc: WorkerProc | null | undefined): Promise<void> {
  if (!proc || proc.exitInfo) return;
  try {
    proc.child.kill("SIGKILL");
  } catch {
    // ignore
  }
  await Promise.race([proc.exited, sleep(2000)]);
  if (!proc.exitInfo) {
    try {
      proc.child.kill("SIGKILL");
    } catch {
      // ignore
    }
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5000,
  label = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(25);
  }
  throw new Error(`timed out waiting for ${label}`);
}

export function readLog(sandbox: Sandbox): any[] {
  try {
    return fs
      .readFileSync(sandbox.logFile, "utf8")
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

export function readFakeState(sandbox: Sandbox): {
  tabs: any[];
  activeCalls: number;
  maxConcurrentCalls: number;
  maxOpenTabs: number;
  sentMessages: any[];
} {
  try {
    const parsed = JSON.parse(fs.readFileSync(sandbox.stateFile, "utf8"));
    return {
      tabs: Array.isArray(parsed.tabs) ? parsed.tabs : [],
      activeCalls: Number(parsed.activeCalls) || 0,
      maxConcurrentCalls: Number(parsed.maxConcurrentCalls) || 0,
      maxOpenTabs: Number(parsed.maxOpenTabs) || 0,
      sentMessages: Array.isArray(parsed.sentMessages) ? parsed.sentMessages : [],
    };
  } catch {
    return { tabs: [], activeCalls: 0, maxConcurrentCalls: 0, maxOpenTabs: 0, sentMessages: [] };
  }
}

export function readWorkerState(sandbox: Sandbox): any {
  try {
    return JSON.parse(fs.readFileSync(path.join(sandbox.home, "worker.state.json"), "utf8"));
  } catch {
    return null;
  }
}

export function listHomeFiles(sandbox: Sandbox): string[] {
  try {
    return fs.readdirSync(sandbox.home);
  } catch {
    return [];
  }
}

export async function runCli(
  sandbox: Sandbox,
  args: string[],
  extraEnv: Record<string, string> = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_SCRIPT, ...args], {
      cwd: ROOT,
      env: sandbox.env(extraEnv),
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout!.setEncoding("utf8");
    child.stderr!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr!.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.stdin!.end();
    child.on("exit", (code) => resolve({ code, stdout, stderr }));
  });
}

export function cleanupSandbox(sandbox: Sandbox): void {
  try {
    fs.rmSync(sandbox.root, { recursive: true, force: true });
  } catch {
    // ignore
  }
}
