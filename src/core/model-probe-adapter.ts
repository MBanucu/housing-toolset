// Probe adapter: launches one Freebuff session per model, triggers admission by
// sending a (preflight) prompt, and reads the v2 lifecycle stream from that
// session's private socket. A `purchase_in_use` event (or
// `state: blocked_purchase_in_use`) means the seat is held: we Esc out, close
// the session and skip the model. We never press Enter on a takeover prompt.
//
// The launcher and the socket reader are injectable so the decision logic is
// testable without a live Freebuff install.

import { autoSelectFilterModels } from './model-filter-pool.ts';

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
}

export interface ProbeSessionLauncher {
	launch(modelId: string): Promise<SessionHandle>;
}

export interface ProbeAdapterOptions {
	launcher: ProbeSessionLauncher;
	prompt: string;
	timeoutMs?: number;
}

export type ModelProbe = (modelId: string) => Promise<{ available: boolean; reason?: string }>;

function isPurchaseInUse(event: LifecycleEvent): boolean {
	if (event.type === 'purchase_in_use') return true;
	if (event.state === 'blocked_purchase_in_use') return true;
	if (event.status === 'takeover_prompt' && event.type === 'state_changed') return false;
	// state_changed with blocked_purchase_in_use already covered by event.state
	return false;
}

function hasAdmitted(event: LifecycleEvent): boolean {
	// session_ready or a turn completion without a blocker means admission ok
	if (event.type === 'session_ready') return true;
	if (event.type === 'turn_completed') return true;
	if (event.type === 'turn_finished') return true;
	return false;
}

export function createProbeAdapter(options: ProbeAdapterOptions): ModelProbe {
	const { launcher, prompt, timeoutMs = 30_000 } = options;
	return async (modelId: string) => {
		let session: SessionHandle;
		try {
			session = await launcher.launch(modelId);
		} catch (error) {
			return { available: false, reason: `launch error: ${String(error)}` };
		}
		try {
			await session.sendPrompt(prompt);
			const deadline = Date.now() + timeoutMs;
			for await (const event of session.readEvents()) {
				if (Date.now() > deadline) {
					await session.close();
					return { available: false, reason: 'probe timeout' };
				}
				if (isPurchaseInUse(event)) {
					// Never take over: Esc out, close, skip.
					await session.dismissTakeover();
					await session.close();
					return { available: false, reason: 'purchase_in_use' };
				}
				if (hasAdmitted(event)) {
					await session.close();
					return { available: true };
				}
			}
			await session.close();
			return { available: false, reason: 'stream ended without admission' };
		} catch (error) {
			try { await session.close(); } catch {}
			return { available: false, reason: `probe error: ${String(error)}` };
		}
	};
}

// Default launcher shells out to the Freebuff CLI. The CLI must be started with
// FREEBUFF_LIFECYCLE_SOCKET pointing at a writable Unix socket path so we can
// read its v2 stream. This launcher is a best-effort operational helper; in
// environments without the CLI it throws and the probe reports unavailable.
export interface CliLauncherOptions {
	freebuffEntry: string;   // path to cli/src/entry.ts or built binary
	cwd?: string;
	env?: NodeJS.ProcessEnv;
}

export function createCliLauncher(options: CliLauncherOptions): ProbeSessionLauncher {
	return {
		async launch(modelId: string): Promise<SessionHandle> {
			const { spawn } = await import('node:child_process');
			const { mkdtempSync } = await import('node:fs');
			const { tmpdir } = await import('node:os');
			const { join } = await import('node:path');
			const { createConnection } = await import('node:net');

			const dir = mkdtempSync(join(tmpdir(), 'fb-probe-'));
			const socketPath = join(dir, 'lifecycle.sock');

			const env = { ...process.env, ...(options.env ?? {}) };
			env.FREEBUFF_LIFECYCLE_SOCKET = socketPath;
			env.FREEBUFF_LIFECYCLE_V2 = '1';

			const proc = spawn('bun', ['run', options.freebuffEntry, '--cwd', options.cwd ?? process.cwd(), '--model', modelId], {
				env,
				stdio: ['pipe', 'pipe', 'pipe'],
			});

			// Wait briefly for the socket to appear.
			await new Promise((resolve) => setTimeout(resolve, 1500));

			let closed = false;
			const close = async () => {
				if (closed) return;
				closed = true;
				try { proc.stdin?.end(); } catch {}
				try { proc.kill('SIGTERM'); } catch {}
			};

			const readEvents = (): AsyncIterable<LifecycleEvent> => {
				return {
					async *[Symbol.asyncIterator]() {
						const socket = createConnection({ path: socketPath });
						let buffer = '';
						let resolveNext: ((v: IteratorResult<LifecycleEvent>) => void) | null = null;
						const queue: LifecycleEvent[] = [];
						let done = false;
						socket.on('data', (chunk: Buffer) => {
							buffer += chunk.toString('utf8');
							const lines = buffer.split('\n');
							buffer = lines.pop() ?? '';
							for (const line of lines) {
								if (!line.trim()) continue;
								try {
									const evt = JSON.parse(line) as LifecycleEvent;
									if (resolveNext) {
										const r = resolveNext;
										resolveNext = null;
										r({ value: evt, done: false });
									} else {
										queue.push(evt);
									}
								} catch {}
							}
						});
						socket.on('close', () => {
							done = true;
							if (resolveNext) {
								const r = resolveNext;
								resolveNext = null;
								r({ value: undefined as any, done: true });
							}
						});
						socket.on('error', () => {
							done = true;
							if (resolveNext) {
								const r = resolveNext;
								resolveNext = null;
								r({ value: undefined as any, done: true });
							}
						});
						while (!done || queue.length > 0) {
							if (queue.length > 0) {
								yield queue.shift()!;
								continue;
							}
							const res = await new Promise<IteratorResult<LifecycleEvent>>((resolve) => {
								resolveNext = resolve;
							});
							if (res.done) break;
							yield res.value;
						}
					},
				};
			};

			return {
				modelId,
				socketPath,
				async sendPrompt(text: string) {
					proc.stdin?.write(text + '\n');
				},
				readEvents,
				async dismissTakeover() {
					// Esc: send escape byte; never Enter.
					proc.stdin?.write('\x1b');
				},
				close,
			};
		},
	};
}
