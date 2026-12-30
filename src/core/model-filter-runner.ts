// Model-filter runner: turns a list of selected model ids plus a per-model
// filter-prompt runner into a ModelFilterFn usable by runHousingSearchRound.
//
// Each selected model runs the filter prompt on the candidate. The candidate
// passes only when every model agrees (passed && !flagged). Disagreement
// flags the candidate for agent review and blocks drafting until resolved.

import type { HousingSearchCandidate } from './housing-search.ts';
import type { ModelFilterDecision, ModelFilterFn } from './housing-search.ts';

export interface FilterPromptResult {
	passed: boolean;
	flagged: boolean;
	reasons: string[];
}

export type FilterPromptRunner = (
	candidate: HousingSearchCandidate,
	modelId: string,
) => FilterPromptResult;

export interface ModelFilterRunnerOptions {
	models: string[];
	run: FilterPromptRunner;
}

export function createModelFilterRunner(options: ModelFilterRunnerOptions): ModelFilterFn {
	const { models, run } = options;
	return (candidate: HousingSearchCandidate): ModelFilterDecision => {
		const reasons = new Set<string>();
		let passed = true;
		let flagged = false;
		const usedModels: string[] = [];
		for (const modelId of models) {
			let result: FilterPromptResult;
			try {
				result = run(candidate, modelId);
			} catch (error) {
				result = { passed: false, flagged: true, reasons: [`probe error: ${String(error)}`] };
			}
			usedModels.push(modelId);
			if (!result.passed) passed = false;
			if (result.flagged) flagged = true;
			for (const r of result.reasons) reasons.add(r);
		}
		return {
			passed: usedModels.length > 0 && passed && !flagged,
			flagged,
			reasons: [...reasons],
			models: usedModels,
		};
	};
}
