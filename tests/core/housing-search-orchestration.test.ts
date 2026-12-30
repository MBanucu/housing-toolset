import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HousingLedger } from '../../src/core/ledger.ts';
import { runHousingSearchRound } from '../../src/core/housing-search.ts';
import {
	fetchSearchCandidates,
	runSearchOrchestration,
	type SearchFetcher,
	type SearchSource,
} from '../../src/core/housing-search-orchestration.ts';
import type { HousingSearchCandidate, HousingSearchCriteria } from '../../src/core/housing-search.ts';

const criteria: HousingSearchCriteria = {
	maxSizeSqm: 45,
	maxBruttokaltEur: 558.9,
	allowedCities: ['Karlsruhe'],
	excludedTerms: ['zwischenmiete'],
};

test('fetchSearchCandidates maps wg-gesucht cards to candidates', async () => {
	const fetcher: SearchFetcher = {
		async fetchWgGesucht() {
			return [{
				listingId: '42',
				url: 'https://www.wg-gesucht.de/wg-zimmer-in-Karlsruhe.42.html',
				title: 'WG-Zimmer',
				offerType: 'wg_room',
				wgSize: null,
				priceText: null,
				rentEur: 450,
				sizeSqm: 20,
				location: { text: 'Karlsruhe Weststadt', street: null, postcode: '76133', city: 'Karlsruhe', district: null },
				cityCheck: 'karlsruhe_city' as any,
				inKarlsruheCity: true,
				availableFrom: null,
				availableUntil: null,
				advertiserName: 'A. Person',
				advertiserVerified: false,
				posterType: 'private',
			}];
		},
		async fetchKleinanzeigen() { return []; },
	};
	const cands = await fetchSearchCandidates([{ platform: 'wg-gesucht', url: 'https://example' }], fetcher);
	assert.equal(cands.length, 1);
	assert.equal(cands[0].platform, 'wg-gesucht');
	assert.equal(cands[0].listingId, '42');
	assert.equal(cands[0].city, 'Karlsruhe');
});

test('runSearchOrchestration filters and dedups', () => {
	const cands: HousingSearchCandidate[] = [
		{ platform: 'wg-gesucht', listingId: '1', listingUrl: 'u', title: 't', city: 'Karlsruhe', locationText: null, sizeSqm: 20, bruttokaltEur: 450, offerType: null, recipientName: 'r', restricted: false },
		{ platform: 'wg-gesucht', listingId: '2', listingUrl: 'u2', title: 't2', city: 'Ettlingen', locationText: null, sizeSqm: 20, bruttokaltEur: 450, offerType: null, recipientName: 'r', restricted: false },
	];
	const known = new Set(['wg-gesucht:1']);
	const res = runSearchOrchestration({ candidates: cands, criteria, existingKeys: known });
	assert.equal(res.newCandidates.length, 0);
	assert.equal(res.accepted.length, 1);
});
