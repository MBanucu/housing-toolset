// Dynamic filter-model selection for the housing search's filter step.
//
// The filter step needs at least two distinct models that can actually admit
// a session. Instead of hard-coding which models are free or bound, this
// module probes candidate models at runtime and skips any that report
// `purchase_in_use` (or otherwise fail to admit). The only fixed exclusion is
// the hour-costing DeepSeek models; every other model is a candidate.
//
// Probing itself (launching a Freebuff session on a model, sending a
// preflight prompt, and reading the raw v2 lifecycle stream for
// `purchase_in_use` / `state: blocked_purchase_in_use`) is an operational
// step performed by the agent; see the housing-toolset skill. This module
// owns the decision logic, which is pure and testable.

/** Provider prefix of the hour-costing DeepSeek models (catalog slug form). */
export const EXCLUDED_MODEL_PREFIX = 'deepseek/';

/**
 * Compiled catalog keys of the three hour-costing DeepSeek models in the live
 * Freebuff catalog. The live API returns these `m-...` keys, not provider slugs,
 * so checking only the prefix would let all three through.
 */
export const EXCLUDED_MODEL_IDS: readonly string[] = [
	'm-096e75164d', // DeepSeek V4.1 Flash Fast
	'm-8db1ccbba6', // DeepSeek V4.1 Flash
	'm-61c26317cc', // DeepSeek V4.1 Flash Efficient
];

/** Minimum number of distinct models the filter step requires. */
export const DEFAULT_MIN_FILTER_MODELS = 2;

export interface ModelProbeResult {
	/** True when the model admitted a session without `purchase_in_use`. */
	available: boolean;
	/** Optional reason when the model was skipped. */
	reason?: string;
	/** True when Freebuff refused the prompt as a usage-policy violation. */
	policyBlocked?: boolean;
}

export type ModelProbe = (modelId: string) => Promise<ModelProbeResult>;

export interface FilterModelSelection {
	/** Models selected for the filter step (distinct, available, non-excluded). */
	selected: string[];
	/** Models that were probed but skipped. */
	skipped: Array<{ modelId: string; reason: string }>;
	/** True when at least `minCount` distinct models were selected. */
	enough: boolean;
	/** True when probing stopped because of a Freebuff usage-policy block. */
	policyBlocked?: boolean;
}

export interface AutoSelectResult extends FilterModelSelection {
	/** Number of probe rounds actually performed. */
	rounds: number;
}

export interface AutoSelectOptions {
	/** Candidate model ids to probe (typically the full Freebuff catalog). */
	candidates: readonly string[];
	/** Probe implementation supplied by the caller. */
	probe: ModelProbe;
	/** Minimum distinct models required. Defaults to 2. */
	minCount?: number;
	/** Maximum number of probe rounds when fewer than `minCount` admit. */
	maxRounds?: number;
	/** Delay between rounds in milliseconds. Defaults to 0 for tests. */
	roundDelayMs?: number;
}

/**
 * True when a model must never be used for the filter step because it costs
 * hours (the three DeepSeek variants).
 */
export function isExcludedModel(modelId: string): boolean {
	if (EXCLUDED_MODEL_IDS.includes(modelId)) return true;
	// Covers provider-slug keys (`deepseek/...`) and display names.
	return /deepseek/i.test(modelId);
}

/**
 * Remove excluded (hour-costing) models from a candidate list. Order and
 * duplicates are preserved; de-duplication is the caller's responsibility.
 */
export function candidateModels(modelIds: readonly string[]): string[] {
	return modelIds.filter((id) => !isExcludedModel(id));
}

/**
 * Pure selection over an already-known availability map. Models present in
 * `available` with value true are eligible; excluded models are dropped even
 * if marked available. Returns up to `limit` distinct models.
 */
export function selectFromAvailability(
	availability: ReadonlyMap<string, boolean>,
	minCount: number = DEFAULT_MIN_FILTER_MODELS,
	limit: number = minCount,
): FilterModelSelection {
	const selected: string[] = [];
	const skipped: Array<{ modelId: string; reason: string }> = [];
	for (const [modelId, ok] of availability) {
		if (isExcludedModel(modelId)) {
			skipped.push({ modelId, reason: 'excluded (costs hours)' });
			continue;
		}
		if (ok) {
			if (selected.length < limit) selected.push(modelId);
		} else {
			skipped.push({ modelId, reason: 'not available (purchase_in_use or admission failure)' });
		}
	}
	return {
		selected,
		skipped,
		enough: selected.length >= minCount,
	};
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Probe candidate models (excluding hour-costing DeepSeek models) one at a
 * time, skip any that report `purchase_in_use` or fail to admit, and collect
 * at least `minCount` distinct available models. Re-probes in rounds when a
 * round yields too few, up to `maxRounds`. Never takes over a held seat: a
 * model reporting `purchase_in_use` is only skipped, never retried with Enter.
 */
export async function autoSelectFilterModels(
	options: AutoSelectOptions,
): Promise<AutoSelectResult> {
	const minCount = options.minCount ?? DEFAULT_MIN_FILTER_MODELS;
	const maxRounds = options.maxRounds ?? 1;
	const roundDelayMs = options.roundDelayMs ?? 0;
	const pool = candidateModels(options.candidates);

	let selected: string[] = [];
	const skipped: Array<{ modelId: string; reason: string }> = [];
	let rounds = 0;
	let policyBlocked = false;

	try {
	for (let round = 0; round < maxRounds && selected.length < minCount; round++) {
		if (round > 0 && roundDelayMs > 0) await sleep(roundDelayMs);
		rounds++;
		const already = new Set(selected);
		for (const modelId of pool) {
			if (already.has(modelId)) continue;
			if (selected.length >= minCount) break;
			let result: ModelProbeResult;
			try {
				result = await options.probe(modelId);
			} catch (error) {
				result = { available: false, reason: `probe error: ${String(error)}` };
			}
			if (result.policyBlocked) {
				// Stop probing entirely on a usage-policy block.
				if (!skipped.some((entry) => entry.modelId === modelId)) {
					skipped.push({ modelId, reason: result.reason ?? 'Freebuff usage-policy block' });
				}
				// Mark enough=false by returning early via a flag; use a thrown sentinel.
				throw new Error('FREEBUFF_POLICY_BLOCK');
			}
			if (result.available) {
				selected.push(modelId);
				already.add(modelId);
			} else {
				// Keep one entry per model even across re-probe rounds.
				if (!skipped.some((entry) => entry.modelId === modelId)) {
					skipped.push({ modelId, reason: result.reason ?? 'not available' });
				}
			}
		}
	}
	} catch (error) {
		if (!(error instanceof Error) || error.message !== 'FREEBUFF_POLICY_BLOCK') throw error;
		policyBlocked = true;
	}

	return {
		selected,
		skipped,
		enough: selected.length >= minCount,
		rounds,
		policyBlocked,
	};
}
