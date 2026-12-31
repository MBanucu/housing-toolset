import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
	KARLSRUHE_HOUSING_CRITERIA,
	KARLSRUHE_SEARCH_SOURCES,
} from '../../src/core/housing-search-config.ts';
import { runSearchOrchestration } from '../../src/core/housing-search-orchestration.ts';
import type { HousingSearchCandidate } from '../../src/core/housing-search.ts';
import { parseSearchHtml } from '../../src/platforms/kleinanzeigen/parse.ts';
import {
	FILTER_AGENTS_FILE,
	buildFilterAgentsMarkdown,
	buildHousingFilterPrompt,
	mergeModelFilterDecisions,
	parseHousingFilterOutput,
	type ModelFilterRunResult,
} from '../../src/core/live-model-filter.ts';
import { parseFreebuffCatalogBody } from '../../src/core/freebuff-model-catalog.ts';
import { loadKnownListingKeys } from '../../src/core/known-listings.ts';
import { toFilterCandidate } from '../../src/core/housing-live-search.ts';

test('configured Karlsruhe sources and criteria', () => {
	assert.deepEqual(
		KARLSRUHE_SEARCH_SOURCES.map((source) => source.platform),
		['wg-gesucht', 'kleinanzeigen'],
	);
	assert.ok(KARLSRUHE_SEARCH_SOURCES.every((source) => source.url.startsWith('https://')));
	assert.equal(KARLSRUHE_HOUSING_CRITERIA.maxSizeSqm, 45);
	assert.equal(KARLSRUHE_HOUSING_CRITERIA.maxBruttokaltEur, 558.9);
	assert.deepEqual(KARLSRUHE_HOUSING_CRITERIA.allowedCities, ['Karlsruhe']);
	assert.ok(KARLSRUHE_HOUSING_CRITERIA.excludedTerms?.includes('zwischenmiete'));
	assert.ok(KARLSRUHE_HOUSING_CRITERIA.excludedTerms?.includes('studenten'));
});

test('filter task lives in AGENTS.md and the offer text is the prompt', () => {
	assert.equal(FILTER_AGENTS_FILE, 'AGENTS.md');
	const agents = buildFilterAgentsMarkdown(KARLSRUHE_HOUSING_CRITERIA);
	assert.match(agents, /558\.90 EUR/);
	assert.match(agents, /45 m²/);
	assert.match(agents, /output\.json/);
	assert.match(agents, /AGENTS\.md/);
	assert.ok(!agents.includes('input.json'));
	assert.match(agents, /FernUniversität in Hagen/);
	assert.match(agents, /April 2027/);
	assert.match(agents, /structured parser fields/);
	assert.match(agents, /deposit, term, notice period, rent split/);
	assert.match(agents, /Missing information must not become a disqualifying flag/);
	assert.match(agents, /"flags":/);
	assert.match(agents, /"questions":/);
	assert.ok(!agents.includes('"reasons"'));
	const prompt = buildHousingFilterPrompt([{
		listingId: '4008407',
		platform: 'wg-gesucht',
		url: 'https://www.wg-gesucht.de/x',
		title: 'Zimmer am Schloss',
		cardRentEur: 250,
		cardSizeSqm: 22,
		cardCity: 'Karlsruhe',
		listingTitle: 'Möbliertes Zimmer',
		listingDescription: 'Erste Zeile\nZweite Zeile mit Studenten-WG.',
		listingAvailableFrom: '01.01.2027',
		listingSizeSqm: 22.1,
		listingOfferType: 'wg_room',
		listingLocation: 'Schlossplatz 1, 76131 Karlsruhe',
		listingWgSize: 3,
		listingColdRentEur: 400,
		listingOperatingCostsEur: 100,
		listingHeatingCostsEur: 20,
		listingOtherCostsEur: 0,
		listingWarmRentEur: 500,
		listingDepositEur: 1200,
		listingHandoverFeeEur: 600,
		listingAvailableUntil: '01.07.2027',
		listingPosterName: 'Alex',
		listingPosterType: 'private',
		listingContactRequiresLogin: true,
	}], { generatedAt: '2026-12-31T10:00:00.000Z' });
	assert.ok(!prompt.includes('\n'));
	assert.match(prompt, /generatedAt: 2026-12-31T10:00:00\.000Z/);
	assert.match(prompt, /AGENTS\.md/);
	assert.match(prompt, /url: https:\/\/www\.wg-gesucht\.de\/x/);
	assert.match(prompt, /listingId: 4008407/);
	assert.match(prompt, /listingDescription: Erste Zeile Zweite Zeile mit Studenten-WG\./);
	assert.match(prompt, /cardRentEur: 250/);
	assert.match(prompt, /listingColdRentEur: 400/);
	assert.match(prompt, /listingOperatingCostsEur: 100/);
	assert.match(prompt, /listingWarmRentEur: 500/);
	assert.match(prompt, /listingDepositEur: 1200/);
	assert.match(prompt, /listingAvailableUntil: 01\.07\.2027/);
});

test('filter candidate carries structured parser fields and timestamp into the prompt', () => {
	const candidate: HousingSearchCandidate = {
		platform: 'wg-gesucht',
		listingId: '14534399',
		listingUrl: 'https://www.wg-gesucht.de/wg-zimmer-in-Karlsruhe-Beiertheim-Bulach.14534399.html',
		title: 'Möbliertes Zimmer in 5er WG',
		city: 'Karlsruhe',
		locationText: 'Breite Straße 159, 76135 Karlsruhe',
		sizeSqm: 13,
		bruttokaltEur: 500,
		offerType: 'wg_room',
		recipientName: 'Private Nutzer',
		restricted: false,
	};
	const detail = {
		ok: true,
		source: 'wg-gesucht' as const,
		title: 'Direkt an der Alb möbliertes Zimmer in einer 5er WG sofort bezugsfertig',
		description: 'Vollständige Beschreibung mit Studenten-WG und 13 m².',
		availableFrom: '30.12.2026',
		sizeSqm: 13,
		structured: {
			listingOfferType: 'wg_room',
			listingLocation: 'Breite Straße 159 76135 Karlsruhe Beiertheim-Bulach',
			listingWgSize: 5,
			listingColdRentEur: 400,
			listingOperatingCostsEur: 100,
			listingWarmRentEur: 500,
			listingDepositEur: 1200,
			listingAvailableUntil: null,
			listingPosterName: null,
			listingPosterType: 'private',
			listingContactRequiresLogin: true,
		},
	};
	const fc = toFilterCandidate(candidate, detail);
	assert.equal(fc.listingColdRentEur, 400);
	assert.equal(fc.listingOperatingCostsEur, 100);
	assert.equal(fc.listingWarmRentEur, 500);
	assert.equal(fc.listingDepositEur, 1200);
	assert.equal(fc.listingWgSize, 5);
	assert.equal(fc.listingPosterType, 'private');
	const prompt = buildHousingFilterPrompt([fc], { generatedAt: '2026-12-31T11:00:00.000Z' });
	assert.match(prompt, /generatedAt: 2026-12-31T11:00:00\.000Z/);
	assert.match(prompt, /url: https:\/\/www\.wg-gesucht\.de\/wg-zimmer-in-Karlsruhe-Beiertheim-Bulach\.14534399\.html/);
	assert.match(prompt, /listingColdRentEur: 400/);
	assert.match(prompt, /listingOperatingCostsEur: 100/);
	assert.match(prompt, /listingWarmRentEur: 500/);
	assert.match(prompt, /listingDepositEur: 1200/);
	assert.match(prompt, /listingWgSize: 5/);
	assert.match(prompt, /listingDescription: Vollständige Beschreibung mit Studenten-WG und 13 m²\./);
});

test('orchestration trusts the city check, not location.city, for outside towns', () => {
	const candidates: HousingSearchCandidate[] = [{
		platform: 'wg-gesucht',
		listingId: '14228911',
		listingUrl: 'https://www.wg-gesucht.de/wg-zimmer-in-Karlsruhe-rheinzabern.14228911.html',
		title: 'Ruhiges WG-Zimmer',
		city: 'outside',
		locationText: 'Karlsruhe rheinzabern A.d.T.',
		sizeSqm: 12,
		bruttokaltEur: 450,
		offerType: 'wg_room',
		recipientName: 'Wg-Rhz',
		restricted: false,
	}];
	const result = runSearchOrchestration({
		candidates,
		criteria: KARLSRUHE_HOUSING_CRITERIA,
		existingKeys: new Set(),
	});
	assert.equal(result.newCandidates.length, 0);
	assert.equal(result.rejected.length, 1);
	assert.ok(result.rejected[0].reasons.includes('city_not_allowed'));
});

test('Kleinanzeigen live li/data-adid markup parses like the fixture', () => {
	const html = `<!doctype html><title>Wohnung mieten Karlsruhe - kleinanzeigen.de</title>
	<ul id="srp-results"><li data-href="/s-anzeige/wohnung/123-203-9187" class="j-adlistitem" data-adid="123">
	<div class="adlist--item--imagebox"><script type="application/ld+json">
	{"@type":"ImageObject","creditText":"Kleinanzeigen","name":"WG-Zimmer in Daxlanden","description":"Möbliertes Zimmer, 20 m², 530 € warm.","contentUrl":"https://img.example/x.jpg"}
	</script></div>
	<div class="adlist--item--descarea">
	<div class="adlist--item--info"><div class="adlist--item--info--location">Karlsruhe</div></div>
	<strong class="adlist--item--boldtitle"><a href="/s-anzeige/wohnung/123-203-9187">WG-Zimmer in Daxlanden</a></strong>
	<div class="adlist--item--description"><div class="long-description">Möbliertes Zimmer</div></div>
	<div class="adlist--item--price">530 €</div>
	<div class="adlist--item--attributes"><span class="simpletag">20 m²</span><span class="simpletag">1 Zi.</span></div>
	</div></li></ul>`;
	const page = parseSearchHtml(html, { baseUrl: 'https://www.kleinanzeigen.de' });
	assert.equal(page.cards.length, 1);
	const card = page.cards[0];
	assert.equal(card.adId, '123');
	assert.equal(card.url, 'https://www.kleinanzeigen.de/s-anzeige/wohnung/123-203-9187');
	assert.equal(card.title, 'WG-Zimmer in Daxlanden');
	assert.equal(card.location?.city, 'Karlsruhe');
	assert.equal(card.sizeSqm, 20);
	assert.equal(card.priceEur, 530);
	assert.match(card.shortDescription ?? '', /Möbliertes Zimmer/);
});

test('filter output parsing validates every candidate exactly once', () => {
	const raw = JSON.stringify({ results: [
		{
			listingId: 'a',
			passed: true,
			flagged: false,
			flags: [],
			questions: ['Wie hoch ist die Kaution?'],
		},
		{
			listingId: 'b',
			passed: false,
			flagged: true,
			flags: ['Minimum contract term'],
			questions: [],
		},
	] });
	const parsed = parseHousingFilterOutput(raw, ['a', 'b']);
	assert.equal(parsed.length, 2);
	assert.equal(parsed[0].passed, true);
	assert.equal(parsed[0].flagged, false);
	assert.deepEqual(parsed[0].flags, []);
	assert.deepEqual(parsed[0].questions, ['Wie hoch ist die Kaution?']);
	assert.deepEqual(parsed[1].flags, ['Minimum contract term']);
	assert.throws(() => parseHousingFilterOutput(raw, ['a', 'b', 'c']), /expected 3/);
	assert.throws(() => parseHousingFilterOutput(raw, ['a', 'a']), /repeats|unexpected/);
	assert.throws(() => parseHousingFilterOutput(JSON.stringify({ results: [
		{ listingId: 'a', passed: true, flagged: false },
	] }), ['a']), /invalid flags/);
});

test('merged filter requires both models to pass unflagged', () => {
	const runs: ModelFilterRunResult[] = [
		{
			model: { key: 'm-02244092cb', name: 'Glyph Cluster' },
			ok: true,
			decisions: [
				{
					listingId: 'a',
					passed: true,
					flagged: false,
					flags: [],
					questions: ['Wann ist der Einzug möglich?'],
				},
				{
					listingId: 'b',
					passed: true,
					flagged: true,
					flags: ['rent unclear'],
					questions: [],
				},
				{
					listingId: 'c',
					passed: false,
					flagged: true,
					flags: ['student-only'],
					questions: [],
				},
			],
		},
		{
			model: { key: 'm-52d8f320d5', name: 'Flint 1.1' },
			ok: true,
			decisions: [
				{
					listingId: 'a',
					passed: true,
					flagged: false,
					flags: [],
					questions: ['Wie hoch ist die Kaution?'],
				},
				{
					listingId: 'b',
					passed: true,
					flagged: false,
					flags: [],
					questions: [],
				},
				{
					listingId: 'c',
					passed: false,
					flagged: true,
					flags: ['student-only'],
					questions: [],
				},
			],
		},
	];
	const merged = mergeModelFilterDecisions(['a', 'b', 'c'], runs, 2);
	assert.equal(merged.enough, true);
	assert.deepEqual(merged.decisions.map((d) => [d.listingId, d.passed, d.flagged]), [
		['a', true, false],
		['b', false, true],
		['c', false, true],
	]);
	assert.deepEqual(merged.decisions[0].flags, []);
	assert.deepEqual(merged.decisions[0].questions, [
		'Wann ist der Einzug möglich?',
		'Wie hoch ist die Kaution?',
	]);
	assert.deepEqual(merged.decisions[1].flags, ['rent unclear']);
	assert.deepEqual(merged.decisions[2].models, ['m-02244092cb', 'm-52d8f320d5']);
	const incomplete = mergeModelFilterDecisions(['a'], [runs[0]], 2);
	assert.equal(incomplete.enough, false);
	assert.equal(incomplete.decisions[0].passed, false);
});

test('catalog parser exposes live keys, availability and skips future models', () => {
	const models = parseFreebuffCatalogBody({
		issuedAt: 1000,
		rows: [
			{ key: 'm-02244092cb', displayName: 'Glyph Cluster', access: 'open' },
			{ key: 'm-096e75164d', displayName: 'DeepSeek V4.1 Flash Fast', access: 'open' },
			{ key: 'm-5a5d0e255e', displayName: 'GPT-6 Luna', access: 'paid', lockedLabel: 'Paid plan' },
			{ key: 'm-later', displayName: 'Later Model', access: 'open', opensAt: 2000 },
		],
	}, 1000);
	assert.deepEqual(models, [
		{ key: 'm-02244092cb', name: 'Glyph Cluster', available: true, lockedLabel: null },
		{ key: 'm-096e75164d', name: 'DeepSeek V4.1 Flash Fast', available: true, lockedLabel: null },
		{ key: 'm-5a5d0e255e', name: 'GPT-6 Luna', available: false, lockedLabel: 'Paid plan' },
	]);
});

test('known listing keys load every status from applications and ledger', () => {
	const dir = mkdtempSync(join(tmpdir(), 'housing-known-'));
	try {
		const apps = new DatabaseSync(join(dir, 'applications.sqlite'));
		apps.exec('CREATE TABLE offers (key TEXT, platform TEXT, listing_id TEXT)');
		apps.prepare('INSERT INTO offers VALUES (?, ?, ?)').run('a', 'WG-Gesucht', '111');
		apps.prepare('INSERT INTO offers VALUES (?, ?, ?)').run('b', 'Kleinanzeigen', '222');
		apps.close();
		const ledger = new DatabaseSync(join(dir, 'ledger.sqlite'));
		ledger.exec('CREATE TABLE requests (platform TEXT, listing_id TEXT)');
		ledger.prepare('INSERT INTO requests VALUES (?, ?)').run('wg-gesucht', '333');
		ledger.close();
		const keys = loadKnownListingKeys({ stateDir: dir });
		assert.deepEqual([...keys].sort(), [
			'kleinanzeigen:222',
			'wg-gesucht:111',
			'wg-gesucht:333',
		]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
