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
