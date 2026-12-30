// Post-send verification parser for the Kleinanzeigen messages page
// (`https://www.kleinanzeigen.de/m-nachrichten.html`).
//
// The markup was checked read-only against Michael's logged-in page on
// 2026-12-30. The real page renders the conversation list with
// `article.ConversationListItem`, the selected conversation inside
// `div[data-testid="conversation-wrapper"]` with its ad title in a
// `<header>` and messages in `ul.MessageList` as
// `li[data-testid="<message-id>"]` containing
// `div[data-testid="OUTBOUND"]` for our sent messages. There is no per-thread
// URL and no conversation id in the DOM; the thread URL is the messages page
// itself and the message id is the `li` test id. The parser never reads
// tokens, cookies or account data; it only matches the recipient, ad title
// and exact approved message text.

import { decodeEntities, parseAttribute } from './text.ts';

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
  reason: string | null;
}

const MESSAGES_URL = 'https://www.kleinanzeigen.de/m-nachrichten.html';
const MESSAGE_ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;

function normalizeSpace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function normalizeName(value: string): string {
  return normalizeSpace(value).toLowerCase();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripHtmlText(html: string): string {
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

function normalizeMessage(value: string): string {
  return value
    .replace(/\u00a0/g, ' ')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .trim();
}

/**
 * Return the inner HTML of the first `<tagName ... data-testid="value">`
 * element, balancing nested tags of the same name. The saved page and test
 * fixtures are well-formed HTML, so a small scanner is enough.
 */
function extractByTestId(html: string, tagName: string, testId: string): string | null {
  const openRe = new RegExp(`<${tagName}\\b[^>]*\\bdata-testid="${escapeRegExp(testId)}"[^>]*>`, 'i');
  const open = openRe.exec(html);
  if (!open) return null;
  const start = open.index + open[0].length;
  if (/\/>\s*$/.test(open[0])) return '';
  let depth = 1;
  const tagRe = new RegExp(`<\\/?${tagName}\\b[^>]*>`, 'gi');
  tagRe.lastIndex = start;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(html)) !== null) {
    const tag = match[0];
    if (/^<\//.test(tag)) {
      depth -= 1;
      if (depth === 0) return html.slice(start, match.index);
    } else if (!/\/>\s*$/.test(tag)) {
      depth += 1;
    }
  }
  return null;
}

export interface MessagesVerificationPayload {
  recipients: string[];
  title: string;
  outbound: Array<{ id: string | null; text: string }>;
}

function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

/**
 * Parse the bounded JSON payload returned by the verification eval from the
 * logged-in messages page. The real Browser MCP worker prefixes each call
 * output with a `✓ eval ...` trace line, while direct daemon output and the
 * fake server start with the payload. The daemon prints `compactJson(result)`,
 * so the payload is either a JSON object string or (if the eval returned a
 * string) a JSON-encoded string that decodes to the JSON object string. A
 * truncated or malformed payload returns null and the send ends terminal
 * `sent_unverified`.
 */
export function parseVerificationPayload(raw: unknown): MessagesVerificationPayload | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  let parsed = parseJson(trimmed);
  if (!parsed.ok) {
    // Real worker output: a `✓ eval ...` trace line followed by the compact JSON
    // result. The JSON object is compact on one final line; truncation or a
    // trailing warning line leaves invalid JSON here and fails safe.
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
  const recipientsRaw = Array.isArray(record.recipients) ? record.recipients : [];
  const recipients = recipientsRaw.filter((entry): entry is string => typeof entry === 'string');
  const title = typeof record.title === 'string' ? record.title : '';
  const outboundRaw = Array.isArray(record.outbound) ? record.outbound : [];
  const outbound: Array<{ id: string | null; text: string }> = [];
  for (const entry of outboundRaw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const bubble = entry as Record<string, unknown>;
    if (typeof bubble.text !== 'string') continue;
    const id = typeof bubble.id === 'string' && MESSAGE_ID_PATTERN.test(bubble.id) ? bubble.id : null;
    outbound.push({ id, text: bubble.text });
  }
  return { recipients, title, outbound };
}

/** Verify the bounded payload from the same-tab eval against the approved draft. */
export function verifyMessageInPayload(
  payload: MessagesVerificationPayload,
  input: MessagesVerificationInput
): MessagesVerificationResult {
  const missing = (reason: string): MessagesVerificationResult => ({
    found: false,
    threadUrl: null,
    conversationId: null,
    messageId: null,
    reason
  });

  const wantedMessage = normalizeMessage(input.messageText);
  const wantedRecipient = normalizeName(input.recipientName);
  const wantedTitle = normalizeSpace(input.listingTitle);
  if (!wantedMessage || !wantedRecipient || !wantedTitle) return missing('incomplete_draft');
  if (payload.recipients.length === 0 && payload.title === '' && payload.outbound.length === 0) {
    return missing('empty_page');
  }

  const sawRecipient = payload.recipients.some((entry) => normalizeName(entry).includes(wantedRecipient));
  if (!sawRecipient) return missing('recipient_not_found');

  if (!normalizeSpace(payload.title).includes(wantedTitle)) {
    return missing('listing_title_not_found');
  }

  for (const bubble of payload.outbound) {
    if (normalizeMessage(bubble.text) !== wantedMessage) continue;
    return {
      found: true,
      threadUrl: MESSAGES_URL,
      conversationId: null,
      messageId: bubble.id ?? null,
      reason: null
    };
  }
  return missing('message_text_not_found');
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
    reason
  });

  if (typeof html !== 'string' || html.trim() === '') return missing('empty_page');
  if (!/Nachrichten|MessageList|conversation-list|conversation-wrapper/i.test(html)) {
    return missing('not_a_messages_page');
  }

  const wantedMessage = normalizeMessage(input.messageText);
  const wantedRecipient = normalizeName(input.recipientName);
  const wantedTitle = normalizeSpace(input.listingTitle);
  if (!wantedMessage || !wantedRecipient || !wantedTitle) return missing('incomplete_draft');

  // Recipient: the real conversation list renders each thread as
  // `<article class="... ConversationListItem ...">` with the poster name in
  // its text. Match the same recipient somewhere in the conversation list.
  const listHtml = extractByTestId(html, 'div', 'conversation-list') ?? html;
  const itemRe = /<article\b([^>]*)>([\s\S]*?)<\/article>/gi;
  let item: RegExpExecArray | null;
  let sawRecipient = false;
  while ((item = itemRe.exec(listHtml)) !== null) {
    const attrs = `<article ${item[1]}>`;
    const className = parseAttribute(attrs, 'class') ?? '';
    if (!/\bConversationListItem\b/i.test(className)) continue;
    const itemText = normalizeName(stripHtmlText(item[2]));
    if (itemText.includes(wantedRecipient)) {
      sawRecipient = true;
      break;
    }
  }
  if (!sawRecipient) return missing('recipient_not_found');

  // Selected conversation: the wrapper's header carries the ad title and its
  // MessageList carries the message bubbles.
  const wrapper = extractByTestId(html, 'div', 'conversation-wrapper');
  if (!wrapper) return missing('listing_title_not_found');
  const headerMatch = wrapper.match(/<header\b[^>]*>([\s\S]*?)<\/header>/i);
  const headerText = normalizeSpace(stripHtmlText(headerMatch?.[1] ?? ''));
  if (!headerText.includes(wantedTitle)) {
    return missing('listing_title_not_found');
  }

  // Find an outbound message bubble with the exact approved text. Incoming
  // bubbles use a different test id (INBOUND) and are ignored.
  const listRe = /<ul\b([^>]*)>([\s\S]*?)<\/ul>/gi;
  let messageList: RegExpExecArray | null;
  while ((messageList = listRe.exec(wrapper)) !== null) {
    const listAttrs = `<ul ${messageList[1]}>`;
    const listClass = parseAttribute(listAttrs, 'class') ?? '';
    if (!/\bMessageList\b/i.test(listClass)) continue;
    const entryRe = /<li\b([^>]*)>([\s\S]*?)<\/li>/gi;
    let entry: RegExpExecArray | null;
    while ((entry = entryRe.exec(messageList[2])) !== null) {
      const entryAttrs = `<li ${entry[1]}>`;
      const messageId = parseAttribute(entryAttrs, 'data-testid');
      const outbound = extractByTestId(entry[2], 'div', 'OUTBOUND');
      if (outbound === null) continue;
      if (messageHtmlToText(outbound) !== wantedMessage) continue;
      return {
        found: true,
        threadUrl: MESSAGES_URL,
        conversationId: null,
        messageId: messageId && MESSAGE_ID_PATTERN.test(messageId) ? messageId : null,
        reason: null
      };
    }
  }

  return missing('message_text_not_found');
}
