// SQLite ledger, append-only audit trail and guarded state transitions for
// housing requests. Offline only: no browser, no network, no platform calls.

import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { HousingToolsetError } from './errors.ts';
import { findPinnedSentUnverifiedConfirmation, PINNED_SENT_UNVERIFIED_CONFIRMATION } from './pinned-sent-unverified.ts';
import { parseThreadVerificationPayload, verifyThreadPayload } from '../platforms/wg-gesucht/messages.ts';
import {
	WG_CONTACT_CLICK_COMMAND_INDEX,
	WG_PRE_CONTACT_COMMAND_KINDS,
	boundedWorkerErrorForAudit,
	isPinnedLegacyPreClickRecovery,
	parseStrictContactClickProof,
	parseWorkerErrorCommand,
	validateWorkerLogEvidence,
	workerErrorMatchesStored
} from './pre-send-recovery.ts';
import {
	ALLOWED_PLATFORMS,
	ALLOWED_PURPOSES,
	REQUEST_STATES,
	assertTransition,
	isRequestState,
	type RequestState
} from './state-machine.ts';

export type RequestRecord = {
	id: string;
	platform: string;
	listing_url: string;
	listing_id: string;
	recipient_name: string;
	purpose: string;
	message_text: string;
	message_sha256: string;
	state: RequestState;
	approval_ref: string | null;
	approver: string | null;
	approved_at: string | null;
	created_at: string;
	updated_at: string;
	sent_at: string | null;
	verified_at: string | null;
	verified_thread_url: string | null;
	conversation_id: string | null;
	platform_message_id: string | null;
	last_error: string | null;
};

export type AuditEvent = {
	id: number;
	request_id: string;
	previous_state: string | null;
	new_state: string | null;
	event: string;
	actor: string | null;
	reason: string | null;
	metadata: string;
	created_at: string;
};

export type PrepareInput = {
	platform: string;
	listingUrl: string;
	listingId: string;
	recipientName: string;
	purpose: string;
	messageText: string;
};

export type PrepareResult = {
	request: RequestRecord;
	duplicate: boolean;
	hashMismatch: boolean;
};

export type ApproveInput = {
	approvalRef: string;
	approver: string;
	messageSha256: string;
	listingId?: string;
};

export type LedgerOptions = {
	stateDir?: string;
	dbPath?: string;
	env?: NodeJS.ProcessEnv;
	home?: string;
};

const DB_FILE_NAME = 'ledger.sqlite';
const MAX_MESSAGE_LENGTH = 20_000;
const MAX_URL_LENGTH = 2_000;
const MAX_SHORT_FIELD = 200;
const MAX_METADATA_STRING = 500;
const SECRET_KEY_PATTERN = /(cookie|token|password|passwd|secret|csrf|authorization|session)/i;

export function resolveStateDir(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
	const override = env.HOUSING_TOOLSET_HOME?.trim();
	return override && override.length > 0 ? override : join(home, '.local', 'share', 'housing-toolset');
}

export function sha256Hex(text: string): string {
	return createHash('sha256').update(text, 'utf8').digest('hex');
}

// Drop secret-looking keys and truncate long strings before anything reaches
// the audit metadata column.
export function sanitizeMetadata(value: unknown, depth = 0): unknown {
	if (value === null || value === undefined) return value;
	if (typeof value === 'string') return value.length > MAX_METADATA_STRING ? `${value.slice(0, MAX_METADATA_STRING)}…` : value;
	if (typeof value === 'number' || typeof value === 'boolean') return value;
	if (depth >= 5) return '[truncated]';
	if (Array.isArray(value)) return value.map((entry) => sanitizeMetadata(entry, depth + 1));
	if (typeof value === 'object') {
		const out: Record<string, unknown> = {};
		for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
			if (SECRET_KEY_PATTERN.test(key)) continue;
			out[key] = sanitizeMetadata(entry, depth + 1);
		}
		return out;
	}
	return String(value);
}

function validationError(message: string, details: Record<string, unknown> = {}): HousingToolsetError {
	return new HousingToolsetError('validation_error', message, details);
}

function requireText(value: unknown, field: string, maxLength = MAX_SHORT_FIELD): string {
	if (typeof value !== 'string') throw validationError(`${field} must be a string`, { field });
	const text = value.trim();
	if (!text) throw validationError(`${field} must not be empty`, { field });
	if (text.length > maxLength) throw validationError(`${field} is too long (max ${maxLength})`, { field });
	// Control characters would break CLI output, logs and audit JSON.
	if (/[\u0000-\u001f\u007f]/.test(text)) throw validationError(`${field} contains control characters`, { field });
	return text;
}

// Proof text may contain newlines (real worker errors have a `Page:` line),
// but not NUL or other control bytes that could corrupt logs or audit JSON.
function requireProofText(value: unknown, field: string, maxLength: number): string {
	if (typeof value !== 'string') throw validationError(`${field} must be a string`, { field });
	const text = value.replace(/\r\n?/g, '\n').trim();
	if (!text) throw validationError(`${field} must not be empty`, { field });
	if (text.length > maxLength) throw validationError(`${field} is too long (max ${maxLength})`, { field });
	if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) {
		throw validationError(`${field} contains control characters`, { field });
	}
	return text;
}

function requireHttpUrl(value: unknown, field: string): string {
	const text = requireText(value, field, MAX_URL_LENGTH);
	let url: URL;
	try {
		url = new URL(text);
	} catch {
		throw validationError(`${field} must be a valid URL`, { field });
	}
	if (url.protocol !== 'http:' && url.protocol !== 'https:') {
		throw validationError(`${field} must use http or https`, { field });
	}
	return text;
}

function requireAllowlisted(value: unknown, field: string, allowlist: readonly string[]): string {
	if (typeof value !== 'string') throw validationError(`${field} must be a string`, { field });
	const text = value.trim();
	if (!allowlist.includes(text)) {
		throw validationError(`${field} must be one of: ${allowlist.join(', ')}`, { field, allowed: allowlist });
	}
	return text;
}

function validateMessageText(value: unknown): string {
	if (typeof value !== 'string') throw validationError('messageText must be a string', { field: 'messageText' });
	if (!value.trim()) throw validationError('messageText must not be empty', { field: 'messageText' });
	if (value.length > MAX_MESSAGE_LENGTH) {
		throw validationError(`messageText is too long (max ${MAX_MESSAGE_LENGTH})`, { field: 'messageText' });
	}
	if (value.includes('\u0000')) throw validationError('messageText must not contain NUL bytes', { field: 'messageText' });
	return value;
}

function validateListingId(value: unknown): string {
	const text = requireText(value, 'listingId', 100);
	if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(text)) {
		throw validationError('listingId may only contain letters, digits, underscore and dash', { field: 'listingId' });
	}
	return text;
}

function validateHash(value: unknown): string {
	if (typeof value !== 'string') throw validationError('messageSha256 must be a string', { field: 'messageSha256' });
	const text = value.trim().toLowerCase();
	if (!/^[0-9a-f]{64}$/.test(text)) {
		throw validationError('messageSha256 must be a 64-character hex SHA-256 hash', { field: 'messageSha256' });
	}
	return text;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS requests (
	id TEXT PRIMARY KEY,
	platform TEXT NOT NULL,
	listing_url TEXT NOT NULL,
	listing_id TEXT NOT NULL,
	recipient_name TEXT NOT NULL,
	purpose TEXT NOT NULL,
	message_text TEXT NOT NULL,
	message_sha256 TEXT NOT NULL,
	state TEXT NOT NULL CHECK (state IN ('prepared','approved','sending','sent','verified','failed','sent_unverified')),
	approval_ref TEXT UNIQUE,
	approver TEXT,
	approved_at TEXT,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	sent_at TEXT,
	verified_at TEXT,
	verified_thread_url TEXT,
	conversation_id TEXT,
	platform_message_id TEXT,
	last_error TEXT,
	UNIQUE (platform, listing_id, purpose)
);

CREATE TABLE IF NOT EXISTS audit_events (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	request_id TEXT NOT NULL,
	previous_state TEXT,
	new_state TEXT,
	event TEXT NOT NULL,
	actor TEXT,
	reason TEXT,
	metadata TEXT NOT NULL DEFAULT '{}',
	created_at TEXT NOT NULL,
	FOREIGN KEY (request_id) REFERENCES requests(id)
);

CREATE TRIGGER IF NOT EXISTS audit_events_no_update
BEFORE UPDATE ON audit_events
BEGIN
	SELECT RAISE(ABORT, 'audit_events is append-only');
END;

CREATE TRIGGER IF NOT EXISTS audit_events_no_delete
BEFORE DELETE ON audit_events
BEGIN
	SELECT RAISE(ABORT, 'audit_events is append-only');
END;
`;

export class HousingLedger {
	readonly stateDir: string;
	readonly dbPath: string;
	private readonly db: DatabaseSync;

	constructor(options: LedgerOptions = {}) {
		this.stateDir = options.stateDir ?? resolveStateDir(options.env, options.home);
		mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
		chmodSync(this.stateDir, 0o700);
		this.dbPath = options.dbPath ?? join(this.stateDir, DB_FILE_NAME);
		this.db = new DatabaseSync(this.dbPath);
		chmodSync(this.dbPath, 0o600);
		this.db.exec('PRAGMA busy_timeout = 5000');
		this.db.exec(SCHEMA);
	}

	close(): void {
		this.db.close();
	}

	private now(): string {
		return new Date().toISOString();
	}

	private transaction<T>(fn: () => T): T {
		this.db.exec('BEGIN IMMEDIATE');
		try {
			const result = fn();
			this.db.exec('COMMIT');
			return result;
		} catch (error) {
			try {
				this.db.exec('ROLLBACK');
			} catch {
				// keep the original error
			}
			throw error;
		}
	}

	private rowById(id: string): RequestRecord | null {
		const row = this.db.prepare('SELECT * FROM requests WHERE id = ?').get(id) as
			| (Omit<RequestRecord, never> & Record<string, unknown>)
			| undefined;
		return row ? ({ ...row } as RequestRecord) : null;
	}

	private requireRow(id: unknown): RequestRecord {
		if (typeof id !== 'string' || !id.trim()) throw validationError('id must not be empty', { field: 'id' });
		const record = this.rowById(id.trim());
		if (!record) throw new HousingToolsetError('not_found', `no request with id ${id}`, { id });
		return record;
	}

	private appendAudit(entry: {
		requestId: string;
		previousState: string | null;
		newState: string | null;
		event: string;
		actor?: string | null;
		reason?: string | null;
		metadata?: Record<string, unknown>;
	}): void {
		const metadata = JSON.stringify(sanitizeMetadata(entry.metadata ?? {}) ?? {});
		this.db
			.prepare(
				`INSERT INTO audit_events (request_id, previous_state, new_state, event, actor, reason, metadata, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
			)
			.run(
				entry.requestId,
				entry.previousState,
				entry.newState,
				entry.event,
				entry.actor ?? null,
				entry.reason ?? null,
				metadata,
				this.now()
			);
	}

	private transition(
		record: RequestRecord,
		to: RequestState,
		event: string,
		options: {
			actor?: string;
			reason?: string | null;
			metadata?: Record<string, unknown>;
			fields?: Record<string, string | null>;
		} = {}
	): RequestRecord {
		assertTransition(record.state, to);
		const now = this.now();
		const assignments = ['state = ?', 'updated_at = ?'];
		const params: Array<string | null> = [to, now];
		for (const [column, value] of Object.entries(options.fields ?? {})) {
			// Column names come only from this file, never from caller input.
			assignments.push(`${column} = ?`);
			params.push(value);
		}
		params.push(record.id);
		this.db.prepare(`UPDATE requests SET ${assignments.join(', ')} WHERE id = ?`).run(...params);
		this.appendAudit({
			requestId: record.id,
			previousState: record.state,
			newState: to,
			event,
			actor: options.actor ?? null,
			reason: options.reason ?? null,
			metadata: options.metadata
		});
		return this.requireRow(record.id);
	}

	prepare(input: PrepareInput, options: { actor?: string } = {}): PrepareResult {
		const platform = requireAllowlisted(input.platform, 'platform', ALLOWED_PLATFORMS);
		const purpose = requireAllowlisted(input.purpose, 'purpose', ALLOWED_PURPOSES);
		const listingUrl = requireHttpUrl(input.listingUrl, 'listingUrl');
		const listingId = validateListingId(input.listingId);
		const recipientName = requireText(input.recipientName, 'recipientName', MAX_SHORT_FIELD);
		const messageText = validateMessageText(input.messageText);
		const messageSha256 = sha256Hex(messageText);
		const actor = options.actor?.trim() || null;

		return this.transaction(() => {
			const existing = this.db
				.prepare('SELECT * FROM requests WHERE platform = ? AND listing_id = ? AND purpose = ?')
				.get(platform, listingId, purpose) as RequestRecord | undefined;
			if (existing) {
				const record = { ...existing } as RequestRecord;
				return { request: record, duplicate: true, hashMismatch: record.message_sha256 !== messageSha256 };
			}
			const id = randomUUID();
			const now = this.now();
			this.db
				.prepare(
					`INSERT INTO requests (id, platform, listing_url, listing_id, recipient_name, purpose, message_text, message_sha256, state, created_at, updated_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'prepared', ?, ?)`
				)
				.run(id, platform, listingUrl, listingId, recipientName, purpose, messageText, messageSha256, now, now);
			this.appendAudit({
				requestId: id,
				previousState: null,
				newState: 'prepared',
				event: 'prepared',
				actor,
				metadata: { platform, purpose, listingId, recipientName, messageSha256 }
			});
			return { request: this.requireRow(id), duplicate: false, hashMismatch: false };
		});
	}

	approve(id: string, input: ApproveInput, options: { actor?: string } = {}): RequestRecord {
		const approvalRef = requireText(input.approvalRef, 'approvalRef', 200);
		const approver = requireText(input.approver, 'approver', MAX_SHORT_FIELD);
		const messageSha256 = validateHash(input.messageSha256);
		const listingIdCheck = input.listingId === undefined ? undefined : validateListingId(input.listingId);
		const actor = options.actor?.trim() || approver;

		return this.transaction(() => {
			const record = this.requireRow(id);
			// Only a prepared draft can be approved; releasing a pre-send login gate
			// returns to approved through releaseLoginRequired, not through approve.
			if (record.state !== 'prepared') {
				throw new HousingToolsetError('invalid_transition', `approve requires state prepared (current ${record.state})`, {
					from: record.state,
					to: 'approved'
				});
			}
			if (record.message_sha256 !== messageSha256) {
				throw new HousingToolsetError('approval_mismatch', 'approval hash does not match the prepared draft', {
					expected: record.message_sha256,
					received: messageSha256
				});
			}
			if (listingIdCheck !== undefined && listingIdCheck !== record.listing_id) {
				throw new HousingToolsetError('approval_mismatch', 'approval listing id does not match the prepared draft', {
					listingId: record.listing_id,
					received: listingIdCheck
				});
			}
			const reused = this.db.prepare('SELECT id FROM requests WHERE approval_ref = ?').get(approvalRef) as
				| { id: string }
				| undefined;
			if (reused && reused.id !== record.id) {
				throw new HousingToolsetError('approval_ref_reused', 'approval reference is already bound to another draft', {
					approvalRef,
					boundTo: reused.id
				});
			}
			const now = this.now();
			this.db
				.prepare('UPDATE requests SET state = ?, approval_ref = ?, approver = ?, approved_at = ?, updated_at = ? WHERE id = ?')
				.run('approved', approvalRef, approver, now, now, record.id);
			this.appendAudit({
				requestId: record.id,
				previousState: record.state,
				newState: 'approved',
				event: 'approved',
				actor,
				metadata: { approvalRef, approver, messageSha256, listingId: record.listing_id }
			});
			return this.requireRow(record.id);
		});
	}

	beginSend(id: string, options: { approvalRef?: string; actor?: string } = {}): RequestRecord {
		return this.transaction(() => {
			const record = this.requireRow(id);
			assertTransition(record.state, 'sending');
			if (!record.approval_ref || !record.approver || !record.approved_at) {
				throw new HousingToolsetError('approval_mismatch', 'approved request has no complete approval binding', {
					id: record.id
				});
			}
			if (options.approvalRef !== undefined && options.approvalRef.trim() !== record.approval_ref) {
				throw new HousingToolsetError('approval_mismatch', 'approval reference does not match the bound approval', {
					id: record.id
				});
			}
			return this.transition(record, 'sending', 'send_started', {
				actor: options.actor,
				metadata: { approvalRef: record.approval_ref, approver: record.approver }
			});
		});
	}

	markSent(
		id: string,
		input: { sentAt?: string; conversationId?: string; platformMessageId?: string; actor?: string } = {}
	): RequestRecord {
		const sentAt = input.sentAt ? requireText(input.sentAt, 'sentAt', 60) : this.now();
		const conversationId = input.conversationId?.trim() || null;
		const platformMessageId = input.platformMessageId?.trim() || null;
		return this.transaction(() => {
			const record = this.requireRow(id);
			return this.transition(record, 'sent', 'sent', {
				actor: input.actor,
				fields: { sent_at: sentAt, conversation_id: conversationId, platform_message_id: platformMessageId },
				metadata: { sentAt, conversationId, platformMessageId }
			});
		});
	}

	// A pre-send login gate (for example the batch's first contact-button guard
	// failing because Chrome is logged out) means nothing was clicked or sent.
	// The draft goes back to approved so the same approved draft can be sent
	// after login, without creating a new draft or contact.
	releaseLoginRequired(id: string, input: { reason: string; actor?: string }): RequestRecord {
		const reason = requireText(input.reason, 'reason', 1_000);
		return this.transaction(() => {
			const record = this.requireRow(id);
			if (record.state !== 'sending') {
				throw new HousingToolsetError('invalid_transition', `releaseLoginRequired requires state sending (current ${record.state})`, {
					from: record.state,
					to: 'approved'
				});
			}
			return this.transition(record, 'approved', 'login_required', {
				actor: input.actor,
				reason,
				metadata: { reason }
			});
		});
	}

	// A guarded reply batch stopped at its pre-send list/thread guard before any
	// fill or submit click. Nothing reached the platform; the draft goes back to
	// approved with a pre_send_check_failed audit row so the same approved draft
	// can be retried after the guard issue is resolved.
	releasePreSendCheck(
		id: string,
		input: { reason: string; actor?: string; stage?: string; batchCode?: string }
	): RequestRecord {
		const reason = requireText(input.reason, 'reason', 1_000);
		const stage = input.stage?.trim() || null;
		const batchCode = input.batchCode?.trim() || null;
		return this.transaction(() => {
			const record = this.requireRow(id);
			if (record.state !== 'sending') {
				throw new HousingToolsetError('invalid_transition', `releasePreSendCheck requires state sending (current ${record.state})`, {
					from: record.state,
					to: 'approved'
				});
			}
			return this.transition(record, 'approved', 'pre_send_check_failed', {
				actor: input.actor,
				reason,
				metadata: { reason, stage, batchCode }
			});
		});
	}

	// Correct the recipient of an unsent, approved draft (for example after a
	// pre-send poster_mismatch showed the platform account name). The message
	// text, its hash and the approval binding stay unchanged. An approved draft
	// gets an audit row and keeps its state; a failed draft with an approval
	// binding returns to approved with the same audit row and can be sent again.
	correctRecipient(
		id: string,
		input: { recipientName: string; reason?: string; actor?: string }
	): RequestRecord {
		const recipientName = requireText(input.recipientName, 'recipientName', MAX_SHORT_FIELD);
		const reason = input.reason === undefined ? null : requireText(input.reason, 'reason', 1_000);
		return this.transaction(() => {
			const record = this.requireRow(id);
			if (record.sent_at !== null) {
				throw new HousingToolsetError('invalid_transition', 'recipient cannot be corrected after the send started', {
					from: record.state,
					sentAt: record.sent_at
				});
			}
			if (record.state !== 'approved' && record.state !== 'failed') {
				throw new HousingToolsetError('invalid_transition', `correctRecipient requires state approved or failed (current ${record.state})`, {
					from: record.state,
					to: 'approved'
				});
			}
			if (!record.approval_ref || !record.approver || !record.approved_at) {
				throw new HousingToolsetError('approval_mismatch', 'only an approved draft with a complete approval binding can be corrected', {
					id: record.id,
					state: record.state
				});
			}
			if (record.state === 'failed') {
				// Only a failure that happened before any send attempt started
				// (approved -> failed) may return to approved. A failure after
				// beginSend (sending -> failed) may have reached the platform and
				// must never be corrected into a second send.
				const lastFailed = this.db
					.prepare("SELECT previous_state FROM audit_events WHERE request_id = ? AND event = 'failed' ORDER BY id DESC LIMIT 1")
					.get(record.id) as { previous_state: string | null } | undefined;
				if (!lastFailed || lastFailed.previous_state !== 'approved') {
					throw new HousingToolsetError(
						'invalid_transition',
						'a failed draft can only be corrected when the failure happened before a send attempt started',
						{ from: record.state, to: 'approved', failedFrom: lastFailed?.previous_state ?? null }
					);
				}
			}
			const metadata = {
				previousRecipient: record.recipient_name,
				recipientName,
				messageSha256: record.message_sha256,
				approvalRef: record.approval_ref
			};
			if (record.state === 'failed') {
				return this.transition(record, 'approved', 'recipient_corrected', {
					actor: input.actor,
					reason,
					fields: { recipient_name: recipientName, last_error: null },
					metadata
				});
			}
			const now = this.now();
			this.db
				.prepare('UPDATE requests SET recipient_name = ?, updated_at = ? WHERE id = ?')
				.run(recipientName, now, record.id);
			this.appendAudit({
				requestId: record.id,
				previousState: record.state,
				newState: record.state,
				event: 'recipient_corrected',
				actor: input.actor ?? null,
				reason,
				metadata
			});
			return this.requireRow(record.id);
		});
	}

	markSentUnverified(id: string, input: { reason: string; actor?: string }): RequestRecord {
		const reason = requireText(input.reason, 'reason', 1_000);
		return this.transaction(() => {
			const record = this.requireRow(id);
			return this.transition(record, 'sent_unverified', 'sent_unverified', {
				actor: input.actor,
				reason,
				fields: { last_error: reason },
				metadata: { reason }
			});
		});
	}

	// Narrow, audited recovery for a draft that became sent_unverified because
	// the single send batch failed before any click, fill or submit. This is the
	// only way out of sent_unverified; normal transitions and beginSend stay
	// blocked. The caller must pass the actual bounded worker error and the raw
	// worker log lines. The proof is validated against the send_error metadata
	// when the adapter recorded it (preSendProof === false always rejects), and
	// legacy failures without recorded proof are accepted only when the worker
	// error itself is a Playwright strict-mode ambiguity error for the
	// contact-link click. The worker log must show one owned tab opened and
	// closed inside the send_started..sent_unverified audit window, with no
	// human check and no operation_complete. Both the worker error and the log
	// evidence are written into the recovered_pre_send audit row.
	recoverPreSendFailure(
		id: string,
		input: {
			workerError: string;
			workerLogLines: string[];
			reason: string;
			actor?: string;
			recoveryRef?: string;
		}
	): RequestRecord {
		const workerError = requireProofText(input.workerError, 'workerError', 2_000);
		const reason = requireText(input.reason, 'reason', 1_000);
		const recoveryRef = input.recoveryRef === undefined ? null : requireText(input.recoveryRef, 'recoveryRef', 200);
		if (!Array.isArray(input.workerLogLines)) {
			throw validationError('workerLogLines must be an array of log lines', { field: 'workerLogLines' });
		}
		return this.transaction(() => {
			const record = this.requireRow(id);
			if (record.state !== 'sent_unverified') {
				throw new HousingToolsetError(
					'invalid_transition',
					`recoverPreSendFailure requires state sent_unverified (current ${record.state})`,
					{ from: record.state, to: 'approved' }
				);
			}
			if (!record.approval_ref || !record.approver || !record.approved_at) {
				throw new HousingToolsetError('approval_mismatch', 'only an approved draft with a complete approval binding can be recovered', {
					id: record.id,
					state: record.state
				});
			}
			if (sha256Hex(record.message_text) !== record.message_sha256) {
				throw new HousingToolsetError('approval_mismatch', 'stored message text no longer matches the approved hash', {
					id: record.id
				});
			}
			if (
				record.sent_at !== null ||
				record.verified_at !== null ||
				record.verified_thread_url !== null ||
				record.conversation_id !== null ||
				record.platform_message_id !== null
			) {
				throw new HousingToolsetError(
					'invalid_transition',
					'recovery refused: the draft already has send or verification fields',
					{
						sentAt: record.sent_at,
						verifiedAt: record.verified_at,
						conversationId: record.conversation_id,
						platformMessageId: record.platform_message_id
					}
				);
			}
			const audit = this.auditEvents(record.id);
			let sendStartedIndex = -1;
			for (let i = audit.length - 1; i >= 0; i--) {
				if (audit[i].event === 'send_started') {
					sendStartedIndex = i;
					break;
				}
			}
			if (sendStartedIndex < 0) {
				throw new HousingToolsetError('invalid_transition', 'recovery refused: no send_started audit row', {
					id: record.id
				});
			}
			const tail = audit.slice(sendStartedIndex);
			if (
				tail.length !== 3 ||
				tail[0].event !== 'send_started' ||
				tail[1].event !== 'send_error' ||
				tail[2].event !== 'sent_unverified' ||
				tail[0].previous_state !== 'approved' ||
				tail[0].new_state !== 'sending' ||
				tail[1].previous_state !== 'sending' ||
				tail[1].new_state !== 'sending' ||
				tail[2].previous_state !== 'sending' ||
				tail[2].new_state !== 'sent_unverified'
			) {
				throw new HousingToolsetError(
					'invalid_transition',
					'recovery refused: audit does not show one failed send batch without a click, sent or verified event',
					{ events: tail.map((event) => event.event) }
				);
			}
			const senderActor = tail[1].actor ?? tail[0].actor;
			if (!senderActor) {
				throw validationError('recovery needs the worker agent from the send audit rows', {
					field: 'actor'
				});
			}
			let sendErrorMeta: Record<string, unknown> = {};
			try {
				const parsed = JSON.parse(tail[1].metadata);
				if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) sendErrorMeta = parsed;
			} catch {
				throw validationError('send_error audit metadata is not valid JSON', {});
			}
			if (sendErrorMeta.stage !== 'send_batch') {
				throw new HousingToolsetError('invalid_transition', 'recovery refused: the failure is not a send_batch error', {
					stage: sendErrorMeta.stage ?? null
				});
			}
			const hasStoredProof = Object.prototype.hasOwnProperty.call(sendErrorMeta, 'preSendProof');
			let proof: Record<string, unknown>;
			if (hasStoredProof) {
				if (sendErrorMeta.preSendProof !== true) {
					throw new HousingToolsetError(
						'invalid_transition',
						'recovery refused: the recorded send failure did not prove a stop before any click, fill or submit',
						{ failureStage: sendErrorMeta.failureStage ?? null }
					);
				}
				if (
					typeof sendErrorMeta.workerError === 'string' &&
					sendErrorMeta.workerError.trim() !== '' &&
					!workerErrorMatchesStored(workerError, sendErrorMeta.workerError)
				) {
					throw validationError('worker error does not match the recorded send_error metadata', {});
				}
				const stage = sendErrorMeta.failureStage;
				if (stage === 'contact_click_not_executed') {
					if (
						sendErrorMeta.failedCommandIndex !== WG_CONTACT_CLICK_COMMAND_INDEX ||
						sendErrorMeta.failedCommandKind !== 'click'
					) {
						throw new HousingToolsetError('invalid_transition', 'recovery refused: recorded failure is not the contact-link click', {
							failedCommandIndex: sendErrorMeta.failedCommandIndex ?? null,
							failedCommandKind: sendErrorMeta.failedCommandKind ?? null
						});
					}
					const parsedProof = parseStrictContactClickProof(workerError);
					if (!parsedProof) {
						throw validationError('worker error does not prove the contact-link click was rejected before execution', {});
					}
					proof = {
						...parsedProof,
						failedCommandIndex: WG_CONTACT_CLICK_COMMAND_INDEX,
						failureStage: stage
					};
				} else if (stage === 'before_contact_click') {
					const index = sendErrorMeta.failedCommandIndex;
					if (
						typeof index !== 'number' ||
						!Number.isInteger(index) ||
						index < 0 ||
						index >= WG_PRE_CONTACT_COMMAND_KINDS.length
					) {
						throw new HousingToolsetError('invalid_transition', 'recovery refused: recorded failure is not before the contact click', {
							failedCommandIndex: index ?? null
						});
					}
					const parsedCommand = parseWorkerErrorCommand(workerError);
					const expectedKind = WG_PRE_CONTACT_COMMAND_KINDS[index];
					if (!parsedCommand || parsedCommand.kind !== expectedKind) {
						throw validationError('worker error does not show the recorded pre-click failed command', {
							expectedKind,
							actualKind: parsedCommand?.kind ?? null
						});
					}
					proof = {
						kind: 'before_contact_click',
						failedCommandIndex: index,
						failedCommandKind: expectedKind,
						failedCommand: parsedCommand.command,
						workerStep: parsedCommand.step,
						clickExecuted: false,
						fillOrSubmitExecuted: false
					};
				} else {
					throw new HousingToolsetError('invalid_transition', 'recovery refused: recorded failure stage is not a pre-click stop', {
						failureStage: stage ?? null
					});
				}
			} else {
				// Rows without stored proof predate send_error metadata. The legacy
				// fallback is pinned to the single approved pre-click record (draft id
				// plus send_started timestamp) so another legacy row, for example one
				// that failed after a real send attempt, can never be reopened by
				// typing a strict-click error text.
				if (!isPinnedLegacyPreClickRecovery(record.id, tail[0].created_at)) {
					throw new HousingToolsetError(
						'invalid_transition',
						'recovery refused: legacy recovery is pinned to the one approved pre-click record (draft id and send_started timestamp)',
						{ requestId: record.id, sendStartedAt: tail[0].created_at }
					);
				}
				const parsedProof = parseStrictContactClickProof(workerError);
				if (!parsedProof) {
					throw validationError('worker error does not prove the contact-link click was rejected before execution', {});
				}
				proof = { ...parsedProof, failedCommandIndex: 2, failureStage: 'contact_click_not_executed' };
			}
			const logEvidence = validateWorkerLogEvidence({
				rawLines: input.workerLogLines,
				expectedAgent: senderActor,
				startedAt: tail[0].created_at,
				endedAt: tail[2].created_at
			});
			const metadata = {
				reason,
				recoveryRef,
				proof,
				workerError: boundedWorkerErrorForAudit(workerError),
				workerLogEvidence: logEvidence,
				auditEvidence: {
					sendStartedAt: tail[0].created_at,
					sendErrorAt: tail[1].created_at,
					sentUnverifiedAt: tail[2].created_at,
					sentAt: record.sent_at,
					verifiedAt: record.verified_at,
					conversationId: record.conversation_id,
					platformMessageId: record.platform_message_id
				}
			};
			const now = this.now();
			this.db
				.prepare("UPDATE requests SET state = 'approved', last_error = NULL, updated_at = ? WHERE id = ? AND state = 'sent_unverified'")
				.run(now, record.id);
			this.appendAudit({
				requestId: record.id,
				previousState: 'sent_unverified',
				newState: 'approved',
				event: 'recovered_pre_send',
				actor: input.actor ?? null,
				reason,
				metadata
			});
			return this.requireRow(record.id);
		});
	}

	markVerified(
		id: string,
		input: { threadUrl: string; conversationId?: string; platformMessageId?: string; actor?: string }
	): RequestRecord {
		const threadUrl = requireHttpUrl(input.threadUrl, 'threadUrl');
		const conversationId = input.conversationId?.trim() || null;
		const platformMessageId = input.platformMessageId?.trim() || null;
		return this.transaction(() => {
			const record = this.requireRow(id);
			return this.transition(record, 'verified', 'verified', {
				actor: input.actor,
				fields: {
					verified_at: this.now(),
					verified_thread_url: threadUrl,
					conversation_id: conversationId ?? record.conversation_id,
					platform_message_id: platformMessageId ?? record.platform_message_id
				},
				metadata: { threadUrl, conversationId, platformMessageId }
			});
		});
	}

	// One-off, verification-only correction for the one record whose send
	// reached the platform but whose ledger entry became terminal
	// sent_unverified because the post-send verification eval failed. The
	// global transition table stays unchanged; this method is pinned to the
	// record, send-start timestamp, conversation, message, text hash,
	// recipient and title in PINNED_SENT_UNVERIFIED_CONFIRMATION. It only reads
	// the given bounded proof; it never opens a browser or sends anything.
	confirmSentUnverified(
		id: string,
		input: { rawProof: string; approvalRef: string; actor: string }
	): RequestRecord {
		const pin = findPinnedSentUnverifiedConfirmation(typeof id === 'string' ? id : '');
		if (!pin) {
			throw new HousingToolsetError('invalid_transition', 'confirmation refused: pinned to known sent_unverified records only', {
				requestId: typeof id === 'string' ? id : null
			});
		}
		if (typeof id !== 'string' || id.trim() !== pin.requestId) {
			throw new HousingToolsetError('invalid_transition', 'confirmation refused: pinned to one sent_unverified record', {
				requestId: typeof id === 'string' ? id : null
			});
		}
		const approvalRef = requireText(input.approvalRef, 'approvalRef', 200);
		const actor = requireText(input.actor, 'actor', MAX_SHORT_FIELD);
		if (typeof input.rawProof !== 'string') {
			throw validationError('rawProof must be a string', { field: 'rawProof' });
		}
		if (!input.rawProof.trim()) throw validationError('rawProof must not be empty', { field: 'rawProof' });
		if (input.rawProof.length > 100_000) throw validationError('rawProof is too long (max 100000)', { field: 'rawProof' });
		const rawProof = input.rawProof;

		return this.transaction(() => {
			const record = this.requireRow(pin.requestId);
			if (record.state !== 'sent_unverified') {
				throw new HousingToolsetError(
					'invalid_transition',
					`confirmSentUnverified requires state sent_unverified (current ${record.state})`,
					{ from: record.state, to: 'verified' }
				);
			}
			if (record.platform !== pin.platform) {
				throw new HousingToolsetError('invalid_transition', 'confirmation refused: pinned platform mismatch', {
					platform: record.platform
				});
			}
			if (!record.approval_ref || !record.approver || !record.approved_at) {
				throw new HousingToolsetError('approval_mismatch', 'confirmation refused: missing approval binding', {
					id: record.id
				});
			}
			if (record.message_sha256 !== pin.messageSha256 || sha256Hex(record.message_text) !== pin.messageSha256) {
				throw new HousingToolsetError('approval_mismatch', 'confirmation refused: approved message text hash mismatch', {
					expected: pin.messageSha256,
					stored: record.message_sha256,
					computed: sha256Hex(record.message_text)
				});
			}
			if (record.recipient_name !== pin.recipientName) {
				throw new HousingToolsetError('invalid_transition', 'confirmation refused: pinned recipient mismatch', {
					expected: pin.recipientName,
					actual: record.recipient_name
				});
			}
			if (
				record.sent_at !== null ||
				record.verified_at !== null ||
				record.verified_thread_url !== null ||
				record.conversation_id !== null ||
				record.platform_message_id !== null
			) {
				throw new HousingToolsetError('invalid_transition', 'confirmation refused: send or verification fields are already set', {
					sentAt: record.sent_at,
					verifiedAt: record.verified_at,
					conversationId: record.conversation_id,
					platformMessageId: record.platform_message_id
				});
			}
			const audit = this.auditEvents(record.id);
			let sendStartedIndex = -1;
			for (let i = audit.length - 1; i >= 0; i--) {
				if (audit[i].event === 'send_started') {
					sendStartedIndex = i;
					break;
				}
			}
			if (sendStartedIndex < 0) {
				throw new HousingToolsetError('invalid_transition', 'confirmation refused: no send_started audit row', {
					id: record.id
				});
			}
			const tail = audit.slice(sendStartedIndex);
			const sendStarted = tail[0];
			if (sendStarted.created_at !== pin.sendStartedAt) {
				throw new HousingToolsetError('invalid_transition', 'confirmation refused: latest send_started timestamp mismatch', {
					expected: pin.sendStartedAt,
					actual: sendStarted.created_at
				});
			}
			const expectedTail = pin.auditTail;
			if (
				tail.length !== expectedTail.length ||
				expectedTail.some((entry, index) =>
					tail[index].event !== entry.event ||
					tail[index].previous_state !== entry.previousState ||
					tail[index].new_state !== entry.newState
				)
			) {
				throw new HousingToolsetError(
					'invalid_transition',
					'confirmation refused: audit does not show one failed send batch ending in sent_unverified',
					{ events: tail.map((event) => event.event) }
				);
			}

			const payload = parseThreadVerificationPayload(rawProof);
			if (!payload) throw validationError('thread proof is malformed or truncated', { field: 'rawProof' });
			const verification = verifyThreadPayload(payload, {
				recipientName: record.recipient_name,
				listingTitle: pin.listingTitle,
				messageText: record.message_text
			});
			if (!verification.found || verification.reason !== null || !verification.messageTimestamp) {
				throw validationError('thread proof does not verify the pinned sent message', {
					reason: verification.reason ?? 'found_without_timestamp'
				});
			}
			if (
				verification.conversationId !== pin.conversationId ||
				verification.messageId !== pin.platformMessageId ||
				verification.threadUrl !== pin.threadUrl
			) {
				throw validationError('thread proof conversation, message id or thread URL does not match the pins', {
					expectedConversationId: pin.conversationId,
					actualConversationId: verification.conversationId,
					expectedMessageId: pin.platformMessageId,
					actualMessageId: verification.messageId,
					expectedThreadUrl: pin.threadUrl,
					actualThreadUrl: verification.threadUrl
				});
			}

			const verifiedAt = this.now();
			const result = this.db
				.prepare(
					`UPDATE requests
					 SET state = 'verified', updated_at = ?, verified_at = ?, verified_thread_url = ?,
					     conversation_id = ?, platform_message_id = ?, sent_at = ?
					 WHERE id = ? AND state = 'sent_unverified'`
				)
				.run(
					verifiedAt,
					verifiedAt,
					pin.threadUrl,
					pin.conversationId,
					pin.platformMessageId,
					pin.sendStartedAt,
					record.id
				);
			if (Number(result.changes) !== 1) {
				throw new HousingToolsetError('invalid_transition', 'confirmation refused: record changed during confirmation', {
					id: record.id
				});
			}
			this.appendAudit({
				requestId: record.id,
				previousState: 'sent_unverified',
				newState: 'verified',
				event: 'verified_after_unverified',
				actor,
				reason: 'pinned verification-only correction of a sent_unverified record',
				metadata: {
					approvalRef,
					proof: {
						conversationId: verification.conversationId,
						threadUrl: verification.threadUrl,
						messageId: verification.messageId,
						messageTimestamp: verification.messageTimestamp,
						messageSha256: pin.messageSha256,
						messageTextLength: record.message_text.length,
						listingTitle: pin.listingTitle,
						recipientName: record.recipient_name,
						rawProofSha256: sha256Hex(rawProof)
					},
					messageTimestamp: verification.messageTimestamp,
					sendStartedAt: pin.sendStartedAt,
					sentAtSource: 'send_started'
				}
			});
			return this.requireRow(record.id);
		});
	}

	// Terminal failure before anything reached the platform. Pre-send checks do
	// not call this; they record a `pre_send_check_failed` event and keep the
	// draft approved.
	markFailed(id: string, input: { reason: string; actor?: string }): RequestRecord {
		const reason = requireText(input.reason, 'reason', 1_000);
		return this.transaction(() => {
			const record = this.requireRow(id);
			return this.transition(record, 'failed', 'failed', {
				actor: input.actor,
				reason,
				fields: { last_error: reason },
				metadata: { reason }
			});
		});
	}

	// Append one audit event without changing the request state. Used for
	// pauses and refusals that are not transitions (for example a login wall
	// or a human-check page).
	recordEvent(
		id: string,
		input: { event: string; reason?: string | null; actor?: string; metadata?: Record<string, unknown> }
	): AuditEvent {
		const event = requireText(input.event, 'event', 100);
		if (!/^[a-z][a-z0-9_]*$/.test(event)) {
			throw validationError('event may only contain lowercase letters, digits and underscore', { field: 'event' });
		}
		const reason = input.reason?.trim() || null;
		return this.transaction(() => {
			const record = this.requireRow(id);
			this.appendAudit({
				requestId: record.id,
				previousState: record.state,
				newState: record.state,
				event,
				actor: input.actor ?? null,
				reason,
				metadata: input.metadata
			});
			const row = this.db
				.prepare('SELECT * FROM audit_events WHERE request_id = ? ORDER BY id DESC LIMIT 1')
				.get(record.id) as AuditEvent;
			return { ...row };
		});
	}

	// A human check (for example a captcha page) pauses work without changing
	// the request state. The worker reports the blocked URL and page title.
	recordHumanCheck(
		id: string,
		input: { blockedUrl: string; pageTitle: string; reason?: string; actor?: string; metadata?: Record<string, unknown> }
	): AuditEvent {
		const blockedUrl = requireHttpUrl(input.blockedUrl, 'blockedUrl');
		const pageTitle = requireText(input.pageTitle, 'pageTitle', 300);
		const reason = input.reason?.trim() || null;
		return this.transaction(() => {
			const record = this.requireRow(id);
			this.appendAudit({
				requestId: record.id,
				previousState: record.state,
				newState: record.state,
				event: 'human_check',
				actor: input.actor ?? null,
				reason,
				metadata: { blockedUrl, pageTitle, ...(input.metadata ?? {}) }
			});
			const row = this.db
				.prepare("SELECT * FROM audit_events WHERE request_id = ? AND event = 'human_check' ORDER BY id DESC LIMIT 1")
				.get(record.id) as AuditEvent;
			return { ...row };
		});
	}

	get(id: string): RequestRecord | null {
		if (typeof id !== 'string' || !id.trim()) throw validationError('id must not be empty', { field: 'id' });
		return this.rowById(id.trim());
	}

	list(filter: { state?: string } = {}): RequestRecord[] {
		if (filter.state !== undefined) {
			if (!isRequestState(filter.state)) {
				throw validationError(`unknown state filter: ${filter.state}`, { field: 'state' });
			}
			const rows = this.db.prepare('SELECT * FROM requests WHERE state = ? ORDER BY created_at, id').all(filter.state) as RequestRecord[];
			return rows.map((row) => ({ ...row }));
		}
		const rows = this.db.prepare('SELECT * FROM requests ORDER BY created_at, id').all() as RequestRecord[];
		return rows.map((row) => ({ ...row }));
	}

	auditEvents(requestId: string): AuditEvent[] {
		const record = this.requireRow(requestId);
		const rows = this.db.prepare('SELECT * FROM audit_events WHERE request_id = ? ORDER BY id').all(record.id) as AuditEvent[];
		return rows.map((row) => ({ ...row }));
	}

	status(): { stateDir: string; dbPath: string; total: number; byState: Record<RequestState, number> } {
		const byState = Object.fromEntries(REQUEST_STATES.map((state) => [state, 0])) as Record<RequestState, number>;
		const rows = this.db.prepare('SELECT state, COUNT(*) AS count FROM requests GROUP BY state').all() as Array<{
			state: RequestState;
			count: number;
		}>;
		let total = 0;
		for (const row of rows) {
			byState[row.state] = Number(row.count);
			total += Number(row.count);
		}
		return { stateDir: this.stateDir, dbPath: this.dbPath, total, byState };
	}
}
