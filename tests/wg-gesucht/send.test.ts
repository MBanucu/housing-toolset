// Offline tests for the guarded WG-Gesucht send path (issue 6).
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
import { verifyMessageInThreads } from '../../src/platforms/wg-gesucht/messages.ts';
import {
	CONTACT_LINK_SELECTOR,
	MESSAGES_URL,
	MESSAGE_FIELD_SELECTOR,
	SUBMIT_BUTTON_SELECTOR,
	buildSendCommands,
	runGuardedSend,
	type PageReadResult,
	type SendPagePort,
	type SendWorkerPort,
	type WorkerRunResult
} from '../../src/platforms/wg-gesucht/send.ts';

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

function loggedInListing(html = LISTING_FIXTURE): string {
	let out = html.replace("var logged_in = '';", "var logged_in = '12345';");
	out = out.replace(' class="wgg-btn wgg-btn-primary wgg-btn-sm wgg-btn-xs-block wgg-btn-sm-block wgg-btn-md-block wgg-btn-lg-block auth_required"', ' class="wgg-btn wgg-btn-primary wgg-btn-sm wgg-btn-xs-block wgg-btn-sm-block wgg-btn-md-block wgg-btn-lg-block"');
	out = out.replace(
		'<br>\n              Private:r Nutzer:in',
		`<meta name="csrf-token" content="${SECRET_SENTINEL}">\n              <div class="user-name">${RECIPIENT}</div>\n              <br>\n              Private:r Nutzer:in`
	);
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
	const conv = main.conversationId ?? '123450007';
	const msgId = main.messageId ?? '900000042';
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

type BatchKind = 'open' | 'send' | 'verify' | 'other';

function batchKind(commands: string[]): BatchKind {
	if (commands.some((line) => line.startsWith(`click ${JSON.stringify(CONTACT_LINK_SELECTOR)}`))) return 'send';
	if (commands.some((line) => line.startsWith('goto ')) && commands.some((line) => line.includes('nachrichten.html'))) {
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
				{ status: 200, html: messagesPage([{ conversationId: '123450007', messageId: '900000042' }]) }
			)
		});

		assert.equal(result.ok, true);
		assert.equal(result.status, 'verified');
		assert.equal(result.threadUrl, 'https://www.wg-gesucht.de/nachricht.html?nachrichten-id=123450007');
		assert.equal(result.conversationId, '123450007');
		assert.equal(result.messageId, '900000042');
		assert.equal(result.messageTimestamp, SENT_AT);
		assert.equal(result.title, LISTING_TITLE);

		const record = h.ledger.get(h.id)!;
		assert.equal(record.state, 'verified');
		assert.equal(record.verified_thread_url, result.threadUrl);
		assert.equal(record.conversation_id, '123450007');
		assert.equal(record.platform_message_id, '900000042');
		assert.equal(record.sent_at, SENT_AT);

		const events = h.ledger.auditEvents(h.id).map((event) => event.event);
		assert.deepEqual(events, ['prepared', 'approved', 'send_started', 'send_clicked', 'sent', 'verified']);

		// Same agent and one submit batch; the message text is passed as exact JSON.
		assert.deepEqual([...new Set(calls.map((call) => call.agent))], ['freebuff-26']);
		assert.equal(sends().length, 1);
		assert.deepEqual(sends()[0].commands, buildSendCommands(LISTING_URL, MESSAGE));
		assert.ok(sends()[0].commands.includes('wait 3000'));
		assert.ok(sends()[0].commands.includes(`fill ${JSON.stringify(MESSAGE_FIELD_SELECTOR)} ${JSON.stringify(MESSAGE)}`));
		assert.ok(sends()[0].commands.includes(`click ${JSON.stringify(SUBMIT_BUTTON_SELECTOR)}`));
		assert.ok(!sends()[0].commands.some((line) => line.startsWith('type ')));
		const open = calls.find((call) => call.kind === 'open')!;
		assert.deepEqual(open.commands, [`goto ${LISTING_URL}`, 'get text']);
		const verify = calls.find((call) => call.kind === 'verify')!;
		assert.equal(verify.commands[0], `goto ${MESSAGES_URL}`);
		for (const call of calls) {
			assert.ok(call.blocked.includes('cuba.html'));
			for (const line of call.commands) {
				assert.doesNotMatch(line, /\/api\/|qs\.php|nachricht-senden\.html|userdata\.php/i);
				assert.doesNotMatch(line, /csrf|token|cookie/i);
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

test('thread with a different message text or no timestamp does not verify', async () => {
	const otherText = seed();
	try {
		const { worker } = makeWorker();
		await expectError(
			() =>
				runGuardedSend(otherText.ledger, otherText.id, {
					agent: 'freebuff-26',
					worker,
					pages: makePages(
						{ status: 200, html: loggedInListing() },
						{ status: 200, html: messagesPage([{ message: `${MESSAGE}\nPS: anders` }]) }
					)
				}),
			'sent_unverified'
		);
		assert.equal(otherText.ledger.get(otherText.id)!.state, 'sent_unverified');
	} finally {
		otherText.cleanup();
	}

	const noTimestamp = seed();
	try {
		const { worker } = makeWorker();
		const error = await expectError(
			() =>
				runGuardedSend(noTimestamp.ledger, noTimestamp.id, {
					agent: 'freebuff-26',
					worker,
					pages: makePages(
						{ status: 200, html: loggedInListing() },
						{ status: 200, html: messagesPage([{ sentAt: null }]) }
					)
				}),
			'sent_unverified'
		);
		assert.equal(error.details.reason, 'message_timestamp_missing');
		assert.equal(noTimestamp.ledger.get(noTimestamp.id)!.state, 'sent_unverified');
	} finally {
		noTimestamp.cleanup();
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

test('human check page: human_check_required, no click, audit event, no retry', async () => {
	const cubaUrl = 'https://www.wg-gesucht.de/cuba.html?page=/wg-zimmer-in-Karlsruhe-Weststadt.14491385.html';

	// Challenge on the re-read listing page: no browser command.
	const reread = seed();
	try {
		const { worker, calls, sends } = makeWorker();
		const error = await expectError(
			() =>
				runGuardedSend(reread.ledger, reread.id, {
					agent: 'freebuff-26',
					worker,
					pages: makePages({ status: 200, html: CUBA_FIXTURE }, { status: 200, html: messagesPage([]) })
				}),
			'human_check_required'
		);
		assert.equal(error.details.state, 'approved');
		assert.equal(error.details.blockedUrl, LISTING_URL);
		assert.equal(calls.length, 0);
		assert.equal(sends().length, 0);
		assert.equal(reread.ledger.get(reread.id)!.state, 'approved');
		const human = reread.ledger.auditEvents(reread.id).filter((event) => event.event === 'human_check');
		assert.equal(human.length, 1);
	} finally {
		reread.cleanup();
	}

	// Challenge when the worker opens the listing: no click, state stays approved.
	const opened = seed();
	try {
		const { worker, calls, sends } = makeWorker({
			open: { ok: false, code: 'human_check_required', exitCode: 5, url: cubaUrl, title: 'CUBA human verification' }
		});
		const error = await expectError(
			() =>
				runGuardedSend(opened.ledger, opened.id, {
					agent: 'freebuff-26',
					worker,
					pages: makePages({ status: 200, html: loggedInListing() }, { status: 200, html: messagesPage([]) })
				}),
			'human_check_required'
		);
		assert.equal(error.details.blockedUrl, cubaUrl);
		assert.equal(error.details.pageTitle, 'CUBA human verification');
		assert.equal(calls.length, 1);
		assert.equal(sends().length, 0);
		assert.equal(opened.ledger.get(opened.id)!.state, 'approved');
		const human = opened.ledger.auditEvents(opened.id).filter((event) => event.event === 'human_check');
		assert.equal(human.length, 1);
		assert.equal(JSON.parse(human[0].metadata).blockedUrl, cubaUrl);
		assert.equal(JSON.parse(human[0].metadata).blockedTab, undefined);
	} finally {
		opened.cleanup();
	}

	// Challenge during the send batch: terminal sent_unverified, no retry.
	const afterClick = seed();
	try {
		const { worker, calls, sends } = makeWorker({
			send: { ok: false, code: 'human_check_required', exitCode: 5, url: cubaUrl, title: 'CUBA human verification' }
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
		assert.equal(error.details.blockedUrl, cubaUrl);
		assert.equal(error.details.pageTitle, 'CUBA human verification');
		assert.equal(error.details.state, 'sent_unverified');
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

test('listing gone, other city, wrong host, other listing and poster mismatch stop before any browser command', async () => {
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
						agent: 'freebuff-26',
						worker,
						pages: makePages(entry.listing, { status: 200, html: messagesPage([]) })
					}),
				'pre_send_check_failed'
			);
			assert.equal(error.details.check, entry.check, entry.name);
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
});

test('contact selectors and send commands match the checked WG-Gesucht contact markup', () => {
	// The listing fixture carries the real "Nachricht senden" anchor (wgg-btn-primary,
	// href /nachricht-senden/<slug>.<id>.html) that CONTACT_LINK_SELECTOR targets.
	assert.equal(CONTACT_LINK_SELECTOR, "a.wgg-btn-primary[href*='nachricht-senden']");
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

	// The send batch uses the real Browser MCP grammar: quoted targets, wait for
	// the contact page, fill (not the selector-taking type form), quoted click.
	assert.deepEqual(buildSendCommands(LISTING_URL, MESSAGE), [
		`goto ${LISTING_URL}`,
		`click ${JSON.stringify(CONTACT_LINK_SELECTOR)}`,
		'wait 3000',
		`fill ${JSON.stringify(MESSAGE_FIELD_SELECTOR)} ${JSON.stringify(MESSAGE)}`,
		`click ${JSON.stringify(SUBMIT_BUTTON_SELECTOR)}`
	]);
});
