// Post-send verification parser for a WG-Gesucht conversation thread page
// (`https://www.wg-gesucht.de/nachricht.html?nachrichten-id=<conversationId>`).
//
// Markup checked read-only against the logged-in account on 2026-12-30:
// - `div#messages_container` holds one `div.last_message_selector` per message.
//   Each contains `div#last_message_id_<id>.message`; our own messages also
//   carry the class `my_message`, incoming messages do not.
// - Message text: `div.message_content.message_text`.
// - Timestamp text: `div#message_timestamp.latest_message_timestamp` (our own
//   messages wrap it in `span.latest_my_message_timestamp`).
// - Ad card: `div.conversation_ad_card` with `span.conversation_ad_card_title`.
//   Its text carries the ad title and the contact name; the parser requires
//   the approved recipient there.
// - Hidden `input#conversation_id` carries the conversation id.
// The conversation list page (`/nachrichten.html`) shows only the list, not
// the message bubbles; verification needs the thread page. The parser never
// reads tokens, cookies or account data; it only matches the recipient, the ad
// title, the exact approved outbound message text and its timestamp.
//
// The live send path reads a bounded structured payload from the thread page
// with one `eval` in the same worker batch (the Browser MCP `eval` output is
// capped at 10,000 characters, so raw thread HTML is not usable).
// `parseThreadVerificationPayload` decodes that payload and
// `verifyThreadPayload` applies the same checks as the HTML parser.

import { createHash } from 'node:crypto';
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
const THREAD_PATH = '/nachricht.html';
const ID_PATTERN = /^\d{1,20}$/;

function normalizeSpace(value: string): string {
	return value.replace(/\s+/g, ' ').trim();
}

function normalizeName(value: string): string {
	return normalizeSpace(value).toLowerCase();
}

function stripTags(html: string): string {
	return decodeEntities(
		html
			.replace(/<br\s*\/?>/gi, '\n')
			.replace(/<\/(p|div|li|blockquote|h[1-6])>/gi, '\n')
			.replace(/<[^>]*>/g, ' ')
	).replace(/\u00a0/g, ' ');
}

function messageHtmlToText(html: string): string {
	const withBreaks = html
		.replace(/<br\s*\/?>/gi, '\n')
		.replace(/<\/(p|div|li|blockquote)>/gi, '\n')
		.replace(/<[^>]*>/g, '');
	return decodeEntities(withBreaks)
		.replace(/\u00a0/g, ' ')
		.replace(/\r\n/g, '\n')
		.split('\n')
		.map((line) => line.replace(/[ \t]+$/g, ''))
		.join('\n')
		.trim();
}

/**
 * Given the index of an opening `<div ...>` tag, return the inner HTML up to
 * its matching closing `</div>`, balancing nested divs. Saved pages and test
 * fixtures are well-formed HTML, so a small scanner is enough.
 */
function extractDiv(html: string, startIndex: number): string | null {
	const tagRe = /<div\b[^>]*>|<\/div>/gi;
	tagRe.lastIndex = startIndex;
	const open = tagRe.exec(html);
	if (!open || open.index !== startIndex) return null;
	if (/\/>\s*$/.test(open[0])) return '';
	const innerStart = open.index + open[0].length;
	let depth = 1;
	let match: RegExpExecArray | null;
	while ((match = tagRe.exec(html)) !== null) {
		if (/^<\/div/i.test(match[0])) {
			depth -= 1;
			if (depth === 0) return html.slice(innerStart, match.index);
		} else if (!/\/>\s*$/.test(match[0])) {
			depth += 1;
		}
	}
	return null;
}

function isValidThreadUrl(url: string): boolean {
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
		if (!ALLOWED_THREAD_HOSTS.has(parsed.hostname.toLowerCase())) return false;
		if (parsed.pathname !== THREAD_PATH) return false;
		const id = parsed.searchParams.get('nachrichten-id');
		return !!id && ID_PATTERN.test(id);
	} catch {
		return false;
	}
}

function buildThreadUrl(conversationId: string | null): string | null {
	if (!conversationId || !ID_PATTERN.test(conversationId)) return null;
	const url = `https://www.wg-gesucht.de${THREAD_PATH}?nachrichten-id=${encodeURIComponent(conversationId)}`;
	return isValidThreadUrl(url) ? url : null;
}

export function validTimestamp(text: string): boolean {
	const trimmed = text.trim();
	if (!trimmed || trimmed.length > 60) return false;
	// WG-Gesucht shows absolute dates/times for older messages and a German
	// relative label for recent ones ("vor 4 Minuten", "gestern", "gerade eben").
	if (/(\d{1,2}\.\d{1,2}\.\d{2,4}|\d{1,2}:\d{2})/.test(trimmed)) return true;
	return (
		/^vor\s+(?:\d+|ein(?:e|er|em|en|es)?)\s+(?:Sekunden?|Minuten?|Stunden?|Tagen?|Wochen?|Monaten?|Jahren?)$/i.test(
			trimmed
		) || /^(?:gerade\s+)?eben$|^(?:heute|gestern|vorgestern)$/i.test(trimmed)
	);
}

export function normalizeMessageText(value: string): string {
	return value
		.replace(/\u00a0/g, ' ')
		.replace(/\r\n/g, '\n')
		.split('\n')
		.map((line) => line.replace(/[ \t]+$/g, ''))
		.join('\n')
		.trim();
}

/** SHA-256 of the normalized outbound text; matches the browser eval's WebCrypto digest. */
export function messageTextSha256(value: string): string {
	return createHash('sha256').update(normalizeMessageText(value), 'utf8').digest('hex');
}

function matchesTitle(titleText: string, wantedTitle: string): boolean {
	const normalized = normalizeSpace(titleText);
	return (
		!!normalized &&
		(normalized === wantedTitle || normalized.includes(wantedTitle) || wantedTitle.includes(normalized))
	);
}

export interface ThreadVerificationMessage {
	id: string | null;
	text: string;
	timestamp: string;
	/** SHA-256 of the full normalized message text, when the browser eval returned it. */
	textSha256?: string | null;
	/** Full normalized message length in UTF-16 code units, when returned. */
	textLength?: number | null;
}

export interface ThreadVerificationPayload {
	conversationId: string;
	title: string;
	adCardText: string;
	messages: ThreadVerificationMessage[];
}

function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
	try {
		return { ok: true, value: JSON.parse(text) };
	} catch {
		return { ok: false };
	}
}

/**
 * Parse the bounded JSON payload returned by the thread verification eval.
 * The real worker prefixes each eval output with a `✓ eval ...` trace line,
 * while the plain daemon output and the fake server start with the payload.
 * The daemon prints `compactJson(result)`, so the payload is a JSON object
 * string (or, if the eval returned a string, a JSON-encoded string that
 * decodes to the object). A truncated or malformed payload returns null and
 * the send ends terminal `sent_unverified`.
 */
export function parseThreadVerificationPayload(raw: unknown): ThreadVerificationPayload | null {
	if (typeof raw !== 'string') return null;
	const trimmed = raw.trim();
	if (trimmed === '') return null;
	let parsed = parseJson(trimmed);
	if (!parsed.ok) {
		const lines = trimmed
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter((line) => line !== '');
		const lastLine = lines.at(-1);
		if (!lastLine) return null;
		parsed = parseJson(lastLine);
		if (!parsed.ok) return null;
	}
	let value: unknown = parsed.value;
	if (typeof value === 'string') {
		const second = parseJson(value.trim());
		if (!second.ok) return null;
		value = second.value;
	}
	if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
	const record = value as Record<string, unknown>;
	const conversationId = typeof record.conversationId === 'string' ? record.conversationId.trim() : '';
	const title = typeof record.title === 'string' ? record.title : '';
	const adCardText = typeof record.adCardText === 'string' ? record.adCardText : '';
	const messagesRaw = Array.isArray(record.messages) ? record.messages : [];
	const messages: ThreadVerificationMessage[] = [];
	for (const entry of messagesRaw) {
		if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
		const message = entry as Record<string, unknown>;
		if (typeof message.text !== 'string') continue;
		const id = typeof message.id === 'string' && ID_PATTERN.test(message.id) ? message.id : null;
		const timestamp = typeof message.timestamp === 'string' ? message.timestamp : '';
		const hash = typeof message.textSha256 === 'string' ? message.textSha256.trim().toLowerCase() : null;
		const textSha256 = hash && /^[0-9a-f]{64}$/.test(hash) ? hash : null;
		const length =
			typeof message.textLength === 'number' && Number.isInteger(message.textLength) && message.textLength >= 0
				? message.textLength
				: null;
		messages.push({ id, text: message.text, timestamp, textSha256, textLength: length });
	}
	return { conversationId, title, adCardText, messages };
}

/** Verify the bounded thread payload from the same-tab eval against the approved draft. */
export function verifyThreadPayload(
	payload: ThreadVerificationPayload,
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

	const wantedMessage = normalizeMessageText(input.messageText);
	const wantedMessageHash = messageTextSha256(input.messageText);
	const wantedRecipient = normalizeName(input.recipientName);
	const wantedTitle = normalizeSpace(input.listingTitle);
	if (!wantedMessage || !wantedRecipient || !wantedTitle) return missing('incomplete_draft');
	if (!payload.title && !payload.adCardText && payload.messages.length === 0) {
		return missing('empty_page');
	}

	const threadUrl = buildThreadUrl(payload.conversationId);
	if (!threadUrl) return missing('conversation_id_missing');
	if (!matchesTitle(payload.title, wantedTitle)) return missing('listing_title_not_found');
	if (!payload.adCardText || !normalizeName(payload.adCardText).includes(wantedRecipient)) {
		return missing('recipient_not_found');
	}

	let sawMessage = false;
	let sawTimestamp = false;
	for (const message of payload.messages) {
		// Prefer the full-text SHA-256 when present so messages longer than the
		// preview cap (up to the ledger limit) still verify exactly. Payloads
		// without a hash (older proofs and the HTML parser) use exact text.
		const hasHash = typeof message.textSha256 === 'string' && message.textSha256.length > 0;
		const hashMatches =
			hasHash &&
			message.textSha256 === wantedMessageHash &&
			(message.textLength === undefined || message.textLength === null || message.textLength === wantedMessage.length);
		const textMatches = !hasHash && normalizeMessageText(message.text) === wantedMessage;
		if (!hashMatches && !textMatches) continue;
		sawMessage = true;
		const timestamp = normalizeSpace(message.timestamp);
		if (!validTimestamp(timestamp)) continue;
		sawTimestamp = true;
		return {
			found: true,
			threadUrl,
			conversationId: payload.conversationId,
			messageId: message.id,
			messageTimestamp: timestamp,
			reason: null
		};
	}

	if (!sawMessage) return missing('message_text_not_found');
	if (!sawTimestamp) return missing('message_timestamp_missing');
	return missing('thread_not_found');
}

/** Parse one WG-Gesucht thread-page HTML snapshot and look for the approved message. */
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
	if (!/messages_container|message_text|Nachrichten/i.test(html)) return missing('not_a_messages_page');

	const wantedMessage = normalizeMessageText(input.messageText);
	const wantedRecipient = normalizeName(input.recipientName);
	const wantedTitle = normalizeSpace(input.listingTitle);
	if (!wantedMessage || !wantedRecipient || !wantedTitle) return missing('incomplete_draft');

	// Conversation id from the hidden input in the reply form.
	const convInput = /<input\b[^>]*\bid="conversation_id"[^>]*>/i.exec(html);
	const conversationId = convInput ? parseAttribute(convInput[0], 'value') : null;
	const threadUrl = buildThreadUrl(conversationId);
	if (!threadUrl) return missing('conversation_id_missing');

	// Ad card: header title and contact identity.
	const adCardOpen = /<div\b[^>]*\bclass="[^"]*\bconversation_ad_card\b[^"]*"[^>]*>/i.exec(html);
	const adCard = adCardOpen ? extractDiv(html, adCardOpen.index) : null;
	if (adCard === null) return missing('listing_title_not_found');
	const adCardText = normalizeSpace(stripTags(adCard));
	const titleMatch = /<span\b[^>]*\bclass="[^"]*\bconversation_ad_card_title\b[^"]*"[^>]*>([\s\S]*?)<\/span>/i.exec(adCard);
	const titleText = titleMatch ? normalizeSpace(stripTags(titleMatch[1])) : '';
	if (!matchesTitle(titleText, wantedTitle)) return missing('listing_title_not_found');
	if (!normalizeName(adCardText).includes(wantedRecipient)) return missing('recipient_not_found');

	// Messages inside div#messages_container.
	const messagesOpen = /<div\b[^>]*\bid="messages_container"[^>]*>/i.exec(html);
	if (!messagesOpen) return missing('thread_not_found');
	const messagesHtml = extractDiv(html, messagesOpen.index);
	if (messagesHtml === null) return missing('not_a_messages_page');

	const blocks = messagesHtml
		.split(/(?=<div\b[^>]*\bclass="[^"]*\blast_message_selector\b)/i)
		.filter((block) => /last_message_id_\d+/.test(block));

	let sawMessage = false;
	let sawTimestamp = false;

	for (const block of blocks) {
		const messageOpen = /<div\b([^>]*\bid="last_message_id_(\d+)"[^>]*)>/i.exec(block);
		if (!messageOpen) continue;
		const messageAttrs = parseAttribute(`<div ${messageOpen[1]}>`, 'class') ?? '';
		if (!/\bmessage\b/.test(messageAttrs)) continue;
		// Incoming messages have no my_message class; only our own messages count.
		if (!/\bmy_message\b/.test(messageAttrs)) continue;

		const messageHtml = extractDiv(block, messageOpen.index);
		if (messageHtml === null) continue;
		const textOpen = /<div\b[^>]*\bclass="[^"]*\bmessage_text\b[^"]*"[^>]*>/i.exec(messageHtml);
		if (!textOpen) continue;
		const textHtml = extractDiv(messageHtml, textOpen.index);
		if (textHtml === null) continue;
		const text = messageHtmlToText(textHtml);
		if (text !== wantedMessage) continue;
		sawMessage = true;

		const timestampMatch = /<div\b[^>]*\bid="message_timestamp"[^>]*>([\s\S]*?)<\/div>/i.exec(block);
		const timestampText = timestampMatch ? normalizeSpace(stripTags(timestampMatch[1])) : '';
		if (!validTimestamp(timestampText)) continue;
		sawTimestamp = true;

		return {
			found: true,
			threadUrl,
			conversationId,
			messageId: ID_PATTERN.test(messageOpen[2]) ? messageOpen[2] : null,
			messageTimestamp: timestampText,
			reason: null
		};
	}

	if (!sawMessage) return missing('message_text_not_found');
	if (!sawTimestamp) return missing('message_timestamp_missing');
	return missing('thread_not_found');
}
