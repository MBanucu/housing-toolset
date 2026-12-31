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

type FakeTab = {
  id: string;
  url: string;
  title: string;
  owner: string;
  ownerPid: number;
  draftMessage?: string;
  contactOpen?: boolean;
  modalOpen?: boolean;
  viewportNarrow?: boolean;
  sent?: boolean;
};
type FakeSentMessage = { adUrl: string; message: string; conversationId: string; messageId: string };
type FakeState = {
  tabs: FakeTab[];
  activeCalls: number;
  maxConcurrentCalls: number;
  maxOpenTabs: number;
  sentMessages: FakeSentMessage[];
};

function readState(): FakeState {
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile!, "utf8"));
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

// Offline model of the Kleinanzeigen contact form flow. The fake server never
// touches the network: `click`, `fill` and `type` only change the fake tab
// state. The command grammar mirrors the real @browsermcp/mcp daemon:
//   click <target>                      (one argument; quote targets with spaces)
//   fill <target> "<text>" [--submit]   (target and text are JSON-quoted)
//   type "<text>"                       (text only, into the focused element)
const SEND_MODE = process.env.FAKE_MCP_SEND_MODE ?? "ok";
const LOGGED_OUT = process.env.FAKE_MCP_LOGGED_OUT === "1";
const LIVE_MESSAGE_FIELD = "dialog[aria-modal=true] textarea";
const LIVE_SUBMIT_BUTTON = "dialog[aria-modal=true] .flex.justify-end.mt-large button";
const WG_LISTING_URL = "https://www.wg-gesucht.de/wg-zimmer-in-Karlsruhe-Weststadt.14491385.html";
const WG_CONTACT_URL = "https://www.wg-gesucht.de/nachricht-senden/wg-zimmer-in-Karlsruhe-Weststadt.14491385.html";
const WG_CONTACT_LINK_SELECTOR = "#utilities_rhs a.wgg-btn-primary[href*='nachricht-senden']";
const WG_CONTACT_OPEN_SELECTOR = "#ad_detail_contact_sticky";
const WG_MODAL_CONTACT_LINK_SELECTOR = "#ad_detail_contact_sticky_modal a.wgg-btn-primary[href*='nachricht-senden']";
const WG_LEGACY_CONTACT_LINK_SELECTOR = "a.wgg-btn-primary[href*='nachricht-senden']";
const WG_MESSAGE_FIELD = "#message_input";
const WG_SUBMIT_BUTTON = "#messenger_form button[type=submit]";
const WG_CONVERSATION_ID = "123450007";
const WG_MESSAGE_ID = "900000042";

function decodeCommandArg(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("\"")) return String(JSON.parse(trimmed));
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) return trimmed.slice(1, -1);
  return trimmed;
}

function pageText(tab: FakeTab, state: FakeState): string {
  if (tab.url.includes("/m-nachrichten.html")) {
    if (LOGGED_OUT) return "Nachrichten\nBitte melde dich an, um deine Nachrichten zu sehen.";
    const lines = state.sentMessages.map((entry) => `Konversation mit ${entry.conversationId}: ${entry.message.split("\n")[0]}`);
    return ["Nachrichten", ...lines].join("\n");
  }
  if (tab.url.includes("/s-anzeige/")) {
    if (LOGGED_OUT) {
      return "Nachricht senden\nBitte melde dich an, um eine Nachricht zu senden.";
    }
    return [
      "Anzeige",
      "Nachricht senden",
      tab.contactOpen ? "Kontaktformular geöffnet" : "Kontakt geschlossen",
      tab.draftMessage ? "Nachricht eingetragen" : "Nachricht leer",
      tab.sent ? "Zu meinen Nachrichten" : "",
    ]
      .filter(Boolean)
      .join("\n");
  }
  return `Page text for ${tab.url} (${tab.title})`;
}

function writeState(state: FakeState): void {
  fs.writeFileSync(stateFile!, `${JSON.stringify(state, null, 2)}\n`);
}

function logEvent(event: string, fields: Record<string, unknown> = {}): void {
  fs.appendFileSync(logFile!, `${JSON.stringify({ event, ts: Date.now(), pid: process.pid, ...fields })}\n`);
}

function titleFor(url: string): string {
  if (url.includes("cuba.html") || url.includes("captcha.html")) return "CUBA human verification";
  return `Page ${url}`;
}

// Optional test-only navigation redirects: FAKE_MCP_REDIRECTS is a JSON array
// of { from, to, title? }. When `from` matches the requested URL, the tab lands
// on `to` with the given title (for example a cuba.html challenge page).
function resolveTarget(url: string): { url: string; title: string } {
  const raw = process.env.FAKE_MCP_REDIRECTS;
  if (raw) {
    try {
      const rules = JSON.parse(raw);
      if (Array.isArray(rules)) {
        for (const rule of rules) {
          if (rule && typeof rule.from === "string" && typeof rule.to === "string" && (url === rule.from || url.includes(rule.from))) {
            const title = typeof rule.title === "string" ? rule.title : titleFor(rule.to);
            return { url: rule.to, title };
          }
        }
      }
    } catch {
      // ignore malformed test redirect rules
    }
  }
  return { url, title: titleFor(url) };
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
    const cdpViewportMatch = /^cdp\s+Emulation\.setDeviceMetricsOverride\s+(\{.*\})$/i.exec(line);
    if (cdpViewportMatch) {
      let metrics: any;
      try {
        metrics = JSON.parse(cdpViewportMatch[1]);
      } catch {
        throw new Error("invalid cdp viewport JSON");
      }
      if (
        metrics?.width !== 960 ||
        metrics?.height !== 1040 ||
        metrics?.deviceScaleFactor !== 1 ||
        metrics?.mobile !== false
      ) {
        throw new Error(`unsupported cdp viewport override: ${cdpViewportMatch[1]}`);
      }
      const state = readState();
      const tab = currentTabId ? state.tabs.find((entry) => entry.id === currentTabId) : undefined;
      if (!tab) throw new Error("no current tab for cdp viewport override");
      tab.viewportNarrow = true;
      writeState(state);
      logEvent("viewport_override", { clientName, id: tab.id, width: 960, height: 1040 });
      outputs.push("viewport 960x1040");
      continue;
    }

    const gotoMatch = /^goto:?\s+(.+)$/i.exec(line);
    if (gotoMatch) {
      let requestedUrl = gotoMatch[1].trim();
      if (SEND_MODE === "captcha_on_listing" && requestedUrl.includes("/s-anzeige/")) {
        requestedUrl = "https://www.kleinanzeigen.de/captcha.html";
      }
      const target = resolveTarget(requestedUrl);
      const url = target.url;
      const state = readState();
      const existing = currentTabId ? state.tabs.find((tab) => tab.id === currentTabId) : undefined;
      if (existing) {
        existing.url = url;
        existing.title = target.title;
        existing.modalOpen = false;
        state.maxOpenTabs = Math.max(state.maxOpenTabs, state.tabs.length);
        writeState(state);
        logEvent("navigate", { clientName, id: existing.id, url });
        outputs.push(`navigated tab ${existing.id} to ${url}`);
      } else {
        const id = nextTabId(state.tabs);
        state.tabs.push({ id, url, title: target.title, owner: clientName, ownerPid: process.pid, contactOpen: false, modalOpen: false });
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

    const evalMatch = /^eval\b/i.exec(line);
    if (evalMatch) {
      const state = readState();
      const tab = currentTabId ? state.tabs.find((entry) => entry.id === currentTabId) : undefined;
      if (!tab) throw new Error("no current tab for eval");
      const linkMode = process.env.FAKE_MCP_WG_CONTACT_LINK_MODE ?? "one";
      const openMode = process.env.FAKE_MCP_WG_CONTACT_OPEN_MODE ?? "one";
      if (line.includes("WGG_CONTACT_MODAL_GUARD")) {
        // Modal readiness/guard after clicking the sticky contact button: the
        // modal link must be the unique visible contact target and the
        // recipient must still match. FAKE_MCP_WG_READY_MODE=timeout models a
        // bounded modal readiness timeout.
        logEvent("guard_check", { clientName, id: tab.id, stage: "modal" });
        if (process.env.FAKE_MCP_WG_READY_MODE === "timeout") throw new Error("PRE_SEND_READY_TIMEOUT");
        if (
          LOGGED_OUT ||
          linkMode !== "one" ||
          openMode !== "one" ||
          !tab.modalOpen ||
          !tab.url.includes("wg-gesucht.de") ||
          tab.url.includes("/nachricht-senden/") ||
          tab.url.includes("/nachrichten.html")
        ) {
          throw new Error("PRE_SEND_LOGIN_REQUIRED");
        }
        outputs.push(`✓ ${line}\ncontact_modal_ready`);
        continue;
      }
      if (line.includes("WGG_CONTACT_READY")) {
        // Event-driven load readiness after goto. FAKE_MCP_WG_READY_MODE=timeout
        // models a bounded readiness timeout; link/open target modes are left
        // to the pre-click guard so zero/multiple target cases exercise it.
        if (process.env.FAKE_MCP_WG_READY_MODE === "timeout") throw new Error("PRE_SEND_READY_TIMEOUT");
        if (
          LOGGED_OUT ||
          !tab.url.includes("wg-gesucht.de") ||
          tab.url.includes("/nachricht-senden/") ||
          tab.url.includes("/nachrichten.html") ||
          (process.env.FAKE_MCP_WG_VIEWPORT === "desktop" && !tab.viewportNarrow) ||
          (process.env.FAKE_MCP_WG_VIEWPORT === "narrow" && line.includes("#utilities_rhs"))
        ) {
          throw new Error("PRE_SEND_READY_TIMEOUT");
        }
        logEvent("readiness_check", { clientName, id: tab.id });
        outputs.push(`✓ ${line}\ncontact_load_ready`);
        continue;
      }
      if (line.includes("PRE_SEND_LOGIN_REQUIRED")) {
        if (line.includes("nachricht-senden")) {
          // WG pre-click guard: the logged-in listing page must be open, show
          // exactly one visible sticky contact button, exactly one modal
          // contact link, and the approved recipient. FAKE_MCP_WG_CONTACT_LINK_MODE
          // and FAKE_MCP_WG_CONTACT_OPEN_MODE model zero ("none") or multiple
          // ("multiple") visible targets; the guard must stop before any click.
          logEvent("guard_check", { clientName, id: tab.id, stage: "pre_contact" });
          if (
            LOGGED_OUT ||
            linkMode !== "one" ||
            openMode !== "one" ||
            tab.modalOpen ||
            !tab.url.includes("wg-gesucht.de") ||
            tab.url.includes("/nachricht-senden/") ||
            tab.url.includes("/nachrichten.html") ||
            (process.env.FAKE_MCP_WG_VIEWPORT === "desktop" && !tab.viewportNarrow) ||
            (process.env.FAKE_MCP_WG_VIEWPORT === "narrow" && line.includes("#utilities_rhs"))
          ) {
            throw new Error("PRE_SEND_LOGIN_REQUIRED");
          }
          outputs.push(`✓ ${line}\ncontact_ready`);
          continue;
        }
        if (LOGGED_OUT || !tab.url.includes("/s-anzeige/")) throw new Error("PRE_SEND_LOGIN_REQUIRED");
        outputs.push(`✓ ${line}\ncontact_ready`);
        continue;
      }
      if (line.includes("WGG_OPEN_THREAD")) {
        const sent = state.sentMessages[state.sentMessages.length - 1];
        if (!sent || SEND_MODE === "lost") throw new Error("POST_SEND_THREAD_NOT_FOUND");
        tab.url = `https://www.wg-gesucht.de/nachricht.html?nachrichten-id=${sent.conversationId}&list=1#last_message_id_${sent.messageId}`;
        tab.title = "Nachrichten von :: WG-Gesucht.de ::";
        writeState(state);
        logEvent("navigate", { clientName, id: tab.id, url: tab.url });
        outputs.push(`✓ ${line}\n${JSON.stringify({ opened: true })}`);
        continue;
      }
      // Mirror the real daemon: `eval` prints compactJson(result) capped at
      // 10,000 characters by default (READ_CAP), and the real MCP wrapper
      // prefixes the output with a `✓ <command>` trace line. Tests cover the
      // lowered cap to prove that a truncated payload never verifies.
      const resultFile = process.env.FAKE_MCP_EVAL_RESULT;
      if (!resultFile || !fs.existsSync(resultFile)) throw new Error("fake daemon eval result is not configured");
      const value = JSON.parse(fs.readFileSync(resultFile, "utf8"));
      const cap = Number(process.env.FAKE_MCP_EVAL_MAX_CHARS ?? "10000") || 10000;
      const json = JSON.stringify(value);
      outputs.push(`✓ ${line}\n${json.length > cap ? json.slice(0, cap) : json}`);
      continue;
    }

    if (/^get\s+text$/i.test(line)) {
      const state = readState();
      const tab = currentTabId ? state.tabs.find((entry) => entry.id === currentTabId) : undefined;
      if (!tab) throw new Error("no current tab for get text");
      outputs.push(pageText(tab, state));
      continue;
    }

    const fillMatch = /^fill\s+(.+?)\s+("(?:[^"\\]|\\.)*")(?:\s+--submit)?$/i.exec(line);
    if (fillMatch) {
      const target = decodeCommandArg(fillMatch[1]);
      const value = JSON.parse(fillMatch[2]);
      const state = readState();
      const tab = currentTabId ? state.tabs.find((entry) => entry.id === currentTabId) : undefined;
      if (!tab) throw new Error("no current tab for fill");
      if (target === WG_MESSAGE_FIELD) {
        if (LOGGED_OUT) throw new Error("contact form is behind a login gate");
        if (!tab.contactOpen || !tab.url.includes("/nachricht-senden/")) {
          throw new Error("contact form is not open");
        }
        tab.draftMessage = String(value);
        writeState(state);
        logEvent("form_fill", { clientName, id: tab.id, selector: target });
        outputs.push(`filled ${target}`);
        continue;
      }
      if (target !== LIVE_MESSAGE_FIELD) throw new Error(`unknown field: ${target}`);
      if (!tab.contactOpen) throw new Error("contact form is not open");
      tab.draftMessage = String(value);
      writeState(state);
      logEvent("form_fill", { clientName, id: tab.id, selector: target });
      outputs.push(`filled ${target}`);
      continue;
    }

    if (/^type\b/i.test(line)) {
      const typeMatch = /^type\s+("(?:[^"\\]|\\.)*")$/i.exec(line);
      if (!typeMatch) throw new Error("type takes at most 1 argument; quote text with spaces in double quotes");
      const state = readState();
      const tab = currentTabId ? state.tabs.find((entry) => entry.id === currentTabId) : undefined;
      if (!tab) throw new Error("no current tab for type");
      if (!tab.contactOpen) throw new Error("contact form is not open");
      tab.draftMessage = String(JSON.parse(typeMatch[1]));
      writeState(state);
      logEvent("form_type", { clientName, id: tab.id });
      outputs.push("typed text");
      continue;
    }

    const clickMatch = /^click\s+(.+)$/i.exec(line);
    if (clickMatch) {
      const selector = decodeCommandArg(clickMatch[1]);
      const state = readState();
      const tab = currentTabId ? state.tabs.find((entry) => entry.id === currentTabId) : undefined;
      if (!tab) throw new Error("no current tab for click");
      if (selector === "#viewad-contact-button") {
        if (LOGGED_OUT) throw new Error("contact button is behind a login gate");
        tab.contactOpen = true;
        writeState(state);
        logEvent("form_open", { clientName, id: tab.id });
        outputs.push("clicked #viewad-contact-button");
        continue;
      }
      if (selector === WG_CONTACT_OPEN_SELECTOR) {
        const linkMode = process.env.FAKE_MCP_WG_CONTACT_LINK_MODE ?? "one";
        const openMode = process.env.FAKE_MCP_WG_CONTACT_OPEN_MODE ?? "one";
        if (LOGGED_OUT) throw new Error("contact button is behind a login gate");
        if (openMode === "multiple") {
          throw new Error(
            `${selector} matched 3 elements. Use a ref from \`snapshot -i\`, add { exact: true }, or pick one with .first() or .nth(i)`
          );
        }
        if (openMode === "none") throw new Error(`${selector} matched 0 elements`);
        if (linkMode === "multiple") {
          throw new Error(
            `${WG_MODAL_CONTACT_LINK_SELECTOR} matched 3 elements. Use a ref from \`snapshot -i\`, add { exact: true }, or pick one with .first() or .nth(i)`
          );
        }
        if (linkMode === "none") throw new Error(`${WG_MODAL_CONTACT_LINK_SELECTOR} matched 0 elements`);
        tab.modalOpen = true;
        writeState(state);
        logEvent("contact_modal_open", { clientName, id: tab.id });
        outputs.push(`clicked ${selector}`);
        continue;
      }
      if (selector === WG_CONTACT_LINK_SELECTOR) {
        if (process.env.FAKE_MCP_WG_VIEWPORT === "narrow") {
          throw new Error(`${selector} is hidden at the 960px viewport`);
        }
        if (LOGGED_OUT) throw new Error("contact link is behind a login gate");
        tab.url = WG_CONTACT_URL;
        tab.title = "Nachricht senden an Jonas Huber WG-Zimmer in Karlsruhe-Weststadt :: WG-Gesucht.de";
        tab.contactOpen = true;
        writeState(state);
        logEvent("form_open", { clientName, id: tab.id });
        logEvent("navigate", { clientName, id: tab.id, url: tab.url });
        outputs.push(`clicked ${selector}`);
        continue;
      }
      if (selector === WG_MODAL_CONTACT_LINK_SELECTOR) {
        const linkMode = process.env.FAKE_MCP_WG_CONTACT_LINK_MODE ?? "one";
        if (LOGGED_OUT) throw new Error("contact link is behind a login gate");
        if (!tab.modalOpen) throw new Error(`${selector} is hidden until the sticky contact button opens the modal`);
        if (linkMode === "multiple") {
          throw new Error(
            `${selector} matched 3 elements. Use a ref from \`snapshot -i\`, add { exact: true }, or pick one with .first() or .nth(i)`
          );
        }
        if (linkMode === "none") throw new Error(`${selector} matched 0 elements`);
        tab.url = WG_CONTACT_URL;
        tab.title = "Nachricht senden an Jonas Huber WG-Zimmer in Karlsruhe-Weststadt :: WG-Gesucht.de";
        tab.contactOpen = true;
        tab.modalOpen = false;
        writeState(state);
        logEvent("form_open", { clientName, id: tab.id });
        logEvent("navigate", { clientName, id: tab.id, url: tab.url });
        outputs.push(`clicked ${selector}`);
        continue;
      }
      if (selector === WG_SUBMIT_BUTTON) {
        if (LOGGED_OUT) throw new Error("send button is behind a login gate");
        if (!tab.contactOpen || !tab.draftMessage) throw new Error("contact form is not filled");
        logEvent("form_submit_click", { clientName, id: tab.id });
        if (SEND_MODE === "lost") {
          tab.sent = true;
          writeState(state);
          outputs.push(`clicked ${selector}`);
          continue;
        }
        state.sentMessages.push({
          adUrl: WG_LISTING_URL,
          message: tab.draftMessage,
          conversationId: WG_CONVERSATION_ID,
          messageId: WG_MESSAGE_ID,
        });
        tab.sent = true;
        writeState(state);
        outputs.push(`clicked ${selector}`);
        continue;
      }
      if (selector === LIVE_SUBMIT_BUTTON) {
        if (LOGGED_OUT) throw new Error("send button is behind a login gate");
        if (!tab.contactOpen || !tab.draftMessage) throw new Error("contact form is not filled");
        logEvent("form_submit_click", { clientName, id: tab.id });
        if (SEND_MODE === "captcha_on_click") {
          tab.url = "https://www.kleinanzeigen.de/captcha.html";
          tab.title = "CUBA human verification";
          writeState(state);
          outputs.push(`clicked ${LIVE_SUBMIT_BUTTON}`);
          continue;
        }
        if (SEND_MODE === "lost") {
          // Click appears to work, but the platform never records the thread.
          tab.sent = true;
          writeState(state);
          outputs.push(`clicked ${LIVE_SUBMIT_BUTTON}`);
          continue;
        }
        const n = state.sentMessages.length + 1;
        state.sentMessages.push({
          adUrl: tab.url,
          message: tab.draftMessage,
          conversationId: `conv-${String(n).padStart(4, "0")}`,
          messageId: `msg-${String(n).padStart(4, "0")}`,
        });
        tab.sent = true;
        writeState(state);
        outputs.push(`clicked ${LIVE_SUBMIT_BUTTON}`);
        continue;
      }
      if (selector === WG_LEGACY_CONTACT_LINK_SELECTOR) {
        // The old selector would match three links on the real listing; fake
        // strict mode rejects it so tests cannot silently fall back to it.
        throw new Error(
          `${selector} matched 3 elements. Use a ref from \`snapshot -i\`, add { exact: true }, or pick one with .first() or .nth(i)`
        );
      }
      throw new Error(`unknown click target: ${selector}`);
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
      const ms = process.env.FAKE_MCP_FAST_WAITS === "1" ? 1 : Number(sleepMatch[1]);
      await new Promise((resolve) => setTimeout(resolve, ms));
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
