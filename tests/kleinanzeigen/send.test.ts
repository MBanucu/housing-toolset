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
import { runBrowserCommands } from '../../src/browser/client.ts';
import { cleanupSandbox, makeSandbox, readFakeState, readLog, startWorker, stopWorkerProc } from '../browser/helpers.ts';
import { verifyMessageInThreads } from '../../src/platforms/kleinanzeigen/messages.ts';
import {
	MESSAGES_URL,
	MESSAGE_FIELD_SELECTOR,
	SUBMIT_BUTTON_SELECTOR,
	buildSendCommands,
	runGuardedSend,
	type PageReadResult,
	type SendPagePort,
	type SendWorkerPort,
	type WorkerRunResult
} from '../../src/platforms/kleinanzeigen/send.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const LISTING_FIXTURE = readFileSync(join(ROOT, 'fixtures', 'kleinanzeigen', 'listing.html'), 'utf8');
const MESSAGES_FIXTURE = readFileSync(join(ROOT, 'fixtures', 'kleinanzeigen', 'messages-logged-in.html'), 'utf8');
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

type ThreadSpec = {
	recipient?: string;
	title?: string;
	message?: string;
	direction?: string;
	messageId?: string;
};

// Sanitized test markup following the real logged-in messages page observed
// on 2026-12-30: conversation list articles, a selected conversation wrapper
// with the ad title in its header, and MessageList entries with a message-id
// test id and an OUTBOUND/INBOUND bubble test id. No account data is present.
function messagesPage(threads: ThreadSpec[]): string {
	const items = threads
		.map((thread) => {
			const recipient = escapeHtml(thread.recipient ?? RECIPIENT);
			const title = escapeHtml(thread.title ?? LISTING_TITLE);
			return `<article class="jsx-1828026546 ConversationListItem ConversationListItem--Grid hover:bg-primaryContainer">
				<div class="jsx-1828026546 ml-xsmall mr-medium max-w-[56px] shrink-0 grow basis-[56px]"><div class="jsx-1828026546 AdImage">${escapeHtml((thread.recipient ?? RECIPIENT).slice(0, 1))}</div></div>
				<div class="jsx-1828026546 min-w-none shrink grow basis-auto">
					<div><span>${recipient}</span> <span>Heute 7:52</span></div>
					<div>${title}</div>
					<div>Guten Tag, ich interessiere mich für Ihre Anzeige …</div>
				</div>
			</article>`;
		})
		.join('\n');
	const main = threads[0];
	if (!main) {
		return `<!doctype html><html><head><title>Kleinanzeigen | Meine Nachrichten</title></head><body>
		<div id="conversation-list" data-testid="conversation-list"><div class="ConversationByDateList"></div></div>
		<div data-testid="conversation-wrapper" class="relative h-full bg-surfaceSubdued"></div>
		</body></html>`;
	}
	const title = escapeHtml(main.title ?? LISTING_TITLE);
	const messageId = main.messageId ?? '00000000-0000-4000-8000-000000000001';
	const bubbleTestId = main.direction === 'incoming' ? 'INBOUND' : 'OUTBOUND';
	return `<!doctype html><html><head><title>Kleinanzeigen | Meine Nachrichten</title></head><body>
	<div id="conversation-list" data-testid="conversation-list" class="h-full w-full max-w-[422px] overflow-y-scroll">
		<div class="infinite-scroll-component__outerdiv"><div class="infinite-scroll-component "><div class="ConversationByDateList">${items}</div></div></div>
	</div>
	<div data-testid="conversation-wrapper" class="relative h-full bg-surfaceSubdued">
		<div class="flex h-full flex-col"><div>
			<header class="flex items-center justify-between border-0 border-b border-solid">
				<div class="mx-xsmall shrink-0 grow basis-[240px] overflow-y-visible truncate"><a class="" href="https://www.kleinanzeigen.de/s-anzeige/example">${title}</a></div>
				<div class="flex items-center gap-medium"><div class="DropdownMenu"></div></div>
			</header>
			<div class="flex-auto overflow-y-scroll">
				<article class="m-xsmall overflow-hidden rounded-medium border border-solid"><h2 class="sr-only">Sicherheitshinweis</h2></article>
				<div class="m-xsmall text-right text-onSurfaceSubdued">Automatische Nachricht</div>
				<ul class="jsx-2051974529 MessageList">
					<li data-testid="${messageId}">
						<div class="my-xsmall mb-medium flex first:mt-none justify-end">
							<div data-testid="${bubbleTestId}" class="overflow-hidden bg-primary text-onPrimary">${messageHtml(main.message ?? MESSAGE)}</div>
						</div>
					</li>
				</ul>
			</div>
		</div></div>
	</div>
	</body></html>`;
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
				{ status: 200, html: messagesPage([{ messageId: '8f14e45f-ea2c-4c1a-9b7d-3c2a1b4c5d6e' }]) }
			)
		});

		assert.equal(result.ok, true);
		assert.equal(result.status, 'verified');
		assert.equal(result.threadUrl, MESSAGES_URL);
		assert.equal(result.conversationId, null);
		assert.equal(result.messageId, '8f14e45f-ea2c-4c1a-9b7d-3c2a1b4c5d6e');
		assert.equal(result.title, LISTING_TITLE);

		const record = h.ledger.get(h.id)!;
		assert.equal(record.state, 'verified');
		assert.equal(record.verified_thread_url, result.threadUrl);
		assert.equal(record.conversation_id, null);
		assert.equal(record.platform_message_id, '8f14e45f-ea2c-4c1a-9b7d-3c2a1b4c5d6e');
		assert.ok(record.sent_at);

		const events = h.ledger.auditEvents(h.id).map((event) => event.event);
		assert.deepEqual(events, ['prepared', 'approved', 'send_started', 'send_clicked', 'sent', 'verified']);

		// Same agent and one submit batch; the message text is passed as exact JSON.
		assert.deepEqual([...new Set(calls.map((call) => call.agent))], ['freebuff-26']);
		assert.equal(sends().length, 1);
		assert.deepEqual(sends()[0].commands, buildSendCommands(LISTING_URL, MESSAGE));
		assert.ok(sends()[0].commands.includes(`fill ${JSON.stringify(MESSAGE_FIELD_SELECTOR)} ${JSON.stringify(MESSAGE)}`));
		assert.ok(sends()[0].commands.includes(`click ${JSON.stringify(SUBMIT_BUTTON_SELECTOR)}`));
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

test('messages parser matches real messages-page markup and exact approved text', () => {
	const input = { recipientName: RECIPIENT, listingTitle: LISTING_TITLE, messageText: MESSAGE };
	const messageId = '8f14e45f-ea2c-4c1a-9b7d-3c2a1b4c5d6e';
	const found = verifyMessageInThreads(messagesPage([{ messageId }]), input);
	assert.equal(found.found, true);
	assert.equal(found.threadUrl, MESSAGES_URL);
	assert.equal(found.conversationId, null);
	assert.equal(found.messageId, messageId);

	const fromFixture = verifyMessageInThreads(MESSAGES_FIXTURE, input);
	assert.equal(fromFixture.found, true);
	assert.equal(fromFixture.threadUrl, MESSAGES_URL);
	assert.equal(fromFixture.messageId, messageId);

	const otherRecipient = verifyMessageInThreads(messagesPage([{ recipient: 'A.B' }]), input);
	assert.equal(otherRecipient.found, false);
	assert.equal(otherRecipient.reason, 'recipient_not_found');

	const otherTitle = verifyMessageInThreads(messagesPage([{ title: 'Andere Wohnung' }]), input);
	assert.equal(otherTitle.found, false);
	assert.equal(otherTitle.reason, 'listing_title_not_found');

	const incoming = verifyMessageInThreads(messagesPage([{ direction: 'incoming' }]), input);
	assert.equal(incoming.found, false);
	assert.equal(incoming.reason, 'message_text_not_found');

	const changedText = verifyMessageInThreads(messagesPage([{ message: `${MESSAGE}\nPS: Bitte um Rückruf.` }]), input);
	assert.equal(changedText.found, false);
	assert.equal(changedText.reason, 'message_text_not_found');

	const earlierOutbound = verifyMessageInThreads(
		messagesPage([{ message: 'Guten Tag, ist das Zimmer noch frei?' }]),
		input
	);
	assert.equal(earlierOutbound.found, false);
	assert.equal(earlierOutbound.reason, 'message_text_not_found');

	const noWrapper = verifyMessageInThreads(
		messagesPage([{}]).replace('data-testid="conversation-wrapper"', 'data-testid="other-wrapper"'),
		input
	);
	assert.equal(noWrapper.found, false);
	assert.equal(noWrapper.reason, 'listing_title_not_found');

	assert.equal(verifyMessageInThreads('', input).reason, 'empty_page');
	assert.equal(verifyMessageInThreads('<html>Hallo</html>', input).reason, 'not_a_messages_page');
});

test('send batch matches the real Browser MCP command grammar against the fake daemon', async () => {
	const sandbox = makeSandbox();
	let proc: Awaited<ReturnType<typeof startWorker>> | null = null;
	try {
		proc = await startWorker(sandbox);
		const commands = buildSendCommands(LISTING_URL, MESSAGE);
		const ok = await runBrowserCommands('hermes', commands, { home: sandbox.home });
		assert.equal(ok.ok, true, JSON.stringify(ok));
		assert.equal(ok.tabId, '1');

		const fake = readFakeState(sandbox);
		assert.equal(fake.sentMessages.length, 1);
		assert.equal(fake.sentMessages[0].message, MESSAGE);
		assert.equal(fake.sentMessages[0].adUrl, LISTING_URL);
		assert.equal(fake.tabs.length, 0);
		const events = readLog(sandbox).map((entry) => entry.event);
		assert.ok(events.includes('form_fill'));
		assert.ok(events.includes('form_submit_click'));
		assert.equal(events.filter((event) => event === 'tab_open').length, 1);
		assert.equal(events.filter((event) => event === 'tab_close').length, 1);

		// The old synthetic `type <selector> <text>` form is rejected, as the
		// real daemon rejects more than one argument for `type`.
		const oldSyntax = await runBrowserCommands(
			'hermes',
			[`goto ${LISTING_URL}`, 'click #viewad-contact-button', `type ${MESSAGE_FIELD_SELECTOR} ${JSON.stringify(MESSAGE)}`],
			{ home: sandbox.home }
		);
		assert.equal(oldSyntax.ok, false);
		assert.equal(readFakeState(sandbox).sentMessages.length, 1);
	} finally {
		await stopWorkerProc(proc);
		cleanupSandbox(sandbox);
	}
});
