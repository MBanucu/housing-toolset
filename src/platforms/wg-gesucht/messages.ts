// Post-send verification parser for the WG-Gesucht messages page
// (`https://www.wg-gesucht.de/nachrichten.html`).
//
// The real page markup for a logged-in account has not been fully observed
// yet: on 2026-12-30 the logged-in `/nachrichten.html` was checked read-only
// and showed only the conversation list. Thread/message-bubble markup was not
// seen. This parser still reads the synthetic structure documented in
// `fixtures/wg-gesucht/README.md` and must be checked against a real logged-in
// thread view before live sending is enabled. It never reads tokens, cookies or
// account data; it only matches the recipient, the ad title, the exact
// approved message text and a timestamp.

import { decodeEntities, parseAttribute } from '../../shared/html.ts';

export interface MessagesVerificationInput {
	recipientName: string;
	listingTitle: string;
	messageText: string;
}

export interface MessagesVerificationResult {
	found: boolean;
	threadUrl: string | null;
	conversationId: string | null;
	messageId: string | null;
	messageTimestamp: string | null;
	reason: string | null;
}

const ALLOWED_THREAD_HOSTS = new Set(['wg-gesucht.de', 'www.wg-gesucht.de', 'm.wg-gesucht.de']);
const MESSAGES_PATH = '/nachrichten.html';

function normalizeSpace(value: string): string {
	return value.replace(/\s+/g, ' ').trim();
}

function normalizeName(value: string): string {
	return normalizeSpace(value).toLowerCase();
}

function messageHtmlToText(html: string): string {
	const withBreaks = html
		.replace(/<time\b[\s\S]*?<\/time>/gi, '')
		.replace(/<br\s*\/?>/gi, '\n')
		.replace(/<\/(p|div)>/gi, '\n')
		.replace(/<[^>]*>/g, '');
	return decodeEntities(withBreaks).replace(/\r\n/g, '\n').replace(/[ \t]+\n/g, '\n').trim();
}

function isValidThreadUrl(url: string): boolean {
	try {
		const parsed = new URL(url);
		return (
			(parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
			ALLOWED_THREAD_HOSTS.has(parsed.hostname.toLowerCase()) &&
			parsed.pathname === MESSAGES_PATH
		);
	} catch {
		return false;
	}
}

function resolveThreadUrl(raw: string | null, conversationId: string | null): string | null {
	if (raw) {
		let absolute: string;
		try {
			absolute = new URL(raw, 'https://www.wg-gesucht.de').toString();
		} catch {
			return null;
		}
		if (isValidThreadUrl(absolute)) return absolute;
	}
	if (conversationId && /^[A-Za-z0-9_-]{1,100}$/.test(conversationId)) {
		const url = `https://www.wg-gesucht.de${MESSAGES_PATH}?conversationId=${encodeURIComponent(conversationId)}`;
		return isValidThreadUrl(url) ? url : null;
	}
	return null;
}

function extractTimestamp(attrs: string, body: string): string | null {
	const raw =
		parseAttribute(attrs, 'data-sent-at') ??
		(() => {
			const timeTag = body.match(/<time\b[^>]*>/i)?.[0] ?? null;
			return timeTag ? parseAttribute(timeTag, 'datetime') : null;
		})();
	if (!raw) return null;
	const trimmed = raw.trim();
	if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:?\d{2})$/.test(trimmed)) {
		return null;
	}
	const parsed = Date.parse(trimmed);
	return Number.isNaN(parsed) ? null : trimmed;
}

/** Parse one messages-page HTML snapshot and look for the approved thread. */
export function verifyMessageInThreads(
	html: string,
	input: MessagesVerificationInput
): MessagesVerificationResult {
	const missing = (reason: string): MessagesVerificationResult => ({
		found: false,
		threadUrl: null,
		conversationId: null,
		messageId: null,
		messageTimestamp: null,
		reason
	});

	if (typeof html !== 'string' || html.trim() === '') return missing('empty_page');
	if (!/Nachrichten|message-thread/i.test(html)) return missing('not_a_messages_page');

	const wantedMessage = input.messageText.replace(/\r\n/g, '\n').trim();
	const wantedRecipient = normalizeName(input.recipientName);
	const wantedTitle = normalizeSpace(input.listingTitle);
	if (!wantedMessage || !wantedRecipient || !wantedTitle) return missing('incomplete_draft');

	const threadRe = /<li\b([^>]*\bclass="[^"]*\bmessage-thread\b[^"]*"[^>]*)>([\s\S]*?)<\/li>/gi;
	let thread: RegExpExecArray | null;
	let sawRecipient = false;
	let sawTitle = false;
	let sawMessage = false;
	let sawTimestamp = false;

	while ((thread = threadRe.exec(html)) !== null) {
		const attrs = `<li ${thread[1]}>`;
		const body = thread[2];
		const conversationId = parseAttribute(attrs, 'data-conversation-id');
		const threadUrl = resolveThreadUrl(parseAttribute(attrs, 'data-thread-url'), conversationId);
		if (!threadUrl) continue;

		const posterMatch = body.match(/<span\b[^>]*\bclass="[^"]*\bmessage-thread--poster\b[^"]*"[^>]*>([\s\S]*?)<\/span>/i);
		const titleMatch = body.match(/<span\b[^>]*\bclass="[^"]*\bmessage-thread--ad-title\b[^"]*"[^>]*>([\s\S]*?)<\/span>/i);
		const poster = posterMatch ? normalizeName(decodeEntities(posterMatch[1].replace(/<[^>]*>/g, ''))) : '';
		const title = titleMatch ? normalizeSpace(decodeEntities(titleMatch[1].replace(/<[^>]*>/g, ''))) : '';

		if (poster !== wantedRecipient) continue;
		sawRecipient = true;
		if (title !== wantedTitle) continue;
		sawTitle = true;

		const messageRe = /<div\b([^>]*\bclass="[^"]*\bmessage-item\b[^"]*"[^>]*)>([\s\S]*?)<\/div>/gi;
		let message: RegExpExecArray | null;
		while ((message = messageRe.exec(body)) !== null) {
			const messageAttrs = `<div ${message[1]}>`;
			if (parseAttribute(messageAttrs, 'data-direction') === 'incoming') continue;
			const text = messageHtmlToText(message[2]);
			if (text !== wantedMessage) continue;
			sawMessage = true;
			const timestamp = extractTimestamp(messageAttrs, message[2]);
			if (!timestamp) continue;
			sawTimestamp = true;
			return {
				found: true,
				threadUrl,
				conversationId: conversationId && /^[A-Za-z0-9_-]{1,100}$/.test(conversationId) ? conversationId : null,
				messageId: (() => {
					const id = parseAttribute(messageAttrs, 'data-message-id');
					return id && /^[A-Za-z0-9_-]{1,100}$/.test(id) ? id : null;
				})(),
				messageTimestamp: timestamp,
				reason: null
			};
		}
	}

	if (!sawRecipient) return missing('recipient_not_found');
	if (!sawTitle) return missing('listing_title_not_found');
	if (!sawMessage) return missing('message_text_not_found');
	if (!sawTimestamp) return missing('message_timestamp_missing');
	return missing('thread_not_found');
}
