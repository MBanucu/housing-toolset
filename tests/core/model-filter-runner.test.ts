import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createModelFilterRunner } from '../../src/core/model-filter-runner.ts';
import type { HousingSearchCandidate } from '../../src/core/housing-search.ts';

const cand: HousingSearchCandidate = {
	platform: 'wg-gesucht',
	listingId: '1',
	listingUrl: 'u',
	title: 't',
	city: 'Karlsruhe',
	locationText: null,
	sizeSqm: 20,
	bruttokaltEur: 450,
	offerType: null,
	recipientName: 'r',
	restricted: false,
};

test('createModelFilterRunner passes when all models agree', () => {
	const runner = createModelFilterRunner({
		models: ['m1', 'm2'],
		run: () => ({ passed: true, flagged: false, reasons: [] }),
	});
	const d = runner(cand);
	assert.equal(d.passed, true);
	assert.equal(d.flagged, false);
	assert.deepEqual(d.models, ['m1', 'm2']);
});

test('createModelFilterRunner flags on disagreement', () => {
	let i = 0;
	const runner = createModelFilterRunner({
		models: ['m1', 'm2'],
		run: () => {
			i++;
			return i === 1
				? { passed: true, flagged: false, reasons: [] }
				: { passed: false, flagged: true, reasons: ['city mismatch'] };
		},
	});
	const d = runner(cand);
	assert.equal(d.passed, false);
	assert.equal(d.flagged, true);
	assert.ok(d.reasons.includes('city mismatch'));
});
