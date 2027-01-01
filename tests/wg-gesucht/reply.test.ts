// Offline tests for the guarded WG-Gesucht existing-thread reply path and the
// long-message verification hash. No network, no browser, no real account.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HousingToolsetError, isHousingToolsetError } from '../../src/core/errors.ts';
import { HousingLedger, type RequestRecord } from '../../src/core/ledger.ts';
import {
	messageTextSha256,
	normalizeMessageText,
	parseThreadVerificationPayload,
	verifyThreadPayload
} from '../../src/platforms/wg-gesucht/messages.ts';
import {
	LIST_WAIT_MS,
	MESSAGES_URL,
	OPEN_REPLY_THREAD_MARKER,
	PRE_SEND_GUARD_MARKER,
	REPLY_MESSAGE_FIELD_SELECTOR,
	REPLY_PRE_SEND_GUARD_MARKER,
	REPLY_SUBMIT_BUTTON_SELECTOR,
	REPLY_THREAD_NOT_UNIQUE_MARKER,
	SEND_WAIT_MS,
	THREAD_RETRY_WAIT_MS,
	THREAD_VERIFICATION_EVAL_COMMAND,
	THREAD_WAIT_MS,
	WG_REPLY_SUBMIT_COMMAND_INDEX,
	buildOpenReplyThreadCommand,
	buildOpenThreadCommand,
	buildReplyCommands,
	buildReplyPreSendGuardCommand,
	classifyReplyBatchFailure,
	isReplyPreSendGateFailure,
	runGuardedSend,
	type PageReadResult,
	type SendPagePort,
	type SendWorkerPort,
	type WorkerRunResult
} from '../../src/platforms/wg-gesucht/send.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const THREAD_FIXTURE = readFileSync(join(ROOT, 'fixtures', 'wg-gesucht', 'thread.html'), 'utf8');
const LISTING_FIXTURE = readFileSync(join(ROOT, 'fixtures', 'wg-gesucht', 'listing-weststadt.html'), 'utf8');
// The followup path must not require a contact button: after the first
// message the listing shows "Unterhaltung ansehen" instead.
const LISTING_WITHOUT_CONTACT = LISTING_FIXTURE.replaceAll('nachricht-senden', 'contact-disabled');

const LISTING_URL = 'https://www.wg-gesucht.de/wg-zimmer-in-Karlsruhe-Weststadt.14491385.html';
const LISTING_ID = '14491385';
const RECIPIENT = 'Jonas Huber';
const LISTING_TITLE = '12 m2 – Helles WG-Zimmer in der Weststadt | 3er-WG im Neustart | 350 €';
const CONVERSATION_ID = '661115269';
const MESSAGE_ID = '1738135989';
const MESSAGE = [
	'Guten Tag,',
	'',
	'ergänzend zu meiner Nachricht: Die vorausgefüllte Mietangebot-Vorlage auf meiner Website finden Sie hier:',
	'https://michaelbanucu.is-a.dev/housing/mietangebot?lang=de#offer=example',
	'',
	'Vielen Dank und freundliche Grüße',
	'Michael Banucu'
].join('\n');
const SENT_AT = '01.01.2027';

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

function threadPayload(spec: ThreadPayloadSpec = {}): Record<string, unknown> {
	const conversationId = spec.conversationId ?? CONVERSATION_ID;
	const title = spec.title ?? LISTING_TITLE;
	const recipient = spec.recipient ?? RECIPIENT;
	const adCardText = spec.adCardText === undefined ? `${title}\nAnzeige\n${recipient}` : spec.adCardText;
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

function makePages(listing: PageReadResult): SendPagePort {
	return {
		async readListingHtml() {
			return listing;
		}
	};
}

type Harness = {
	ledger: HousingLedger;
	id: string;
	record: RequestRecord;
	cleanup: () => void;
};

function seedFollowup(messageText: string = MESSAGE): Harness {
	const dir = mkdtempSync(join(tmpdir(), 'housing-wg-reply-'));
	const ledger = new HousingLedger({ stateDir: dir });
	const prepared = ledger.prepare(
		{
			platform: 'wg-gesucht',
			listingUrl: LISTING_URL,
			listingId: LISTING_ID,
			recipientName: RECIPIENT,
			purpose: 'followup',
			messageText
		},
		{ actor: 'hermes' }
	);
	const approved = ledger.approve(
		prepared.request.id,
		{ approvalRef: 'poll-111', approver: 'Michael', messageSha256: prepared.request.message_sha256 },
		{ actor: 'hermes' }
	);
	return {
		ledger,
		id: approved.id,
		record: approved,
		cleanup: () => {
			ledger.close();
			rmSync(dir, { recursive: true, force: true });
		}
	};
}

function makeWorker(
	options: { result?: WorkerRunResult; payload?: Record<string, unknown> } = {}
): { worker: SendWorkerPort; calls: string[][] } {
	const calls: string[][] = [];
	const worker: SendWorkerPort = {
		async run(_agent, commands) {
			calls.push([...commands]);
			if (options.result) return options.result;
			const outputs = ['page loaded', 'waited', 'opened reply thread', 'waited', 'reply_ready', 'filled', 'clicked', 'waited'];
			outputs.push(JSON.stringify(options.payload ?? threadPayload()));
			return { ok: true, outputs };
		}
	};
	return { worker, calls };
}

async function expectToolsetError(fn: () => Promise<unknown>, code: string): Promise<HousingToolsetError> {
	try {
		await fn();
	} catch (error) {
		assert.ok(isHousingToolsetError(error), `expected HousingToolsetError, got ${String(error)}`);
		assert.equal(error.code, code, error.message);
		return error;
	}
	assert.fail(`expected error ${code}`);
}

test('followup uses the guarded existing-thread reply batch and verifies in the same thread', async () => {
	const h = seedFollowup();
	try {
		const { worker, calls } = makeWorker();
		const result = await runGuardedSend(h.ledger, h.id, {
			agent: 'hermes',
			actor: 'hermes',
			worker,
			pages: makePages({ status: 200, html: LISTING_WITHOUT_CONTACT }),
			listingCheck: 'public'
		});

		assert.equal(result.status, 'verified');
		assert.equal(result.threadUrl, `https://www.wg-gesucht.de/nachricht.html?nachrichten-id=${CONVERSATION_ID}`);
		assert.equal(result.conversationId, CONVERSATION_ID);
		assert.equal(result.messageId, MESSAGE_ID);
		assert.equal(result.messageTimestamp, SENT_AT);
		assert.equal(h.ledger.get(h.id)!.state, 'verified');
		assert.equal(calls.length, 1);

		const commands = calls[0];
		assert.equal(commands.length, 15);
		assert.equal(commands[0], `goto ${MESSAGES_URL}`);
		assert.equal(commands[1], `wait ${LIST_WAIT_MS}`);
		assert.equal(commands[2], buildOpenReplyThreadCommand(LISTING_TITLE));
		assert.equal(commands[3], `wait ${THREAD_WAIT_MS}`);
		assert.equal(commands[4], buildReplyPreSendGuardCommand(RECIPIENT, LISTING_TITLE));
		assert.equal(commands[5], `fill ${JSON.stringify(REPLY_MESSAGE_FIELD_SELECTOR)} ${JSON.stringify(MESSAGE)}`);
		assert.equal(commands[6], `click ${JSON.stringify(REPLY_SUBMIT_BUTTON_SELECTOR)}`);
		assert.equal(commands[7], `wait ${SEND_WAIT_MS}`);
		assert.equal(commands[8], `goto ${MESSAGES_URL}`);
		assert.equal(commands[9], `wait ${LIST_WAIT_MS}`);
		assert.equal(commands[10], buildOpenThreadCommand(LISTING_TITLE));
		assert.equal(commands[11], `wait ${THREAD_WAIT_MS}`);
		assert.equal(commands[12], THREAD_VERIFICATION_EVAL_COMMAND);
		assert.equal(commands[13], `wait ${THREAD_RETRY_WAIT_MS}`);
		assert.equal(commands[14], THREAD_VERIFICATION_EVAL_COMMAND);

		// The reply path never goes through the listing contact form and never
		// submits or calls an internal endpoint.
		assert.ok(commands[2].includes(OPEN_REPLY_THREAD_MARKER));
		assert.ok(commands[2].includes('matches.length!==1'));
		assert.ok(commands[2].includes(REPLY_THREAD_NOT_UNIQUE_MARKER));
		assert.ok(commands[4].includes(REPLY_PRE_SEND_GUARD_MARKER));
		assert.ok(commands[4].includes('#message_input_container input#conversation_id'));
		assert.ok(commands[4].includes('.conversation_ad_card_title'));
		assert.ok(commands[4].includes('card.innerText||card.textContent'));
		assert.ok(commands[4].includes('#message_input_container textarea#message_input'));
		assert.ok(commands[4].includes('#message_input_container button[type=submit]'));
		assert.ok(commands[4].includes(JSON.stringify(RECIPIENT.toLowerCase())));
		assert.ok(commands[4].includes(JSON.stringify(LISTING_TITLE.toLowerCase())));
		for (const line of commands) {
			assert.doesNotMatch(line, /#messenger_form|nachricht-senden|#ad_detail_contact_sticky|\/api\/|qs\.php/i);
		}

		// The fixture carries the markup the guard and reply selectors depend on.
		assert.match(THREAD_FIXTURE, /id="message_input_container"/);
		assert.match(THREAD_FIXTURE, /id="message_input"/);
		assert.match(THREAD_FIXTURE, /id="conversation_id"/);
		assert.match(THREAD_FIXTURE, /class="conversation_ad_card_title/);
		assert.match(THREAD_FIXTURE, /type="submit"/);
	} finally {
		h.cleanup();
	}
});

test('reply pre-send guard failure releases the draft to approved with pre_send_check_failed', async () => {
	for (const failedIndex of [2, 4, 5]) {
		const h = seedFollowup();
		try {
			const marker = failedIndex === 2 ? REPLY_THREAD_NOT_UNIQUE_MARKER : REPLY_PRE_SEND_GUARD_MARKER;
			const result: WorkerRunResult = {
				ok: false,
				code: 'tool_error',
				failedCommandIndex: failedIndex,
				message: `✗ step ${failedIndex + 1}: eval — Error: ${marker}`
			};
			assert.equal(isReplyPreSendGateFailure(result), true);
			const { worker } = makeWorker({ result });
			const error = await expectToolsetError(
				() =>
					runGuardedSend(h.ledger, h.id, {
						agent: 'hermes',
						actor: 'hermes',
						worker,
						pages: makePages({ status: 200, html: LISTING_WITHOUT_CONTACT }),
						listingCheck: 'public'
					}),
				'pre_send_check_failed'
			);
			assert.equal(error.details.state, 'approved');
			const record = h.ledger.get(h.id)!;
			assert.equal(record.state, 'approved');
			assert.equal(record.approval_ref, 'poll-111');
			assert.equal(record.message_sha256, h.record.message_sha256);
			assert.equal(record.sent_at, null);
			const audit = h.ledger.auditEvents(h.id);
			const last = audit.at(-1)!;
			assert.equal(last.event, 'pre_send_check_failed');
			assert.equal(last.previous_state, 'sending');
			assert.equal(last.new_state, 'approved');
			assert.equal(audit.some((entry) => entry.event === 'send_clicked'), false);
		} finally {
			h.cleanup();
		}
	}
});

test('reply failure after the submit click stays terminal sent_unverified', async () => {
	const h = seedFollowup();
	try {
		const result: WorkerRunResult = {
			ok: false,
			code: 'tool_error',
			failedCommandIndex: WG_REPLY_SUBMIT_COMMAND_INDEX + 1,
			message: '✗ step 8: wait — timeout'
		};
		const { worker, calls } = makeWorker({ result });
		const error = await expectToolsetError(
			() =>
				runGuardedSend(h.ledger, h.id, {
					agent: 'hermes',
					actor: 'hermes',
					worker,
					pages: makePages({ status: 200, html: LISTING_WITHOUT_CONTACT }),
					listingCheck: 'public'
				}),
			'sent_unverified'
		);
		assert.equal(error.details.state, 'sent_unverified');
		assert.equal(h.ledger.get(h.id)!.state, 'sent_unverified');
		const failure = classifyReplyBatchFailure(result, calls[0], MESSAGE);
		assert.equal(failure.preSendProof, false);
		assert.equal(failure.failureStage, 'after_reply_submit');
		assert.equal(
			h.ledger.auditEvents(h.id).some((entry) => entry.event === 'sent_unverified'),
			true
		);
	} finally {
		h.cleanup();
	}
});

test('long approved messages verify by full-text SHA-256 when the payload preview is capped', async () => {
	const paragraph = Array.from(
		{ length: 75 },
		() => 'Dies ist ein langer Absatz mit "Zitaten" und Umlauten äöü.'
	).join(' ');
	const longMessage = `Guten Tag,\n\n${paragraph}\n\nMichael Banucu`;
	assert.ok(longMessage.length > 4000, `long message is only ${longMessage.length} characters`);
	const payload = parseThreadVerificationPayload(
		JSON.stringify(
			threadPayload({
				messages: [
					{
						id: MESSAGE_ID,
						text: longMessage.slice(0, 4000),
						textLength: longMessage.length,
						textSha256: messageTextSha256(longMessage),
						timestamp: SENT_AT
					}
				]
			})
		)
	);
	assert.ok(payload);
	assert.equal(payload.messages[0].text.length, 4000);
	assert.equal(payload.messages[0].textLength, longMessage.length);
	const verified = verifyThreadPayload(payload, {
		recipientName: RECIPIENT,
		listingTitle: LISTING_TITLE,
		messageText: longMessage
	});
	assert.equal(verified.found, true);
	assert.equal(verified.reason, null);
	assert.equal(verified.messageId, MESSAGE_ID);

	// A wrong hash or a truncated payload without a hash must not verify.
	const wrong = parseThreadVerificationPayload(
		JSON.stringify(
			threadPayload({
				messages: [
					{
						id: MESSAGE_ID,
						text: longMessage.slice(0, 4000),
						textLength: longMessage.length,
						textSha256: messageTextSha256(`${longMessage}!`),
						timestamp: SENT_AT
					}
				]
			})
		)
	);
	assert.ok(wrong);
	assert.equal(
		verifyThreadPayload(wrong, { recipientName: RECIPIENT, listingTitle: LISTING_TITLE, messageText: longMessage }).reason,
		'message_text_not_found'
	);
	const truncated = parseThreadVerificationPayload(
		JSON.stringify(
			threadPayload({
				messages: [{ id: MESSAGE_ID, text: longMessage.slice(0, 4000), timestamp: SENT_AT }]
			})
		)
	);
	assert.ok(truncated);
	assert.equal(
		verifyThreadPayload(truncated, { recipientName: RECIPIENT, listingTitle: LISTING_TITLE, messageText: longMessage }).reason,
		'message_text_not_found'
	);
});

test('reply command builder and verification command expose the bounded payload fields', () => {
	const commands = buildReplyCommands(MESSAGE, RECIPIENT, LISTING_TITLE);
	assert.equal(commands[WG_REPLY_SUBMIT_COMMAND_INDEX], `click ${JSON.stringify(REPLY_SUBMIT_BUTTON_SELECTOR)}`);
	assert.equal(THREAD_VERIFICATION_EVAL_COMMAND.includes('crypto.subtle.digest'), true);
	assert.equal(THREAD_VERIFICATION_EVAL_COMMAND.includes('textSha256'), true);
	assert.equal(THREAD_VERIFICATION_EVAL_COMMAND.includes('textLength'), true);
	assert.equal(THREAD_VERIFICATION_EVAL_COMMAND.includes('THREAD_OLDER_MESSAGE_TEXT_CAP'), false);
	assert.ok(THREAD_VERIFICATION_EVAL_COMMAND.includes('older.text.length<=1000'));
	assert.ok(THREAD_VERIFICATION_EVAL_COMMAND.includes('last.text.slice(0,4000)'));
	assert.equal(buildReplyPreSendGuardCommand(RECIPIENT, LISTING_TITLE).includes(PRE_SEND_GUARD_MARKER), false);
});

function extractBrowserNorm(command: string): (value: string) => string {
	const start = command.indexOf('const norm=');
	const end = command.indexOf(';const ', start);
	assert.ok(start >= 0 && end > start, 'norm helper not found in generated command');
	const expression = command.slice(start + 'const norm='.length, end);
	return new Function('v', `return (${expression})(v)`);
}

test('generated browser normalization matches Node normalization for NBSP, CRLF and trailing spaces', async () => {
	const sample = 'Zeile\u00a0eins  \r\nZeile zwei\t\n\nEnde ';
	const nodeNormalized = normalizeMessageText(sample);
	const nodeCollapsed = nodeNormalized.replace(/\s+/g, ' ').trim().toLowerCase();
	const commands: Record<string, string> = {
		verification: THREAD_VERIFICATION_EVAL_COMMAND,
		openThread: buildOpenThreadCommand(LISTING_TITLE),
		openReply: buildOpenReplyThreadCommand(LISTING_TITLE),
		replyGuard: buildReplyPreSendGuardCommand(RECIPIENT, LISTING_TITLE)
	};
	const expectedMap: Record<string, string> = {
		verification: nodeNormalized,
		openThread: nodeCollapsed,
		openReply: nodeCollapsed,
		replyGuard: nodeCollapsed
	};
	for (const [name, command] of Object.entries(commands)) {
		const norm = extractBrowserNorm(command);
		assert.equal(norm(sample), expectedMap[name], `${name} browser norm`);
		assert.ok(command.includes('\\u00a0'), `${name} keeps the NBSP pattern`);
		assert.equal(command.includes('\\\\u00a0'), false, `${name} has no double-escaped NBSP pattern`);
	}
	const verificationCommand = THREAD_VERIFICATION_EVAL_COMMAND;
	const shaStart = verificationCommand.indexOf('const sha=');
	const shaEnd = verificationCommand.indexOf(';const conv=', shaStart);
	assert.ok(shaStart >= 0 && shaEnd > shaStart, 'sha helper not found in verification command');
	const shaExpression = verificationCommand.slice(shaStart + 'const sha='.length, shaEnd);
	const sha = new Function('v', `return (${shaExpression})(v)`);
	const browserDigest = await sha(extractBrowserNorm(verificationCommand)(sample));
	assert.equal(browserDigest, messageTextSha256(sample));
	assert.equal(browserDigest, messageTextSha256(sample.normalize('NFC')));
});