# housing-toolset

Tools for Michael's housing search and Jobcenter paperwork support: read Karlsruhe housing listings, prepare Mietangebot requests, obtain Michael's explicit approval, send only through the guarded path, and verify every sent message in the platform's own thread.

## Status

Building the toolset from the seven issues decided in poll #56. The guarded send path is not ready for live messages until it has been reviewed and verified.

## Kleinanzeigen read adapter (issue 3)

`src/platforms/kleinanzeigen/` is read-only. It parses saved public HTML into JSON and does no network, browser, login or send work.

- `parseSearchHtml(html, options?)` — returns the ad cards of a public search page (`adId`, canonical URL, title, short description, location, size, rooms, price, seller type, image) and the next-page URL.
- `parseListingHtml(html)` — returns one listing: `adId`, poster type, title, description, poster name, location, rent figures and deposit when parseable from the text, and the state flags `isLoggedIn`, `hasLoginGate`, `hasContactForm`, `hasCsrfMeta`. It never returns a CSRF token value.
- `parseListingUrl` / `canonicalizeListingUrl` / `extractAdId` — accept only `kleinanzeigen.de` hosts and `/s-anzeige/<slug>/<id>-<cat>-<loc>` paths; reject other hosts.
- `classifyKarlsruheLocation` — returns `karlsruhe_city`, `outside` or `unknown`. It rejects Pfinztal, Ettlingen, Rheinstetten, Stutensee and other towns, rejects a postcode outside 76131-76229, and treats a bare postcode without city evidence as `unknown`.

Rules kept from the findings:

- Kleinanzeigen has no public API. `robots.txt` disallows `/messages/`, `/m-nachrichten.html` and `/m-einloggen*`.
- Internal page endpoints (`/s-anbieter-kontaktieren.json`, `gateway.kleinanzeigen.de/...`, `/api/v1/public/...`) are not a contract. Do not call them directly. The later guarded send (issue 4) uses the logged-in browser's own contact form through the worker.
- Tests run offline against `fixtures/kleinanzeigen/` and synthetic HTML. No network, browser or account is used.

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

## Core ledger, state machine, CLI and MCP (issue 2)

The core lives under `src/core/` (`ledger.ts`, `state-machine.ts`, `errors.ts`). It stores one SQLite database, `<state-dir>/ledger.sqlite`, where `<state-dir>` is `$HOUSING_TOOLSET_HOME` or `~/.local/share/housing-toolset`. The state directory is created with mode `0700` and the database with mode `0600`.

### Request states

`prepared -> approved -> sending -> sent -> verified`, plus the terminal states `failed` and `sent_unverified`.

- `prepared`: created by `prepare` with a SHA-256 of the exact message text. The key `(platform, listing_id, purpose)` is unique; a second `prepare` for the same key returns the existing draft and reports `hashMismatch` when the text differs, without changing the stored text.
- `approved`: written by `approve` with a non-empty approval reference and approver, and bound to the draft id, listing id, message hash, approver and timestamp. A wrong hash or listing id is rejected with `approval_mismatch`; an approval reference already bound to another draft is rejected with `approval_ref_reused`.
- `sending`: written by `beginSend`, which requires the bound approval and checks an optional approval reference again.
- `sent`: written by `markSent` with send metadata (conversation id, platform message id, sent time).
- `verified`: written by `markVerified` with the platform thread URL and optional message evidence.
- `failed`: written by `markFailed` only when nothing could have reached the platform. An uncertain post-click outcome must use `sent_unverified`.
- `sent_unverified` is terminal and never retries automatically.

Terminal states never transition again. Every state change goes through the single transition check in `src/core/state-machine.ts`; invalid transitions throw a typed `HousingToolsetError` with code `invalid_transition`. Allowed platforms (`kleinanzeigen`, `wg-gesucht`) and purposes (`mietangebot`, `viewing`, `availability_check`, `followup`) are allowlists in the same file.

### Audit trail

`audit_events` is append-only. Every state transition and every `recordHumanCheck` pause (blocked URL, page title, reason, actor) writes one row with previous state, new state, event, actor, reason, sanitized metadata JSON and timestamp. SQLite triggers reject `UPDATE` and `DELETE` on the table. Metadata goes through `sanitizeMetadata`, which drops keys that look like cookies, tokens, passwords or CSRF values and truncates long strings. No cookies, tokens, passwords or CSRF values are stored.

Error codes: `validation_error`, `not_found`, `duplicate_request`, `invalid_transition`, `approval_mismatch`, `approval_ref_reused`, `send_adapter_not_implemented`, `verify_adapter_not_implemented`.

### CLI

```
node src/cli.ts status [--json]
node src/cli.ts list [--state <state>] [--json]
node src/cli.ts show <id> [--json]
node src/cli.ts prepare --platform <p> --listing-url <url> --listing-id <id> --recipient <name> \
    --purpose <purpose> (--message <text> | --message-file <path>) [--actor <name>] [--json]
node src/cli.ts approve <id> --approval-ref <ref> --approver <name> --message-sha256 <hash> \
    [--listing-id <id>] [--actor <name>] [--json]
node src/cli.ts send <id> [--json]     # placeholder: validates and exits non-zero, no state change
node src/cli.ts verify <id> [--json]   # placeholder: validates and exits non-zero, no state change
```

Exit codes: `0` ok, `2` validation error or bad usage, `3` not found, `4` state or approval conflict (including a changed message hash on a duplicate `prepare`), `5` adapter not implemented. Errors print `error <code>: <message>` on stderr, and one JSON object on the last stderr line when `--json` is given. `send` returns `send_adapter_not_implemented` or `verify_adapter_not_implemented` until issues 4 and 6 add the guarded platform adapters; the request state is never changed by the placeholders.

### MCP server

```
node src/mcp-server.ts
```

A dependency-free MCP stdio server: newline-delimited JSON-RPC 2.0 on stdin/stdout, protocol version `2025-06-18`, `initialize`, `notifications/initialized`, `ping`, `tools/list` and `tools/call`. It exposes the tools `status`, `list`, `show`, `prepare`, `approve` and the `send` placeholder. `approve` requires the explicit `id`, `approvalRef`, `approver` and `messageSha256`; no tool approves automatically. Tool results are JSON text (and `structuredContent`); tool failures are returned with `isError: true` and `{ ok: false, error: { code, message, details } }`. Only JSON-RPC messages go to stdout; diagnostics go to stderr.

### Tests

`npm run verify` runs `node --test` over `tests/core/*.test.ts` with temporary state directories, no browser, no SSH and no network.
