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
