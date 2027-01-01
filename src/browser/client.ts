import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  exitCodeFor,
  isValidAgentName,
  resolveHome,
  socketPathFor,
} from "./protocol.ts";

export type RunOptions = {
  home?: string;
  blockedUrlPatterns?: string[];
  keepTab?: boolean;
  start?: boolean;
  timeoutMs?: number;
};

export type ClientOptions = {
  home?: string;
  start?: boolean;
  timeoutMs?: number;
};

export class WorkerUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkerUnavailableError";
  }
}

function networkError(error: any): boolean {
  const code = error?.code;
  return code === "ENOENT" || code === "ECONNREFUSED" || code === "ECONNRESET" || code === "EPIPE";
}

export function sendRawRequest(
  socketPath: string,
  method: string,
  params: unknown = {},
  timeoutMs = 120000,
): Promise<any> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let buffer = "";
    const socket = net.connect(socketPath);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new WorkerUnavailableError(`browser worker request timed out: ${method}`));
    }, timeoutMs);
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      fn();
    };
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      socket.write(`${JSON.stringify({ id: 1, method, params })}\n`);
    });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const index = buffer.indexOf("\n");
      if (index === -1) return;
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      let response: any;
      try {
        response = JSON.parse(line);
      } catch (error) {
        finish(() => reject(new WorkerUnavailableError(`invalid worker response: ${String(error)}`)));
        return;
      }
      finish(() => resolve(response));
    });
    socket.on("error", (error: any) => {
      const wrapped = new WorkerUnavailableError(
        `browser worker unavailable: ${error?.code ?? error?.message ?? error}`,
      );
      (wrapped as any).code = error?.code;
      finish(() => reject(wrapped));
    });
    socket.on("close", () => {
      if (!settled) {
        // The worker may have stopped right after writing the response.
        const line = buffer.trim();
        if (line) {
          try {
            const response = JSON.parse(line);
            finish(() => resolve(response));
            return;
          } catch {
            // fall through
          }
        }
        const wrapped = new WorkerUnavailableError("browser worker closed the connection");
        // Mark as a post-connect drop so callers never auto-start a second worker
        // and replay an operation that may already have started.
        (wrapped as any).code = "ECONNRESET";
        finish(() => reject(wrapped));
      }
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForSocket(socketPath: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await new Promise<boolean>((resolve) => {
      const socket = net.connect(socketPath);
      const done = (value: boolean) => {
        socket.removeAllListeners();
        socket.destroy();
        resolve(value);
      };
      socket.once("connect", () => done(true));
      socket.once("error", () => done(false));
    });
    if (ok) return;
    await sleep(40);
  }
  throw new WorkerUnavailableError(`browser worker did not start within ${timeoutMs}ms`);
}

export function spawnWorkerProcess(home: string, options: { idleTimeoutMs?: number } = {}): void {
  const workerScript = fileURLToPath(new URL("./worker.ts", import.meta.url));
  const env: NodeJS.ProcessEnv = { ...process.env, HOUSING_TOOLSET_HOME: home };
  if (options.idleTimeoutMs !== undefined) env.HOUSING_TOOLSET_IDLE_MS = String(options.idleTimeoutMs);
  const child = spawn(process.execPath, [workerScript], {
    env,
    detached: true,
    stdio: "ignore",
  });
  child.unref();
}

export async function ensureWorker(
  options: { home?: string; idleTimeoutMs?: number } = {},
): Promise<string> {
  const home = resolveHome(options.home);
  const socketPath = socketPathFor(home);
  try {
    await sendRawRequest(socketPath, "ping", {}, 1000);
    return socketPath;
  } catch {
    // not running yet
  }
  spawnWorkerProcess(home, { idleTimeoutMs: options.idleTimeoutMs });
  await waitForSocket(socketPath);
  return socketPath;
}

export async function requestWorker(
  method: string,
  params: unknown = {},
  options: ClientOptions = {},
): Promise<any> {
  const home = resolveHome(options.home);
  const socketPath = socketPathFor(home);
  const timeoutMs = options.timeoutMs ?? 120000;
  const shouldStart = options.start !== false;
  try {
    return await sendRawRequest(socketPath, method, params, timeoutMs);
  } catch (error: any) {
    const code = error?.code;
    const notRunning = code === "ENOENT" || code === "ECONNREFUSED";
    if (!shouldStart || !notRunning) throw error;
    await ensureWorker({ home });
    return await sendRawRequest(socketPath, method, params, timeoutMs);
  }
}

function normalizeResponse(response: any): Record<string, any> {
  if (response && response.ok) {
    const result = response.result ?? {};
    return { ok: true, ...result };
  }
  const error = response?.error ?? { code: "tool_error", message: "unknown worker error" };
  const code = String(error.code ?? "tool_error");
  const details = error.details && typeof error.details === "object" ? error.details : {};
  return {
    ok: false,
    status: code,
    code,
    message: String(error.message ?? code),
    exitCode: typeof error.exitCode === "number" ? error.exitCode : exitCodeFor(code),
    ...details,
  };
}

export async function runBrowserCommands(
  agent: string,
  commands: string | string[],
  options: RunOptions = {},
): Promise<Record<string, any>> {
  if (!isValidAgentName(agent)) {
    return {
      ok: false,
      status: "validation_error",
      code: "validation_error",
      message: `invalid agent name: ${JSON.stringify(agent)}`,
      exitCode: exitCodeFor("validation_error"),
    };
  }
  try {
    const response = await requestWorker(
      "run",
      {
        agent,
        commands,
        blockedUrlPatterns: options.blockedUrlPatterns ?? [],
        keepTab: options.keepTab === true,
      },
      { home: options.home, start: options.start ?? true, timeoutMs: options.timeoutMs },
    );
    return normalizeResponse(response);
  } catch (error: any) {
    return {
      ok: false,
      status: "connection_error",
      code: "connection_error",
      message: String(error?.message ?? error),
      exitCode: exitCodeFor("connection_error"),
    };
  }
}

export async function workerStatus(options: ClientOptions = {}): Promise<Record<string, any>> {
  try {
    const response = await requestWorker("status", {}, { ...options, start: options.start ?? false });
    return normalizeResponse(response);
  } catch (error: any) {
    if (error instanceof WorkerUnavailableError || networkError(error)) {
      return {
        ok: true,
        running: false,
        status: "not_running",
        exitCode: 0,
        message: "browser worker is not running",
      };
    }
    throw error;
  }
}

export async function stopWorker(options: ClientOptions = {}): Promise<Record<string, any>> {
  try {
    const response = await requestWorker("stop", {}, { ...options, start: false });
    return normalizeResponse(response);
  } catch (error: any) {
    if (error instanceof WorkerUnavailableError || networkError(error)) {
      return { ok: true, running: false, stopped: false, status: "not_running", exitCode: 0 };
    }
    throw error;
  }
}

export async function releaseHumanCheck(options: ClientOptions = {}): Promise<Record<string, any>> {
  try {
    const response = await requestWorker("release", {}, { ...options, start: options.start ?? false });
    return normalizeResponse(response);
  } catch (error: any) {
    return {
      ok: false,
      status: "connection_error",
      code: "connection_error",
      message: String(error?.message ?? error),
      exitCode: exitCodeFor("connection_error"),
    };
  }
}

export async function resumeHumanCheck(options: ClientOptions = {}): Promise<Record<string, any>> {
  try {
    const response = await requestWorker("resume", {}, { ...options, start: options.start ?? false });
    return normalizeResponse(response);
  } catch (error: any) {
    return {
      ok: false,
      status: "connection_error",
      code: "connection_error",
      message: String(error?.message ?? error),
      exitCode: exitCodeFor("connection_error"),
    };
  }
}

export { resolveHome, socketPathFor };
export { BrowserWorkerError, exitCodeFor, isValidAgentName } from "./protocol.ts";
