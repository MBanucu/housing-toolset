// Narrow, one-off, verification-only corrections for sent_unverified records
// whose send reached the platform but whose post-send thread-verification eval
// failed. Each entry is pinned to one request, one send attempt and one thread
// proof. The global transition table stays unchanged: sent_unverified remains
// terminal for every other record. The CLI-only `confirm-sent-unverified`
// command accepts only these requests and only a matching thread proof.
//
// It never opens a browser and never sends a message.

export interface PinnedAuditTailEntry {
	event: string;
	previousState: string;
	newState: string;
}

export interface PinnedSentUnverifiedConfirmation {
	requestId: string;
	platform: 'wg-gesucht';
	sendStartedAt: string;
	conversationId: string;
	platformMessageId: string;
	threadUrl: string;
	messageSha256: string;
	recipientName: string;
	listingTitle: string;
	auditTail: readonly PinnedAuditTailEntry[];
}

export const PINNED_SENT_UNVERIFIED_CONFIRMATIONS: readonly PinnedSentUnverifiedConfirmation[] = [
	{
		requestId: 'de3a3366-0ef1-4851-9987-d8cea39e5851',
		platform: 'wg-gesucht',
		sendStartedAt: '2026-12-30T10:39:58.056Z',
		conversationId: '660878034',
		platformMessageId: '1737487524',
		threadUrl: 'https://www.wg-gesucht.de/nachricht.html?nachrichten-id=660878034',
		messageSha256: '4379f93913ceac3e17f098f3364f3a7ea71222c8db05eaabddcf6c7784773fd0',
		recipientName: 'Jonas Huber',
		listingTitle: '12 m2 – Helles WG-Zimmer in der Weststadt | 3er-WG im Neustart | 350 €',
		auditTail: [
			{ event: 'send_started', previousState: 'approved', newState: 'sending' },
			{ event: 'send_error', previousState: 'sending', newState: 'sending' },
			{ event: 'sent_unverified', previousState: 'sending', newState: 'sent_unverified' }
		]
	},
	{
		requestId: '352dc9f9-9e46-46d1-a34c-64203a8120fe',
		platform: 'wg-gesucht',
		sendStartedAt: '2026-12-30T12:19:24.097Z',
		conversationId: '660891334',
		platformMessageId: '1737529959',
		threadUrl: 'https://www.wg-gesucht.de/nachricht.html?nachrichten-id=660891334',
		messageSha256: '1c28e505584f85e3b763088b23637d6ecc7ef7eef4775ade762cb15d0d4863b0',
		recipientName: 'Judy P.',
		listingTitle: '1-Zimmer Wohnung ab Februar in Karlsruhe Neureut',
		auditTail: [
			{ event: 'send_started', previousState: 'approved', newState: 'sending' },
			{ event: 'send_clicked', previousState: 'sending', newState: 'sending' },
			{ event: 'sent_unverified', previousState: 'sending', newState: 'sent_unverified' }
		]
	},
	{
		requestId: 'f1e6c56f-0313-4ebe-8d34-a040bedf2ce8',
		platform: 'wg-gesucht',
		sendStartedAt: '2026-12-30T12:19:42.707Z',
		conversationId: '660891374',
		platformMessageId: '1737530129',
		threadUrl: 'https://www.wg-gesucht.de/nachricht.html?nachrichten-id=660891374',
		messageSha256: '2ce96e7f249107f0c3250ca6261db3615942121e24fae86894f407dee9281ca6',
		recipientName: 'Umut Yalcin',
		listingTitle: 'WG-Zimmer (teilmöbliert) in KA-Grünwinkel',
		auditTail: [
			{ event: 'send_started', previousState: 'approved', newState: 'sending' },
			{ event: 'send_clicked', previousState: 'sending', newState: 'sending' },
			{ event: 'sent_unverified', previousState: 'sending', newState: 'sent_unverified' }
		]
	},
	{
		requestId: 'e8ec87eb-f0b0-48ef-b071-f4d008fb124f',
		platform: 'wg-gesucht',
		sendStartedAt: '2026-12-30T12:21:20.553Z',
		conversationId: '660891544',
		platformMessageId: '1737530739',
		threadUrl: 'https://www.wg-gesucht.de/nachricht.html?nachrichten-id=660891544',
		messageSha256: '4fee448407ca192b97901bcb531510203a31b9ee0497f6d5b679aabd65b1a0cb',
		recipientName: 'David Wagner',
		listingTitle: 'Renoviertes 12 qm Zimmer in sympathischer 6 er WG',
		auditTail: [
			{ event: 'send_started', previousState: 'approved', newState: 'sending' },
			{ event: 'send_clicked', previousState: 'sending', newState: 'sending' },
			{ event: 'sent_unverified', previousState: 'sending', newState: 'sent_unverified' }
		]
	},
	{
		requestId: 'c4631d7e-c953-4ba1-956a-ce0eb7e87a53',
		platform: 'wg-gesucht',
		sendStartedAt: '2027-01-01T18:04:13.671Z',
		conversationId: '661117554',
		platformMessageId: '1738135989',
		threadUrl: 'https://www.wg-gesucht.de/nachricht.html?nachrichten-id=661117554',
		messageSha256: 'b4ac106f7ab984f236fa62e6bf52927828bcaf9fedbe76c15493895846450b69',
		recipientName: 'Mia Reinhard',
		listingTitle: 'WG Zimmer nähe KIT',
		auditTail: [
			{ event: 'send_started', previousState: 'approved', newState: 'sending' },
			{ event: 'send_clicked', previousState: 'sending', newState: 'sending' },
			{ event: 'sent_unverified', previousState: 'sending', newState: 'sent_unverified' }
		]
	}
] as const;

// Backward-compatible alias for the original Weststadt pin.
export const PINNED_SENT_UNVERIFIED_CONFIRMATION = PINNED_SENT_UNVERIFIED_CONFIRMATIONS[0];

export function findPinnedSentUnverifiedConfirmation(id: string): PinnedSentUnverifiedConfirmation | undefined {
	return PINNED_SENT_UNVERIFIED_CONFIRMATIONS.find((pin) => pin.requestId === id.trim());
}