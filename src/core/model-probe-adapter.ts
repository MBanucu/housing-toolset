// Probe adapter: launches one Freebuff session per model, triggers admission by
// sending a (preflight) prompt, and reads the v2 lifecycle stream from that
// session's private socket. A `purchase_in_use` event (or
// `state: blocked_purchase_in_use`) means the seat is held: we Esc out, close
// the session and skip the model. We never press Enter on a takeover prompt.
//
// The launcher and the socket reader are injectable so the decision logic is
// testable without a live Freebuff install.

export interface LifecycleEvent {
	type: string;
	state?: string;
	status?: string;
	[key: string]: unknown;
}

export interface SessionHandle {
	readonly modelId: string;
	readonly socketPath?: string;
	sendPrompt(text: string): Promise<void>;
	readEvents(): AsyncIterable<LifecycleEvent>;
	dismissTakeover(): Promise<void>;
	close(): Promise<void>;
	capturePane?(): string;
}

export interface ProbeSessionLauncher {
	launch(modelId: string): Promise<SessionHandle>;
}

export interface ProbeAdapterOptions {
	launcher: ProbeSessionLauncher;
	prompt: string;
	timeoutMs?: number;
}

export type ModelProbe = (modelId: string) => Promise<{
	available: boolean;
	reason?: string;
	policyBlocked?: boolean;
}>;

function isPurchaseInUse(event: LifecycleEvent): boolean {
	if (event.type === 'purchase_in_use') return true;
	if (event.state === 'blocked_purchase_in_use') return true;
	return false;
}

function isAdmitted(event: LifecycleEvent): boolean {
	if (event.type !== 'turn_completed' && event.type !== 'turn_finished') return false;
	if (event.outcome === 'error' || event.outcome === 'cancelled') return false;
	return event.outcome === 'done' || event.outcome === undefined;
}



function isPolicyBlocked(pane: string | undefined): boolean {
	if (!pane) return false;
	const normalized = pane.replace(/\s+/g, ' ');
	return /usage policy|scripted or automated use/i.test(normalized);
}

export function createProbeAdapter(options: ProbeAdapterOptions): ModelProbe {
	const { launcher, prompt, timeoutMs = 30_000 } = options;
	return async (modelId: string): Promise<{ available: boolean; reason?: string; policyBlocked?: boolean }> => {
		let session: SessionHandle;
		try {
			session = await launcher.launch(modelId);
		} catch (error) {
			return { available: false, reason: `launch error: ${String(error)}` };
		}

		const probePromise = (async () => {
			const iterator = session.readEvents()[Symbol.asyncIterator]();
			let promptSent = false;
			try {
				while (true) {
					const next = await iterator.next();
					if (next.done) {
						return { available: false, reason: 'stream ended without admission' };
					}
					const event = next.value as LifecycleEvent;

					if (isPurchaseInUse(event)) {
						await session.dismissTakeover();
						await session.close();
						return { available: false, reason: 'purchase_in_use' };
					}

					if (!promptSent) {
						if (event.type === 'session_ready') {
							await session.sendPrompt(prompt);
							promptSent = true;
						}
						continue;
					}

					if (isAdmitted(event)) {
						await session.close();
						return { available: true };
					}
					if (event.type === 'turn_completed' || event.type === 'turn_finished') {
						const policyBlocked = isPolicyBlocked(session.capturePane?.());
						await session.close();
						return {
							available: false,
							reason: policyBlocked ? 'Freebuff usage-policy block' : `turn ${event.outcome ?? 'failed'}`,
							policyBlocked,
						};
					}
				}
			} catch (error) {
				const policyBlocked = isPolicyBlocked(session.capturePane?.());
				try { await session.close(); } catch {}
				return {
					available: false,
					reason: policyBlocked ? 'Freebuff usage-policy block' : `probe error: ${String(error)}`,
					policyBlocked,
				};
			}
		})();

		const timeoutPromise = new Promise<{ available: boolean; reason?: string; policyBlocked?: boolean }>((resolve) => {
			setTimeout(() => resolve({ available: false, reason: 'probe timeout' }), timeoutMs);
		});

		const result = await Promise.race([probePromise, timeoutPromise]);
		if (result.reason === 'probe timeout') {
			try { await session.close(); } catch {}
		}
		return result;
	};
}
