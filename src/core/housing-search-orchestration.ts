// Search orchestration for the housing auto search.
//
// Fetches listing search pages (WG-Gesucht via HTTP; Kleinanzeigen via an
// injectable fetcher), maps the platform search cards to HousingSearchCandidate,
// applies the Karlsruhe hard filter and deduplication, and returns the new
// candidates that still need the model-filter step.

import type { HousingSearchCandidate, HousingSearchCriteria } from './housing-search.ts';
import { filterSearchCandidates, deduplicateCandidates, type DeduplicationKey } from './housing-search.ts';
import { fetchSearchPage } from '../platforms/wg-gesucht/http.ts';
import type { SearchCard } from '../platforms/wg-gesucht/types.ts';
import type { SearchCard as KleinSearchCard } from '../platforms/kleinanzeigen/types.ts';

export interface SearchFetcher {
	fetchWgGesucht(url: string): Promise<SearchCard[]>;
	fetchKleinanzeigen(url: string): Promise<KleinSearchCard[]>;
}

export const defaultSearchFetcher: SearchFetcher = {
	async fetchWgGesucht(url: string): Promise<SearchCard[]> {
		const result = await fetchSearchPage(url);
		if (result.type !== 'search') throw new Error(`wg-gesucht search failed: ${result.type}`);
		return result.page.cards;
	},
	async fetchKleinanzeigen(_url: string): Promise<KleinSearchCard[]> {
		// No HTTP fetcher for Kleinanzeigen in this repo; callers must inject
		// one (typically via the browser worker). Return empty by default.
		return [];
	},
};

export interface SearchSource {
	platform: 'wg-gesucht' | 'kleinanzeigen';
	url: string;
}

export interface OrchestrationResult {
	accepted: HousingSearchCandidate[];
	rejected: Array<{ candidate: HousingSearchCandidate; reasons: string[] }>;
	newCandidates: HousingSearchCandidate[];
}

function wgCardToCandidate(card: SearchCard): HousingSearchCandidate {
	const city = card.location?.city ?? (card.inKarlsruheCity ? 'Karlsruhe' : 'unknown');
	return {
		platform: 'wg-gesucht',
		listingId: card.listingId,
		listingUrl: card.url,
		title: card.title ?? '',
		city,
		locationText: card.location?.text ?? null,
		sizeSqm: card.sizeSqm,
		bruttokaltEur: card.rentEur,
		offerType: card.offerType,
		recipientName: card.advertiserName ?? 'unknown',
		restricted: false,
	};
}

function kleinCardToCandidate(card: KleinSearchCard): HousingSearchCandidate {
	const city = card.location?.city ?? 'unknown';
	return {
		platform: 'kleinanzeigen',
		listingId: card.adId,
		listingUrl: card.url,
		title: card.title ?? '',
		city,
		locationText: card.location?.text ?? null,
		sizeSqm: card.sizeSqm,
		bruttokaltEur: card.priceEur,
		offerType: null,
		recipientName: 'unknown',
		restricted: false,
	};
}

export async function fetchSearchCandidates(
	sources: SearchSource[],
	fetcher: SearchFetcher = defaultSearchFetcher,
): Promise<HousingSearchCandidate[]> {
	const out: HousingSearchCandidate[] = [];
	for (const source of sources) {
		if (source.platform === 'wg-gesucht') {
			const cards = await fetcher.fetchWgGesucht(source.url);
			out.push(...cards.map(wgCardToCandidate));
		} else {
			const cards = await fetcher.fetchKleinanzeigen(source.url);
			out.push(...cards.map(kleinCardToCandidate));
		}
	}
	return out;
}

export function runSearchOrchestration(options: {
	candidates: HousingSearchCandidate[];
	criteria: HousingSearchCriteria;
	existingKeys: ReadonlySet<DeduplicationKey>;
}): OrchestrationResult {
	const filtered = filterSearchCandidates(options.candidates, options.criteria);
	const newCandidates = deduplicateCandidates(filtered.accepted, options.existingKeys);
	return {
		accepted: filtered.accepted,
		rejected: filtered.rejected,
		newCandidates,
	};
}
