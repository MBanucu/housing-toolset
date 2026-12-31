import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
	FreebuffLiveSession,
	type CommandRunner,
	type TerminalCommandResult,
} from '../../src/core/freebuff-live-session.ts';
import { createProbeAdapter } from '../../src/core/model-probe-adapter.ts';

const OK: TerminalCommandResult = { status: 0, stdout: '{"result":{"type":"ok"}}', stderr: '' };

interface FakeHerdr {
	calls: string[][];
	runner: CommandRunner;
	paneText: string;
	onCommand?: (args: string[]) => void;
}

function makeHerdr(workspaceResult: unknown = {
	result: { workspace: { workspace_id: 'wT' }, root_pane: { pane_id: 'wT:p1' } },
}): FakeHerdr {
	const fake: FakeHerdr = {
		calls: [],
		paneText: '',
		runner(args: string[]): TerminalCommandResult {
			fake.calls.push(args);
			fake.onCommand?.(args);
			if (args[0] === 'workspace' && args[1] === 'create') {
				return { status: 0, stdout: JSON.stringify(workspaceResult), stderr: '' };
			}
			if (args[0] === 'pane' && args[1] === 'read') {
				return { status: 0, stdout: fake.paneText, stderr: '' };
			}
			return OK;
		},
	};
	return fake;
}

function connectLifecycle(socketPath: string, onConnect: (write: (event: unknown) => void) => void): Promise<Socket> {
	return new Promise((resolve, reject) => {
		const socket = createConnection(socketPath, () => {
			const write = (event: unknown) => socket.write(`${JSON.stringify(event)}\n`);
			onConnect(write);
			resolve(socket);
		});
		socket.once('error', reject);
	});
}

function waitFor(check: () => boolean, timeoutMs = 3000): Promise<void> {
	const started = Date.now();
	return new Promise((resolve, reject) => {
		const poll = () => {
			if (check()) return resolve();
			if (Date.now() - started > timeoutMs) return reject(new Error('waitFor timed out'));
			setTimeout(poll, 10);
		};
		poll();
	});
}

test('herdr backend creates a workspace pane and starts Freebuff with the model', async () => {
	const fake = makeHerdr();
	const baseDir = mkdtempSync(join(tmpdir(), 'fbh-test-'));
	const session = await FreebuffLiveSession.launch({
		modelId: 'm-1',
		modelArg: 'Solar Mini 4.5',
		baseDir,
		backend: 'herdr',
		herdrRunner: fake.runner,
	});
	try {
		const createCall = fake.calls[0];
		assert.equal(createCall[0], 'workspace');
		assert.equal(createCall[1], 'create');
		assert.ok(createCall.includes('--cwd'));
		assert.equal(createCall[createCall.indexOf('--cwd') + 1], session.workDir);
		assert.ok(createCall.includes('--no-focus'));
		assert.equal(createCall[createCall.indexOf('--label') + 1], session.sessionName);
		assert.ok(createCall.includes(`FREEBUFF_LIFECYCLE_SOCKET=${session.socketPath}`));
		assert.ok(createCall.some((arg) => arg.startsWith('FREEBUFF_LIFECYCLE_PANE_ID=')));

		const startCall = fake.calls[1];
		assert.deepEqual(startCall.slice(0, 8), [
			'agent', 'start', session.sessionName, '--kind', 'freebuff', '--pane', 'wT:p1', '--timeout',
		]);
		assert.equal(startCall[startCall.indexOf('--timeout') + 1], '60000');
		assert.deepEqual(startCall.slice(-3), ['--', '--model', 'Solar Mini 4.5']);
	} finally {
		await session.close();
		rmSync(baseDir, { recursive: true, force: true });
	}
});

test('default backend is herdr when backend is not specified', async () => {
	const fake = makeHerdr();
	const baseDir = mkdtempSync(join(tmpdir(), 'fbh-test-'));
	const session = await FreebuffLiveSession.launch({
		modelId: 'm-1',
		modelArg: 'Solar Mini 4.5',
		baseDir,
		herdrRunner: fake.runner,
	});
	try {
		const createCall = fake.calls[0];
		assert.deepEqual(createCall.slice(0, 2), ['workspace', 'create']);
		const startCall = fake.calls[1];
		assert.deepEqual(startCall.slice(0, 2), ['agent', 'start']);
	} finally {
		await session.close();
		rmSync(baseDir, { recursive: true, force: true });
	}
});

test('session_ready triggers prompt submission through herdr agent prompt', async () => {
	const fake = makeHerdr();
	const baseDir = mkdtempSync(join(tmpdir(), 'fbh-test-'));
	const session = await FreebuffLiveSession.launch({
		modelId: 'm-1',
		modelArg: 'Solar Mini 4.5',
		baseDir,
		backend: 'herdr',
		herdrRunner: fake.runner,
	});
	const order: string[] = [];
	let socket: Socket | null = null;
	try {
		socket = await connectLifecycle(session.socketPath, (write) => {
			order.push('session_ready');
			write({ type: 'session_ready' });
			fake.onCommand = (args) => {
				if (args[0] === 'agent' && args[1] === 'prompt') {
					order.push('prompt');
					write({ type: 'turn_completed', outcome: 'done' });
				}
			};
		});
		const probe = createProbeAdapter({
			launcher: { launch: async () => session },
			prompt: 'Reply exactly: PROBE_OK',
			timeoutMs: 2000,
		});
		const result = await probe('m-1');
		assert.equal(result.available, true);
		assert.deepEqual(order, ['session_ready', 'prompt']);
		const promptCall = fake.calls.find((args) => args[0] === 'agent' && args[1] === 'prompt');
		assert.deepEqual(promptCall, ['agent', 'prompt', session.sessionName, 'Reply exactly: PROBE_OK']);
	} finally {
		socket?.destroy();
		await session.close();
		rmSync(baseDir, { recursive: true, force: true });
	}
});

test('policy block is read from the herdr pane text and reported as policyBlocked', async () => {
	const fake = makeHerdr();
	fake.paneText = [
		'Freebuff did not send this message because it looks like',
		'scripted or automated use, which is not allowed by the usage policy.',
		'Strikes reset at midnight UTC.',
	].join('\n');
	const baseDir = mkdtempSync(join(tmpdir(), 'fbh-test-'));
	const session = await FreebuffLiveSession.launch({
		modelId: 'm-2',
		modelArg: 'Solar Pro 4',
		baseDir,
		backend: 'herdr',
		herdrRunner: fake.runner,
	});
	let socket: Socket | null = null;
	try {
		socket = await connectLifecycle(session.socketPath, (write) => {
			write({ type: 'session_ready' });
			fake.onCommand = (args) => {
				if (args[0] === 'agent' && args[1] === 'prompt') {
					write({ type: 'turn_completed', outcome: 'error' });
				}
			};
		});
		const probe = createProbeAdapter({
			launcher: { launch: async () => session },
			prompt: 'Reply exactly: PROBE_OK',
			timeoutMs: 2000,
		});
		const result = await probe('m-2');
		assert.equal(result.available, false);
		assert.equal(result.policyBlocked, true);
		assert.match(result.reason ?? '', /Freebuff usage-policy block/);
		const readCall = fake.calls.find((args) => args[0] === 'pane' && args[1] === 'read');
		assert.deepEqual(readCall, ['pane', 'read', 'wT:p1', '--source', 'recent-unwrapped', '--lines', '120']);
	} finally {
		socket?.destroy();
		await session.close();
		rmSync(baseDir, { recursive: true, force: true });
	}
});

test('takeover prompt is dismissed with Escape only and the herdr workspace is closed', async () => {
	const fake = makeHerdr();
	const baseDir = mkdtempSync(join(tmpdir(), 'fbh-test-'));
	const session = await FreebuffLiveSession.launch({
		modelId: 'm-3',
		modelArg: 'Beam 1.0',
		baseDir,
		backend: 'herdr',
		herdrRunner: fake.runner,
	});
	const workDir = session.workDir;
	let socket: Socket | null = null;
	try {
		socket = await connectLifecycle(session.socketPath, (write) => {
			write({ type: 'purchase_in_use' });
		});
		const probe = createProbeAdapter({
			launcher: { launch: async () => session },
			prompt: 'Reply exactly: PROBE_OK',
			timeoutMs: 2000,
		});
		const result = await probe('m-3');
		assert.equal(result.available, false);
		assert.equal(result.reason, 'purchase_in_use');
		const escapeCall = fake.calls.find((args) => args[0] === 'agent' && args[1] === 'send-keys');
		assert.deepEqual(escapeCall, ['agent', 'send-keys', session.sessionName, 'esc']);
		assert.ok(!fake.calls.some((args) => args[0] === 'agent' && args[1] === 'send-keys' && args.includes('enter')));
		await waitFor(() => existsSync(workDir) === false);
		assert.equal(existsSync(workDir), false);
		assert.deepEqual(fake.calls.at(-1), ['workspace', 'close', 'wT']);
	} finally {
		socket?.destroy();
		await session.close();
		rmSync(baseDir, { recursive: true, force: true });
	}
});

test('herdr workspace create failure cleans up the socket and work directory', async () => {
	const fake = makeHerdr();
	fake.runner = ((args: string[]) => {
		fake.calls.push(args);
		return { status: 1, stdout: '', stderr: '{"error":"herdr server not running"}' };
	}) as CommandRunner;
	const baseDir = mkdtempSync(join(tmpdir(), 'fbh-test-'));
	await assert.rejects(
		FreebuffLiveSession.launch({
			modelId: 'm-4',
			baseDir,
			backend: 'herdr',
			herdrRunner: fake.runner,
		}),
		/herdr failed to create the workspace/,
	);
	rmSync(baseDir, { recursive: true, force: true });
});
