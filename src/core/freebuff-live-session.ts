// Live Freebuff session launcher for the housing auto search.
//
// The lifecycle protocol is inverted from a plain subprocess: the client
// (`~/bin/freebuff`) connects to a Unix socket owned by the caller. So we bind
// the socket server FIRST, then start the installed Freebuff binary inside a
// tmux session (default) or a disposable Herdr workspace with
// `FREEBUFF_LIFECYCLE_SOCKET` pointing at it. The terminal provides the PTY
// the TUI needs. Events are read from the raw v2 lifecycle stream, so the
// socket protocol, takeover handling and policy-block detection are the same
// for both backends.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProbeSessionLauncher, SessionHandle } from './model-probe-adapter.ts';

export interface LifecycleStreamEvent {
	schema_version?: number;
	seq?: number;
	ts?: number;
	sessionId?: string;
	type: string;
	state?: string | null;
	status?: string;
	outcome?: string;
	turnId?: string;
	[key: string]: unknown;
}

function shellQuote(value: string): string {
	return `'${String(value).replaceAll("'", `'\\''`)}'`;
}

export type LiveSessionBackend = 'tmux' | 'herdr';

export interface TerminalCommandResult {
	status: number | null;
	stdout: string;
	stderr: string;
}

/** Test seam: run one command and return its result. */
export type CommandRunner = (args: string[]) => TerminalCommandResult;

export function runCommand(binary: string, args: string[]): TerminalCommandResult {
	const result = spawnSync(binary, args, { encoding: 'utf8' });
	return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function tmux(tmuxPath: string, args: string[]): TerminalCommandResult {
	return runCommand(tmuxPath, args);
}

/**
 * The installed Freebuff launcher is a detached musl process that can survive
 * tmux kill-session (and SIGHUP). Its command line contains the unique work
 * directory; SIGKILL every matching process so no session is left running.
 */
function killProcessesForWorkDir(workDir: string): void {
	if (!workDir || !existsSync('/proc')) return;
	for (const entry of readdirSync('/proc')) {
		if (!/^\d+$/.test(entry)) continue;
		const pid = Number(entry);
		if (pid === process.pid) continue;
		try {
			const cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
			if (cmdline.includes(workDir) && cmdline.includes('freebuff')) {
				process.kill(pid, 'SIGKILL');
			}
		} catch {
			// Process exited or is not ours to inspect.
		}
	}
}

class EventStream implements AsyncIterable<LifecycleStreamEvent> {
	private queue: LifecycleStreamEvent[] = [];
	private closed = false;
	private wake: (() => void) | null = null;
	private failed: Error | null = null;

	push(event: LifecycleStreamEvent): void {
		if (this.closed) return;
		this.queue.push(event);
		this.wake?.();
	}

	fail(error: Error): void {
		this.failed = error;
		this.wake?.();
	}

	close(): void {
		this.closed = true;
		this.wake?.();
	}

	async *[Symbol.asyncIterator](): AsyncIterator<LifecycleStreamEvent> {
		while (true) {
			if (this.queue.length > 0) {
				yield this.queue.shift() as LifecycleStreamEvent;
				continue;
			}
			if (this.failed) throw this.failed;
			if (this.closed) return;
			await new Promise<void>((resolve) => {
				this.wake = resolve;
			});
			this.wake = null;
		}
	}
}

export interface LiveSessionOptions {
	/** Stable id used for selection/reporting (`m-...` or provider slug). */
	modelId: string;
	/** Value passed to `--model` (prefer the catalog display name). */
	modelArg?: string;
	binaryPath?: string;
	tmuxPath?: string;
	baseDir?: string;
	/** Reuse an existing directory instead of making a temp one. */
	workDir?: string;
	initialFiles?: Record<string, string>;
	keepWorkDir?: boolean;
	env?: Record<string, string>;
	/** Terminal backend. Default: tmux. */
	backend?: LiveSessionBackend;
	/** Path to the herdr binary (herdr backend only). */
	herdrPath?: string;
	/** Test seam for the herdr backend. */
	herdrRunner?: CommandRunner;
}

export class FreebuffLiveSession implements SessionHandle {
	readonly modelId: string;
	readonly socketPath: string;
	readonly workDir: string;
	readonly sessionName: string;

	private readonly binaryPath: string;
	private readonly tmuxPath: string;
	private readonly backend: LiveSessionBackend;
	private readonly herdrPath: string;
	private readonly herdrRunner: CommandRunner;
	private readonly server: Server;
	private readonly connections: Set<Socket>;
	private readonly events = new EventStream();
	private readonly keepWorkDir: boolean;
	private paneId: string | null = null;
	private workspaceId: string | null = null;
	private closed = false;
	private cleanupPromise: Promise<void> | null = null;

	private constructor(args: {
		modelId: string;
		workDir: string;
		socketPath: string;
		server: Server;
		connections: Set<Socket>;
		sessionName: string;
		binaryPath: string;
		tmuxPath: string;
		backend: LiveSessionBackend;
		herdrPath: string;
		herdrRunner: CommandRunner;
		keepWorkDir: boolean;
	}) {
		this.modelId = args.modelId;
		this.workDir = args.workDir;
		this.socketPath = args.socketPath;
		this.server = args.server;
		this.connections = args.connections;
		this.sessionName = args.sessionName;
		this.binaryPath = args.binaryPath;
		this.tmuxPath = args.tmuxPath;
		this.backend = args.backend;
		this.herdrPath = args.herdrPath;
		this.herdrRunner = args.herdrRunner;
		this.keepWorkDir = args.keepWorkDir;
	}

	private herdr(args: string[]): TerminalCommandResult {
		return this.herdrRunner(args);
	}

	static async launch(options: LiveSessionOptions): Promise<FreebuffLiveSession> {
		const home = process.env.HOME ?? '';
		const binaryPath = options.binaryPath ?? join(home, 'bin', 'freebuff');
		const tmuxPath = options.tmuxPath ?? 'tmux';
		const workDir = options.workDir ?? mkdtempSync(join(options.baseDir ?? tmpdir(), 'fb-live-'));
		const keepWorkDir = options.keepWorkDir ?? Boolean(options.workDir);
		if (options.initialFiles) {
			for (const [name, content] of Object.entries(options.initialFiles)) {
				if (!name || name.includes('/') || name === '..' || name === '.') {
					throw new Error(`invalid initial file name: ${name}`);
				}
				writeFileSync(join(workDir, name), content, { encoding: 'utf8', mode: 0o600 });
			}
		}

		const socketPath = join(workDir, 'lifecycle.sock');
		const server = createServer();
		const sessionName = `fbh-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
		const backend = options.backend ?? 'tmux';
		const herdrPath = options.herdrPath ?? 'herdr';
		const herdrRunner = options.herdrRunner ?? ((args: string[]) => runCommand(herdrPath, args));
		const connections = new Set<Socket>();
		const session = new FreebuffLiveSession({
			modelId: options.modelId,
			workDir,
			socketPath,
			server,
			connections,
			sessionName,
			binaryPath,
			tmuxPath,
			backend,
			herdrPath,
			herdrRunner,
			keepWorkDir,
		});

		await new Promise<void>((resolve, reject) => {
			server.once('error', reject);
			server.listen(socketPath, () => {
				server.off('error', reject);
				resolve();
			});
		});

		server.on('connection', (socket) => {
			connections.add(socket);
			socket.on('close', () => connections.delete(socket));
			let buffer = '';
			socket.setEncoding('utf8');
			socket.on('data', (chunk: string) => {
				buffer += chunk;
				let index: number;
				while ((index = buffer.indexOf('\n')) >= 0) {
					const line = buffer.slice(0, index).trim();
					buffer = buffer.slice(index + 1);
					if (!line) continue;
					try {
						session.events.push(JSON.parse(line) as LifecycleStreamEvent);
					} catch {
						// Ignore non-JSON socket noise.
					}
				}
			});
			socket.on('error', () => {});
		});

		const envPairs: Record<string, string> = {
			HOME: home,
			PATH: `${join(home, 'bin')}:${process.env.PATH ?? ''}`,
			TERM: 'xterm-256color',
			FREEBUFF_LIFECYCLE_SOCKET: socketPath,
			FREEBUFF_LIFECYCLE_PANE_ID: `housing-auto-${process.pid}`,
			...(options.env ?? {}),
		};
		const modelArg = options.modelArg ?? options.modelId;
		let launchError: string | null = null;
		if (backend === 'herdr') {
			const envArgs = Object.entries(envPairs).flatMap(([key, value]) => ['--env', `${key}=${value}`]);
			const created = session.herdr([
				'workspace', 'create', '--cwd', workDir, '--label', sessionName, '--no-focus', ...envArgs,
			]);
			if (created.status !== 0) {
				launchError = `herdr failed to create the workspace: ${created.stderr.trim() || 'unknown error'}`;
			} else {
				let createdJson: { result?: { workspace?: { workspace_id?: string }; root_pane?: { pane_id?: string } } } | null = null;
				try {
					createdJson = JSON.parse(created.stdout) as typeof createdJson;
				} catch {
					launchError = 'herdr workspace create returned invalid JSON';
				}
				const paneId = createdJson?.result?.root_pane?.pane_id;
				const workspaceId = createdJson?.result?.workspace?.workspace_id;
				if (!launchError && (!paneId || !workspaceId)) {
					launchError = 'herdr workspace create returned no pane or workspace id';
				}
				if (!launchError && paneId && workspaceId) {
					session.paneId = paneId;
					session.workspaceId = workspaceId;
					const started = session.herdr([
						'agent', 'start', sessionName, '--kind', 'freebuff', '--pane', paneId,
						'--timeout', '60000', '--', '--model', modelArg,
					]);
					if (started.status !== 0) {
						launchError = `herdr failed to start Freebuff: ${started.stderr.trim() || 'unknown error'}`;
					}
				}
			}
		} else {
			const envPrefix = Object.entries(envPairs)
				.map(([key, value]) => `${key}=${shellQuote(value)}`)
				.join(' ');
			const command = `exec env ${envPrefix} ${shellQuote(binaryPath)} --model ${shellQuote(modelArg)} --cwd ${shellQuote(workDir)}`;
			const started = tmux(tmuxPath, [
				'new-session', '-d', '-s', sessionName, '-x', '200', '-y', '50', command,
			]);
			if (started.status !== 0) {
				launchError = `tmux failed to launch Freebuff: ${started.stderr.trim() || 'unknown error'}`;
			}
		}
		if (launchError) {
			if (backend === 'herdr' && session.workspaceId) {
				try { session.herdr(['workspace', 'close', session.workspaceId]); } catch {}
			}
			server.close();
			if (!keepWorkDir) rmSync(workDir, { recursive: true, force: true });
			throw new Error(launchError);
		}
		return session;
	}

	async sendPrompt(text: string): Promise<void> {
		if (text.includes('\n') || text.includes('\r')) {
			throw new Error('live session prompt must be single-line');
		}
		if (this.backend === 'herdr') {
			const sent = this.herdr(['agent', 'prompt', this.sessionName, text]);
			if (sent.status !== 0) throw new Error(`herdr agent prompt failed: ${sent.stderr.trim()}`);
			return;
		}
		const typed = tmux(this.tmuxPath, ['send-keys', '-t', this.sessionName, '-l', '--', text]);
		if (typed.status !== 0) throw new Error(`tmux send-keys failed: ${typed.stderr.trim()}`);
		const submitted = tmux(this.tmuxPath, ['send-keys', '-t', this.sessionName, 'C-m']);
		if (submitted.status !== 0) throw new Error(`tmux submit failed: ${submitted.stderr.trim()}`);
	}

	readEvents(): AsyncIterable<LifecycleStreamEvent> {
		return this.events;
	}

	async dismissTakeover(): Promise<void> {
		// Esc returns to draft; never press Enter on the takeover prompt.
		if (this.backend === 'herdr') {
			this.herdr(['agent', 'send-keys', this.sessionName, 'esc']);
		} else {
			tmux(this.tmuxPath, ['send-keys', '-t', this.sessionName, 'Escape']);
		}
		await new Promise((resolve) => setTimeout(resolve, 300));
	}

	writeFile(name: string, content: string): void {
		if (!name || name.includes('/') || name === '..' || name === '.') {
			throw new Error(`invalid file name: ${name}`);
		}
		writeFileSync(join(this.workDir, name), content, { encoding: 'utf8', mode: 0o600 });
	}

	readFile(name: string): string | null {
		if (!name || name.includes('/')) return null;
		const path = join(this.workDir, name);
		return existsSync(path) ? readFileSync(path, 'utf8') : null;
	}

	/** Remove one file from the session work dir (for the stale output.json fence). */
	deleteFile(name: string): void {
		if (!name || name.includes('/') || name === '..' || name === '.') {
			throw new Error(`invalid file name: ${name}`);
		}
		rmSync(join(this.workDir, name), { force: true });
	}

	capturePane(): string {
		if (this.backend === 'herdr') {
			if (!this.paneId) return '';
			return this.herdr(['pane', 'read', this.paneId, '--source', 'recent-unwrapped', '--lines', '120']).stdout;
		}
		return tmux(this.tmuxPath, ['capture-pane', '-p', '-t', this.sessionName]).stdout;
	}

	async close(): Promise<void> {
		if (this.cleanupPromise) return this.cleanupPromise;
		this.cleanupPromise = (async () => {
			if (this.closed) return;
			this.closed = true;
			if (this.backend === 'herdr') {
				try {
					this.herdr(['agent', 'send-keys', this.sessionName, 'esc']);
					if (this.paneId) {
						this.herdr(['pane', 'send-text', this.paneId, '/exit']);
						this.herdr(['pane', 'send-keys', this.paneId, 'enter']);
					}
					await new Promise((resolve) => setTimeout(resolve, 500));
				} catch {
					// Best effort before close.
				}
				if (this.workspaceId) {
					try { this.herdr(['workspace', 'close', this.workspaceId]); } catch {}
				}
			} else {
				try {
					tmux(this.tmuxPath, ['send-keys', '-t', this.sessionName, 'Escape']);
					tmux(this.tmuxPath, ['send-keys', '-t', this.sessionName, '-l', '--', '/exit']);
					tmux(this.tmuxPath, ['send-keys', '-t', this.sessionName, 'C-m']);
					await new Promise((resolve) => setTimeout(resolve, 500));
				} catch {
					// Best effort before kill.
				}
				tmux(this.tmuxPath, ['kill-session', '-t', this.sessionName]);
			}
			// The Freebuff launcher can outlive the pane; kill it by work dir.
			killProcessesForWorkDir(this.workDir);
			this.events.close();
			for (const connection of this.connections) connection.destroy();
			this.connections.clear();
			await new Promise<void>((resolve) => this.server.close(() => resolve()));
			if (!this.keepWorkDir) rmSync(this.workDir, { recursive: true, force: true });
		})();
		return this.cleanupPromise;
	}
}

export interface LiveTmuxLauncherOptions {
	binaryPath?: string;
	tmuxPath?: string;
	modelNames?: ReadonlyMap<string, string>;
	baseDir?: string;
	env?: Record<string, string>;
}

/** Real `ProbeSessionLauncher` backed by the installed Freebuff binary. */
export function createLiveTmuxLauncher(options: LiveTmuxLauncherOptions = {}): ProbeSessionLauncher {
	return {
		launch(modelId: string): Promise<SessionHandle> {
			return FreebuffLiveSession.launch({
				modelId,
				modelArg: options.modelNames?.get(modelId) ?? modelId,
				binaryPath: options.binaryPath,
				tmuxPath: options.tmuxPath,
				baseDir: options.baseDir,
				env: options.env,
				keepWorkDir: false,
			});
		},
	};
}

export interface LiveHerdrLauncherOptions {
	/** Ignored on the herdr backend: Herdr starts the installed `freebuff` kind. */
	binaryPath?: string;
	herdrPath?: string;
	modelNames?: ReadonlyMap<string, string>;
	baseDir?: string;
	env?: Record<string, string>;
	/** Test seam for the herdr backend. */
	herdrRunner?: CommandRunner;
}

/** `ProbeSessionLauncher` that runs each model in a disposable Herdr workspace. */
export function createLiveHerdrLauncher(options: LiveHerdrLauncherOptions = {}): ProbeSessionLauncher {
	return {
		launch(modelId: string): Promise<SessionHandle> {
			return FreebuffLiveSession.launch({
				modelId,
				modelArg: options.modelNames?.get(modelId) ?? modelId,
				baseDir: options.baseDir,
				backend: 'herdr',
				herdrPath: options.herdrPath,
				herdrRunner: options.herdrRunner,
				env: options.env,
				keepWorkDir: false,
			});
		},
	};
}
