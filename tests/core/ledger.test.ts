// Offline tests for the SQLite ledger, audit trail and draft/approval state
// machine (issue 2). No network, browser or platform calls.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { HousingToolsetError, isHousingToolsetError } from '../../src/core/errors.ts';
import { HousingLedger, sanitizeMetadata, sha256Hex } from '../../src/core/ledger.ts';
import {
	PINNED_LEGACY_PRE_CLICK_RECOVERY,
	isPinnedLegacyPreClickRecovery
} from '../../src/core/pre-send-recovery.ts';
import {
	buildPreSendGuardCommand,
	buildReadinessCommand,
	buildSendCommands,
	classifySendBatchFailure,
	CONTACT_LINK_SELECTOR,
	PRE_SEND_GUARD_MARKER,
	PRE_SEND_READY_TIMEOUT_MARKER
} from '../../src/platforms/wg-gesucht/send.ts';
import {
	ALLOWED_TRANSITIONS,
	REQUEST_STATES,
	assertTransition,
	canTransition,
	isTerminalState,
	type RequestState
} from '../../src/core/state-machine.ts';

const MESSAGE = 'Guten Tag,\n\nbitte senden Sie mir ein Mietangebot.\n\nMit freundlichen Grüßen\nMichael Banucu';
const MESSAGE_HASH = sha256Hex(MESSAGE);

const DRAFT = {
	platform: 'kleinanzeigen',
	listingUrl: 'https://www.kleinanzeigen.de/s-anzeige/moebliertes-wg-zimmer/3607062728-199-9187',
	listingId: '3607062728',
	recipientName: 'S.B',
	purpose: 'mietangebot',
	messageText: MESSAGE
};

const APPROVAL = { approvalRef: 'msg-52', approver: 'michael', messageSha256: MESSAGE_HASH };

function withLedger<T>(fn: (ledger: HousingLedger, dir: string) => T): T {
	const dir = mkdtempSync(join(tmpdir(), 'housing-core-'));
	const ledger = new HousingLedger({ stateDir: dir });
	try {
		return fn(ledger, dir);
	} finally {
		ledger.close();
		rmSync(dir, { recursive: true, force: true });
	}
}

function expectCode(fn: () => unknown, code: string): HousingToolsetError {
	try {
		fn();
	} catch (error) {
		assert.ok(isHousingToolsetError(error), `expected HousingToolsetError, got ${String(error)}`);
		assert.equal(error.code, code, `unexpected error code: ${error.message}`);
		return error;
	}
	assert.fail(`expected error ${code}, but no error was thrown`);
}

function preparedApproved(ledger: HousingLedger, draft = DRAFT, approval = APPROVAL): string {
	const { request } = ledger.prepare(draft);
	ledger.approve(request.id, approval);
	return request.id;
}

test('happy path prepared -> approved -> sending -> sent -> verified with audit rows', () => {
	withLedger((ledger) => {
		const prepared = ledger.prepare(DRAFT, { actor: 'freebuff-27' });
		assert.equal(prepared.duplicate, false);
		assert.equal(prepared.request.state, 'prepared');
		assert.equal(prepared.request.message_sha256, MESSAGE_HASH);
		assert.equal(prepared.request.message_text, MESSAGE);
		assert.equal(prepared.request.approval_ref, null);
		const id = prepared.request.id;

		const approved = ledger.approve(id, APPROVAL);
		assert.equal(approved.state, 'approved');
		assert.equal(approved.approval_ref, 'msg-52');
		assert.equal(approved.approver, 'michael');
		assert.ok(approved.approved_at);
		assert.equal(approved.message_sha256, MESSAGE_HASH);

		const sending = ledger.beginSend(id, { approvalRef: 'msg-52', actor: 'freebuff-27' });
		assert.equal(sending.state, 'sending');

		const sent = ledger.markSent(id, { conversationId: 'h9:bdlpww:2q770hv88', platformMessageId: 'm-1' });
		assert.equal(sent.state, 'sent');
		assert.ok(sent.sent_at);
		assert.equal(sent.conversation_id, 'h9:bdlpww:2q770hv88');
		assert.equal(sent.platform_message_id, 'm-1');

		const verified = ledger.markVerified(id, {
			threadUrl: 'https://www.kleinanzeigen.de/m-nachrichten.html',
			actor: 'freebuff-27'
		});
		assert.equal(verified.state, 'verified');
		assert.ok(verified.verified_at);
		assert.equal(verified.verified_thread_url, 'https://www.kleinanzeigen.de/m-nachrichten.html');

		const audit = ledger.auditEvents(id);
		assert.deepEqual(
			audit.map((event) => [event.event, event.previous_state, event.new_state]),
			[
				['prepared', null, 'prepared'],
				['approved', 'prepared', 'approved'],
				['send_started', 'approved', 'sending'],
				['sent', 'sending', 'sent'],
				['verified', 'sent', 'verified']
			]
		);
		assert.equal(audit[0].actor, 'freebuff-27');
		for (const event of audit) {
			assert.ok(event.created_at.length > 0);
			assert.doesNotThrow(() => JSON.parse(event.metadata));
		}
		assert.equal(ledger.status().byState.verified, 1);
		assert.equal(ledger.status().total, 1);
	});
});

test('every transition outside the allowlist is rejected', () => {
	for (const from of REQUEST_STATES) {
		for (const to of REQUEST_STATES) {
			if (canTransition(from, to)) {
				assert.doesNotThrow(() => assertTransition(from, to));
			} else {
				expectCode(() => assertTransition(from, to), 'invalid_transition');
			}
		}
	}
	for (const terminal of ['verified', 'sent_unverified'] as const) {
		assert.equal(isTerminalState(terminal), true);
		assert.deepEqual(ALLOWED_TRANSITIONS[terminal], []);
	}
	// failed can only return to approved through correctRecipient.
	assert.equal(isTerminalState('failed'), false);
	assert.deepEqual(ALLOWED_TRANSITIONS.failed, ['approved']);
	assert.equal(isTerminalState('prepared'), false);
});

test('terminal states are immutable through the ledger API', () => {
	withLedger((ledger) => {
		// verified cannot move anywhere
		const verifiedId = preparedApproved(ledger);
		ledger.beginSend(verifiedId);
		ledger.markSent(verifiedId);
		ledger.markVerified(verifiedId, { threadUrl: 'https://example.org/thread/1' });
		expectCode(() => ledger.approve(verifiedId, APPROVAL), 'invalid_transition');
		expectCode(() => ledger.beginSend(verifiedId), 'invalid_transition');
		expectCode(() => ledger.markFailed(verifiedId, { reason: 'late' }), 'invalid_transition');
		expectCode(() => ledger.markSentUnverified(verifiedId, { reason: 'late' }), 'invalid_transition');
		assert.equal(ledger.get(verifiedId)?.state, 'verified');

		// failed cannot move anywhere
		const failedDraft = { ...DRAFT, listingId: '111' };
		const failed = ledger.prepare(failedDraft).request;
		const failedRow = ledger.markFailed(failed.id, { reason: 'listing removed' });
		assert.equal(failedRow.state, 'failed');
		assert.equal(failedRow.last_error, 'listing removed');
		expectCode(() => ledger.approve(failed.id, APPROVAL), 'invalid_transition');
		expectCode(() => ledger.markFailed(failed.id, { reason: 'again' }), 'invalid_transition');
		expectCode(() => ledger.beginSend(failed.id), 'invalid_transition');
		expectCode(() => ledger.markVerified(failed.id, { threadUrl: 'https://example.org/t' }), 'invalid_transition');
		// A failed draft without an approval binding cannot be corrected.
		expectCode(() => ledger.correctRecipient(failed.id, { recipientName: 'M.K' }), 'approval_mismatch');
		assert.equal(ledger.get(failed.id)?.state, 'failed');

		// sent_unverified cannot move anywhere
		const unverifiedDraft = { ...DRAFT, listingId: '222' };
		const unverified = ledger.prepare(unverifiedDraft).request;
		ledger.approve(unverified.id, { ...APPROVAL, approvalRef: 'msg-53' });
		ledger.beginSend(unverified.id);
		const unverifiedRow = ledger.markSentUnverified(unverified.id, { reason: 'send click not confirmed in thread' });
		assert.equal(unverifiedRow.state, 'sent_unverified');
		expectCode(() => ledger.beginSend(unverified.id), 'invalid_transition');
		expectCode(() => ledger.markSent(unverified.id), 'invalid_transition');
		expectCode(() => ledger.markVerified(unverified.id, { threadUrl: 'https://example.org/t' }), 'invalid_transition');
		expectCode(() => ledger.markFailed(unverified.id, { reason: 'retry' }), 'invalid_transition');
		assert.equal(ledger.get(unverified.id)?.state, 'sent_unverified');
	});
});

test('skipped and out-of-order transitions are rejected by the ledger', () => {
	withLedger((ledger) => {
		const id = ledger.prepare(DRAFT).request.id;
		expectCode(() => ledger.markSent(id), 'invalid_transition');
		expectCode(() => ledger.markSentUnverified(id, { reason: 'x' }), 'invalid_transition');
		expectCode(() => ledger.markVerified(id, { threadUrl: 'https://example.org/t' }), 'invalid_transition');
		expectCode(() => ledger.beginSend(id), 'invalid_transition');
		assert.equal(ledger.get(id)?.state, 'prepared');

		ledger.approve(id, APPROVAL);
		expectCode(() => ledger.markVerified(id, { threadUrl: 'https://example.org/t' }), 'invalid_transition');
		expectCode(() => ledger.markSent(id), 'invalid_transition');
		expectCode(() => ledger.approve(id, APPROVAL), 'invalid_transition');
		assert.equal(ledger.get(id)?.state, 'approved');

		ledger.beginSend(id);
		expectCode(() => ledger.beginSend(id), 'invalid_transition');
		expectCode(() => ledger.approve(id, APPROVAL), 'invalid_transition');
		expectCode(() => ledger.markVerified(id, { threadUrl: 'https://example.org/t' }), 'invalid_transition');
		assert.equal(ledger.get(id)?.state, 'sending');

		ledger.markSent(id);
		expectCode(() => ledger.markSentUnverified(id, { reason: 'x' }), 'invalid_transition');
		expectCode(() => ledger.beginSend(id), 'invalid_transition');
		assert.equal(ledger.get(id)?.state, 'sent');
	});
});

test('releaseLoginRequired returns a sending draft to approved and keeps its approval binding', () => {
	withLedger((ledger) => {
		const id = ledger.prepare(DRAFT).request.id;
		ledger.approve(id, APPROVAL);
		ledger.beginSend(id);
		const released = ledger.releaseLoginRequired(id, { reason: 'login gate before click', actor: 'freebuff-26' });
		assert.equal(released.state, 'approved');
		assert.equal(released.approval_ref, APPROVAL.approvalRef);
		assert.equal(released.approver, APPROVAL.approver);
		const audit = ledger.auditEvents(id);
		assert.deepEqual(
			audit.map((event) => [event.event, event.previous_state, event.new_state]),
			[
				['prepared', null, 'prepared'],
				['approved', 'prepared', 'approved'],
				['send_started', 'approved', 'sending'],
				['login_required', 'sending', 'approved']
			]
		);
		// The same approved draft can start a new send attempt after login.
		assert.equal(ledger.beginSend(id).state, 'sending');
	});
});

test('correctRecipient corrects an approved draft and returns an unsent failed draft to approved', () => {
	withLedger((ledger) => {
		// Approved draft: recipient changes, state stays approved, message and binding stay.
		const id = preparedApproved(ledger);
		const corrected = ledger.correctRecipient(id, {
			recipientName: 'M.K',
			reason: 'platform account name differs from the name in the ad text',
			actor: 'freebuff-26'
		});
		assert.equal(corrected.state, 'approved');
		assert.equal(corrected.recipient_name, 'M.K');
		assert.equal(corrected.message_text, MESSAGE);
		assert.equal(corrected.message_sha256, MESSAGE_HASH);
		assert.equal(corrected.approval_ref, APPROVAL.approvalRef);
		assert.equal(corrected.approver, APPROVAL.approver);
		let audit = ledger.auditEvents(id);
		assert.deepEqual(
			audit.map((event) => [event.event, event.previous_state, event.new_state]),
			[
				['prepared', null, 'prepared'],
				['approved', 'prepared', 'approved'],
				['recipient_corrected', 'approved', 'approved']
			]
		);
		const metadata = JSON.parse(audit.at(-1)!.metadata) as Record<string, unknown>;
		assert.equal(metadata.previousRecipient, 'S.B');
		assert.equal(metadata.recipientName, 'M.K');
		assert.equal(metadata.messageSha256, MESSAGE_HASH);
		assert.equal(audit.at(-1)!.actor, 'freebuff-26');

		// Failed after a pre-send refusal: returns to approved and clears last_error.
		const other = ledger.prepare({ ...DRAFT, listingId: '555' }).request.id;
		ledger.approve(other, { ...APPROVAL, approvalRef: 'msg-55' });
		ledger.markFailed(other, { reason: 'poster_mismatch: poster on the listing page differs from the draft recipient' });
		const restored = ledger.correctRecipient(other, { recipientName: 'Frank Gutknecht', actor: 'freebuff-26' });
		assert.equal(restored.state, 'approved');
		assert.equal(restored.recipient_name, 'Frank Gutknecht');
		assert.equal(restored.last_error, null);
		assert.equal(restored.message_sha256, MESSAGE_HASH);
		audit = ledger.auditEvents(other);
		assert.deepEqual(
			audit.slice(-2).map((event) => [event.event, event.previous_state, event.new_state]),
			[
				['failed', 'approved', 'failed'],
				['recipient_corrected', 'failed', 'approved']
			]
		);
		// The same approved draft can start a new send attempt.
		assert.equal(ledger.beginSend(other).state, 'sending');
	});
});

test('correctRecipient rejects prepared, sending, sent and post-send states and invalid names', () => {
	withLedger((ledger) => {
		const id = ledger.prepare(DRAFT).request.id;
		expectCode(() => ledger.correctRecipient(id, { recipientName: 'M.K' }), 'invalid_transition');
		ledger.approve(id, APPROVAL);
		expectCode(() => ledger.correctRecipient(id, { recipientName: '   ' }), 'validation_error');
		// releaseLoginRequired only accepts a sending draft.
		expectCode(() => ledger.releaseLoginRequired(id, { reason: 'wrong state' }), 'invalid_transition');
		ledger.beginSend(id);
		expectCode(() => ledger.correctRecipient(id, { recipientName: 'M.K' }), 'invalid_transition');
		ledger.markSent(id);
		expectCode(() => ledger.correctRecipient(id, { recipientName: 'M.K' }), 'invalid_transition');
		ledger.markVerified(id, { threadUrl: 'https://example.org/thread/1' });
		expectCode(() => ledger.correctRecipient(id, { recipientName: 'M.K' }), 'invalid_transition');
		assert.equal(ledger.get(id)?.recipient_name, 'S.B');

		const unverified = ledger.prepare({ ...DRAFT, listingId: '666' }).request.id;
		ledger.approve(unverified, { ...APPROVAL, approvalRef: 'msg-56' });
		ledger.beginSend(unverified);
		ledger.markSentUnverified(unverified, { reason: 'not found in thread' });
		expectCode(() => ledger.correctRecipient(unverified, { recipientName: 'M.K' }), 'invalid_transition');
		assert.equal(ledger.get(unverified)?.state, 'sent_unverified');
	});
});

test('a draft that failed after a send attempt started cannot be corrected or returned to approved', () => {
	withLedger((ledger) => {
		// approved -> sending -> failed: the outcome may be unknown, so no correction.
		const afterStart = ledger.prepare({ ...DRAFT, listingId: '777' }).request.id;
		ledger.approve(afterStart, { ...APPROVAL, approvalRef: 'msg-77' });
		ledger.beginSend(afterStart);
		const failed = ledger.markFailed(afterStart, { reason: 'worker error after click' });
		assert.equal(failed.state, 'failed');
		assert.equal(failed.sent_at, null);
		expectCode(() => ledger.correctRecipient(afterStart, { recipientName: 'M.K', actor: 'freebuff-26' }), 'invalid_transition');
		const after = ledger.get(afterStart)!;
		assert.equal(after.state, 'failed');
		assert.equal(after.recipient_name, 'S.B');
		assert.equal(ledger.auditEvents(afterStart).at(-1)?.event, 'failed');

		// approved -> failed (no send attempt): correction still returns it to approved.
		const beforeStart = ledger.prepare({ ...DRAFT, listingId: '888' }).request.id;
		ledger.approve(beforeStart, { ...APPROVAL, approvalRef: 'msg-88' });
		ledger.markFailed(beforeStart, { reason: 'nothing was sent' });
		const restored = ledger.correctRecipient(beforeStart, { recipientName: 'M.K', actor: 'freebuff-26' });
		assert.equal(restored.state, 'approved');
		assert.equal(restored.recipient_name, 'M.K');
	});
});

test('duplicate prepare returns the existing record and reports a changed hash', () => {
	withLedger((ledger) => {
		const first = ledger.prepare(DRAFT).request;
		const same = ledger.prepare(DRAFT);
		assert.equal(same.duplicate, true);
		assert.equal(same.hashMismatch, false);
		assert.equal(same.request.id, first.id);

		const changed = ledger.prepare({ ...DRAFT, messageText: `${MESSAGE}\n\nPS: bitte um Rückruf.` });
		assert.equal(changed.duplicate, true);
		assert.equal(changed.hashMismatch, true);
		assert.equal(changed.request.id, first.id);
		assert.equal(changed.request.message_text, MESSAGE);
		assert.equal(changed.request.message_sha256, MESSAGE_HASH);

		assert.equal(ledger.list().length, 1);
		assert.equal(ledger.auditEvents(first.id).length, 1);

		// Same listing, different purpose or platform, is a new draft.
		const viewing = ledger.prepare({ ...DRAFT, purpose: 'viewing', messageText: 'Bitte um einen Besichtigungstermin.' });
		assert.equal(viewing.duplicate, false);
		assert.notEqual(viewing.request.id, first.id);
		const wg = ledger.prepare({ ...DRAFT, platform: 'wg-gesucht', listingId: '14491385', listingUrl: 'https://www.wg-gesucht.de/wg-zimmer-in-Karlsruhe-Weststadt.14491385.html' });
		assert.equal(wg.duplicate, false);
		assert.equal(ledger.list().length, 3);
	});
});

test('approval checks hash, listing and approval reference reuse', () => {
	withLedger((ledger) => {
		const first = ledger.prepare(DRAFT).request;
		const second = ledger.prepare({ ...DRAFT, listingId: '222' }).request;

		expectCode(() => ledger.approve(first.id, { ...APPROVAL, messageSha256: sha256Hex('other text') }), 'approval_mismatch');
		assert.equal(ledger.get(first.id)?.state, 'prepared');
		expectCode(() => ledger.approve(first.id, { ...APPROVAL, listingId: '222' }), 'approval_mismatch');
		assert.equal(ledger.get(first.id)?.state, 'prepared');
		expectCode(() => ledger.approve(first.id, { ...APPROVAL, messageSha256: 'not-a-hash' }), 'validation_error');
		expectCode(() => ledger.approve(first.id, { ...APPROVAL, approvalRef: '   ' }), 'validation_error');
		expectCode(() => ledger.approve(first.id, { ...APPROVAL, approver: '' }), 'validation_error');
		expectCode(() => ledger.approve('missing-id', APPROVAL), 'not_found');

		const approved = ledger.approve(first.id, { ...APPROVAL, listingId: '3607062728' });
		assert.equal(approved.state, 'approved');
		assert.equal(approved.approval_ref, 'msg-52');

		// The same approval reference cannot approve another draft.
		expectCode(() => ledger.approve(second.id, APPROVAL), 'approval_ref_reused');
		assert.equal(ledger.get(second.id)?.state, 'prepared');
		assert.equal(ledger.get(second.id)?.approval_ref, null);
	});
});

test('beginSend needs the bound approval and sent_unverified blocks retry', () => {
	withLedger((ledger) => {
		const id = ledger.prepare(DRAFT).request.id;
		expectCode(() => ledger.beginSend(id), 'invalid_transition');
		ledger.approve(id, APPROVAL);
		expectCode(() => ledger.beginSend(id, { approvalRef: 'another-ref' }), 'approval_mismatch');
		assert.equal(ledger.get(id)?.state, 'approved');

		const sending = ledger.beginSend(id, { approvalRef: 'msg-52' });
		assert.equal(sending.state, 'sending');
		const unverified = ledger.markSentUnverified(id, { reason: 'click sent, not found in thread' });
		assert.equal(unverified.state, 'sent_unverified');
		assert.equal(unverified.last_error, 'click sent, not found in thread');
		expectCode(() => ledger.beginSend(id), 'invalid_transition');
		assert.equal(ledger.get(id)?.state, 'sent_unverified');

		const other = ledger.prepare({ ...DRAFT, listingId: '333' }).request.id;
		ledger.approve(other, { ...APPROVAL, approvalRef: 'msg-54' });
		ledger.beginSend(other);
		const failed = ledger.markFailed(other, { reason: 'page never opened' });
		assert.equal(failed.state, 'failed');
		assert.equal(failed.sent_at, null);
	});
});

test('audit_events is append-only and human checks are recorded without a state change', () => {
	withLedger((ledger, dir) => {
		const id = ledger.prepare(DRAFT).request.id;
		const event = ledger.recordHumanCheck(id, {
			blockedUrl: 'https://www.wg-gesucht.de/cuba.html?page=/wg-zimmer-in-Karlsruhe-Weststadt.14491385.html',
			pageTitle: 'Überprüfung',
			reason: 'recaptcha page',
			actor: 'freebuff-27',
			metadata: { csrfToken: 'TOPSECRET-CSRF', cookie: 'TOPSECRET-COOKIE', attempt: 1 }
		});
		assert.equal(event.event, 'human_check');
		assert.equal(event.previous_state, 'prepared');
		assert.equal(event.new_state, 'prepared');
		const metadata = JSON.parse(event.metadata) as Record<string, unknown>;
		assert.equal(metadata.pageTitle, 'Überprüfung');
		assert.equal(metadata.attempt, 1);
		assert.equal('csrfToken' in metadata, false);
		assert.equal('cookie' in metadata, false);
		assert.equal(ledger.get(id)?.state, 'prepared');
		assert.equal(ledger.auditEvents(id).length, 2);

		// Direct UPDATE and DELETE on the audit table fail via triggers.
		const raw = new DatabaseSync(ledger.dbPath);
		try {
			assert.throws(() => raw.exec("UPDATE audit_events SET event = 'hacked'"), /append-only/);
			assert.throws(() => raw.exec('DELETE FROM audit_events'), /append-only/);
		} finally {
			raw.close();
		}
		assert.equal(ledger.auditEvents(id).length, 2);
		assert.equal(ledger.auditEvents(id)[1].event, 'human_check');
		assert.equal(readFileSync(join(dir, 'ledger.sqlite')).includes(Buffer.from('TOPSECRET')), false);
	});
});

test('state persists across closing and reopening the database', () => {
	const dir = mkdtempSync(join(tmpdir(), 'housing-reopen-'));
	try {
		const first = new HousingLedger({ stateDir: dir });
		const id = preparedApproved(first);
		first.recordHumanCheck(id, { blockedUrl: 'https://example.org/check', pageTitle: 'Check' });
		first.close();

		const second = new HousingLedger({ stateDir: dir });
		try {
			const record = second.get(id);
			assert.ok(record);
			assert.equal(record.state, 'approved');
			assert.equal(record.approval_ref, 'msg-52');
			assert.equal(record.message_sha256, MESSAGE_HASH);
			assert.equal(second.auditEvents(id).length, 3);
			assert.equal(second.list({ state: 'approved' }).length, 1);
			const sending = second.beginSend(id);
			assert.equal(sending.state, 'sending');
			second.close();

			const third = new HousingLedger({ stateDir: dir });
			try {
				assert.equal(third.get(id)?.state, 'sending');
			} finally {
				third.close();
			}
		} catch (error) {
			second.close();
			throw error;
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('state directory and database permissions are private and secrets are not stored', () => {
	withLedger((ledger, dir) => {
		assert.equal(statSync(dir).mode & 0o777, 0o700);
		assert.equal(statSync(ledger.dbPath).mode & 0o777, 0o600);
		const id = ledger.prepare(DRAFT).request.id;
		ledger.recordHumanCheck(id, {
			blockedUrl: 'https://example.org/check',
			pageTitle: 'Check',
			metadata: { password: 'TOPSECRET-PW', sessionToken: 'TOPSECRET-TOKEN', csrf: 'TOPSECRET-CSRF' }
		});
		const bytes = readFileSync(ledger.dbPath);
		for (const secret of ['TOPSECRET-PW', 'TOPSECRET-TOKEN', 'TOPSECRET-CSRF']) {
			assert.equal(bytes.includes(Buffer.from(secret)), false, `${secret} was written to the database`);
		}
	});
	assert.deepEqual(sanitizeMetadata({ cookie: 'a', nested: { authorization: 'b', ok: 2 }, list: [{ token: 'c', ok: 1 }] }), {
		nested: { ok: 2 },
		list: [{ ok: 1 }]
	});
	const long = sanitizeMetadata('x'.repeat(600)) as string;
	assert.ok(long.length <= 501 && long.endsWith('…'));
});

test('prepare validation rejects bad input without creating rows', () => {
	withLedger((ledger) => {
		expectCode(() => ledger.prepare({ ...DRAFT, platform: 'unknown-site' }), 'validation_error');
		expectCode(() => ledger.prepare({ ...DRAFT, purpose: 'spam' }), 'validation_error');
		expectCode(() => ledger.prepare({ ...DRAFT, listingUrl: 'ftp://example.org/x' }), 'validation_error');
		expectCode(() => ledger.prepare({ ...DRAFT, listingUrl: 'not a url' }), 'validation_error');
		expectCode(() => ledger.prepare({ ...DRAFT, listingId: 'bad id/with space' }), 'validation_error');
		expectCode(() => ledger.prepare({ ...DRAFT, recipientName: '   ' }), 'validation_error');
		expectCode(() => ledger.prepare({ ...DRAFT, messageText: '' }), 'validation_error');
		expectCode(() => ledger.prepare({ ...DRAFT, messageText: 'a\u0000b' }), 'validation_error');
		expectCode(() => ledger.list({ state: 'nope' }), 'validation_error');
		assert.equal(ledger.list().length, 0);
		assert.equal(ledger.get('missing'), null);
	});
});

// Keep the compiler honest about the state list used above.
const _states: readonly RequestState[] = REQUEST_STATES;
void _states;

const WG_DRAFT = {
	...DRAFT,
	platform: 'wg-gesucht',
	listingUrl: 'https://www.wg-gesucht.de/wg-zimmer-in-Karlsruhe-Weststadt.14491385.html',
	listingId: '14491385',
	recipientName: 'Jonas Huber'
};
const WG_APPROVAL = { ...APPROVAL, approvalRef: 'room-messages-3408-3434' };
const STRICT_CONTACT_ERROR =
	'✗ step 1: click "a.wgg-btn-primary[href*=\'nachricht-senden\']" — a.wgg-btn-primary[href*=\'nachricht-senden\'] matched 3 elements. Use a ref from `snapshot -i`, add { exact: true }, or pick one with .first() or .nth(i)\n' +
	'Page: https://www.wg-gesucht.de/wg-zimmer-in-Karlsruhe-Weststadt.14491385.html — "12 m2 – Helles WG-Zimmer in der Weststadt"';
const CURRENT_STRICT_CONTACT_ERROR =
	`✗ step 6: click ${JSON.stringify(CONTACT_LINK_SELECTOR)} — ${CONTACT_LINK_SELECTOR} matched 3 elements. Use a ref from \`snapshot -i\`, add { exact: true }, or pick one with .first() or .nth(i)\n` +
	'Page: https://www.wg-gesucht.de/wg-zimmer-in-Karlsruhe-Weststadt.14491385.html — "12 m2 – Helles WG-Zimmer in der Weststadt"';
const POST_CLICK_ERROR =
	'✗ step 9: eval (()=>{/* WGG_OPEN_THREAD */ … — Error: POST_SEND_THREAD_NOT_FOUND\n' +
	'Page: https://www.wg-gesucht.de/nachrichten.html';

type RecoverySeed = {
	legacy?: boolean;
	failureMeta?: Record<string, unknown>;
	eventsBeforeUnverified?: (ledger: HousingLedger, id: string) => void;
	skipSendError?: boolean;
	approvalRef?: string;
	listingId?: string;
};

function seedUnverifiedForRecovery(ledger: HousingLedger, options: RecoverySeed = {}): string {
	const draft = { ...WG_DRAFT, listingId: options.listingId ?? WG_DRAFT.listingId };
	const prepared = ledger.prepare(draft, { actor: 'freebuff-27' });
	const id = prepared.request.id;
	const approval = { ...WG_APPROVAL, approvalRef: options.approvalRef ?? WG_APPROVAL.approvalRef };
	ledger.approve(id, approval, { actor: 'michael' });
	ledger.beginSend(id, { approvalRef: approval.approvalRef, actor: 'freebuff-27' });
	if (options.eventsBeforeUnverified) options.eventsBeforeUnverified(ledger, id);
	const metadata = options.legacy
		? { stage: 'send_batch', code: 'tool_error' }
		: options.failureMeta ?? {
				stage: 'send_batch',
				code: 'tool_error',
				failedCommandIndex: 6,
				failedCommandKind: 'click',
				failureStage: 'contact_click_not_executed',
				preSendProof: true,
				workerStep: 6,
				workerError: CURRENT_STRICT_CONTACT_ERROR
			};
	if (!options.skipSendError) {
		ledger.recordEvent(id, {
			event: 'send_error',
			reason: 'browser worker error in the send batch: tool_error',
			actor: 'freebuff-27',
			metadata
		});
	}
	ledger.markSentUnverified(id, { reason: 'send batch outcome uncertain: tool_error', actor: 'freebuff-27' });
	return id;
}

function workerLogLinesFor(ledger: HousingLedger, id: string, options: { agent?: string } = {}): string[] {
	const audit = ledger.auditEvents(id);
	const started = [...audit].reverse().find((event) => event.event === 'send_started')!;
	const ended = [...audit].reverse().find((event) => event.event === 'sent_unverified')!;
	const start = Date.parse(started.created_at);
	const end = Date.parse(ended.created_at);
	const agent = options.agent ?? 'freebuff-27';
	const tabId = '1233002878';
	return [
		JSON.stringify({ at: new Date(start).toISOString(), pid: 1, event: 'operation_start', agent, lines: 17 }),
		JSON.stringify({ at: new Date(start + Math.floor((end - start) / 2)).toISOString(), pid: 1, event: 'tab_owned', agent, tabId }),
		JSON.stringify({ at: new Date(end).toISOString(), pid: 1, event: 'tab_closed', agent, tabId })
	];
}

test('recoverPreSendFailure returns a stored-proof pre-click sent_unverified draft to approved with worker error and log evidence in the audit row', () => {
	withLedger((ledger) => {
		const id = seedUnverifiedForRecovery(ledger, { legacy: false });
		const logLines = workerLogLinesFor(ledger, id);
		const recovered = ledger.recoverPreSendFailure(id, {
			workerError: CURRENT_STRICT_CONTACT_ERROR,
			workerLogLines: logLines,
			reason: 'narrow recovery approved in #3505/#3507: contact-link click was rejected before any click',
			actor: 'freebuff-27',
			recoveryRef: 'room-messages-3505-3507'
		});
		assert.equal(recovered.state, 'approved');
		assert.equal(recovered.last_error, null);
		assert.equal(recovered.approval_ref, WG_APPROVAL.approvalRef);
		assert.equal(recovered.message_sha256, MESSAGE_HASH);
		assert.equal(recovered.sent_at, null);

		const audit = ledger.auditEvents(id);
		const last = audit.at(-1)!;
		assert.equal(last.event, 'recovered_pre_send');
		assert.equal(last.previous_state, 'sent_unverified');
		assert.equal(last.new_state, 'approved');
		assert.equal(last.actor, 'freebuff-27');
		const metadata = JSON.parse(last.metadata) as Record<string, any>;
		assert.equal(metadata.recoveryRef, 'room-messages-3505-3507');
		assert.equal(metadata.proof.kind, 'contact_click_not_executed');
		assert.equal(metadata.proof.matchedElements, 3);
		assert.equal(metadata.proof.clickExecuted, false);
		assert.equal(metadata.proof.fillOrSubmitExecuted, false);
		assert.match(metadata.workerError, /matched 3 elements/);
		assert.equal(metadata.workerLogEvidence.tabId, '1233002878');
		assert.equal(metadata.workerLogEvidence.agent, 'freebuff-27');
		assert.equal(metadata.workerLogEvidence.commandCount, 17);
		assert.equal(metadata.auditEvidence.sentAt, null);
		assert.equal(metadata.auditEvidence.verifiedAt, null);
		assert.equal(metadata.auditEvidence.conversationId, null);
		assert.equal(metadata.auditEvidence.platformMessageId, null);

		// The recovered draft is usable again, but terminal states stay blocked for normal APIs.
		const sending = ledger.beginSend(id, { approvalRef: WG_APPROVAL.approvalRef, actor: 'freebuff-27' });
		assert.equal(sending.state, 'sending');
	});
});

function seedPinnedWeststadtLegacy(ledger: HousingLedger): { id: string; logLines: string[] } {
	// Build a legacy (no preSendProof) sent_unverified row with the pinned Weststadt
	// draft id and send_started timestamp. Raw INSERTs are allowed because only
	// UPDATE/DELETE on audit_events are blocked by the append-only triggers.
	const sourceId = seedUnverifiedForRecovery(ledger, {
		legacy: true,
		approvalRef: 'room-messages-legacy-source',
		listingId: '14491386'
	});
	const source = ledger.get(sourceId)!;
	const audit = ledger.auditEvents(sourceId);
	const pinnedId = PINNED_LEGACY_PRE_CLICK_RECOVERY.requestId;
	const pinnedTimes: Record<string, string> = {
		send_started: PINNED_LEGACY_PRE_CLICK_RECOVERY.sendStartedAt,
		send_error: '2026-12-30T10:04:58.027Z',
		sent_unverified: '2026-12-30T10:04:58.048Z'
	};
	const db = new DatabaseSync(ledger.dbPath);
	try {
		db.prepare(
			`INSERT INTO requests (id, platform, listing_url, listing_id, recipient_name, purpose, message_text, message_sha256, state, approval_ref, approver, approved_at, created_at, updated_at, sent_at, verified_at, verified_thread_url, conversation_id, platform_message_id, last_error)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'sent_unverified', 'room-messages-3408-3434', ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, ?)`
		).run(
			pinnedId,
			source.platform,
			WG_DRAFT.listingUrl,
			WG_DRAFT.listingId,
			source.recipient_name,
			source.purpose,
			source.message_text,
			source.message_sha256,
			source.approver,
			source.approved_at,
			PINNED_LEGACY_PRE_CLICK_RECOVERY.sendStartedAt,
			PINNED_LEGACY_PRE_CLICK_RECOVERY.sendStartedAt,
			source.last_error
		);
		for (const event of audit) {
			db.prepare(
				`INSERT INTO audit_events (request_id, previous_state, new_state, event, actor, reason, metadata, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
			).run(
				pinnedId,
				event.previous_state,
				event.new_state,
				event.event,
				event.actor,
				event.reason,
				event.metadata,
				pinnedTimes[event.event] ?? event.created_at
			);
		}
	} finally {
		db.close();
	}
	return {
		id: pinnedId,
		logLines: [
			JSON.stringify({ at: '2026-12-30T10:04:52.568Z', pid: 13636, event: 'operation_start', agent: 'freebuff-27', lines: 14 }),
			JSON.stringify({ at: '2026-12-30T10:04:57.403Z', pid: 13636, event: 'tab_owned', agent: 'freebuff-27', tabId: '1233002878' }),
			JSON.stringify({ at: '2026-12-30T10:04:58.015Z', pid: 13636, event: 'tab_closed', agent: 'freebuff-27', tabId: '1233002878' })
		]
	};
}

test('pinned legacy fallback recovers only the single Weststadt record with its exact send_started timestamp', () => {
	assert.equal(
		isPinnedLegacyPreClickRecovery(
			PINNED_LEGACY_PRE_CLICK_RECOVERY.requestId,
			PINNED_LEGACY_PRE_CLICK_RECOVERY.sendStartedAt
		),
		true
	);
	assert.equal(isPinnedLegacyPreClickRecovery('another-draft', PINNED_LEGACY_PRE_CLICK_RECOVERY.sendStartedAt), false);
	assert.equal(isPinnedLegacyPreClickRecovery(PINNED_LEGACY_PRE_CLICK_RECOVERY.requestId, '2026-12-30T10:04:52.550Z'), false);

	withLedger((ledger) => {
		const pinned = seedPinnedWeststadtLegacy(ledger);
		const recovered = ledger.recoverPreSendFailure(pinned.id, {
			workerError: STRICT_CONTACT_ERROR,
			workerLogLines: pinned.logLines,
			reason: 'one-off audited recovery approved in #3505/#3507',
			actor: 'freebuff-27',
			recoveryRef: 'room-messages-3505-3507'
		});
		assert.equal(recovered.state, 'approved');
		assert.equal(recovered.approval_ref, 'room-messages-3408-3434');
		assert.equal(recovered.last_error, null);
		const last = ledger.auditEvents(pinned.id).at(-1)!;
		assert.equal(last.event, 'recovered_pre_send');
		assert.equal(last.previous_state, 'sent_unverified');
		assert.equal(last.new_state, 'approved');
		const metadata = JSON.parse(last.metadata) as Record<string, any>;
		assert.equal(metadata.proof.kind, 'contact_click_not_executed');
		assert.equal(metadata.proof.matchedElements, 3);
		assert.match(metadata.workerError, /matched 3 elements/);
		assert.equal(metadata.workerLogEvidence.tabId, '1233002878');
	});
});

test('recoverPreSendFailure accepts metadata generated from the current buildSendCommands and classifySendBatchFailure', () => {
	withLedger((ledger) => {
		const commands = buildSendCommands(WG_DRAFT.listingUrl, MESSAGE, WG_DRAFT.recipientName, '12 m2 – Helles WG-Zimmer in der Weststadt');
		const clickCommand = commands[6];
		const workerError = `✗ step 6: ${clickCommand} — ${CONTACT_LINK_SELECTOR} matched 3 elements. Use a ref from \`snapshot -i\`, add { exact: true }, or pick one with .first() or .nth(i)\nPage: ${WG_DRAFT.listingUrl} — "12 m2 – Helles WG-Zimmer in der Weststadt"`;
		const failure = classifySendBatchFailure({ ok: false, code: 'tool_error', message: workerError }, commands, MESSAGE);
		assert.equal(failure.preSendProof, true);
		assert.equal(failure.failedCommandIndex, 6);
		assert.equal(failure.failureStage, 'contact_click_not_executed');

		const id = seedUnverifiedForRecovery(ledger, {
			failureMeta: {
				stage: 'send_batch',
				code: 'tool_error',
				failedCommandIndex: failure.failedCommandIndex,
				failedCommandKind: failure.failedCommandKind,
				failureStage: failure.failureStage,
				preSendProof: failure.preSendProof,
				workerStep: 6,
				workerError
			}
		});
		const logLines = workerLogLinesFor(ledger, id);
		const recovered = ledger.recoverPreSendFailure(id, {
			workerError,
			workerLogLines: logLines,
			reason: 'alignment test for current buildSendCommands indices',
			actor: 'freebuff-27',
			recoveryRef: 'room-messages-3505-3507'
		});
		assert.equal(recovered.state, 'approved');

		// Viewport override at index 1, readiness eval at index 2, guard eval at
		// index 3, sticky-button click at index 4 and modal guard eval at index
		// 5 are all before the contact-link click and must be recoverable with
		// the current kinds.
		for (const { index, kind } of [
			{ index: 1, kind: 'cdp' },
			{ index: 2, kind: 'eval' },
			{ index: 3, kind: 'eval' },
			{ index: 4, kind: 'click' },
			{ index: 5, kind: 'eval' }
		]) {
			withLedger((preLedger) => {
				const preError = `✗ step ${index}: ${commands[index]} — ReferenceError: document is not defined\nPage: ${WG_DRAFT.listingUrl} — "12 m2 – Helles WG-Zimmer in der Weststadt"`;
				const preFailure = classifySendBatchFailure({ ok: false, code: 'tool_error', message: preError }, commands, MESSAGE);
				assert.equal(preFailure.failedCommandIndex, index);
				assert.equal(preFailure.failedCommandKind, kind);
				assert.equal(preFailure.failureStage, 'before_contact_click');
				assert.equal(preFailure.preSendProof, true);
				const preId = seedUnverifiedForRecovery(preLedger, {
					failureMeta: {
						stage: 'send_batch',
						code: 'tool_error',
						failedCommandIndex: preFailure.failedCommandIndex,
						failedCommandKind: preFailure.failedCommandKind,
						failureStage: preFailure.failureStage,
						preSendProof: preFailure.preSendProof,
						workerStep: index,
						workerError: preError
					}
				});
				const preRecovered = preLedger.recoverPreSendFailure(preId, {
					workerError: preError,
					workerLogLines: workerLogLinesFor(preLedger, preId),
					reason: `alignment test for pre-click eval index ${index}`,
					actor: 'freebuff-27',
					recoveryRef: 'room-messages-3505-3507'
				});
				assert.equal(preRecovered.state, 'approved');
			});
		}
	});
});

test('recoverPreSendFailure accepts a readiness eval failure at command index 2', () => {
	withLedger((ledger) => {
		const title = '12 m2 – Helles WG-Zimmer in der Weststadt';
		const commands = buildSendCommands(WG_DRAFT.listingUrl, MESSAGE, WG_DRAFT.recipientName, title);
		const workerError = `✗ step 2: ${commands[2]} — Error: ${PRE_SEND_READY_TIMEOUT_MARKER}`;
		const failure = classifySendBatchFailure({ ok: false, code: 'tool_error', message: workerError }, commands, MESSAGE);
		assert.equal(failure.preSendProof, true);
		assert.equal(failure.failedCommandIndex, 2);
		assert.equal(failure.failureStage, 'before_contact_click');

		const id = seedUnverifiedForRecovery(ledger, {
			failureMeta: {
				stage: 'send_batch',
				code: 'tool_error',
				failedCommandIndex: failure.failedCommandIndex,
				failedCommandKind: failure.failedCommandKind,
				failureStage: failure.failureStage,
				preSendProof: failure.preSendProof,
				workerStep: 2,
				workerError
			}
		});
		const logLines = workerLogLinesFor(ledger, id);
		const recovered = ledger.recoverPreSendFailure(id, {
			workerError,
			workerLogLines: logLines,
			reason: 'readiness timeout release test',
			actor: 'freebuff-27',
			recoveryRef: 'room-messages-3505-3507'
		});
		assert.equal(recovered.state, 'approved');
	});
});

test('recoverPreSendFailure accepts a guard eval failure at command index 3', () => {
	withLedger((ledger) => {
		const title = '12 m2 – Helles WG-Zimmer in der Weststadt';
		const commands = buildSendCommands(WG_DRAFT.listingUrl, MESSAGE, WG_DRAFT.recipientName, title);
		const workerError = `✗ step 3: ${commands[3]} — Error: ${PRE_SEND_GUARD_MARKER}`;
		const failure = classifySendBatchFailure({ ok: false, code: 'tool_error', message: workerError }, commands, MESSAGE);
		assert.equal(failure.preSendProof, true);
		assert.equal(failure.failedCommandIndex, 3);
		assert.equal(failure.failureStage, 'before_contact_click');

		const id = seedUnverifiedForRecovery(ledger, {
			failureMeta: {
				stage: 'send_batch',
				code: 'tool_error',
				failedCommandIndex: failure.failedCommandIndex,
				failedCommandKind: failure.failedCommandKind,
				failureStage: failure.failureStage,
				preSendProof: failure.preSendProof,
				workerStep: 3,
				workerError
			}
		});
		const logLines = workerLogLinesFor(ledger, id);
		const recovered = ledger.recoverPreSendFailure(id, {
			workerError,
			workerLogLines: logLines,
			reason: 'guard eval release test',
			actor: 'freebuff-27',
			recoveryRef: 'room-messages-3505-3507'
		});
		assert.equal(recovered.state, 'approved');
	});
});

test('recoverPreSendFailure rejects post-click failures, unknown failures and every recovery after a real send attempt', () => {
	const reject = (
		name: string,
		seed: RecoverySeed,
		input: { workerError?: string; logLines?: (lines: string[]) => string[] } = {},
		expectedCode: 'invalid_transition' | 'validation_error' = 'invalid_transition'
	) => {
		withLedger((ledger) => {
			const id = seedUnverifiedForRecovery(ledger, seed);
			const baseLog = workerLogLinesFor(ledger, id);
			const error = expectCode(
				() =>
					ledger.recoverPreSendFailure(id, {
						workerError: input.workerError ?? CURRENT_STRICT_CONTACT_ERROR,
						workerLogLines: input.logLines ? input.logLines(baseLog) : baseLog,
						reason: `attempt: ${name}`,
						actor: 'freebuff-27'
					}),
				expectedCode
			);
			assert.equal(ledger.get(id)?.state, 'sent_unverified', name);
			assert.equal(ledger.auditEvents(id).some((event) => event.event === 'recovered_pre_send'), false, name);
			return error;
		});
	};

	// A batch failure after the submit click (for example POST_SEND_THREAD_NOT_FOUND)
	// is recorded with preSendProof=false and must never be recovered.
	reject('post-click batch failure metadata', {
		failureMeta: {
			stage: 'send_batch',
			code: 'tool_error',
			failedCommandIndex: 9,
			failedCommandKind: 'eval',
			failureStage: 'after_contact_click',
			preSendProof: false,
			workerStep: 9,
			workerError: POST_CLICK_ERROR
		}
	});
	// Legacy row plus a post-send worker error does not satisfy the strict click proof.
	reject('legacy row with POST_SEND_THREAD_NOT_FOUND error', { legacy: true, approvalRef: 'room-messages-legacy-other' }, { workerError: POST_CLICK_ERROR }, 'invalid_transition');
	// A different legacy draft cannot be recovered even with caller-supplied strict error text and valid-looking log evidence.
	reject(
		'different legacy draft with caller-supplied strict click error',
		{ legacy: true, approvalRef: 'room-messages-legacy-other' },
		{},
		'invalid_transition'
	);
	// Generic worker errors prove nothing.
	reject('legacy row with generic worker error', { legacy: true, approvalRef: 'room-messages-legacy-other' }, { workerError: 'browser worker crashed' }, 'invalid_transition');
	// A real send attempt records send_clicked before verification fails; the audit tail check rejects.
	reject(
		'real send attempt with send_clicked then verification failure',
		{
			eventsBeforeUnverified: (ledger, id) => {
				ledger.recordEvent(id, {
					event: 'send_clicked',
					reason: null,
					actor: 'freebuff-27',
					metadata: { approvalRef: WG_APPROVAL.approvalRef, messageSha256: MESSAGE_HASH }
				});
			},
			skipSendError: true
		},
		{},
		'invalid_transition'
	);

	// Stored proof with a different worker error is rejected.
	reject('stored worker error mismatch', {}, { workerError: CURRENT_STRICT_CONTACT_ERROR.replace('matched 3 elements', 'matched 2 elements') }, 'validation_error');

	// Worker log evidence must show one operation, one owned tab, opened and closed in the window.
	reject('log missing operation_start', {}, { logLines: (lines) => lines.filter((line) => !line.includes('operation_start')) }, 'validation_error');
	reject('log missing tab_closed', {}, { logLines: (lines) => lines.filter((line) => !line.includes('tab_closed')) }, 'validation_error');
	reject('log wrong agent', {}, { logLines: (lines) => lines.map((line) => line.replace('"agent":"freebuff-27"', '"agent":"hermes"')) }, 'validation_error');
	reject(
		'log shows operation_complete',
		{},
		{
			logLines: (lines) => [
				...lines,
				JSON.stringify({ at: JSON.parse(lines[2]).at, pid: 1, event: 'operation_complete', agent: 'freebuff-27', tabId: '1233002878' })
			]
		},
		'validation_error'
	);
	reject(
		'log shows a human check',
		{},
		{
			logLines: (lines) => [
				...lines.slice(0, 2),
				JSON.stringify({ at: JSON.parse(lines[2]).at, pid: 1, event: 'human_check_required', agent: 'freebuff-27', tabId: '1233002878' }),
				lines[2]
			]
		},
		'validation_error'
	);
	reject('log has another operation in window', {}, {
		logLines: (lines) => [
			...lines,
			JSON.stringify({ at: JSON.parse(lines[0]).at, pid: 1, event: 'operation_start', agent: 'hermes', lines: 2 })
		]
	}, 'validation_error');
	reject('log has two tab_owned tabs', {}, {
		logLines: (lines) => [
			lines[0],
			lines[1],
			JSON.stringify({ at: JSON.parse(lines[1]).at, pid: 1, event: 'tab_owned', agent: 'freebuff-27', tabId: '999' }),
			lines[2]
		]
	}, 'validation_error');
});

test('recoverPreSendFailure is a narrow method: sent_unverified still blocks normal transitions and other states cannot use recovery', () => {
	withLedger((ledger) => {
		const id = seedUnverifiedForRecovery(ledger, { legacy: true });
		expectCode(() => ledger.beginSend(id), 'invalid_transition');
		expectCode(() => ledger.approve(id, APPROVAL), 'invalid_transition');
		expectCode(() => ledger.correctRecipient(id, { recipientName: 'Jonas Huber' }), 'invalid_transition');
		expectCode(() => ledger.markFailed(id, { reason: 'retry' }), 'invalid_transition');
		assert.equal(ledger.get(id)?.state, 'sent_unverified');

		// A normal approved draft cannot use the recovery method either.
		const approvedId = preparedApproved(ledger, { ...WG_DRAFT, listingId: '14491386' }, { ...WG_APPROVAL, approvalRef: 'room-messages-other' });
		expectCode(
			() =>
				ledger.recoverPreSendFailure(approvedId, {
					workerError: STRICT_CONTACT_ERROR,
					workerLogLines: [],
					reason: 'wrong state',
					actor: 'freebuff-27'
				}),
			'invalid_transition'
		);
		assert.equal(ledger.get(approvedId)?.state, 'approved');
	});
});
