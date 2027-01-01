import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  AgentMcpSession,
  resolveMcpCommand,
} from "./transport.ts";
import type { TransportOptions } from "./transport.ts";
import {
  BrowserWorkerError,
  DEFAULT_IDLE_TIMEOUT_MS,
  assertValidAgent,
  lockPathFor,
  logPathFor,
  matchesBlockedUrl,
  normalizeCommands,
  parseTabList,
  resolveHome,
  socketPathFor,
  statePathFor,
} from "./protocol.ts";
import type { TabInfo } from "./protocol.ts";

export type ActiveTabRecord = {
  agent: string;
  tabId: string;
  url: string;
  title?: string;
};

export type PersistedState = {
  pid: number;
  startedAt: string;
  agents: Record<string, { initializedAt: string }>;
  activeTab: ActiveTabRecord | null;
  awaitingHuman: (ActiveTabRecord & { since: string }) | null;
  cleanupFailed: { agent: string; tabId: string; url?: string; error: string; since: string } | null;
  lastError: { code: string; message: string; details?: Record<string, unknown>; at: string } | null;
};

export type WorkerOptions = {
  home?: string;
  idleTimeoutMs?: number;
  transport?: TransportOptions;
};

function emptyState(pid: number, startedAt: string): PersistedState {
  return {
    pid,
    startedAt,
    agents: {},
    activeTab: null,
    awaitingHuman: null,
    cleanupFailed: null,
    lastError: null,
  };
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    return error?.code === "EPERM";
  }
}

function writeJsonAtomic(filePath: string, value: unknown): void {
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // ignore
  }
}

export class BrowserWorker {
  home: string;
  socketPath: string;
  lockPath: string;
  statePath: string;
  logPath: string;
  idleTimeoutMs: number;
  private transportOptions: TransportOptions;
  private state: PersistedState;
  private sessions = new Map<string, AgentMcpSession>();
  private runtimeTab: ActiveTabRecord | null = null;
  private activeOperation: { agent: string; startedAt: string; commandCount: number } | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private queueDepth = 0;
  private server: net.Server | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private shuttingDown = false;
  private shutdownPromise: Promise<void> | null = null;
  private lockAcquired = false;
  private logStream: fs.WriteStream | null = null;

  constructor(options: WorkerOptions = {}) {
    this.home = resolveHome(options.home);
    this.socketPath = socketPathFor(this.home);
    this.lockPath = lockPathFor(this.home);
    this.statePath = statePathFor(this.home);
    this.logPath = logPathFor(this.home);
    this.transportOptions = options.transport ?? {};
    const envIdle = process.env.HOUSING_TOOLSET_IDLE_MS ? Number(process.env.HOUSING_TOOLSET_IDLE_MS) : NaN;
    this.idleTimeoutMs =
      options.idleTimeoutMs ?? (Number.isFinite(envIdle) && envIdle > 0 ? envIdle : DEFAULT_IDLE_TIMEOUT_MS);
    this.state = emptyState(process.pid, new Date().toISOString());
  }

  private log(event: string, fields: Record<string, unknown> = {}): void {
    try {
      // Log only operational metadata, never commands, URLs, tokens or credentials.
      const line = JSON.stringify({ at: new Date().toISOString(), pid: process.pid, event, ...fields });
      if (this.logStream) this.logStream.write(`${line}\n`);
    } catch {
      // ignore logging failures
    }
  }

  private loadState(): void {
    try {
      const raw = fs.readFileSync(this.statePath, "utf8");
      const persisted = JSON.parse(raw);
      this.state = {
        pid: process.pid,
        startedAt: new Date().toISOString(),
        agents: persisted?.agents && typeof persisted.agents === "object" ? persisted.agents : {},
        activeTab: persisted?.activeTab ?? null,
        awaitingHuman: persisted?.awaitingHuman ?? null,
        cleanupFailed: persisted?.cleanupFailed ?? null,
        lastError: persisted?.lastError ?? null,
      };
    } catch {
      this.state = emptyState(process.pid, new Date().toISOString());
    }
  }

  private saveState(): void {
    this.state.pid = process.pid;
    this.state.agents = {};
    for (const [name, session] of this.sessions) {
      if (session.initializedAt) this.state.agents[name] = { initializedAt: session.initializedAt };
    }
    for (const name of Object.keys(this.state.agents)) {
      if (!this.sessions.has(name) && this.state.agents[name]) {
        // Keep only live session names.
        delete this.state.agents[name];
      }
    }
    try {
      writeJsonAtomic(this.statePath, this.state);
    } catch {
      // ignore state write failure
    }
  }

  private acquireLock(): void {
    fs.mkdirSync(this.home, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(this.home, 0o700);
    } catch {
      // ignore
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const fd = fs.openSync(this.lockPath, "wx", 0o600);
        const content = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() });
        fs.writeSync(fd, `${content}\n`);
        fs.closeSync(fd);
        this.lockAcquired = true;
        return;
      } catch (error: any) {
        if (error?.code !== "EEXIST") throw error;
        let holder: any = null;
        try {
          holder = JSON.parse(fs.readFileSync(this.lockPath, "utf8"));
        } catch {
          holder = null;
        }
        const pid = Number(holder?.pid);
        if (isProcessAlive(pid)) {
          throw new BrowserWorkerError(
            "locked",
            `browser worker already running with pid ${pid}`,
            { pid },
          );
        }
        try {
          fs.unlinkSync(this.lockPath);
        } catch (unlinkError: any) {
          if (unlinkError?.code !== "ENOENT") throw unlinkError;
        }
      }
    }
    throw new BrowserWorkerError("locked", "could not acquire browser worker lock");
  }

  async start(): Promise<void> {
    this.acquireLock();
    this.loadState();
    try {
      this.logStream = fs.createWriteStream(this.logPath, { flags: "a", mode: 0o600 });
    } catch {
      this.logStream = null;
    }
    // Remove a stale socket left by a dead worker (lock is held now).
    try {
      fs.unlinkSync(this.socketPath);
    } catch (error: any) {
      if (error?.code !== "ENOENT") {
        // ignore, listen will report a useful error
      }
    }
    this.saveState();
    await new Promise<void>((resolve, reject) => {
      const server = net.createServer((socket) => this.handleConnection(socket));
      server.on("error", reject);
      server.listen(this.socketPath, () => {
        try {
          fs.chmodSync(this.socketPath, 0o600);
        } catch {
          // ignore
        }
        this.server = server;
        resolve();
      });
    });
    this.log("started", { home: this.home });
    this.resetIdleTimer();
  }

  private resetIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.shuttingDown || this.idleTimeoutMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      if (this.shuttingDown) return;
      if (this.activeOperation || this.queueDepth > 0) {
        this.resetIdleTimer();
        return;
      }
      if (this.state.awaitingHuman || this.state.cleanupFailed) {
        this.resetIdleTimer();
        return;
      }
      this.log("idle_shutdown");
      void this.shutdown("idle");
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private handleConnection(socket: net.Socket): void {
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let index = buffer.indexOf("\n");
      while (index !== -1) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line) void this.handleRequestLine(socket, line);
        index = buffer.indexOf("\n");
      }
    });
    socket.on("error", () => {
      // ignore client disconnects
    });
  }

  private async handleRequestLine(socket: net.Socket, line: string): Promise<void> {
    let id: unknown = null;
    try {
      const request = JSON.parse(line);
      id = request?.id ?? null;
      const method = String(request?.method ?? "");
      const params = request?.params ?? {};
      this.resetIdleTimer();
      if (method === "stop") {
        this.sendResponse(socket, id, { ok: true, result: { stopping: true, pid: process.pid } });
        setTimeout(() => void this.shutdown("stop"), 20);
        return;
      }
      const result = await this.dispatch(method, params);
      this.sendResponse(socket, id, { ok: true, result });
    } catch (error: any) {
      if (error instanceof BrowserWorkerError) {
        this.sendResponse(socket, id, {
          ok: false,
          error: {
            code: error.code,
            message: error.message,
            exitCode: error.exitCode,
            details: error.details,
          },
        });
      } else {
        this.sendResponse(socket, id, {
          ok: false,
          error: {
            code: "tool_error",
            message: String(error?.message ?? error),
            exitCode: 1,
            details: {},
          },
        });
      }
    }
  }

  private sendResponse(socket: net.Socket, id: unknown, payload: unknown): void {
    if (socket.destroyed) return;
    try {
      socket.write(`${JSON.stringify({ id, ...(payload as object) })}\n`);
    } catch {
      // ignore
    }
  }

  private async dispatch(method: string, params: any): Promise<unknown> {
    switch (method) {
      case "status":
        return this.statusResult();
      case "run":
        return this.enqueueOperation(() => this.runOperation(params));
      case "release":
        return this.enqueueOperation(() => this.releaseOperation());
      case "resume":
        return this.enqueueOperation(() => this.resumeOperation());
      case "ping":
        return { pong: true, pid: process.pid };
      default:
        throw new BrowserWorkerError("validation_error", `unknown method: ${method}`);
    }
  }

  private enqueueOperation<T>(fn: () => Promise<T>): Promise<T> {
    this.queueDepth++;
    const run = this.queue.then(fn, fn);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run.finally(() => {
      this.queueDepth--;
      this.resetIdleTimer();
    });
  }

  private statusResult(): Record<string, unknown> {
    const runtimeOrphan =
      this.state.activeTab && !this.runtimeTab && !this.activeOperation && !this.state.awaitingHuman
        ? this.state.activeTab
        : null;
    const tab = this.state.awaitingHuman
      ? { ...this.state.awaitingHuman, awaitingHuman: true }
      : this.runtimeTab
        ? { ...this.runtimeTab, awaitingHuman: false }
        : this.state.activeTab
          ? { ...this.state.activeTab, awaitingHuman: false }
          : null;
    return {
      running: true,
      pid: process.pid,
      startedAt: this.state.startedAt,
      home: this.home,
      socketPath: this.socketPath,
      idleTimeoutMs: this.idleTimeoutMs,
      agents: Array.from(this.sessions.keys()),
      active: this.activeOperation,
      queued: this.queueDepth > 0 && !this.activeOperation ? this.queueDepth : 0,
      tab,
      orphanTab: runtimeOrphan,
      awaitingHuman: this.state.awaitingHuman,
      cleanupFailed: this.state.cleanupFailed,
      lastError: this.state.lastError,
    };
  }

  private getSession(agent: string): AgentMcpSession {
    let session = this.sessions.get(agent);
    if (!session) {
      const commandLine = resolveMcpCommand(this.transportOptions.env ?? process.env);
      session = new AgentMcpSession(agent, {
        env: this.transportOptions.env ?? process.env,
        command: this.transportOptions.command ?? commandLine.command,
        args: this.transportOptions.args ?? commandLine.args,
        requestTimeoutMs: this.transportOptions.requestTimeoutMs,
      });
      this.sessions.set(agent, session);
    }
    return session;
  }

  private async ensureSessionInitialized(agent: string): Promise<AgentMcpSession> {
    const session = this.getSession(agent);
    const wasInitialized = session.alive;
    await session.ensureInitialized();
    if (!wasInitialized) {
      this.log("session_initialized", { agent });
      this.saveState();
    }
    return session;
  }

  private async listTabs(session: AgentMcpSession): Promise<TabInfo[]> {
    const output = await session.callBrowser("tab list");
    return parseTabList(output);
  }

  private setLastError(code: string, message: string, details: Record<string, unknown> = {}): void {
    this.state.lastError = { code, message, details, at: new Date().toISOString() };
    this.saveState();
  }

  private errorFromState(code: string, message: string, details: Record<string, unknown>): BrowserWorkerError {
    return new BrowserWorkerError(code, message, details);
  }

  private checkBlocked(): BrowserWorkerError | null {
    if (this.state.cleanupFailed) {
      const { agent, tabId, url, error } = this.state.cleanupFailed;
      return this.errorFromState(
        "cleanup_failed",
        `previous tab cleanup failed for tab ${tabId}; resolve before further operations (${error})`,
        { agent, tabId, url },
      );
    }
    if (this.state.awaitingHuman) {
      const { agent, tabId, url, title } = this.state.awaitingHuman;
      return this.errorFromState(
        "human_check_required",
        `human verification required for ${url}; resolve the page in Chrome and call release or resume`,
        { agent, tabId, url, title },
      );
    }
    return null;
  }

  private async runOperation(params: any): Promise<unknown> {
    const agent = assertValidAgent(params?.agent);
    const lines = normalizeCommands(params?.commands);
    const blockedUrlPatterns: string[] = Array.isArray(params?.blockedUrlPatterns)
      ? params.blockedUrlPatterns.filter((item: unknown) => typeof item === "string")
      : [];
    // A read-only batch can ask to keep its owned tab open so the next batch
    // for the same agent reuses it instead of opening and closing a tab each
    // time. Guarded sends never set this; `release`, `stop` and idle shutdown
    // still close a kept tab.
    const keepTab = params?.keepTab === true;
    let keptTab = false;

    if (this.shuttingDown) {
      throw new BrowserWorkerError("shutting_down", "browser worker is shutting down");
    }
    const blocked = this.checkBlocked();
    if (blocked) {
      this.setLastError(blocked.code, blocked.message, blocked.details);
      throw blocked;
    }

    const startedAt = new Date().toISOString();
    this.activeOperation = { agent, startedAt, commandCount: lines.length };
    this.log("operation_start", { agent, lines: lines.length });

    let session: AgentMcpSession | null = null;
    let ownedTabId: string | null = null;
    let humanCheck = false;

    try {
      // Orphan detection from persisted state before opening anything.
      if (this.state.activeTab && !this.runtimeTab) {
        const persisted = this.state.activeTab;
        const persistedAgent = this.isValidStoredAgent(persisted.agent) ? persisted.agent : agent;
        const checkSession = await this.ensureSessionInitialized(persistedAgent);
        const tabs = await this.listTabs(checkSession);
        const found = tabs.find((tab) => tab.id === persisted.tabId);
        if (found) {
          const error = this.errorFromState(
            "orphan_tab",
            `tab ${found.id} from a previous worker is still open; close it manually in Chrome before continuing`,
            { tabId: found.id, url: found.url, title: found.title, agent: persisted.agent },
          );
          this.setLastError(error.code, error.message, error.details);
          throw error;
        }
        this.state.activeTab = null;
        this.runtimeTab = null;
        this.saveState();
      }

      // If this worker holds a tab for a different agent, do not open a second
      // one. A tab kept open after another agent's batch is closed first, so
      // the worker still owns at most one tab at a time. A cleanup failure or
      // a human-check handoff keeps blocking as before.
      if (this.runtimeTab && this.runtimeTab.agent !== agent) {
        if (this.state.cleanupFailed) {
          const error = this.errorFromState(
            "orphan_tab",
            `tab ${this.runtimeTab.tabId} owned by ${this.runtimeTab.agent} is still open`,
            { tabId: this.runtimeTab.tabId, url: this.runtimeTab.url, title: this.runtimeTab.title, agent: this.runtimeTab.agent },
          );
          this.setLastError(error.code, error.message, error.details);
          throw error;
        }
        const held = this.runtimeTab;
        const heldSession = await this.ensureSessionInitialized(held.agent);
        await this.cleanupOwnedTab(held.agent, heldSession, held.tabId, held.url, held.title ?? "");
      }

      session = await this.ensureSessionInitialized(agent);
      const beforeTabs = await this.listTabs(session);
      const beforeIds = new Set(beforeTabs.map((tab) => tab.id));

      let existingTabId: string | null = null;
      if (this.runtimeTab && this.runtimeTab.agent === agent && beforeIds.has(this.runtimeTab.tabId)) {
        existingTabId = this.runtimeTab.tabId;
      } else if (this.runtimeTab) {
        this.runtimeTab = null;
        this.state.activeTab = null;
        this.saveState();
      }

      let toolError: BrowserWorkerError | null = null;
      let output = "";
      let tabInfo: TabInfo | undefined;
      const outputs: string[] = [];

      const recordOwnedTab = (tabs: TabInfo[]) => {
        const afterIds = new Set(tabs.map((tab) => tab.id));
        if (!ownedTabId) {
          if (existingTabId && afterIds.has(existingTabId)) {
            ownedTabId = existingTabId;
            tabInfo = tabs.find((tab) => tab.id === existingTabId);
          } else {
            const newTabs = tabs.filter((tab) => !beforeIds.has(tab.id));
            if (newTabs.length > 0) {
              ownedTabId = newTabs[0].id;
              tabInfo = newTabs[0];
            }
          }
        } else {
          tabInfo = tabs.find((tab) => tab.id === ownedTabId) ?? tabInfo;
        }
        if (ownedTabId) {
          const alreadyOwned = this.runtimeTab?.tabId === ownedTabId;
          this.runtimeTab = {
            agent,
            tabId: ownedTabId,
            url: tabInfo?.url ?? this.runtimeTab?.url ?? "",
            title: tabInfo?.title ?? this.runtimeTab?.title ?? "",
          };
          this.state.activeTab = { ...this.runtimeTab };
          this.saveState();
          if (!alreadyOwned) this.log("tab_owned", { agent, tabId: ownedTabId });
        }
      };

      // Run each line separately so the owned tab id is persisted as soon as
      // the first navigation opens it, before later commands run.
      for (const line of lines) {
        let lineError: BrowserWorkerError | null = null;
        let lineOutput = "";
        try {
          lineOutput = await session.callBrowser(line);
        } catch (error: any) {
          lineError =
            error instanceof BrowserWorkerError
              ? error
              : new BrowserWorkerError("tool_error", String(error?.message ?? error));
        }
        try {
          const tabsNow = await this.listTabs(session);
          recordOwnedTab(tabsNow);
        } catch (error: any) {
          lineError =
            lineError ??
            new BrowserWorkerError("tool_error", String(error?.message ?? error));
        }
        if (this.runtimeTab && matchesBlockedUrl(this.runtimeTab.url, blockedUrlPatterns)) {
          humanCheck = true;
          break;
        }
        if (lineError) {
          toolError = lineError;
          break;
        }
        outputs.push(lineOutput);
      }
      output = outputs.join("\n");

      if (!ownedTabId) {
        if (toolError) {
          this.setLastError(toolError.code, toolError.message, toolError.details);
          throw toolError;
        }
        const error = this.errorFromState("tool_error", "browser batch did not open a tab to own", { agent });
        this.setLastError(error.code, error.message, error.details);
        throw error;
      }

      if (humanCheck && this.runtimeTab) {
        const held = {
          agent,
          tabId: ownedTabId,
          url: this.runtimeTab.url,
          title: this.runtimeTab.title ?? "",
          since: new Date().toISOString(),
        };
        this.state.awaitingHuman = held;
        this.state.activeTab = null;
        this.runtimeTab = null;
        this.saveState();
        const error = this.errorFromState(
          "human_check_required",
          `human verification required for ${held.url}`,
          { agent, tabId: held.tabId, url: held.url, title: held.title },
        );
        this.setLastError(error.code, error.message, error.details);
        this.log("human_check_required", { agent, tabId: held.tabId });
        throw error;
      }

      const ownedUrl = this.runtimeTab!.url;
      const ownedTitle = this.runtimeTab.title ?? "";
      if (keepTab && !toolError) {
        keptTab = true;
        this.log("tab_kept", { agent, tabId: ownedTabId });
      } else {
        await this.cleanupOwnedTab(agent, session, ownedTabId, ownedUrl, ownedTitle);
      }

      if (toolError) {
        this.setLastError(toolError.code, toolError.message, toolError.details);
        throw toolError;
      }

      const result = {
        ok: true,
        status: "completed",
        agent,
        tabId: ownedTabId,
        url: ownedUrl,
        title: tabInfo?.title ?? "",
        output,
        outputs: [...outputs],
      };
      this.log("operation_complete", { agent, tabId: ownedTabId });
      return result;
    } finally {
      if (!keptTab && ownedTabId && !humanCheck && this.runtimeTab && this.runtimeTab.tabId === ownedTabId) {
        // If an unexpected error happened in the middle of cleanup, record it.
        this.state.cleanupFailed = {
          agent,
          tabId: ownedTabId,
          url: this.runtimeTab.url,
          error: "cleanup did not complete",
          since: new Date().toISOString(),
        };
        this.state.activeTab = { ...this.runtimeTab };
        this.saveState();
      }
      this.activeOperation = null;
    }
  }

  private isValidStoredAgent(agent: unknown): agent is string {
    return typeof agent === "string" && /^[a-z0-9][a-z0-9_-]{1,30}$/.test(agent);
  }

  private async cleanupOwnedTab(
    agent: string,
    session: AgentMcpSession,
    tabId: string,
    url: string,
    title: string,
  ): Promise<void> {
    let closeError: string | null = null;
    try {
      await session.callBrowser(`tab close ${tabId}`);
    } catch (error: any) {
      closeError = String(error?.message ?? error);
    }
    // The authoritative check is `tab list`: if the tab is already gone
    // (closed by the user, or a close command that reports "not found"),
    // cleanup succeeded even when the close command returned an error.
    let tabs: TabInfo[] | null = null;
    let listError: string | null = null;
    try {
      tabs = await this.listTabs(session);
    } catch (error: any) {
      listError = String(error?.message ?? error);
    }
    const found = tabs?.find((tab) => tab.id === tabId);
    if (tabs && !found) {
      this.state.activeTab = null;
      this.state.cleanupFailed = null;
      this.runtimeTab = null;
      this.saveState();
      this.log("tab_closed", { agent, tabId });
      return;
    }
    const remainingUrl = found?.url || url;
    const error =
      closeError ??
      listError ??
      (tabs ? `tab ${tabId} is still present after tab close` : "could not verify tab closure");
    this.state.cleanupFailed = {
      agent,
      tabId,
      url: remainingUrl,
      error,
      since: new Date().toISOString(),
    };
    this.state.activeTab = { agent, tabId, url: remainingUrl, title };
    this.runtimeTab = null;
    this.setLastError("cleanup_failed", `failed to close tab ${tabId}: ${error}`, { tabId, url: remainingUrl, agent });
    this.log("cleanup_failed", { agent, tabId });
    throw this.errorFromState("cleanup_failed", `failed to close tab ${tabId}: ${error}`, {
      agent,
      tabId,
      url: remainingUrl,
      title,
    });
  }

  private async releaseOperation(): Promise<unknown> {
    // `release` also resolves a previous cleanup failure: it retries closing
    // the recorded tab (or clears the block if the tab is already gone).
    if (!this.state.awaitingHuman && !this.runtimeTab && !this.state.activeTab && !this.state.cleanupFailed) {
      return { ok: true, released: false };
    }
    const held = this.state.awaitingHuman ?? this.runtimeTab ?? this.state.activeTab;
    if (!held) {
      this.state.cleanupFailed = null;
      this.state.activeTab = null;
      this.saveState();
      return { ok: true, released: false, clearedCleanupFailure: true };
    }
    const agent = held.agent;
    if (!this.isValidStoredAgent(agent)) {
      throw new BrowserWorkerError("validation_error", "stored agent name is invalid");
    }
    const session = await this.ensureSessionInitialized(agent);
    await this.cleanupOwnedTab(agent, session, held.tabId, held.url, held.title ?? "");
    this.state.awaitingHuman = null;
    this.state.activeTab = null;
    this.state.cleanupFailed = null;
    this.runtimeTab = null;
    this.saveState();
    return { ok: true, released: true, agent, tabId: held.tabId, url: held.url };
  }

  private async resumeOperation(): Promise<unknown> {
    if (!this.state.awaitingHuman) {
      return { ok: true, resumed: false };
    }
    const held = this.state.awaitingHuman;
    this.state.awaitingHuman = null;
    this.state.activeTab = {
      agent: held.agent,
      tabId: held.tabId,
      url: held.url,
      title: held.title ?? "",
    };
    this.runtimeTab = {
      agent: held.agent,
      tabId: held.tabId,
      url: held.url,
      title: held.title ?? "",
    };
    this.saveState();
    this.log("resumed", { agent: held.agent, tabId: held.tabId });
    return { ok: true, resumed: true, ...this.state.activeTab };
  }

  async shutdown(reason = "signal"): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shuttingDown = true;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.shutdownPromise = (async () => {
      this.log("shutdown", { reason });
      // Give an in-flight operation a short chance to finish its own cleanup.
      await Promise.race([
        this.queue.then(
          () => undefined,
          () => undefined,
        ),
        new Promise((resolve) => setTimeout(resolve, 3000)),
      ]);
      // Close any tab this worker still owns in a live session.
      const held = this.state.awaitingHuman ?? this.runtimeTab ?? null;
      if (held) {
        const session = this.sessions.get(held.agent);
        if (session && session.alive) {
          try {
            await this.cleanupOwnedTab(held.agent, session, held.tabId, held.url, held.title ?? "");
          } catch {
            // best effort during shutdown
          }
        }
      }
      for (const session of this.sessions.values()) {
        try {
          session.close();
        } catch {
          // ignore
        }
      }
      this.sessions.clear();
      if (this.server) {
        const server = this.server;
        this.server = null;
        await new Promise<void>((resolve) => {
          try {
            server.close(() => resolve());
          } catch {
            resolve();
          }
          setTimeout(resolve, 1000);
        });
      }
      try {
        fs.unlinkSync(this.socketPath);
      } catch {
        // ignore
      }
      if (this.lockAcquired) {
        try {
          const holder = JSON.parse(fs.readFileSync(this.lockPath, "utf8"));
          if (Number(holder?.pid) === process.pid) fs.unlinkSync(this.lockPath);
        } catch {
          // ignore
        }
      }
      try {
        fs.unlinkSync(this.statePath);
      } catch {
        // ignore
      }
      if (this.logStream) {
        try {
          await new Promise<void>((resolve) => this.logStream!.end(resolve));
        } catch {
          // ignore
        }
        this.logStream = null;
      }
    })();
    return this.shutdownPromise;
  }
}

async function main(): Promise<void> {
  const idle = process.env.HOUSING_TOOLSET_IDLE_MS ? Number(process.env.HOUSING_TOOLSET_IDLE_MS) : undefined;
  const worker = new BrowserWorker({
    home: resolveHome(),
    idleTimeoutMs: Number.isFinite(idle) && idle! > 0 ? idle : undefined,
  });
  try {
    await worker.start();
  } catch (error: any) {
    process.stderr.write(`${error?.message ?? error}\n`);
    process.exit(error instanceof BrowserWorkerError ? error.exitCode : 1);
  }
  process.stdout.write(`browser worker ${process.pid} listening on ${worker.socketPath}\n`);

  let stopping = false;
  const onSignal = (signal: string) => {
    if (stopping) return;
    stopping = true;
    void worker.shutdown(signal).then(
      () => process.exit(0),
      () => process.exit(0),
    );
  };
  process.on("SIGTERM", () => onSignal("SIGTERM"));
  process.on("SIGINT", () => onSignal("SIGINT"));
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isEntrypoint) {
  void main();
}
