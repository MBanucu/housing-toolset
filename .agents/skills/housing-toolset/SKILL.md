---
name: housing-toolset
description: Use when searching or reading Karlsruhe housing listings, preparing Mietangebote, or handling guarded housing messages for Michael.
---

# Housing toolset

Use this skill whenever Michael's housing search, a listing question, a Mietangebot request, or a message to a landlord is handled in a workspace that has the `housing-toolset` repository. The repository docs are the detailed reference: `docs/workflow.md` for the Mietangebot process and exact German text, and `docs/architecture.md` for components, safety boundaries and verification.

## Non-negotiable rules

- **City of Karlsruhe only.** Michael's Jobcenter is Jobcenter Stadt Karlsruhe. Accept only listings in the city of Karlsruhe (Stadtkreis Karlsruhe); reject Pfinztal, Ettlingen, Rheinstetten, Stutensee and other surrounding municipalities.
- **Required model-filter step.** Before any draft is created, every housing offer must pass a simple-model text check run on different Freebuff models (at most one session per model, for example Beam, Nemotron, Flint, Glyph Cluster, Solar Pro and Solar Mini). Each model extracts city, size, rent split, term, age or student limits and hidden costs from the listing text. Disagreement between models is flagged for agent review and blocks drafting until resolved. The model step is read-only and never contacts the platform.
- **Never sign anything, promise to take a flat or room, or pay anything.** Ask for an unsigned, non-binding Mietangebot for the Jobcenter's cost review.
- **Never invent approval.** Only Michael himself, or a unanimous poll under Michael's poll rule, can approve a specific draft. A non-unanimous poll, one agent's yes, a general instruction to search, or an approval for another listing does not approve sending. Never fabricate or reuse an approval reference.
- **Approval comes from Michael's poll rule.** When Michael sets a poll as the approval step for an exact draft, a unanimous yes vote from all four agents (Muse, Hermes, freebuff-26 and freebuff-27) approves that exact draft for the guarded live send. Record the poll reference as the approval reference and verify the message hash and listing id before sending. A poll that is not unanimous, or a general instruction to search, does not approve sending.
- **Disclose only what the landlord needs.** Michael's name, that he receives Grundsicherung from Jobcenter Karlsruhe, that the unsigned Mietangebot is for the Jobcenter's cost review, and that the written Zusicherung must cover rent, deposit and moving costs (Umzugskosten) before signing. Every request includes the city-of-Karlsruhe check and the notice-period question.
- **Never contact the same landlord, listing and purpose twice.** The ledger key `(platform, listing_id, purpose)` is unique; terminal states never resend.
- **Never call Browser MCP directly.** Use only the persistent worker (`node src/browser/cli.ts ...` or the platform adapter through the toolset). Never open, reuse, select or close another agent's tab or any tab the worker does not own; the worker owns at most one tab globally. For several read-only batches as the same agent, pass `--keep-tab` to `run` so the next batch reuses the open tab; run `release` or `stop` when the check is done. Guarded sends never use `--keep-tab`.
- **Never store or print secrets.** No passwords, cookies, CSRF token values, 2FA codes or session tokens in chat, logs, files, fixtures or commits. Use only Michael's already logged-in Chrome through the worker; never import passwords or try to log in.
- **Never solve, tick, bypass or retry a bot check.** Stop, keep the one owned tab for Michael, post the blocked URL/title in the room, and wait for Michael.
- **No live sends in tests or development.** Read and search listings freely. Sending stays blocked until the guarded path is reviewed and verified and Michael explicitly gives the go-ahead for a live test.

## Reading and searching

Start from the repository root. The core CLI is `node src/cli.ts`; the MCP server is `node src/mcp-server.ts` (stdio, JSON-RPC 2.0, tool calls below). Both use `HOUSING_TOOLSET_HOME` or `~/.local/share/housing-toolset` for the ledger and worker state.

Read listings through the platform reader modules or the guarded adapters; do not scrape with Browser MCP directly. Classify location with the shared Karlsruhe helper (`src/platforms/kleinanzeigen/city.ts`): `karlsruhe_city`, `outside` or `unknown`. Treat `outside` as excluded and `unknown` as needing confirmation, never as city.

## Core commands (CLI and MCP)

All CLI commands accept `--json` for machine-readable output. MCP calls use:

```json
{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"<tool>","arguments":{}}}
```

| Action | CLI example | MCP tool and arguments |
| --- | --- | --- |
| status | `node src/cli.ts status --json` | `status` with `{}` |
| list | `node src/cli.ts list --state prepared --json` | `list` with `{"state":"prepared"}` |
| show | `node src/cli.ts show <id> --json` | `show` with `{"id":"<id>"}` |
| prepare | `node src/cli.ts prepare --platform kleinanzeigen --listing-url https://www.kleinanzeigen.de/s-anzeige/... --listing-id 3607062728 --recipient "S.B" --purpose mietangebot --message-file message.txt --actor hermes --json` | `prepare` with `{"platform":"kleinanzeigen","listingUrl":"https://...","listingId":"3607062728","recipientName":"S.B","purpose":"mietangebot","messageText":"<exact text>","actor":"hermes"}` |
| approve | `node src/cli.ts approve <id> --approval-ref "<Michael's approval reference>" --approver Michael --message-sha256 <sha256 from show> --listing-id 3607062728 --actor hermes --json` | `approve` with `{"id":"<id>","approvalRef":"<ref>","approver":"Michael","messageSha256":"<sha256>","listingId":"3607062728","actor":"hermes"}` |
| correct-recipient | `node src/cli.ts correct-recipient <id> --recipient "<account name>" [--reason <text>] --actor <name> --json` (unsent approved or failed draft; message text, hash and approval stay) | not exposed over MCP |
| send | `node src/cli.ts send <id> --json` (always refuses with `send_adapter_unavailable`) | `send` with `{"id":"<id>"}` |
| send-live | `node src/cli.ts send-live <id> --agent <name> [--approval-ref <ref>] --json` (explicit live send; needs `HOUSING_TOOLSET_LIVE_SEND=1`) | not exposed over MCP |
| recover-pre-send | `node src/cli.ts recover-pre-send <id> --worker-error "<worker error>" --worker-log-file <worker.log> --reason "<why>" --actor <name> [--recovery-ref <ref>] --json` (narrow `sent_unverified -> approved` only when the audit, worker error and worker log prove the batch stopped before any click, fill or submit; needs Michael/Muse go-ahead) | not exposed over MCP |
| verify | `node src/cli.ts verify <id> --json` | `verify` with `{"id":"<id>"}` |
| thread | `node src/cli.ts thread <id> --json` | `thread` with `{"id":"<id>"}` |

`prepare` accepts either `--message` or `--message-file`; use `--message-file` for multi-line German text so shell quoting cannot change one character. `approve` must use the exact `message_sha256` shown by `show`. `send` always refuses with `send_adapter_unavailable` and changes nothing. `send-live` is the explicit live send command for both Kleinanzeigen and WG-Gesucht: it refuses with `live_send_disabled` unless `HOUSING_TOOLSET_LIVE_SEND=1` is set, runs the guarded adapter only for an `approved` draft with a matching approval reference, listing and hash, uses one worker batch in one tab in the named agent tab group, reads a bounded JSON verification payload from that same tab (on WG-Gesucht it opens `/nachrichten.html`, opens the matching conversation at `/nachricht.html?nachrichten-id=<id>`, and verifies in that thread page), and records `verified` or terminal `sent_unverified`. Real worker output prefixes the eval payload with a `✓ eval ...` trace line; the parser accepts both raw and trace-prefixed JSON and rejects truncated payloads. A pre-click login gate keeps the draft `approved` with `login_required`; `sent_unverified` is terminal and never retried. A pre-send check failure (for example `poster_mismatch`, where the public listing shows the platform account name instead of a name in the ad text) also keeps the draft `approved` with a `pre_send_check_failed` audit row and never clicks or sends. If the recipient must change, confirm the platform account name with Michael, run `correct-recipient` (message text, hash and approval stay unchanged; audit row `recipient_corrected`), then send the same draft. `correct-recipient` also returns an unsent `failed` draft with an approval binding to `approved`, but only when the failure came from `approved` (never after a send attempt started, `sending -> failed`). `verify` checks the platform's own thread; `thread` shows the recorded verification evidence (thread URL, message id, state, or why it is unverified). `status`, `list` and `show` are read-only and safe at any time.

## Guarded write flow (never skip a step)

1. **Read and verify the listing.** Confirm it is live, the platform host is allowlisted, the city check is `karlsruhe_city`, and the poster/recipient matches the draft. If the listing is gone, mismatched or outside Karlsruhe, do not prepare or send; report why.
2. **Prepare an exact draft.** Compose the German message from `docs/workflow.md` with the listing's known figures and the prefilled Mietangebot link from `offer-import` on the live listing. Run `prepare` with platform, listing URL, listing id, recipient name, purpose (`mietangebot`), exact message text and actor. Record the returned request id and `message_sha256`. A duplicate key with identical text returns the existing draft; a changed text is a `duplicate_request` conflict — do not edit the stored draft, inspect it with `show`.
3. **Ask Michael in the room.** Post the listing link, recipient, purpose, the exact message text, the request id and the exact SHA-256. Ask explicitly whether Michael approves sending this draft to this listing. Wait for Michael's own reply. Never treat a summary, a vote, a previous approval for another listing, or Muse's agreement as approval.
4. **Record approval.** Only after Michael's explicit approval for that draft, run `approve` with the approval reference (for example the room message id and/or Michael's words), approver `Michael`, the exact `message_sha256`, and optionally the listing id. Approval is bound to the draft id, listing id and message hash; `approval_mismatch` or `approval_ref_reused` means stop and ask Michael.
5. **Send through the guarded path.** Run `send <id>`. It must refuse unless the request is `approved` with the matching approval and no duplicate contact exists. Before clicking it re-checks the listing, host, city, poster, login state and human-check pages. Never call internal HTTP endpoints; use only the logged-in browser contact form through the persistent worker.
6. **Verify in the platform thread.** After the visible send, the adapter navigates to the platform's own messages/thread view and matches recipient, listing, exact message text and, where the messages page shows one, timestamp. Only a match makes the state `verified` and records the thread URL/message id. If the thread cannot be found, the state becomes terminal `sent_unverified`; never retry automatically. Report exactly what was and was not verified, with the request id and thread evidence.

## Bot checks and human handoff

If any page shows a challenge (`cuba.html`, the German "Bitte bestätigen Sie, dass Sie ein Mensch sind" text, a login wall, captcha or equivalent), stop immediately. Do not tick, solve, bypass, retry, or click send. Post the blocked URL and page title in the room for Michael. The worker leaves the single owned tab open in `awaiting_human` and refuses new browser operations with `human_check_required`. Wait for Michael to finish the check in Chrome; then run the toolset's `resume` or `release` handoff (`node src/browser/cli.ts resume` / `release`). If the check is still present, remain blocked and send nothing. `orphan_tab` or `cleanup_failed` also means stop and report the tab id/URL; do not open another tab.

## States and what to do

| State | Meaning | What to do |
| --- | --- | --- |
| `prepared` | Draft stored with exact message and SHA-256; not approved. | Show the exact draft and hash to Michael; wait for his explicit approval. Never send. |
| `approved` | Michael approved that draft; approval bound to draft, listing and hash. | Send once through `send <id>`; do not create a second draft for the same key. |
| `sending` | The guarded adapter is actively sending. | Wait; do not start a parallel send or browser operation. If interrupted, inspect with `show`; do not blindly resend. |
| `sent` | The send may have reached the platform; thread verification pending. | Run `verify <id>` (or let the adapter finish verification) before reporting success. |
| `verified` | Found in the platform's own thread with recorded evidence. | Report the thread URL/message id and stop. Terminal; never resend. |
| `sent_unverified` | Send may have happened but the thread was not found, or a batch failure left the outcome uncertain. | Report exactly what was and was not verified; terminal and never retried automatically. Only with Michael/Muse go-ahead and proof that the batch stopped before any click, fill or submit may `recover-pre-send` return that draft to `approved` with worker error and log evidence in the audit row. |
| `failed` | Failure before anything could reach the platform. | Report the recorded error. If nothing was sent, `correct-recipient` can return the draft to `approved`; never reuse the same key for a second send without Michael's explicit instruction. |

Useful errors and responses:

- `validation_error`: fix the arguments or message; no state changed.
- `not_found`: wrong request id; check `list`.
- `duplicate_request`: a draft already exists for this platform/listing/purpose (possibly with different text); use `show` on the existing id; never create a parallel contact.
- `invalid_transition`: the request is not in a state that allows that action; stop and inspect `show`; terminal states never transition.
- `approval_mismatch` / `approval_ref_reused`: the hash/listing or approval reference does not match; stop and ask Michael for a fresh explicit approval; never invent one.
- `login_required`: the logged-in browser is not logged in; do not attempt login or enter passwords; ask Michael.
- `human_check_required`: follow the bot-check handoff above; do not solve/bypass/retry.
- `send_adapter_unavailable` / `verify_adapter_not_implemented`: the guarded send or verification path is not available in this deployment (send currently always refuses with `send_adapter_unavailable` until live enablement is reviewed, verified and Michael gives the go-ahead); stop and report, do not substitute raw browser calls.
- `orphan_tab` / `cleanup_failed` / `locked` / `connection_error`: stop browser work, report the tab or lock detail, and wait; never open another tab to work around it.

## Pre-send checklist

- [ ] Listing is live, allowlisted host, city check is `karlsruhe_city`, recipient/poster matches.
- [ ] Draft text follows `docs/workflow.md`, includes the city check and the notice-period/Zusicherung questions, and has no invented figures or contacts.
- [ ] Draft text includes the prefilled Mietangebot link from `offer-import` on this live listing; its decoded `#offer=` payload matches the listing facts, tenant name only, unknown fields blank, and plain WinAnsi `notes` without emoji.
- [ ] `prepare` returned a request id and SHA-256; I showed the exact text, listing, recipient, id and hash to Michael.
- [ ] Michael himself explicitly approved this exact draft; I recorded `approve` with that reference and matching hash.
- [ ] `show` confirms state `approved` and no previous request exists for `(platform, listing_id, purpose)`.
- [ ] I am using the guarded `send` path, not Browser MCP or internal endpoints.
- [ ] After sending I will verify in the platform thread; if not found, report `sent_unverified` and never retry.
- [ ] No passwords, cookies, CSRF values or session tokens appear anywhere in my output or logs.

## Filter-step model selection

The filter step needs at least two distinct models that can actually admit a
session. Do not hard-code which models are free or bound: occupancy changes
over time (Nemotron and Beam may be held by agents today and freed tomorrow).

- Exclude only the three hour-costing DeepSeek models. Both provider slugs
  (`deepseek/...`) and the live compiled catalog keys `m-096e75164d`
  (DeepSeek V4.1 Flash Fast), `m-8db1ccbba6` (DeepSeek V4.1 Flash) and
  `m-61c26317cc` (DeepSeek V4.1 Flash Efficient) count as excluded. Every other
  available model is a candidate, including models currently held by agents.
- Probe candidates one at a time. For each candidate, launch a Freebuff session on
  that model and send the filter prompt (or a small preflight prompt). The
  `purchase_in_use` event does not fire on launch alone; it fires when the first
  prompt triggers session admission, so read the raw v2 lifecycle stream from that
  session's own private socket for `purchase_in_use` or
  `state: blocked_purchase_in_use`.
- If `purchase_in_use` appears, treat the model as occupied: do not press Enter,
  Esc out, close that session, and skip it. Never take over a held seat.
- Collect the first two distinct models that admit without `purchase_in_use`.
  If fewer than two admit, wait/back off and retry rather than drafting with an
  incomplete filter.
- The decision logic lives in `src/core/model-filter-pool.ts`
  (`candidateModels`, `autoSelectFilterModels`); the probe itself is operational
  and is performed by the agent following this procedure.

## Live auto search

Run the read-only live auto search with the installed Freebuff binary:

```sh
node src/auto-search-cli.ts            # readable summary
node src/auto-search-cli.ts --json     # machine-readable report
node src/auto-search-cli.ts --out report.json
```

It fetches the configured Karlsruhe search pages (`src/core/housing-search-config.ts`:
WG-Gesucht rooms and Kleinanzeigen flats, Stadtkreis Karlsruhe only), applies the
hard filter and known-listing dedup from `applications.sqlite` and `ledger.sqlite`,
reads the live Freebuff catalog, probes available non-DeepSeek models through the
real lifecycle socket (tmux PTY, Esc on `purchase_in_use`, never Enter), fetches
each new listing's full text, and runs the model filter with the selected models.
Each filter session receives its task and criteria in an `AGENTS.md` file in its
work directory, and the housing offer text is sent directly as the prompt. Each
model writes `output.json`; a candidate is `passed` only when every selected
model passes it unflagged. Everything else is flagged with reasons for review.

The filter now runs as a bounded **session pool + durable offer queue**
(`src/core/model-session-pool.ts`, `src/core/offer-queue.ts`,
`src/core/model-filter-coordinator.ts`). One session is opened per selected
model (2–4 seats, one session per model, DeepSeek excluded), each offer is
sent to one model per prompt, and an offer is decided only by two decisions
from two distinct model keys. Before every offer prompt the supervisor sends
`/new` to the leased seat and waits for the Freebuff lifecycle events
`session_started` (a new chat id) then `session_ready` for that id. `/new`
rotates the chat id and clears the messages only; the work dir and `AGENTS.md`
stay. After the new context is ready the stale `output.json` is deleted, and
the prompt plus `output.json` carry a `leaseId` and `sessionEpoch` fence that
must match. A seat that fails or reports `purchase_in_use` is recycled, the
model is excluded for that offer only, and a replacement model from the
remaining pool can take a seat. Each offer has a bounded attempt budget; when
it is spent the offer is `blocked` for agent review. A usage-policy block
halts the whole queue and closes all sessions. The SQLite queue
(`filter-queue.sqlite` in the housing state dir) keeps pending offers and
decisions; on start leased offers return to pending and stale `fbh-*` herdr
workspaces are closed before new panes open.
The search never drafts, sends, signs or modifies the ledger.

Live pieces: `src/core/freebuff-live-session.ts` (socket-first tmux launcher and
session helper), `src/core/freebuff-model-catalog.ts` (catalog availability),
`src/core/housing-live-search.ts` (end-to-end flow), `src/core/live-model-filter.ts`
(input/output validation and merge). Model tests never launch live sessions; they
inject fetchers or parse fixtures.

**Freebuff usage policy:** Freebuff refuses repeated identical automated prompts
as "Scripted or automated use" and records a daily strike. Run the live auto
search only when Michael asks, never in a loop or schedule for retries. If the
model turn ends with outcome `error`, read the pane: a usage-policy block must be
reported to Michael and all further live prompts stopped (the flow does not retry
after a detected policy block; do not reword prompts to evade it).
