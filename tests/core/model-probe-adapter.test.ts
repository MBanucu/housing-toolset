import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createProbeAdapter } from '../../src/core/model-probe-adapter.ts';
import type { SessionHandle, ProbeSessionLauncher } from '../../src/core/model-probe-adapter.ts';

function makeSession(events: any[], purchaseInUse = false): SessionHandle {
	let idx = 0;
	return {
		modelId: 'm',
		async sendPrompt() {},
		async *readEvents() {
			for (const e of events) yield e;
			if (purchaseInUse) yield { type: 'purchase_in_use' };
		},
		async dismissTakeover() {},
		async close() {},
	};
}

test('createProbeAdapter returns available when session admits', async () => {
	const launcher: ProbeSessionLauncher = {
		async launch() {
			return makeSession([{ type: 'session_ready' }]);
		},
	};
	const probe = createProbeAdapter({ launcher, prompt: 'preflight' });
	const r = await probe('flint/flint-1.1');
	assert.equal(r.available, true);
});

test('createProbeAdapter skips on purchase_in_use without taking over', async () => {
	let dismissed = false;
	let closed = false;
	const launcher: ProbeSessionLauncher = {
		async launch() {
			return {
				modelId: 'm',
				async sendPrompt() {},
				async *readEvents() {
					yield { type: 'state_changed', state: 'blocked_purchase_in_use' };
				},
				async dismissTakeover() { dismissed = true; },
				async close() { closed = true; },
			};
		},
	};
	const probe = createProbeAdapter({ launcher, prompt: 'preflight' });
	const r = await probe('nemotron/nemotron-3.5-lightning');
	assert.equal(r.available, false);
	assert.equal(r.reason, 'purchase_in_use');
	assert.equal(dismissed, true);
	assert.equal(closed, true);
});

test('createProbeAdapter reports launch errors', async () => {
	const launcher: ProbeSessionLauncher = {
		async launch() { throw new Error('no binary'); },
	};
	const probe = createProbeAdapter({ launcher, prompt: 'preflight' });
	const r = await probe('beam/beam-1.0');
	assert.equal(r.available, false);
	assert.match(r.reason ?? '', /launch error/);
});
