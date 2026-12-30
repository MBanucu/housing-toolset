# WG-Gesucht fixtures

These fixtures are reduced copies of public pages saved on 2026-12-30 (no login, no cookies):

- `search-karlsruhe.html` — public search page `https://www.wg-gesucht.de/wg-zimmer-in-Karlsruhe.68.0.1.0.html` with the 20 `wgg-list-card offer_list_item` cards on page 1.
- `listing-weststadt.html` — public listing page `https://www.wg-gesucht.de/wg-zimmer-in-Karlsruhe-Weststadt.14491385.html` (Moningerstr. 15, 76135 Karlsruhe Weststadt). The saved page showed the challenge `https://www.wg-gesucht.de/cuba.html?page=/wg-zimmer-in-Karlsruhe-Weststadt.14491385.html` in Chrome; the public HTML was fetched read-only for the parser fixture.
- `cuba.html` — synthetic human-check page with the known `cuba.html` path, title and German challenge text. It has no real captcha, token or session data.

Sanitization before commit:

- Search: only the cards with their title, price, size, location spans, availability badge, advertiser name and badge are kept; image sliders, favourite buttons, flatmate popovers, scripts, styles, tracking and navigation were removed.
- Listing: the title, canonical link, `Anzeigennummer`, key facts, costs rows, address, availability, WG details, object facts, the four description paragraphs and the contact/login markers (`logged_in = ''`, `auth_required` contact link, `Private:r Nutzer:in`) are kept. The poster name image URL (`t_ph.html`), avatar URLs, scripts other than `var logged_in = '';`, styles, ads, popovers and navigation were removed.
- No cookies, `PHPSESSID`, CSRF token values, session ids, emails or phone numbers are included.
- The empty `csrf_token` input and optional-sidebar markup from the saved page were not copied.

Contact page checked read-only on 2026-12-30: `contact-weststadt.html` is a sanitized, abridged copy of the logged-in contact page for listing 14491385. It carries `form#messenger_form`, the label for `message_input` ("Nachricht schreiben:"), `textarea#message_input` (`name=content`, `rows=20`, `maxlength=10000`), the "Vorlage einfügen" and "Anhang" buttons, a `type=submit` button "Senden", and the visible security-tips modal `#sec_advice` with `#sec_advice_submit_button`. The page title names the recipient "Jonas Huber". No account name or email, cookies, session ids, CSRF values or tokens are included.

The send selectors (`CONTACT_LINK_SELECTOR`, `MESSAGE_FIELD_SELECTOR`, `SUBMIT_BUTTON_SELECTOR`) match that checked contact markup; the listing fixture's "Nachricht senden" anchor matches `CONTACT_LINK_SELECTOR`. The messages-page parser in `src/platforms/wg-gesucht/messages.ts` still reads a synthetic structure (`li.message-thread[data-conversation-id][data-thread-url]`, `span.message-thread--poster`, `span.message-thread--ad-title`, `div.message-item[data-message-id][data-direction][data-sent-at]`). The real logged-in `/nachrichten.html` shows a conversation list (`div.panel-body[id^="conversation_"]` with `data-conversation_id` and `data-message_id`, `span.list_item_public_name`, `div.conversations_list_ad_title`, `div.latest_message`, `div.latest_message_timestamp_list`), but thread/message-bubble markup has not been observed yet. Verify it against a real thread view before live use.
