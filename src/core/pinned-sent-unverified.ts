// One-off, verification-only correction for the Weststadt record whose send
// succeeded but whose ledger entry became terminal `sent_unverified` because
// the post-send thread-verification eval failed after the submit click.
//
// The global transition table is intentionally unchanged: `sent_unverified`
// remains terminal for every record. The CLI-only `confirm-sent-unverified`
// command accepts only this request, this send attempt and this thread proof.
// It never opens a browser and never sends a message.

export const PINNED_SENT_UNVERIFIED_CONFIRMATION = {
	requestId: 'de3a3366-0ef1-4851-9987-d8cea39e5851',
	platform: 'wg-gesucht',
	sendStartedAt: '2026-12-30T10:39:58.056Z',
	conversationId: '660878034',
	platformMessageId: '1737487524',
	threadUrl: 'https://www.wg-gesucht.de/nachricht.html?nachrichten-id=660878034',
	messageSha256: '4379f93913ceac3e17f098f3364f3a7ea71222c8db05eaabddcf6c7784773fd0',
	recipientName: 'Jonas Huber',
	listingTitle: '12 m2 – Helles WG-Zimmer in der Weststadt | 3er-WG im Neustart | 350 €'
} as const;
