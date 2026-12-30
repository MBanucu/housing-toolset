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
			return makeSession([{ type: 'session_ready' }, { type: 'turn_completed', outcome: 'done' }]);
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

test('createProbeAdapter skips when session_ready is followed by purchase_in_use', async () => {
	const launcher: ProbeSessionLauncher = {
		async launch() {
			return {
				modelId: 'm',
				async sendPrompt() {},
				async *readEvents() {
					yield { type: 'session_ready' };
					yield { type: 'state_changed', state: 'blocked_purchase_in_use' };
				},
				async dismissTakeover() {},
				async close() {},
			};
		},
	};
	const probe = createProbeAdapter({ launcher, prompt: 'preflight', timeoutMs: 1000 });
	const r = await probe('nemotron/nemotron-3.5-lightning');
	assert.equal(r.available, false);
	assert.equal(r.reason, 'purchase_in_use');
});

test('createProbeAdapter times out when no events arrive', async () => {
	const launcher: ProbeSessionLauncher = {
		async launch() {
			return {
				modelId: 'm',
				async sendPrompt() {},
				readEvents() {
					return {
						async *[Symbol.asyncIterator]() {
							// never yields
							await new Promise(() => {});
						},
					};
				},
				async dismissTakeover() {},
				async close() {},
			};
		},
	};
	const probe = createProbeAdapter({ launcher, prompt: 'preflight', timeoutMs: 50 });
	const r = await probe('beam/beam-1.0');
	assert.equal(r.available, false);
	assert.equal(r.reason, 'probe timeout');
});

test('createProbeAdapter treats error outcome as unavailable', async () => {
	const launcher: ProbeSessionLauncher = {
		async launch() {
			return {
				modelId: 'm',
				async sendPrompt() {},
				async *readEvents() {
					yield { type: 'session_ready' };
					yield { type: 'turn_completed', outcome: 'error' };
				},
				async dismissTakeover() {},
				async close() {},
			};
		},
	};
	const probe = createProbeAdapter({ launcher, prompt: 'preflight', timeoutMs: 1000 });
	const r = await probe('flint/flint-1.1');
	assert.equal(r.available, false);
});

test('createProbeAdapter flags a usage-policy block from the pane', async () => {
	let closed = false;
	const launcher: ProbeSessionLauncher = {
		async launch() {
			return {
				modelId: 'm',
				async sendPrompt() {},
				async *readEvents() {
					yield { type: 'session_ready' };
					yield { type: 'turn_completed', outcome: 'error' };
				},
				async dismissTakeover() {},
				async close() { closed = true; },
				capturePane() {
					return 'Error Freebuff did not send this message to the model. It breaks the usage policy (Scripted or automated use): it counts as strike 1 today.';
				},
			};
		},
	};
	const probe = createProbeAdapter({ launcher, prompt: 'preflight', timeoutMs: 1000 });
	const r = await probe('flint/flint-1.1');
	assert.equal(r.available, false);
	assert.equal(r.policyBlocked, true);
	assert.match(r.reason ?? '', /usage-policy block/);
	assert.equal(closed, true);
});
