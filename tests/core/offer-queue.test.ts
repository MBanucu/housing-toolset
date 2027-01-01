import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { FilterCandidate } from '../../src/core/live-model-filter.ts';
import { OfferQueue } from '../../src/core/offer-queue.ts';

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

function decision(listingId: string, passed = true) {
	return {
		listingId,
		passed,
		flagged: !passed,
		flags: passed ? [] : ['explicit rule'],
		questions: [],
	};
}

function withDir(fn: (dbPath: string) => void): void {
	const dir = mkdtempSync(join(tmpdir(), 'housing-offer-queue-'));
	try {
		fn(join(dir, 'queue.sqlite'));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test('offer is decided only by two distinct model decisions and never overwrites one', () => {
	withDir((dbPath) => {
		const queue = new OfferQueue({ dbPath, maxAttempts: 4, minModels: 2 });
		try {
			queue.addOffer(candidate('A'));
			queue.addOffer(candidate('A')); // idempotent
			assert.equal(queue.listOffers().length, 1);
			const offer = queue.nextLeasable();
			assert.equal(offer?.listingId, 'A');
			assert.equal(queue.claimLease('A', 'm1', 'l1'), true);
			assert.equal(queue.claimLease('A', 'm1', 'l2'), false, 'same model cannot claim twice');
			queue.recordDecision('A', 'm1', decision('A'), 'l1');
			assert.equal(queue.getOffer('A')?.state, 'partially_decided');
			// A second decision for m1 never overwrites the first one.
			queue.recordDecision('A', 'm1', decision('A', false), 'l1');
			assert.equal(queue.getOffer('A')?.decisions.length, 1);
			assert.equal(queue.getOffer('A')?.decisions[0].decision.passed, true);
			assert.equal(queue.claimLease('A', 'm2', 'l3'), true);
			queue.recordDecision('A', 'm2', decision('A'), 'l3');
			const done = queue.getOffer('A');
			assert.equal(done?.state, 'decided');
			assert.deepEqual(done?.decisions.map((d) => d.modelKey).sort(), ['m1', 'm2']);
			assert.equal(queue.nextLeasable(), null);
		} finally {
			queue.close();
		}
	});
});

test('a failed model is excluded for that offer only and counts against the attempt cap', () => {
	withDir((dbPath) => {
		const queue = new OfferQueue({ dbPath, maxAttempts: 2, minModels: 2 });
		try {
			queue.addOffer(candidate('A'));
			queue.addOffer(candidate('B'));
			assert.equal(queue.claimLease('A', 'm1', 'l1'), true);
			assert.equal(queue.claimLease('B', 'm1', 'l2'), true, 'exclusion is per offer');
			queue.failLease('A', 'm1');
			queue.failLease('B', 'm1');
			assert.deepEqual(queue.excludedFor('A'), new Set(['m1']));
			assert.deepEqual(queue.excludedFor('B'), new Set(['m1']));
			// m1 is excluded for A, but m2 is still allowed and can finish it.
			assert.equal(queue.claimLease('A', 'm1', 'l3'), false);
			assert.equal(queue.claimLease('A', 'm2', 'l4'), true);
			queue.recordDecision('A', 'm2', decision('A'), 'l4');
			assert.equal(queue.getOffer('A')?.state, 'partially_decided');
			// Attempt budget 2 is spent on B: the next failure blocks it.
			assert.equal(queue.claimLease('B', 'm3', 'l5'), true);
			queue.failLease('B', 'm3');
			assert.equal(queue.getOffer('B')?.state, 'blocked');
			assert.equal(queue.nextLeasable(), null);
		} finally {
			queue.close();
		}
	});
});

test('a late decision on a blocked offer is kept but does not reopen it', () => {
	withDir((dbPath) => {
		const queue = new OfferQueue({ dbPath, maxAttempts: 1, minModels: 2 });
		try {
			queue.addOffer(candidate('A'));
			assert.equal(queue.claimLease('A', 'm1', 'l1'), true);
			queue.failLease('A', 'm1');
			assert.equal(queue.getOffer('A')?.state, 'blocked');
			const after = queue.recordDecision('A', 'm2', decision('A'), 'l2');
			assert.equal(after?.state, 'blocked');
			assert.deepEqual(after?.decisions.map((d) => d.modelKey), ['m2']);
			assert.equal(queue.nextLeasable(), null);
		} finally {
			queue.close();
		}
	});
});

test('recoverLeases returns leased offers to pending or partially_decided', () => {
	withDir((dbPath) => {
		const queue = new OfferQueue({ dbPath, maxAttempts: 4, minModels: 2 });
		try {
			queue.addOffer(candidate('A'));
			queue.addOffer(candidate('B'));
			queue.claimLease('A', 'm1', 'l1');
			queue.claimLease('B', 'm1', 'l2');
			queue.recordDecision('B', 'm1', decision('B'), 'l2');
			queue.claimLease('B', 'm2', 'l3');
			assert.equal(queue.getOffer('A')?.state, 'leased');
			assert.equal(queue.getOffer('B')?.state, 'leased');
			assert.equal(queue.recoverLeases(), 2);
			assert.equal(queue.getOffer('A')?.state, 'pending');
			assert.equal(queue.getOffer('B')?.state, 'partially_decided');
			assert.equal(queue.getOffer('A')?.leaseId, null);
			assert.equal(queue.recoverLeases(), 0);
		} finally {
			queue.close();
		}
	});
});
