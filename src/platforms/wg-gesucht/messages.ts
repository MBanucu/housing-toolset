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

function validTimestamp(text: string): boolean {
	const trimmed = text.trim();
	if (!trimmed || trimmed.length > 60) return false;
	return /(\d{1,2}\.\d{1,2}\.\d{2,4}|\d{1,2}:\d{2})/.test(trimmed);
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

	const wantedMessage = input.messageText
		.replace(/\r\n/g, '\n')
		.split('\n')
		.map((line) => line.replace(/[ \t]+$/g, ''))
		.join('\n')
		.trim();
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
	const titleMatches =
		!!titleText &&
		(titleText === wantedTitle || titleText.includes(wantedTitle) || wantedTitle.includes(titleText));
	if (!titleMatches) return missing('listing_title_not_found');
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
