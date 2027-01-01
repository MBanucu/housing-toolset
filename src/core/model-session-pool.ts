// Session/model supervisor for the housing model filter.
//
// The supervisor is the only owner of model admission, session lifecycle and
// pane writes. It keeps one warm session per admitted model (bounded pool,
// one session per model, never more sessions than seats). The coordinator
// leases a seat through `lease()`, receives a lease bound to one offer,
// `leaseId` and `sessionEpoch`, then submits the one-offer prompt through
// `runLease()`. The supervisor alone types `/new` and prompts into panes and
// closes sessions.
//
// `/new` contract (from the Freebuff source, cli/src/commands/command-registry.ts
// and cli/src/lifecycle/session-facts.ts): `/new` rotates the chat id, so the
// v2 lifecycle stream emits `session_ended` (reason session_switched) for the
// old id, then `session_started` for a new session id, then `session_ready`
// for that same new id. The supervisor waits for the new `session_started` +
// `session_ready` pair before it sends any offer prompt. The work dir and
// AGENTS.md stay across `/new` because `/new` only clears the chat state.

import { randomUUID } from 'node:crypto';
import type { CommandRunner, LifecycleStreamEvent } from './freebuff-live-session.ts';
import { usagePolicyMessage, type FilterModel } from './live-model-filter.ts';

export { usagePolicyMessage };

export const FILTER_OUTPUT_FILE = 'output.json';
export const FILTER_SESSION_LABEL_PREFIX = 'fbh-';

export type PoolSlotState =
	| 'cold'
	| 'launching'
	| 'idle'
	| 'resetting'
	| 'prompting'
	| 'recycling'
	| 'dead'
	| 'bound'
	| 'halted';

export interface PoolSession {
	readonly workDir?: string;
	sendPrompt(text: string): Promise<void>;
	readEvents(): AsyncIterable<LifecycleStreamEvent>;
	readFile(name: string): string | null;
	deleteFile?(name: string): void;
	capturePane?(): string;
	dismissTakeover(): Promise<void>;
	close(): Promise<void>;
}

export interface SessionLease {
	leaseId: string;
	model: FilterModel;
	listingId: string;
	/** Monotonic per-seat context epoch, bumped after every successful /new. */
	sessionEpoch: number;
	sessionId: string | null;
	slotId: string;
}

export interface LeaseRunResult {
	ok: boolean;
	raw?: string;
	reason?: string;
	policyBlocked?: boolean;
	purchaseInUse?: boolean;
}

export interface PoolSlotSnapshot {
	slotId: string;
	modelKey: string;
	modelName: string;
	state: PoolSlotState;
	leaseId: string | null;
	listingId: string | null;
	sessionEpoch: number;
	sessionId: string | null;
	offeredListingIds: string[];
	lastError: string | null;
}

export interface SessionPoolOptions {
	models: FilterModel[];
	/** Create one live session for a model (injected; fake in tests). */
	launch: (model: FilterModel) => Promise<PoolSession>;
	/** Hard upper bound on seats in this pool (one session per model). */
	maxSeats?: number;
	newContextTimeoutMs?: number;
	turnTimeoutMs?: number;
	outputRetryCount?: number;
	outputRetryDelayMs?: number;
	/** Close stale panes from a previous run before new panes open. */
	cleanupStale?: () => Promise<void> | void;
}

interface Slot {
	slotId: string;
	model: FilterModel;
	session: PoolSession | null;
	sessionId: string | null;
	epoch: number;
	state: PoolSlotState;
	leaseId: string | null;
	listingId: string | null;
	offered: Set<string>;
	events: LifecycleStreamEvent[];
	waiters: Set<() => void>;
	streamEnded: boolean;
	streamError: string | null;
	lastError: string | null;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPurchaseInUseEvent(event: LifecycleStreamEvent): boolean {
	return event.type === 'purchase_in_use' || event.state === 'blocked_purchase_in_use';
}

function sameSessionId(event: LifecycleStreamEvent, sessionId: string): boolean {
	return typeof event.sessionId !== 'string' || event.sessionId === sessionId;
}

/**
 * Close herdr workspaces left over from a previous filter run. Filter
 * sessions use `fbh-<pid>-<rand>` workspace labels, so only those are
 * closed. Returns the number of workspaces closed.
 */
export function closeStaleHerdrFilterWorkspaces(herdrRunner: CommandRunner): number {
	const listed = herdrRunner(['workspace', 'list']);
	if (listed.status !== 0) return 0;
	let parsed: { result?: { workspaces?: Array<{ workspace_id?: string; label?: string }> } };
	try {
		parsed = JSON.parse(listed.stdout) as typeof parsed;
	} catch {
		return 0;
	}
	let closed = 0;
	for (const workspace of parsed.result?.workspaces ?? []) {
		if (typeof workspace.label !== 'string' || !workspace.label.startsWith(FILTER_SESSION_LABEL_PREFIX)) continue;
		if (typeof workspace.workspace_id !== 'string') continue;
		const result = herdrRunner(['workspace', 'close', workspace.workspace_id]);
		if (result.status === 0) closed += 1;
	}
	return closed;
}

export class ModelSessionPool {
	private readonly launch: (model: FilterModel) => Promise<PoolSession>;
	private readonly maxSeats: number;
	private readonly newContextTimeoutMs: number;
	private readonly turnTimeoutMs: number;
	private readonly outputRetryCount: number;
	private readonly outputRetryDelayMs: number;
	private readonly cleanupStale?: () => Promise<void> | void;
	private readonly slots: Slot[] = [];
	private readonly seenModelKeys = new Set<string>();
	private haltReason: string | null = null;
	private closed = false;

	constructor(options: SessionPoolOptions) {
		this.launch = options.launch;
		this.maxSeats = options.maxSeats ?? 4;
		this.newContextTimeoutMs = options.newContextTimeoutMs ?? 30_000;
		this.turnTimeoutMs = options.turnTimeoutMs ?? 240_000;
		this.outputRetryCount = options.outputRetryCount ?? 10;
		this.outputRetryDelayMs = options.outputRetryDelayMs ?? 300;
		this.cleanupStale = options.cleanupStale;
		for (const model of options.models) {
			if (this.seenModelKeys.has(model.key)) continue;
			if (this.activeSeats() >= this.maxSeats) break;
			this.seenModelKeys.add(model.key);
			this.slots.push(this.makeSlot(model));
		}
	}

	private makeSlot(model: FilterModel): Slot {
		return {
			slotId: `${model.key}:${this.slots.length + 1}`,
			model,
			session: null,
			sessionId: null,
			epoch: 0,
			state: 'cold',
			leaseId: null,
			listingId: null,
			offered: new Set(),
			events: [],
			waiters: new Set(),
			streamEnded: false,
			streamError: null,
			lastError: null,
		};
	}

	get halted(): boolean {
		return this.haltReason !== null;
	}

	get haltMessage(): string | null {
		return this.haltReason;
	}

	get isClosed(): boolean {
		return this.closed;
	}

	snapshot(): PoolSlotSnapshot[] {
		return this.slots.map((slot) => ({
			slotId: slot.slotId,
			modelKey: slot.model.key,
			modelName: slot.model.name,
			state: slot.state,
			leaseId: slot.leaseId,
			listingId: slot.listingId,
			sessionEpoch: slot.epoch,
			sessionId: slot.sessionId,
			offeredListingIds: [...slot.offered],
			lastError: slot.lastError,
		}));
	}

	seats(): Array<{ modelKey: string; state: PoolSlotState }> {
		return this.slots.map((slot) => ({ modelKey: slot.model.key, state: slot.state }));
	}

	hasSeat(modelKey: string): boolean {
		return this.slots.some((slot) => slot.model.key === modelKey);
	}

	/** True when this model key already had a seat in this pool (alive or failed). */
	hasTriedModel(modelKey: string): boolean {
		return this.seenModelKeys.has(modelKey);
	}

	/** Seats that can still take work: not dead and not held by purchase_in_use. */
	private activeSeats(): number {
		return this.slots.filter((slot) => slot.state !== 'dead' && slot.state !== 'bound').length;
	}

	/** True when another replacement seat may be admitted. */
	canAddSeat(): boolean {
		return !this.closed && !this.halted && this.activeSeats() < this.maxSeats;
	}

	/** Close stale panes, then launch one session per model (no probes beside the pool). */
	async start(): Promise<void> {
		if (this.cleanupStale) {
			try {
				await this.cleanupStale();
			} catch {
				// Best effort cleanup; a failed cleanup must not block the pool.
			}
		}
		for (const slot of this.slots) {
			await this.launchSlot(slot);
		}
	}

	/**
	 * Add one replacement seat from the remaining candidate models. Bounded
	 * by maxSeats and one seat per model key. The seat is launched and
	 * admitted on itself (no separate probe session). Returns the model when
	 * the seat became idle, else null.
	 */
	async addSeat(model: FilterModel): Promise<FilterModel | null> {
		if (!this.canAddSeat()) return null;
		if (this.seenModelKeys.has(model.key)) return null;
		this.seenModelKeys.add(model.key);
		const slot = this.makeSlot(model);
		this.slots.push(slot);
		await this.launchSlot(slot);
		if (slot.state !== 'idle') {
			// A failed launch recycles to `dead`; dead and bound seats do not
			// count toward maxSeats, so later replacements can still fill the pool.
			await this.recycle(slot, slot.lastError ?? 'replacement seat failed');
			return null;
		}
		return model;
	}

	private async pump(slot: Slot, session: PoolSession): Promise<void> {
		try {
			for await (const event of session.readEvents()) {
				slot.events.push(event);
				if (event.type === 'session_started' && typeof event.sessionId === 'string') {
					slot.sessionId = event.sessionId;
				}
				for (const wake of [...slot.waiters]) wake();
			}
		} catch (error) {
			slot.streamError = String(error instanceof Error ? error.message : error);
		} finally {
			slot.streamEnded = true;
			for (const wake of [...slot.waiters]) wake();
		}
	}

	private async waitEvent(
		slot: Slot,
		fromIndex: number,
		predicate: (event: LifecycleStreamEvent) => boolean,
		timeoutMs: number,
		label: string,
	): Promise<{ index: number; event: LifecycleStreamEvent }> {
		const started = Date.now();
		while (true) {
			for (let i = fromIndex; i < slot.events.length; i += 1) {
				if (predicate(slot.events[i])) return { index: i, event: slot.events[i] };
			}
			if (slot.streamEnded) {
				throw new Error(`session stream ended while waiting for ${label}${slot.streamError ? `: ${slot.streamError}` : ''}`);
			}
			const remaining = timeoutMs - (Date.now() - started);
			if (remaining <= 0) throw new Error(`timed out waiting for ${label}`);
			await new Promise<void>((resolve) => {
				let settled = false;
				const wake = () => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					slot.waiters.delete(wake);
					resolve();
				};
				const timer = setTimeout(wake, remaining);
				timer.unref?.();
				slot.waiters.add(wake);
			});
		}
	}

	private async launchSlot(slot: Slot): Promise<void> {
		if (slot.session && slot.state === 'idle') return;
		slot.state = 'launching';
		slot.events = [];
		slot.streamEnded = false;
		slot.streamError = null;
		slot.sessionId = null;
		slot.lastError = null;
		try {
			const session = await this.launch(slot.model);
			slot.session = session;
			void this.pump(slot, session);
			const startedEvent = await this.waitEvent(
				slot,
				0,
				(event) => event.type === 'session_started' && typeof event.sessionId === 'string',
				this.newContextTimeoutMs,
				'initial session_started',
			);
			const sessionId = String(startedEvent.event.sessionId);
			await this.waitEvent(
				slot,
				startedEvent.index + 1,
				(event) => event.type === 'session_ready' && sameSessionId(event, sessionId),
				this.newContextTimeoutMs,
				'initial session_ready',
			);
			slot.sessionId = sessionId;
			slot.state = 'idle';
		} catch (error) {
			slot.lastError = String(error instanceof Error ? error.message : error);
			await this.recycle(slot, slot.lastError);
		}
	}

	private async recycle(slot: Slot, reason: string, nextState: PoolSlotState = 'dead'): Promise<void> {
		const session = slot.session;
		slot.lastError = reason;
		slot.leaseId = null;
		slot.listingId = null;
		slot.session = null;
		slot.state = nextState;
		if (nextState === 'dead' || nextState === 'bound' || nextState === 'halted') slot.sessionId = null;
		if (session) {
			try {
				await session.close();
			} catch {
				// Best effort close.
			}
		}
	}

	/**
	 * Stop all dispatch and close every session. Used on a usage-policy block.
	 */
	async halt(reason: string): Promise<void> {
		if (this.haltReason === null) this.haltReason = reason;
		const sessions = this.slots.map((slot) => slot.session).filter((session): session is PoolSession => session !== null);
		for (const slot of this.slots) {
			slot.leaseId = null;
			slot.listingId = null;
			slot.session = null;
			if (slot.state !== 'dead') slot.state = 'halted';
		}
		await Promise.allSettled(sessions.map((session) => session.close()));
	}

	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		const sessions = this.slots.map((slot) => slot.session).filter((session): session is PoolSession => session !== null);
		for (const slot of this.slots) {
			slot.leaseId = null;
			slot.listingId = null;
			slot.session = null;
			if (slot.state !== 'dead' && slot.state !== 'bound') slot.state = 'halted';
		}
		await Promise.allSettled(sessions.map((session) => session.close()));
	}

	/**
	 * Lease one idle seat for `listingId`. The seat must not have been offered
	 * this listing before and its model must not be in `excludedModels`.
	 * Before the lease is returned the supervisor sends `/new`, waits for the
	 * new `session_started` + `session_ready` pair, deletes any stale
	 * output.json and bumps the seat's session epoch. On a `/new` failure or
	 * timeout the seat is recycled and no offer is sent.
	 */
	async lease(options: { listingId: string; excludedModels: ReadonlySet<string> }): Promise<SessionLease | null> {
		if (this.closed || this.halted) return null;
		while (true) {
			const slot = this.slots.find((candidate) =>
				candidate.state === 'idle'
				&& candidate.session !== null
				&& !options.excludedModels.has(candidate.model.key)
				&& !candidate.offered.has(options.listingId),
			);
			if (!slot) return null;
			slot.state = 'resetting';
			slot.listingId = options.listingId;
			try {
				const sessionId = await this.resetContext(slot);
				const leaseId = randomUUID();
				slot.epoch += 1;
				slot.sessionId = sessionId ?? slot.sessionId;
				slot.offered.add(options.listingId);
				slot.leaseId = leaseId;
				slot.state = 'prompting';
				return {
					leaseId,
					model: slot.model,
					listingId: options.listingId,
					sessionEpoch: slot.epoch,
					sessionId: slot.sessionId,
					slotId: slot.slotId,
				};
			} catch (error) {
				const policy = usagePolicyMessage(slot.session?.capturePane?.());
				if (policy) {
					await this.halt(`Freebuff usage-policy block: ${policy}`);
					return null;
				}
				await this.recycle(slot, String(error instanceof Error ? error.message : error));
				// Try another idle seat for the same offer.
			}
		}
	}

	/**
	 * Return a lease that was never prompted (for example a queue claim that
	 * was refused) to the pool so the seat can take other work. The offer is
	 * removed from the seat's offered set because no prompt was sent.
	 */
	releaseLease(lease: SessionLease): boolean {
		const slot = this.slots.find((candidate) => candidate.slotId === lease.slotId);
		if (!slot || slot.leaseId !== lease.leaseId || slot.state !== 'prompting') return false;
		slot.state = 'idle';
		slot.leaseId = null;
		slot.listingId = null;
		slot.offered.delete(lease.listingId);
		return true;
	}

	/**
	 * Send `/new` to the seat and wait for the new context:
	 *   session_started with a session id different from the old one,
	 *   then session_ready for that same new id.
	 * Afterwards remove stale output.json (file fence) before any prompt.
	 */
	private async resetContext(slot: Slot): Promise<string | null> {
		const session = slot.session;
		if (!session) throw new Error('seat has no session');
		const previousSessionId = slot.sessionId;
		const before = slot.events.length;
		await session.sendPrompt('/new');
		const started = await this.waitEvent(
			slot,
			before,
			(event) => event.type === 'session_started'
				&& typeof event.sessionId === 'string'
				&& event.sessionId !== previousSessionId,
			this.newContextTimeoutMs,
			'/new session_started',
		);
		const newSessionId = String(started.event.sessionId);
		await this.waitEvent(
			slot,
			started.index + 1,
			(event) => event.type === 'session_ready' && event.sessionId === newSessionId,
			this.newContextTimeoutMs,
			'/new session_ready',
		);
		if (session.deleteFile) {
			session.deleteFile(FILTER_OUTPUT_FILE);
		}
		if (session.readFile(FILTER_OUTPUT_FILE)) {
			throw new Error('stale output.json is still present after /new');
		}
		return newSessionId;
	}

	/**
	 * Submit one one-offer prompt on a current lease and read the fenced
	 * output. Only the supervisor types into the pane. The lease ends when
	 * the turn finishes, errors, or the seat is closed.
	 */
	async runLease(lease: SessionLease, prompt: string): Promise<LeaseRunResult> {
		if (this.halted) {
			return { ok: false, reason: this.haltReason ?? 'pool halted', policyBlocked: this.haltReason?.startsWith('Freebuff usage-policy') };
		}
		const slot = this.slots.find((candidate) => candidate.slotId === lease.slotId);
		if (!slot || slot.leaseId !== lease.leaseId || slot.state !== 'prompting' || !slot.session) {
			return { ok: false, reason: 'lease is not current' };
		}
		const session = slot.session;
		const before = slot.events.length;
		try {
			await session.sendPrompt(prompt);
		} catch (error) {
			await this.recycle(slot, String(error instanceof Error ? error.message : error));
			return { ok: false, reason: String(error instanceof Error ? error.message : error) };
		}
		try {
			const settled = await this.waitEvent(
				slot,
				before,
				(event) =>
					isPurchaseInUseEvent(event)
					|| event.type === 'turn_completed'
					|| event.type === 'turn_finished'
					|| event.type === 'turn_blocked'
					|| event.type === 'session_ended',
				this.turnTimeoutMs,
				'filter turn completion',
			);
			const event = settled.event;
			if (isPurchaseInUseEvent(event)) {
				try {
					await session.dismissTakeover();
				} catch {
					// Best effort escape; never press Enter.
				}
				await this.recycle(slot, 'purchase_in_use', 'bound');
				return { ok: false, reason: 'purchase_in_use', purchaseInUse: true };
			}
			if (event.type === 'session_ended') {
				const reason = `session ended: ${String(event.reason ?? 'unknown')}`;
				await this.recycle(slot, reason);
				return { ok: false, reason };
			}
			if (event.type === 'turn_blocked') {
				const policy = usagePolicyMessage(session.capturePane?.());
				if (policy) {
					await this.halt(`Freebuff usage-policy block: ${policy}`);
					return { ok: false, reason: `Freebuff usage-policy block: ${policy}`, policyBlocked: true };
				}
				const reason = `turn blocked: ${String(event.kind ?? 'unknown')}`;
				await this.recycle(slot, reason);
				return { ok: false, reason };
			}
			if (event.outcome && event.outcome !== 'done') {
				const policy = usagePolicyMessage(session.capturePane?.());
				if (policy) {
					await this.halt(`Freebuff usage-policy block: ${policy}`);
					return { ok: false, reason: `Freebuff usage-policy block: ${policy}`, policyBlocked: true };
				}
				const reason = `filter turn ended with outcome ${event.outcome}`;
				await this.recycle(slot, reason);
				return { ok: false, reason };
			}
			let raw: string | null = null;
			for (let attempt = 0; attempt < this.outputRetryCount; attempt += 1) {
				raw = session.readFile(FILTER_OUTPUT_FILE);
				if (raw) break;
				await sleep(this.outputRetryDelayMs);
			}
			if (!raw) {
				const reason = 'filter session did not write output.json';
				await this.recycle(slot, reason);
				return { ok: false, reason };
			}
			slot.state = 'idle';
			slot.leaseId = null;
			slot.listingId = null;
			return { ok: true, raw };
		} catch (error) {
			const policy = usagePolicyMessage(session.capturePane?.());
			if (policy) {
				await this.halt(`Freebuff usage-policy block: ${policy}`);
				return { ok: false, reason: `Freebuff usage-policy block: ${policy}`, policyBlocked: true };
			}
			const reason = String(error instanceof Error ? error.message : error);
			await this.recycle(slot, reason);
			return { ok: false, reason };
		}
	}
}
