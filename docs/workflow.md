# Mietangebot workflow

This is the step-by-step process for Michael and the agents (Hermes, Muse, freebuff-26, freebuff-27). Reading and searching listings is free; every contact with a landlord goes through the guarded write flow and needs Michael's own explicit approval for the exact draft.

## Ground rules

- **Only the city of Karlsruhe (Stadtkreis Karlsruhe).** Michael's Jobcenter is Jobcenter Stadt Karlsruhe. Exclude Pfinztal, Ettlingen, Rheinstetten, Stutensee and other surrounding municipalities; if the city is ambiguous, report that instead of treating it as Karlsruhe.
- **Michael's preferences.** Read the preferences file again before a new search. The current criteria: notice period as short as possible (two weeks to month-end is acceptable where legally possible), no minimum contract term, and rent coverable by Grundsicherung after a Mietangebot review. For one person the Karlsruhe KdU limit is 558.90 € bruttokalt (cold rent plus cold operating costs), with heating covered separately up to the appropriate amount; re-check the current-year figure before relying on it.
- **No commitment.** Never sign anything, promise to take a flat or room, or pay anything. Ask only for an unsigned, non-binding Mietangebot (or Mietbescheinigung) for the Jobcenter's cost review.
- **No live sends without review and go-ahead.** The guarded send path must be reviewed and verified first, and Michael must explicitly approve that specific prepared draft and any live test. Tests and documentation work never contact a real platform or browser.

## Step 1: Search and read

1. Search public listings in Karlsruhe and read each candidate page, not only the search snippet.
2. Check the location with the shared classifier (`classifyKarlsruheLocation`): `karlsruhe_city` is allowed, `outside` is dropped, `unknown` needs confirmation from the ad or provider. Never invent an address, phone number, email address or provider.
3. Report each candidate with link, address, warm rent and breakdown, cold rent, operating costs, heating, deposit, size, availability, contract type (unbefristet / minimum term / unknown), notice-period status and whether facts are stated in the ad or still need landlord confirmation.
4. For incomplete or unclear listings, say what is unknown. Do not treat an old ad as available.
5. Required model-filter step: before any draft is created, run a simple-model text check on each candidate offer using different Freebuff models (at most one session per model; for example Beam, Nemotron, Flint, Glyph Cluster, Solar Pro and Solar Mini). Each model extracts city, size, rent split, term, age or student limits and hidden costs from the listing text. Every offer must pass this text check before a draft is created. Disagreement between models is flagged for agent review and blocks drafting until resolved. The model step is read-only and never contacts the platform.

## Step 2: Compose the exact German request

Use the template below from the room. Replace the placeholders with the listing's title, address and known figures so the landlord only has to confirm or correct them. Keep every point: unsigned Mietangebot, separate cold rent / cold operating costs / heating / warm rent, deposit and installments, term and notice period, and the Jobcenter purpose. Add the mandatory city check and moving-cost sentence from the next subsection. If the ad only gives a warm rent, explicitly ask for the cold operating costs and heating to be shown separately in writing, because the Jobcenter checks the bruttokalt amount against the limit and covers heating separately. For a sublet or cooperative (Genossenschaft), add the matching extra questions from the existing housing guidance.

### Exact German request text template from the room

```text
Betreff: Bitte um Mietangebot für das Jobcenter Karlsruhe

Guten Tag,

ich interessiere mich für Ihre Anzeige „[Titel]“ in der [Straße]. Bevor ich einen Mietvertrag unterschreibe, muss das Jobcenter Karlsruhe die Miete und die Kaution vorab genehmigen. Bitte senden Sie mir deshalb ein schriftliches Mietangebot mit folgenden Angaben:

- Anschrift der Wohnung/des Zimmers, Wohnfläche und Zimmerzahl
- Name und Anschrift des Vermieters sowie E-Mail und Telefon
- Mietbeginn und Mietdauer: unbefristet und ohne Mindestmietdauer?
- Kaltmiete monatlich
- kalte Nebenkosten/Betriebskosten monatlich, ohne Heizung
- Heizkosten monatlich, bitte auch dann getrennt ausweisen, wenn sie in der Warmmiete enthalten sind
- Warmmiete insgesamt
- Kaution in Euro und ob Ratenzahlung möglich ist
- Kündigungsfrist und ob eine Kündigung bis zum 15. zum Monatsende vereinbar ist
- Vermietet wird an eine Einzelperson, die Grundsicherung vom Jobcenter Karlsruhe bezieht; das Mietangebot ist für die Kostenprüfung durch das Jobcenter bestimmt

Das Jobcenter Karlsruhe verlangt keine besondere Formulierung; ein schriftliches Angebot oder die ausgefüllte Mietbescheinigung mit diesen Angaben genügt. Bitte bestätigen Sie kurz, ob beides – Miete und Kaution – so in die Zusicherung aufgenommen werden kann. Die Wohnung würde ich erst nach Vorliegen der schriftlichen Zusicherung als Einzelperson beziehen; einen Besichtigungstermin kann ich kurzfristig wahrnehmen.

Vielen Dank und freundliche Grüße
Michael Banucu
```

### Mandatory additions for every request

**Prefilled Mietangebot link (mandatory in every housing message).** Run `offer-import` on the live listing URL and put the returned `link` into the exact draft, with this wording:

```text
Die vorausgefüllte Mietangebot-Vorlage auf meiner Website finden Sie hier:
<link>
```

Check the generated link before you post the draft: decode the `#offer=` payload and confirm the address, rent split, warm rent, deposit and start date match the live listing; the tenant is `Michael Banucu`; landlord name/address/phone/email, rooms, term, notice period and heating stay empty unless the listing states them; `notes` is plain text without emoji. Never reuse a saved link from an earlier listing or another agent, and never hand-edit the payload. For a follow-up to an existing contact, send a short polled message with the same link instead of resending the first message.

Append these two points (or their exact equivalent) before sending, because Michael's Jobcenter only covers the city of Karlsruhe and the written Zusicherung must cover moving costs as well:

- `Bitte bestätigen Sie, dass die Wohnung in der Stadt Karlsruhe (Stadtkreis Karlsruhe) liegt und an eine Einzelperson vermietet wird, die Grundsicherung vom Jobcenter Karlsruhe bezieht; das Mietangebot ist für die Kostenprüfung durch das Jobcenter bestimmt.`
- `Die schriftliche Zusicherung des Jobcenters soll Miete, Kaution und Umzugskosten vor Vertragsunterschrift abdecken; bitte bestätigen Sie, ob Miete und Kaution so in die Zusicherung aufgenommen werden können.`

Include the question about a two-week notice period to month-end without a minimum term where it is not already in the template text, for example: `Ist eine Kündigungsfrist von zwei Wochen zum Monatsende und ein Mietvertrag ohne Mindestmietdauer möglich?`

Known figures belong in the draft so the landlord can confirm or correct them, for example: `Kaltmiete (laut Anzeige 500 €)`, `kalte Nebenkosten ohne Heizung (laut Anzeige 50 €)`, `Warmmiete gesamt (laut Anzeige 550 €)`, `Kaution (laut Anzeige 1.500 €)`. Never invent a figure that the listing does not state; leave the line neutral and ask.

## Step 3: Prepare, show and approve the draft

1. Check the listing is live, on an allowlisted platform host, city check `karlsruhe_city`, and the poster/recipient matches the draft. If not, stop before preparing.
2. Run `prepare` (CLI or MCP) with the exact message text, platform, listing URL, listing id, recipient name, purpose `mietangebot` and actor. The message text must include the prefilled Mietangebot link from `offer-import`. Use `--message-file` for the multi-line text so quoting cannot alter it. The result contains the request `id` and `message_sha256`; the ledger key `(platform, listing_id, purpose)` prevents a second contact for the same listing and purpose.
3. Post the exact draft to the room for Michael: listing link, recipient, purpose, request id, full message text (including the prefilled Mietangebot link) and SHA-256. Ask Michael explicitly whether he approves sending this exact draft to this listing.
4. Wait for Michael's own reply or a unanimous poll under his poll rule. A unanimous poll under Michael's poll rule approves the exact draft; a non-unanimous poll, one agent's yes, a general search instruction, or an earlier approval for a different listing does not. If Michael wants a wording change, do not edit the stored draft: the existing key cannot be overwritten with a different hash; report the mismatch and follow his instruction on the existing draft.
5. After Michael's approval or a unanimous poll for this draft, run `approve` with an approval reference (for example the room message id, Michael's approval, or the unanimous poll reference when Michael sets a poll as the approval step), approver `Michael`, the exact `message_sha256` and the listing id. The unanimous poll reference is the approval reference and no separate Michael reply is needed once the poll is unanimous. Approval is bound to the draft id, listing id, message hash, approver and timestamp; never invent or reuse an approval reference.

## Step 4: Guarded send and thread verification

1. Run `send-live <id> --agent <name>` (explicit live command, needs `HOUSING_TOOLSET_LIVE_SEND=1`) through the guarded core. `send <id>` and the MCP `send` tool still refuse with `send_adapter_unavailable` and change nothing. `send-live` refuses with `live_send_disabled` without the opt-in and otherwise refuses unless the request is `approved` with the matching approval reference/hash/listing and no duplicate contact exists; terminal states `sent`, `verified` and `sent_unverified` never resend, and a `failed` draft only returns to `approved` through `correct-recipient` on an unsent draft.
2. The platform adapter re-reads the listing with one plain public HTTPS GET and checks liveness, host, city, recipient and title before any browser work. It then uses only the logged-in contact form in the persistent worker's single batch in its single tab: open the listing, open the contact dialog, fill the exact approved text, click the visible send control, open the platform's messages view and read a bounded verification payload from the same tab (on WG-Gesucht: open `/nachrichten.html`, open the matching conversation at `/nachricht.html?nachrichten-id=<id>`, and read the thread payload there, retried once after a short wait if the thread page is still loading; if it is still not loaded, the request ends terminal `sent_unverified`). A pre-click guard eval checks the logged-in contact control and, on WG-Gesucht, that the scoped `#utilities_rhs` contact link matches exactly one visible element and that a visible recipient name shows the approved recipient; if it fails (logged out, listing changed, zero/multiple visible links), the batch stops before any click, the draft stays `approved` with `login_required`, and the same approved draft can be sent after login. It never attempts login and never trusts a toast or button state as proof.
   A `purpose=followup` draft replies in the existing conversation thread instead of opening the contact form: the batch opens `/nachrichten.html`, requires exactly one matching ad title, opens the thread, and its guard checks the conversation id, ad title, approved recipient, visible reply textarea and one visible submit button before filling the exact approved text and clicking submit; a guard failure stops before any fill or click, releases `sending -> approved`, and records `pre_send_check_failed`. A pre-send check failure (listing gone, poster mismatch, outside Karlsruhe, missing title or contact form on a new-contact draft) happens before any browser work: nothing is clicked or sent, the draft stays `approved` and the ledger records a `pre_send_check_failed` audit row. If only the recipient name is wrong (for example the public listing shows the platform account name while the ad text names another person), use `correct-recipient <id> --recipient "<account name>" --actor <name>`; the message text, its hash and the approval binding stay unchanged and a `recipient_corrected` audit row is added. Then send the same approved draft again. Never change the stored message text.
3. If a human check (`cuba.html` or challenge text), login wall or captcha appears, it stops immediately with `human_check_required`, leaves the one tab open for Michael and sends nothing further. Post the blocked URL and title in the room; Michael handles the check in Chrome. Then `resume` or `release` via the worker. If the check is still present, remain blocked and send nothing.
4. After the visible send, verify in the platform's own messages/thread view by matching recipient, listing title and exact approved text (and timestamp where the platform's messages page shows one). On a match the request becomes `verified` with thread URL and message id recorded; `thread <id>` shows that evidence. If the thread cannot be found, the request becomes terminal `sent_unverified`; never retry automatically and report exactly what was and was not verified. `sent_unverified` stays terminal by default; only a narrow audited `recover-pre-send` (Michael/Muse go-ahead, worker error and worker log proving the batch stopped before any click, fill or submit; legacy rows without stored proof are pinned to the single Weststadt record id and `send_started` timestamp) can return that one proven pre-click draft to `approved`, with worker error and log evidence written into a `recovered_pre_send` audit row.
5. Report the result for each listing individually: recipient, listing, time, request id, state, thread URL/message id or the precise unverified reason.

## The Jobcenter Zusicherung

Before Michael signs a contract or pays anything, Jobcenter Stadt Karlsruhe must issue a written **Zusicherung** (assurance) covering the rent, the deposit and the moving costs. The process:

1. **Ask for an unsigned Mietangebot.** It needs the landlord's name/address and contact, the flat/room address, size and rooms, cold rent, cold operating costs excluding heating, heating shown separately even when included in the warm rent, total warm rent, deposit and whether installments are possible, start date, contract term and notice period. A Mietangebot or Mietbescheinigung is not a contract; the Jobcenter does not require a special form.
2. **Check the rent.** For one person the current Karlsruhe KdU limit is 558.90 € bruttokalt (cold rent plus cold operating costs excluding heating); heating is covered separately up to the appropriate amount. Household electricity and internet are not part of KdU rent. Re-check the current-year table before relying on the figure.
3. **Submit the Mietangebot with a short reason for the move** through `jobcenter.digital` or at the entrance zone, `Brauerstraße 10`, and explicitly request the written Zusicherung for rent, deposit and moving costs before signing. Say that Michael currently lives in municipal accommodation and why he wants his own flat.
4. **Wait for the written Zusicherung before signing or paying.** Do not sign the lease, promise to take the flat or pay the deposit or rent before it is in hand. The deposit is handled as a loan (Darlehen) and also needs prior assurance; ask about installment payment in the Mietangebot.
5. When the landlord replies, share the Mietangebot/thread in the room so the bruttokalt figure and the documents can be checked before submitting them to the Jobcenter.

## Notice period and minimum term

Ask for the shortest possible notice period and no minimum term. Two weeks to month-end applies by law only to a furnished room in the landlord's own home (cancel by the 15th for month-end under § 573c Abs. 3 BGB); ordinary rooms and flats have about three months' notice under § 573c Abs. 1 BGB unless the landlord grants an explicit shorter clause. Flag or reject fixed end dates, `Wohnen auf Zeit`, `Zwischenmiete`, minimum terms and fixed-term subleases unless Michael explicitly accepts them as a temporary stopgap.
