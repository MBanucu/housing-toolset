// Offline tests for the guarded Kleinanzeigen send path (single batch).
// No network, no real browser, no real account. The browser worker and the
// listing page read are injected fakes; the ledger is a temporary state
// directory. Two tests also run the real worker against the fake Browser MCP
// daemon to prove one batch, one tab open/close, the JSON-encoded capped eval
// output and the pre-send login gate.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { HousingToolsetError, isHousingToolsetError } from '../../src/core/errors.ts';
import { HousingLedger, type RequestRecord } from '../../src/core/ledger.ts';
import { runBrowserCommands } from '../../src/browser/client.ts';
import { cleanupSandbox, makeSandbox, readFakeState, readLog, startWorker, stopWorkerProc } from '../browser/helpers.ts';
import {
	parseVerificationPayload,
	verifyMessageInPayload,
	verifyMessageInThreads
} from '../../src/platforms/kleinanzeigen/messages.ts';
import { createWorkerPort } from '../../src/platforms/kleinanzeigen/live.ts';
import {
	LOGIN_GATE_EVAL_COMMAND,
	LOGIN_GATE_MARKER,
	MESSAGES_URL,
	MESSAGE_FIELD_SELECTOR,
	SUBMIT_BUTTON_SELECTOR,
	VERIFICATION_EVAL_COMMAND,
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
const MESSAGE_ID = '8f14e45f-ea2c-4c1a-9b7d-3c2a1b4c5d6e';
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

// The bounded structured payload the verification eval returns from the
// rendered messages page. The daemon prints it as compactJson (a JSON object
// string) capped at 10,000 characters.
function verificationPayload(threads: ThreadSpec[]): Record<string, unknown> {
	const main = threads[0];
	const recipients = threads.map((thread) => {
		const recipient = thread.recipient ?? RECIPIENT;
		const title = thread.title ?? LISTING_TITLE;
		return `${recipient} Heute 7:52 ${title} Guten Tag, ich interessiere mich für Ihre Anzeige …`.slice(0, 120);
	});
	if (!main) return { recipients: [], title: '', outbound: [] };
	const outbound =
		main.direction === 'incoming'
			? []
			: [{ id: main.messageId ?? MESSAGE_ID, text: main.message ?? MESSAGE }];
	return {
		recipients,
		title: (main.title ?? LISTING_TITLE).slice(0, 300),
		outbound: outbound.slice(-3)
	};
}

function payloadJson(threads: ThreadSpec[]): string {
	return JSON.stringify(verificationPayload(threads));
}

const DEFAULT_PAYLOAD = payloadJson([{ messageId: MESSAGE_ID }]);

function makeWorker(overrides: { result?: WorkerRunResult; verificationOutput?: string | null } = {}) {
	const calls: Array<{ commands: string[]; agent: string; blocked: string[] }> = [];
	const worker: SendWorkerPort = {
		async run(agent, commands, options) {
			calls.push({ commands: [...commands], agent, blocked: options.blockedUrlPatterns ?? [] });
			if (overrides.result) return overrides.result;
			const outputs = [
				`navigated to ${LISTING_URL}`,
				'contact_ready',
				'clicked #viewad-contact-button',
				'waited',
				'filled dialog[aria-modal=true] textarea',
				'clicked send',
				'waited',
				`navigated to ${MESSAGES_URL}`,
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

test('happy path: listing check, fill, send and verification run in exactly one worker batch', async () => {
	const h = seed();
	try {
		const { worker, calls } = makeWorker();
		const result = await runGuardedSend(h.ledger, h.id, {
			agent: 'freebuff-26',
			approvalRef: 'msg-52',
			actor: 'freebuff-26',
			worker,
			pages: makePages({ status: 200, html: loggedInListing() })
		});

		assert.equal(result.ok, true);
		assert.equal(result.status, 'verified');
		assert.equal(result.threadUrl, MESSAGES_URL);
		assert.equal(result.conversationId, null);
		assert.equal(result.messageId, MESSAGE_ID);
		assert.equal(result.title, LISTING_TITLE);

		const record = h.ledger.get(h.id)!;
		assert.equal(record.state, 'verified');
		assert.equal(record.verified_thread_url, result.threadUrl);
		assert.equal(record.conversation_id, null);
		assert.equal(record.platform_message_id, MESSAGE_ID);
		assert.ok(record.sent_at);

		const events = h.ledger.auditEvents(h.id).map((event) => event.event);
		assert.deepEqual(events, ['prepared', 'approved', 'send_started', 'send_clicked', 'sent', 'verified']);

		// Exactly one worker batch, same agent, exact approved text, one tab.
		assert.equal(calls.length, 1);
		assert.equal(calls[0].agent, 'freebuff-26');
		assert.deepEqual(calls[0].commands, buildSendCommands(LISTING_URL, MESSAGE));
		assert.equal(calls[0].commands[0], `goto ${LISTING_URL}`);
		assert.equal(calls[0].commands[1], LOGIN_GATE_EVAL_COMMAND);
		assert.equal(calls[0].commands[2], 'click #viewad-contact-button');
		assert.match(calls[0].commands[3], /^wait \d+$/);
		assert.ok(calls[0].commands.includes(`fill ${JSON.stringify(MESSAGE_FIELD_SELECTOR)} ${JSON.stringify(MESSAGE)}`));
		assert.ok(calls[0].commands.includes(`click ${JSON.stringify(SUBMIT_BUTTON_SELECTOR)}`));
		assert.ok(calls[0].commands.includes(`goto ${MESSAGES_URL}`));
		assert.equal(calls[0].commands.at(-1), VERIFICATION_EVAL_COMMAND);
		assert.equal(calls[0].commands.filter((line) => line.startsWith('goto ')).length, 2);
		assert.ok(calls[0].blocked.includes('captcha'));
		for (const line of calls[0].commands) {
			assert.doesNotMatch(line, /s-anbieter-kontaktieren|X-CSRF|_csrf|csrf/i);
			assert.doesNotMatch(line, /cookie/i);
		}
		assert.ok(!auditJson(h.ledger, h.id).includes(SECRET_SENTINEL));
	} finally {
		h.cleanup();
	}
});

test('verification payload decoding accepts compactJson objects, JSON-encoded strings and rejects truncation', async () => {
	// The daemon prints compactJson(result): a JSON object string.
	const payload = verificationPayload([{ messageId: MESSAGE_ID }]);
	const decoded = parseVerificationPayload(JSON.stringify(payload));
	assert.ok(decoded);
	assert.equal(decoded.recipients.length, 1);
	assert.equal(decoded.outbound[0].id, MESSAGE_ID);

	// Real worker output prefixes the daemon payload with a `✓ eval ...` trace
	// line. The parser must accept that shape as well as raw compactJson.
	const tracePrefixed = `✓ ${VERIFICATION_EVAL_COMMAND}\n${JSON.stringify(payload)}`;
	const decodedTrace = parseVerificationPayload(tracePrefixed);
	assert.ok(decodedTrace);
	assert.equal(decodedTrace.recipients.length, 1);
	assert.equal(decodedTrace.outbound[0].id, MESSAGE_ID);
	assert.equal(decodedTrace.title, LISTING_TITLE);

	// If the eval returned a string, compactJson gives a JSON-encoded string
	// that decodes to the JSON object string.
	const doubleEncoded = JSON.stringify(JSON.stringify(payload));
	const decodedDouble = parseVerificationPayload(doubleEncoded);
	assert.ok(decodedDouble);
	assert.equal(decodedDouble.title, LISTING_TITLE);

	// A truncated payload (daemon 10,000-character cap) never verifies, even
	// when the trace line is present.
	const truncated = JSON.stringify(payload).slice(0, 40);
	assert.equal(parseVerificationPayload(truncated), null);
	assert.equal(parseVerificationPayload(`✓ ${VERIFICATION_EVAL_COMMAND}\n${truncated}`), null);

	const h = seed();
	try {
		const { worker } = makeWorker({ verificationOutput: doubleEncoded });
		const result = await runGuardedSend(h.ledger, h.id, {
			agent: 'freebuff-26',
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
					agent: 'freebuff-26',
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
		const { worker, calls } = makeWorker({ verificationOutput: payloadJson([]) });
		const error = await expectError(
			() =>
				runGuardedSend(h.ledger, h.id, {
					agent: 'freebuff-26',
					worker,
					pages: makePages({ status: 200, html: loggedInListing() })
				}),
			'sent_unverified'
		);
		assert.equal(error.details.state, 'sent_unverified');
		assert.equal(h.ledger.get(h.id)!.state, 'sent_unverified');
		assert.equal(calls.length, 1);
		const events = h.ledger.auditEvents(h.id).map((event) => event.event);
		assert.deepEqual(events, ['prepared', 'approved', 'send_started', 'send_clicked', 'sent_unverified']);

		// A second call is refused before any browser command.
		await expectError(
			() =>
				runGuardedSend(h.ledger, h.id, {
					agent: 'freebuff-26',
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

test('missing or invalid verification output from the batch is sent_unverified', async () => {
	const h = seed();
	try {
		const { worker, calls } = makeWorker({ verificationOutput: null });
		const error = await expectError(
			() =>
				runGuardedSend(h.ledger, h.id, {
					agent: 'freebuff-26',
					worker,
					pages: makePages({ status: 200, html: loggedInListing() })
				}),
			'sent_unverified'
		);
		assert.equal(error.details.reason, 'verification_payload_invalid');
		assert.equal(calls.length, 1);
		assert.equal(h.ledger.get(h.id)!.state, 'sent_unverified');
	} finally {
		h.cleanup();
	}
});

test('thread with a different message text does not verify', async () => {
	const h = seed();
	try {
		const { worker } = makeWorker({
			verificationOutput: payloadJson([{ message: `${MESSAGE}\nPS: anders` }])
		});
		await expectError(
			() =>
				runGuardedSend(h.ledger, h.id, {
					agent: 'freebuff-26',
					worker,
					pages: makePages({ status: 200, html: loggedInListing() })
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
					agent: 'freebuff-26',
					approvalRef: 'msg-99',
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
					agent: 'freebuff-26',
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
			agent: 'freebuff-26',
			worker,
			pages: makePages({ status: 200, html: loggedInListing() })
		});
		assert.equal(calls.length, 1);
		await expectError(
			() =>
				runGuardedSend(done.ledger, done.id, {
					agent: 'freebuff-26',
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

test('logged-out listing in logged-in mode: login_required, no browser batch, state stays approved', async () => {
	const h = seed();
	try {
		const { worker, calls } = makeWorker();
		const error = await expectError(
			() =>
				runGuardedSend(h.ledger, h.id, {
					agent: 'freebuff-26',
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

test('pre-click login gate in the batch keeps the draft approved and can be sent after login', async () => {
	const h = seed();
	try {
		const gate = makeWorker({
			result: { ok: false, code: 'tool_error', message: `Error: ${LOGIN_GATE_MARKER}` }
		});
		const error = await expectError(
			() =>
				runGuardedSend(h.ledger, h.id, {
					agent: 'freebuff-26',
					worker: gate.worker,
					pages: makePages({ status: 200, html: LISTING_FIXTURE }),
					listingCheck: 'public'
				}),
			'login_required'
		);
		assert.equal(error.details.state, 'approved');
		assert.equal(gate.calls.length, 1);
		assert.equal(h.ledger.get(h.id)!.state, 'approved');
		const events = h.ledger.auditEvents(h.id).map((event) => event.event);
		assert.deepEqual(events, ['prepared', 'approved', 'send_started', 'login_required']);
		assert.equal(h.ledger.get(h.id)!.last_error, null);

		// After login the same approved draft and hash can be sent again in one
		// new batch; no new draft is created.
		const ok = makeWorker();
		const result = await runGuardedSend(h.ledger, h.id, {
			agent: 'freebuff-26',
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

test('public listing check mode: the batch contact-button guard is the login gate', async () => {
	// Public (logged-out) listing HTML has the login gate and no contact form;
	// public mode still verifies liveness, ad id, city, poster and title and
	// runs the one batch, where the pre-click guard checks the real button.
	const h = seed();
	try {
		const { worker, calls } = makeWorker();
		const result = await runGuardedSend(h.ledger, h.id, {
			agent: 'freebuff-26',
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
					agent: 'freebuff-26',
					worker,
					pages: makePages({ status: 200, html: `${LISTING_FIXTURE}<p>Diese Anzeige ist nicht mehr verfügbar.</p>` }),
					listingCheck: 'public'
				}),
			'pre_send_check_failed'
		);
		assert.equal(error.details.check, 'listing_gone');
		assert.equal(calls.length, 0);
		assert.equal(gone.ledger.get(gone.id)!.state, 'approved');
		assert.equal(gone.ledger.auditEvents(gone.id).at(-1)?.event, 'pre_send_check_failed');
	} finally {
		gone.cleanup();
	}
});

test('captcha/check page in the send batch: human_check_required, sent_unverified, no retry', async () => {
	const h = seed();
	try {
		const captchaUrl = 'https://www.kleinanzeigen.de/captcha.html';
		const { worker, calls } = makeWorker({
			result: { ok: false, code: 'human_check_required', exitCode: 5, url: captchaUrl, title: 'CUBA human verification' }
		});
		const error = await expectError(
			() =>
				runGuardedSend(h.ledger, h.id, {
					agent: 'freebuff-26',
					worker,
					pages: makePages({ status: 200, html: loggedInListing() })
				}),
			'human_check_required'
		);
		assert.equal(error.details.blockedUrl, captchaUrl);
		assert.equal(error.details.pageTitle, 'CUBA human verification');
		assert.equal(calls.length, 1);
		assert.equal(h.ledger.get(h.id)!.state, 'sent_unverified');
		const human = h.ledger.auditEvents(h.id).filter((event) => event.event === 'human_check');
		assert.equal(human.length, 1);
		assert.equal(JSON.parse(human[0].metadata).blockedUrl, captchaUrl);
		assert.equal(JSON.parse(human[0].metadata).pageTitle, 'CUBA human verification');

		await expectError(
			() =>
				runGuardedSend(h.ledger, h.id, {
					agent: 'freebuff-26',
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

test('listing gone, other city, wrong host and poster mismatch stop before any browser batch', async () => {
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
						pages: makePages(entry.listing)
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

test('poster mismatch keeps the draft approved; correcting the recipient allows the same draft to send', async () => {
	const h = seed();
	try {
		const mismatch = loggedInListing().replaceAll('<h2>S.B</h2>', '<h2>M.K</h2>');
		const { worker: firstWorker, calls: firstCalls } = makeWorker();
		await expectError(
			() =>
				runGuardedSend(h.ledger, h.id, {
					agent: 'freebuff-26',
					worker: firstWorker,
					pages: makePages({ status: 200, html: mismatch })
				}),
			'pre_send_check_failed'
		);
		assert.equal(firstCalls.length, 0);
		assert.equal(h.ledger.get(h.id)!.state, 'approved');

		const corrected = h.ledger.correctRecipient(h.id, { recipientName: 'M.K', actor: 'freebuff-26' });
		assert.equal(corrected.state, 'approved');
		assert.equal(corrected.recipient_name, 'M.K');
		assert.equal(corrected.message_sha256, h.record.message_sha256);

		const { worker, calls } = makeWorker({
			verificationOutput: payloadJson([{ recipient: 'M.K', messageId: MESSAGE_ID }])
		});
		const result = await runGuardedSend(h.ledger, h.id, {
			agent: 'freebuff-26',
			approvalRef: 'msg-52',
			worker,
			pages: makePages({ status: 200, html: mismatch })
		});
		assert.equal(result.status, 'verified');
		assert.equal(calls.length, 1);
		const events = h.ledger.auditEvents(h.id).map((event) => event.event);
		assert.deepEqual(events, [
			'prepared',
			'approved',
			'pre_send_check_failed',
			'recipient_corrected',
			'send_started',
			'send_clicked',
			'sent',
			'verified'
		]);
	} finally {
		h.cleanup();
	}
});

test('worker error in the send batch is uncertain: terminal sent_unverified, never failed', async () => {
	const h = seed();
	try {
		const { worker, calls } = makeWorker({ result: { ok: false, code: 'tool_error', message: 'type failed' } });
		await expectError(
			() =>
				runGuardedSend(h.ledger, h.id, {
					agent: 'freebuff-26',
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

test('messages parser matches real messages-page markup and exact approved text', () => {
	const input = { recipientName: RECIPIENT, listingTitle: LISTING_TITLE, messageText: MESSAGE };
	const found = verifyMessageInThreads(messagesPage([{ messageId: MESSAGE_ID }]), input);
	assert.equal(found.found, true);
	assert.equal(found.threadUrl, MESSAGES_URL);
	assert.equal(found.conversationId, null);
	assert.equal(found.messageId, MESSAGE_ID);

	const fromFixture = verifyMessageInThreads(MESSAGES_FIXTURE, input);
	assert.equal(fromFixture.found, true);
	assert.equal(fromFixture.threadUrl, MESSAGES_URL);
	assert.equal(fromFixture.messageId, MESSAGE_ID);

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

test('verification payload carries the same checks as the HTML parser', () => {
	const input = { recipientName: RECIPIENT, listingTitle: LISTING_TITLE, messageText: MESSAGE };
	const parsed = (threads: ThreadSpec[]) => parseVerificationPayload(payloadJson(threads))!;

	const found = verifyMessageInPayload(parsed([{ messageId: MESSAGE_ID }]), input);
	assert.equal(found.found, true);
	assert.equal(found.threadUrl, MESSAGES_URL);
	assert.equal(found.conversationId, null);
	assert.equal(found.messageId, MESSAGE_ID);

	assert.equal(verifyMessageInPayload(parsed([{ recipient: 'A.B' }]), input).reason, 'recipient_not_found');
	assert.equal(verifyMessageInPayload(parsed([{ title: 'Andere Wohnung' }]), input).reason, 'listing_title_not_found');
	assert.equal(verifyMessageInPayload(parsed([{ direction: 'incoming' }]), input).reason, 'message_text_not_found');
	assert.equal(
		verifyMessageInPayload(parsed([{ message: `${MESSAGE}\nPS: anders` }]), input).reason,
		'message_text_not_found'
	);
	assert.equal(verifyMessageInPayload(parsed([]), input).reason, 'empty_page');
});

test('one batch in one tab against the fake Browser MCP daemon: send, verify, one tab open and close', async () => {
	const sandbox = makeSandbox();
	let proc: Awaited<ReturnType<typeof startWorker>> | null = null;
	const dir = mkdtempSync(join(tmpdir(), 'housing-send-daemon-'));
	const ledger = new HousingLedger({ stateDir: join(dir, 'state') });
	try {
		const payloadFile = join(dir, 'verification-payload.json');
		writeFileSync(payloadFile, JSON.stringify(verificationPayload([{ messageId: MESSAGE_ID }])), 'utf8');
		proc = await startWorker(sandbox, {
			FAKE_MCP_EVAL_RESULT: payloadFile,
			FAKE_MCP_FAST_WAITS: '1'
		});

		const prepared = ledger.prepare(
			{
				platform: 'kleinanzeigen',
				listingUrl: LISTING_URL,
				listingId: AD_ID,
				recipientName: RECIPIENT,
				purpose: 'mietangebot',
				messageText: MESSAGE
			},
			{ actor: 'freebuff-26' }
		);
		const approved = ledger.approve(
			prepared.request.id,
			{ approvalRef: 'msg-52', approver: 'michael', messageSha256: prepared.request.message_sha256 },
			{ actor: 'michael' }
		);

		const result = await runGuardedSend(ledger, approved.id, {
			agent: 'freebuff-26',
			actor: 'freebuff-26',
			worker: createWorkerPort({ home: sandbox.home }),
			pages: makePages({ status: 200, html: loggedInListing() })
		});
		assert.equal(result.status, 'verified');
		assert.equal(result.messageId, MESSAGE_ID);
		assert.equal(ledger.get(approved.id)!.state, 'verified');

		const fake = readFakeState(sandbox);
		assert.equal(fake.sentMessages.length, 1);
		assert.equal(fake.sentMessages[0].message, MESSAGE);
		assert.equal(fake.sentMessages[0].adUrl, LISTING_URL);
		assert.equal(fake.tabs.length, 0);
		assert.equal(fake.maxOpenTabs, 1);

		const events = readLog(sandbox).map((entry) => entry.event);
		assert.equal(events.filter((event) => event === 'tab_open').length, 1);
		assert.equal(events.filter((event) => event === 'tab_close').length, 1);
		assert.ok(events.includes('form_open'));
		assert.ok(events.includes('form_fill'));
		assert.ok(events.includes('form_submit_click'));
		assert.ok(events.includes('navigate'));

		// The old synthetic `type <selector> <text>` form is rejected, as the
		// real daemon rejects more than one argument for `type`.
		const oldSyntax = await runBrowserCommands(
			'freebuff-26',
			[`goto ${LISTING_URL}`, 'click #viewad-contact-button', `type ${MESSAGE_FIELD_SELECTOR} ${JSON.stringify(MESSAGE)}`],
			{ home: sandbox.home }
		);
		assert.equal(oldSyntax.ok, false);
		assert.equal(readFakeState(sandbox).sentMessages.length, 1);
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
	const dir = mkdtempSync(join(tmpdir(), 'housing-send-daemon-'));
	const ledger = new HousingLedger({ stateDir: join(dir, 'state') });
	try {
		const payloadFile = join(dir, 'verification-payload.json');
		writeFileSync(payloadFile, JSON.stringify(verificationPayload([{ messageId: MESSAGE_ID }])), 'utf8');
		proc = await startWorker(sandbox, {
			FAKE_MCP_EVAL_RESULT: payloadFile,
			FAKE_MCP_EVAL_MAX_CHARS: '60',
			FAKE_MCP_FAST_WAITS: '1'
		});
		const prepared = ledger.prepare(
			{
				platform: 'kleinanzeigen',
				listingUrl: LISTING_URL,
				listingId: AD_ID,
				recipientName: RECIPIENT,
				purpose: 'mietangebot',
				messageText: MESSAGE
			},
			{ actor: 'freebuff-26' }
		);
		const approved = ledger.approve(
			prepared.request.id,
			{ approvalRef: 'msg-52', approver: 'michael', messageSha256: prepared.request.message_sha256 },
			{ actor: 'michael' }
		);
		const error = await expectError(
			() =>
				runGuardedSend(ledger, approved.id, {
					agent: 'freebuff-26',
					worker: createWorkerPort({ home: sandbox.home }),
					pages: makePages({ status: 200, html: loggedInListing() })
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
	const dir = mkdtempSync(join(tmpdir(), 'housing-send-daemon-'));
	const ledger = new HousingLedger({ stateDir: join(dir, 'state') });
	try {
		proc = await startWorker(sandbox, { FAKE_MCP_LOGGED_OUT: '1', FAKE_MCP_FAST_WAITS: '1' });
		const prepared = ledger.prepare(
			{
				platform: 'kleinanzeigen',
				listingUrl: LISTING_URL,
				listingId: AD_ID,
				recipientName: RECIPIENT,
				purpose: 'mietangebot',
				messageText: MESSAGE
			},
			{ actor: 'freebuff-26' }
		);
		const approved = ledger.approve(
			prepared.request.id,
			{ approvalRef: 'msg-52', approver: 'michael', messageSha256: prepared.request.message_sha256 },
			{ actor: 'michael' }
		);
		const error = await expectError(
			() =>
				runGuardedSend(ledger, approved.id, {
					agent: 'freebuff-26',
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
		const events = readLog(sandbox).map((entry) => entry.event);
		assert.equal(events.filter((event) => event === 'tab_open').length, 1);
		assert.equal(events.filter((event) => event === 'tab_close').length, 1);
		const audit = ledger.auditEvents(approved.id).map((event) => event.event);
		assert.deepEqual(audit, ['prepared', 'approved', 'send_started', 'login_required']);
	} finally {
		await stopWorkerProc(proc);
		ledger.close();
		rmSync(dir, { recursive: true, force: true });
		cleanupSandbox(sandbox);
	}
});
