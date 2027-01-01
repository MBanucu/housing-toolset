// Live model-filter step: evaluate the new Karlsruhe candidates with the
// dynamically selected Freebuff models. Each model gets a private work
// directory containing AGENTS.md (the task, criteria and output schema); the
// housing offer text is sent directly as the prompt. Each model writes
// output.json. A candidate passes only when both selected models pass it
// without flags; otherwise it is flagged for manual/agent review.

import type { HousingSearchCriteria } from './housing-search.ts';
import { FreebuffLiveSession, type LiveSessionBackend } from './freebuff-live-session.ts';

export interface FilterStructuredFields {
	listingOfferType?: string | null;
	listingLocation?: string | null;
	listingRooms?: number | null;
	listingWgSize?: number | null;
	listingColdRentEur?: number | null;
	listingOperatingCostsEur?: number | null;
	listingHeatingCostsEur?: number | null;
	listingOtherCostsEur?: number | null;
	listingWarmRentEur?: number | null;
	listingDepositEur?: number | null;
	listingHandoverFeeEur?: number | null;
	listingAvailableUntil?: string | null;
	listingPosterName?: string | null;
	listingPosterType?: string | null;
	listingContactRequiresLogin?: boolean | null;
}

export interface FilterCandidate extends FilterStructuredFields {
	listingId: string;
	platform: string;
	url: string;
	title: string;
	cardRentEur: number | null;
	cardSizeSqm: number | null;
	cardCity: string | null;
	listingTitle: string | null;
	listingDescription: string | null;
	listingAvailableFrom?: string | null;
	listingSizeSqm?: number | null;
}

export interface FilterModel {
	key: string;
	name: string;
}

export interface ModelFilterDecision {
	listingId: string;
	passed: boolean;
	flagged: boolean;
	flags: string[];
	questions: string[];
	extracted?: Record<string, unknown>;
}

export interface ModelFilterRunResult {
	model: FilterModel;
	ok: boolean;
	error?: string;
	/** True when Freebuff refused the prompt as usage-policy/scripted use. */
	policyBlocked?: boolean;
	decisions: ModelFilterDecision[];
}

export interface MergedFilterDecision {
	listingId: string;
	passed: boolean;
	flagged: boolean;
	flags: string[];
	questions: string[];
	models: string[];
}

/** File name read from the session work directory by the filter model. */
export const FILTER_AGENTS_FILE = 'AGENTS.md';

function singleLine(value: string | null | undefined): string {
	return String(value ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * The filter-model task lives in AGENTS.md in the session work directory.
 * Criteria come from the configured Karlsruhe search so task and config stay
 * in sync. The offer text itself is sent as the prompt.
 */
export function buildFilterAgentsMarkdown(criteria: HousingSearchCriteria): string {
	const coldCap = criteria.maxBruttokaltEur.toFixed(2);
	const excluded = criteria.excludedTerms?.length
		? `\nConfigured card prefilter terms (already applied to card data; if one appears in the full text, inspect it, but do not reject student wording solely for that reason; apply the student context below): ${criteria.excludedTerms.join(', ')}.`
		: '';
	return `# Housing offer filter task

You are a read-only housing-listing checker. Do not edit AGENTS.md or any existing file; the only file you create is output.json. Do not contact anyone.

The housing offer input to analyze is in the user prompt. It starts with a generatedAt timestamp and contains one or more Karlsruhe housing candidates; each candidate includes listingId, platform, url, card fields, structured parser fields (offer type, location, size, rooms, WG size, cold rent, operating/heating/other costs, warm rent, deposit, handover fee, availability, poster info, contact-login flag) and the full listing description. Read the full description as well as the structured fields: landlords often put deposit, term, notice period, rent split, furniture/handover costs and restrictions only in the text. Use values from the text when a structured field is unknown. Missing information must not become a disqualifying flag and must not make an offer fail: put every missing or unclear fact into questions as a short, specific question for the next landlord request (for example rent split, deposit, handover fee, exact size, contract term, notice period, availability, heating). Only explicit facts stated in the listing that break a rule belong in flags; flags alone set passed=false and flagged=true. For each candidate, check the listing text, structured fields and card data against these rules:
- City must be Stadtkreis Karlsruhe (city of Karlsruhe). Surrounding towns such as Pfinztal, Ettlingen, Rheinstetten, Stutensee are not allowed. Flag only a clearly stated outside or non-Karlsruhe location; if the location is missing or unclear, ask a question instead.
- Room/flat size must be at most ${criteria.maxSizeSqm} m². Flag an explicitly stated larger size; if size is unknown, ask a question instead.
- Rent: bruttokalt (cold rent + cold operating costs excluding heating) must be at most ${coldCap} EUR; warm rent should be at most about 611 EUR. Flag an explicit known amount over the cap; if the rent split or heating is unknown or ambiguous, ask a question instead.
- Student wording: Michael is enrolled at FernUniversität in Hagen (part-time B.Sc. Mathematik) and his studies start in April 2027. Do not reject or flag a student-oriented offer solely because it is addressed to students or is a student WG. Judge student requirements for compatibility with his FernUniversität enrollment and April 2027 start; flag only a real explicit incompatibility (for example, mandatory enrollment at another university such as KIT, required full-time in-person study, or formal student-only eligibility Michael cannot meet). If it is unclear whether his enrollment is accepted, ask a question.
- Reject or flag explicit age-restricted, gender-restricted, employment-only offers, minimum contract terms, fixed end dates, "Wohnen auf Zeit", "Zwischenmiete", and subleases/precarious offers. If term, notice period or minimum term is simply not stated, ask a question; do not flag missing information.
- Flag explicit mandatory hidden costs or restrictions that exclude Michael (single person receiving Grundsicherung). Optional or unclear costs and missing deposit details go into questions.${excluded}

The user prompt contains exactly one housing offer, a generatedAt timestamp, a leaseId and a sessionEpoch. Write valid JSON ONLY to output.json in the current working directory with this exact shape:
{
  "results": [
    {
      "listingId": "<id>",
      "leaseId": "<leaseId copied unchanged from the prompt>",
      "sessionEpoch": <sessionEpoch integer copied unchanged from the prompt>,
      "passed": true or false,
      "flagged": true or false,
      "flags": ["only explicit disqualifying facts; empty when none"],
      "questions": ["short question to ask the landlord; one per missing fact; empty when none"],
      "extracted": {
        "city": "<text or unknown>",
        "size_sqm": number or null,
        "rent_warm_eur": number or null,
        "rent_cold_eur": number or null,
        "operating_costs_eur": number or null,
        "deposit_eur": number or null,
        "handover_fee_eur": number or null,
        "available_from": "<text or unknown>",
        "available_until": "<text or unknown>",
        "term": "<text or unknown>",
        "restrictions": ["..."]
      }
    }
  ]
}
Set passed=false and flagged=true only when flags is non-empty (explicit disqualifying facts). Missing information belongs in questions and must leave passed=true and flagged=false when there is no explicit disqualifier. Copy leaseId and sessionEpoch unchanged from the prompt; a result with a missing or different leaseId or sessionEpoch is rejected. The single listingId from the prompt must appear once. After writing output.json, reply with a one-line confirmation.`;
}

function filterValue(value: string | number | boolean | null | undefined): string {
	if (value === null || value === undefined) return 'unknown';
	if (typeof value === 'boolean') return value ? 'true' : 'false';
	return singleLine(String(value)) || 'unknown';
}

/**
 * Build the prompt containing the actual housing offer text to analyze. The
 * prompt is flattened to a single line because the TUI input is submitted via
 * tmux; descriptions keep all their words, only line breaks collapse.
 * generatedAt makes each run/model prompt distinct and is supplied by the
 * caller when a deterministic value is needed (tests).
 */
export function buildHousingFilterPrompt(
	candidates: FilterCandidate[],
	options: { generatedAt?: string; leaseId?: string; sessionEpoch?: number } = {},
): string {
	const generatedAt = options.generatedAt ?? new Date().toISOString();
	const fence = [
		...(options.leaseId !== undefined ? [`leaseId: ${options.leaseId}`] : []),
		...(options.sessionEpoch !== undefined ? [`sessionEpoch: ${options.sessionEpoch}`] : []),
	];
	const blocks = candidates.map((candidate, index) => {
		const fields = [
			`Candidate ${index + 1}`,
			`listingId: ${candidate.listingId}`,
			`platform: ${candidate.platform}`,
			`url: ${candidate.url}`,
			`cardTitle: ${singleLine(candidate.title) || 'unknown'}`,
			`cardRentEur: ${filterValue(candidate.cardRentEur)}`,
			`cardSizeSqm: ${filterValue(candidate.cardSizeSqm)}`,
			`cardCity: ${filterValue(candidate.cardCity)}`,
			`listingTitle: ${singleLine(candidate.listingTitle) || 'unknown'}`,
			`listingOfferType: ${filterValue(candidate.listingOfferType)}`,
			`listingLocation: ${filterValue(candidate.listingLocation)}`,
			`listingSizeSqm: ${filterValue(candidate.listingSizeSqm)}`,
			`listingRooms: ${filterValue(candidate.listingRooms)}`,
			`listingWgSize: ${filterValue(candidate.listingWgSize)}`,
			`listingColdRentEur: ${filterValue(candidate.listingColdRentEur)}`,
			`listingOperatingCostsEur: ${filterValue(candidate.listingOperatingCostsEur)}`,
			`listingHeatingCostsEur: ${filterValue(candidate.listingHeatingCostsEur)}`,
			`listingOtherCostsEur: ${filterValue(candidate.listingOtherCostsEur)}`,
			`listingWarmRentEur: ${filterValue(candidate.listingWarmRentEur)}`,
			`listingDepositEur: ${filterValue(candidate.listingDepositEur)}`,
			`listingHandoverFeeEur: ${filterValue(candidate.listingHandoverFeeEur)}`,
			`listingAvailableFrom: ${filterValue(candidate.listingAvailableFrom)}`,
			`listingAvailableUntil: ${filterValue(candidate.listingAvailableUntil)}`,
			`listingPosterName: ${filterValue(candidate.listingPosterName)}`,
			`listingPosterType: ${filterValue(candidate.listingPosterType)}`,
			`listingContactRequiresLogin: ${filterValue(candidate.listingContactRequiresLogin)}`,
			`listingDescription: ${singleLine(candidate.listingDescription) || '(none)'}`,
		];
		return fields.join('; ');
	});
	const header = [`generatedAt: ${generatedAt}`, ...fence].join('; ');
	return `Analyze this housing offer input (${header}) according to ${FILTER_AGENTS_FILE} in the current working directory. Write output.json and then confirm. ${blocks.join(' || ')}`;
}

export interface FilterResultFence {
	leaseId: string;
	sessionEpoch: number;
}

function parseDecision(raw: unknown, expectedId: string, fence?: FilterResultFence): ModelFilterDecision {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		throw new Error(`filter output for ${expectedId} is not an object`);
	}
	const value = raw as Record<string, unknown>;
	if (value.listingId !== expectedId) {
		throw new Error(`filter output listingId mismatch: expected ${expectedId}, got ${String(value.listingId)}`);
	}
	if (fence) {
		if (value.leaseId !== fence.leaseId) {
			throw new Error(`filter output leaseId mismatch: expected ${fence.leaseId}, got ${String(value.leaseId)}`);
		}
		if (value.sessionEpoch !== fence.sessionEpoch) {
			throw new Error(`filter output sessionEpoch mismatch: expected ${fence.sessionEpoch}, got ${String(value.sessionEpoch)}`);
		}
	}
	if (typeof value.passed !== 'boolean' || typeof value.flagged !== 'boolean') {
		throw new Error(`filter output for ${expectedId} lacks boolean passed/flagged`);
	}
	if (!Array.isArray(value.flags) || value.flags.some((flag) => typeof flag !== 'string')) {
		throw new Error(`filter output for ${expectedId} has invalid flags`);
	}
	if (!Array.isArray(value.questions) || value.questions.some((question) => typeof question !== 'string')) {
		throw new Error(`filter output for ${expectedId} has invalid questions`);
	}
	const flags = (value.flags as string[]).map((flag) => flag.trim()).filter(Boolean);
	const questions = (value.questions as string[]).map((question) => question.trim()).filter(Boolean);
	const passed = value.passed === true && value.flagged === false && flags.length === 0;
	const decision: ModelFilterDecision = {
		listingId: expectedId,
		passed,
		flagged: !passed,
		flags,
		questions,
	};
	if (value.extracted && typeof value.extracted === 'object' && !Array.isArray(value.extracted)) {
		decision.extracted = value.extracted as Record<string, unknown>;
	}
	return decision;
}

export function parseHousingFilterOutput(
	raw: string,
	expectedIds: readonly string[],
	fence?: FilterResultFence,
): ModelFilterDecision[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		throw new Error(`filter output.json is not valid JSON: ${String(error)}`);
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new Error('filter output.json must be an object');
	}
	const results = (parsed as Record<string, unknown>).results;
	if (!Array.isArray(results)) throw new Error('filter output.json has no results array');
	if (results.length !== expectedIds.length) {
		throw new Error(`filter output has ${results.length} results, expected ${expectedIds.length}`);
	}
	const expected = new Set(expectedIds);
	const seen = new Set<string>();
	const decisions: ModelFilterDecision[] = [];
	for (const entry of results) {
		const id = entry && typeof entry === 'object' && !Array.isArray(entry)
			? (entry as Record<string, unknown>).listingId
			: undefined;
		if (typeof id !== 'string' || !expected.has(id)) {
			throw new Error(`filter output has unexpected listingId: ${String(id)}`);
		}
		if (seen.has(id)) throw new Error(`filter output repeats listingId: ${id}`);
		seen.add(id);
		decisions.push(parseDecision(entry, id, fence));
	}
	for (const id of expectedIds) {
		if (!seen.has(id)) throw new Error(`filter output is missing listingId: ${id}`);
	}
	return decisions;
}

export interface PerOfferDecisionEntry {
	model: string;
	decision: ModelFilterDecision;
}

/**
 * Merge decisions aggregated per offer (from the durable offer queue). An
 * offer is complete only when it has at least `minModels` decisions from
 * distinct model keys; each decision must already be bound to the offer's
 * listingId by the parser fence. Every model of a complete offer must pass.
 */
export function mergePerOfferDecisions(
	expectedIds: readonly string[],
	byOffer: ReadonlyMap<string, readonly PerOfferDecisionEntry[]>,
	minModels = 2,
): { enough: boolean; decisions: MergedFilterDecision[] } {
	const decisions: MergedFilterDecision[] = expectedIds.map((listingId) => {
		const entries: PerOfferDecisionEntry[] = [];
		const seenModels = new Set<string>();
		for (const entry of byOffer.get(listingId) ?? []) {
			if (seenModels.has(entry.model)) continue;
			if (entry.decision.listingId !== listingId) continue;
			seenModels.add(entry.model);
			entries.push(entry);
		}
		const flags: string[] = [];
		const questions: string[] = [];
		const models: string[] = [];
		for (const entry of entries) {
			models.push(entry.model);
			for (const flag of entry.decision.flags) {
				if (!flags.includes(flag)) flags.push(flag);
			}
			for (const question of entry.decision.questions) {
				if (!questions.includes(question)) questions.push(question);
			}
		}
		const complete = entries.length >= minModels;
		const allPass = complete && entries.every((entry) =>
			entry.decision.passed === true &&
			entry.decision.flagged === false &&
			entry.decision.flags.length === 0,
		);
		if (!complete) flags.unshift(`model filter incomplete: ${entries.length}/${minModels} models decided`);
		if (complete && !allPass && flags.length === 0) flags.push('at least one model did not pass the listing');
		return {
			listingId,
			passed: allPass,
			flagged: !allPass,
			flags: [...new Set(flags)],
			questions: [...new Set(questions)],
			models,
		};
	});
	return {
		enough: expectedIds.length > 0 && decisions.every((decision) => decision.models.length >= minModels),
		decisions,
	};
}

/** Merge per-model decisions. Every expected candidate must pass both models. */
export function mergeModelFilterDecisions(
	expectedIds: readonly string[],
	perModel: readonly ModelFilterRunResult[],
	minModels = 2,
): { enough: boolean; decisions: MergedFilterDecision[] } {
	const goodModels = perModel.filter((run) => run.ok);
	const enough = goodModels.length >= minModels;
	const decisions: MergedFilterDecision[] = expectedIds.map((listingId) => {
		const entries = goodModels.map((run) => ({
			model: run.model.key,
			decision: run.decisions.find((item) => item.listingId === listingId) ?? null,
		}));
		const flags: string[] = [];
		const questions: string[] = [];
		const models: string[] = [];
		for (const entry of entries) {
			if (!entry.decision) continue;
			models.push(entry.model);
			for (const flag of entry.decision.flags) {
				if (!flags.includes(flag)) flags.push(flag);
			}
			for (const question of entry.decision.questions) {
				if (!questions.includes(question)) questions.push(question);
			}
		}
		const complete = enough && entries.every((entry) => entry.decision !== null);
		const allPass = complete && entries.every((entry) =>
			entry.decision?.passed === true &&
			entry.decision?.flagged === false &&
			entry.decision?.flags.length === 0,
		);
		if (!enough) flags.unshift(`model filter incomplete: ${goodModels.length}/${minModels} models succeeded`);
		if (complete && !allPass && flags.length === 0) flags.push('at least one model did not pass the listing');
		return {
			listingId,
			passed: allPass,
			flagged: !allPass,
			flags: [...new Set(flags)],
			questions: [...new Set(questions)],
			models,
		};
	});
	return { enough, decisions };
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(message)), ms);
		promise.then(
			(value) => { clearTimeout(timer); resolve(value); },
			(error) => { clearTimeout(timer); reject(error); },
		);
	});
}

function isPurchaseInUse(event: { type: string; state?: string }): boolean {
	return event.type === 'purchase_in_use' || event.state === 'blocked_purchase_in_use';
}

async function readOutputWithRetry(session: FreebuffLiveSession): Promise<string> {
	for (let attempt = 0; attempt < 10; attempt++) {
		const raw = session.readFile('output.json');
		if (raw) return raw;
		await new Promise((resolve) => setTimeout(resolve, 300));
	}
	throw new Error('filter session did not write output.json');
}

export interface RunLiveFilterOptions {
	candidates: FilterCandidate[];
	criteria: HousingSearchCriteria;
	models: FilterModel[];
	binaryPath?: string;
	baseDir?: string;
	timeoutMs?: number;
	prompt?: string;
	backend?: LiveSessionBackend;
	herdrPath?: string;
}

/**
 * Detect a Freebuff usage-policy refusal in a pane capture and return the
 * refusal text shown to the user (or a generic fallback). The single shared
 * parser for all housing code.
 *
 * The server wording varies between refusals, so the match is loose: it
 * accepts the "Freebuff did not send this message" opening (e.g. "...because
 * it looks like scripted or automated use, which is not allowed by the usage
 * policy. Strikes reset at midnight UTC.") and the "It breaks the usage
 * policy" wording ("... (Scripted or automated use): it counts as strike 1
 * today. Strikes reset at midnight, when your daily hours refill."). It never
 * requires UTC or any fixed reset time and does not assume the reset actually
 * happens.
 */
export function usagePolicyMessage(pane: string | null | undefined): string | null {
	if (!pane) return null;
	const normalized = pane.replace(/\s+/g, ' ').trim();
	if (!/usage policy|scripted or automated use/i.test(normalized)) return null;
	const opener = /It breaks the usage policy/i.exec(normalized) ?? /Freebuff did not send this message/i.exec(normalized);
	if (!opener) return 'Freebuff refused the prompt as a usage-policy violation';
	const tail = normalized.slice(opener.index);
	// End after the first sentence, extended through a "strikes reset ..." sentence when present.
	let end = tail.search(/\.(?:\s|$)/);
	end = end >= 0 ? end + 1 : tail.length;
	const reset = /strikes? reset[^.]*\./i.exec(tail);
	if (reset && reset.index + reset[0].length > end) end = reset.index + reset[0].length;
	return tail.slice(0, end).slice(0, 320);
}

export async function runLiveModelFilterBatch(
	options: RunLiveFilterOptions,
): Promise<ModelFilterRunResult[]> {
	const expectedIds = options.candidates.map((candidate) => candidate.listingId);
	const agents = buildFilterAgentsMarkdown(options.criteria);
	const results: ModelFilterRunResult[] = [];
	for (const model of options.models) {
		const generatedAt = new Date().toISOString();
		const prompt = options.prompt
			? `${options.prompt} generatedAt: ${generatedAt}.`
			: buildHousingFilterPrompt(options.candidates, { generatedAt });
		let session: FreebuffLiveSession | null = null;
		try {
			session = await FreebuffLiveSession.launch({
				modelId: model.key,
				modelArg: model.name,
				baseDir: options.baseDir,
				binaryPath: options.binaryPath,
				backend: options.backend,
				herdrPath: options.herdrPath,
				initialFiles: {
					[FILTER_AGENTS_FILE]: agents,
				},
				keepWorkDir: false,
			});
			const events = session.readEvents()[Symbol.asyncIterator]();
			let promptSent = false;
			const outcome = await withTimeout((async () => {
				while (true) {
					const next = await events.next();
					if (next.done) throw new Error('lifecycle stream ended before turn_completed');
					const event = next.value;
					if (isPurchaseInUse(event)) {
						await session!.dismissTakeover();
						throw new Error('purchase_in_use while running filter');
					}
					if (!promptSent) {
						if (event.type === 'session_ready') {
							await session!.sendPrompt(prompt);
							promptSent = true;
						}
						continue;
					}
					if (event.type === 'turn_completed' || event.type === 'turn_finished') {
						if (event.outcome && event.outcome !== 'done') {
							throw new Error(`filter turn ended with outcome ${event.outcome}`);
						}
						return event;
					}
				}
			})(), options.timeoutMs ?? 240_000, `filter session timed out (${model.name})`);
			void outcome;
			const raw = await readOutputWithRetry(session);
			const decisions = parseHousingFilterOutput(raw, expectedIds);
			results.push({ model, ok: true, decisions });
		} catch (error) {
			const policyMessage = session ? usagePolicyMessage(session.capturePane()) : null;
			const base = String(error instanceof Error ? error.message : error);
			results.push({
				model,
				ok: false,
				error: policyMessage ? `Freebuff usage-policy block: ${policyMessage}` : base,
				policyBlocked: Boolean(policyMessage),
				decisions: [],
			});
			if (policyMessage) break;
		} finally {
			if (session) {
				try { await session.close(); } catch {}
			}
		}
	}
	return results;
}
