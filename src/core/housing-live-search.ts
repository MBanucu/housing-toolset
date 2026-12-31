// Live end-to-end housing auto search (Stadtkreis Karlsruhe only).
//
// 1. Fetch configured public search pages (WG-Gesucht + Kleinanzeigen).
// 2. Apply the Karlsruhe hard filter and drop already-known listings.
// 3. Fetch the live Freebuff catalog and dynamically probe non-DeepSeek
//    models for admission (`purchase_in_use` skips a bound model).
// 4. Fetch full listing text for the new candidates.
// 5. Run the model filter live with the selected models; a candidate passes
//    only if every selected model passes it unflagged.
//
// This module never sends messages, signs, or writes to the ledger.

import type { HousingSearchCandidate, HousingSearchCriteria } from './housing-search.ts';
import { filterSearchCandidates, candidateKey } from './housing-search.ts';
import {
	fetchSearchCandidates,
	runSearchOrchestration,
	type SearchFetcher,
	type SearchSource,
} from './housing-search-orchestration.ts';
import {
	KARLSRUHE_HOUSING_CRITERIA,
	KARLSRUHE_SEARCH_SOURCES,
} from './housing-search-config.ts';
import { loadKnownListingKeys } from './known-listings.ts';
import {
	fetchFreebuffModelCatalog,
	type FreebuffCatalogModel,
} from './freebuff-model-catalog.ts';
import {
	autoSelectFilterModels,
	candidateModels,
	type AutoSelectResult,
} from './model-filter-pool.ts';
import { createProbeAdapter } from './model-probe-adapter.ts';
import { createLiveHerdrLauncher, createLiveTmuxLauncher, type LiveSessionBackend } from './freebuff-live-session.ts';
import {
	mergeModelFilterDecisions,
	runLiveModelFilterBatch,
	type FilterCandidate,
	type FilterStructuredFields,
	type FilterModel,
	type MergedFilterDecision,
	type ModelFilterRunResult,
} from './live-model-filter.ts';
import { fetchListingPage } from '../platforms/wg-gesucht/http.ts';
import { parseListingHtml as parseKleinanzeigenListingHtml } from '../platforms/kleinanzeigen/parse.ts';
import { isKleinanzeigenHost } from '../platforms/kleinanzeigen/url.ts';

export interface LiveAutoSearchOptions {
	sources?: readonly SearchSource[];
	criteria?: HousingSearchCriteria;
	fetcher?: SearchFetcher;
	knownKeys?: ReadonlySet<string>;
	binaryPath?: string;
	minModels?: number;
	probeTimeoutMs?: number;
	filterTimeoutMs?: number;
	backend?: LiveSessionBackend;
	herdrPath?: string;
}

export interface DetailResult {
	ok: boolean;
	error?: string;
	title?: string | null;
	description?: string | null;
	availableFrom?: string | null;
	sizeSqm?: number | null;
	structured?: FilterStructuredFields;
	source: 'wg-gesucht' | 'kleinanzeigen';
}

export interface LiveAutoSearchReport {
	sourceResults: Array<{ platform: string; url: string; ok: boolean; cards?: number; error?: string }>;
	accepted: number;
	rejected: Array<{ candidate: HousingSearchCandidate; reasons: string[] }>;
	newCandidates: HousingSearchCandidate[];
	detailResults: Array<{ candidate: HousingSearchCandidate; detail: DetailResult }>;
	catalog: FreebuffCatalogModel[];
	selection: AutoSelectResult;
	filterRuns: ModelFilterRunResult[];
	merge: { enough: boolean; decisions: MergedFilterDecision[] } | null;
}

export async function fetchCandidateDetails(candidate: HousingSearchCandidate): Promise<DetailResult> {
	if (candidate.platform === 'wg-gesucht') {
		const result = await fetchListingPage(candidate.listingUrl, { timeoutMs: 20000 });
		if (result.type !== 'listing') {
			return {
				ok: false,
				source: 'wg-gesucht',
				error: `${result.type}${result.markers?.length ? `: ${result.markers.join(', ')}` : ''}`,
			};
		}
		const listing = result.listing;
		return {
			ok: true,
			source: 'wg-gesucht',
			title: listing.title,
			description: listing.description,
			availableFrom: listing.availableFrom,
			sizeSqm: listing.sizeSqm,
			structured: {
				listingOfferType: listing.offerType ?? null,
				listingLocation: listing.location?.text ?? null,
				listingRooms: null,
				listingWgSize: listing.wgSize ?? null,
				listingColdRentEur: listing.rentEur ?? null,
				listingOperatingCostsEur: listing.sideCostsEur ?? null,
				listingHeatingCostsEur: null,
				listingOtherCostsEur: listing.otherCostsEur ?? null,
				listingWarmRentEur: listing.totalRentEur ?? null,
				listingDepositEur: listing.depositEur ?? null,
				listingHandoverFeeEur: listing.handoverFeeEur ?? null,
				listingAvailableUntil: listing.availableUntil ?? null,
				listingPosterName: listing.posterName ?? null,
				listingPosterType: listing.posterType ?? null,
				listingContactRequiresLogin: listing.contactRequiresLogin ?? null,
			},
		};
	}
	const parsed = new URL(candidate.listingUrl);
	if (!isKleinanzeigenHost(parsed.hostname)) {
		return { ok: false, source: 'kleinanzeigen', error: 'not a Kleinanzeigen host' };
	}
	const response = await fetch(candidate.listingUrl, {
		headers: {
			accept: 'text/html,application/xhtml+xml',
			'user-agent': 'Mozilla/5.0 (compatible; housing-toolset/0.1; public listing check)',
		},
		signal: AbortSignal.timeout(20000),
	});
	if (!response.ok) {
		return { ok: false, source: 'kleinanzeigen', error: `HTTP ${response.status}` };
	}
	const listing = parseKleinanzeigenListingHtml(await response.text());
	if (!listing.description && !listing.title) {
		return { ok: false, source: 'kleinanzeigen', error: 'listing page had no readable title/description' };
	}
	return {
		ok: true,
		source: 'kleinanzeigen',
		title: listing.title,
		description: listing.description,
		availableFrom: listing.availableFrom,
		sizeSqm: listing.sizeSqm,
		structured: {
			listingOfferType: null,
			listingLocation: listing.location?.text ?? null,
			listingRooms: listing.rooms ?? null,
			listingWgSize: null,
			listingColdRentEur: listing.coldRentEur ?? null,
			listingOperatingCostsEur: listing.operatingCostsEur ?? null,
			listingHeatingCostsEur: listing.heatingCostsEur ?? null,
			listingOtherCostsEur: null,
			listingWarmRentEur: listing.warmRentEur ?? null,
			listingDepositEur: listing.depositEur ?? null,
			listingHandoverFeeEur: null,
			listingAvailableUntil: null,
			listingPosterName: listing.posterName ?? null,
			listingPosterType: listing.adType ?? null,
			listingContactRequiresLogin: listing.hasLoginGate ?? null,
		},
	};
	}

export function toFilterCandidate(candidate: HousingSearchCandidate, detail?: DetailResult): FilterCandidate {
	return {
		...detail?.structured,
		listingId: candidate.listingId,
		platform: candidate.platform,
		url: candidate.listingUrl,
		title: candidate.title,
		cardRentEur: candidate.bruttokaltEur,
		cardSizeSqm: candidate.sizeSqm,
		cardCity: candidate.city,
		listingTitle: detail?.title ?? null,
		listingDescription: detail?.description ?? null,
		listingAvailableFrom: detail?.availableFrom ?? null,
		listingSizeSqm: detail?.sizeSqm ?? null,
	};
}

export async function runLiveHousingAutoSearch(
	options: LiveAutoSearchOptions = {},
): Promise<LiveAutoSearchReport> {
	const sources = options.sources ?? KARLSRUHE_SEARCH_SOURCES;
	const criteria = options.criteria ?? KARLSRUHE_HOUSING_CRITERIA;
	const fetcher = options.fetcher;
	const knownKeys = options.knownKeys ?? loadKnownListingKeys();

	const allCandidates: HousingSearchCandidate[] = [];
	const sourceResults: LiveAutoSearchReport['sourceResults'] = [];
	for (const source of sources) {
		try {
			const partial = await fetchSearchCandidates(
				[source],
				fetcher ?? undefined,
			);
			allCandidates.push(...partial);
			sourceResults.push({
				platform: source.platform,
				url: source.url,
				ok: true,
				cards: partial.length,
			});
		} catch (error) {
			sourceResults.push({
				platform: source.platform,
				url: source.url,
				ok: false,
				error: String(error instanceof Error ? error.message : error),
			});
		}
	}

	const orchestration = runSearchOrchestration({
		candidates: allCandidates,
		criteria,
		existingKeys: knownKeys as Set<string>,
	});

	// Catalog-based candidate pool: only currently available models. Locked
	// paid-plan models cannot run a free session, and the three DeepSeek
	// models are removed by candidateModels/autoSelectFilterModels.
	const catalog = await fetchFreebuffModelCatalog();
	const availableModels = catalog.filter((model) => model.available);
	const modelNames = new Map(availableModels.map((model) => [model.key, model.name]));
	const pool = candidateModels(availableModels.map((model) => model.key));
	const launcher = options.backend === 'herdr'
		? createLiveHerdrLauncher({ modelNames, herdrPath: options.herdrPath })
		: createLiveTmuxLauncher({
			modelNames,
			binaryPath: options.binaryPath,
		});
	const probe = createProbeAdapter({
		launcher,
		prompt: 'Reply exactly: PROBE_OK',
		timeoutMs: options.probeTimeoutMs ?? 60000,
	});
	const selection = await autoSelectFilterModels({
		candidates: pool,
		probe,
		minCount: options.minModels ?? 2,
		maxRounds: 2,
		roundDelayMs: 1500,
	});

	if (selection.policyBlocked) {
		// Stop all probing/filtering on a usage-policy block.
		return {
			sourceResults,
			accepted: orchestration.accepted.length,
			rejected: orchestration.rejected,
			newCandidates: orchestration.newCandidates,
			detailResults: [],
			catalog,
			selection,
			filterRuns: [],
			merge: null,
		};
	}

	if (!selection.enough) {
		return {
			sourceResults,
			accepted: orchestration.accepted.length,
			rejected: orchestration.rejected,
			newCandidates: orchestration.newCandidates,
			detailResults: [],
			catalog,
			selection,
			filterRuns: [],
			merge: null,
		};
	}

	const detailResults: LiveAutoSearchReport['detailResults'] = [];
	const filterable: Array<{ candidate: HousingSearchCandidate; detail: DetailResult }> = [];
	for (const candidate of orchestration.newCandidates) {
		let detail: DetailResult;
		try {
			detail = await fetchCandidateDetails(candidate);
		} catch (error) {
			detail = {
				ok: false,
				source: candidate.platform === 'kleinanzeigen' ? 'kleinanzeigen' : 'wg-gesucht',
				error: String(error instanceof Error ? error.message : error),
			};
		}
		detailResults.push({ candidate, detail });
		if (detail.ok) filterable.push({ candidate, detail });
	}

	const filterCandidates = filterable.map(({ candidate, detail }) => toFilterCandidate(candidate, detail));
	const minModels = options.minModels ?? 2;
	const usedModels = [...selection.selected];
	const skipped = [...selection.skipped];
	const filterRuns: ModelFilterRunResult[] = [];
	let remainingPool = pool.filter((key) => !usedModels.includes(key));
	let goodModels = 0;

	const runModels = async (modelKeys: string[]): Promise<void> => {
		const filterModels: FilterModel[] = modelKeys.map((key) => ({
			key,
			name: modelNames.get(key) ?? key,
		}));
		const runs = filterCandidates.length > 0
			? await runLiveModelFilterBatch({
				candidates: filterCandidates,
				criteria,
				models: filterModels,
				binaryPath: options.binaryPath,
				backend: options.backend,
				herdrPath: options.herdrPath,
				timeoutMs: options.filterTimeoutMs ?? 240000,
			})
			: [];
		filterRuns.push(...runs);
		goodModels += runs.filter((run) => run.ok).length;
	};

	await runModels(usedModels);
	// A selected model can still fail at filter time (provider error). Probe a
	// replacement from the remaining available pool instead of leaving the
	// filter incomplete; never rerun the failed model blindly. A Freebuff
	// usage-policy block stops immediately: no retries, no extra prompts.
	for (
		let attempt = 0;
		attempt < 3
			&& goodModels < minModels
			&& remainingPool.length > 0
			&& !filterRuns.some((run) => run.policyBlocked)
		&& !selection.policyBlocked;
		attempt++
	) {
		const extra = await autoSelectFilterModels({
			candidates: remainingPool,
			probe,
			minCount: minModels - goodModels,
			maxRounds: 1,
		});
		if (extra.policyBlocked) {
			selection.skipped.push(...extra.skipped);
			selection.policyBlocked = true;
			break;
		}
		if (extra.selected.length === 0) break;
		usedModels.push(...extra.selected);
		skipped.push(...extra.skipped);
		remainingPool = remainingPool.filter((key) => !extra.selected.includes(key));
		await runModels(extra.selected);
	}
	selection.selected = usedModels;
	selection.skipped = skipped;
	selection.enough = goodModels >= minModels;

	const merge = filterCandidates.length > 0
		? mergeModelFilterDecisions(
			filterCandidates.map((candidate) => candidate.listingId),
			filterRuns,
			minModels,
		)
		: null;

	return {
		sourceResults,
		accepted: orchestration.accepted.length,
		rejected: orchestration.rejected,
		newCandidates: orchestration.newCandidates,
		detailResults,
		catalog,
		selection,
		filterRuns,
		merge,
	};
}

/** Small helper for callers that want only the hard-filter count by key. */
export function summarizeHardFilter(
	candidates: readonly HousingSearchCandidate[],
	criteria: HousingSearchCriteria,
	knownKeys: ReadonlySet<string>,
): { accepted: number; newKeys: string[] } {
	const filtered = filterSearchCandidates([...candidates], criteria);
	return {
		accepted: filtered.accepted.length,
		newKeys: filtered.accepted
			.map((candidate) => candidateKey(candidate))
			.filter((key) => !knownKeys.has(key)),
	};
}
