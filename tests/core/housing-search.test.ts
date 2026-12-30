import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HousingLedger } from '../../src/core/ledger.ts';
import {
	candidateKey,
	filterCandidate,
	filterSearchCandidates,
	deduplicateCandidates,
	prepareDrafts,
	createPollsForDrafts,
	runHousingSearchRound,
	type HousingSearchCandidate,
	type HousingSearchCriteria
} from '../../src/core/housing-search.ts';

const criteria: HousingSearchCriteria = {
	maxSizeSqm: 45,
	maxBruttokaltEur: 558.9,
	allowedCities: ['Karlsruhe'],
	excludedTerms: ['zwischenmiete', 'mindestmietdauer']
};

function candidate(overrides: Partial<HousingSearchCandidate> = {}): HousingSearchCandidate {
	return {
		platform: 'wg-gesucht',
		listingId: '1',
		listingUrl: 'https://www.wg-gesucht.de/wg-zimmer-in-Karlsruhe-Weststadt.1.html',
		title: 'WG-Zimmer',
		city: 'Karlsruhe',
		locationText: 'Karlsruhe Weststadt',
		sizeSqm: 20,
		bruttokaltEur: 450,
		offerType: 'wg_room',
		recipientName: 'A. Person',
		restricted: false,
		...overrides
	};
}

test('filterCandidate accepts a fitting Karlsruhe offer', () => {
	const decision = filterCandidate(candidate(), criteria);
	assert.equal(decision.accepted, true);
	assert.deepEqual(decision.reasons, []);
});

test('filterCandidate rejects size, rent, city, restriction and excluded terms', () => {
	const decision = filterCandidate(
		candidate({
			city: 'Ettlingen',
			sizeSqm: 60,
			bruttokaltEur: 700,
			restricted: true,
			title: 'Zimmer zur Zwischenmiete'
		}),
		criteria
	);
	assert.equal(decision.accepted, false);
	assert.ok(decision.reasons.includes('city_not_allowed'));
	assert.ok(decision.reasons.includes('size_too_large'));
	assert.ok(decision.reasons.includes('rent_too_high'));
	assert.ok(decision.reasons.includes('restricted_offer'));
	assert.ok(decision.reasons.some((reason) => reason.startsWith('excluded_term:')));
});

test('filterSearchCandidates splits accepted and rejected offers', () => {
	const result = filterSearchCandidates([candidate(), candidate({ listingId: '2', sizeSqm: 60 })], criteria);
	assert.equal(result.accepted.length, 1);
	assert.equal(result.rejected.length, 1);
});

test('deduplicateCandidates removes already known listings', () => {
	const known = new Set([candidateKey(candidate())]);
	const result = deduplicateCandidates([candidate(), candidate({ listingId: '2' })], known);
	assert.equal(result.length, 1);
	assert.equal(result[0].listingId, '2');
});

test('prepareDrafts stores one prepared request per candidate', () => {
	const dir = mkdtempSync(join(tmpdir(), 'housing-search-'));
	const ledger = new HousingLedger({ stateDir: dir });
	try {
		const drafts = prepareDrafts([candidate()], ledger, () => 'draft text', 'hermes');
		assert.equal(drafts.length, 1);
		assert.equal(ledger.get(drafts[0].requestId)?.state, 'prepared');
	} finally {
		ledger.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test('createPollsForDrafts creates one poll per draft', () => {
	const polls: string[] = [];
	const ids = createPollsForDrafts([{ candidate: candidate(), requestId: 'req-1' }], (draft) => {
		polls.push(draft.requestId);
		return `poll-${draft.requestId}`;
	});
	assert.deepEqual(ids, ['poll-req-1']);
	assert.deepEqual(polls, ['req-1']);
});

test('runHousingSearchRound refuses when no modelFilter is provided', () => {
	const dir = mkdtempSync(join(tmpdir(), 'housing-search-'));
	const ledger = new HousingLedger({ stateDir: dir });
	try {
		const known = new Set<DeduplicationKey>();
		assert.throws(
			() => runHousingSearchRound({
				candidates: [candidate()],
				criteria,
				existingKeys: known,
				ledger,
				buildMessage: (item) => `message for ${item.listingId}`,
				actor: 'hermes',
				createPoll: (draft) => `poll-${draft.requestId}`
			} as any),
			/modelFilter is required/
		);
		assert.equal(ledger.list().length, 0);
	} finally {
		ledger.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test('runHousingSearchRound model filter: passing decision proceeds to draft and poll', () => {
	const dir = mkdtempSync(join(tmpdir(), 'housing-search-'));
	const ledger = new HousingLedger({ stateDir: dir });
	try {
		const result = runHousingSearchRound({
			candidates: [candidate()],
			criteria,
			existingKeys: new Set(),
			ledger,
			buildMessage: (item) => `message for ${item.listingId}`,
			actor: 'hermes',
			createPoll: (draft) => `poll-${draft.requestId}`,
			modelFilter: () => ({ passed: true, flagged: false, reasons: [], models: ['beam', 'nemotron'] })
		});
		assert.equal(result.modelPassed.length, 1);
		assert.equal(result.modelFlagged.length, 0);
		assert.equal(result.drafts.length, 1);
		assert.equal(result.pollIds.length, 1);
	} finally {
		ledger.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test('runHousingSearchRound model filter: failed candidate blocked, passing candidate still drafted', () => {
	const dir = mkdtempSync(join(tmpdir(), 'housing-search-'));
	const ledger = new HousingLedger({ stateDir: dir });
	try {
		const result = runHousingSearchRound({
			candidates: [candidate(), candidate({ listingId: '2' })],
			criteria,
			existingKeys: new Set(),
			ledger,
			buildMessage: (item) => `message for ${item.listingId}`,
			actor: 'hermes',
			createPoll: (draft) => `poll-${draft.requestId}`,
			modelFilter: (c) => {
				if (c.listingId === '2') {
					return { passed: false, flagged: true, reasons: ['model_disagreement'], models: ['beam', 'nemotron'] };
				}
				return { passed: true, flagged: false, reasons: [], models: ['beam', 'nemotron'] };
			}
		});
		assert.equal(result.modelPassed.length, 1);
		assert.equal(result.modelFlagged.length, 1);
		assert.equal(result.drafts.length, 1);
		assert.equal(result.pollIds.length, 1);
		assert.equal(result.modelFlagged[0].candidate.listingId, '2');
	} finally {
		ledger.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test('runHousingSearchRound model filter: fewer than two distinct models cannot pass', () => {
	const dir = mkdtempSync(join(tmpdir(), 'housing-search-'));
	const ledger = new HousingLedger({ stateDir: dir });
	try {
		const result = runHousingSearchRound({
			candidates: [candidate()],
			criteria,
			existingKeys: new Set(),
			ledger,
			buildMessage: (item) => `message for ${item.listingId}`,
			actor: 'hermes',
			createPoll: (draft) => `poll-${draft.requestId}`,
			modelFilter: () => ({ passed: true, flagged: false, reasons: [], models: ['beam'] })
		});
		assert.equal(result.modelPassed.length, 0);
		assert.equal(result.modelFlagged.length, 1);
		assert.equal(result.drafts.length, 0);
		assert.equal(result.pollIds.length, 0);
		assert.ok(result.modelFlagged[0].decision.reasons.includes('insufficient_models'));
	} finally {
		ledger.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test('runHousingSearchRound prepares drafts and polls only for new fitting offers', () => {
	const dir = mkdtempSync(join(tmpdir(), 'housing-search-'));
	const ledger = new HousingLedger({ stateDir: dir });
	try {
		const known = new Set([candidateKey(candidate({ listingId: '99' }))]);
		const result = runHousingSearchRound({
			candidates: [candidate(), candidate({ listingId: '99' }), candidate({ listingId: '3', sizeSqm: 60 })],
			criteria,
			existingKeys: known,
			ledger,
			buildMessage: (item) => `message for ${item.listingId}`,
			actor: 'hermes',
			createPoll: (draft) => `poll-${draft.requestId}`,
			modelFilter: () => ({ passed: true, flagged: false, reasons: [], models: ['beam', 'nemotron'] })
		});
		assert.equal(result.accepted.length, 2);
		assert.equal(result.newCandidates.length, 1);
		assert.equal(result.drafts.length, 1);
		assert.equal(result.pollIds.length, 1);
	} finally {
		ledger.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
