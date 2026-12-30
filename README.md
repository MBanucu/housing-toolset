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

## Kleinanzeigen guarded send (issue 4)

`src/platforms/kleinanzeigen/send.ts` implements the guarded send path. It is offline-tested only. **Live sending stays blocked**: the CLI and MCP `send` tools always validate the request and refuse with `send_adapter_unavailable` without touching the browser worker or the ledger, regardless of environment variables. Only in-process tests inject a fake worker and saved HTML pages; no environment switch can enable a live send. Do not wire the adapter into a live deployment until the real page read is verified, this path is reviewed, and Michael gives the go-ahead.

What the adapter does, in order:

1. Loads the request and checks that it is `approved` with a complete approval binding, a matching `--approval-ref` when given, and a stored message text whose SHA-256 equals the approved hash. Anything else refuses before any browser command.
2. Checks that the listing URL is an allowlisted Kleinanzeigen listing URL and that its ad id equals the draft listing id.
3. Re-reads the listing page (saved HTML through the page port in tests) and stops with `pre_send_check_failed` (state `failed`, audit event) when the listing is gone, shows another ad id, is outside the city of Karlsruhe, has another poster name, has no title or has no contact form.
4. Checks the login state on the re-read page. A logged-out page or login gate stops with `login_required`, records an audit event and leaves the request `approved` (no browser command).
5. Opens the listing in the worker's one agent tab and reads the visible text. A login wall stops with `login_required`; a bot check page stops with `human_check_required`.
6. Takes the approval lock (`approved -> sending`) through the ledger. A duplicate or concurrent `send` fails here with `invalid_transition` before the form is touched.
7. Sends one worker batch: `goto <listing>`, `click #viewad-contact-button`, `type #viewad-contact-message <exact JSON-quoted message>`, `click #viewad-contact-submit`. The worker closes its tab at the end of each batch, so fill and click share a batch. The adapter never calls `/s-anbieter-kontaktieren.json` or any internal endpoint, never reads CSRF values or cookies, and never logs the message text.
8. A bot check page or worker error in the send batch is uncertain: the request becomes terminal `sent_unverified` (with a `human_check` audit row for a check page) and never retries.
9. Opens `https://www.kleinanzeigen.de/m-nachrichten.html` in the worker and checks the messages page HTML for a thread with the same poster, the same ad title and the exact approved message text. Only then it records `sent` and `verified` with the thread URL, conversation id and message id. If the thread is missing, the request becomes terminal `sent_unverified`.

The messages-page parser (`src/platforms/kleinanzeigen/messages.ts`) reads a synthetic structure (`li.message-thread[data-conversation-id][data-thread-url]`, `span.message-thread--poster`, `span.message-thread--ad-title`, `div.message-item[data-message-id][data-direction]`). The real logged-in markup has not been observed yet and must be checked against a real page before live use.

CLI and MCP:

```
node src/cli.ts send <id> [--json]
```

Both the CLI `send` command and the MCP `send` tool validate the request state first, then refuse with `send_adapter_unavailable` (exit code 5 in the CLI) and change nothing. Adapter exit codes used by tests and later wiring: `4` pre-send check or login required, `6` human check required or `sent_unverified`.

Tests: `tests/kleinanzeigen/send.test.ts` calls `runGuardedSend` with injected fake worker and page ports and synthetic HTML. `tests/kleinanzeigen/send-cli.test.ts` checks that the CLI refuses, including when an offline config file exists in the environment. No test sends a real message or opens a real browser.

## WG-Gesucht read adapter and human-check handoff (issue 5)

`src/platforms/wg-gesucht/` is read-only. It parses saved or fetched public HTML, detects the WG-Gesucht human check, and integrates with the browser worker for the handoff to Michael. It does no send, does not log in, does not read cookies or CSRF values, and never calls `/api/` or other undocumented endpoints.

- `parseSearchHtml(html, options?)` returns `{ type: 'search', page }` with `pageTitle`, `cards` and `nextPageUrl`, or a typed `{ type: 'human_check_required', blockedUrl, pageTitle, markers, message }` result. Each card has `listingId`, canonical `url`, `title`, `offerType`, `wgSize`, `priceText`, `rentEur`, `sizeSqm`, `location`, `cityCheck`, `inKarlsruheCity`, `availableFrom`, `availableUntil`, `advertiserName`, `advertiserVerified` and `posterType`. `nextPageUrl` comes from a `rel="next"` or pagination anchor; the saved public page has none.
- `parseListingHtml(html, options?)` returns `{ type: 'listing', listing, pageTitle }` or the same `human_check_required` result. The listing has `listingId`, canonical `url`, `title`, `description`, `location`, `cityCheck`, `inKarlsruheCity`, `sizeSqm`, `offerType`, `wgSize`, `propertySizeSqm`, `totalRentEur` (Gesamtmiete), `rentEur` (Miete), `sideCostsEur`, `otherCostsEur`, `depositEur`, `handoverFeeEur`, `availableFrom`, `availableUntil`, `posterName`, `posterType`, `hasContactLink`, `contactRequiresLogin` and `isLoggedIn`.
- Unexpected or logged-out page shapes throw `WgGesuchtParseError` with code `unexpected_page`. A logged-out listing page still parses read-only with `contactRequiresLogin: true`; there is no send path in this adapter.
- `parseListingUrl` / `canonicalizeListingUrl` / `extractListingId` accept only WG-Gesucht hosts and listing paths (`/<slug>.<id>.html` or `/<id>.html`). `isAllowedWgGesuchtPageUrl` allows public listing and search pages only. `robots.txt` disallows `/api/`, `/nachricht-senden.html`, `/angebot-bearbeiten.html`, `/qs.php`, `/userdata.php`, `/nachrichten.html` and similar; the adapter never fetches these.
- Human check: `detectHumanCheck({ url, title, html })` recognizes the `cuba.html` challenge URL/path and the known challenge texts (for example "Bitte bestätigen Sie, dass Sie ein Mensch sind") in the page title or visible text. It returns `{ type: 'human_check_required', blockedUrl, pageTitle, markers, message }` and never clicks, submits, solves, bypasses or retries the check. `HUMAN_CHECK_URL_PATTERNS` (`['cuba.html']`) and `HUMAN_CHECK_TEXTS` are exported.
- Read-only HTTP: `fetchWgGesuchtPage(url, { fetchImpl? })`, `fetchListingPage` and `fetchSearchPage` do one GET with no cookies, credentials or auth headers, and never retry. A redirect or response on `cuba.html` (even with HTTP 503) returns `human_check_required`; a `cuba.html` URL is never fetched. A redirect to any URL outside the allowed public listing/search pages throws `unexpected_redirect` and is not retried. Other failures throw `WgGesuchtFetchError` with code `validation_error`, `unexpected_redirect`, `http_error`, `unexpected_content` or `network_error`.
- Browser-worker handoff: `readViaBrowserWorker(agent, url, { home? })` passes the `cuba.html` policy to the worker. On a challenge the worker keeps the single owned tab open, sets `awaitingHuman`, and the adapter returns `human_check_required` with `agent`, `tabId`, `blockedUrl` and `pageTitle`. Other agents stay blocked with `human_check_required` and no second tab opens. `resumeViaBrowserWorker(agent, { home? })` and `releaseViaBrowserWorker(agent, { home? })` act only when the awaiting tab belongs to that agent; a different agent gets `human_check_owned_by_other_agent`. If the check is still present, resume blocks again and keeps the tab open; release closes the held tab only after handoff and unblocks other work. Worker start is off by default (`start: false`) so a read never secretly starts the SSH transport.
- Shared helpers from issue 3 now live in `src/shared/location.ts` and `src/shared/html.ts`, re-exported from `src/platforms/kleinanzeigen/city.ts` and `text.ts` for compatibility. The shared city check rejects Pfinztal, Ettlingen, Rheinstetten, Stutensee and Rheinzabern, accepts Karlsruhe city and its districts, and treats `Karlsruhe` plus an unknown district as `unknown` in the WG-Gesucht location check.
- Fixtures in `fixtures/wg-gesucht/`: `search-karlsruhe.html` (20 cards from the public Karlsruhe search page), `listing-weststadt.html` (listing `14491385`, Moningerstr. 15, 76135 Karlsruhe Weststadt) and `cuba.html` (synthetic challenge page). All are sanitized: no cookies, session ids, CSRF values, tokens, emails or phone numbers.
- Tests in `tests/wg-gesucht/read.test.ts` are offline: injected fetch for HTTP, fake MCP transport and a temporary state directory for the worker handoff. No real browser, SSH host, network or account is used, and no message is sent.

## WG-Gesucht guarded send (issue 6)

`src/platforms/wg-gesucht/send.ts` implements the guarded send path for WG-Gesucht. It is offline-tested only. **Live sending stays blocked**: the CLI and MCP `send` tools always validate the request and refuse with `send_adapter_unavailable` (exit code 5 in the CLI) without touching the browser worker or the ledger, regardless of environment variables. Only in-process tests inject a fake worker and saved HTML pages. Do not wire the adapter into a live deployment until the real logged-in contact form and messages page are verified, this path is reviewed, and Michael gives the go-ahead.

What the adapter does, in order:

1. Loads the request and checks that it is `approved` with a complete approval binding, a matching `--approval-ref` when given, and a stored message text whose SHA-256 equals the approved hash. Anything else refuses before any browser command.
2. Checks that the listing URL is an allowlisted WG-Gesucht listing URL and that its id equals the draft listing id.
3. Re-reads the listing page (saved HTML through the page port in tests) and stops with `pre_send_check_failed` (state `failed`, audit event) when the listing is gone, shows another listing id, is outside the city of Karlsruhe, has another poster name, has no title or has no contact link. A human-check page here stops with `human_check_required`, records a `human_check` audit row and leaves the request `approved` (no browser command).
4. Checks the login state on the re-read page. A logged-out page or a contact link with `auth_required` stops with `login_required`, records an audit event and leaves the request `approved` (no browser command).
5. Opens the listing in the worker's one agent tab and reads the visible text. A login wall stops with `login_required`; a human-check page stops with `human_check_required`. No check is solved, bypassed or retried, and the worker keeps the single tab open for Michael.
6. Takes the approval lock (`approved -> sending`) through the ledger. A duplicate or concurrent `send` fails here with `invalid_transition` before the form is touched.
7. Sends one worker batch: `goto <listing>`, `click a.wgg-btn-primary[href*="nachricht-senden"]`, `type #message-text <exact JSON-quoted message>`, `click #message-send-button`. The worker closes its tab at the end of each batch, so fill and click share a batch. The adapter never calls `/api/`, `/qs.php`, `/nachricht-senden.html` or any other internal endpoint, never reads CSRF values or cookies, and never logs the message text.
8. A human-check page or worker error in the send batch is uncertain: the request becomes terminal `sent_unverified` (with a `human_check` audit row for a check page) and never retries.
9. Opens `https://www.wg-gesucht.de/nachrichten.html` in the worker and checks the messages page HTML for a thread with the same poster, the same ad title, the exact approved message text and a timestamp. Only then it records `sent` (with the message timestamp) and `verified` with the thread URL, conversation id and message id. If the thread or the timestamp is missing, the request becomes terminal `sent_unverified`.

The contact-form selectors (`CONTACT_LINK_SELECTOR`, `MESSAGE_FIELD_SELECTOR`, `SUBMIT_BUTTON_SELECTOR`) and the messages-page parser (`src/platforms/wg-gesucht/messages.ts`) are synthetic: the parser reads `li.message-thread[data-conversation-id][data-thread-url]`, `span.message-thread--poster`, `span.message-thread--ad-title` and `div.message-item[data-message-id][data-direction][data-sent-at]`. The real logged-in markup has not been observed yet and must be checked against a real page before live use.

Tests: `tests/wg-gesucht/send.test.ts` calls `runGuardedSend` with injected fake worker and page ports and synthetic HTML. `tests/wg-gesucht/send-cli.test.ts` checks that the CLI refuses a WG-Gesucht draft even when an offline config file exists in the environment. No test sends a real message or opens a real browser.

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
- `src/browser/cli.ts release [--json]` — close the `awaiting_human` tab in the same session, or retry a recorded `cleanup_failed` tab and clear the block once it is gone.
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

