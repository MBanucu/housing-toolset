# Architecture

`housing-toolset` keeps Michael's Karlsruhe housing search and Mietangebot requests offline-readable, auditable and guarded. It reads public listings, prepares exact drafts, records Michael's explicit approval, sends only through the logged-in browser contact form and verifies every send in the platform's own thread.

## Components

```text
[Agent or room CLI] --1--> [housing-toolset CLI / MCP]
[housing-toolset CLI / MCP] --2--> [core ledger + state machine]
[core ledger + state machine] --3--> [platform guarded adapter]
[platform guarded adapter] --4--> [persistent browser worker]
[persistent browser worker] --5--> [Browser MCP on NixOS + Michael's logged-in Chrome]
[platform guarded adapter] --6--> [platform messages / thread view]
```

1. Agents call the toolset through `src/cli.ts` or the stdio MCP server `src/mcp-server.ts`; they never call Browser MCP or platform endpoints directly.
2. The core checks every read/write against the SQLite ledger and the single state machine before anything else happens.
3. A platform adapter (`src/platforms/kleinanzeigen/` or `src/platforms/wg-gesucht/`) validates the listing and implements the guarded send and verification flow.
4. The adapter sends browser work only through the persistent worker API (`src/browser/`).
5. The worker owns long-lived per-agent Browser MCP sessions, one tab globally, and the local state/lock files. Browser MCP drives the already logged-in Chrome profile on NixOS.
6. After sending, the adapter checks the platform's own thread/messages view and records the thread URL and message evidence in the ledger.

The state directory is `$HOUSING_TOOLSET_HOME` or `~/.local/share/housing-toolset` (mode `0700`). It holds `ledger.sqlite` (mode `0600`), `worker.sock` (mode `0600`), `worker.lock`, `worker.state.json` and `worker.log`. No passwords, cookies, CSRF token values or session tokens are stored by the toolset; it uses Michael's existing browser login.

## Browser worker: one tab, per-agent groups

The worker is one long-lived Node process that serialises all browser work through a Unix socket. It keeps one persistent Browser MCP child session per agent; `initialize` sends `clientInfo.name` equal to the validated agent name (`^[a-z0-9][a-z0-9_-]{1,30}$`), so Chrome places that agent's tab in its own named tab group. A session is initialized at most once per agent per worker lifetime and reused for later operations by the same agent.

- **One-tab invariant.** At most one worker-owned tab exists globally. Before an operation the worker calls `tab list`; a tab recorded in persisted state that is still open is reported as `orphan_tab` (with id and URL) and nothing new is opened. For a batch, the first navigation opens the single background tab; later commands navigate or act in that same tab. Callers may not send `tab new`, `tab select` or `tab close`.
- **Cleanup.** In `finally` the worker closes its owned tab in the same agent session, verifies with `tab list` that it is gone, clears the active-tab state and releases the operation lock. If the tab is still present or closure cannot be verified, the worker returns `cleanup_failed`, keeps the active-tab state and blocks further browser operations. `release` retries closing a recorded tab or clears the block once the tab is gone; a tab already closed by hand counts as cleaned up.
- **Serialization and lock.** `worker.lock` is created atomically with `O_EXCL` and records pid and start time. A stale lock from a dead pid is recovered; a second live worker exits non-zero naming the holder pid. Client requests are queued so the fake or real Browser MCP side never sees overlapping operations.
- **Lifecycle.** The client lazy-starts the worker when the socket is missing or refused. `status` reports pid, agent sessions, active work, owned tab, orphan tab, `awaiting_human`, cleanup failure and last error. Idle shutdown happens after `HOUSING_TOOLSET_IDLE_MS` (default 10 minutes); `stop`/SIGTERM/SIGINT clean up the owned tab when possible, remove socket, lock and state, and exit. Logs contain operational metadata only, never commands, URLs, passwords, cookies or tokens.
- **Transport.** The default child is `ssh -o BatchMode=yes -o ConnectTimeout=10 nixos npx --yes @browsermcp/mcp@latest`; tests inject a fake MCP server with `HOUSING_TOOLSET_MCP_COMMAND` / `HOUSING_TOOLSET_MCP_ARGS`. No test or doc check uses the real browser or Chrome.

## Human-check handoff

Platforms pass blocked-URL patterns (for example `cuba.html` or the WG-Gesucht human-check page) to the worker. When the resulting page matches, the worker does not close the tab: it leaves that one owned tab open, records `awaiting_human` with the blocked URL, title and agent, releases the operation lock, and refuses every new browser operation with `human_check_required` so no second tab can open. The agent posts the blocked URL and title to the room for Michael to handle in Chrome. Afterwards:

- `resume` clears `awaiting_human` and lets the same agent continue with the same single tab;
- `release` closes the waiting tab in the same session and clears the handoff state.

The toolset never solves, ticks, bypasses or retries a bot check. If the check is still present, nothing is sent.

## Ledger, audit and state machine

The SQLite ledger stores one row per request in `requests`. The unique key `(platform, listing_id, purpose)` makes a second contact for the same listing and purpose impossible by accident. Allowed platforms are `kleinanzeigen` and `wg-gesucht`; allowed purposes are `mietangebot`, `viewing`, `availability_check` and `followup`.

```text
prepared -> approved -> sending -> sent -> verified
              |           |---> sent_unverified (terminal)
              |           |---> approved (login_required before any click; retry after login)
              |---> failed (nothing reached the platform)

prepared -> failed (nothing reached the platform)
failed -> approved (correctRecipient on an unsent draft only)
```

- **`prepare`** stores the exact message text, its SHA-256 (`message_sha256`), platform, listing URL/id, recipient and purpose. Repeating the same key with identical text returns the existing draft; changed text is reported as a hash mismatch without modifying the stored draft.
- **`approve`** requires a non-empty approval reference, approver and the exact draft `message_sha256`; it records the binding to draft id, listing id, hash, approver and timestamp. A wrong hash/listing is `approval_mismatch`; an approval reference already used on another draft is `approval_ref_reused`.
- **`send`** requires state `approved` with the bound approval and matching hash/reference. It moves to `sending`, then `sent` when the platform accepted the click, or `sent_unverified` when the outcome cannot be verified in the thread. Terminal states `sent_unverified` and `verified` never resend. A `failed` draft can only return to `approved` through `correct-recipient` / `correctRecipient`, which requires an approval binding, no `sent_at`, and a failure that came from `approved` (not from `sending`; a failure after `beginSend` may have reached the platform and is never corrected into a second send).
- **`correctRecipient`** corrects the recipient of an unsent, approved draft (or an unsent failed draft with an approval binding, returning it to `approved`). The message text, its hash and the approval binding stay unchanged; one `recipient_corrected` audit row records the previous and new recipient. Pre-send check failures (`listing_gone`, `poster_mismatch`, `outside_karlsruhe`, ...) no longer mark a draft `failed`: they record a `pre_send_check_failed` audit row and leave the draft `approved`.
- **`verify`** checks the platform thread after a `sent` request and transitions `sent -> verified` with thread URL, conversation id and platform message id where available. An unfound thread leaves `sent_unverified`.
- **Audit.** Every transition, human-check pause and adapter decision appends to `audit_events` with previous/new state, event, actor, reason, sanitized metadata and timestamp. SQLite triggers reject `UPDATE` and `DELETE` on `audit_events`. Metadata keys that look like cookies, tokens, passwords, secrets, CSRF values, authorization or sessions are dropped; long strings are truncated. No secret values are logged.

## Platform adapters

### Kleinanzeigen (`src/platforms/kleinanzeigen/`)

- **Read-only parser.** `parseSearchHtml` extracts search cards (deduplicated ad ids) and the next-page URL; `parseListingHtml` extracts the listing, rent figures, deposit, poster, state flags (`isLoggedIn`, `hasLoginGate`, `hasContactForm`, `hasCsrfMeta`) and never returns a CSRF value. `parseListingUrl` and `canonicalizeListingUrl` allow only Kleinanzeigen hosts and listing paths. `classifyKarlsruheLocation` returns `karlsruhe_city`, `outside` or `unknown`; postcodes outside 76131-76229 are outside; a bare postcode without city evidence is unknown.
- **Guarded send.** The adapter validates the approved request, re-reads the listing, checks host, city, poster and login state, then runs **one worker batch in one tab** (`buildSendCommands`): `goto <listing>`, a contact-button guard eval, `click #viewad-contact-button`, `wait`, `fill "dialog[aria-modal=true] textarea" "<exact approved text>"`, `click "dialog[aria-modal=true] .flex.justify-end.mt-large button"`, `wait`, `goto https://www.kleinanzeigen.de/m-nachrichten.html`, `wait`, and a verification eval. The worker closes the owned tab once at the end of the batch. The guard eval runs before any click and throws `PRE_SEND_LOGIN_REQUIRED` when the logged-in contact button is missing (logged out or listing changed); the worker stops the batch there, nothing is clicked or filled, the ledger releases `sending -> approved` with a `login_required` audit row, and the same approved draft can be sent after login. The verification eval returns a bounded structured payload from the same tab and batch: the first ten conversation-list entries (names), the selected wrapper header title, and the last three OUTBOUND bubbles (id and text, each text capped at 6000 characters). The real Browser MCP `eval` prints `compactJson(result)` capped at 10,000 characters by default, and the worker's tool output prefixes it with a `✓ eval ...` trace line; the adapter accepts both raw and trace-prefixed payloads and decodes the JSON string, then checks recipient, ad title and exact approved text. A match records `sent` then `verified`; missing, truncated or unparseable output, a missing thread or a wrong text ends terminal `sent_unverified`. The guard and bounded payload were checked read-only against the real daemon on 2026-12-30. It never calls `/s-anbieter-kontaktieren.json`, gateway endpoints or other internal APIs and never reads CSRF values into logs or output. Tests use a fake browser worker, the fake Browser MCP daemon (mirroring the trace line and cap) and saved/synthetic HTML only.
- **Live send entrypoint.** `src/platforms/kleinanzeigen/live.ts` provides the production ports for the guarded adapter: `createWorkerPort` makes one `runBrowserCommands` call per batch in the named agent tab group, and `createPublicListingPages` does one plain public HTTPS GET of the allowlisted listing (no cookies, credentials or login) for the pre-batch liveness, ad-id, city, poster and title check. In this `public` mode the batch starts with the pre-click guard eval on `#viewad-contact-button`; that guard is the login gate. Live sending stays off by default: the CLI command `send-live <id> --agent <name>` refuses with `live_send_disabled` (exit 5) unless `HOUSING_TOOLSET_LIVE_SEND=1` is set, and the adapter still refuses unless the draft is `approved` with a matching approval binding, approval reference and message hash. Each send uses only its own agent's tab group and one batch in one tab.

### WG-Gesucht (`src/platforms/wg-gesucht/`)

- **Read-only adapter and fixtures.** Parsers for search results and listing pages extract listing id, canonical URL, title, location, city check, size, rent components, availability date, deposit, room/apartment type, description, poster and next page. Saved sanitized fixtures live under `fixtures/wg-gesucht/`. The adapter detects the `cuba.html` challenge URL/path and the German "Bitte bestätigen Sie, dass Sie ein Mensch sind" text (and known equivalent challenge markers) and returns a typed `human_check_required` result with blocked URL and page title without attempting to solve or bypass it. It uses the issue 1 worker handoff for the single tab and `resume`/`release`.
- **Guarded send.** The adapter uses only the logged-in contact form through the worker, re-checks listing liveness/host/city/recipient and the absence of a human check, fills the approved message exactly, submits through the visible control and verifies in WG-Gesucht's own sent-message/thread view. The contact link (`wgg-btn-primary` to `/nachricht-senden/<slug>.<id>.html`), the field `#message_input` and the submit button `#messenger_form button[type=submit]` were checked read-only on 2026-12-30; commands use the real Browser MCP `fill <target> "<text>"` syntax and quoted targets. The messages-page parser reads the real thread-page markup (`div#messages_container`, `div.last_message_selector`, `div#last_message_id_<id>.message.my_message`, `div.message_content.message_text`, `div#message_timestamp`, `div.conversation_ad_card` with `span.conversation_ad_card_title`, hidden `input#conversation_id`), checked read-only on 2026-12-30; the conversation list `/nachrichten.html` alone does not show message bubbles. A human check at any point stops immediately and keeps one tab in the handoff. Missing thread verification yields terminal `sent_unverified`; no direct internal endpoints and no secret logging.

## Verification and trust boundary

- Every send is bound to an exact draft hash and Michael's explicit approval for that draft. Agents cannot approve automatically or reuse an approval reference.
- Post-send verification uses the platform's own thread, not a toast, button state or internal API response. A send that cannot be verified is reported as `sent_unverified`, never as success and never retried automatically.
- Live sends remain blocked in development until the guarded send paths are reviewed and verified and Michael gives explicit go-ahead for a live test. All repository tests run offline with fake MCP servers, fake browser workers, saved fixtures and temporary state directories; no real browser, SSH host, Chrome profile, network call, account or housing message is used.
