import {
  exitCodeFor,
  releaseHumanCheck,
  requestWorker,
  resolveHome,
  resumeHumanCheck,
  runBrowserCommands,
  stopWorker,
  workerStatus,
} from "./client.ts";
import { normalizeCommands } from "./protocol.ts";
import { pathToFileURL } from "node:url";
import path from "node:path";

const USAGE = `Usage: node src/browser/cli.ts <command> [options]

Commands:
  run --agent <name> [--blocked <pattern>]... [--keep-tab] [--json] -- <browser command lines...>
      Run a browser command batch (argv lines or stdin) in one owned tab.
      With --keep-tab the owned tab stays open after the batch so the next
      batch for the same agent reuses it; release or stop closes it.
  status [--json]        Show worker pid, agents, active work, tab and last error.
  resume [--json]        Clear awaiting_human after Michael handled the page.
  release [--json]       Close the awaiting_human tab in the same session.
  stop [--json]          Stop the worker cleanly.

Common options:
  --json                 Machine-readable JSON output.
  --home <dir>           State directory (default $HOUSING_TOOLSET_HOME or ~/.local/share/housing-toolset).
`;

type ParsedArgs = {
  command: string;
  json: boolean;
  keepTab: boolean;
  home?: string;
  agent?: string;
  blocked: string[];
  positional: string[];
  afterDash: string[];
};

function parseArgs(argv: string[]): ParsedArgs {
  const parsed: ParsedArgs = {
    command: argv[0] ?? "",
    json: false,
    keepTab: false,
    blocked: [],
    positional: [],
    afterDash: [],
  };
  const rest = argv.slice(1);
  const dashIndex = rest.indexOf("--");
  const optionArgs = dashIndex === -1 ? rest : rest.slice(0, dashIndex);
  parsed.afterDash = dashIndex === -1 ? [] : rest.slice(dashIndex + 1);
  for (let i = 0; i < optionArgs.length; i++) {
    const arg = optionArgs[i];
    if (arg === "--json") parsed.json = true;
    else if (arg === "--keep-tab") parsed.keepTab = true;
    else if (arg === "--home") parsed.home = optionArgs[++i];
    else if (arg === "--agent") parsed.agent = optionArgs[++i];
    else if (arg === "--blocked" || arg === "--blocked-url") parsed.blocked.push(optionArgs[++i] ?? "");
    else if (arg.startsWith("--home=")) parsed.home = arg.slice("--home=".length);
    else if (arg.startsWith("--agent=")) parsed.agent = arg.slice("--agent=".length);
    else if (arg.startsWith("--blocked=")) parsed.blocked.push(arg.slice("--blocked=".length));
    else parsed.positional.push(arg);
  }
  return parsed;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function fail(message: string, exitCode: number, json: boolean, extra: Record<string, unknown> = {}): number {
  if (json) printJson({ ok: false, message, exitCode, ...extra });
  else process.stderr.write(`${message}\n`);
  return exitCode;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const args = parseArgs(argv);
  const home = resolveHome(args.home);

  if (!args.command || args.command === "help" || args.command === "--help" || args.command === "-h") {
    process.stdout.write(USAGE);
    return 0;
  }

  if (args.command === "status") {
    const result = await workerStatus({ home });
    if (args.json) {
      printJson(result);
    } else if (!result.running) {
      process.stdout.write("browser worker is not running\n");
    } else {
      process.stdout.write(`pid: ${result.pid}\n`);
      process.stdout.write(`home: ${result.home}\n`);
      process.stdout.write(`agents: ${(result.agents ?? []).join(", ") || "(none)"}\n`);
      process.stdout.write(`active: ${result.active ? `${result.active.agent} since ${result.active.startedAt}` : "(none)"}\n`);
      process.stdout.write(
        `tab: ${result.tab ? `${result.tab.tabId} ${result.tab.url}${result.tab.awaitingHuman ? " (awaiting_human)" : ""}` : "(none)"}\n`,
      );
      if (result.orphanTab) {
        process.stdout.write(`orphanTab: ${result.orphanTab.tabId} ${result.orphanTab.url}\n`);
      }
      process.stdout.write(
        `lastError: ${result.lastError ? `${result.lastError.code}: ${result.lastError.message}` : "(none)"}\n`,
      );
    }
    return 0;
  }

  if (args.command === "stop") {
    const result = await stopWorker({ home });
    if (args.json) printJson(result);
    else if (result.running === false && result.stopped === false) process.stdout.write("browser worker is not running\n");
    else process.stdout.write(`stopped browser worker${result.pid ? ` ${result.pid}` : ""}\n`);
    return 0;
  }

  if (args.command === "resume" || args.command === "release") {
    const result = args.command === "resume" ? await resumeHumanCheck({ home }) : await releaseHumanCheck({ home });
    if (args.json) printJson(result);
    else if (result.ok) {
      process.stdout.write(
        args.command === "resume"
          ? result.resumed
            ? `resumed tab ${result.tabId}\n`
            : "no awaiting_human handoff to resume\n"
          : result.released
            ? `released tab ${result.tabId}\n`
            : "no awaiting_human handoff to release\n",
      );
    } else {
      process.stderr.write(`${result.code}: ${result.message}\n`);
    }
    return result.ok ? 0 : Number(result.exitCode ?? exitCodeFor(result.code));
  }

  if (args.command === "run") {
    if (!args.agent) {
      return fail("missing required option: --agent <name>", exitCodeFor("validation_error"), args.json, {
        code: "validation_error",
      });
    }
    let commandInput: string;
    if (args.afterDash.length > 0) {
      commandInput = args.afterDash.join("\n");
    } else if (args.positional.length > 0) {
      commandInput = args.positional.join("\n");
    } else {
      commandInput = await readStdin();
    }
    let commands: string[];
    try {
      commands = normalizeCommands(commandInput);
    } catch (error: any) {
      return fail(String(error?.message ?? error), exitCodeFor("validation_error"), args.json, {
        code: "validation_error",
        agent: args.agent,
      });
    }
    const result = await runBrowserCommands(args.agent, commands, {
      home,
      blockedUrlPatterns: args.blocked,
      keepTab: args.keepTab,
    });
    if (args.json) {
      printJson(result);
    } else if (result.ok) {
      process.stdout.write(String(result.output ?? ""));
      if (!String(result.output ?? "").endsWith("\n")) process.stdout.write("\n");
    } else {
      process.stderr.write(`${result.code}: ${result.message}\n`);
    }
    return Number(result.exitCode ?? (result.ok ? 0 : exitCodeFor(result.code)));
  }

  return fail(`unknown command: ${args.command}\n\n${USAGE}`, exitCodeFor("validation_error"), args.json);
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isEntrypoint) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`${error?.message ?? error}\n`);
      process.exitCode = 1;
    },
  );
}

export { requestWorker };
