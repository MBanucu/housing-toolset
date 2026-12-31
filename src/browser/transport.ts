import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { BrowserWorkerError } from "./protocol.ts";

export type TransportOptions = {
  command?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  requestTimeoutMs?: number;
};

export const DEFAULT_MCP_COMMAND = "ssh";
export const DEFAULT_MCP_HOST = "nixos";

export function defaultMcpArgs(host: string = DEFAULT_MCP_HOST): string[] {
  return [
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=10",
    host,
    "npx",
    "--yes",
    "@browsermcp/mcp@latest",
    "--caps",
    "cdp",
  ];
}

export const DEFAULT_MCP_ARGS = defaultMcpArgs();

export function resolveMcpCommand(env: NodeJS.ProcessEnv = process.env): { command: string; args: string[] } {
  const command = env.HOUSING_TOOLSET_MCP_COMMAND || DEFAULT_MCP_COMMAND;
  const host = (env.BROWSERMCP_HOST || DEFAULT_MCP_HOST).trim() || DEFAULT_MCP_HOST;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(host)) {
    throw new BrowserWorkerError("validation_error", "BROWSERMCP_HOST must be a hostname or SSH alias");
  }
  let args = defaultMcpArgs(host);
  if (env.HOUSING_TOOLSET_MCP_ARGS) {
    const parsed = JSON.parse(env.HOUSING_TOOLSET_MCP_ARGS);
    if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) {
      throw new BrowserWorkerError("validation_error", "HOUSING_TOOLSET_MCP_ARGS must be a JSON array of strings");
    }
    args = parsed;
  }
  return { command, args };
}

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

export class JsonRpcTransport {
  private child: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private buffer = "";
  private closed = false;
  private options: TransportOptions;

  constructor(options: TransportOptions = {}) {
    this.options = options;
  }

  get alive(): boolean {
    return this.child !== null && !this.closed && this.child.exitCode === null;
  }

  start(): void {
    if (this.alive) return;
    const resolved = resolveMcpCommand(this.options.env ?? process.env);
    const command = this.options.command ?? resolved.command;
    const args = this.options.args ?? resolved.args;
    this.closed = false;
    this.child = spawn(command, args, {
      env: this.options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.onData(chunk));
    this.child.stderr.on("data", () => {
      // Never log child stderr: it may carry platform or credential details.
    });
    this.child.on("error", (error) => {
      this.failAll(new BrowserWorkerError("tool_error", `MCP transport error: ${error.message}`));
    });
    this.child.on("exit", (code, signal) => {
      const wasClosed = this.closed;
      this.child = null;
      this.closed = true;
      if (!wasClosed) {
        this.failAll(
          new BrowserWorkerError("tool_error", `MCP transport exited unexpectedly (code=${code}, signal=${signal})`),
        );
      }
    });
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let index = this.buffer.indexOf("\n");
    while (index !== -1) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (line) this.handleLine(line);
      index = this.buffer.indexOf("\n");
    }
  }

  private handleLine(line: string): void {
    let message: any;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message && message.id !== undefined && this.pending.has(message.id)) {
      const pending = this.pending.get(message.id)!;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) {
        const text = typeof message.error.message === "string" ? message.error.message : JSON.stringify(message.error);
        pending.reject(new BrowserWorkerError("tool_error", `MCP error: ${text}`));
      } else {
        pending.resolve(message.result);
      }
    }
  }

  private failAll(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  private write(message: unknown): void {
    if (!this.alive || !this.child) {
      throw new BrowserWorkerError("tool_error", "MCP transport is not running");
    }
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  request(method: string, params?: unknown): Promise<any> {
    if (!this.alive) throw new BrowserWorkerError("tool_error", "MCP transport is not running");
    const id = this.nextId++;
    const timeoutMs = this.options.requestTimeoutMs ?? 120000;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new BrowserWorkerError("tool_error", `MCP request timed out: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.write({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error as Error);
      }
    });
  }

  notify(method: string, params?: unknown): void {
    const message: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (params !== undefined) message.params = params;
    this.write(message);
  }

  close(): void {
    this.closed = true;
    this.failAll(new BrowserWorkerError("tool_error", "MCP transport closed"));
    const child = this.child;
    this.child = null;
    if (child) {
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      try {
        child.kill();
      } catch {
        // ignore
      }
    }
  }
}

function extractToolText(result: any): string {
  if (!result) return "";
  const content = result.content;
  if (Array.isArray(content)) {
    return content
      .filter((part) => part && part.type === "text" && typeof part.text === "string")
      .map((part) => part.text)
      .join("\n");
  }
  if (typeof result.text === "string") return result.text;
  return "";
}

export class AgentMcpSession {
  agent: string;
  private transport: JsonRpcTransport;
  private initialized = false;
  initializedAt: string | null = null;

  constructor(agent: string, options: TransportOptions = {}) {
    this.agent = agent;
    this.transport = new JsonRpcTransport(options);
  }

  get alive(): boolean {
    return this.transport.alive && this.initialized;
  }

  async ensureInitialized(): Promise<void> {
    if (this.alive) return;
    this.initialized = false;
    this.transport.start();
    await this.transport.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: this.agent, version: "0.1.0" },
    });
    this.transport.notify("notifications/initialized");
    this.initialized = true;
    this.initializedAt = new Date().toISOString();
  }

  async callBrowser(commands: string | string[]): Promise<string> {
    await this.ensureInitialized();
    const text = Array.isArray(commands) ? commands.join("\n") : commands;
    const result = await this.transport.request("tools/call", {
      name: "browser",
      arguments: { commands: text },
    });
    const output = extractToolText(result);
    if (result && result.isError) {
      throw new BrowserWorkerError("tool_error", output || "browser tool returned an error");
    }
    return output;
  }

  close(): void {
    this.initialized = false;
    this.transport.close();
  }
}
