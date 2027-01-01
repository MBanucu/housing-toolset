import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { LifecycleStreamEvent } from '../../src/core/freebuff-live-session.ts';
import { parseHousingFilterOutput } from '../../src/core/live-model-filter.ts';
import type { FilterModel } from '../../src/core/live-model-filter.ts';
import {
	closeStaleHerdrFilterWorkspaces,
	ModelSessionPool,
	type PoolSession,
} from '../../src/core/model-session-pool.ts';

type SessionMode =
	| 'ok'
	| 'never-ready'
	| 'purchase'
	| 'snapshot-ready'
	| 'snapshot-then-ready'
	| 'snapshot-blocked';

class ScriptedSession implements PoolSession {
	readonly modelId: string;
	readonly workDir = '/work/seat';
	readonly files = new Map<string, string>([['AGENTS.md', '# task'], ['output.json', '{"stale":true}']]);
	readonly sends: string[] = [];
	chat = 0;
	current = 'chat-0';
	closed = false;
	dismissals = 0;
	private queue: LifecycleStreamEvent[] = [];
	private wake: (() => void) | null = null;
	private ended = false;
	private mode: SessionMode;

	constructor(modelId: string, mode: SessionMode = 'ok') {
		this.modelId = modelId;
		this.mode = mode;
	}

	push(event: LifecycleStreamEvent): void {
		this.queue.push(event);
		this.wake?.();
	}

	async *readEvents(): AsyncIterable<LifecycleStreamEvent> {
		while (true) {
			const next = this.queue.shift();
			if (next) {
				yield next;
				continue;
			}
			if (this.ended) return;
			await new Promise<void>((resolve) => {
				this.wake = resolve;
			});
			this.wake = null;
		}
	}

	async sendPrompt(text: string): Promise<void> {
		this.sends.push(text);
		if (text === '/new') {
			if (this.mode === 'never-ready') return;
			const old = this.current;
			this.chat += 1;
			this.current = `chat-${this.chat}`;
			this.push({ type: 'session_ended', sessionId: old, reason: 'session_switched' });
			if (this.mode === 'snapshot-ready') {
				// lifecycle v2: late subscriber sees the new id only in the snapshot
				this.push({ type: 'lifecycle_hello', version: 1, supported_versions: [1, 2] });
				this.push({ type: 'lifecycle_snapshot', schema_version: 2, sessionId: this.current, state: 'idle' });
			} else if (this.mode === 'snapshot-then-ready') {
				this.push({ type: 'lifecycle_hello', version: 1, supported_versions: [1, 2] });
				this.push({ type: 'lifecycle_snapshot', schema_version: 2, sessionId: this.current, state: null });
				this.push({ type: 'session_ready', sessionId: this.current });
			} else {
				this.push({ type: 'session_started', sessionId: this.current, cwd: this.workDir });
				this.push({ type: 'session_ready', sessionId: this.current });
			}
			return;
		}
		if (this.mode === 'purchase') {
			this.push({ type: 'purchase_in_use' });
			return;
		}
		const leaseId = /leaseId: ([0-9a-f-]+)/.exec(text)?.[1] ?? '';
		const sessionEpoch = Number(/sessionEpoch: (\d+)/.exec(text)?.[1] ?? NaN);
		const listingId = /listingId: ([^;\s]+)/.exec(text)?.[1] ?? '';
		this.files.set('output.json', JSON.stringify({
			results: [{ listingId, leaseId, sessionEpoch, passed: true, flagged: false, flags: [], questions: [] }],
		}));
		this.push({ type: 'turn_completed', outcome: 'done' });
	}

	readFile(name: string): string | null {
		return this.files.get(name) ?? null;
	}

	deleteFile(name: string): void {
		this.files.delete(name);
	}

	capturePane(): string {
		return '';
	}

	async dismissTakeover(): Promise<void> {
		this.dismissals += 1;
	}

	async close(): Promise<void> {
		this.closed = true;
		this.ended = true;
		this.wake?.();
	}
}

function launchWith(mode: SessionMode = 'ok') {
	const sessions: ScriptedSession[] = [];
	const launch = async (model: FilterModel): Promise<PoolSession> => {
		const session = new ScriptedSession(model.key, mode);
		if (mode === 'snapshot-ready') {
			// lifecycle v2: hello, then a snapshot with sessionId and an idle state; no session_started line
			session.push({ type: 'lifecycle_hello', version: 1, supported_versions: [1, 2] });
			session.push({ type: 'lifecycle_snapshot', schema_version: 2, sessionId: session.current, state: 'idle' });
		} else if (mode === 'snapshot-then-ready') {
			session.push({ type: 'lifecycle_hello', version: 1, supported_versions: [1, 2] });
			session.push({ type: 'lifecycle_snapshot', schema_version: 2, sessionId: session.current, state: null });
			session.push({ type: 'session_ready', sessionId: session.current });
		} else if (mode === 'snapshot-blocked') {
			session.push({ type: 'lifecycle_hello', version: 1, supported_versions: [1, 2] });
			session.push({ type: 'lifecycle_snapshot', schema_version: 2, sessionId: session.current, state: 'blocked_purchase_in_use' });
		} else {
			session.push({ type: 'session_started', sessionId: session.current, cwd: session.workDir });
			session.push({ type: 'session_ready', sessionId: session.current });
		}
		sessions.push(session);
		return session;
	};
	return { launch, sessions };
}

test('lease sends /new, waits for the new session id, deletes stale output.json and bumps the epoch', async () => {
	const { launch, sessions } = launchWith();
	const pool = new ModelSessionPool({ models: [{ key: 'm1', name: 'M1' }], launch });
	try {
		await pool.start();
		const lease1 = await pool.lease({ listingId: 'A', excludedModels: new Set() });
		assert.ok(lease1);
		assert.equal(lease1.sessionEpoch, 1);
		assert.equal(lease1.sessionId, 'chat-1');
		const session = sessions[0];
		assert.equal(session.sends[0], '/new');
		assert.equal(session.files.has('output.json'), false, 'stale output.json is removed after /new and before the prompt');
		const run = await pool.runLease(lease1, 'offer prompt with leaseId: ' + lease1.leaseId + ' sessionEpoch: 1');
		assert.equal(run.ok, true);
		// same session never receives the same offer twice
		const again = await pool.lease({ listingId: 'A', excludedModels: new Set() });
		assert.equal(again, null);
		const next = await pool.lease({ listingId: 'B', excludedModels: new Set() });
		assert.ok(next);
		assert.equal(next.sessionEpoch, 2);
		assert.deepEqual(session.sends.slice(0, 3), ['/new', session.sends[1], '/new']);
	} finally {
		await pool.close();
	}
	assert.ok(sessions.every((session) => session.closed));
});

test('initial launch accepts a ready lifecycle_snapshot as session start and ready (no session_started line)', async () => {
	const { launch, sessions } = launchWith('snapshot-ready');
	const pool = new ModelSessionPool({ models: [{ key: 'm1', name: 'M1' }], launch });
	try {
		await pool.start();
		assert.equal(pool.snapshot()[0].state, 'idle');
		assert.equal(pool.snapshot()[0].sessionId, 'chat-0');
		const lease = await pool.lease({ listingId: 'A', excludedModels: new Set() });
		assert.ok(lease);
		assert.equal(lease.sessionId, 'chat-1');
		assert.equal(lease.sessionEpoch, 1);
		const run = await pool.runLease(lease, 'offer prompt with leaseId: ' + lease.leaseId + ' sessionEpoch: 1');
		assert.equal(run.ok, true);
		assert.equal(sessions[0].closed, false);
	} finally {
		await pool.close();
	}
});

test('initial launch accepts hello, snapshot with null state, then session_ready', async () => {
	const { launch } = launchWith('snapshot-then-ready');
	const pool = new ModelSessionPool({ models: [{ key: 'm1', name: 'M1' }], launch });
	try {
		await pool.start();
		assert.equal(pool.snapshot()[0].state, 'idle');
		assert.equal(pool.snapshot()[0].sessionId, 'chat-0');
		const lease = await pool.lease({ listingId: 'A', excludedModels: new Set() });
		assert.ok(lease);
		assert.equal(lease.sessionEpoch, 1);
	} finally {
		await pool.close();
	}
});

test('a lifecycle_snapshot with a blocked_ state is not ready and recycles the seat', async () => {
	const { launch } = launchWith('snapshot-blocked');
	const pool = new ModelSessionPool({
		models: [{ key: 'm1', name: 'M1' }],
		launch,
		newContextTimeoutMs: 20,
	});
	try {
		await pool.start();
		assert.equal(pool.snapshot()[0].state, 'dead');
		assert.equal(await pool.lease({ listingId: 'A', excludedModels: new Set() }), null);
	} finally {
		await pool.close();
	}
});

test('/new accepts a ready lifecycle_snapshot with a new sessionId (no session_ready line)', async () => {
	const { launch, sessions } = launchWith('snapshot-ready');
	const pool = new ModelSessionPool({ models: [{ key: 'm1', name: 'M1' }], launch });
	try {
		await pool.start();
		const lease1 = await pool.lease({ listingId: 'A', excludedModels: new Set() });
		assert.ok(lease1);
		assert.equal(lease1.sessionId, 'chat-1');
		const run = await pool.runLease(lease1, 'offer prompt with leaseId: ' + lease1.leaseId + ' sessionEpoch: 1');
		assert.equal(run.ok, true);
		const lease2 = await pool.lease({ listingId: 'B', excludedModels: new Set() });
		assert.ok(lease2);
		assert.equal(lease2.sessionId, 'chat-2');
		assert.equal(lease2.sessionEpoch, 2);
		assert.equal(sessions[0].sends[0], '/new');
	} finally {
		await pool.close();
	}
});

test('/new accepts hello, snapshot with a new sessionId and null state, then session_ready', async () => {
	const { launch } = launchWith('snapshot-then-ready');
	const pool = new ModelSessionPool({ models: [{ key: 'm1', name: 'M1' }], launch });
	try {
		await pool.start();
		const lease = await pool.lease({ listingId: 'A', excludedModels: new Set() });
		assert.ok(lease);
		assert.equal(lease.sessionId, 'chat-1');
		assert.equal(lease.sessionEpoch, 1);
	} finally {
		await pool.close();
	}
});

test('purchase_in_use recycles the seat and skips that model', async () => {
	const { launch, sessions } = launchWith('purchase');
	const pool = new ModelSessionPool({ models: [{ key: 'm1', name: 'M1' }], launch });
	try {
		await pool.start();
		const lease = await pool.lease({ listingId: 'A', excludedModels: new Set() });
		assert.ok(lease);
		const run = await pool.runLease(lease, 'prompt');
		assert.equal(run.ok, false);
		assert.equal(run.purchaseInUse, true);
		assert.equal(sessions[0].dismissals, 1);
		assert.equal(sessions[0].closed, true);
		assert.equal(pool.snapshot()[0].state, 'bound');
		assert.equal(await pool.lease({ listingId: 'B', excludedModels: new Set() }), null);
	} finally {
		await pool.close();
	}
});

test('a /new timeout recycles the seat without sending the offer prompt', async () => {
	const { launch, sessions } = launchWith('never-ready');
	const pool = new ModelSessionPool({
		models: [{ key: 'm1', name: 'M1' }],
		launch,
		newContextTimeoutMs: 20,
	});
	try {
		await pool.start();
		const lease = await pool.lease({ listingId: 'A', excludedModels: new Set() });
		assert.equal(lease, null);
		assert.deepEqual(sessions[0].sends, ['/new']);
		assert.equal(sessions[0].closed, true);
		assert.equal(pool.snapshot()[0].state, 'dead');
	} finally {
		await pool.close();
	}
});

test('stale herdr filter workspaces are closed by their fbh- label only', () => {
	const calls: string[][] = [];
	const runner = (args: string[]) => {
		calls.push(args);
		if (args[0] === 'workspace' && args[1] === 'list') {
			return {
				status: 0,
				stdout: JSON.stringify({
					result: {
						workspaces: [
							{ workspace_id: 'w1', label: 'fbh-123-abc' },
							{ workspace_id: 'w2', label: 'home' },
							{ workspace_id: 'w3', label: 'fbh-456-def' },
						],
					},
				}),
				stderr: '',
			};
		}
		return { status: 0, stdout: '{}', stderr: '' };
	};
	const closed = closeStaleHerdrFilterWorkspaces(runner);
	assert.equal(closed, 2);
	assert.deepEqual(calls, [
		['workspace', 'list'],
		['workspace', 'close', 'w1'],
		['workspace', 'close', 'w3'],
	]);
});

test('parseHousingFilterOutput enforces the leaseId and sessionEpoch fence', () => {
	const raw = JSON.stringify({
		results: [{
			listingId: 'A',
			leaseId: 'lease-1',
			sessionEpoch: 2,
			passed: true,
			flagged: false,
			flags: [],
			questions: [],
		}],
	});
	assert.equal(parseHousingFilterOutput(raw, ['A'], { leaseId: 'lease-1', sessionEpoch: 2 })[0].passed, true);
	assert.throws(() => parseHousingFilterOutput(raw, ['A'], { leaseId: 'lease-2', sessionEpoch: 2 }), /leaseId mismatch/);
	assert.throws(() => parseHousingFilterOutput(raw, ['A'], { leaseId: 'lease-1', sessionEpoch: 3 }), /sessionEpoch mismatch/);
});
