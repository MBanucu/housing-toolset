# housing-toolset

Tools for Michael's housing search and Jobcenter paperwork support: read Karlsruhe housing listings, prepare Mietangebot requests, obtain Michael's explicit approval, send only through the reviewed guarded path, and verify every sent message in the platform's own thread.

> **Live sends are blocked.** The guarded send paths are not to be used for a real housing message until they have been reviewed and verified and Michael has explicitly given the go-ahead for a live test. All repository tests are offline: no real browser, SSH host, Chrome profile, network call, platform account or housing message is used.

## Requirements and installation

- Node.js **22.18 or newer** (Node 26 is used in CI). TypeScript sources run directly with Node's type stripping; there are no runtime dependencies.
- No `npm install` is needed for the tests or CLI; the repository uses Node built-ins (`node:sqlite`, `node:test`, `node:assert`).
- A Unix-like system with a Unix domain socket for the browser worker (`~/.local/share/housing-toolset` by default).
- For live browser work only: SSH access to the NixOS host that runs Chrome and Browser MCP (`BROWSERMCP_HOST`, default `nixos`). Do not use this for tests.

```sh
git clone https://github.com/MBanucu/housing-toolset.git
cd housing-toolset
node --version          # must be >= 22.18
npm run verify          # full offline test suite
```

## Quick start

Read-only ledger and request status:

```sh
node src/cli.ts status --json
node src/cli.ts list --state prepared --json
node src/cli.ts show <id> --json
```

Browser worker status and lifecycle (no real browser is contacted until a browser operation is requested):

```sh
node src/browser/cli.ts status --json
node src/browser/cli.ts stop --json
```

Prepare a draft (before any approval; nothing is sent):

```sh
node src/cli.ts prepare --platform kleinanzeigen   --listing-url https://www.kleinanzeigen.de/s-anzeige/example/3607062728-199-9187   --listing-id 3607062728 --recipient "S.B" --purpose mietangebot   --message-file message.txt --actor hermes --json
```

After Michael has explicitly approved that exact draft (see `docs/workflow.md`):

```sh
node src/cli.ts approve <id> --approval-ref "room-message-<id>" --approver Michael   --message-sha256 <sha256 from prepare/show> --listing-id 3607062728 --actor hermes --json
node src/cli.ts correct-recipient <id> --recipient "<account name>" --actor hermes --json   # unsent draft only; message text, hash and approval stay
node src/cli.ts recover-pre-send <id> --worker-error "<worker error>" --worker-log-file <worker.log> --reason "<why>" --actor <name> --recovery-ref "<ref>" --json   # narrow sent_unverified -> approved only for a proven pre-click stop
node src/cli.ts confirm-sent-unverified <id> --proof-file <thread-proof.json> --approval-ref "<ref>" --actor <name> --json   # one-off, CLI-only verification correction for pinned records; no browser, no send
node src/cli.ts send <id> --json
node src/cli.ts send-live <id> --agent <name> --approval-ref "<ref>" --json   # explicit live send, needs HOUSING_TOOLSET_LIVE_SEND=1
node src/cli.ts verify <id> --json
node src/cli.ts thread <id> --json
```

The full agent procedure, exact German Mietangebot text template and pre-send checklist are in [`.agents/skills/housing-toolset/SKILL.md`](.agents/skills/housing-toolset/SKILL.md). Detailed documentation is in [`docs/architecture.md`](docs/architecture.md) and [`docs/workflow.md`](docs/workflow.md).

## MCP server

`node src/mcp-server.ts` is a dependency-free stdio MCP server speaking newline-delimited JSON-RPC 2.0 (protocol version `2025-06-18`). Tools are called with `tools/call`:

```json
{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"status","arguments":{}}}
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list","arguments":{"state":"prepared"}}}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"show","arguments":{"id":"<id>"}}}
{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"prepare","arguments":{"platform":"kleinanzeigen","listingUrl":"https://www.kleinanzeigen.de/s-anzeige/example/3607062728-199-9187","listingId":"3607062728","recipientName":"S.B","purpose":"mietangebot","messageText":"<exact text>","actor":"hermes"}}}
{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"approve","arguments":{"id":"<id>","approvalRef":"room-message-<id>","approver":"Michael","messageSha256":"<sha256>","listingId":"3607062728","actor":"hermes"}}}
{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"send","arguments":{"id":"<id>"}}}
{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"verify","arguments":{"id":"<id>"}}}
{"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"name":"thread","arguments":{"id":"<id>"}}}
```

`tools/list` returns the tool schemas. Tool results contain JSON text (and `structuredContent`); failures use `isError: true` with `{ "ok": false, "error": { "code", "message", "details" } }`. Only JSON-RPC messages go to stdout; diagnostics go to stderr. `approve` always requires an explicit approval reference, approver and matching message hash; no tool approves automatically.

## Environment variables

| Variable | Purpose | Default |
| --- | --- | --- |
| `HOUSING_TOOLSET_HOME` | State directory for the ledger, browser-worker socket/lock/state/log and SQLite database. Created with mode `0700`; database and socket are `0600`. | `~/.local/share/housing-toolset` |
| `BROWSERMCP_HOST` | SSH host or alias where Browser MCP and Chrome run for the browser worker. Must be a plain hostname/alias (no leading `-`). | `nixos` |
| `HOUSING_TOOLSET_IDLE_MS` | Idle timeout before the browser worker shuts down; set by the client or environment. | `600000` (10 minutes) |
| `HOUSING_TOOLSET_MCP_COMMAND` | Test override for the executable that starts Browser MCP (for example `node`). Never point this at a real browser in tests. | `ssh` |
| `HOUSING_TOOLSET_MCP_ARGS` | Test override as a JSON array of strings; replaces the default SSH/npx arguments completely. | `["-o","BatchMode=yes","-o","ConnectTimeout=10","<host>","npx","--yes","@browsermcp/mcp@latest"]` |

State files under `HOUSING_TOOLSET_HOME`:

- `ledger.sqlite` — requests, approval binding, terminal states and append-only audit events.
- `worker.sock` — Unix socket for the persistent browser worker (mode `0600`).
- `worker.lock` — atomic pid/start-time lock; stale locks from dead pids are recovered.
- `worker.state.json` — persisted worker pid, sessions, owned tab, `awaiting_human`, cleanup failure and last error.
- `worker.log` — operational metadata only; never commands, URLs, cookies, tokens or secrets.

## Agent skill: make it discoverable

The shared skill for Hermes, Muse, freebuff-26 and freebuff-27 lives at `.agents/skills/housing-toolset/SKILL.md`. Link it into an agent workspace without modifying another repository, for example:

```sh
mkdir -p /path/to/agent-workspace/.agents/skills
ln -s /path/to/housing-toolset/.agents/skills/housing-toolset       /path/to/agent-workspace/.agents/skills/housing-toolset
```

Use the same link/copy pattern for any Hermes profile skills directory. Do not edit another repository just to install the skill; keep the canonical copy in `housing-toolset` and link to it.

## Kleinanzeigen guarded send (issue 4)

`src/platforms/kleinanzeigen/send.ts` implements the guarded send path as one worker batch in one tab: open the listing, open the contact dialog, fill the exact approved text, click the visible send control, open `/m-nachrichten.html` and read a bounded verification payload from the same tab. It is offline-tested only by default. The CLI and MCP `send` tools still validate the request and refuse with `send_adapter_unavailable` without touching the browser worker or the ledger. The explicit `send-live <id> --agent <name>` CLI command runs the guarded adapter, but only when `HOUSING_TOOLSET_LIVE_SEND=1` is set, the draft is `approved` with a matching approval binding and hash, and the public listing re-read still matches the draft. The real Browser MCP tool output prefixes the compact JSON eval result with a `✓ eval ...` trace line; the adapter accepts both raw and trace-prefixed payloads, and the pre-click login-gate eval and bounded payload were checked against the real worker on 2026-12-30. A pre-click login failure releases the draft back to `approved` with `login_required`; a truncated or invalid verification payload ends terminal `sent_unverified`.

What the adapter does, in order:

1. Loads the request and checks that it is `approved` with a complete approval binding, a matching `--approval-ref` when given, and a stored message text whose SHA-256 equals the approved hash. Anything else refuses before any browser command.
2. Checks that the listing URL is an allowlisted Kleinanzeigen listing URL and that its ad id equals the draft listing id.
3. Re-reads the listing page (saved HTML through the page port in tests) and stops with `pre_send_check_failed` when the listing is gone, shows another ad id, is outside the city of Karlsruhe, has another poster name, has no title or has no contact form. Nothing is clicked or sent; the draft stays `approved` and gets a `pre_send_check_failed` audit row. After a `poster_mismatch`, `correct-recipient <id> --recipient <platform account name>` corrects the recipient (message text, hash and approval stay unchanged), adds a `recipient_corrected` audit row and lets the same draft be sent again; it also returns an unsent `failed` draft with an approval binding to `approved`.
4. Checks the login state on the re-read page. A logged-out page or login gate stops with `login_required`, records an audit event and leaves the request `approved` (no browser command).
5. Opens the listing in the worker's one agent tab and reads the visible text. A login wall stops with `login_required`; a bot check page stops with `human_check_required`.
6. Takes the approval lock (`approved -> sending`) through the ledger. A duplicate or concurrent `send` fails here with `invalid_transition` before the form is touched.
7. Sends one worker batch: `goto <listing>`, `click #viewad-contact-button`, `fill "dialog[aria-modal=true] textarea" <exact JSON-quoted message>`, `click "dialog[aria-modal=true] .flex.justify-end.mt-large button"`. The contact form opens in a native dialog; the textarea and the visible "Nachricht senden" button have no stable ids, so the selectors are scoped to the open dialog and JSON-quoted as targets. `fill` is used because the real Browser MCP daemon's `type` command takes only text for the focused element, never a selector. The worker closes its tab at the end of each batch, so fill and click share a batch. The adapter never calls `/s-anbieter-kontaktieren.json` or any internal endpoint, never reads CSRF values or cookies, and never logs the message text.
8. A bot check page or worker error in the send batch is uncertain: the request becomes terminal `sent_unverified` (with a `human_check` audit row for a check page) and never retries.
9. Opens `https://www.kleinanzeigen.de/m-nachrichten.html` in the worker and checks the messages page HTML for a thread with the same poster, the same ad title and the exact approved message text. Only then it records `sent` and `verified` with the thread URL and message id. If the thread is missing, the request becomes terminal `sent_unverified`.

The messages-page parser (`src/platforms/kleinanzeigen/messages.ts`) follows the markup checked read-only on the real logged-in page on 2026-12-30: conversation list `article.ConversationListItem`, selected conversation `div[data-testid="conversation-wrapper"]`, ad title in its `<header>`, messages in `ul.MessageList` as `li[data-testid="<message-id>"]` with `div[data-testid="OUTBOUND"]` for sent text and `INBOUND` for received text. It matches the recipient in the conversation list, the listing title in the header and the exact approved text in an outbound bubble. The real page has no per-thread URL and no conversation id in the DOM, so `threadUrl` is `/m-nachrichten.html`, `conversationId` is null and `messageId` comes from the `li` test id.

CLI and MCP:

```
node src/cli.ts send <id> [--json]
node src/cli.ts send-live <id> --agent <name> [--approval-ref <ref>] [--actor <name>] [--json]
node src/cli.ts correct-recipient <id> --recipient <name> [--reason <text>] [--actor <name>] [--json]
```

Both the CLI `send` command and the MCP `send` tool validate the request state first, then refuse with `send_adapter_unavailable` (exit code 5 in the CLI) and change nothing. The separate explicit `send-live` CLI command refuses with `live_send_disabled` (exit code 5) unless `HOUSING_TOOLSET_LIVE_SEND=1` is set; with the flag it runs the guarded adapter only for an `approved` draft whose approval reference, listing and hash match, in one worker batch in the named agent tab group. Adapter exit codes: `4` pre-send check or login required or approval conflict, `6` human check required or `sent_unverified`.

Tests: `tests/kleinanzeigen/send.test.ts` calls `runGuardedSend` with injected fake worker and page ports and saved/sanitized HTML fixtures, checks the real Browser MCP `fill`/`click` command grammar against the fake daemon, and parses `fixtures/kleinanzeigen/messages-logged-in.html`. `tests/kleinanzeigen/send-cli.test.ts` checks that the CLI refuses, including when an offline config file exists in the environment. No test sends a real message or opens a real browser.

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
- Fixtures in `fixtures/wg-gesucht/`: `search-karlsruhe.html` (20 cards from the public Karlsruhe search page), `listing-weststadt.html` (listing `14491385`, Moningerstr. 15, 76135 Karlsruhe Weststadt), `contact-weststadt.html` (sanitized structure of the logged-in contact page checked read-only on 2026-12-30), `thread.html` (sanitized structure of a logged-in conversation thread page checked read-only on 2026-12-30) and `cuba.html` (synthetic challenge page). All are sanitized: no cookies, session ids, CSRF values, tokens, emails or phone numbers.
- Tests in `tests/wg-gesucht/read.test.ts` are offline: injected fetch for HTTP, fake MCP transport and a temporary state directory for the worker handoff. No real browser, SSH host, network or account is used, and no message is sent.

## WG-Gesucht guarded send (issue 6)

`src/platforms/wg-gesucht/send.ts` implements the guarded send path for WG-Gesucht. The plain CLI and MCP `send` tools still validate the request and refuse with `send_adapter_unavailable` (exit code 5 in the CLI) without touching the browser worker or the ledger. Live sending uses the explicit `send-live` command: it refuses with `live_send_disabled` unless `HOUSING_TOOLSET_LIVE_SEND=1` is set, refuses unless the draft is `approved` with a matching approval reference, listing and hash, and runs one guarded worker batch in one tab in the named agent tab group. `src/platforms/wg-gesucht/live.ts` provides the production ports; tests use injected fakes and the fake Browser MCP daemon.

What the adapter does, in order:

1. Loads the request and checks that it is `approved` with a complete approval binding, a matching `--approval-ref` when given, and a stored message text whose SHA-256 equals the approved hash. Anything else refuses before any browser command.
2. Checks that the listing URL is an allowlisted WG-Gesucht listing URL and that its id equals the draft listing id.
3. Re-reads the listing page (saved HTML through the page port in tests; one plain public HTTPS GET without cookies in live mode) and stops with `pre_send_check_failed` (draft stays `approved`, `pre_send_check_failed` audit row) when the listing is gone, shows another listing id, is outside the city of Karlsruhe, shows a different poster name, has no title or has no contact link. `correct-recipient` can correct the recipient of the unsent approved draft without changing the message text, hash or approval. A human-check page here stops with `human_check_required`, records a `human_check` audit row and leaves the request `approved` (no browser command).
4. Checks the login state and poster name from the re-read page in `logged-in` mode (saved or browser-authenticated HTML): a logged-out page or a contact link with `auth_required` stops with `login_required`, records an audit event and leaves the request `approved` (no browser command). In `public` mode the public page hides the poster name and shows `auth_required` even when Chrome is logged in, so the batch's pre-click guard is the login and recipient gate (see step 6).
5. Takes the approval lock (`approved -> sending`) through the ledger. A duplicate or concurrent `send` fails here with `invalid_transition` before the form is touched.
6. Sends one worker batch in one tab: `goto <listing>`, a pre-click guard eval, `click "#utilities_rhs a.wgg-btn-primary[href*='nachricht-senden']"`, `wait 3000`, `fill "#message_input" <exact JSON-quoted message>`, `click "#messenger_form button[type=submit]"`, `wait 3000`, `goto https://www.wg-gesucht.de/nachrichten.html`, `wait 3500`, a list-page eval that opens the matching conversation thread, `wait 3500`, the thread verification eval, `wait 2500`, and one retry of the thread verification eval. The real listing has three matching "Nachricht senden" anchors (hidden modal, visible `#utilities_rhs`, hidden `.contact_box_sticky`), and Playwright strict mode rejects a click that matches more than one element, so the selector is scoped to `#utilities_rhs` and the guard check runs before any click: the scoped link must match exactly one visible element, and a visible name element in `.rhs_contact_information .user_profile_info p.mb0` (or a visible `.contact_box_sticky b`) must show the approved recipient (the logged-in page shows the name; a logged-out page shows `Private:r Nutzer:in`). If zero or multiple visible targets exist, the recipient is missing or an element is hidden, the guard throws `PRE_SEND_LOGIN_REQUIRED`: the worker stops the batch before any click, the ledger releases `sending -> approved` with a `login_required` audit row, and the same approved draft can be sent after login. The list-page eval matches the conversation by its ad title in `.conversations_list_ad_title` and clicks its `a.link-conversation-list` link; if no conversation matches, the batch fails and the request ends terminal `sent_unverified`. The thread verification eval reads a bounded payload from `/nachricht.html?nachrichten-id=<id>` in the same tab: hidden `input#conversation_id`, ad card title (`span.conversation_ad_card_title`) and ad card text, and the last own (`my_message`) message with `.message_text` in its `.last_message_selector` group (4000-character preview, full normalized length and SHA-256, with the group timestamp); the previous own message is returned only when it is at most 1000 characters. The preview keeps the worst-case payload inside the 10,000-character eval cap, while the full-text SHA-256 verifies approved messages up to the 20,000-character ledger limit. For `purpose=followup`, `buildReplyCommands` replies inside the existing thread: it opens `/nachrichten.html`, requires exactly one conversation whose ad title matches, opens it, runs a pre-send guard (conversation id matches the URL, ad card title and approved recipient, visible `#message_input` and one visible `#message_input_container button[type=submit]`), fills the exact approved text, clicks the thread submit button, then verifies in the same thread. A reply guard failure stops before any fill or click, releases the draft to `approved` with a `pre_send_check_failed` audit row, and can be retried. The retry read covers a slow thread page load: if the thread page is still not loaded after the retry wait, the payload is incomplete and the request ends terminal `sent_unverified` (safe direction, no false `verified`). The real Browser MCP `eval` prints `compactJson(result)` capped at 10,000 characters and the worker prefixes a `✓ eval ...` trace line; the adapter accepts raw, trace-prefixed and JSON-encoded payloads and rejects truncated or unparseable ones. The worker closes its tab at the end of the batch. These selectors were checked read-only against the logged-in pages on 2026-12-30: the listing's "Nachricht senden" links carry `wgg-btn-primary` and point to `/nachricht-senden/<slug>.<id>.html`; the contact page has `form#messenger_form` with `textarea#message_input` (`name=content`) and a submit button labelled "Senden". `fill` and quoted targets follow the real Browser MCP grammar. The adapter never calls `/api/`, `/qs.php`, `/nachricht-senden.html` or any other internal endpoint, never reads CSRF values or cookies, and never logs the message text.
7. A human-check page or worker error in the send batch is uncertain: the request becomes terminal `sent_unverified` (with a `human_check` audit row for a check page) and never retries. The worker keeps the single tab open for Michael on a check page; no check is solved, bypassed or retried. For a `tool_error` batch failure the `send_error` audit metadata records the bounded worker error, the failed command index and kind, the failure stage and whether the error proves a pre-click stop. `sent_unverified` remains terminal by default. The only narrow recovery is `recover-pre-send <id> --worker-error <text> --worker-log-file <path> --reason <text> [--actor <name>] [--recovery-ref <ref>] --json`: it requires the audit tail to be exactly `send_started -> send_error -> sent_unverified` with no `send_clicked`, `sent` or `verified` event and null send/verification fields; it accepts either stored `preSendProof: true` for a failure before the contact click or at the contact-link click rejected by Playwright strict mode, or for the pinned legacy Weststadt record (draft `de3a3366-0ef1-4851-9987-d8cea39e5851`, `send_started` `2026-12-30T10:04:52.549Z`) a worker error that itself proves that strict-mode contact-link ambiguity; no other legacy row without stored proof can be recovered; and it requires worker log evidence with exactly one operation and one owned tab opened and closed inside the `send_started..sent_unverified` window, without a human check or `operation_complete`. Recovery writes the worker error and log evidence into a `recovered_pre_send` audit row and never runs after a real send attempt.
8. Verifies the bounded thread payload: same recipient in the ad card text, same ad title, the exact approved outbound message text and a valid timestamp. The HTML parser (`verifyMessageInThreads`) applies the same checks to saved thread HTML (`fixtures/wg-gesucht/thread.html`), including `div#messages_container`, `div.last_message_selector`, `div#last_message_id_<id>.message.my_message`, `div.message_content.message_text`, `div#message_timestamp.latest_message_timestamp` and hidden `input#conversation_id`. The thread URL is `/nachricht.html?nachrichten-id=<id>`. Only on a match does the adapter record `sent` (with the message timestamp text) and `verified` with the thread URL, conversation id and message id; otherwise the request becomes terminal `sent_unverified`.

The contact selectors (`CONTACT_LINK_SELECTOR`, `MESSAGE_FIELD_SELECTOR`, `SUBMIT_BUTTON_SELECTOR`) match the logged-in contact markup checked read-only on 2026-12-30 (see `fixtures/wg-gesucht/contact-weststadt.html`). That check also found the real recipient title "Nachricht senden an Jonas Huber" and a security-tips modal (`#sec_advice` with button `#sec_advice_submit_button`) on the first contact-page load. Dismissing it once with its button made it disappear on later loads; the send batch does not click it, so on a profile where the modal is still shown the submit click may be blocked. The guarded send pre-click check was verified read-only on the logged-in listing: the contact box shows `<b>Jonas Huber</b>`, and the contact link keeps class `auth_required` while logged in. An existing thread checked read-only confirmed that the ad card contains the recipient's public name in `<b>` and that one `.last_message_selector` group can hold several message divs (for example a message with attachments); the verification eval walks all own message divs with `.message_text` in each group. The list page `/nachrichten.html` shows only the list (`div.panel-body[data-conversation_id]`, `span.list_item_public_name`, `div.conversations_list_ad_title`, `div.latest_message`, `div.latest_message_timestamp_list`); clicking an item opens the thread at `/nachricht.html?nachrichten-id=<id>&list=1#last_message_id_<id>`.

Tests: `tests/wg-gesucht/send.test.ts` calls `runGuardedSend` with injected fake worker and page ports, and runs the real worker against the fake Browser MCP daemon to prove one batch in one tab, the list -> thread navigation, the bounded payload and the closed tab. `tests/wg-gesucht/send-cli.test.ts` checks that `send` still refuses with `send_adapter_unavailable` and that `send-live` needs the live opt-in and an approved draft with a matching approval reference before any page read or browser work. No test sends a real message or opens a real browser.

## Safety rules

- Check only listings in the **city of Karlsruhe (Stadtkreis Karlsruhe)** — Michael's Jobcenter is Jobcenter Stadt Karlsruhe. Exclude Pfinztal, Ettlingen, Rheinstetten, Stutensee and other surrounding municipalities; treat an unknown location as needing confirmation.
- Search and read listings freely through the toolset CLI/MCP and platform read adapters. Never call Browser MCP directly, never open or touch another agent's tab group, and never touch any tab the persistent worker does not own.
- **Never send** an application, Mietangebot request or other message without a prepared draft, Michael's explicit approval for that exact draft and hash, and the idempotency check. Never invent an approval or reuse an approval reference for another listing or message. Never contact the same landlord/listing/purpose twice.
- Never sign anything, promise to take a flat or room, or pay anything.
- Ask for an unsigned, non-binding Mietangebot; the written Jobcenter **Zusicherung** must cover rent, deposit and moving costs before signing. Include the city check and the notice-period question in every request.
- Never store, log or print passwords, cookies, CSRF token values, 2FA codes or session tokens. Use only Michael's existing logged-in Chrome profile through the worker; never import passwords or attempt to log in.
- Never solve, tick, bypass or retry a bot check. A blocked URL/title (`human_check_required`) means stop, leave the single owned tab for Michael, post the URL/title in the room, and wait for Michael to finish the check before `resume` or `release`. If it is still blocked, send nothing.
- Live sends stay blocked until the guarded path is reviewed and verified and Michael gives the go-ahead for a live test.

## Repository layout

- `src/browser/` — persistent one-tab Browser MCP worker, per-agent tab groups, lock, lifecycle and client/CLI.
- `src/core/` — SQLite ledger, append-only audit table, draft/approval state machine, typed errors.
- `src/platforms/kleinanzeigen/` — read-only listing/search parser, city classifier and guarded send adapter.
- `src/platforms/wg-gesucht/` — read-only adapter, human-check detector/handoff and guarded send adapter.
- `src/cli.ts`, `src/mcp-server.ts` — shared CLI and MCP interfaces over the core.
- `.agents/skills/housing-toolset/` — shared agent skill; `docs/` — architecture and workflow.
- `fixtures/` — sanitized offline fixtures (no cookies, session ids, CSRF values, emails or phone numbers).
- `tests/` — offline tests with fake MCP servers, saved fixtures and temporary state directories.

## Request states

`prepared -> approved -> sending -> sent -> verified`, with terminal states `verified` and `sent_unverified`. `failed` is only reachable before a send click and returns to `approved` only through `correct-recipient` on an unsent draft.

- `prepared`: draft stored with exact message text and SHA-256; not approved.
- `approved`: Michael's approval bound to the draft id, listing id, message hash, approver and timestamp.
- `sending`: the guarded adapter is sending.
- `sent`: the send may have reached the platform; thread verification is pending.
- `verified`: found in the platform's own thread; thread URL/message id recorded. Terminal.
- `sent_unverified`: the send may have happened but the thread was not found. Terminal; never retry automatically.
- `failed`: failure before anything could have reached the platform. An unsent `failed` draft with an approval binding returns to `approved` through `correct-recipient` only when the failure came from `approved`, not from `sending`; no other action sends it.

Every transition goes through `src/core/state-machine.ts`; invalid transitions are rejected. Audit events are append-only (SQLite triggers reject `UPDATE`/`DELETE`) and secret-looking metadata keys are dropped. See [docs/architecture.md](docs/architecture.md) for the full component and handoff description.

## Read adapters and browser worker

- **Kleinanzeigen read adapter (`src/platforms/kleinanzeigen/`)** — parses saved search and listing HTML, canonicalizes URLs with a host allowlist, classifies Karlsruhe locations (`karlsruhe_city`, `outside`, `unknown`), and never returns CSRF values. It is read-only; tests use sanitized fixtures.
- **WG-Gesucht read adapter (`src/platforms/wg-gesucht/`)** — parses search and listing pages, detects `cuba.html` / "Bitte bestätigen Sie, dass Sie ein Mensch sind" human checks and returns `human_check_required` with blocked URL/title; tests use saved fixtures.
- **Browser worker (`src/browser/`)** — one long-lived process with one persistent MCP session per validated agent (`clientInfo.name` equals the agent name), at most one owned tab globally, atomic lock, stale-lock recovery, orphan detection, cleanup failure tracking and idle/signal shutdown. `node src/browser/cli.ts {status|run|resume|release|stop} [--json]`; `run --agent <name> [--blocked <pattern>]... -- <command lines...>`. Agent names must match `^[a-z0-9][a-z0-9_-]{1,30}$`.
- **Guarded sends** — platform adapters re-check listing liveness, host allowlist, Karlsruhe city, recipient and login state; fill the exact approved message in the logged-in contact form through the worker; never call internal endpoints; verify in the platform's own thread and record evidence. A human check stops everything and keeps one tab for Michael. Missing thread verification yields `sent_unverified` (terminal). These paths remain blocked for live use until reviewed, verified and explicitly approved by Michael.

## Tests

```sh
npm run verify
```

`npm run verify` runs `node --test` and covers the browser worker with a fake MCP server, the core ledger/CLI/MCP with temporary state directories, the Kleinanzeigen parser against sanitized fixtures, the WG-Gesucht adapter/handoff, and the documentation checks. Nothing in the test suite uses the real browser, SSH host, Chrome profile, network, platform account or a real housing message.
