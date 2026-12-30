import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	autoSelectFilterModels,
	candidateModels,
	DEFAULT_MIN_FILTER_MODELS,
	isExcludedModel,
	selectFromAvailability,
} from '../../src/core/model-filter-pool.ts';

const FREE_MODELS = [
	'flint/flint-1.1',
	'glyph/glyph-cluster',
	'upstage/solar-mini4',
	'upstage/solar-pro4',
];

const DEEPSEEK_MODELS = [
	'deepseek/deepseek-v4-flash-fast',
	'deepseek/deepseek-v4-flash',
	'deepseek/deepseek-v4-flash-efficient',
];

test('isExcludedModel excludes only the DeepSeek models', () => {
	for (const model of DEEPSEEK_MODELS) {
		assert.equal(isExcludedModel(model), true, model);
	}
	for (const model of FREE_MODELS) {
		assert.equal(isExcludedModel(model), false, model);
	}
});

test('candidateModels drops DeepSeek models and keeps all other models', () => {
	const all = [...DEEPSEEK_MODELS, ...FREE_MODELS];
	assert.deepEqual(candidateModels(all), FREE_MODELS);
});

test('candidateModels does not hard-code any non-DeepSeek model as excluded', () => {
	// Models currently bound to agents are still candidates; occupancy is
	// discovered at runtime via purchase_in_use.
	const all = ['nemotron/nemotron-3.5-lightning', 'beam/beam-1.0', 'flint/flint-1.1'];
	assert.deepEqual(candidateModels(all), all);
});

test('selectFromAvailability picks distinct available non-excluded models', () => {
	const availability = new Map<string, boolean>([
		['deepseek/deepseek-v4-flash', true],
		['flint/flint-1.1', true],
		['glyph/glyph-cluster', false],
		['upstage/solar-mini4', true],
	]);
	const result = selectFromAvailability(availability);
	assert.deepEqual(result.selected, ['flint/flint-1.1', 'upstage/solar-mini4']);
	assert.equal(result.enough, true);
	assert.deepEqual(
		result.skipped.map((entry) => entry.modelId),
		['deepseek/deepseek-v4-flash', 'glyph/glyph-cluster'],
	);
});

test('selectFromAvailability reports not enough when fewer than two admit', () => {
	const availability = new Map<string, boolean>([
		['flint/flint-1.1', true],
		['glyph/glyph-cluster', false],
	]);
	const result = selectFromAvailability(availability);
	assert.deepEqual(result.selected, ['flint/flint-1.1']);
	assert.equal(result.enough, false);
});


test('autoSelectFilterModels skips models that report purchase_in_use', async () => {
	const probed: string[] = [];
	const result = await autoSelectFilterModels({
		candidates: [...DEEPSEEK_MODELS, 'flint/flint-1.1', 'glyph/glyph-cluster', 'upstage/solar-mini4'],
		probe: async (modelId) => {
			probed.push(modelId);
			if (modelId === 'flint/flint-1.1') {
				return { available: false, reason: 'purchase_in_use' };
			}
			return { available: true };
		},
	});
	assert.deepEqual(result.selected, ['glyph/glyph-cluster', 'upstage/solar-mini4']);
	assert.equal(result.enough, true);
	assert.equal(result.rounds, 1);
	assert.equal(probed.some((id) => isExcludedModel(id)), false);
	assert.equal(probed.includes('flint/flint-1.1'), true);
});

test('autoSelectFilterModels probes one at a time and stops at minCount', async () => {
	let active = 0;
	let maxActive = 0;
	const probed: string[] = [];
	const result = await autoSelectFilterModels({
		candidates: FREE_MODELS,
		probe: async (modelId) => {
			active++;
			maxActive = Math.max(maxActive, active);
			probed.push(modelId);
			await new Promise((resolve) => setTimeout(resolve, 5));
			active--;
			return { available: true };
		},
	});
	assert.equal(maxActive, 1, 'probes must be sequential');
	assert.equal(result.selected.length, DEFAULT_MIN_FILTER_MODELS);
	assert.equal(probed.length, DEFAULT_MIN_FILTER_MODELS);
});

test('autoSelectFilterModels probes agent-bound models and skips them dynamically', async () => {
	const probed: string[] = [];
	const result = await autoSelectFilterModels({
		candidates: ['nemotron/nemotron-3.5-lightning', 'beam/beam-1.0', 'flint/flint-1.1'],
		probe: async (modelId) => {
			probed.push(modelId);
			if (modelId === 'nemotron/nemotron-3.5-lightning' || modelId === 'beam/beam-1.0') {
				return { available: false, reason: 'purchase_in_use' };
			}
			return { available: true };
		},
	});
	assert.deepEqual(probed, [
		'nemotron/nemotron-3.5-lightning',
		'beam/beam-1.0',
		'flint/flint-1.1',
	]);
	assert.deepEqual(result.selected, ['flint/flint-1.1']);
	assert.equal(result.enough, false);
});

test('autoSelectFilterModels re-probes in rounds until two models admit', async () => {
	let flintAttempts = 0;
	const result = await autoSelectFilterModels({
		candidates: ['flint/flint-1.1', 'glyph/glyph-cluster'],
		maxRounds: 3,
		probe: async (modelId) => {
			if (modelId === 'flint/flint-1.1') {
				flintAttempts++;
				return { available: flintAttempts >= 2 };
			}
			return { available: true };
		},
	});
	assert.equal(result.rounds, 2);
	assert.equal(flintAttempts, 2);
	assert.deepEqual(result.selected, ['glyph/glyph-cluster', 'flint/flint-1.1']);
	assert.equal(result.enough, true);
});

test('autoSelectFilterModels treats a thrown probe as unavailable', async () => {
	const result = await autoSelectFilterModels({
		candidates: ['flint/flint-1.1', 'glyph/glyph-cluster', 'upstage/solar-mini4'],
		probe: async (modelId) => {
			if (modelId === 'flint/flint-1.1') throw new Error('timeout');
			return { available: true };
		},
	});
	assert.deepEqual(result.selected, ['glyph/glyph-cluster', 'upstage/solar-mini4']);
	assert.equal(result.enough, true);
});

test('autoSelectFilterModels de-duplicates skipped models across rounds', async () => {
	let round = 0;
	const result = await autoSelectFilterModels({
		candidates: ['flint/flint-1.1', 'glyph/glyph-cluster'],
		maxRounds: 2,
		probe: async (modelId) => {
			if (modelId === 'flint/flint-1.1') {
				round++;
				return { available: false, reason: 'purchase_in_use' };
			}
			return { available: true };
		},
	});
	assert.equal(result.rounds, 2);
	const flintEntries = result.skipped.filter((entry) => entry.modelId === 'flint/flint-1.1');
	assert.equal(flintEntries.length, 1);
	assert.equal(result.enough, false);
});

test('live compiled catalog ids of the three DeepSeek models are excluded too', () => {
	assert.equal(isExcludedModel('m-096e75164d'), true);
	assert.equal(isExcludedModel('m-8db1ccbba6'), true);
	assert.equal(isExcludedModel('m-61c26317cc'), true);
	assert.equal(isExcludedModel('DeepSeek V4.1 Flash'), true);
	assert.equal(isExcludedModel('m-02244092cb'), false); // Glyph Cluster
	assert.equal(isExcludedModel('m-9877f4d3ee'), false); // Beam 1.0
	assert.deepEqual(
		candidateModels(['m-096e75164d', 'm-02244092cb', 'm-61c26317cc', 'm-9877f4d3ee']),
		['m-02244092cb', 'm-9877f4d3ee'],
	);
});

test('autoSelectFilterModels stops all probing on a usage-policy block', async () => {
	const probed: string[] = [];
	const result = await autoSelectFilterModels({
		candidates: ['flint/flint-1.1', 'glyph/glyph-cluster', 'upstage/solar-pro4'],
		maxRounds: 2,
		probe: async (modelId) => {
			probed.push(modelId);
			if (modelId === 'flint/flint-1.1') {
				return { available: false, reason: 'Freebuff usage-policy block', policyBlocked: true };
			}
			return { available: true };
		},
	});
	assert.equal(result.policyBlocked, true);
	assert.equal(result.enough, false);
	assert.deepEqual(probed, ['flint/flint-1.1']);
	assert.deepEqual(result.selected, []);
	assert.equal(result.skipped.length, 1);
	assert.match(result.skipped[0].reason, /usage-policy/);
});
