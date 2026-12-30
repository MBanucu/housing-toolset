// Search orchestration for the housing auto search.
//
// Fetches listing search pages (WG-Gesucht via HTTP; Kleinanzeigen via an
// injectable fetcher), maps the platform search cards to HousingSearchCandidate,
// applies the Karlsruhe hard filter and deduplication, and returns the new
// candidates that still need the model-filter step.

import type { HousingSearchCandidate, HousingSearchCriteria } from './housing-search.ts';
import { candidateKey, filterSearchCandidates, type DeduplicationKey } from './housing-search.ts';
import { fetchSearchPage } from '../platforms/wg-gesucht/http.ts';
import type { SearchCard } from '../platforms/wg-gesucht/types.ts';
import { parseSearchHtml as parseKleinanzeigenSearchHtml } from '../platforms/kleinanzeigen/parse.ts';
import { isKleinanzeigenHost } from '../platforms/kleinanzeigen/url.ts';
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
	async fetchKleinanzeigen(url: string): Promise<KleinSearchCard[]> {
		const parsed = new URL(url);
		if (!isKleinanzeigenHost(parsed.hostname)) {
			throw new Error(`not a Kleinanzeigen URL: ${parsed.hostname}`);
		}
		if (!parsed.pathname.startsWith('/s-')) {
			throw new Error(`not a Kleinanzeigen search page: ${parsed.pathname}`);
		}
		const response = await fetch(url, {
			headers: {
				accept: 'text/html,application/xhtml+xml',
				'user-agent': 'Mozilla/5.0 (compatible; housing-toolset/0.1; public search check)',
			},
			signal: AbortSignal.timeout(20000),
		});
		if (!response.ok) throw new Error(`kleinanzeigen search HTTP ${response.status}`);
		const html = await response.text();
		const page = parseKleinanzeigenSearchHtml(html, { baseUrl: parsed.origin });
		if (page.cards.length === 0) {
			throw new Error('kleinanzeigen search returned no cards (markup changed or bot check)');
		}
		return page.cards;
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
	// location.city can say "Karlsruhe" even for an outside town when the
	// listing address is written "Karlsruhe <town>"; trust the city check.
	const city = card.inKarlsruheCity
		? 'Karlsruhe'
		: card.cityCheck?.classification === 'outside' ? 'outside' : 'unknown';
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
	const seen = new Set<DeduplicationKey>(options.existingKeys);
	const newCandidates: HousingSearchCandidate[] = [];
	for (const candidate of filtered.accepted) {
		const key = candidateKey(candidate);
		if (seen.has(key)) continue;
		seen.add(key);
		newCandidates.push(candidate);
	}
	return {
		accepted: filtered.accepted,
		rejected: filtered.rejected,
		newCandidates,
	};
}
