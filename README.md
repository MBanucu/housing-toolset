# housing-toolset

Tools for Michael's housing search and Jobcenter paperwork support: read Karlsruhe housing listings, prepare Mietangebot requests, obtain Michael's explicit approval, send only through the guarded path, and verify every sent message in the platform's own thread.

## Status

Building the toolset from the seven issues decided in poll #56. The guarded send path is not ready for live messages until it has been reviewed and verified.

## Safety rules

- Search and read listings freely.
- Never send an application, Mietangebot request, or other message without a prepared draft, a matching explicit approval reference, and an idempotency check.
- Never contact the same landlord, listing, and purpose twice by accident.
- Never store platform passwords, cookies, 2FA codes, or session tokens. Use only Michael's existing logged-in Chrome profile through the persistent browser worker.
- Only listings in the city of Karlsruhe (Jobcenter Stadt Karlsruhe responsibility) may be contacted. Never sign anything, promise to take a flat, or pay anything.
- Never solve, bypass, or retry a bot check. Hand it back to Michael.
- Never open, reuse, or close tabs outside the acting agent's own named tab group.

## Planned layout

- `src/browser/` — persistent one-tab Browser MCP worker, per-agent tab groups, lock and lifecycle (issue 1).
- `src/core/` — SQLite ledger, audit table, draft/approval state machine (issue 2).
- `src/platforms/kleinanzeigen/` — read adapter (issue 3) and guarded send (issue 4).
- `src/platforms/wg-gesucht/` — read adapter and human-check handoff (issue 5) and guarded send (issue 6).
- `src/cli.ts`, `src/mcp-server.ts` — shared CLI and MCP interfaces over the core.
- `.agents/skills/housing-toolset/` and `docs/` — shared agent skill and workflow (issue 7).

## Runtime

Node.js 22.18 or newer runs the TypeScript sources directly through type stripping. Prefer the Node standard library (`node:sqlite`, `node:test`, `node:assert`) with no runtime dependencies.

## Browser worker (issue 1)

The persistent browser worker lives in `src/browser/`. One long-lived process holds all Browser MCP sessions, serialises browser work, and keeps one tab per operation.

Commands (prefix with `node`, or use `npm run browser --`):

- `src/browser/cli.ts status [--json]` — show worker pid, agents, active work, owned tab, orphan tab, and last error.
- `src/browser/cli.ts run --agent <name> [--blocked <pattern>]... [--json] -- <command lines...>` — run a batch in one owned tab. Commands also come from stdin when no `--` lines are given. The client starts the worker lazily.
- `src/browser/cli.ts resume [--json]` — clear `awaiting_human` after Michael handled the page in Chrome.
- `src/browser/cli.ts release [--json]` — close the `awaiting_human` tab in the same session.
- `src/browser/cli.ts stop [--json]` — stop the worker cleanly.

Module API: `runBrowserCommands(agent, commands, options)` from `src/browser/index.ts` (also `workerStatus`, `stopWorker`, `releaseHumanCheck`, `resumeHumanCheck`).

State directory: `$HOUSING_TOOLSET_HOME` or `~/.local/share/housing-toolset` (mode `0700`).

- `worker.sock` — Unix socket, newline JSON IPC, mode `0600`.
- `worker.lock` — atomic exclusive lock with pid and start time; stale locks from dead pids are recovered; a second live worker exits non-zero naming the holder pid.
- `worker.state.json` — pid, agents, active tab, `awaiting_human`, cleanup failure, and last error; enables orphan detection after a crash.
- `worker.log` — operational metadata only (never commands, URLs, passwords, cookies, or tokens).

Environment: `HOUSING_TOOLSET_HOME`, `HOUSING_TOOLSET_IDLE_MS` (default 600000), `HOUSING_TOOLSET_MCP_COMMAND` and `HOUSING_TOOLSET_MCP_ARGS` (JSON array) to override the default `ssh -o BatchMode=yes -o ConnectTimeout=10 nixos npx --yes @browsermcp/mcp@latest` transport for tests.

Invariants:

- Agent names match `^[a-z0-9][a-z0-9_-]{1,30}$`; invalid names fail before any MCP process starts.
- One MCP session per agent, with `clientInfo.name` equal to the agent name; at most one `initialize` per agent per worker lifetime.
- At most one worker-owned tab exists globally. Each operation calls `tab list`, closes its owned tab in the same session, and verifies removal. Callers never send `tab new`, `tab select`, or `tab close`.
- A tab left open by a crashed worker returns `orphan_tab` with its id and URL; the worker does not open or touch anything.
- Cleanup failure returns `cleanup_failed`, keeps the active-tab state, and blocks further operations.
- A blocked URL pattern (for example `cuba.html`) returns `human_check_required` with URL and title, keeps that single tab open, and blocks other operations until `resume` or `release`. Bot checks are never solved, bypassed, or retried.
- Exit codes: `0` ok, `1` tool/connection error, `2` validation, `3` locked/busy, `4` orphan tab, `5` human check required, `6` cleanup failed.
