// Offline tests for the guarded Kleinanzeigen send path (issue 4).
// No network, no real browser, no real account. The browser worker and the
// page reads are injected fakes; the ledger is a temporary state directory.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { HousingToolsetError, isHousingToolsetError } from '../../src/core/errors.ts';
import { HousingLedger, type RequestRecord } from '../../src/core/ledger.ts';
import { verifyMessageInThreads } from '../../src/platforms/kleinanzeigen/messages.ts';
import {
	MESSAGES_URL,
	buildSendCommands,
	runGuardedSend,
	type PageReadResult,
	type SendPagePort,
	type SendWorkerPort,
	type WorkerRunResult
} from '../../src/platforms/kleinanzeigen/send.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const LISTING_FIXTURE = readFileSync(join(ROOT, 'fixtures', 'kleinanzeigen', 'listing.html'), 'utf8');
const LISTING_URL = 'https://www.kleinanzeigen.de/s-anzeige/moebliertes-wg-zimmer/3607062728-199-9187';
const AD_ID = '3607062728';
const RECIPIENT = 'S.B';
const LISTING_TITLE = 'Möbliertes WG-Zimmer in Karlsruhe-Mühlburg – ab sofort frei!';
const MESSAGE = [
	'Guten Tag,',
	'',
	'bitte senden Sie mir ein Mietangebot für die Wohnung in der Bachstraße 33.',
	'',
	'Mit freundlichen Grüßen',
	'Michael Banucu'
].join('\n');
const SECRET_SENTINEL = 'SECRET-CSRF-VALUE-123';

function loggedInListing(html = LISTING_FIXTURE, replace = true): string {
	let out = html.replace(/<meta name="_csrf" content="[^"]*">/, `<meta name="_csrf" content="${SECRET_SENTINEL}">`);
	out = out.replace('{ isLoggedIn: false, loggedInUserName: "" }', '{ isLoggedIn: true, loggedInUserName: "Michael" }');
	out = out.replace(/<button id="viewad-contact-button-login"[\s\S]*?<\/button>/, '');
	if (replace) {
		out = out.replace(
			'in Baden-Württemberg - Karlsruhe | kleinanzeigen.de',
			'in Baden-Württemberg - Karlsruhe | kleinanzeigen.de'
		);
	}
	return out;
}

function escapeHtml(text: string): string {
	return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function messageHtml(text: string): string {
	return escapeHtml(text).replace(/\n/g, '<br>');
}

function messagesPage(
	threads: Array<{ recipient?: string; title?: string; message?: string; direction?: string; conversationId?: string; messageId?: string; threadUrl?: string }>
): string {
	const items = threads
		.map((thread, index) => {
			const conv = thread.conversationId ?? `conv-${String(index + 1).padStart(4, '0')}`;
			const msgId = thread.messageId ?? `msg-${String(index + 1).padStart(4, '0')}`;
			const url = thread.threadUrl ?? `https://www.kleinanzeigen.de/m-nachrichten.html?conversationId=${conv}`;
			return `<li class="message-thread" data-conversation-id="${conv}" data-thread-url="${url}">
  <span class="message-thread--poster">${escapeHtml(thread.recipient ?? RECIPIENT)}</span>
  <span class="message-thread--ad-title">${escapeHtml(thread.title ?? LISTING_TITLE)}</span>
  <div class="message-thread--messages">
    <div class="message-item" data-message-id="${msgId}" data-direction="${thread.direction ?? 'outgoing'}">${messageHtml(thread.message ?? MESSAGE)}</div>
  </div>
</li>`;
		})
		.join('\n');
	return `<html><head><title>Nachrichten</title></head><body><ul id="message-threads">${items}</ul></body></html>`;
}

type BatchKind = 'open' | 'send' | 'verify' | 'other';

function batchKind(commands: string[]): BatchKind {
	if (commands.some((line) => line.startsWith('click #viewad-contact-button'))) return 'send';
	if (commands.some((line) => line.startsWith('goto ')) && commands.some((line) => line.includes('m-nachrichten.html'))) {
		return 'verify';
	}
	if (commands.some((line) => line.startsWith('goto '))) return 'open';
	return 'other';
}

function makeWorker(overrides: Partial<Record<BatchKind, WorkerRunResult>> = {}) {
	const calls: Array<{ kind: BatchKind; commands: string[]; agent: string; blocked: string[] }> = [];
	const worker: SendWorkerPort = {
		async run(agent, commands, options) {
			const kind = batchKind(commands);
			calls.push({ kind, commands: [...commands], agent, blocked: options.blockedUrlPatterns ?? [] });
			return overrides[kind] ?? { ok: true, output: '' };
		}
	};
	const sends = () => calls.filter((call) => call.kind === 'send');
	return { worker, calls, sends };
}

function makePages(listing: PageReadResult, messages: PageReadResult): SendPagePort {
	return {
		async readListingHtml() {
			return listing;
		},
		async readMessagesHtml() {
			return messages;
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

function seed(options: { state?: 'prepared' | 'approved'; messageText?: string; listingUrl?: string } = {}): Harness {
	const dir = mkdtempSync(join(tmpdir(), 'housing-send-'));
	const ledger = new HousingLedger({ stateDir: dir });
	const prepared = ledger.prepare(
		{
			platform: 'kleinanzeigen',
			listingUrl: options.listingUrl ?? LISTING_URL,
			listingId: AD_ID,
			recipientName: RECIPIENT,
			purpose: 'mietangebot',
			messageText: options.messageText ?? MESSAGE
		},
		{ actor: 'freebuff-26' }
	);
	let record = prepared.request;
	if ((options.state ?? 'approved') === 'approved') {
		record = ledger.approve(
			prepared.request.id,
			{ approvalRef: 'msg-52', approver: 'michael', messageSha256: prepared.request.message_sha256 },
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

test('happy path: approved draft is filled, sent, then verified in the messages page', async () => {
	const h = seed();
	try {
		const { worker, calls, sends } = makeWorker();
		const result = await runGuardedSend(h.ledger, h.id, {
			agent: 'freebuff-26',
			approvalRef: 'msg-52',
			actor: 'freebuff-26',
			worker,
			pages: makePages(
				{ status: 200, html: loggedInListing() },
				{ status: 200, html: messagesPage([{ conversationId: 'conv-0007', messageId: 'msg-0042' }]) }
			)
		});

		assert.equal(result.ok, true);
		assert.equal(result.status, 'verified');
		assert.equal(result.threadUrl, 'https://www.kleinanzeigen.de/m-nachrichten.html?conversationId=conv-0007');
		assert.equal(result.conversationId, 'conv-0007');
		assert.equal(result.messageId, 'msg-0042');
		assert.equal(result.title, LISTING_TITLE);

		const record = h.ledger.get(h.id)!;
		assert.equal(record.state, 'verified');
		assert.equal(record.verified_thread_url, result.threadUrl);
		assert.equal(record.conversation_id, 'conv-0007');
		assert.equal(record.platform_message_id, 'msg-0042');
		assert.ok(record.sent_at);

		const events = h.ledger.auditEvents(h.id).map((event) => event.event);
		assert.deepEqual(events, ['prepared', 'approved', 'send_started', 'send_clicked', 'sent', 'verified']);

		// Same agent and one submit batch; the message text is passed as exact JSON.
		assert.deepEqual([...new Set(calls.map((call) => call.agent))], ['freebuff-26']);
		assert.equal(sends().length, 1);
		assert.deepEqual(sends()[0].commands, buildSendCommands(LISTING_URL, MESSAGE));
		assert.ok(sends()[0].commands.includes(`type #viewad-contact-message ${JSON.stringify(MESSAGE)}`));
		const open = calls.find((call) => call.kind === 'open')!;
		assert.deepEqual(open.commands, [`goto ${LISTING_URL}`, 'get text']);
		const verify = calls.find((call) => call.kind === 'verify')!;
		assert.equal(verify.commands[0], `goto ${MESSAGES_URL}`);
		for (const call of calls) {
			assert.ok(call.blocked.includes('captcha'));
			for (const line of call.commands) {
				assert.doesNotMatch(line, /s-anbieter-kontaktieren|X-CSRF|_csrf|csrf/i);
				assert.doesNotMatch(line, /cookie/i);
			}
		}
		assert.ok(!auditJson(h.ledger, h.id).includes(SECRET_SENTINEL));
	} finally {
		h.cleanup();
	}
});

test('send click appears to succeed but the thread is missing: sent_unverified, no retry', async () => {
	const h = seed();
	try {
		const { worker, calls, sends } = makeWorker();
		const error = await expectError(
			() =>
				runGuardedSend(h.ledger, h.id, {
					agent: 'freebuff-26',
					worker,
					pages: makePages({ status: 200, html: loggedInListing() }, { status: 200, html: messagesPage([]) })
				}),
			'sent_unverified'
		);
		assert.equal(error.details.state, 'sent_unverified');
		assert.equal(h.ledger.get(h.id)!.state, 'sent_unverified');
		assert.equal(sends().length, 1);
		const events = h.ledger.auditEvents(h.id).map((event) => event.event);
		assert.deepEqual(events, ['prepared', 'approved', 'send_started', 'send_clicked', 'sent_unverified']);

		// A second call is refused before any browser command.
		const before = calls.length;
		await expectError(
			() =>
				runGuardedSend(h.ledger, h.id, {
					agent: 'freebuff-26',
					worker,
					pages: makePages({ status: 200, html: loggedInListing() }, { status: 200, html: messagesPage([]) })
				}),
			'invalid_transition'
		);
		assert.equal(calls.length, before);
		assert.equal(sends().length, 1);
	} finally {
		h.cleanup();
	}
});

test('thread with a different message text does not verify', async () => {
	const h = seed();
	try {
		const { worker } = makeWorker();
		await expectError(
			() =>
				runGuardedSend(h.ledger, h.id, {
					agent: 'freebuff-26',
					worker,
					pages: makePages(
						{ status: 200, html: loggedInListing() },
						{ status: 200, html: messagesPage([{ message: `${MESSAGE}\nPS: anders` }]) }
					)
				}),
			'sent_unverified'
		);
		assert.equal(h.ledger.get(h.id)!.state, 'sent_unverified');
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
					agent: 'freebuff-26',
					worker,
					pages: makePages({ status: 200, html: loggedInListing() }, { status: 200, html: messagesPage([]) })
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
					agent: 'freebuff-26',
					approvalRef: 'msg-99',
					worker,
					pages: makePages({ status: 200, html: loggedInListing() }, { status: 200, html: messagesPage([]) })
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
					agent: 'freebuff-26',
					worker,
					pages: makePages({ status: 200, html: loggedInListing() }, { status: 200, html: messagesPage([]) })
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
		const { worker, calls, sends } = makeWorker();
		await runGuardedSend(done.ledger, done.id, {
			agent: 'freebuff-26',
			worker,
			pages: makePages({ status: 200, html: loggedInListing() }, { status: 200, html: messagesPage([{}]) })
		});
		const before = calls.length;
		await expectError(
			() =>
				runGuardedSend(done.ledger, done.id, {
					agent: 'freebuff-26',
					worker,
					pages: makePages({ status: 200, html: loggedInListing() }, { status: 200, html: messagesPage([{}]) })
				}),
			'invalid_transition'
		);
		assert.equal(calls.length, before);
		assert.equal(sends().length, 1);
	} finally {
		done.cleanup();
	}
});

test('logged-out listing or login wall: login_required, no click, state stays approved', async () => {
	// Logged-out re-read page.
	const loggedOut = seed();
	try {
		const { worker, calls } = makeWorker();
		const error = await expectError(
			() =>
				runGuardedSend(loggedOut.ledger, loggedOut.id, {
					agent: 'freebuff-26',
					worker,
					pages: makePages({ status: 200, html: LISTING_FIXTURE }, { status: 200, html: messagesPage([]) })
				}),
			'login_required'
		);
		assert.equal(error.details.state, 'approved');
		assert.equal(calls.length, 0);
		assert.equal(loggedOut.ledger.get(loggedOut.id)!.state, 'approved');
		const audit = loggedOut.ledger.auditEvents(loggedOut.id);
		assert.equal(audit.at(-1)?.event, 'login_required');
	} finally {
		loggedOut.cleanup();
	}

	// Page read says logged in, but the browser page shows a login wall.
	const wall = seed();
	try {
		const { worker, calls, sends } = makeWorker({
			open: { ok: true, output: 'Nachricht senden\nBitte melde dich an, um eine Nachricht zu senden.' }
		});
		await expectError(
			() =>
				runGuardedSend(wall.ledger, wall.id, {
					agent: 'freebuff-26',
					worker,
					pages: makePages({ status: 200, html: loggedInListing() }, { status: 200, html: messagesPage([]) })
				}),
			'login_required'
		);
		assert.equal(sends().length, 0);
		assert.equal(wall.ledger.get(wall.id)!.state, 'approved');
	} finally {
		wall.cleanup();
	}
});

test('captcha/check page: human_check_required, no click, no retry, audit event', async () => {
	const h = seed();
	try {
		const captchaUrl = 'https://www.kleinanzeigen.de/captcha.html';
		const { worker, calls, sends } = makeWorker({
			open: { ok: false, code: 'human_check_required', exitCode: 5, url: captchaUrl, title: 'CUBA human verification' }
		});
		const error = await expectError(
			() =>
				runGuardedSend(h.ledger, h.id, {
					agent: 'freebuff-26',
					worker,
					pages: makePages({ status: 200, html: loggedInListing() }, { status: 200, html: messagesPage([]) })
				}),
			'human_check_required'
		);
		assert.equal(error.details.blockedUrl, captchaUrl);
		assert.equal(error.details.pageTitle, 'CUBA human verification');
		assert.equal(calls.length, 1);
		assert.equal(sends().length, 0);
		assert.equal(h.ledger.get(h.id)!.state, 'approved');
		const human = h.ledger.auditEvents(h.id).filter((event) => event.event === 'human_check');
		assert.equal(human.length, 1);
		assert.equal(JSON.parse(human[0].metadata).blockedUrl, captchaUrl);
		assert.equal(JSON.parse(human[0].metadata).pageTitle, 'CUBA human verification');
	} finally {
		h.cleanup();
	}

	// A check page that appears while filling or sending: terminal sent_unverified, no retry.
	const afterClick = seed();
	try {
		const captchaUrl = 'https://www.kleinanzeigen.de/captcha.html';
		const { worker, calls, sends } = makeWorker({
			send: { ok: false, code: 'human_check_required', exitCode: 5, url: captchaUrl, title: 'CUBA human verification' }
		});
		const error = await expectError(
			() =>
				runGuardedSend(afterClick.ledger, afterClick.id, {
					agent: 'freebuff-26',
					worker,
					pages: makePages({ status: 200, html: loggedInListing() }, { status: 200, html: messagesPage([]) })
				}),
			'human_check_required'
		);
		assert.equal(error.details.blockedUrl, captchaUrl);
		assert.equal(error.details.pageTitle, 'CUBA human verification');
		assert.equal(afterClick.ledger.get(afterClick.id)!.state, 'sent_unverified');
		assert.equal(sends().length, 1);
		assert.equal(afterClick.ledger.auditEvents(afterClick.id).filter((event) => event.event === 'human_check').length, 1);
		const before = calls.length;
		await expectError(
			() =>
				runGuardedSend(afterClick.ledger, afterClick.id, {
					agent: 'freebuff-26',
					worker,
					pages: makePages({ status: 200, html: loggedInListing() }, { status: 200, html: messagesPage([]) })
				}),
			'invalid_transition'
		);
		assert.equal(calls.length, before);
		assert.equal(sends().length, 1);
	} finally {
		afterClick.cleanup();
	}
});

test('listing gone, other city, wrong host and poster mismatch stop before any browser command', async () => {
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
			name: 'other ad id on the page',
			check: 'listing_mismatch',
			listing: { status: 200, html: loggedInListing().replaceAll(`value="3607062728" name="adId"`, 'value="1111111111" name="adId"') }
		},
		{
			name: 'other city (Ettlingen)',
			check: 'outside_karlsruhe',
			listing: {
				status: 200,
				html: loggedInListing().replace('in Baden-Württemberg - Karlsruhe | kleinanzeigen.de', 'in Baden-Württemberg - Ettlingen | kleinanzeigen.de')
			}
		},
		{
			name: 'non-Kleinanzeigen host',
			check: 'url_not_allowed',
			seed: { listingUrl: 'https://www.wg-gesucht.de/s-anzeige/x/3607062728-199-9187' },
			listing: { status: 200, html: loggedInListing() }
		},
		{
			name: 'poster mismatch',
			check: 'poster_mismatch',
			listing: { status: 200, html: loggedInListing().replaceAll('<h2>S.B</h2>', '<h2>M.K</h2>') }
		}
	];

	for (const entry of cases) {
		const h = seed(entry.seed);
		try {
			const { worker, calls } = makeWorker();
			const error = await expectError(
				() =>
					runGuardedSend(h.ledger, h.id, {
						agent: 'freebuff-26',
						worker,
						pages: makePages(entry.listing, { status: 200, html: messagesPage([]) })
					}),
				'pre_send_check_failed'
			);
			assert.equal(error.details.check, entry.check, entry.name);
			assert.equal(calls.length, 0, `${entry.name}: no browser command`);
			const record = h.ledger.get(h.id)!;
			assert.equal(record.state, 'failed', entry.name);
			const audit = h.ledger.auditEvents(h.id);
			assert.equal(audit.at(-1)?.event, 'failed', entry.name);
			assert.match(audit.at(-1)?.reason ?? '', new RegExp(entry.check), entry.name);
		} finally {
			h.cleanup();
		}
	}
});

test('worker error before send fails the request; error in the send batch is uncertain', async () => {
	const openFail = seed();
	try {
		const { worker, sends } = makeWorker({ open: { ok: false, code: 'tool_error', message: 'browser worker unavailable' } });
		const error = await expectError(
			() =>
				runGuardedSend(openFail.ledger, openFail.id, {
					agent: 'freebuff-26',
					worker,
					pages: makePages({ status: 200, html: loggedInListing() }, { status: 200, html: messagesPage([]) })
				}),
			'send_failed'
		);
		assert.equal(error.details.state, 'failed');
		assert.equal(sends().length, 0);
		assert.equal(openFail.ledger.get(openFail.id)!.state, 'failed');
	} finally {
		openFail.cleanup();
	}

	// The worker closes its tab after each batch, so fill and click share one
	// batch. An error there is uncertain: terminal sent_unverified, never failed.
	const sendFail = seed();
	try {
		const { worker, sends } = makeWorker({ send: { ok: false, code: 'tool_error', message: 'type failed' } });
		await expectError(
			() =>
				runGuardedSend(sendFail.ledger, sendFail.id, {
					agent: 'freebuff-26',
					worker,
					pages: makePages({ status: 200, html: loggedInListing() }, { status: 200, html: messagesPage([]) })
				}),
			'sent_unverified'
		);
		assert.equal(sends().length, 1);
		assert.equal(sendFail.ledger.get(sendFail.id)!.state, 'sent_unverified');
	} finally {
		sendFail.cleanup();
	}
});

test('messages parser matches recipient, title and exact text and rejects other hosts', () => {
	const input = { recipientName: RECIPIENT, listingTitle: LISTING_TITLE, messageText: MESSAGE };
	const found = verifyMessageInThreads(
		messagesPage([{ conversationId: 'conv-0001', messageId: 'msg-0002' }]),
		input
	);
	assert.equal(found.found, true);
	assert.equal(found.threadUrl, 'https://www.kleinanzeigen.de/m-nachrichten.html?conversationId=conv-0001');
	assert.equal(found.conversationId, 'conv-0001');
	assert.equal(found.messageId, 'msg-0002');

	const otherRecipient = verifyMessageInThreads(messagesPage([{ recipient: 'A.B' }]), input);
	assert.equal(otherRecipient.found, false);
	assert.equal(otherRecipient.reason, 'recipient_not_found');

	const otherTitle = verifyMessageInThreads(messagesPage([{ title: 'Andere Wohnung' }]), input);
	assert.equal(otherTitle.found, false);
	assert.equal(otherTitle.reason, 'listing_title_not_found');

	const incoming = verifyMessageInThreads(messagesPage([{ direction: 'incoming' }]), input);
	assert.equal(incoming.found, false);

	const badHost = verifyMessageInThreads(
		messagesPage([{ threadUrl: 'https://evil.example/m-nachrichten.html?conversationId=conv-0001' }]).replace(
			'data-conversation-id="conv-0001"',
			'data-conversation-id=""'
		),
		input
	);
	assert.equal(badHost.found, false);

	assert.equal(verifyMessageInThreads('', input).reason, 'empty_page');
	assert.equal(verifyMessageInThreads('<html>Hallo</html>', input).reason, 'not_a_messages_page');
});
