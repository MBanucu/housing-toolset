// Live model-filter step: evaluate the new Karlsruhe candidates with the
// dynamically selected Freebuff models. Each model gets a private work
// directory containing AGENTS.md (the task, criteria and output schema); the
// housing offer text is sent directly as the prompt. Each model writes
// output.json. A candidate passes only when both selected models pass it
// without flags; otherwise it is flagged for manual/agent review.

import type { HousingSearchCriteria } from './housing-search.ts';
import { FreebuffLiveSession } from './freebuff-live-session.ts';

export interface FilterCandidate {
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
	reasons: string[];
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
	reasons: string[];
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
		? `\nConfigured card prefilter terms (already applied to card data, still check the full text): ${criteria.excludedTerms.join(', ')}.`
		: '';
	return `# Housing offer filter task

You are a read-only housing-listing checker. Do not edit AGENTS.md or any existing file; the only file you create is output.json. Do not contact anyone.

The housing offer text to analyze is in the user prompt. It contains one or more Karlsruhe housing candidates; each candidate includes listingId, platform, url, card title, card rent, card size, card city, listing title, listing availability/size and the full listing description. For each candidate, check the listing text and card data against these rules:
- City must be Stadtkreis Karlsruhe (city of Karlsruhe). Surrounding towns such as Pfinztal, Ettlingen, Rheinstetten, Stutensee are not allowed.
- Room/flat size must be at most ${criteria.maxSizeSqm} m², or flag unknown.
- Rent: bruttokalt (cold rent + cold operating costs excluding heating) must be at most ${coldCap} EUR; warm rent should be at most about 611 EUR. Flag unknown or ambiguous rent splits for agent review.
- Reject or flag student-only, age-restricted, gender-restricted, employment-only offers, minimum contract terms, fixed end dates, "Wohnen auf Zeit", "Zwischenmiete", and subleases/precarious offers.
- Look for hidden costs, deposit issues, and any restriction that excludes Michael (single person receiving Grundsicherung).${excluded}

Write valid JSON ONLY to output.json in the current working directory with this exact shape:
{
  "results": [
    {
      "listingId": "<id>",
      "passed": true or false,
      "flagged": true or false,
      "reasons": ["short reason", ...],
      "extracted": {
        "city": "<text or unknown>",
        "size_sqm": number or null,
        "rent_warm_eur": number or null,
        "rent_cold_eur": number or null,
        "operating_costs_eur": number or null,
        "term": "<text or unknown>",
        "restrictions": ["..."]
      }
    }
  ]
}
Set passed=false and flagged=true whenever a rule fails, information is ambiguous, or the offer is restricted. Every candidate listingId from the prompt must appear once. After writing output.json, reply with a one-line confirmation.`;
}

/**
 * Build the prompt containing the actual housing offer text to analyze. The
 * prompt is flattened to a single line because the TUI input is submitted via
 * tmux; descriptions keep all their words, only line breaks collapse.
 */
export function buildHousingFilterPrompt(candidates: FilterCandidate[]): string {
	const blocks = candidates.map((candidate, index) => {
		const fields = [
			`Candidate ${index + 1}`,
			`listingId: ${candidate.listingId}`,
			`platform: ${candidate.platform}`,
			`url: ${candidate.url}`,
			`cardTitle: ${singleLine(candidate.title) || 'unknown'}`,
			`cardRentEur: ${candidate.cardRentEur ?? 'unknown'}`,
			`cardSizeSqm: ${candidate.cardSizeSqm ?? 'unknown'}`,
			`cardCity: ${candidate.cardCity ?? 'unknown'}`,
			`listingTitle: ${singleLine(candidate.listingTitle) || 'unknown'}`,
			`listingSizeSqm: ${candidate.listingSizeSqm ?? 'unknown'}`,
			`listingAvailableFrom: ${candidate.listingAvailableFrom ?? 'unknown'}`,
			`listingDescription: ${singleLine(candidate.listingDescription) || '(none)'}`,
		];
		return fields.join('; ');
	});
	return `Analyze this housing offer text according to ${FILTER_AGENTS_FILE} in the current working directory. Write output.json and then confirm. ${blocks.join(' || ')}`;
}

function parseDecision(raw: unknown, expectedId: string): ModelFilterDecision {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		throw new Error(`filter output for ${expectedId} is not an object`);
	}
	const value = raw as Record<string, unknown>;
	if (value.listingId !== expectedId) {
		throw new Error(`filter output listingId mismatch: expected ${expectedId}, got ${String(value.listingId)}`);
	}
	if (typeof value.passed !== 'boolean' || typeof value.flagged !== 'boolean') {
		throw new Error(`filter output for ${expectedId} lacks boolean passed/flagged`);
	}
	if (!Array.isArray(value.reasons) || value.reasons.some((reason) => typeof reason !== 'string')) {
		throw new Error(`filter output for ${expectedId} has invalid reasons`);
	}
	const decision: ModelFilterDecision = {
		listingId: expectedId,
		passed: value.passed,
		flagged: value.flagged,
		reasons: value.reasons as string[],
	};
	if (value.extracted && typeof value.extracted === 'object' && !Array.isArray(value.extracted)) {
		decision.extracted = value.extracted as Record<string, unknown>;
	}
	return decision;
}

export function parseHousingFilterOutput(raw: string, expectedIds: readonly string[]): ModelFilterDecision[] {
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
		decisions.push(parseDecision(entry, id));
	}
	for (const id of expectedIds) {
		if (!seen.has(id)) throw new Error(`filter output is missing listingId: ${id}`);
	}
	return decisions;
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
		const reasons: string[] = [];
		const models: string[] = [];
		for (const entry of entries) {
			if (!entry.decision) continue;
			models.push(entry.model);
			for (const reason of entry.decision.reasons) {
				if (!reasons.includes(reason)) reasons.push(reason);
			}
		}
		const complete = enough && entries.every((entry) => entry.decision !== null);
		const allPass = complete && entries.every((entry) =>
			entry.decision?.passed === true && entry.decision?.flagged === false,
		);
		if (!enough) reasons.unshift(`model filter incomplete: ${goodModels.length}/${minModels} models succeeded`);
		if (complete && !allPass && reasons.length === 0) reasons.push('at least one model did not pass the listing');
		return {
			listingId,
			passed: allPass,
			flagged: !allPass,
			reasons: [...new Set(reasons)],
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
}

function usagePolicyMessage(pane: string): string | null {
	const normalized = pane.replace(/\s+/g, ' ');
	if (!/usage policy|scripted or automated use/i.test(normalized)) return null;
	const match = normalized.match(/Freebuff did not send this message.*?(?:strikes reset at midnight[^.]*\.|$)/i);
	return (match?.[0] ?? 'Freebuff refused the prompt as a usage-policy violation').slice(0, 320);
}

export async function runLiveModelFilterBatch(
	options: RunLiveFilterOptions,
): Promise<ModelFilterRunResult[]> {
	const expectedIds = options.candidates.map((candidate) => candidate.listingId);
	const agents = buildFilterAgentsMarkdown(options.criteria);
	const prompt = options.prompt ?? buildHousingFilterPrompt(options.candidates);
	const results: ModelFilterRunResult[] = [];
	for (const model of options.models) {
		let session: FreebuffLiveSession | null = null;
		try {
			session = await FreebuffLiveSession.launch({
				modelId: model.key,
				modelArg: model.name,
				baseDir: options.baseDir,
				binaryPath: options.binaryPath,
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
