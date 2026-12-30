# Kleinanzeigen fixtures

These fixtures come from public pages saved on 2026-12-30 (no login, no cookies):

- `search-ka.html` — public search page `https://www.kleinanzeigen.de/s-wohnung-mieten/karlsruhe/c203l9186`
- `listing.html` — public listing page for ad `3607062728` (Bachstraße 33, Karlsruhe-Mühlburg)

Both files were reduced to the markup the read-only parser needs:

- Search: the 27 `<article data-adid=... data-href=...>` cards with their JSON-LD, plus the next-page link. Two ads appear twice in the saved page (top placement and list), so the 27 cards have 25 unique ad ids.
- Listing: the page title, the main JSON-LD, the poster card, the contact form markup, the `_csrf` / `_csrf_header` meta tags, and an `isLoggedIn` state line.

Synthetic and sanitized test data for the guarded send (issue 4):

- The send tests build a logged-in variant of `listing.html` in memory (replacing the login state and the redacted CSRF placeholder with a test sentinel).
- `messages-logged-in.html` — sanitized fixture for the real logged-in messages page checked read-only on 2026-12-30. It contains the conversation list (`article.ConversationListItem`), selected conversation wrapper (`div[data-testid="conversation-wrapper"]`), header ad title, `ul.MessageList` entries with UUID-style `data-testid` values, one `INBOUND` bubble and two `OUTBOUND` bubbles (only the last one equals the approved test message). The account label is replaced with `[REDACTED]`; no real account email, conversation id, cookie, token or CSRF value is included.
- The tests also generate small variations of that structure in memory (wrong recipient, wrong title, incoming-only message, changed text, missing wrapper).

Sanitization before commit:

- The `_csrf` meta value was replaced with `REDACTED-CSRF-TOKEN`.
- All inline scripts, styles, tracking, and unrelated markup were removed.
- No cookies, session ids, emails, phone numbers or account data are included.
