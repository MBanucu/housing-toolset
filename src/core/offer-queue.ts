// Durable offer queue for the session-pooled model filter.
//
// One row per offer (listing). An offer is decided only when at least
// `minModels` distinct model keys have returned a valid decision for it. The
// queue is SQLite-backed so pending offers, attempt counts and decisions
// survive a coordinator restart; the pool of live sessions is not durable, so
// `recoverLeases` returns any offer left `leased` to `pending` (or
// `partially_decided`) on start.
//
// Pure state logic: no session, pane or network access here.

import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { resolveStateDir } from './ledger.ts';
import type { FilterCandidate, ModelFilterDecision } from './live-model-filter.ts';

export type OfferState = 'pending' | 'leased' | 'partially_decided' | 'decided' | 'blocked';

export interface OfferDecision {
	modelKey: string;
	decision: ModelFilterDecision;
	leaseId: string | null;
}

export interface OfferRecord {
	listingId: string;
	candidate: FilterCandidate;
	state: OfferState;
	attempts: number;
	leaseId: string | null;
	leaseModelKey: string | null;
	decisions: OfferDecision[];
	/** Model keys excluded for this offer only (failed or purchase_in_use). */
	excludedModels: string[];
}

export interface OfferQueueOptions {
	/** Explicit SQLite file path; overrides stateDir. */
	dbPath?: string;
	/** Directory for filter-queue.sqlite (defaults to the housing state dir). */
	stateDir?: string;
	/** Maximum lease attempts per offer before it becomes blocked. */
	maxAttempts?: number;
	/** Distinct model decisions required to decide an offer. */
	minModels?: number;
	now?: () => string;
}

const DB_FILE_NAME = 'filter-queue.sqlite';
export const DEFAULT_MAX_ATTEMPTS = 4;
export const DEFAULT_MIN_MODELS = 2;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS filter_offers (
	listing_id TEXT PRIMARY KEY,
	payload TEXT NOT NULL,
	state TEXT NOT NULL CHECK (state IN ('pending','leased','partially_decided','decided','blocked')),
	attempts INTEGER NOT NULL DEFAULT 0,
	lease_id TEXT,
	lease_model_key TEXT,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS filter_offer_decisions (
	listing_id TEXT NOT NULL,
	model_key TEXT NOT NULL,
	decision TEXT NOT NULL,
	lease_id TEXT,
	created_at TEXT NOT NULL,
	PRIMARY KEY (listing_id, model_key)
);

CREATE TABLE IF NOT EXISTS filter_offer_exclusions (
	listing_id TEXT NOT NULL,
	model_key TEXT NOT NULL,
	PRIMARY KEY (listing_id, model_key)
);

CREATE TABLE IF NOT EXISTS filter_offer_leases (
	listing_id TEXT NOT NULL,
	model_key TEXT NOT NULL,
	lease_id TEXT NOT NULL,
	PRIMARY KEY (listing_id, model_key)
);
`;

interface OfferRow {
	listing_id: string;
	payload: string;
	state: OfferState;
	attempts: number;
	lease_id: string | null;
	lease_model_key: string | null;
	created_at: string;
	updated_at: string;
}

interface DecisionRow {
	listing_id: string;
	model_key: string;
	decision: string;
	lease_id: string | null;
	created_at: string;
}

export class OfferQueue {
	readonly dbPath: string;
	readonly maxAttempts: number;
	readonly minModels: number;
	private readonly db: DatabaseSync;
	private readonly now: () => string;

	constructor(options: OfferQueueOptions = {}) {
		this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
		this.minModels = options.minModels ?? DEFAULT_MIN_MODELS;
		this.now = options.now ?? (() => new Date().toISOString());
		if (options.dbPath) {
			this.dbPath = options.dbPath;
			mkdirSync(join(this.dbPath, '..'), { recursive: true, mode: 0o700 });
		} else {
			const dir = options.stateDir ?? resolveStateDir();
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			chmodSync(dir, 0o700);
			this.dbPath = join(dir, DB_FILE_NAME);
		}
		this.db = new DatabaseSync(this.dbPath);
		this.db.exec('PRAGMA busy_timeout = 5000');
		this.db.exec(SCHEMA);
	}

	close(): void {
		this.db.close();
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

	/** Add one offer idempotently; an existing row (and its decisions) stays. */
	addOffer(candidate: FilterCandidate): void {
		const now = this.now();
		this.db
			.prepare(
				`INSERT OR IGNORE INTO filter_offers (listing_id, payload, state, attempts, created_at, updated_at)
				 VALUES (?, ?, 'pending', 0, ?, ?)`,
			)
			.run(candidate.listingId, JSON.stringify(candidate), now, now);
	}

	/**
	 * On coordinator start: any offer still marked leased returns to pending
	 * (or partially_decided when it already has decisions). Leases live in
	 * memory, so a stale lease after a restart is never trusted.
	 */
	recoverLeases(): number {
		const now = this.now();
		this.db.prepare('DELETE FROM filter_offer_leases').run();
		const result = this.db
			.prepare(
				`UPDATE filter_offers
				 SET state = CASE
					   WHEN (SELECT COUNT(*) FROM filter_offer_decisions d WHERE d.listing_id = filter_offers.listing_id) > 0
					   THEN 'partially_decided'
					   ELSE 'pending'
					 END,
				     lease_id = NULL,
				     lease_model_key = NULL,
				     updated_at = ?
				 WHERE state = 'leased'`,
			)
			.run(now);
		return Number(result.changes);
	}

	private decisionsFor(listingId: string): OfferDecision[] {
		const rows = this.db
			.prepare('SELECT * FROM filter_offer_decisions WHERE listing_id = ? ORDER BY created_at, model_key')
			.all(listingId) as unknown as DecisionRow[];
		return rows.map((row) => ({
			modelKey: row.model_key,
			decision: JSON.parse(row.decision) as ModelFilterDecision,
			leaseId: row.lease_id,
		}));
	}

	private exclusionsFor(listingId: string): string[] {
		const rows = this.db
			.prepare('SELECT model_key FROM filter_offer_exclusions WHERE listing_id = ? ORDER BY model_key')
			.all(listingId) as Array<{ model_key: string }>;
		return rows.map((row) => row.model_key);
	}

	private toRecord(row: OfferRow): OfferRecord {
		return {
			listingId: row.listing_id,
			candidate: JSON.parse(row.payload) as FilterCandidate,
			state: row.state,
			attempts: Number(row.attempts),
			leaseId: row.lease_id,
			leaseModelKey: row.lease_model_key,
			decisions: this.decisionsFor(row.listing_id),
			excludedModels: this.exclusionsFor(row.listing_id),
		};
	}

	getOffer(listingId: string): OfferRecord | null {
		const row = this.db
			.prepare('SELECT * FROM filter_offers WHERE listing_id = ?')
			.get(listingId) as unknown as OfferRow | undefined;
		return row ? this.toRecord(row) : null;
	}

	listOffers(state?: OfferState): OfferRecord[] {
		const rows = (state
			? this.db.prepare('SELECT * FROM filter_offers WHERE state = ? ORDER BY created_at, listing_id').all(state)
			: this.db.prepare('SELECT * FROM filter_offers ORDER BY created_at, listing_id').all()) as unknown as OfferRow[];
		return rows.map((row) => this.toRecord(row));
	}

	/** Model keys that already have a decision or are excluded for this offer. */
	excludedFor(listingId: string): Set<string> {
		const excluded = new Set(this.exclusionsFor(listingId));
		for (const decision of this.decisionsFor(listingId)) excluded.add(decision.modelKey);
		return excluded;
	}

	/**
	 * Next offer that can still be leased: pending/partially_decided/leased
	 * (an offer may hold two parallel leases), not decided or blocked, below
	 * the attempt budget, and with room for another distinct model decision.
	 * Offers whose attempt budget is spent are marked blocked and skipped.
	 */
	nextLeasable(): OfferRecord | null {
		const rows = this.db
			.prepare(
				`SELECT * FROM filter_offers
				 WHERE state IN ('pending','partially_decided','leased')
				 ORDER BY created_at, listing_id`,
			)
			.all() as unknown as OfferRow[];
		for (const row of rows) {
			const decided = this.decisionsFor(row.listing_id);
			if (decided.length >= this.minModels) {
				// A stale row that already has enough decisions is decided.
				this.db
					.prepare("UPDATE filter_offers SET state = 'decided', lease_id = NULL, lease_model_key = NULL, updated_at = ? WHERE listing_id = ?")
					.run(this.now(), row.listing_id);
				continue;
			}
			if (Number(row.attempts) >= this.maxAttempts) {
				this.db
					.prepare("UPDATE filter_offers SET state = 'blocked', lease_id = NULL, lease_model_key = NULL, updated_at = ? WHERE listing_id = ?")
					.run(this.now(), row.listing_id);
				continue;
			}
			return this.toRecord(row);
		}
		return null;
	}

	/**
	 * Claim one lease attempt for (offer, model). Fails (returns false) when
	 * the offer is decided/blocked, the model already decided or is excluded
	 * for this offer, or the attempt budget is spent. Attempts are counted
	 * when the lease is claimed, so a failed session still consumes budget.
	 */
	claimLease(listingId: string, modelKey: string, leaseId: string): boolean {
		return this.transaction(() => {
			const row = this.db
				.prepare('SELECT * FROM filter_offers WHERE listing_id = ?')
				.get(listingId) as unknown as OfferRow | undefined;
			if (!row) return false;
			if (row.state === 'decided' || row.state === 'blocked') return false;
			const decided = this.decisionsFor(listingId);
			if (decided.some((decision) => decision.modelKey === modelKey)) return false;
			if (this.exclusionsFor(listingId).includes(modelKey)) return false;
			const activeLease = this.db
				.prepare('SELECT lease_id FROM filter_offer_leases WHERE listing_id = ? AND model_key = ?')
				.get(listingId, modelKey) as { lease_id: string } | undefined;
			if (activeLease) return false;
			if (Number(row.attempts) >= this.maxAttempts) {
				this.db
					.prepare("UPDATE filter_offers SET state = 'blocked', lease_id = NULL, lease_model_key = NULL, updated_at = ? WHERE listing_id = ?")
					.run(this.now(), listingId);
				return false;
			}
			const attempts = Number(row.attempts) + 1;
			this.db
				.prepare('INSERT INTO filter_offer_leases (listing_id, model_key, lease_id) VALUES (?, ?, ?)')
				.run(listingId, modelKey, leaseId);
			this.db
				.prepare("UPDATE filter_offers SET state = 'leased', attempts = ?, lease_id = ?, lease_model_key = ?, updated_at = ? WHERE listing_id = ?")
				.run(attempts, leaseId, modelKey, this.now(), listingId);
			return true;
		});
	}

	/**
	 * Record one valid decision for (offer, model). Never overwrites an
	 * existing decision for the same (offer, model). The offer becomes
	 * decided once `minModels` distinct model keys have a decision, else
	 * partially_decided.
	 */
	recordDecision(listingId: string, modelKey: string, decision: ModelFilterDecision, leaseId: string | null = null): OfferRecord | null {
		return this.transaction(() => {
			const row = this.db
				.prepare('SELECT * FROM filter_offers WHERE listing_id = ?')
				.get(listingId) as unknown as OfferRow | undefined;
			if (!row) return null;
			if (decision.listingId !== listingId) {
				throw new Error(`decision listingId mismatch: expected ${listingId}, got ${decision.listingId}`);
			}
			this.db
				.prepare(
					`INSERT OR IGNORE INTO filter_offer_decisions (listing_id, model_key, decision, lease_id, created_at)
					 VALUES (?, ?, ?, ?, ?)`,
				)
				.run(listingId, modelKey, JSON.stringify(decision), leaseId, this.now());
			this.db
				.prepare('DELETE FROM filter_offer_leases WHERE listing_id = ? AND model_key = ?')
				.run(listingId, modelKey);
			// A late decision for a blocked or already decided offer is kept for
			// review, but it never reopens the offer.
			if (row.state === 'blocked' || row.state === 'decided') {
				this.db
					.prepare('UPDATE filter_offers SET updated_at = ? WHERE listing_id = ?')
					.run(this.now(), listingId);
				return this.getOffer(listingId);
			}
			const count = Number(
				(this.db.prepare('SELECT COUNT(*) AS count FROM filter_offer_decisions WHERE listing_id = ?').get(listingId) as { count: number }).count,
			);
			const state: OfferState = count >= this.minModels ? 'decided' : 'partially_decided';
			if (state === 'decided') {
				this.db.prepare('DELETE FROM filter_offer_leases WHERE listing_id = ?').run(listingId);
			}
			this.db
				.prepare('UPDATE filter_offers SET state = ?, lease_id = NULL, lease_model_key = NULL, updated_at = ? WHERE listing_id = ?')
				.run(state, this.now(), listingId);
			void row;
			return this.getOffer(listingId);
		});
	}

	/**
	 * A lease attempt failed without a decision. The model is excluded for
	 * this offer only. The offer returns to pending/partially_decided, or
	 * becomes blocked when its attempt budget is spent.
	 */
	failLease(listingId: string, modelKey: string): OfferRecord | null {
		return this.transaction(() => {
			const row = this.db
				.prepare('SELECT * FROM filter_offers WHERE listing_id = ?')
				.get(listingId) as unknown as OfferRow | undefined;
			if (!row) return null;
			this.db
				.prepare('INSERT OR IGNORE INTO filter_offer_exclusions (listing_id, model_key) VALUES (?, ?)')
				.run(listingId, modelKey);
			this.db
				.prepare('DELETE FROM filter_offer_leases WHERE listing_id = ? AND model_key = ?')
				.run(listingId, modelKey);
			const decided = this.decisionsFor(listingId);
			const state: OfferState = decided.length >= this.minModels
				? 'decided'
				: Number(row.attempts) >= this.maxAttempts
					? 'blocked'
					: decided.length > 0
						? 'partially_decided'
						: 'pending';
			this.db
				.prepare('UPDATE filter_offers SET state = ?, lease_id = NULL, lease_model_key = NULL, updated_at = ? WHERE listing_id = ?')
				.run(state, this.now(), listingId);
			return this.getOffer(listingId);
		});
	}

	/** Explicitly block an offer for agent review. */
	blockOffer(listingId: string): OfferRecord | null {
		return this.transaction(() => {
			const row = this.db
				.prepare('SELECT * FROM filter_offers WHERE listing_id = ?')
				.get(listingId) as unknown as OfferRow | undefined;
			if (!row) return null;
			this.db.prepare('DELETE FROM filter_offer_leases WHERE listing_id = ?').run(listingId);
			this.db
				.prepare("UPDATE filter_offers SET state = 'blocked', lease_id = NULL, lease_model_key = NULL, updated_at = ? WHERE listing_id = ?")
				.run(this.now(), listingId);
			return this.getOffer(listingId);
		});
	}
}
