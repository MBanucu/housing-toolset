// Configured Karlsruhe housing search (Stadtkreis Karlsruhe only).
//
// Public saved-search pages verified on 2026-12-30 (no login, no cookies).
// These are deliberately modest, single-page public reads; they never call
// platform APIs or authenticated endpoints.

import type { HousingSearchCriteria } from './housing-search.ts';
import type { SearchSource } from './housing-search-orchestration.ts';

export const KARLSRUHE_SEARCH_SOURCES: readonly SearchSource[] = [
	{
		platform: 'wg-gesucht',
		url: 'https://www.wg-gesucht.de/wg-zimmer-in-Karlsruhe.68.0.1.0.html',
	},
	{
		platform: 'kleinanzeigen',
		url: 'https://www.kleinanzeigen.de/s-wohnung-mieten/karlsruhe/c203l9186',
	},
];

export const KARLSRUHE_HOUSING_CRITERIA: HousingSearchCriteria = {
	maxSizeSqm: 45,
	maxBruttokaltEur: 558.9,
	allowedCities: ['Karlsruhe'],
	// Explicitly restricted offers that must not be drafted automatically.
	// The model filter still checks the full listing text for anything the
	// card does not show.
	excludedTerms: [
		'zwischenmiete',
		'befristet',
		'mindestmietdauer',
		'mindestens 1 jahr',
		'wohnen auf zeit',
		'student',
		'studentin',
		'studenten',
		'studieren',
		'corps',
		'frauen',
		'männer',
		'weiblich',
		'männlich',
		'azubi',
	],
};

/** Practical warm-rent screening ceiling used in the model-filter prompt. */
export const KARLSRUHE_MAX_WARM_EUR = 611;
