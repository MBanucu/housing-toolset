// Offline tests for the guarded WG-Gesucht send path (issue 6, single batch).
// No network, no real browser, no real account. The browser worker and the
// listing page read are injected fakes; the ledger is a temporary state
// directory. Tests also run the real worker against the fake Browser MCP
// daemon to prove one batch, one tab open/close, the list -> thread page
// navigation and the bounded verification payload from the same tab.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { HousingToolsetError, isHousingToolsetError } from '../../src/core/errors.ts';
import { HousingLedger, type RequestRecord } from '../../src/core/ledger.ts';
import {
	messageTextSha256,
	parseThreadVerificationPayload,
	verifyMessageInThreads,
	verifyThreadPayload
} from '../../src/platforms/wg-gesucht/messages.ts';
import { createWorkerPort } from '../../src/platforms/wg-gesucht/live.ts';
import {
	CONTACT_LINK_SELECTOR,
	CONTACT_MODAL_GUARD_MARKER,
	CONTACT_OPEN_SELECTOR,
	CONTACT_READY_MARKER,
	MESSAGES_URL,
	MESSAGE_FIELD_SELECTOR,
	MODAL_READINESS_TIMEOUT_MS,
	OPEN_THREAD_MARKER,
	PRE_SEND_GUARD_MARKER,
	PRE_SEND_READY_TIMEOUT_MARKER,
	READINESS_TIMEOUT_MS,
	SUBMIT_BUTTON_SELECTOR,
	THREAD_MESSAGE_TEXT_CAP,
	THREAD_NOT_FOUND_MARKER,
	THREAD_RETRY_WAIT_MS,
	THREAD_VERIFICATION_EVAL_COMMAND,
	WG_VIEWPORT_COMMAND,
	buildModalContactGuardCommand,
	buildOpenThreadCommand,
	buildPreSendGuardCommand,
	buildReadinessCommand,
	buildSendCommands,
	classifySendBatchFailure,
	isLoginGateFailure,
	runGuardedSend,
	type PageReadResult,
	type SendPagePort,
	type SendWorkerPort,
	type WorkerRunResult
} from '../../src/platforms/wg-gesucht/send.ts';
import { defaultMcpArgs } from '../../src/browser/transport.ts';
import { cleanupSandbox, makeSandbox, readFakeState, readLog, startWorker, stopWorkerProc } from '../browser/helpers.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const LISTING_FIXTURE = readFileSync(join(ROOT, 'fixtures', 'wg-gesucht', 'listing-weststadt.html'), 'utf8');
const CUBA_FIXTURE = readFileSync(join(ROOT, 'fixtures', 'wg-gesucht', 'cuba.html'), 'utf8');
const CONTACT_FIXTURE = readFileSync(join(ROOT, 'fixtures', 'wg-gesucht', 'contact-weststadt.html'), 'utf8');
const THREAD_FIXTURE = readFileSync(join(ROOT, 'fixtures', 'wg-gesucht', 'thread.html'), 'utf8');
const LISTING_URL = 'https://www.wg-gesucht.de/wg-zimmer-in-Karlsruhe-Weststadt.14491385.html';
const LISTING_ID = '14491385';
const RECIPIENT = 'Jonas Huber';
const LISTING_TITLE = '12 m2 – Helles WG-Zimmer in der Weststadt | 3er-WG im Neustart | 350 €';
const MESSAGE = [
	'Guten Tag,',
	'',
	'ich interessiere mich für Ihr Zimmer in der Moningerstraße 15.',
	'',
	'Mit freundlichen Grüßen',
	'Michael Banucu'
].join('\n');
const SECRET_SENTINEL = 'SECRET-CSRF-VALUE-123';
const SENT_AT = '30.12.2026';
const CONVERSATION_ID = '123450007';
const MESSAGE_ID = '900000042';

function loggedInListing(html = LISTING_FIXTURE): string {
	let out = html.replace("var logged_in = '';", "var logged_in = '12345';");
	// Logged in: the real page drops auth_required from all three duplicate links
	// and shows the poster name in the visible user profile box and sticky clone.
	out = out.replaceAll(' auth_required"', '"');
	out = out.replaceAll(
		'<p class="mb0">Private:r Nutzer:in</p>',
		`<div class="user-name">${RECIPIENT}</div><p class="mb0">${RECIPIENT}</p>`
	);
	out = out.replace('<b>Private:r Nutzer:in</b>', `<b>${RECIPIENT}</b>`);
	out = out.replace('<head>', `<head>\n  <meta name="csrf-token" content="${SECRET_SENTINEL}">`);
	return out;
}

function escapeHtml(text: string): string {
	return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function messageHtml(text: string): string {
	return escapeHtml(text).replace(/\n/g, '<br>');
}

function messagesPage(
	threads: Array<{
		recipient?: string;
		title?: string;
		message?: string;
		direction?: string;
		conversationId?: string;
		messageId?: string;
		sentAt?: string | null;
	}>
): string {
	if (threads.length === 0) {
		return '<html><head><title>Nachrichten</title></head><body><div id="messages_container"></div></body></html>';
	}
	const main = threads[0];
	const conv = main.conversationId ?? CONVERSATION_ID;
	const msgId = main.messageId ?? MESSAGE_ID;
	const recipient = escapeHtml(main.recipient ?? RECIPIENT);
	const title = escapeHtml(main.title ?? LISTING_TITLE);
	const msg = main.message ?? MESSAGE;
	const direction = main.direction ?? 'outgoing';
	const sentAt = main.sentAt === undefined ? SENT_AT : main.sentAt;
	const msgClass = direction === 'incoming' ? 'message border-rounded-5px mb10' : 'message my_message mb5';
	const timestampBlock =
		sentAt === null
			? ''
			: direction === 'incoming'
				? `<div id="message_timestamp" class="latest_message_timestamp">${escapeHtml(sentAt)}</div>`
				: `<div id="message_timestamp" class="latest_message_timestamp text-right"><span class="latest_my_message_timestamp">${escapeHtml(sentAt)}</span></div>`;
	return `<!doctype html><html><head><title>Nachrichten von :: WG-Gesucht.de ::</title></head><body>
<div class="conversation_ad_card p20 mb50 font-xs-12px"><div><span class="conversation_ad_card_title hidden-xs">${title}</span><div class="ml10"><b>Anzeige</b><br><span class="hidden-xs">${recipient}</span></div></div></div>
<div id="messages_container" class="position-relative"><h1 class="sr-only">Nachrichten</h1>
  <div class="last_message_selector mb20"><div class="row"><div class="col-xs-10 col-sm-11">
    <div id="last_message_id_${msgId}" class="${msgClass}"><div class="message_content message_text" data-user_id="100001">${messageHtml(msg)}</div></div>
    ${timestampBlock}
  </div></div></div>
</div>
<div class="send_message_wrapper"><form id="message_input_container"><input id="conversation_id" type="hidden" value="${conv}"></form></div>
</body></html>`;
}

type ThreadPayloadSpec = {
	conversationId?: string;
	recipient?: string;
	title?: string;
	adCardText?: string | null;
	messages?: Array<{
		id?: string | null;
		text?: string;
		timestamp?: string;
		textSha256?: string;
		textLength?: number;
	}>;
};

// Mirrors the bounded payload returned by THREAD_VERIFICATION_EVAL_COMMAND
// from the open thread page in the same tab.
function threadPayload(spec: ThreadPayloadSpec = {}): Record<string, unknown> {
	const conversationId = spec.conversationId ?? CONVERSATION_ID;
	const title = spec.title ?? LISTING_TITLE;
	const recipient = spec.recipient ?? RECIPIENT;
	const adCardText = spec.adCardText === undefined ? `${title} Anzeige ${recipient}` : spec.adCardText;
	const messages = (
		spec.messages ?? [{ id: MESSAGE_ID, text: MESSAGE, timestamp: SENT_AT }]
	).map((entry) => ({
		id: entry.id === undefined ? MESSAGE_ID : entry.id,
		text: entry.text ?? MESSAGE,
		timestamp: entry.timestamp ?? SENT_AT,
		...(entry.textSha256 === undefined ? {} : { textSha256: entry.textSha256 }),
		...(entry.textLength === undefined ? {} : { textLength: entry.textLength })
	}));
	return { conversationId, title, adCardText, messages };
}

function payloadJson(spec: ThreadPayloadSpec = {}): string {
	return JSON.stringify(threadPayload(spec));
}

const DEFAULT_PAYLOAD = payloadJson();

function makeWorker(overrides: { result?: WorkerRunResult; verificationOutput?: string | null } = {}) {
	const calls: Array<{ commands: string[]; agent: string; blocked: string[] }> = [];
	const worker: SendWorkerPort = {
		async run(agent, commands, options) {
			calls.push({ commands: [...commands], agent, blocked: options.blockedUrlPatterns ?? [] });
			if (overrides.result) return overrides.result;
			const outputs = [
				`navigated to ${LISTING_URL}`,
				'contact_ready',
				`clicked ${CONTACT_LINK_SELECTOR}`,
				'waited',
				`filled ${MESSAGE_FIELD_SELECTOR}`,
				`clicked ${SUBMIT_BUTTON_SELECTOR}`,
				'waited',
				`navigated to ${MESSAGES_URL}`,
				'waited',
				'opened thread',
				'waited'
			];
			if (overrides.verificationOutput !== null) {
				outputs.push(overrides.verificationOutput ?? DEFAULT_PAYLOAD);
			}
			return { ok: true, outputs };
		}
	};
	return { worker, calls };
}

function makePages(listing: PageReadResult): SendPagePort {
	return {
		async readListingHtml() {
			return listing;
		}
	};
}

type Harness = {
	dir: string;
	ledger: HousingLedger;
	id: string;
	record: RequestRecord;
	cleanup: () => void;
};

function seed(options: { state?: 'prepared' | 'approved'; messageText?: string; listingUrl?: string; listingId?: string } = {}): Harness {
	const dir = mkdtempSync(join(tmpdir(), 'housing-wg-send-'));
	const ledger = new HousingLedger({ stateDir: dir });
	const prepared = ledger.prepare(
		{
			platform: 'wg-gesucht',
			listingUrl: options.listingUrl ?? LISTING_URL,
			listingId: options.listingId ?? LISTING_ID,
			recipientName: RECIPIENT,
			purpose: 'mietangebot',
			messageText: options.messageText ?? MESSAGE
		},
		{ actor: 'freebuff-27' }
	);
	let record = prepared.request;
	if ((options.state ?? 'approved') === 'approved') {
		record = ledger.approve(
			prepared.request.id,
			{ approvalRef: 'room-messages-3408-3434', approver: 'michael', messageSha256: prepared.request.message_sha256 },
			{ actor: 'michael' }
		);
	}
	return {
		dir,
		ledger,
		id: record.id,
		record,
		cleanup: () => {
			ledger.close();
			rmSync(dir, { recursive: true, force: true });
		}
	};
}

async function expectError(fn: () => Promise<unknown>, code: string): Promise<HousingToolsetError> {
	try {
		await fn();
	} catch (error) {
		assert.ok(isHousingToolsetError(error), `expected HousingToolsetError, got ${String(error)}`);
		assert.equal(error.code, code, error.message);
		return error;
	}
	assert.fail(`expected error ${code}`);
}

function auditJson(ledger: HousingLedger, id: string): string {
	return JSON.stringify(ledger.auditEvents(id));
}

test('happy path: guard, send and thread verification run in exactly one worker batch', async () => {
	const h = seed();
	try {
		const { worker, calls } = makeWorker();
		const result = await runGuardedSend(h.ledger, h.id, {
			agent: 'freebuff-27',
			approvalRef: 'room-messages-3408-3434',
			actor: 'freebuff-27',
			worker,
			pages: makePages({ status: 200, html: loggedInListing() })
		});

		assert.equal(result.ok, true);
		assert.equal(result.status, 'verified');
		assert.equal(result.threadUrl, `https://www.wg-gesucht.de/nachricht.html?nachrichten-id=${CONVERSATION_ID}`);
		assert.equal(result.conversationId, CONVERSATION_ID);
		assert.equal(result.messageId, MESSAGE_ID);
		assert.equal(result.messageTimestamp, SENT_AT);
		assert.equal(result.title, LISTING_TITLE);

		const record = h.ledger.get(h.id)!;
		assert.equal(record.state, 'verified');
		assert.equal(record.verified_thread_url, result.threadUrl);
		assert.equal(record.conversation_id, CONVERSATION_ID);
		assert.equal(record.platform_message_id, MESSAGE_ID);
		assert.equal(record.sent_at, SENT_AT);

		const events = h.ledger.auditEvents(h.id).map((event) => event.event);
		assert.deepEqual(events, ['prepared', 'approved', 'send_started', 'send_clicked', 'sent', 'verified']);

		// Exactly one worker batch, same agent, exact approved text, one tab.
		assert.equal(calls.length, 1);
		assert.equal(calls[0].agent, 'freebuff-27');
		assert.deepEqual(calls[0].commands, buildSendCommands(LISTING_URL, MESSAGE, RECIPIENT, LISTING_TITLE));

		const commands = calls[0].commands;
		assert.equal(commands[0], `goto ${LISTING_URL}`);
		assert.equal(commands[1], WG_VIEWPORT_COMMAND);
		assert.equal(commands[2], buildReadinessCommand());
		assert.equal(commands[3], buildPreSendGuardCommand(RECIPIENT));
		assert.ok(commands[3].includes(PRE_SEND_GUARD_MARKER));
		assert.ok(commands[3].includes(JSON.stringify(RECIPIENT.toLowerCase())));
		assert.equal(commands[4], `click ${JSON.stringify(CONTACT_OPEN_SELECTOR)}`);
		assert.equal(commands[5], buildModalContactGuardCommand(RECIPIENT));
		assert.equal(commands[6], `click ${JSON.stringify(CONTACT_LINK_SELECTOR)}`);
		assert.equal(commands[7], 'wait 3000');
		assert.equal(commands[8], `fill ${JSON.stringify(MESSAGE_FIELD_SELECTOR)} ${JSON.stringify(MESSAGE)}`);
		assert.equal(commands[9], `click ${JSON.stringify(SUBMIT_BUTTON_SELECTOR)}`);
		assert.equal(commands[10], 'wait 3000');
		assert.equal(commands[11], `goto ${MESSAGES_URL}`);
		assert.equal(commands[12], 'wait 3500');
		assert.equal(commands[13], buildOpenThreadCommand(LISTING_TITLE));
		assert.ok(commands[13].includes(OPEN_THREAD_MARKER));
		assert.ok(commands[13].includes('div.panel-body[data-conversation_id]'));
		assert.ok(commands[13].includes('.conversations_list_ad_title'));
		assert.ok(commands[13].includes('/nachricht.html'));
		assert.ok(commands[13].includes(THREAD_NOT_FOUND_MARKER));
		assert.equal(commands[14], 'wait 3500');
		assert.equal(commands[15], THREAD_VERIFICATION_EVAL_COMMAND);
		assert.ok(commands[15].includes('#conversation_id'));
		assert.ok(commands[15].includes('.conversation_ad_card_title'));
		assert.ok(commands[15].includes('my_message'));
		assert.ok(commands[15].includes('.message_text'));
		assert.ok(commands[15].includes('#message_timestamp'));
		assert.ok(commands[15].includes(`.slice(0,${THREAD_MESSAGE_TEXT_CAP})`));
		assert.ok(!commands[15].includes('.slice(0,6000)'));
		// One retry read after a short wait covers a slow thread page load.
		assert.equal(commands[16], `wait ${THREAD_RETRY_WAIT_MS}`);
		assert.equal(commands[17], THREAD_VERIFICATION_EVAL_COMMAND);
		assert.equal(commands.filter((line) => line === THREAD_VERIFICATION_EVAL_COMMAND).length, 2);
		assert.equal(commands.filter((line) => line === `goto ${MESSAGES_URL}`).length, 1);
		assert.ok(!commands.some((line) => line === 'goto https://www.wg-gesucht.de/nachrichten.html' && line.includes('nachricht.html?')));
		assert.ok(!commands.some((line) => line.startsWith('type ')));

		assert.ok(calls[0].blocked.includes('cuba.html'));
		for (const line of commands) {
			assert.doesNotMatch(line, /\/api\/|qs\.php|nachricht-senden\.html|userdata\.php/i);
			assert.doesNotMatch(line, /csrf|token|cookie/i);
		}
		assert.ok(!auditJson(h.ledger, h.id).includes(SECRET_SENTINEL));
	} finally {
		h.cleanup();
	}
});

test('bounded payload keeps the last message preview and full-text hash inside the 10,000-character eval limit', () => {
	assert.equal(THREAD_MESSAGE_TEXT_CAP, 4000);
	assert.equal(THREAD_RETRY_WAIT_MS, 2500);
	assert.ok(THREAD_VERIFICATION_EVAL_COMMAND.includes(`.slice(0,${THREAD_MESSAGE_TEXT_CAP})`));
	assert.ok(THREAD_VERIFICATION_EVAL_COMMAND.includes('crypto.subtle.digest'));
	assert.ok(THREAD_VERIFICATION_EVAL_COMMAND.includes('textSha256'));
	assert.ok(THREAD_VERIFICATION_EVAL_COMMAND.includes('older.text.length<=1000'));

	// Worst case a future reply-batch payload can return: one short older own
	// message (1000 chars), one last own message with a 4000-char preview plus
	// its full-text SHA-256 and length, and bounded title/ad-card/id/timestamp
	// fields. compactJson(JSON.stringify) must fit the 10,000-character cap.
	const longText = `${'y'.repeat(THREAD_MESSAGE_TEXT_CAP)}12345678`;
	const worstCase = threadPayload({
		conversationId: '9'.repeat(20),
		title: 'T'.repeat(300),
		adCardText: 'A'.repeat(500),
		messages: [
			{ id: '1'.repeat(20), text: 'x'.repeat(1000), timestamp: `30.12.2026 ${'D'.repeat(49)}` },
			{
				id: '2'.repeat(20),
				text: longText.slice(0, THREAD_MESSAGE_TEXT_CAP),
				textSha256: messageTextSha256(longText),
				textLength: longText.length,
				timestamp: `30.12.2026 ${'D'.repeat(49)}`
			}
		]
	});
	const compact = JSON.stringify(worstCase);
	assert.ok(compact.length <= 10_000, `worst-case payload is ${compact.length} characters`);
	// Still room for newline/tab/quote escaping in a normal message.
	assert.ok(compact.length < 7000, `worst-case payload has too little headroom: ${compact.length}`);

	// The worst-case payload still decodes and verifies the long approved text
	// through its SHA-256 even though the preview stops at the cap.
	const decoded = parseThreadVerificationPayload(compact);
	assert.ok(decoded);
	assert.equal(decoded.messages.length, 2);
	assert.equal(decoded.messages[1].text.length, THREAD_MESSAGE_TEXT_CAP);
	const verified = verifyThreadPayload(decoded, {
		recipientName: 'A',
		listingTitle: 'T'.repeat(300),
		messageText: longText
	});
	assert.equal(verified.found, true);
	assert.equal(verified.conversationId, '9'.repeat(20));
});
test('thread payload decoding accepts compact JSON, trace-prefixed JSON and JSON-encoded strings, and rejects truncation', async () => {
	const payload = threadPayload();
	const decoded = parseThreadVerificationPayload(JSON.stringify(payload));
	assert.ok(decoded);
	assert.equal(decoded.conversationId, CONVERSATION_ID);
	assert.equal(decoded.title, LISTING_TITLE);
	assert.equal(decoded.messages.length, 1);
	assert.equal(decoded.messages[0].id, MESSAGE_ID);

	// Real worker output prefixes the daemon payload with a `✓ eval ...` trace
	// line. The parser must accept that shape as well as raw compact JSON.
	const tracePrefixed = `✓ ${THREAD_VERIFICATION_EVAL_COMMAND}\n${JSON.stringify(payload)}`;
	const decodedTrace = parseThreadVerificationPayload(tracePrefixed);
	assert.ok(decodedTrace);
	assert.equal(decodedTrace.conversationId, CONVERSATION_ID);
	assert.equal(decodedTrace.messages[0].text, MESSAGE);

	// If the eval returned a string, compactJson gives a JSON-encoded string
	// that decodes to the JSON object string.
	const doubleEncoded = JSON.stringify(JSON.stringify(payload));
	const decodedDouble = parseThreadVerificationPayload(doubleEncoded);
	assert.ok(decodedDouble);
	assert.equal(decodedDouble.title, LISTING_TITLE);

	// A truncated payload (daemon 10,000-character cap) never verifies, even
	// when the trace line is present.
	const truncated = JSON.stringify(payload).slice(0, 40);
	assert.equal(parseThreadVerificationPayload(truncated), null);
	assert.equal(parseThreadVerificationPayload(`✓ ${THREAD_VERIFICATION_EVAL_COMMAND}\n${truncated}`), null);
	assert.equal(parseThreadVerificationPayload(''), null);
	assert.equal(
		verifyThreadPayload(parseThreadVerificationPayload('{}')!, {
			recipientName: RECIPIENT,
			listingTitle: LISTING_TITLE,
			messageText: MESSAGE
		}).reason,
		'empty_page'
	);

	const h = seed();
	try {
		const { worker } = makeWorker({ verificationOutput: doubleEncoded });
		const result = await runGuardedSend(h.ledger, h.id, {
			agent: 'freebuff-27',
			worker,
			pages: makePages({ status: 200, html: loggedInListing() })
		});
		assert.equal(result.status, 'verified');
		assert.equal(result.messageId, MESSAGE_ID);
	} finally {
		h.cleanup();
	}

	const cut = seed();
	try {
		const { worker } = makeWorker({ verificationOutput: truncated });
		const error = await expectError(
			() =>
				runGuardedSend(cut.ledger, cut.id, {
					agent: 'freebuff-27',
					worker,
					pages: makePages({ status: 200, html: loggedInListing() })
				}),
			'sent_unverified'
		);
		assert.equal(error.details.reason, 'verification_payload_invalid');
		assert.equal(cut.ledger.get(cut.id)!.state, 'sent_unverified');
	} finally {
		cut.cleanup();
	}
});

test('send click appears to succeed but the thread is missing: sent_unverified, no retry', async () => {
	const h = seed();
	try {
		const { worker, calls } = makeWorker({ verificationOutput: payloadJson({ messages: [] }) });
		const error = await expectError(
			() =>
				runGuardedSend(h.ledger, h.id, {
					agent: 'freebuff-27',
					worker,
					pages: makePages({ status: 200, html: loggedInListing() })
				}),
			'sent_unverified'
		);
		assert.equal(error.details.state, 'sent_unverified');
		assert.equal(error.details.reason, 'message_text_not_found');
		assert.equal(h.ledger.get(h.id)!.state, 'sent_unverified');
		assert.equal(calls.length, 1);
		const events = h.ledger.auditEvents(h.id).map((event) => event.event);
		assert.deepEqual(events, ['prepared', 'approved', 'send_started', 'send_clicked', 'sent_unverified']);

		// A second call is refused before any browser command.
		await expectError(
			() =>
				runGuardedSend(h.ledger, h.id, {
					agent: 'freebuff-27',
					worker,
					pages: makePages({ status: 200, html: loggedInListing() })
				}),
			'invalid_transition'
		);
		assert.equal(calls.length, 1);
	} finally {
		h.cleanup();
	}
});

test('thread payload with a different message text, no timestamp or missing output does not verify', async () => {
	const otherText = seed();
	try {
		const { worker } = makeWorker({
			verificationOutput: payloadJson({ messages: [{ text: `${MESSAGE}\nPS: anders` }] })
		});
		await expectError(
			() =>
				runGuardedSend(otherText.ledger, otherText.id, {
					agent: 'freebuff-27',
					worker,
					pages: makePages({ status: 200, html: loggedInListing() })
				}),
			'sent_unverified'
		);
		assert.equal(otherText.ledger.get(otherText.id)!.state, 'sent_unverified');
	} finally {
		otherText.cleanup();
	}

	const noTimestamp = seed();
	try {
		const { worker } = makeWorker({
			verificationOutput: payloadJson({ messages: [{ timestamp: '' }] })
		});
		const error = await expectError(
			() =>
				runGuardedSend(noTimestamp.ledger, noTimestamp.id, {
					agent: 'freebuff-27',
					worker,
					pages: makePages({ status: 200, html: loggedInListing() })
				}),
			'sent_unverified'
		);
		assert.equal(error.details.reason, 'message_timestamp_missing');
		assert.equal(noTimestamp.ledger.get(noTimestamp.id)!.state, 'sent_unverified');
	} finally {
		noTimestamp.cleanup();
	}

	const missing = seed();
	try {
		const { worker, calls } = makeWorker({ verificationOutput: null });
		const error = await expectError(
			() =>
				runGuardedSend(missing.ledger, missing.id, {
					agent: 'freebuff-27',
					worker,
					pages: makePages({ status: 200, html: loggedInListing() })
				}),
			'sent_unverified'
		);
		assert.equal(error.details.reason, 'verification_payload_invalid');
		assert.equal(calls.length, 1);
		assert.equal(missing.ledger.get(missing.id)!.state, 'sent_unverified');
	} finally {
		missing.cleanup();
	}
});

test('pre-click guard failure keeps the draft approved and can be retried after login', async () => {
	const h = seed();
	try {
		const gate = makeWorker({
			result: { ok: false, code: 'tool_error', message: `Error: ${PRE_SEND_GUARD_MARKER}` }
		});
		const error = await expectError(
			() =>
				runGuardedSend(h.ledger, h.id, {
					agent: 'freebuff-27',
					worker: gate.worker,
					pages: makePages({ status: 200, html: LISTING_FIXTURE }),
					listingCheck: 'public'
				}),
			'login_required'
		);
		assert.equal(error.details.state, 'approved');
		assert.equal(gate.calls.length, 1);
		assert.ok(isLoginGateFailure({ ok: false, code: 'tool_error', message: `Error: ${PRE_SEND_GUARD_MARKER}` }));
		assert.equal(h.ledger.get(h.id)!.state, 'approved');
		const events = h.ledger.auditEvents(h.id).map((event) => event.event);
		assert.deepEqual(events, ['prepared', 'approved', 'send_started', 'login_required']);
		assert.equal(h.ledger.get(h.id)!.last_error, null);

		// After login the same approved draft and hash can be sent again in one
		// new batch; no new draft is created.
		const ok = makeWorker();
		const result = await runGuardedSend(h.ledger, h.id, {
			agent: 'freebuff-27',
			worker: ok.worker,
			pages: makePages({ status: 200, html: LISTING_FIXTURE }),
			listingCheck: 'public'
		});
		assert.equal(result.status, 'verified');
		assert.equal(ok.calls.length, 1);
		assert.equal(h.ledger.list().length, 1);
	} finally {
		h.cleanup();
	}
});

test('public listing check mode: the batch pre-click guard is the login and recipient gate', async () => {
	// Public (logged-out) listing HTML hides the poster name and has the
	// contact link; public mode still checks liveness, listing id, city, title
	// and contact link, then runs one batch where the guard checks the logged-in
	// contact box and recipient.
	const h = seed();
	try {
		const { worker, calls } = makeWorker();
		const result = await runGuardedSend(h.ledger, h.id, {
			agent: 'freebuff-27',
			worker,
			pages: makePages({ status: 200, html: LISTING_FIXTURE }),
			listingCheck: 'public'
		});
		assert.equal(result.status, 'verified');
		assert.equal(calls.length, 1);
	} finally {
		h.cleanup();
	}

	// Public listing gone: still stops before any browser batch.
	const gone = seed();
	try {
		const { worker, calls } = makeWorker();
		const error = await expectError(
			() =>
				runGuardedSend(gone.ledger, gone.id, {
					agent: 'freebuff-27',
					worker,
					pages: makePages({ status: 200, html: `${LISTING_FIXTURE}<p>Diese Anzeige ist nicht mehr verfügbar.</p>` }),
					listingCheck: 'public'
				}),
			'pre_send_check_failed'
		);
		assert.equal(error.details.check, 'listing_gone');
		assert.equal(error.details.state, 'approved');
		assert.equal(calls.length, 0);
		assert.equal(gone.ledger.get(gone.id)!.state, 'approved');
		const audit = gone.ledger.auditEvents(gone.id);
		assert.equal(audit.at(-1)?.event, 'pre_send_check_failed');
	} finally {
		gone.cleanup();
	}
});

test('human check page: human_check_required, audit event, terminal sent_unverified in the batch, no retry', async () => {
	const cubaUrl = 'https://www.wg-gesucht.de/cuba.html?page=/wg-zimmer-in-Karlsruhe-Weststadt.14491385.html';

	// Challenge on the re-read listing page: no browser command.
	const reread = seed();
	try {
		const { worker, calls } = makeWorker();
		const error = await expectError(
			() =>
				runGuardedSend(reread.ledger, reread.id, {
					agent: 'freebuff-27',
					worker,
					pages: makePages({ status: 200, html: CUBA_FIXTURE })
				}),
			'human_check_required'
		);
		assert.equal(error.details.state, 'approved');
		assert.equal(error.details.blockedUrl, LISTING_URL);
		assert.equal(calls.length, 0);
		assert.equal(reread.ledger.get(reread.id)!.state, 'approved');
		const human = reread.ledger.auditEvents(reread.id).filter((event) => event.event === 'human_check');
		assert.equal(human.length, 1);
	} finally {
		reread.cleanup();
	}

	// Challenge during the single batch: terminal sent_unverified, no retry.
	const inBatch = seed();
	try {
		const { worker, calls } = makeWorker({
			result: { ok: false, code: 'human_check_required', exitCode: 5, url: cubaUrl, title: 'CUBA human verification' }
		});
		const error = await expectError(
			() =>
				runGuardedSend(inBatch.ledger, inBatch.id, {
					agent: 'freebuff-27',
					worker,
					pages: makePages({ status: 200, html: loggedInListing() })
				}),
			'human_check_required'
		);
		assert.equal(error.details.blockedUrl, cubaUrl);
		assert.equal(error.details.pageTitle, 'CUBA human verification');
		assert.equal(error.details.state, 'sent_unverified');
		assert.equal(inBatch.ledger.get(inBatch.id)!.state, 'sent_unverified');
		assert.equal(calls.length, 1);
		assert.equal(inBatch.ledger.auditEvents(inBatch.id).filter((event) => event.event === 'human_check').length, 1);

		await expectError(
			() =>
				runGuardedSend(inBatch.ledger, inBatch.id, {
					agent: 'freebuff-27',
					worker,
					pages: makePages({ status: 200, html: loggedInListing() })
				}),
			'invalid_transition'
		);
		assert.equal(calls.length, 1);
	} finally {
		inBatch.cleanup();
	}
});

test('listing gone, other city, wrong host, other listing and poster mismatch stop before any browser batch', async () => {
	const cases: Array<{
		name: string;
		check: string;
		seed?: Parameters<typeof seed>[0];
		listing: PageReadResult;
	}> = [
		{
			name: 'listing gone (404)',
			check: 'listing_gone',
			listing: { status: 404, html: null }
		},
		{
			name: 'listing removed marker',
			check: 'listing_gone',
			listing: { status: 200, html: `${loggedInListing()}<p>Diese Anzeige ist nicht mehr verfügbar.</p>` }
		},
		{
			name: 'other listing id on the page',
			check: 'listing_mismatch',
			listing: { status: 200, html: loggedInListing().replaceAll(LISTING_ID, '14491386') }
		},
		{
			name: 'other city (Ettlingen)',
			check: 'outside_karlsruhe',
			listing: { status: 200, html: loggedInListing().replace('76135 Karlsruhe Weststadt', '76275 Ettlingen') }
		},
		{
			name: 'non-WG-Gesucht host',
			check: 'url_not_allowed',
			seed: { listingUrl: 'https://www.kleinanzeigen.de/s-anzeige/x/14491385-199-9187' },
			listing: { status: 200, html: loggedInListing() }
		},
		{
			name: 'URL id differs from draft id',
			check: 'listing_id_mismatch',
			seed: { listingId: '14491386' },
			listing: { status: 200, html: loggedInListing() }
		},
		{
			name: 'poster mismatch',
			check: 'poster_mismatch',
			listing: { status: 200, html: loggedInListing().replace(`<div class="user-name">${RECIPIENT}</div>`, '<div class="user-name">M.K</div>') }
		}
	];

	for (const entry of cases) {
		const h = seed(entry.seed);
		try {
			const { worker, calls } = makeWorker();
			const error = await expectError(
				() =>
					runGuardedSend(h.ledger, h.id, {
						agent: 'freebuff-27',
						worker,
						pages: makePages(entry.listing)
					}),
				'pre_send_check_failed'
			);
			assert.equal(error.details.check, entry.check, entry.name);
			assert.equal(error.details.state, 'approved', entry.name);
			assert.equal(calls.length, 0, `${entry.name}: no browser command`);
			const record = h.ledger.get(h.id)!;
			assert.equal(record.state, 'approved', entry.name);
			const audit = h.ledger.auditEvents(h.id);
			assert.equal(audit.at(-1)?.event, 'pre_send_check_failed', entry.name);
			assert.match(audit.at(-1)?.reason ?? '', new RegExp(entry.check), entry.name);
		} finally {
			h.cleanup();
		}
	}
});

test('logged-out listing in logged-in mode: login_required, no browser batch, state stays approved', async () => {
	const h = seed();
	try {
		const { worker, calls } = makeWorker();
		const error = await expectError(
			() =>
				runGuardedSend(h.ledger, h.id, {
					agent: 'freebuff-27',
					worker,
					pages: makePages({ status: 200, html: LISTING_FIXTURE })
				}),
			'login_required'
		);
		assert.equal(error.details.state, 'approved');
		assert.equal(calls.length, 0);
		assert.equal(h.ledger.get(h.id)!.state, 'approved');
		const audit = h.ledger.auditEvents(h.id);
		assert.equal(audit.at(-1)?.event, 'login_required');
	} finally {
		h.cleanup();
	}
});

test('unapproved, mismatched approval, wrong hash and duplicate send refuse before any browser command', async () => {
	// Prepared draft: refused.
	const prepared = seed({ state: 'prepared' });
	try {
		const { worker, calls } = makeWorker();
		await expectError(
			() =>
				runGuardedSend(prepared.ledger, prepared.id, {
					agent: 'freebuff-27',
					worker,
					pages: makePages({ status: 200, html: loggedInListing() })
				}),
			'invalid_transition'
		);
		assert.equal(calls.length, 0);
		assert.equal(prepared.ledger.get(prepared.id)!.state, 'prepared');
	} finally {
		prepared.cleanup();
	}

	// Wrong approval reference and a tampered message hash: refused, no browser.
	const approved = seed();
	try {
		const { worker, calls } = makeWorker();
		await expectError(
			() =>
				runGuardedSend(approved.ledger, approved.id, {
					agent: 'freebuff-27',
					approvalRef: 'room-other',
					worker,
					pages: makePages({ status: 200, html: loggedInListing() })
				}),
			'approval_mismatch'
		);
		assert.equal(calls.length, 0);
		assert.equal(approved.ledger.get(approved.id)!.state, 'approved');

		const raw = new DatabaseSync(approved.ledger.dbPath);
		raw.prepare('UPDATE requests SET message_text = ? WHERE id = ?').run(`${MESSAGE} (changed)`, approved.id);
		raw.close();
		await expectError(
			() =>
				runGuardedSend(approved.ledger, approved.id, {
					agent: 'freebuff-27',
					worker,
					pages: makePages({ status: 200, html: loggedInListing() })
				}),
			'approval_mismatch'
		);
		assert.equal(calls.length, 0);
	} finally {
		approved.cleanup();
	}

	// Duplicate send after a verified send never clicks again.
	const done = seed();
	try {
		const { worker, calls } = makeWorker();
		await runGuardedSend(done.ledger, done.id, {
			agent: 'freebuff-27',
			worker,
			pages: makePages({ status: 200, html: loggedInListing() })
		});
		await expectError(
			() =>
				runGuardedSend(done.ledger, done.id, {
					agent: 'freebuff-27',
					worker,
					pages: makePages({ status: 200, html: loggedInListing() })
				}),
			'invalid_transition'
		);
		assert.equal(calls.length, 1);
	} finally {
		done.cleanup();
	}
});

test('worker error in the send batch is uncertain: terminal sent_unverified, never failed', async () => {
	const h = seed();
	try {
		const { worker, calls } = makeWorker({ result: { ok: false, code: 'tool_error', message: 'type failed' } });
		await expectError(
			() =>
				runGuardedSend(h.ledger, h.id, {
					agent: 'freebuff-27',
					worker,
					pages: makePages({ status: 200, html: loggedInListing() })
				}),
			'sent_unverified'
		);
		assert.equal(calls.length, 1);
		assert.equal(h.ledger.get(h.id)!.state, 'sent_unverified');
	} finally {
		h.cleanup();
	}
});

test('pre-send phone CDP failure with failedCommandIndex is released to approved, not sent_unverified', async () => {
	const h = seed();
	try {
		const { worker, calls } = makeWorker({
			result: { ok: false, code: 'tool_error', message: 'step 1: goto url - element not found', failedCommandIndex: 0 }
		});
		const error = await expectError(
			() =>
				runGuardedSend(h.ledger, h.id, {
					agent: 'freebuff-27',
					worker,
					pages: makePages({ status: 200, html: loggedInListing() })
				}),
			'login_required'
		);
		assert.equal(error.details.state, 'approved');
		assert.equal(calls.length, 1);
		assert.equal(h.ledger.get(h.id)!.state, 'approved');
		const events = h.ledger.auditEvents(h.id).map((event) => event.event);
		assert.ok(events.includes('send_error'));
		assert.ok(events.includes('login_required'));
	} finally {
		h.cleanup();
	}
});

test('messages parser matches checked thread markup and exact approved text', () => {
	const input = { recipientName: RECIPIENT, listingTitle: LISTING_TITLE, messageText: MESSAGE };
	const found = verifyMessageInThreads(
		messagesPage([{ conversationId: '123450001', messageId: '900000002' }]),
		input
	);
	assert.equal(found.found, true);
	assert.equal(found.threadUrl, 'https://www.wg-gesucht.de/nachricht.html?nachrichten-id=123450001');
	assert.equal(found.conversationId, '123450001');
	assert.equal(found.messageId, '900000002');
	assert.equal(found.messageTimestamp, SENT_AT);

	// Sanitized fixture of the logged-in thread page checked read-only on 2026-12-30.
	const fromFixture = verifyMessageInThreads(THREAD_FIXTURE, input);
	assert.equal(fromFixture.found, true);
	assert.equal(fromFixture.threadUrl, 'https://www.wg-gesucht.de/nachricht.html?nachrichten-id=123450007');
	assert.equal(fromFixture.conversationId, '123450007');
	assert.equal(fromFixture.messageId, '900000003');
	assert.equal(fromFixture.messageTimestamp, SENT_AT);
	const threadBody = THREAD_FIXTURE.replace(/<!--[\s\S]*?-->/g, '');
	assert.doesNotMatch(threadBody, /csrf|token|cookie|PHPSESSID|@/i);

	const otherRecipient = verifyMessageInThreads(messagesPage([{ recipient: 'A.B' }]), input);
	assert.equal(otherRecipient.found, false);
	assert.equal(otherRecipient.reason, 'recipient_not_found');

	const otherTitle = verifyMessageInThreads(messagesPage([{ title: 'Andere Wohnung' }]), input);
	assert.equal(otherTitle.found, false);
	assert.equal(otherTitle.reason, 'listing_title_not_found');

	const incoming = verifyMessageInThreads(messagesPage([{ direction: 'incoming' }]), input);
	assert.equal(incoming.found, false);
	assert.equal(incoming.reason, 'message_text_not_found');

	const missingTimestamp = verifyMessageInThreads(messagesPage([{ sentAt: null }]), input);
	assert.equal(missingTimestamp.found, false);
	assert.equal(missingTimestamp.reason, 'message_timestamp_missing');

	const badTimestamp = verifyMessageInThreads(messagesPage([{ sentAt: 'yesterday' }]), input);
	assert.equal(badTimestamp.found, false);
	assert.equal(badTimestamp.reason, 'message_timestamp_missing');

	const changedText = verifyMessageInThreads(messagesPage([{ message: `${MESSAGE}\nPS: anders` }]), input);
	assert.equal(changedText.found, false);
	assert.equal(changedText.reason, 'message_text_not_found');

	const earlierOutbound = verifyMessageInThreads(messagesPage([{ message: 'Guten Tag, ist das Zimmer noch frei?' }]), input);
	assert.equal(earlierOutbound.found, false);
	assert.equal(earlierOutbound.reason, 'message_text_not_found');

	const missingConversationId = verifyMessageInThreads(
		messagesPage([{}]).replace('id="conversation_id"', 'id="other_id"'),
		input
	);
	assert.equal(missingConversationId.found, false);
	assert.equal(missingConversationId.reason, 'conversation_id_missing');

	const missingContainer = verifyMessageInThreads(
		messagesPage([{}]).replace('id="messages_container"', 'id="other_container"'),
		input
	);
	assert.equal(missingContainer.found, false);
	assert.equal(missingContainer.reason, 'thread_not_found');

	assert.equal(verifyMessageInThreads('', input).reason, 'empty_page');
	assert.equal(verifyMessageInThreads('<html>Hallo</html>', input).reason, 'not_a_messages_page');

	// The bounded payload path applies the same recipient, title, exact text and
	// timestamp checks as the HTML parser.
	const payload = (spec: ThreadPayloadSpec) => threadPayload(spec) as any;
	const ok = verifyThreadPayload(payload({}), input);
	assert.equal(ok.found, true);
	assert.equal(ok.threadUrl, 'https://www.wg-gesucht.de/nachricht.html?nachrichten-id=123450007');
	assert.equal(ok.conversationId, '123450007');
	assert.equal(ok.messageId, MESSAGE_ID);
	assert.equal(ok.messageTimestamp, SENT_AT);
	assert.equal(verifyThreadPayload(payload({ recipient: 'A.B' }), input).reason, 'recipient_not_found');
	assert.equal(verifyThreadPayload(payload({ adCardText: 'Anzeige ohne Namen' }), input).reason, 'recipient_not_found');
	assert.equal(verifyThreadPayload(payload({ title: 'Andere Wohnung' }), input).reason, 'listing_title_not_found');
	assert.equal(
		verifyThreadPayload(payload({ messages: [{ text: `${MESSAGE}\nPS: anders` }] }), input).reason,
		'message_text_not_found'
	);
	assert.equal(
		verifyThreadPayload(payload({ messages: [{ timestamp: '' }] }), input).reason,
		'message_timestamp_missing'
	);
	for (const timestamp of ['vor 4 Minuten', 'vor 1 Stunde', 'vor 2 Tagen', 'gestern', 'gerade eben', '30.12.2026, 11:40']) {
		assert.equal(
			verifyThreadPayload(payload({ messages: [{ timestamp }] }), input).found,
			true,
			`expected valid timestamp: ${timestamp}`
		);
	}
	for (const timestamp of ['irgendwann', 'vor bald', 'vor 4 Minuten mal', '123']) {
		assert.equal(
			verifyThreadPayload(payload({ messages: [{ timestamp }] }), input).reason,
			'message_timestamp_missing',
			`expected invalid timestamp: ${timestamp}`
		);
	}
	assert.equal(verifyThreadPayload(payload({ conversationId: '' }), input).reason, 'conversation_id_missing');
	assert.equal(verifyThreadPayload(payload({ messages: [] }), input).reason, 'message_text_not_found');
});

test('contact selectors use the visible sticky button and unique modal link across narrow and desktop layouts', () => {
	// The real listing has three matching "Nachricht senden" anchors: hidden
	// modal, desktop #utilities_rhs, hidden .contact_box_sticky. At 960 px the
	// rhs column is hidden; the sticky button and modal link are the visible
	// contact target. Playwright strict mode needs one target, so the click
	// selectors are scoped and both guards require unique visible targets.
	assert.equal(CONTACT_OPEN_SELECTOR, '#ad_detail_contact_sticky');
	assert.equal(CONTACT_LINK_SELECTOR, "#ad_detail_contact_sticky_modal a.wgg-btn-primary[href*='nachricht-senden']");
	const anchors = LISTING_FIXTURE.match(/<a\b[^>]*href="[^"]*nachricht-senden[^"]*"[^>]*>/g) ?? [];
	assert.equal(anchors.length, 3);
	assert.equal(anchors.filter((tag) => /\bauth_required\b/.test(tag)).length, 3);
	const rhsStart = LISTING_FIXTURE.indexOf('<div id="utilities_rhs"');
	const modalStart = LISTING_FIXTURE.indexOf('id="ad_detail_contact_sticky_modal"');
	const stickyStart = LISTING_FIXTURE.indexOf('class="hidden-xs hidden-sm display-none noprint contact_box_sticky"');
	assert.ok(rhsStart > 0 && modalStart > rhsStart && stickyStart > modalStart);
	const countHrefs = (chunk: string) => (chunk.match(/href="[^"]*nachricht-senden/g) ?? []).length;
	assert.equal(countHrefs(LISTING_FIXTURE.slice(rhsStart, modalStart)), 1, 'one desktop #utilities_rhs link');
	assert.equal(countHrefs(LISTING_FIXTURE.slice(modalStart, stickyStart)), 1, 'one modal link');
	assert.equal(countHrefs(LISTING_FIXTURE.slice(stickyStart)), 1, 'one hidden sticky link');
	assert.match(LISTING_FIXTURE, /<div class="hidden-xs hidden-sm display-none noprint contact_box_sticky">/);
	assert.match(LISTING_FIXTURE, /<button id="ad_detail_contact_sticky"[^>]*data-target="#ad_detail_contact_sticky_modal"/);
	assert.match(LISTING_FIXTURE, /<div class="bottom_contact_box hidden-md hidden-lg noprint">/);
	assert.match(LISTING_FIXTURE, /<p class="mb0">Private:r Nutzer:in<\/p>/);
	const guard = buildPreSendGuardCommand(RECIPIENT);
	assert.ok(guard.includes('querySelectorAll'));
	assert.ok(guard.includes('.length!==1'));
	assert.ok(guard.includes('visible('));
	assert.ok(guard.includes(CONTACT_OPEN_SELECTOR));
	assert.ok(guard.includes(CONTACT_LINK_SELECTOR));
	assert.ok(!guard.includes('#utilities_rhs'));
	assert.ok(guard.includes('.rhs_contact_information .user_profile_info p.mb0'));
	assert.ok(guard.includes('.bottom_contact_box .user_profile_info p.mb0'));
	assert.ok(guard.includes(PRE_SEND_GUARD_MARKER));
	const readiness = buildReadinessCommand();
	assert.ok(readiness.includes(CONTACT_READY_MARKER));
	assert.ok(readiness.includes(PRE_SEND_READY_TIMEOUT_MARKER));
	assert.ok(readiness.includes(CONTACT_OPEN_SELECTOR));
	assert.ok(readiness.includes(CONTACT_LINK_SELECTOR));
	assert.ok(!readiness.includes('#utilities_rhs'));
	assert.ok(readiness.includes('MutationObserver'));
	assert.ok(readiness.includes('"load"'));
	assert.ok(readiness.includes('readystatechange'));
	assert.ok(readiness.includes(`timeoutMs=${READINESS_TIMEOUT_MS}`));
	assert.ok(readiness.startsWith('eval '));
	assert.ok(!readiness.split('\n').some((line) => line.startsWith('wait ')));
	const modalGuard = buildModalContactGuardCommand(RECIPIENT);
	assert.ok(modalGuard.includes(CONTACT_MODAL_GUARD_MARKER));
	assert.ok(modalGuard.includes(CONTACT_LINK_SELECTOR));
	assert.ok(modalGuard.includes('.bottom_contact_box .user_profile_info p.mb0'));
	assert.ok(modalGuard.includes('MutationObserver'));
	assert.ok(modalGuard.includes(PRE_SEND_GUARD_MARKER));
	assert.ok(modalGuard.includes(PRE_SEND_READY_TIMEOUT_MARKER));
	assert.ok(modalGuard.includes(`timeoutMs=${MODAL_READINESS_TIMEOUT_MS}`));
	assert.match(LISTING_FIXTURE, /class="[^"]*\bwgg-btn-primary\b[^"]*"[^>]*href="https:\/\/www\.wg-gesucht\.de\/nachricht-senden\/wg-zimmer-in-Karlsruhe-Weststadt\.14491385\.html"/);
	assert.equal(MESSAGE_FIELD_SELECTOR, '#message_input');
	assert.equal(SUBMIT_BUTTON_SELECTOR, '#messenger_form button[type=submit]');

	// Sanitized fixture of the logged-in contact page checked read-only on 2026-12-30.
	assert.match(CONTACT_FIXTURE, /<form id="messenger_form"/);
	assert.match(CONTACT_FIXTURE, /<label for="message_input">Nachricht schreiben:<\/label>/);
	assert.match(CONTACT_FIXTURE, /<textarea id="message_input"[^>]*name="content"[^>]*maxlength="10000"/);
	assert.match(CONTACT_FIXTURE, /<button class="[^"]*\bwgg-btn-primary\b[^"]*" type="submit">Senden<\/button>/);
	assert.match(CONTACT_FIXTURE, /<div id="sec_advice" class="modal fade noprint in" role="dialog">/);
	assert.match(CONTACT_FIXTURE, /<button id="sec_advice_submit_button"[^>]*>Ich habe die Sicherheitstipps gelesen<\/button>/);
	// No private data or secrets in the fixture.
	const contactBody = CONTACT_FIXTURE.replace(/<!--[\s\S]*?-->/g, '');
	assert.doesNotMatch(contactBody, /csrf|token|cookie|PHPSESSID|@/i);

	// The single batch uses the real Browser MCP grammar: quoted targets, wait
	// for the contact page, fill (not the selector-taking type form), quoted
	// click, then the list and thread-page verification evals.
	const commands = buildSendCommands(LISTING_URL, MESSAGE, RECIPIENT, LISTING_TITLE);
	assert.deepEqual(commands, [
		`goto ${LISTING_URL}`,
		WG_VIEWPORT_COMMAND,
		buildReadinessCommand(),
		buildPreSendGuardCommand(RECIPIENT),
		`click ${JSON.stringify(CONTACT_OPEN_SELECTOR)}`,
		buildModalContactGuardCommand(RECIPIENT),
		`click ${JSON.stringify(CONTACT_LINK_SELECTOR)}`,
		'wait 3000',
		`fill ${JSON.stringify(MESSAGE_FIELD_SELECTOR)} ${JSON.stringify(MESSAGE)}`,
		`click ${JSON.stringify(SUBMIT_BUTTON_SELECTOR)}`,
		'wait 3000',
		`goto ${MESSAGES_URL}`,
		'wait 3500',
		buildOpenThreadCommand(LISTING_TITLE),
		'wait 3500',
		THREAD_VERIFICATION_EVAL_COMMAND,
		'wait 2500',
		THREAD_VERIFICATION_EVAL_COMMAND
	]);
	assert.ok(buildPreSendGuardCommand(RECIPIENT).includes('.contact_box_sticky'));
	assert.ok(buildPreSendGuardCommand(RECIPIENT).includes(PRE_SEND_GUARD_MARKER));
});

test('one batch in one tab against the fake Browser MCP daemon: send, open thread page, verify, one tab open and close', async () => {
	const sandbox = makeSandbox();
	let proc: Awaited<ReturnType<typeof startWorker>> | null = null;
	const dir = mkdtempSync(join(tmpdir(), 'housing-wg-send-daemon-'));
	const ledger = new HousingLedger({ stateDir: join(dir, 'state') });
	try {
		const payloadFile = join(dir, 'thread-verification-payload.json');
		writeFileSync(payloadFile, JSON.stringify(threadPayload()), 'utf8');
		proc = await startWorker(sandbox, {
			FAKE_MCP_EVAL_RESULT: payloadFile,
			FAKE_MCP_FAST_WAITS: '1'
		});

		const prepared = ledger.prepare(
			{
				platform: 'wg-gesucht',
				listingUrl: LISTING_URL,
				listingId: LISTING_ID,
				recipientName: RECIPIENT,
				purpose: 'mietangebot',
				messageText: MESSAGE
			},
			{ actor: 'freebuff-27' }
		);
		const approved = ledger.approve(
			prepared.request.id,
			{ approvalRef: 'room-messages-3408-3434', approver: 'michael', messageSha256: prepared.request.message_sha256 },
			{ actor: 'michael' }
		);

		const result = await runGuardedSend(ledger, approved.id, {
			agent: 'freebuff-27',
			actor: 'freebuff-27',
			worker: createWorkerPort({ home: sandbox.home }),
			pages: makePages({ status: 200, html: LISTING_FIXTURE }),
			listingCheck: 'public'
		});
		assert.equal(result.status, 'verified');
		assert.equal(result.threadUrl, `https://www.wg-gesucht.de/nachricht.html?nachrichten-id=${CONVERSATION_ID}`);
		assert.equal(result.conversationId, CONVERSATION_ID);
		assert.equal(result.messageId, MESSAGE_ID);
		assert.equal(result.messageTimestamp, SENT_AT);
		assert.equal(ledger.get(approved.id)!.state, 'verified');
		assert.equal(ledger.get(approved.id)!.verified_thread_url, result.threadUrl);

		const fake = readFakeState(sandbox);
		assert.equal(fake.sentMessages.length, 1);
		assert.equal(fake.sentMessages[0].message, MESSAGE);
		assert.equal(fake.sentMessages[0].adUrl, LISTING_URL);
		assert.equal(fake.tabs.length, 0);
		assert.equal(fake.maxOpenTabs, 1);

		const log = readLog(sandbox);
		const events = log.map((entry) => entry.event);
		assert.equal(events.filter((event) => event === 'tab_open').length, 1);
		assert.equal(events.filter((event) => event === 'tab_close').length, 1);
		assert.equal(events.filter((event) => event === 'form_open').length, 1);
		assert.equal(events.filter((event) => event === 'form_fill').length, 1);
		assert.equal(events.filter((event) => event === 'form_submit_click').length, 1);
		// The same tab navigated from the conversation list to the thread page.
		const threadNavigation = log.find(
			(entry) => entry.event === 'navigate' && String(entry.url).includes('/nachricht.html?nachrichten-id=')
		);
		assert.ok(threadNavigation, 'thread page was opened in the same tab');
		assert.match(String(threadNavigation.url), new RegExp(`nachrichten-id=${CONVERSATION_ID}`));
	} finally {
		await stopWorkerProc(proc);
		ledger.close();
		rmSync(dir, { recursive: true, force: true });
		cleanupSandbox(sandbox);
	}
});

test('fake daemon cap truncation ends sent_unverified, not verified', async () => {
	const sandbox = makeSandbox();
	let proc: Awaited<ReturnType<typeof startWorker>> | null = null;
	const dir = mkdtempSync(join(tmpdir(), 'housing-wg-send-daemon-'));
	const ledger = new HousingLedger({ stateDir: join(dir, 'state') });
	try {
		const payloadFile = join(dir, 'thread-verification-payload.json');
		writeFileSync(payloadFile, JSON.stringify(threadPayload()), 'utf8');
		proc = await startWorker(sandbox, {
			FAKE_MCP_EVAL_RESULT: payloadFile,
			FAKE_MCP_EVAL_MAX_CHARS: '60',
			FAKE_MCP_FAST_WAITS: '1'
		});
		const prepared = ledger.prepare(
			{
				platform: 'wg-gesucht',
				listingUrl: LISTING_URL,
				listingId: LISTING_ID,
				recipientName: RECIPIENT,
				purpose: 'mietangebot',
				messageText: MESSAGE
			},
			{ actor: 'freebuff-27' }
		);
		const approved = ledger.approve(
			prepared.request.id,
			{ approvalRef: 'room-messages-3408-3434', approver: 'michael', messageSha256: prepared.request.message_sha256 },
			{ actor: 'michael' }
		);
		const error = await expectError(
			() =>
				runGuardedSend(ledger, approved.id, {
					agent: 'freebuff-27',
					worker: createWorkerPort({ home: sandbox.home }),
					pages: makePages({ status: 200, html: LISTING_FIXTURE }),
					listingCheck: 'public'
				}),
			'sent_unverified'
		);
		assert.equal(error.details.reason, 'verification_payload_invalid');
		assert.equal(ledger.get(approved.id)!.state, 'sent_unverified');
		assert.equal(readFakeState(sandbox).sentMessages.length, 1);
	} finally {
		await stopWorkerProc(proc);
		ledger.close();
		rmSync(dir, { recursive: true, force: true });
		cleanupSandbox(sandbox);
	}
});

test('fake daemon logged-out batch stops at the pre-click guard: one tab, login_required, draft stays approved', async () => {
	const sandbox = makeSandbox();
	let proc: Awaited<ReturnType<typeof startWorker>> | null = null;
	const dir = mkdtempSync(join(tmpdir(), 'housing-wg-send-daemon-'));
	const ledger = new HousingLedger({ stateDir: join(dir, 'state') });
	try {
		proc = await startWorker(sandbox, { FAKE_MCP_LOGGED_OUT: '1', FAKE_MCP_FAST_WAITS: '1' });
		const prepared = ledger.prepare(
			{
				platform: 'wg-gesucht',
				listingUrl: LISTING_URL,
				listingId: LISTING_ID,
				recipientName: RECIPIENT,
				purpose: 'mietangebot',
				messageText: MESSAGE
			},
			{ actor: 'freebuff-27' }
		);
		const approved = ledger.approve(
			prepared.request.id,
			{ approvalRef: 'room-messages-3408-3434', approver: 'michael', messageSha256: prepared.request.message_sha256 },
			{ actor: 'michael' }
		);
		const error = await expectError(
			() =>
				runGuardedSend(ledger, approved.id, {
					agent: 'freebuff-27',
					worker: createWorkerPort({ home: sandbox.home }),
					pages: makePages({ status: 200, html: LISTING_FIXTURE }),
					listingCheck: 'public'
				}),
			'login_required'
		);
		assert.equal(error.details.state, 'approved');
		assert.equal(ledger.get(approved.id)!.state, 'approved');
		const fake = readFakeState(sandbox);
		assert.equal(fake.sentMessages.length, 0);
		assert.equal(fake.tabs.length, 0);
		assert.equal(fake.maxOpenTabs, 1);
		const events = readLog(sandbox).map((entry) => entry.event);
		assert.equal(events.filter((event) => event === 'tab_open').length, 1);
		assert.equal(events.filter((event) => event === 'tab_close').length, 1);
		assert.ok(!events.includes('form_open'));
		assert.ok(!events.includes('form_fill'));
		assert.ok(!events.includes('form_submit_click'));
		const audit = ledger.auditEvents(approved.id).map((event) => event.event);
		assert.deepEqual(audit, ['prepared', 'approved', 'send_started', 'login_required']);
	} finally {
		await stopWorkerProc(proc);
		ledger.close();
		rmSync(dir, { recursive: true, force: true });
		cleanupSandbox(sandbox);
	}
});

test('fake daemon zero or multiple visible contact targets stop at the pre-click guard before any click, fill or submit', async () => {
	const cases = [
		{ name: 'modal-link-none', env: { FAKE_MCP_WG_CONTACT_LINK_MODE: 'none' } },
		{ name: 'modal-link-multiple', env: { FAKE_MCP_WG_CONTACT_LINK_MODE: 'multiple' } },
		{ name: 'sticky-open-none', env: { FAKE_MCP_WG_CONTACT_OPEN_MODE: 'none' } },
		{ name: 'sticky-open-multiple', env: { FAKE_MCP_WG_CONTACT_OPEN_MODE: 'multiple' } }
	];
	for (const testCase of cases) {
		const mode = testCase.name;
		const sandbox = makeSandbox();
		let proc: Awaited<ReturnType<typeof startWorker>> | null = null;
		const dir = mkdtempSync(join(tmpdir(), 'housing-wg-send-daemon-'));
		const ledger = new HousingLedger({ stateDir: join(dir, 'state') });
		try {
			proc = await startWorker(sandbox, {
				...testCase.env,
				FAKE_MCP_FAST_WAITS: '1'
			});
			const prepared = ledger.prepare(
				{
					platform: 'wg-gesucht',
					listingUrl: LISTING_URL,
					listingId: LISTING_ID,
					recipientName: RECIPIENT,
					purpose: 'mietangebot',
					messageText: MESSAGE
				},
				{ actor: 'freebuff-27' }
			);
			const approved = ledger.approve(
				prepared.request.id,
				{ approvalRef: 'room-messages-3408-3434', approver: 'michael', messageSha256: prepared.request.message_sha256 },
				{ actor: 'michael' }
			);
			const error = await expectError(
				() =>
					runGuardedSend(ledger, approved.id, {
						agent: 'freebuff-27',
						worker: createWorkerPort({ home: sandbox.home }),
						pages: makePages({ status: 200, html: LISTING_FIXTURE }),
						listingCheck: 'public'
					}),
				'login_required'
			);
			assert.equal(error.details.state, 'approved', mode);
			assert.equal(ledger.get(approved.id)!.state, 'approved', mode);
			const fake = readFakeState(sandbox);
			assert.equal(fake.sentMessages.length, 0, mode);
			assert.equal(fake.tabs.length, 0, mode);
			const events = readLog(sandbox).map((entry) => entry.event);
			assert.equal(events.filter((event) => event === 'tab_open').length, 1, mode);
			assert.equal(events.filter((event) => event === 'tab_close').length, 1, mode);
			assert.ok(events.includes('readiness_check'), `${mode}: readiness ran before the guard`);
			assert.ok(events.includes('guard_check'), `${mode}: guard ran before any click`);
			assert.ok(!events.includes('contact_modal_open'), `${mode}: no contact-open click`);
			assert.ok(!events.includes('form_open'), `${mode}: no contact click`);
			assert.ok(!events.includes('form_fill'), `${mode}: no fill`);
			assert.ok(!events.includes('form_submit_click'), `${mode}: no submit`);
			const audit = ledger.auditEvents(approved.id).map((event) => event.event);
			assert.deepEqual(audit, ['prepared', 'approved', 'send_started', 'login_required'], mode);
		} finally {
			await stopWorkerProc(proc);
			ledger.close();
			rmSync(dir, { recursive: true, force: true });
			cleanupSandbox(sandbox);
		}
	}
});

test('fake daemon at 960 px narrow viewport uses the visible sticky contact button and modal link', async () => {
	const sandbox = makeSandbox();
	let proc: Awaited<ReturnType<typeof startWorker>> | null = null;
	const dir = mkdtempSync(join(tmpdir(), 'housing-wg-send-daemon-'));
	const ledger = new HousingLedger({ stateDir: join(dir, 'state') });
	try {
		const payloadFile = join(dir, 'thread-verification-payload.json');
		writeFileSync(payloadFile, JSON.stringify(threadPayload()), 'utf8');
		proc = await startWorker(sandbox, {
			FAKE_MCP_EVAL_RESULT: payloadFile,
			FAKE_MCP_FAST_WAITS: '1',
			FAKE_MCP_WG_VIEWPORT: 'narrow'
		});
		const prepared = ledger.prepare(
			{
				platform: 'wg-gesucht',
				listingUrl: LISTING_URL,
				listingId: LISTING_ID,
				recipientName: RECIPIENT,
				purpose: 'mietangebot',
				messageText: MESSAGE
			},
			{ actor: 'freebuff-27' }
		);
		const approved = ledger.approve(
			prepared.request.id,
			{ approvalRef: 'room-messages-3408-3434', approver: 'michael', messageSha256: prepared.request.message_sha256 },
			{ actor: 'michael' }
		);
		const result = await runGuardedSend(ledger, approved.id, {
			agent: 'freebuff-27',
			worker: createWorkerPort({ home: sandbox.home }),
			pages: makePages({ status: 200, html: LISTING_FIXTURE }),
			listingCheck: 'public'
		});
		assert.equal(result.status, 'verified');
		assert.equal(ledger.get(approved.id)!.state, 'verified');
		const fake = readFakeState(sandbox);
		assert.equal(fake.sentMessages.length, 1);
		assert.equal(fake.tabs.length, 0);
		assert.equal(fake.maxOpenTabs, 1);
		const events = readLog(sandbox).map((entry) => entry.event);
		assert.equal(events.filter((event) => event === 'readiness_check').length, 1);
		assert.equal(events.filter((event) => event === 'guard_check').length, 2);
		assert.equal(events.filter((event) => event === 'contact_modal_open').length, 1);
		assert.equal(events.filter((event) => event === 'form_open').length, 1);
		assert.equal(events.filter((event) => event === 'form_submit_click').length, 1);
		assert.ok(events.indexOf('readiness_check') < events.indexOf('guard_check'));
		assert.ok(events.indexOf('guard_check') < events.indexOf('contact_modal_open'));
		assert.ok(events.indexOf('contact_modal_open') < events.indexOf('form_open'));
		assert.ok(events.indexOf('form_open') < events.indexOf('form_submit_click'));
	} finally {
		await stopWorkerProc(proc);
		ledger.close();
		rmSync(dir, { recursive: true, force: true });
		cleanupSandbox(sandbox);
	}
});

test('fake daemon readiness timeout is a safe pre-click release back to approved, not sent_unverified', async () => {
	const sandbox = makeSandbox();
	let proc: Awaited<ReturnType<typeof startWorker>> | null = null;
	const dir = mkdtempSync(join(tmpdir(), 'housing-wg-send-daemon-'));
	const ledger = new HousingLedger({ stateDir: join(dir, 'state') });
	try {
		proc = await startWorker(sandbox, {
			FAKE_MCP_WG_READY_MODE: 'timeout',
			FAKE_MCP_FAST_WAITS: '1'
		});
		const prepared = ledger.prepare(
			{
				platform: 'wg-gesucht',
				listingUrl: LISTING_URL,
				listingId: LISTING_ID,
				recipientName: RECIPIENT,
				purpose: 'mietangebot',
				messageText: MESSAGE
			},
			{ actor: 'freebuff-27' }
		);
		const approved = ledger.approve(
			prepared.request.id,
			{ approvalRef: 'room-messages-3408-3434', approver: 'michael', messageSha256: prepared.request.message_sha256 },
			{ actor: 'michael' }
		);
		const error = await expectError(
			() =>
				runGuardedSend(ledger, approved.id, {
					agent: 'freebuff-27',
					worker: createWorkerPort({ home: sandbox.home }),
					pages: makePages({ status: 200, html: LISTING_FIXTURE }),
					listingCheck: 'public'
				}),
			'login_required'
		);
		assert.equal(error.details.state, 'approved');
		assert.equal(ledger.get(approved.id)!.state, 'approved');
		const fake = readFakeState(sandbox);
		assert.equal(fake.sentMessages.length, 0);
		assert.equal(fake.tabs.length, 0);
		assert.equal(fake.maxOpenTabs, 1);
		const events = readLog(sandbox).map((entry) => entry.event);
		assert.equal(events.filter((event) => event === 'tab_open').length, 1);
		assert.equal(events.filter((event) => event === 'tab_close').length, 1);
		assert.ok(!events.includes('readiness_check'));
		assert.ok(!events.includes('guard_check'));
		assert.ok(!events.includes('contact_modal_open'));
		assert.ok(!events.includes('form_open'));
		assert.ok(!events.includes('form_fill'));
		assert.ok(!events.includes('form_submit_click'));
		const audit = ledger.auditEvents(approved.id).map((event) => event.event);
		assert.deepEqual(audit, ['prepared', 'approved', 'send_started', 'login_required']);
	} finally {
		await stopWorkerProc(proc);
		ledger.close();
		rmSync(dir, { recursive: true, force: true });
		cleanupSandbox(sandbox);
	}
});

test('classifySendBatchFailure records pre-click contact-link ambiguity separately from post-click failures', () => {
	const commands = buildSendCommands(LISTING_URL, MESSAGE, RECIPIENT, LISTING_TITLE);
	const strict = classifySendBatchFailure(
		{
			ok: false,
			code: 'tool_error',
			message:
				`✗ step 6: click ${JSON.stringify(CONTACT_LINK_SELECTOR)} — ${CONTACT_LINK_SELECTOR} matched 3 elements. Use a ref from \`snapshot -i\`, add { exact: true }, or pick one with .first() or .nth(i)\n` +
				`Page: ${LISTING_URL} — "12 m2 – Helles WG-Zimmer in der Weststadt"`
		},
		commands,
		MESSAGE
	);
	assert.equal(strict.failedCommandIndex, 6);
	assert.equal(strict.failedCommandKind, 'click');
	assert.equal(strict.failureStage, 'contact_click_not_executed');
	assert.equal(strict.preSendProof, true);
	assert.match(strict.workerError, /matched 3 elements/);

	// Viewport override, readiness, guards and modal prep failures before the
	// contact click are pre-send proof too.
	for (const { index, kind } of [
		{ index: 1, kind: 'cdp' },
		{ index: 2, kind: 'eval' },
		{ index: 3, kind: 'eval' },
		{ index: 4, kind: 'click' },
		{ index: 5, kind: 'eval' }
	]) {
		const pre = classifySendBatchFailure(
			{ ok: false, code: 'tool_error', message: `✗ step ${index}: ${commands[index]} — ReferenceError: document is not defined` },
			commands,
			MESSAGE
		);
		assert.equal(pre.failedCommandIndex, index);
		assert.equal(pre.failedCommandKind, kind);
		assert.equal(pre.failureStage, 'before_contact_click');
		assert.equal(pre.preSendProof, true);
	}

	// A failure after the submit click (for example the open-thread eval) is never pre-send proof.
	const post = classifySendBatchFailure(
		{ ok: false, code: 'tool_error', message: `✗ step 13: ${commands[13]} — Error: POST_SEND_THREAD_NOT_FOUND` },
		commands,
		MESSAGE
	);
	assert.equal(post.failedCommandIndex, 13);
	assert.equal(post.failureStage, 'after_contact_click');
	assert.equal(post.preSendProof, false);

	// Unknown/generic errors are not proof either.
	const unknown = classifySendBatchFailure(
		{ ok: false, code: 'tool_error', message: 'browser worker crashed' },
		commands,
		MESSAGE
	);
	assert.equal(unknown.failedCommandIndex, null);
	assert.equal(unknown.failureStage, 'unknown');
	assert.equal(unknown.preSendProof, false);
});

test('default Browser MCP args enable the CDP capability used for the send viewport', () => {
	const args = defaultMcpArgs();
	assert.deepEqual(args.slice(-2), ['--caps', 'cdp']);
	assert.equal(args[args.length - 3], '@browsermcp/mcp@latest');
});

test('fake daemon at desktop width rejects readiness before the CDP viewport override', async () => {
	const sandbox = makeSandbox();
	let proc: Awaited<ReturnType<typeof startWorker>> | null = null;
	try {
		proc = await startWorker(sandbox, {
			FAKE_MCP_WG_VIEWPORT: 'desktop',
			FAKE_MCP_FAST_WAITS: '1'
		});
		const worker = createWorkerPort({ home: sandbox.home });
		const result = await worker.run(
			'freebuff-27',
			[`goto ${LISTING_URL}`, buildReadinessCommand()],
			{ blockedUrlPatterns: ['cuba.html'] }
		);
		assert.equal(result.ok, false);
		assert.match(result.message ?? '', new RegExp(PRE_SEND_READY_TIMEOUT_MARKER));
		const events = readLog(sandbox).map((entry) => entry.event);
		assert.ok(!events.includes('viewport_override'));
		assert.ok(!events.includes('readiness_check'));
		assert.equal(readFakeState(sandbox).tabs.length, 0);
	} finally {
		await stopWorkerProc(proc);
		cleanupSandbox(sandbox);
	}
});

test('fake daemon at desktop width succeeds because the send batch applies the 960x1040 CDP viewport', async () => {
	const sandbox = makeSandbox();
	let proc: Awaited<ReturnType<typeof startWorker>> | null = null;
	const dir = mkdtempSync(join(tmpdir(), 'housing-wg-send-daemon-'));
	const ledger = new HousingLedger({ stateDir: join(dir, 'state') });
	try {
		const payloadFile = join(dir, 'thread-verification-payload.json');
		writeFileSync(payloadFile, JSON.stringify(threadPayload()), 'utf8');
		proc = await startWorker(sandbox, {
			FAKE_MCP_EVAL_RESULT: payloadFile,
			FAKE_MCP_FAST_WAITS: '1',
			FAKE_MCP_WG_VIEWPORT: 'desktop'
		});
		const prepared = ledger.prepare(
			{
				platform: 'wg-gesucht',
				listingUrl: LISTING_URL,
				listingId: LISTING_ID,
				recipientName: RECIPIENT,
				purpose: 'mietangebot',
				messageText: MESSAGE
			},
			{ actor: 'freebuff-27' }
		);
		const approved = ledger.approve(
			prepared.request.id,
			{ approvalRef: 'room-messages-3408-3434', approver: 'michael', messageSha256: prepared.request.message_sha256 },
			{ actor: 'michael' }
		);
		const result = await runGuardedSend(ledger, approved.id, {
			agent: 'freebuff-27',
			worker: createWorkerPort({ home: sandbox.home }),
			pages: makePages({ status: 200, html: LISTING_FIXTURE }),
			listingCheck: 'public'
		});
		assert.equal(result.status, 'verified');
		assert.equal(ledger.get(approved.id)!.state, 'verified');
		const events = readLog(sandbox).map((entry) => entry.event);
		assert.equal(events.filter((event) => event === 'viewport_override').length, 1);
		assert.ok(events.indexOf('viewport_override') < events.indexOf('readiness_check'));
		assert.equal(readFakeState(sandbox).tabs.length, 0);
	} finally {
		await stopWorkerProc(proc);
		ledger.close();
		rmSync(dir, { recursive: true, force: true });
		cleanupSandbox(sandbox);
	}
});
