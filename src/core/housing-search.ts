import type { HousingLedger } from './ledger.ts';

export type HousingSearchCandidate = {
	platform: string;
	listingId: string;
	listingUrl: string;
	title: string;
	city: string;
	locationText: string | null;
	sizeSqm: number | null;
	bruttokaltEur: number | null;
	offerType: string | null;
	recipientName: string;
	restricted: boolean;
};

export type HousingSearchCriteria = {
	maxSizeSqm: number;
	maxBruttokaltEur: number;
	allowedCities: readonly string[];
	excludedTerms: readonly string[];
};

export type FilterDecision = {
	accepted: boolean;
	reasons: string[];
};

export type DeduplicationKey = string;

export function candidateKey(candidate: HousingSearchCandidate): DeduplicationKey {
	return `${candidate.platform}:${candidate.listingId}`;
}

export function filterCandidate(
	candidate: HousingSearchCandidate,
	criteria: HousingSearchCriteria
): FilterDecision {
	const reasons: string[] = [];

	if (!criteria.allowedCities.includes(candidate.city)) {
		reasons.push('city_not_allowed');
	}
	if (candidate.sizeSqm === null) {
		reasons.push('size_unknown');
	} else if (candidate.sizeSqm > criteria.maxSizeSqm) {
		reasons.push('size_too_large');
	}
	if (candidate.bruttokaltEur === null) {
		reasons.push('rent_unknown');
	} else if (candidate.bruttokaltEur > criteria.maxBruttokaltEur) {
		reasons.push('rent_too_high');
	}
	if (candidate.restricted) {
		reasons.push('restricted_offer');
	}
	const haystack = `${candidate.title} ${candidate.locationText ?? ''}`.toLowerCase();
	for (const term of criteria.excludedTerms) {
		if (haystack.includes(term.toLowerCase())) {
			reasons.push(`excluded_term:${term}`);
		}
	}

	return { accepted: reasons.length === 0, reasons };
}

export function filterSearchCandidates(
	candidates: HousingSearchCandidate[],
	criteria: HousingSearchCriteria
): { accepted: HousingSearchCandidate[]; rejected: Array<{ candidate: HousingSearchCandidate; reasons: string[] }> } {
	const accepted: HousingSearchCandidate[] = [];
	const rejected: Array<{ candidate: HousingSearchCandidate; reasons: string[] }> = [];
	for (const candidate of candidates) {
		const decision = filterCandidate(candidate, criteria);
		if (decision.accepted) accepted.push(candidate);
		else rejected.push({ candidate, reasons: decision.reasons });
	}
	return { accepted, rejected };
}

export function deduplicateCandidates(
	candidates: HousingSearchCandidate[],
	existingKeys: ReadonlySet<DeduplicationKey>
): HousingSearchCandidate[] {
	return candidates.filter((candidate) => !existingKeys.has(candidateKey(candidate)));
}

export type ModelFilterDecision = {
	passed: boolean;
	flagged: boolean;
	reasons: string[];
	models: string[];
};

export type ModelFilterFn = (candidate: HousingSearchCandidate) => ModelFilterDecision;

export type PreparedDraft = {
	candidate: HousingSearchCandidate;
	requestId: string;
};

export type PollCreator = (draft: PreparedDraft) => string;

export function prepareDrafts(
	candidates: HousingSearchCandidate[],
	ledger: HousingLedger,
	buildMessage: (candidate: HousingSearchCandidate) => string,
	actor: string
): PreparedDraft[] {
	const drafts: PreparedDraft[] = [];
	for (const candidate of candidates) {
		const result = ledger.prepare(
			{
				platform: candidate.platform,
				listingUrl: candidate.listingUrl,
				listingId: candidate.listingId,
				recipientName: candidate.recipientName,
				purpose: 'mietangebot',
				messageText: buildMessage(candidate)
			},
			{ actor }
		);
		drafts.push({ candidate, requestId: result.request.id });
	}
	return drafts;
}

export function createPollsForDrafts(drafts: PreparedDraft[], createPoll: PollCreator): string[] {
	return drafts.map((draft) => createPoll(draft));
}

export type SearchRoundResult = {
	accepted: HousingSearchCandidate[];
	rejected: Array<{ candidate: HousingSearchCandidate; reasons: string[] }>;
	newCandidates: HousingSearchCandidate[];
	modelPassed: HousingSearchCandidate[];
	modelFlagged: Array<{ candidate: HousingSearchCandidate; decision: ModelFilterDecision }>;
	drafts: PreparedDraft[];
	pollIds: string[];
};

export function runHousingSearchRound(options: {
	candidates: HousingSearchCandidate[];
	criteria: HousingSearchCriteria;
	existingKeys: ReadonlySet<DeduplicationKey>;
	ledger: HousingLedger;
	buildMessage: (candidate: HousingSearchCandidate) => string;
	actor: string;
	createPoll: PollCreator;
	modelFilter: ModelFilterFn;
}): SearchRoundResult {
	if (!options.modelFilter) {
		throw new Error('modelFilter is required: every offer must pass the simple-model text check before a draft is created');
	}
	const filtered = filterSearchCandidates(options.candidates, options.criteria);
	const newCandidates = deduplicateCandidates(filtered.accepted, options.existingKeys);

	// Required model-filter step: every offer must pass a simple-model text check
	// before a draft is created. Disagreement between models flags the candidate
	// for agent review and blocks drafting until resolved.
	const modelPassed: HousingSearchCandidate[] = [];
	const modelFlagged: Array<{ candidate: HousingSearchCandidate; decision: ModelFilterDecision }> = [];
	for (const candidate of newCandidates) {
		const decision = options.modelFilter(candidate);
		const distinctModels = new Set(decision.models);
		if (decision.passed && !decision.flagged && distinctModels.size >= 2) {
			modelPassed.push(candidate);
		} else {
			if (distinctModels.size < 2) {
				decision.reasons = [...decision.reasons, 'insufficient_models'];
				decision.passed = false;
			}
			modelFlagged.push({ candidate, decision });
		}
	}

	const drafts = prepareDrafts(modelPassed, options.ledger, options.buildMessage, options.actor);
	const pollIds = createPollsForDrafts(drafts, options.createPoll);
	return {
		accepted: filtered.accepted,
		rejected: filtered.rejected,
		newCandidates,
		modelPassed,
		modelFlagged,
		drafts,
		pollIds
	};
}
