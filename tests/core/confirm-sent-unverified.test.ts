// Offline tests for the one-off, verification-only confirmation of the
// Weststadt record that reached the platform but became sent_unverified when
// the post-send verification eval failed. No browser, network or real send.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { isHousingToolsetError } from '../../src/core/errors.ts';
import { HousingLedger, sha256Hex } from '../../src/core/ledger.ts';
import { PINNED_SENT_UNVERIFIED_CONFIRMATION } from '../../src/core/pinned-sent-unverified.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const PROOF_FILE = join(ROOT, 'fixtures', 'wg-gesucht', 'weststadt-thread-proof.json');
const RAW_PROOF = readFileSync(PROOF_FILE, 'utf8');
const PROOF = JSON.parse(RAW_PROOF) as {
	conversationId: string;
	title: string;
	adCardText: string;
	messages: Array<{ id: string; text: string; timestamp: string }>;
};
// The stored approved draft had a trailing newline; the thread page trims it.
// Its hash is the pinned messageSha256 and verifyThreadPayload normalizes both.
const APPROVED_TEXT = `${PROOF.messages[0].text}\n`;
const APPROVED_TEXT_SHA = '4379f93913ceac3e17f098f3364f3a7ea71222c8db05eaabddcf6c7784773fd0';
const SOURCE_APPROVAL_REF = 'room-messages-test-source';
const APPROVAL_REF = 'room-messages-3548-3549';

function withLedger<T>(fn: (ledger: HousingLedger, dir: string) => T): T {
	const dir = mkdtempSync(join(tmpdir(), 'housing-confirm-'));
	const ledger = new HousingLedger({ stateDir: dir });
	try {
		return fn(ledger, dir);
	} finally {
		ledger.close();
		rmSync(dir, { recursive: true, force: true });
	}
}

type SeedOptions = {
	sendStartedAt?: string;
	state?: string;
	messageText?: string;
};

function seedPinnedUnverified(
	ledger: HousingLedger,
	options: SeedOptions = {}
): { id: string; sourceId: string } {
	const pin = PINNED_SENT_UNVERIFIED_CONFIRMATION;
	const prepared = ledger.prepare(
		{
			platform: 'wg-gesucht',
			listingUrl: 'https://www.wg-gesucht.de/wg-zimmer-in-Karlsruhe-Weststadt.14491386.html',
			listingId: '14491386',
			recipientName: pin.recipientName,
			purpose: 'mietangebot',
			messageText: options.messageText ?? APPROVED_TEXT
		},
		{ actor: 'hermes' }
	);
	const sourceId = prepared.request.id;
	ledger.approve(
		sourceId,
		{
			approvalRef: SOURCE_APPROVAL_REF,
			approver: 'Michael',
			messageSha256: options.messageText ? sha256Hex(options.messageText) : APPROVED_TEXT_SHA
		},
		{ actor: 'Michael' }
	);
	ledger.beginSend(sourceId, { approvalRef: SOURCE_APPROVAL_REF, actor: 'freebuff-27' });
	ledger.recordEvent(sourceId, {
		event: 'send_error',
		reason: 'browser worker error in the send batch: tool_error',
		actor: 'freebuff-27',
		metadata: {
			stage: 'send_batch',
			code: 'tool_error',
			failedCommandIndex: 11,
			failedCommandKind: 'eval',
			failureStage: 'after_contact_click',
			preSendProof: false
		}
	});
	ledger.markSentUnverified(sourceId, {
		reason: 'send batch outcome uncertain: tool_error',
		actor: 'freebuff-27'
	});
	const source = ledger.get(sourceId)!;
	const audit = ledger.auditEvents(sourceId);
	const pinnedTimes: Record<string, string> = {
		send_started: options.sendStartedAt ?? pin.sendStartedAt,
		send_error: '2026-12-30T10:40:31.911Z',
		sent_unverified: '2026-12-30T10:40:31.945Z'
	};
	const db = new DatabaseSync(ledger.dbPath);
	try {
		db.prepare(
			`INSERT INTO requests (id, platform, listing_url, listing_id, recipient_name, purpose, message_text, message_sha256, state, approval_ref, approver, approved_at, created_at, updated_at, sent_at, verified_at, verified_thread_url, conversation_id, platform_message_id, last_error)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'room-messages-3408-3434', ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, ?)`
		).run(
			pin.requestId,
			source.platform,
			'https://www.wg-gesucht.de/wg-zimmer-in-Karlsruhe-Weststadt.14491385.html',
			'14491385',
			source.recipient_name,
			source.purpose,
			source.message_text,
			source.message_sha256,
			options.state ?? 'sent_unverified',
			source.approver,
			source.approved_at,
			source.created_at,
			pinnedTimes.send_started,
			source.last_error
		);
		for (const event of audit) {
			db.prepare(
				`INSERT INTO audit_events (request_id, previous_state, new_state, event, actor, reason, metadata, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
			).run(
				pin.requestId,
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
	return { id: pin.requestId, sourceId };
}

function proofWith(mutator: (proof: typeof PROOF) => void): string {
	const copy = JSON.parse(RAW_PROOF) as typeof PROOF;
	mutator(copy);
	return JSON.stringify(copy);
}

test('the pinned Weststadt proof confirms sent_unverified -> verified with one audit row', () => {
	assert.equal(sha256Hex(APPROVED_TEXT), APPROVED_TEXT_SHA);
	assert.equal(sha256Hex(RAW_PROOF), 'db80a954cccff6953848db16bf155a667b945bc9e5d687dc65ec562c563fc6e2');

	withLedger((ledger) => {
		const { id } = seedPinnedUnverified(ledger);
		const beforeAudit = ledger.auditEvents(id);
		const confirmed = ledger.confirmSentUnverified(id, {
			rawProof: RAW_PROOF,
			approvalRef: APPROVAL_REF,
			actor: 'hermes'
		});

		assert.equal(confirmed.id, PINNED_SENT_UNVERIFIED_CONFIRMATION.requestId);
		assert.equal(confirmed.state, 'verified');
		assert.equal(confirmed.sent_at, PINNED_SENT_UNVERIFIED_CONFIRMATION.sendStartedAt);
		assert.equal(confirmed.verified_thread_url, PINNED_SENT_UNVERIFIED_CONFIRMATION.threadUrl);
		assert.equal(confirmed.conversation_id, PINNED_SENT_UNVERIFIED_CONFIRMATION.conversationId);
		assert.equal(confirmed.platform_message_id, PINNED_SENT_UNVERIFIED_CONFIRMATION.platformMessageId);
		assert.ok(confirmed.verified_at);
		assert.equal(confirmed.approval_ref, 'room-messages-3408-3434');
		assert.equal(confirmed.message_sha256, APPROVED_TEXT_SHA);
		assert.equal(confirmed.last_error, 'send batch outcome uncertain: tool_error');

		const audit = ledger.auditEvents(id);
		assert.equal(audit.length, beforeAudit.length + 1);
		const last = audit.at(-1)!;
		assert.equal(last.event, 'verified_after_unverified');
		assert.equal(last.previous_state, 'sent_unverified');
		assert.equal(last.new_state, 'verified');
		assert.equal(last.actor, 'hermes');
		const metadata = JSON.parse(last.metadata) as Record<string, any>;
		assert.equal(metadata.approvalRef, APPROVAL_REF);
		assert.equal(metadata.messageTimestamp, 'vor 4 Minuten');
		assert.equal(metadata.sendStartedAt, PINNED_SENT_UNVERIFIED_CONFIRMATION.sendStartedAt);
		assert.equal(metadata.sentAtSource, 'send_started');
		assert.equal(metadata.proof.conversationId, PINNED_SENT_UNVERIFIED_CONFIRMATION.conversationId);
		assert.equal(metadata.proof.messageId, PINNED_SENT_UNVERIFIED_CONFIRMATION.platformMessageId);
		assert.equal(metadata.proof.threadUrl, PINNED_SENT_UNVERIFIED_CONFIRMATION.threadUrl);
		assert.equal(metadata.proof.messageTimestamp, 'vor 4 Minuten');
		assert.equal(metadata.proof.messageSha256, APPROVED_TEXT_SHA);
		assert.equal(metadata.proof.messageTextLength, APPROVED_TEXT.length);
		assert.equal(metadata.proof.listingTitle, PINNED_SENT_UNVERIFIED_CONFIRMATION.listingTitle);
		assert.equal(metadata.proof.recipientName, PINNED_SENT_UNVERIFIED_CONFIRMATION.recipientName);
		assert.equal(metadata.proof.rawProofSha256, sha256Hex(RAW_PROOF));

		// The one-off correction does not open the global transition table.
		assert.throws(() => ledger.beginSend(id), (error) => isHousingToolsetError(error) && error.code === 'invalid_transition');
		assert.throws(
			() =>
				ledger.confirmSentUnverified(id, {
					rawProof: RAW_PROOF,
					approvalRef: APPROVAL_REF,
					actor: 'hermes'
				}),
			(error) => isHousingToolsetError(error) && error.code === 'invalid_transition'
		);
	});
});

test('every mismatch or malformed proof is rejected without any write', () => {
	const cases: Array<{
		name: string;
		proof?: string;
		seed?: SeedOptions;
		useSourceId?: boolean;
	}> = [
		{ name: 'wrong record id', useSourceId: true },
		{ name: 'wrong state', seed: { state: 'approved' } },
		{ name: 'wrong send_started timestamp', seed: { sendStartedAt: '2026-12-30T10:39:58.055Z' } },
		{ name: 'malformed proof', proof: '{' },
		{ name: 'truncated proof', proof: RAW_PROOF.slice(0, RAW_PROOF.length - 20) },
		{ name: 'wrong conversation id', proof: proofWith((p) => (p.conversationId = '660878035')) },
		{ name: 'wrong message id', proof: proofWith((p) => (p.messages[0].id = '1737487525')) },
		{ name: 'wrong message text', proof: proofWith((p) => (p.messages[0].text += '\nPS: anders')) },
		{ name: 'wrong listing title', proof: proofWith((p) => (p.title = 'Andere Wohnung')) },
		{
			name: 'wrong recipient',
			proof: proofWith((p) => (p.adCardText = p.adCardText.replace('Jonas Huber', 'Andere Person')))
		},
		{ name: 'invalid message timestamp', proof: proofWith((p) => (p.messages[0].timestamp = 'irgendwann')) },
		{
			name: 'approved message hash mismatch',
			seed: { messageText: `${APPROVED_TEXT}Z` }
		}
	];

	for (const item of cases) {
		withLedger((ledger) => {
			const seeded = seedPinnedUnverified(ledger, item.seed);
			const targetId = item.useSourceId ? seeded.sourceId : seeded.id;
			const beforeTarget = ledger.get(targetId);
			const beforeTargetAudit = ledger.auditEvents(targetId);
			const beforePinned = ledger.get(PINNED_SENT_UNVERIFIED_CONFIRMATION.requestId);
			const beforePinnedAudit = ledger.auditEvents(PINNED_SENT_UNVERIFIED_CONFIRMATION.requestId);

			let caught: unknown = null;
			try {
				ledger.confirmSentUnverified(targetId, {
					rawProof: item.proof ?? RAW_PROOF,
					approvalRef: APPROVAL_REF,
					actor: 'hermes'
				});
			} catch (error) {
				caught = error;
			}
			assert.ok(caught !== null, `${item.name}: expected rejection`);
			assert.ok(isHousingToolsetError(caught), `${item.name}: expected HousingToolsetError`);

			assert.deepEqual(ledger.get(targetId), beforeTarget, `${item.name}: target record changed`);
			assert.deepEqual(ledger.auditEvents(targetId), beforeTargetAudit, `${item.name}: target audit changed`);
			assert.deepEqual(
				ledger.get(PINNED_SENT_UNVERIFIED_CONFIRMATION.requestId),
				beforePinned,
				`${item.name}: pinned record changed`
			);
			assert.deepEqual(
				ledger.auditEvents(PINNED_SENT_UNVERIFIED_CONFIRMATION.requestId),
				beforePinnedAudit,
				`${item.name}: pinned audit changed`
			);
			assert.equal(
				ledger
					.auditEvents(PINNED_SENT_UNVERIFIED_CONFIRMATION.requestId)
					.some((event) => event.event === 'verified_after_unverified'),
				false,
				`${item.name}: wrote a confirmation row`
			);
		});
	}
});

test('CLI confirm-sent-unverified reads the proof file and returns the verified record as JSON', () => {
	const dir = mkdtempSync(join(tmpdir(), 'housing-confirm-cli-'));
	const ledger = new HousingLedger({ stateDir: dir });
	try {
		seedPinnedUnverified(ledger);
	} finally {
		ledger.close();
	}
	try {
		const result = spawnSync(
			process.execPath,
			[
				join(ROOT, 'src', 'cli.ts'),
				'confirm-sent-unverified',
				PINNED_SENT_UNVERIFIED_CONFIRMATION.requestId,
				'--proof-file',
				PROOF_FILE,
				'--approval-ref',
				APPROVAL_REF,
				'--actor',
				'hermes',
				'--json'
			],
			{
				cwd: ROOT,
				env: { ...process.env, HOUSING_TOOLSET_HOME: dir },
				encoding: 'utf8'
			}
		);
		assert.equal(result.status, 0, result.stderr);
		const output = JSON.parse(result.stdout) as { ok: boolean; request: { id: string; state: string; sent_at: string } };
		assert.equal(output.ok, true);
		assert.equal(output.request.id, PINNED_SENT_UNVERIFIED_CONFIRMATION.requestId);
		assert.equal(output.request.state, 'verified');
		assert.equal(output.request.sent_at, PINNED_SENT_UNVERIFIED_CONFIRMATION.sendStartedAt);

		const check = new HousingLedger({ stateDir: dir });
		try {
			const audit = check.auditEvents(PINNED_SENT_UNVERIFIED_CONFIRMATION.requestId);
			assert.equal(audit.at(-1)?.event, 'verified_after_unverified');
			assert.equal(audit.some((event) => event.event === 'verified'), false);
		} finally {
			check.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('confirm-sent-unverified is CLI-only and absent from the MCP server', () => {
	const cli = readFileSync(join(import.meta.dirname, '..', '..', 'src', 'cli.ts'), 'utf8');
	const mcp = readFileSync(join(import.meta.dirname, '..', '..', 'src', 'mcp-server.ts'), 'utf8');
	assert.match(cli, /case 'confirm-sent-unverified':/);
	assert.doesNotMatch(mcp, /confirm-sent-unverified|confirmSentUnverified/);
});
