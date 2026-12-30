# Kleinanzeigen fixtures

These fixtures come from public pages saved on 2026-12-30 (no login, no cookies):

- `search-ka.html` — public search page `https://www.kleinanzeigen.de/s-wohnung-mieten/karlsruhe/c203l9186`
- `listing.html` — public listing page for ad `3607062728` (Bachstraße 33, Karlsruhe-Mühlburg)

Both files were reduced to the markup the read-only parser needs:

- Search: the 27 `<article data-adid=... data-href=...>` cards with their JSON-LD, plus the next-page link. Two ads appear twice in the saved page (top placement and list), so the 27 cards have 25 unique ad ids.
- Listing: the page title, the main JSON-LD, the poster card, the contact form markup, the `_csrf` / `_csrf_header` meta tags, and an `isLoggedIn` state line.

Sanitization before commit:

- The `_csrf` meta value was replaced with `REDACTED-CSRF-TOKEN`.
- All inline scripts, styles, tracking, and unrelated markup were removed.
- No cookies, session ids, emails, phone numbers or account data are included.
