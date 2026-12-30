import fs from "node:fs";
import readline from "node:readline";

// Offline stand-in for @browsermcp/mcp speaking newline-delimited JSON-RPC 2.0.
// It models a shared browser tab store so multiple agent sessions see each other's tabs.

const stateFile = process.env.FAKE_MCP_STATE;
const logFile = process.env.FAKE_MCP_LOG;
if (!stateFile || !logFile) {
  process.stderr.write("FAKE_MCP_STATE and FAKE_MCP_LOG are required\n");
  process.exit(2);
}

type FakeTab = { id: string; url: string; title: string; owner: string; ownerPid: number };
type FakeState = {
  tabs: FakeTab[];
  activeCalls: number;
  maxConcurrentCalls: number;
  maxOpenTabs: number;
};

function readState(): FakeState {
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile!, "utf8"));
    return {
      tabs: Array.isArray(parsed.tabs) ? parsed.tabs : [],
      activeCalls: Number(parsed.activeCalls) || 0,
      maxConcurrentCalls: Number(parsed.maxConcurrentCalls) || 0,
      maxOpenTabs: Number(parsed.maxOpenTabs) || 0,
    };
  } catch {
    return { tabs: [], activeCalls: 0, maxConcurrentCalls: 0, maxOpenTabs: 0 };
  }
}

function writeState(state: FakeState): void {
  fs.writeFileSync(stateFile!, `${JSON.stringify(state, null, 2)}\n`);
}

function logEvent(event: string, fields: Record<string, unknown> = {}): void {
  fs.appendFileSync(logFile!, `${JSON.stringify({ event, ts: Date.now(), pid: process.pid, ...fields })}\n`);
}

function titleFor(url: string): string {
  if (url.includes("cuba.html")) return "CUBA human verification";
  return `Page ${url}`;
}

let clientName = "unknown";
let currentTabId: string | null = null;

function nextTabId(tabs: FakeTab[]): string {
  let n = 1;
  while (tabs.some((tab) => tab.id === String(n))) n++;
  return String(n);
}

async function executeBrowserCommands(commandsText: string): Promise<string> {
  const lines = String(commandsText ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const outputs: string[] = [];

  for (const line of lines) {
    const gotoMatch = /^goto:?\s+(.+)$/i.exec(line);
    if (gotoMatch) {
      const url = gotoMatch[1].trim();
      const state = readState();
      const existing = currentTabId ? state.tabs.find((tab) => tab.id === currentTabId) : undefined;
      if (existing) {
        existing.url = url;
        existing.title = titleFor(url);
        state.maxOpenTabs = Math.max(state.maxOpenTabs, state.tabs.length);
        writeState(state);
        logEvent("navigate", { clientName, id: existing.id, url });
        outputs.push(`navigated tab ${existing.id} to ${url}`);
      } else {
        const id = nextTabId(state.tabs);
        state.tabs.push({ id, url, title: titleFor(url), owner: clientName, ownerPid: process.pid });
        state.maxOpenTabs = Math.max(state.maxOpenTabs, state.tabs.length);
        writeState(state);
        currentTabId = id;
        logEvent("tab_open", { clientName, id, url, owner: clientName });
        outputs.push(`opened tab ${id} ${url}`);
      }
      continue;
    }

    if (/^tab\s+list$/i.test(line)) {
      const state = readState();
      if (state.tabs.length === 0) {
        outputs.push("(no tabs)");
      } else {
        for (const tab of state.tabs) {
          const mark = tab.id === currentTabId ? "*" : " ";
          const marks = [tab.owner === clientName ? "yours" : undefined, tab.id === currentTabId ? "active" : undefined]
            .filter(Boolean)
            .join(", ");
          outputs.push(
            `${mark} ${tab.id} ${JSON.stringify(tab.title)} \u2014 ${tab.url}${marks ? ` (${marks})` : ""}`,
          );
        }
      }
      continue;
    }

    const closeMatch = /^tab\s+close\s+(\S+)$/i.exec(line);
    if (closeMatch) {
      const id = closeMatch[1];
      const failClose = process.env.FAKE_MCP_FAIL_CLOSE;
      if (failClose === "1" || failClose === "true" || failClose === id) {
        throw new Error(`simulated tab close failure for tab ${id}`);
      }
      const state = readState();
      const index = state.tabs.findIndex((tab) => tab.id === id);
      if (index === -1) throw new Error(`tab ${id} not found`);
      const tab = state.tabs[index];
      if (tab.owner !== clientName) {
        throw new Error(`cannot close tab ${id}: not owned by ${clientName}`);
      }
      state.tabs.splice(index, 1);
      writeState(state);
      if (currentTabId === id) currentTabId = null;
      logEvent("tab_close", { clientName, id, owner: tab.owner });
      outputs.push(`closed tab ${id}`);
      continue;
    }

    if (/^tab\s+new$/i.test(line)) {
      throw new Error("tab new is not available to callers");
    }

    if (/^get\s+text$/i.test(line)) {
      const state = readState();
      const tab = currentTabId ? state.tabs.find((entry) => entry.id === currentTabId) : undefined;
      if (!tab) throw new Error("no current tab for get text");
      outputs.push(`Page text for ${tab.url} (${tab.title})`);
      continue;
    }

    if (/^get\s+title$/i.test(line)) {
      const state = readState();
      const tab = currentTabId ? state.tabs.find((entry) => entry.id === currentTabId) : undefined;
      if (!tab) throw new Error("no current tab for get title");
      outputs.push(tab.title);
      continue;
    }

    const sleepMatch = /^(?:sleep|wait)\s+(\d+)$/i.exec(line);
    if (sleepMatch) {
      await new Promise((resolve) => setTimeout(resolve, Number(sleepMatch[1])));
      outputs.push(`waited ${sleepMatch[1]}ms`);
      continue;
    }

    if (/^(?:fail|throw)$/i.test(line)) {
      throw new Error("simulated browser command failure");
    }

    outputs.push(`ok: ${line}`);
  }

  return outputs.join("\n");
}

function send(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let chain: Promise<void> = Promise.resolve();

rl.on("line", (line: string) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  chain = chain.then(async () => {
    let message: any;
    try {
      message = JSON.parse(trimmed);
    } catch {
      return;
    }
    const hasId = message && message.id !== undefined;
    if (message?.method === "initialize") {
      clientName = String(message?.params?.clientInfo?.name ?? "unknown");
      logEvent("initialize", { clientName });
      send({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "fake-browsermcp", version: "1.0.0" },
        },
      });
      return;
    }
    if (message?.method === "notifications/initialized") {
      logEvent("initialized_notification", { clientName });
      return;
    }
    if (message?.method === "tools/call") {
      const name = message?.params?.name;
      const commands = message?.params?.arguments?.commands;
      const started = readState();
      started.activeCalls += 1;
      started.maxConcurrentCalls = Math.max(started.maxConcurrentCalls, started.activeCalls);
      writeState(started);
      logEvent("call_start", { clientName, tool: name, commands: String(commands ?? "") });
      let output = "";
      let isError = false;
      try {
        if (name !== "browser") throw new Error(`unknown tool: ${name}`);
        output = await executeBrowserCommands(String(commands ?? ""));
      } catch (error: any) {
        isError = true;
        output = String(error?.message ?? error);
      }
      const ended = readState();
      ended.activeCalls = Math.max(0, ended.activeCalls - 1);
      writeState(ended);
      logEvent("call_end", { clientName, isError });
      if (hasId) {
        send({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            content: [{ type: "text", text: output }],
            ...(isError ? { isError: true } : {}),
          },
        });
      }
      return;
    }
    if (hasId) {
      send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "method not found" } });
    }
  });
});

rl.on("close", () => {
  // Parent worker went away; exit so the fake does not linger. Tabs stay in the shared store.
  process.exit(0);
});
