// Guarded WG-Gesucht send path (issue 6).
//
// The send goes through the persistent one-tab browser worker and WG-Gesucht's
// own contact form. It never calls internal endpoints (`/api/`, `/qs.php`,
// `/nachricht-senden.html`), never reads CSRF values or cookies, and never
// logs secrets. Every state change goes through the SQLite ledger.
//
// A human check (`cuba.html` or challenge text) is never solved, bypassed,
// ticked, retried or continued. The worker keeps the single tab open and the
// request pauses until Michael handles the check in Chrome.
//
// Live sending stays blocked until this path is reviewed and verified against
// a real logged-in session. Tests use an injected worker port and saved HTML.
// The contact link, message field and submit button selectors below were
// checked read-only against the logged-in WG-Gesucht pages on 2026-12-30.
// The thread-page markup read by `messages.ts` was checked read-only on the
// logged-in account on 2026-12-30. Live wiring must open the thread page
// (`/nachricht.html?nachrichten-id=<id>`) for verification, not only the
// conversation list at `/nachrichten.html`.

import { detectHumanCheck, HUMAN_CHECK_MESSAGE, HUMAN_CHECK_URL_PATTERNS } from './human-check.ts';
import { HousingToolsetError } from '../../core/errors.ts';
import { sha256Hex, type HousingLedger, type RequestRecord } from '../../core/ledger.ts';
import { assertTransition } from '../../core/state-machine.ts';
import { verifyMessageInThreads } from './messages.ts';
import { parseListingHtml } from './parse.ts';
import { tryParseListingUrl } from './url.ts';

export const MESSAGES_URL = 'https://www.wg-gesucht.de/nachrichten.html';

// Selectors checked read-only on the logged-in WG-Gesucht pages on 2026-12-30:
// the listing's "Nachricht senden" links carry wgg-btn-primary and point to
// /nachricht-senden/<slug>.<id>.html; the contact page has form#messenger_form
// with textarea#message_input (name=content) and a submit button.
export const CONTACT_LINK_SELECTOR = "a.wgg-btn-primary[href*='nachricht-senden']";
export const MESSAGE_FIELD_SELECTOR = '#message_input';
export const SUBMIT_BUTTON_SELECTOR = '#messenger_form button[type=submit]';

// The worker stops the batch, keeps the single tab open and returns
// human_check_required when one of these URL patterns is reached.
export const BLOCKED_URL_PATTERNS = [...HUMAN_CHECK_URL_PATTERNS];

const REMOVED_PAGE_PATTERN =
	/Diese Anzeige ist nicht mehr verfügbar|Anzeige wurde gelöscht|Anzeige ist deaktiviert|nicht mehr online/i;
const LOGIN_WALL_PATTERN = /bitte melde dich an|melde dich an, um|einloggen, um eine nachricht/i;

export type WorkerRunResult = {
	ok: boolean;
	code?: string;
	message?: string;
	output?: string;
	url?: string;
	title?: string;
	tabId?: string;
	exitCode?: number;
};

export type SendWorkerPort = {
	run(
		agent: string,
		commands: string[],
		options: { blockedUrlPatterns?: string[] }
	): Promise<WorkerRunResult>;
};

export type PageReadResult = { status: number; html: string | null };

export type SendPagePort = {
	readListingHtml(url: string): Promise<PageReadResult>;
	readMessagesHtml(url: string): Promise<PageReadResult>;
};

export type GuardedSendOptions = {
	agent: string;
	approvalRef?: string;
	actor?: string;
	worker: SendWorkerPort;
	pages: SendPagePort;
};

export type GuardedSendResult = {
	ok: true;
	status: 'verified';
	requestId: string;
	state: 'verified';
	threadUrl: string;
	conversationId: string | null;
	messageId: string | null;
	messageTimestamp: string | null;
	title: string;
};

function normalizeName(value: string): string {
	return value.replace(/\s+/g, ' ').trim().toLowerCase();
}

export function detectLoginWall(text: string): boolean {
	return LOGIN_WALL_PATTERN.test(text);
}

/** Browser commands that fill the contact form with the exact approved text. */
export function buildSendCommands(listingUrl: string, messageText: string): string[] {
	return [
		`goto ${listingUrl}`,
		`click ${JSON.stringify(CONTACT_LINK_SELECTOR)}`,
		'wait 3000',
		`fill ${JSON.stringify(MESSAGE_FIELD_SELECTOR)} ${JSON.stringify(messageText)}`,
		`click ${JSON.stringify(SUBMIT_BUTTON_SELECTOR)}`
	];
}

async function runWorker(
	worker: SendWorkerPort,
	agent: string,
	commands: string[]
): Promise<WorkerRunResult> {
	try {
		const result = await worker.run(agent, commands, { blockedUrlPatterns: BLOCKED_URL_PATTERNS });
		return result ?? { ok: false, code: 'tool_error', message: 'worker returned no result' };
	} catch (error) {
		return {
			ok: false,
			code: 'tool_error',
			message: error instanceof Error ? error.message : String(error)
		};
	}
}

// A pre-send check failed before any browser work: nothing was clicked or
// sent. Record an audit row on the approved draft and leave it approved so a
// corrected draft (for example a fixed recipient after poster_mismatch) can be
// sent again without creating a new draft or contact.
function failPreSend(
	ledger: HousingLedger,
	record: RequestRecord,
	check: string,
	reason: string,
	actor: string | undefined,
	extra: Record<string, unknown> = {}
): never {
	ledger.recordEvent(record.id, {
		event: 'pre_send_check_failed',
		reason: `${check}: ${reason}`,
		actor,
		metadata: { check, ...extra }
	});
	throw new HousingToolsetError('pre_send_check_failed', `pre-send check failed (${check}): ${reason}`, {
		requestId: record.id,
		check,
		state: record.state,
		...extra
	});
}

type ChallengeInfo = { blockedUrl: string; pageTitle: string };

function challengeFromWorker(result: WorkerRunResult, fallbackUrl: string): ChallengeInfo | null {
	const url = result.url && /^https?:\/\//.test(result.url) ? result.url : null;
	const detection = detectHumanCheck({
		url,
		title: result.title ?? null,
		html: result.output ?? null
	});
	if (result.code === 'human_check_required' || detection.type === 'human_check_required') {
		return {
			blockedUrl: url ?? fallbackUrl,
			pageTitle: result.title?.trim() || 'WG-Gesucht human check'
		};
	}
	return null;
}

function pauseForHuman(
	ledger: HousingLedger,
	record: RequestRecord,
	challenge: ChallengeInfo,
	stage: string,
	actor: string | undefined
): void {
	try {
		ledger.recordHumanCheck(record.id, {
			blockedUrl: challenge.blockedUrl,
			pageTitle: challenge.pageTitle,
			reason: `human check page at ${stage}`,
			actor,
			metadata: { stage }
		});
	} catch {
		// A malformed blocked URL must not hide the pause itself.
	}
}

export async function runGuardedSend(
	ledger: HousingLedger,
	id: string,
	options: GuardedSendOptions
): Promise<GuardedSendResult> {
	const record = ledger.get(id);
	if (!record) throw new HousingToolsetError('not_found', `no request with id ${id}`, { id });
	if (record.platform !== 'wg-gesucht') {
		throw new HousingToolsetError('validation_error', 'guarded send only supports wg-gesucht requests', {
			platform: record.platform
		});
	}
	const actor = options.actor ?? options.agent;

	// 1. State, approval binding and message hash, before any browser work.
	assertTransition(record.state, 'sending');
	if (!record.approval_ref || !record.approver || !record.approved_at) {
		throw new HousingToolsetError('approval_mismatch', 'approved request has no complete approval binding', {
			requestId: record.id
		});
	}
	if (options.approvalRef !== undefined && options.approvalRef.trim() !== record.approval_ref) {
		throw new HousingToolsetError('approval_mismatch', 'approval reference does not match the bound approval', {
			requestId: record.id
		});
	}
	if (sha256Hex(record.message_text) !== record.message_sha256) {
		throw new HousingToolsetError('approval_mismatch', 'stored message text no longer matches the approved hash', {
			requestId: record.id
		});
	}

	// 2. Allowlisted host and listing URL, before any browser work.
	const ref = tryParseListingUrl(record.listing_url);
	if (!ref) {
		failPreSend(ledger, record, 'url_not_allowed', 'listing URL is not an allowlisted WG-Gesucht listing URL', actor);
	}
	if (ref.listingId !== record.listing_id) {
		failPreSend(ledger, record, 'listing_id_mismatch', 'listing URL id differs from the draft listing id', actor, {
			urlListingId: ref.listingId,
			listingId: record.listing_id
		});
	}

	// 3. Re-read the listing and check that it is live, in Karlsruhe city and
	//    still by the same poster.
	let listingRead: PageReadResult;
	try {
		listingRead = await options.pages.readListingHtml(ref.url);
	} catch {
		failPreSend(ledger, record, 'listing_read_failed', 'could not re-read the listing page', actor);
	}
	if (!listingRead || listingRead.status !== 200 || !listingRead.html) {
		failPreSend(ledger, record, 'listing_gone', `listing page returned status ${listingRead?.status ?? 'none'}`, actor, {
			httpStatus: listingRead?.status ?? null
		});
	}
	if (REMOVED_PAGE_PATTERN.test(listingRead.html)) {
		failPreSend(ledger, record, 'listing_gone', 'listing page shows that the ad was removed', actor);
	}
	let parsedListing;
	try {
		parsedListing = parseListingHtml(listingRead.html, { url: ref.url });
	} catch {
		failPreSend(ledger, record, 'listing_mismatch', 're-read listing page is not a WG-Gesucht listing page', actor);
	}
	if (parsedListing.type === 'human_check_required') {
		const challenge: ChallengeInfo = {
			blockedUrl:
				parsedListing.blockedUrl && /^https?:\/\//.test(parsedListing.blockedUrl) ? parsedListing.blockedUrl : ref.url,
			pageTitle: parsedListing.pageTitle?.trim() || 'WG-Gesucht human check'
		};
		pauseForHuman(ledger, record, challenge, 'read_listing', actor);
		throw new HousingToolsetError('human_check_required', HUMAN_CHECK_MESSAGE, {
			requestId: record.id,
			state: record.state,
			blockedUrl: challenge.blockedUrl,
			pageTitle: challenge.pageTitle
		});
	}
	const listing = parsedListing.listing;
	if (!listing.listingId || listing.listingId !== record.listing_id) {
		failPreSend(ledger, record, 'listing_mismatch', 're-read listing page does not show the draft listing id', actor, {
			pageListingId: listing.listingId,
			listingId: record.listing_id
		});
	}
	if (listing.cityCheck.classification !== 'karlsruhe_city') {
		failPreSend(
			ledger,
			record,
			'outside_karlsruhe',
			`listing location is not confirmed as city of Karlsruhe (${listing.cityCheck.classification}: ${listing.cityCheck.reason})`,
			actor,
			{ classification: listing.cityCheck.classification, reason: listing.cityCheck.reason }
		);
	}
	// 4. Login check from the re-read page. Nothing is clicked or changed.
	//    Checked before the poster comparison because a logged-out page hides
	//    the poster name.
	if (!listing.isLoggedIn || listing.contactRequiresLogin) {
		ledger.recordEvent(record.id, {
			event: 'login_required',
			reason: 'listing page shows a login gate or a logged-out state',
			actor,
			metadata: { isLoggedIn: listing.isLoggedIn, contactRequiresLogin: listing.contactRequiresLogin }
		});
		throw new HousingToolsetError(
			'login_required',
			'not logged in on WG-Gesucht; log in in Chrome, then send the same approved draft again',
			{ requestId: record.id, state: record.state, isLoggedIn: listing.isLoggedIn, contactRequiresLogin: listing.contactRequiresLogin }
		);
	}
	if (normalizeName(listing.posterName ?? '') !== normalizeName(record.recipient_name)) {
		failPreSend(ledger, record, 'poster_mismatch', 'poster on the listing page differs from the draft recipient', actor, {
			draftRecipient: record.recipient_name
		});
	}
	if (!listing.title) {
		failPreSend(ledger, record, 'listing_title_missing', 'listing page has no title to verify the thread', actor);
	}
	if (!listing.hasContactLink) {
		failPreSend(ledger, record, 'contact_form_missing', 'listing page has no contact link', actor);
	}

	// 5. Open the listing in the one agent tab and check the visible page.
	const opened = await runWorker(options.worker, options.agent, [`goto ${ref.url}`, 'get text']);
	if (!opened.ok) {
		const challenge = challengeFromWorker(opened, ref.url);
		if (challenge) {
			pauseForHuman(ledger, record, challenge, 'open_listing', actor);
			throw new HousingToolsetError('human_check_required', HUMAN_CHECK_MESSAGE, {
				requestId: record.id,
				state: record.state,
				blockedUrl: challenge.blockedUrl,
				pageTitle: challenge.pageTitle
			});
		}
		ledger.recordEvent(record.id, {
			event: 'send_error',
			reason: `browser worker error before send: ${opened.code ?? 'tool_error'}`,
			actor,
			metadata: { stage: 'open_listing', code: opened.code ?? 'tool_error' }
		});
		ledger.markFailed(record.id, { reason: `browser worker error before send: ${opened.code ?? 'tool_error'}`, actor });
		throw new HousingToolsetError('send_failed', 'browser worker failed before anything was filled or clicked', {
			requestId: record.id,
			state: 'failed',
			code: opened.code ?? 'tool_error'
		});
	}
	const openedChallenge = challengeFromWorker(opened, ref.url);
	if (openedChallenge) {
		pauseForHuman(ledger, record, openedChallenge, 'open_listing', actor);
		throw new HousingToolsetError('human_check_required', HUMAN_CHECK_MESSAGE, {
			requestId: record.id,
			state: record.state,
			blockedUrl: openedChallenge.blockedUrl,
			pageTitle: openedChallenge.pageTitle
		});
	}
	if (detectLoginWall(opened.output ?? '')) {
		ledger.recordEvent(record.id, {
			event: 'login_required',
			reason: 'listing page in the browser shows a login wall',
			actor
		});
		throw new HousingToolsetError('login_required', 'not logged in on WG-Gesucht; log in in Chrome, then send again', {
			requestId: record.id,
			state: record.state
		});
	}

	// 6. Take the approval lock: approved -> sending. A duplicate or concurrent
	//    call fails here, before the form is filled or the send button clicked.
	ledger.beginSend(record.id, { approvalRef: record.approval_ref, actor });

	// 7. Fill WG-Gesucht's own contact form with the exact approved text and
	//    click the visible send button. The worker owns one tab per batch and
	//    closes it afterwards, so the fill and the click run in the same batch.
	//    From the first command of this batch on, the outcome is uncertain
	//    unless the thread is verified in the platform's own messages page.
	const send = await runWorker(options.worker, options.agent, buildSendCommands(ref.url, record.message_text));
	const sendChallenge = challengeFromWorker(send, ref.url);
	if (sendChallenge) {
		pauseForHuman(ledger, record, sendChallenge, 'send_batch', actor);
		ledger.markSentUnverified(record.id, {
			reason: 'a human check page appeared while filling or sending; outcome unverified',
			actor
		});
		throw new HousingToolsetError('human_check_required', HUMAN_CHECK_MESSAGE, {
			requestId: record.id,
			state: 'sent_unverified',
			blockedUrl: sendChallenge.blockedUrl,
			pageTitle: sendChallenge.pageTitle
		});
	}
	if (!send.ok) {
		ledger.recordEvent(record.id, {
			event: 'send_error',
			reason: `browser worker error in the send batch: ${send.code ?? 'tool_error'}`,
			actor,
			metadata: { stage: 'send_batch', code: send.code ?? 'tool_error' }
		});
		ledger.markSentUnverified(record.id, {
			reason: `send batch outcome uncertain: ${send.code ?? 'tool_error'}`,
			actor
		});
		throw new HousingToolsetError(
			'sent_unverified',
			'the send batch failed; the outcome is uncertain and the request is terminal without retry',
			{ requestId: record.id, state: 'sent_unverified', code: send.code ?? 'tool_error' }
		);
	}
	ledger.recordEvent(record.id, {
		event: 'send_clicked',
		reason: null,
		actor,
		metadata: { approvalRef: record.approval_ref, messageSha256: record.message_sha256 }
	});

	// 9. Verify in WG-Gesucht's own messages page. A toast or button state is
	//    never accepted as proof.
	const nav = await runWorker(options.worker, options.agent, [`goto ${MESSAGES_URL}`, 'get text']);
	const navChallenge = challengeFromWorker(nav, MESSAGES_URL);
	if (navChallenge) {
		pauseForHuman(ledger, record, navChallenge, 'verify_thread', actor);
		ledger.markSentUnverified(record.id, {
			reason: 'a human check page appeared while opening the messages page; outcome unverified',
			actor
		});
		throw new HousingToolsetError('human_check_required', HUMAN_CHECK_MESSAGE, {
			requestId: record.id,
			state: 'sent_unverified',
			blockedUrl: navChallenge.blockedUrl,
			pageTitle: navChallenge.pageTitle
		});
	}
	if (!nav.ok) {
		ledger.markSentUnverified(record.id, {
			reason: `could not open the messages page after send: ${nav.code ?? 'tool_error'}`,
			actor
		});
		throw new HousingToolsetError(
			'sent_unverified',
			'the message could not be verified in the messages page; the request is terminal and will not retry',
			{ requestId: record.id, state: 'sent_unverified', code: nav.code ?? 'tool_error' }
		);
	}
	if (detectLoginWall(nav.output ?? '')) {
		ledger.markSentUnverified(record.id, {
			reason: 'the messages page showed a login wall; outcome unverified',
			actor
		});
		throw new HousingToolsetError('sent_unverified', 'the messages page showed a login wall; outcome unverified', {
			requestId: record.id,
			state: 'sent_unverified'
		});
	}

	let messagesRead: PageReadResult;
	try {
		messagesRead = await options.pages.readMessagesHtml(MESSAGES_URL);
	} catch {
		messagesRead = { status: 0, html: null };
	}
	const verification =
		messagesRead && messagesRead.status === 200 && messagesRead.html
			? verifyMessageInThreads(messagesRead.html, {
					recipientName: record.recipient_name,
					listingTitle: listing.title,
					messageText: record.message_text
				})
			: {
					found: false,
					threadUrl: null,
					conversationId: null,
					messageId: null,
					messageTimestamp: null,
					reason: 'messages_page_unavailable'
				};

	if (!verification.found || !verification.threadUrl) {
		const reason = `sent message not found in the messages page (${verification.reason ?? 'not_found'})`;
		ledger.markSentUnverified(record.id, { reason, actor });
		throw new HousingToolsetError(
			'sent_unverified',
			'the send click appeared to work but the thread with the exact message was not found; the request is terminal and will not retry',
			{ requestId: record.id, state: 'sent_unverified', reason: verification.reason ?? 'not_found' }
		);
	}

	// 10. Record the thread, then mark verified.
	ledger.markSent(record.id, {
		sentAt: verification.messageTimestamp ?? undefined,
		conversationId: verification.conversationId ?? undefined,
		platformMessageId: verification.messageId ?? undefined,
		actor
	});
	ledger.markVerified(record.id, {
		threadUrl: verification.threadUrl,
		conversationId: verification.conversationId ?? undefined,
		platformMessageId: verification.messageId ?? undefined,
		actor
	});

	return {
		ok: true,
		status: 'verified',
		requestId: record.id,
		state: 'verified',
		threadUrl: verification.threadUrl,
		conversationId: verification.conversationId,
		messageId: verification.messageId,
		messageTimestamp: verification.messageTimestamp,
		title: listing.title
	};
}
