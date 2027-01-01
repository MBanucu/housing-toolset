import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { KARLSRUHE_HOUSING_CRITERIA } from '../../src/core/housing-search-config.ts';
import { usagePolicyMessage, type FilterCandidate, type FilterModel } from '../../src/core/live-model-filter.ts';
import { runModelFilterQueue } from '../../src/core/model-filter-coordinator.ts';
import { OfferQueue } from '../../src/core/offer-queue.ts';
import type { PoolSession } from '../../src/core/model-session-pool.ts';
import type { LifecycleStreamEvent } from '../../src/core/freebuff-live-session.ts';

function candidate(listingId: string): FilterCandidate {
	return {
		listingId,
		platform: 'wg-gesucht',
		url: `https://www.wg-gesucht.de/x-${listingId}`,
		title: `Zimmer ${listingId}`,
		cardRentEur: 400,
		cardSizeSqm: 20,
		cardCity: 'Karlsruhe',
		listingTitle: `Zimmer ${listingId}`,
		listingDescription: `Beschreibung ${listingId}`,
	};
}

function model(key: string): FilterModel {
	return { key, name: key };
}

interface PromptInfo {
	listingId: string;
	leaseId: string;
	sessionEpoch: number;
	text: string;
}

interface Behavior {
	onNew?: (session: FakeSession) => void;
	onPrompt?: (session: FakeSession, info: PromptInfo) => void;
}

function parsePrompt(text: string): PromptInfo {
	const listingId = /listingId: ([^;\s]+)/.exec(text)?.[1] ?? '';
	const leaseId = /leaseId: ([0-9a-f-]+)/.exec(text)?.[1] ?? '';
	const sessionEpoch = Number(/sessionEpoch: (\d+)/.exec(text)?.[1] ?? NaN);
	return { listingId, leaseId, sessionEpoch, text };
}

function decisionJson(info: PromptInfo, overrides: Record<string, unknown> = {}): string {
	return JSON.stringify({
		results: [{
			listingId: info.listingId,
			leaseId: info.leaseId,
			sessionEpoch: info.sessionEpoch,
			passed: true,
			flagged: false,
			flags: [],
			questions: ['Wie hoch ist die Kaution?'],
			...overrides,
		}],
	});
}

class FakeSession implements PoolSession {
	readonly model: FilterModel;
	readonly workDir: string;
	readonly files = new Map<string, string>();
	readonly sends: string[] = [];
	readonly promptInfos: PromptInfo[] = [];
	readonly offeredListingIds: string[] = [];
	closed = false;
	dismissals = 0;
	pane = '';
	currentChatId: string;
	private chatCount = 0;
	private events: LifecycleStreamEvent[] = [];
	private wake: (() => void) | null = null;
	private ended = false;
	private behavior: Behavior;

	constructor(modelValue: FilterModel, behavior: Behavior) {
		this.model = modelValue;
		this.behavior = behavior;
		this.workDir = `/work/${modelValue.key}`;
		this.currentChatId = `${modelValue.key}-chat-0`;
		this.files.set('AGENTS.md', '# filter task');
	}

	push(event: LifecycleStreamEvent): void {
		this.events.push(event);
		this.wake?.();
	}

	async *readEvents(): AsyncIterable<LifecycleStreamEvent> {
		while (true) {
			const next = this.events.shift();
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
			if (this.behavior.onNew) {
				this.behavior.onNew(this);
				return;
			}
			const oldId = this.currentChatId;
			this.chatCount += 1;
			this.currentChatId = `${this.model.key}-chat-${this.chatCount}`;
			this.push({ type: 'session_ended', sessionId: oldId, reason: 'session_switched' });
			this.push({ type: 'session_started', sessionId: this.currentChatId, cwd: this.workDir });
			this.push({ type: 'session_ready', sessionId: this.currentChatId });
			return;
		}
		const info = parsePrompt(text);
		this.promptInfos.push(info);
		this.offeredListingIds.push(info.listingId);
		if (this.behavior.onPrompt) {
			this.behavior.onPrompt(this, info);
			return;
		}
		this.files.set('output.json', decisionJson(info));
		this.push({ type: 'turn_completed', outcome: 'done' });
	}

	readFile(name: string): string | null {
		return this.files.get(name) ?? null;
	}

	deleteFile(name: string): void {
		this.files.delete(name);
	}

	capturePane(): string {
		return this.pane;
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

function makeLauncher(behaviors: Record<string, Behavior>) {
	const sessions: FakeSession[] = [];
	const launch = async (m: FilterModel): Promise<PoolSession> => {
		const session = new FakeSession(m, behaviors[m.key] ?? {});
		// A fresh Freebuff session opens with session_started then session_ready.
		session.push({ type: 'session_started', sessionId: session.currentChatId, cwd: session.workDir });
		session.push({ type: 'session_ready', sessionId: session.currentChatId });
		sessions.push(session);
		return session;
	};
	return { launch, sessions };
}

function tempDb(): { dir: string; dbPath: string } {
	const dir = mkdtempSync(join(tmpdir(), 'housing-queue-'));
	return { dir, dbPath: join(dir, 'filter-queue.sqlite') };
}

test('one offer per prompt, two distinct models per offer, /new before every prompt', async () => {
	const { launch, sessions } = makeLauncher({});
	const { dir, dbPath } = tempDb();
	try {
		const result = await runModelFilterQueue({
			candidates: [candidate('A'), candidate('B')],
			criteria: KARLSRUHE_HOUSING_CRITERIA,
			models: [model('m1'), model('m2')],
			dbPath,
			launch,
			generatedAt: (() => {
				let n = 0;
				return () => `2026-12-31T12:00:0${n++}.000Z`;
			})(),
		});

		assert.equal(result.halted, false);
		assert.equal(result.merge.enough, true);
		assert.deepEqual(result.merge.decisions.map((d) => [d.listingId, d.passed, d.models.length]), [
			['A', true, 2],
			['B', true, 2],
		]);
		for (const session of sessions) {
			assert.equal(session.sends[0], '/new', 'first lease of a fresh session sends /new first');
			for (let i = 0; i < session.sends.length; i += 2) {
				assert.equal(session.sends[i], '/new');
			}
			// each prompt mentions exactly one listingId
			for (const info of session.promptInfos) {
				assert.equal((info.text.match(/listingId:/g) ?? []).length, 1);
				assert.ok(info.leaseId.length > 0);
				assert.ok(Number.isInteger(info.sessionEpoch) && info.sessionEpoch >= 1);
			}
			// a session never receives the same offer twice
			assert.equal(new Set(session.offeredListingIds).size, session.offeredListingIds.length);
		}
		assert.equal(new Set(sessions.map((s) => s.model.key)).size, 2);
		assert.ok(sessions.every((s) => s.closed), 'all pool sessions close at the end');
		assert.equal(result.offers.filter((offer) => offer.state === 'decided').length, 2);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('stale output.json is removed after /new and a wrong leaseId fence fails the job', async () => {
	const { launch, sessions } = makeLauncher({
		m1: {
			onNew(session) {
				// Simulate a stale file from the previous lease that must not be reused.
				session.files.set('output.json', decisionJson({ listingId: 'A', leaseId: 'old', sessionEpoch: 0, text: '' }));
				const oldId = session.currentChatId;
				session.currentChatId = `${session.currentChatId}-next`;
				session.push({ type: 'session_ended', sessionId: oldId, reason: 'session_switched' });
				session.push({ type: 'session_started', sessionId: session.currentChatId, cwd: session.workDir });
				session.push({ type: 'session_ready', sessionId: session.currentChatId });
			},
			onPrompt(session, info) {
				// Wrong leaseId: valid JSON but a stale/foreign result.
				session.files.set('output.json', decisionJson(info, { leaseId: 'wrong-lease' }));
				session.push({ type: 'turn_completed', outcome: 'done' });
			},
		},
	});
	const { dir, dbPath } = tempDb();
	try {
		const result = await runModelFilterQueue({
			candidates: [candidate('A')],
			criteria: KARLSRUHE_HOUSING_CRITERIA,
			models: [model('m1'), model('m2')],
			replacementModels: [model('m3')],
			maxSeats: 3,
			dbPath,
			launch,
		});
		const offer = result.offers.find((o) => o.listingId === 'A');
		assert.ok(offer);
		assert.equal(offer.state, 'decided');
		assert.deepEqual(offer.decisions.map((d) => d.modelKey).sort(), ['m2', 'm3']);
		assert.deepEqual(offer.excludedModels, ['m1']);
		assert.ok(!offer.decisions.some((d) => d.modelKey === 'm1'));
		assert.ok(sessions.every((s) => s.closed));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('purchase_in_use frees the seat, skips that model and requeues for a replacement', async () => {
	const { launch, sessions } = makeLauncher({
		m1: {
			onPrompt(session) {
				session.push({ type: 'purchase_in_use' });
			},
		},
	});
	const { dir, dbPath } = tempDb();
	try {
		const result = await runModelFilterQueue({
			candidates: [candidate('A')],
			criteria: KARLSRUHE_HOUSING_CRITERIA,
			models: [model('m1'), model('m2')],
			replacementModels: [model('m3')],
			maxSeats: 3,
			dbPath,
			launch,
		});
		const offer = result.offers.find((o) => o.listingId === 'A');
		assert.ok(offer);
		assert.equal(offer.state, 'decided');
		assert.deepEqual(offer.decisions.map((d) => d.modelKey).sort(), ['m2', 'm3']);
		assert.ok(offer.excludedModels.includes('m1'));
		const m1 = sessions.find((s) => s.model.key === 'm1');
		assert.ok(m1);
		assert.equal(m1.dismissals, 1, 'takeover prompt is dismissed without Enter');
		assert.equal(m1.closed, true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('a /new that never becomes ready fails the lease without sending the offer', async () => {
	const { launch, sessions } = makeLauncher({
		m1: { onNew() {} },
	});
	const { dir, dbPath } = tempDb();
	try {
		const result = await runModelFilterQueue({
			candidates: [candidate('A')],
			criteria: KARLSRUHE_HOUSING_CRITERIA,
			models: [model('m1')],
			dbPath,
			launch,
			newContextTimeoutMs: 30,
			maxAttempts: 2,
		});
		const m1 = sessions.find((s) => s.model.key === 'm1');
		assert.ok(m1);
		assert.deepEqual(m1.sends, ['/new'], 'no offer prompt is sent into an unclear context');
		assert.equal(m1.closed, true);
		const offer = result.offers.find((o) => o.listingId === 'A');
		assert.ok(offer);
		assert.equal(offer.state, 'blocked');
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('attempt budget blocks an offer whose models keep returning bad output', async () => {
	const bad = {
		onPrompt(session: FakeSession) {
			session.files.set('output.json', 'not json');
			session.push({ type: 'turn_completed', outcome: 'done' });
		},
	};
	const { launch } = makeLauncher({ m1: bad, m2: bad, m3: bad });
	const { dir, dbPath } = tempDb();
	try {
		const result = await runModelFilterQueue({
			candidates: [candidate('A')],
			criteria: KARLSRUHE_HOUSING_CRITERIA,
			models: [model('m1'), model('m2')],
			replacementModels: [model('m3')],
			maxSeats: 4,
			maxAttempts: 2,
			dbPath,
			launch,
		});
		const offer = result.offers.find((o) => o.listingId === 'A');
		assert.ok(offer);
		assert.equal(offer.state, 'blocked');
		assert.equal(offer.attempts, 2);
		assert.equal(offer.decisions.length, 0);
		assert.equal(result.blockedListingIds.includes('A'), true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('a usage-policy block stops the whole queue and closes all sessions', async () => {
	const { launch, sessions } = makeLauncher({
		m1: {
			onPrompt(session) {
				session.pane = 'Freebuff did not send this message because it looks like scripted or automated use, which is not allowed by the usage policy. Strikes reset at midnight UTC.';
				session.push({ type: 'turn_completed', outcome: 'error' });
			},
		},
	});
	const { dir, dbPath } = tempDb();
	try {
		const result = await runModelFilterQueue({
			candidates: [candidate('A'), candidate('B')],
			criteria: KARLSRUHE_HOUSING_CRITERIA,
			models: [model('m1'), model('m2')],
			dbPath,
			launch,
			newContextTimeoutMs: 30,
			turnTimeoutMs: 500,
		});
		assert.equal(result.halted, true);
		assert.match(result.haltReason ?? '', /usage-policy block/);
		assert.ok(sessions.every((s) => s.closed), 'all sessions close on a policy block');
		const offerB = result.offers.find((o) => o.listingId === 'B');
		assert.equal(offerB?.decisions.length, 0);
		assert.ok(offerB?.attempts === 0, 'queued offer after the block is not sent');
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('attempt cap bounds the lease count: no leaked seat and no lost vote at attempts=3 of maxAttempts=4', async () => {
	const { dir, dbPath } = tempDb();
	try {
		// Offer A already spent 3 of 4 attempts on three earlier failed models.
		const seed = new OfferQueue({ dbPath, maxAttempts: 4, minModels: 2 });
		seed.addOffer(candidate('A'));
		for (const key of ['x1', 'x2', 'x3']) {
			assert.equal(seed.claimLease('A', key, `old-${key}`), true);
			seed.failLease('A', key);
		}
		const seeded = seed.getOffer('A');
		assert.equal(seeded?.attempts, 3);
		assert.equal(seeded?.state, 'pending');
		seed.close();

		const { launch, sessions } = makeLauncher({});
		const result = await runModelFilterQueue({
			candidates: [candidate('A'), candidate('B')],
			criteria: KARLSRUHE_HOUSING_CRITERIA,
			models: [model('m1'), model('m2')],
			dbPath,
			launch,
			maxAttempts: 4,
		});
		const offerA = result.offers.find((o) => o.listingId === 'A');
		assert.ok(offerA);
		assert.equal(offerA.attempts, 4, 'A uses its last attempt, not two more');
		assert.equal(offerA.decisions.length, 1, 'the one valid vote is recorded, not lost');
		assert.equal(offerA.state, 'blocked', 'a blocked offer stays blocked after a late decision');
		// The seat that was not needed must stay usable for the next offer.
		const offerB = result.offers.find((o) => o.listingId === 'B');
		assert.ok(offerB);
		assert.equal(offerB.state, 'decided');
		assert.deepEqual(offerB.decisions.map((d) => d.modelKey).sort(), ['m1', 'm2']);
		// Each model received A at most once; only one model was asked about A.
		const askedA = sessions.filter((s) => s.offeredListingIds.includes('A'));
		assert.equal(askedA.length, 1);
		assert.ok(sessions.every((s) => s.closed));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('a failed replacement launch does not use up the seat cap', async () => {
	const { launch, sessions } = makeLauncher({
		m1: {
			onPrompt(session) {
				session.push({ type: 'purchase_in_use' });
			},
		},
	});
	const launchWithFailure = async (m: FilterModel): Promise<PoolSession> => {
		if (m.key === 'm3') throw new Error('replacement launch failed');
		return launch(m);
	};
	const { dir, dbPath } = tempDb();
	try {
		const result = await runModelFilterQueue({
			candidates: [candidate('A')],
			criteria: KARLSRUHE_HOUSING_CRITERIA,
			models: [model('m1'), model('m2')],
			replacementModels: [model('m3'), model('m4')],
			maxSeats: 3,
			dbPath,
			launch: launchWithFailure,
		});
		const offer = result.offers.find((o) => o.listingId === 'A');
		assert.ok(offer);
		assert.equal(offer.state, 'decided');
		assert.deepEqual(offer.decisions.map((d) => d.modelKey).sort(), ['m2', 'm4']);
		assert.equal(result.selectedModels.includes('m3'), false);
		assert.equal(result.selectedModels.includes('m4'), true);
		assert.ok(sessions.every((s) => s.closed));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('the policy-refusal parser accepts both server wordings without requiring UTC', () => {
	const current = 'Error Freebuff did not send this message because it looks like scripted or automated use, which is not allowed by the usage policy. Strikes reset at midnight UTC.';
	const older = 'Error Freebuff did not send this message to the model. It breaks the usage policy (Scripted or automated use): it counts as strike 1 today. Strikes reset at midnight, when your daily hours refill.';
	const parsedCurrent = usagePolicyMessage(current);
	const parsedOlder = usagePolicyMessage(older);
	assert.ok(parsedCurrent && /did not send this message/.test(parsedCurrent));
	assert.ok(parsedOlder && /breaks the usage policy/.test(parsedOlder));
	assert.ok(parsedOlder && /strike 1 today/.test(parsedOlder));
	assert.ok(parsedOlder && /Strikes reset at midnight/.test(parsedOlder));
	assert.equal(/UTC/.test(parsedOlder ?? ''), false, 'no hard-coded UTC');
	assert.equal(usagePolicyMessage('all good, no refusal here'), null);
});

test('restart resumes a leased offer without repeating a recorded vote', async () => {
	const { dir, dbPath } = tempDb();
	try {
		const first = new OfferQueue({ dbPath, maxAttempts: 4 });
		first.addOffer(candidate('A'));
		assert.equal(first.claimLease('A', 'm1', 'old-lease-1'), true);
		first.recordDecision('A', 'm1', {
			listingId: 'A',
			passed: true,
			flagged: false,
			flags: [],
			questions: [],
		}, 'old-lease-1');
		assert.equal(first.claimLease('A', 'm2', 'old-lease-2'), true);
		first.close();

		const { launch, sessions } = makeLauncher({});
		const result = await runModelFilterQueue({
			candidates: [candidate('A')],
			criteria: KARLSRUHE_HOUSING_CRITERIA,
			models: [model('m1'), model('m2')],
			dbPath,
			launch,
		});
		const offer = result.offers.find((o) => o.listingId === 'A');
		assert.ok(offer);
		assert.equal(offer.state, 'decided');
		assert.deepEqual(offer.decisions.map((d) => d.modelKey).sort(), ['m1', 'm2']);
		// m1 already voted for A: it must not be asked again for A.
		const m1 = sessions.find((s) => s.model.key === 'm1');
		assert.ok(m1);
		assert.ok(!m1.offeredListingIds.includes('A'));
		const m2 = sessions.find((s) => s.model.key === 'm2');
		assert.ok(m2);
		assert.deepEqual(m2.offeredListingIds, ['A']);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
