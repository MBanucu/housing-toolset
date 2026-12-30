import path from "node:path";
import os from "node:os";

export const AGENT_PATTERN = /^[a-z0-9][a-z0-9_-]{1,30}$/;

export const EXIT_CODES: Record<string, number> = {
  ok: 0,
  tool_error: 1,
  connection_error: 1,
  validation_error: 2,
  locked: 3,
  busy: 3,
  orphan_tab: 4,
  human_check_required: 5,
  cleanup_failed: 6,
  shutting_down: 1,
};

export function exitCodeFor(code: string | undefined): number {
  if (!code) return 1;
  return EXIT_CODES[code] ?? 1;
}

export class BrowserWorkerError extends Error {
  code: string;
  exitCode: number;
  details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}, exitCode?: number) {
    super(message);
    this.name = "BrowserWorkerError";
    this.code = code;
    this.details = details;
    this.exitCode = exitCode ?? exitCodeFor(code);
  }
}

export function isValidAgentName(agent: unknown): agent is string {
  return typeof agent === "string" && AGENT_PATTERN.test(agent);
}

export function assertValidAgent(agent: unknown): string {
  if (!isValidAgentName(agent)) {
    throw new BrowserWorkerError(
      "validation_error",
      `invalid agent name: ${JSON.stringify(agent)} (must match ${AGENT_PATTERN.source})`,
    );
  }
  return agent;
}

const FORBIDDEN_COMMAND = /^\s*tab\s+(new|select|close)\b/i;

export function normalizeCommands(input: unknown): string[] {
  let raw: string;
  if (typeof input === "string") {
    raw = input;
  } else if (Array.isArray(input)) {
    raw = input.map((part) => String(part)).join("\n");
  } else {
    throw new BrowserWorkerError("validation_error", "commands must be a string or an array of strings");
  }
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) {
    throw new BrowserWorkerError("validation_error", "at least one browser command line is required");
  }
  for (const line of lines) {
    if (FORBIDDEN_COMMAND.test(line)) {
      throw new BrowserWorkerError(
        "validation_error",
        `command not allowed from callers: ${line} (the worker manages tabs itself)`,
      );
    }
  }
  return lines;
}

export type TabInfo = {
  id: string;
  url: string;
  title: string;
  owner?: string;
};

export function parseTabList(output: string): TabInfo[] {
  const text = String(output ?? "").trim();
  if (!text) return [];

  if (text.startsWith("[") || text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text);
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.tabs) ? parsed.tabs : null;
      if (list) {
        return list
          .filter((entry) => entry && (entry.id !== undefined || entry.tabId !== undefined))
          .map((entry) => ({
            id: String(entry.id ?? entry.tabId),
            url: String(entry.url ?? ""),
            title: String(entry.title ?? ""),
            owner: entry.owner !== undefined ? String(entry.owner) : undefined,
          }));
      }
    } catch {
      // fall through to line parsing
    }
  }

  const tabs: TabInfo[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    // Real Browser MCP `tab list` output:
    // `* 4 "Page title" — https://example.com (yours, active)`, with the
    // numeric id, optional `[browser]` label, JSON-quoted title, em dash,
    // URL and optional marks. `(no tabs)` and multi-browser notices do not
    // match and yield no entries.
    const real = /^(\*)?\s*(\d+)(?:\s+\[([^\]]+)\])?\s+("(?:[^"\\]|\\.)*")\s+\u2014\s+(.+?)(?:\s+\((yours(?:,\s*active)?|active(?:,\s*yours)?)\))?\s*$/.exec(line);
    if (real) {
      let title = real[4];
      try {
        title = JSON.parse(real[4]);
      } catch {
        title = real[4].replace(/^"|"$/g, "");
      }
      tabs.push({
        id: real[2],
        url: real[5],
        title: String(title),
      });
      continue;
    }

    const keyed = /(?:^|\s)id=(\S+)(?:\s+url=(\S+))?(?:\s+title=(.*?))?(?:\s+owner=(\S+))?$/.exec(line);
    if (keyed) {
      tabs.push({
        id: keyed[1],
        url: keyed[2] ?? "",
        title: (keyed[3] ?? "").trim(),
        owner: keyed[4],
      });
      continue;
    }

    const bracket = /^\[([^\]]+)\]\s+(\S+)(?:\s+(.*))?$/.exec(line);
    if (bracket) {
      tabs.push({ id: bracket[1].trim(), url: bracket[2], title: (bracket[3] ?? "").trim() });
      continue;
    }

    const colon = /^(?:-\s*)?id:\s*(\S+)\s+url:\s*(\S+)(?:\s+title:\s*(.*))?$/.exec(line);
    if (colon) {
      tabs.push({ id: colon[1], url: colon[2], title: (colon[3] ?? "").trim() });
    }
  }
  return tabs;
}

export function matchesBlockedUrl(url: string, patterns: string[] | undefined): boolean {
  if (!url || !patterns || patterns.length === 0) return false;
  for (const pattern of patterns) {
    if (typeof pattern !== "string" || pattern.length === 0) continue;
    const regexMatch = /^\/(.*)\/([a-z]*)$/i.exec(pattern);
    if (regexMatch) {
      try {
        if (new RegExp(regexMatch[1], regexMatch[2]).test(url)) return true;
      } catch {
        // ignore an invalid regex pattern
      }
    } else if (url.includes(pattern)) {
      return true;
    }
  }
  return false;
}

export function resolveHome(home?: string): string {
  if (home && typeof home === "string") return path.resolve(home);
  if (process.env.HOUSING_TOOLSET_HOME) return path.resolve(process.env.HOUSING_TOOLSET_HOME);
  return path.join(os.homedir(), ".local", "share", "housing-toolset");
}

export function socketPathFor(home: string): string {
  return path.join(home, "worker.sock");
}

export function lockPathFor(home: string): string {
  return path.join(home, "worker.lock");
}

export function statePathFor(home: string): string {
  return path.join(home, "worker.state.json");
}

export function logPathFor(home: string): string {
  return path.join(home, "worker.log");
}

export const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
