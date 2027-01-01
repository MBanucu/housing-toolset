// Model-filter coordinator: durable offer queue + session pool.
//
// The coordinator owns per-offer facts (which models voted, which models are
// excluded for that offer, when two distinct votes exist) and asks the
// session pool for leases. It never launches, inspects or types into a pane
// directly; all pane writes go through ModelSessionPool.
//
// Every prompt contains exactly one offer, a unique generatedAt and the
// lease fence (leaseId + sessionEpoch). A returned output.json is accepted
// only when its listingId, leaseId and sessionEpoch all match the current
// lease. One decision per (offer, model); a retry on another model adds a
// decision and never overwrites an existing one.

import {
	buildFilterAgentsMarkdown,
	buildHousingFilterPrompt,
	mergePerOfferDecisions,
	parseHousingFilterOutput,
	type FilterCandidate,
	type FilterModel,
	type MergedFilterDecision,
	type ModelFilterRunResult,
	type PerOfferDecisionEntry,
} from './live-model-filter.ts';
import { OfferQueue, type OfferRecord } from './offer-queue.ts';
import { ModelSessionPool, type PoolSession, type SessionLease } from './model-session-pool.ts';
import type { HousingSearchCriteria } from './housing-search.ts';

export interface FilterCoordinatorOptions {
	candidates: FilterCandidate[];
	criteria: HousingSearchCriteria;
	/** Models admitted to the pool as seats (one session per model). */
	models: FilterModel[];
	/** Remaining available models for replacement seats after a seat fails. */
	replacementModels?: FilterModel[];
	/** Distinct model decisions required per offer (default 2). */
	minModels?: number;
	/** Seat cap for the pool, including replacements (default 4). */
	maxSeats?: number;
	/** Create one live session for a model, with the AGENTS.md file contents. */
	launch: (model: FilterModel, initialFiles: Record<string, string>) => Promise<PoolSession>;
	/** Close stale panes from a previous run before new panes open. */
	cleanupStale?: () => Promise<void> | void;
	dbPath?: string;
	stateDir?: string;
	/** Maximum lease attempts per offer before it is blocked (default 4). */
	maxAttempts?: number;
	newContextTimeoutMs?: number;
	turnTimeoutMs?: number;
	generatedAt?: () => string;
}

export interface FilterCoordinatorResult {
	/** True when a usage-policy block stopped dispatch. */
	halted: boolean;
	haltReason: string | null;
	merge: { enough: boolean; decisions: MergedFilterDecision[] };
	filterRuns: ModelFilterRunResult[];
	/** Models that actually opened a seat (selected + replacements). */
	selectedModels: string[];
	/** Offers still blocked or incomplete after the run. */
	blockedListingIds: string[];
	offers: OfferRecord[];
}

function noop(): void {}
void noop;

export async function runModelFilterQueue(options: FilterCoordinatorOptions): Promise<FilterCoordinatorResult> {
	const minModels = options.minModels ?? 2;
	const maxAttempts = options.maxAttempts ?? 4;
	const agents = buildFilterAgentsMarkdown(options.criteria);
	const queue = new OfferQueue({
		dbPath: options.dbPath,
		stateDir: options.stateDir,
		maxAttempts: options.maxAttempts,
		minModels,
	});
	const modelNames = new Map<string, string>();
	for (const model of [...options.models, ...(options.replacementModels ?? [])]) {
		modelNames.set(model.key, model.name);
	}
	const pool = new ModelSessionPool({
		models: options.models,
		maxSeats: options.maxSeats ?? 4,
		newContextTimeoutMs: options.newContextTimeoutMs,
		turnTimeoutMs: options.turnTimeoutMs,
		cleanupStale: options.cleanupStale,
		launch: (model) => options.launch(model, { 'AGENTS.md': agents }),
	});
	const selectedModels: string[] = [];
	const replacementPool = [...(options.replacementModels ?? [])];
	let halted = false;
	let haltReason: string | null = null;

	try {
		for (const candidate of options.candidates) queue.addOffer(candidate);
		queue.recoverLeases();
		await pool.start();
		for (const model of options.models) {
			if (pool.hasSeat(model.key) && pool.snapshot().some((slot) => slot.modelKey === model.key && slot.state !== 'dead')) {
				selectedModels.push(model.key);
			}
		}

		const addReplacement = async (): Promise<boolean> => {
			while (replacementPool.length > 0) {
				const model = replacementPool[0];
				// A model that already had a seat (alive or failed) is not retried.
				if (pool.hasTriedModel(model.key)) {
					replacementPool.shift();
					continue;
				}
				// Pool full: keep this and later replacements for when a seat frees.
				if (!pool.canAddSeat()) return false;
				replacementPool.shift();
				const added = await pool.addSeat(model);
				if (added) {
					selectedModels.push(added.key);
					if (!modelNames.has(added.key)) modelNames.set(added.key, added.name);
					return true;
				}
			}
			return false;
		};

		outer: while (!pool.halted) {
			const offer = queue.nextLeasable();
			if (!offer) break;
			const listingId = offer.listingId;
			let guard = 0;
			while (!pool.halted) {
				if (guard > maxAttempts * 2 + 2) break;
				guard += 1;
				const current = queue.getOffer(listingId);
				if (!current || current.state === 'decided' || current.state === 'blocked') break;
				const needed = minModels - current.decisions.length;
				if (needed <= 0) break;
				// Never lease more seats than the offer's remaining attempt budget:
				// a refused claim would otherwise leak a seat and lose a vote.
				const remainingAttempts = maxAttempts - current.attempts;
				const wanted = Math.min(needed, Math.max(0, remainingAttempts));
				if (wanted <= 0) {
					if (current.state === 'pending' || current.state === 'partially_decided' || current.state === 'leased') {
						queue.blockOffer(listingId);
					}
					break;
				}
				const excluded = queue.excludedFor(listingId);
				const leases: SessionLease[] = [];
				for (let i = 0; i < wanted; i += 1) {
					const lease = await pool.lease({ listingId, excludedModels: excluded });
					if (!lease) break;
					excluded.add(lease.model.key);
					leases.push(lease);
				}
				if (leases.length === 0) {
					if (await addReplacement()) continue;
					// No healthy seat can take this offer now: stop leasing it.
					if (current.state === 'pending' || current.state === 'partially_decided' || current.state === 'leased') {
						queue.blockOffer(listingId);
					}
					break;
				}
				const running: Array<Promise<{ lease: SessionLease; result: Awaited<ReturnType<ModelSessionPool['runLease']>> }>> = [];
				for (const lease of leases) {
					if (!queue.claimLease(listingId, lease.model.key, lease.leaseId)) {
						// Refused claim: no prompt was sent, so give the seat back.
						pool.releaseLease(lease);
						continue;
					}
					running.push((async () => {
						const generatedAt = options.generatedAt?.() ?? new Date().toISOString();
						const prompt = buildHousingFilterPrompt([current.candidate], {
							generatedAt,
							leaseId: lease.leaseId,
							sessionEpoch: lease.sessionEpoch,
						});
						const result = await pool.runLease(lease, prompt);
						return { lease, result };
					})());
				}
				if (running.length === 0) {
					if (await addReplacement()) continue;
					queue.blockOffer(listingId);
					break;
				}
				const outcomes = await Promise.all(running);
				let addedReplacementThisRound = false;
				for (const { lease, result } of outcomes) {
					if (result.policyBlocked) {
						halted = true;
						haltReason = result.reason ?? 'Freebuff usage-policy block';
						if (!pool.halted) await pool.halt(haltReason);
						continue;
					}
					if (result.ok && result.raw !== undefined) {
						try {
							const parsed = parseHousingFilterOutput(result.raw, [listingId], {
								leaseId: lease.leaseId,
								sessionEpoch: lease.sessionEpoch,
							});
							queue.recordDecision(listingId, lease.model.key, parsed[0], lease.leaseId);
						} catch {
							// Stale, mismatched or invalid output is a failed job, not a decision.
							queue.failLease(listingId, lease.model.key);
							if (!addedReplacementThisRound && await addReplacement()) addedReplacementThisRound = true;
						}
					} else {
						queue.failLease(listingId, lease.model.key);
						if (!addedReplacementThisRound && await addReplacement()) addedReplacementThisRound = true;
					}
				}
				if (halted) break outer;
			}
		}
	} finally {
		if (pool.halted) {
			halted = true;
			haltReason = haltReason ?? pool.haltMessage;
		} else if (!halted) {
			await pool.close();
		}
	}

	const offers = queue.listOffers();
	const byOffer = new Map<string, PerOfferDecisionEntry[]>();
	for (const offer of offers) {
		byOffer.set(
			offer.listingId,
			offer.decisions.map((decision) => ({ model: decision.modelKey, decision: decision.decision })),
		);
	}
	const expectedIds = options.candidates.map((candidate) => candidate.listingId);
	const merge = mergePerOfferDecisions(expectedIds, byOffer, minModels);

	const runsByModel = new Map<string, ModelFilterRunResult>();
	for (const offer of offers) {
		for (const decision of offer.decisions) {
			let run = runsByModel.get(decision.modelKey);
			if (!run) {
				run = {
					model: { key: decision.modelKey, name: modelNames.get(decision.modelKey) ?? decision.modelKey },
					ok: true,
					decisions: [],
				};
				runsByModel.set(decision.modelKey, run);
			}
			run.decisions.push(decision.decision);
		}
	}
	const filterRuns = [...runsByModel.values()];
	if (halted) {
		for (const run of filterRuns) void run;
	}
	const blockedListingIds = offers.filter((offer) => offer.state === 'blocked').map((offer) => offer.listingId);
	queue.close();
	return {
		halted,
		haltReason,
		merge,
		filterRuns,
		selectedModels,
		blockedListingIds,
		offers,
	};
}
