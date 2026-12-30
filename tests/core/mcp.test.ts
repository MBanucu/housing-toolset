// MCP stdio subprocess tests for the dependency-free server.

import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { sha256Hex } from '../../src/core/ledger.ts';

const repoDir = join(import.meta.dirname, '..', '..');
const serverPath = join(repoDir, 'src', 'mcp-server.ts');
const MESSAGE = 'Guten Tag,\n\nbitte senden Sie mir ein Mietangebot.\n\nMit freundlichen Grüßen\nMichael Banucu';
const MESSAGE_HASH = sha256Hex(MESSAGE);

type JsonRpcResponse = { id?: number | string | null; result?: any; error?: { code: number; message: string } };

class McpClient {
	rawLines: string[] = [];
	stderr = '';
	private readonly child: ChildProcessWithoutNullStreams;
	private readonly pending = new Map<number, (message: JsonRpcResponse) => void>();
	private nextId = 1;

	constructor(stateDir: string) {
		this.child = spawn(process.execPath, [serverPath], {
			env: { ...process.env, HOUSING_TOOLSET_HOME: stateDir },
			stdio: ['pipe', 'pipe', 'pipe']
		});
		const rl = createInterface({ input: this.child.stdout });
		rl.on('line', (line) => {
			this.rawLines.push(line);
			const message = JSON.parse(line) as JsonRpcResponse;
			if (typeof message.id === 'number' && this.pending.has(message.id)) {
				const resolve = this.pending.get(message.id);
				this.pending.delete(message.id);
				resolve?.(message);
			}
		});
		this.child.stderr.on('data', (chunk: Buffer) => {
			this.stderr += chunk.toString();
		});
	}

	notify(method: string, params?: unknown): void {
		this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
	}

	request(method: string, params?: unknown): Promise<JsonRpcResponse> {
		const id = this.nextId++;
		return new Promise((resolve) => {
			this.pending.set(id, resolve);
			this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
		});
	}

	async call(name: string, args?: unknown): Promise<{ isError: boolean; payload: Record<string, any> }> {
		const response = await this.request('tools/call', { name, arguments: args });
		assert.equal(response.error, undefined, JSON.stringify(response.error));
		const result = response.result;
		assert.equal(typeof result.isError, 'boolean');
		const text = result.content?.[0]?.text as string;
		return { isError: result.isError, payload: JSON.parse(text) as Record<string, any> };
	}

	async close(): Promise<void> {
		this.child.stdin.end();
		await new Promise<void>((resolve) => this.child.on('exit', () => resolve()));
	}
}

async function withClient<T>(fn: (client: McpClient, dir: string) => Promise<T>): Promise<T> {
	const dir = mkdtempSync(join(tmpdir(), 'housing-mcp-'));
	const client = new McpClient(dir);
	try {
		return await fn(client, dir);
	} finally {
		await client.close();
		rmSync(dir, { recursive: true, force: true });
	}
}

test('MCP initialize, notifications/initialized and tools/list', async () => {
	await withClient(async (client) => {
		const init = await client.request('initialize', {
			protocolVersion: '2025-06-18',
			capabilities: {},
			clientInfo: { name: 'test-client', version: '0.1.0' }
		});
		assert.equal(init.error, undefined);
		assert.equal(init.result.protocolVersion, '2025-06-18');
		assert.equal(init.result.serverInfo.name, 'housing-toolset');
		assert.equal(typeof init.result.capabilities.tools, 'object');

		// A notification gets no response line.
		client.notify('notifications/initialized');
		const listed = await client.request('tools/list');
		assert.equal(listed.error, undefined);
		const names = (listed.result.tools as Array<{ name: string }>).map((tool) => tool.name);
		assert.deepEqual(names, ['status', 'list', 'show', 'prepare', 'approve', 'send', 'verify', 'thread']);
		for (const tool of listed.result.tools as Array<{ inputSchema: { type: string } }>) {
			assert.equal(tool.inputSchema.type, 'object');
		}
		// initialize + tools/list are the only stdout lines; the notification wrote nothing.
		assert.equal(client.rawLines.length, 2);
		for (const line of client.rawLines) {
			const parsed = JSON.parse(line) as { jsonrpc?: string };
			assert.equal(parsed.jsonrpc, '2.0');
		}
	});
});

test('MCP tools prepare, show, approve, list, status and the send placeholder', async () => {
	await withClient(async (client) => {
		await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
		client.notify('notifications/initialized');

		const draftArgs = {
			platform: 'kleinanzeigen',
			listingUrl: 'https://www.kleinanzeigen.de/s-anzeige/moebliertes-wg-zimmer/3607062728-199-9187',
			listingId: '3607062728',
			recipientName: 'S.B',
			purpose: 'mietangebot',
			messageText: MESSAGE,
			actor: 'freebuff-27'
		};
		const prepared = await client.call('prepare', draftArgs);
		assert.equal(prepared.isError, false);
		assert.equal(prepared.payload.ok, true);
		assert.equal(prepared.payload.duplicate, false);
		const id = prepared.payload.request.id as string;
		assert.equal(prepared.payload.request.state, 'prepared');
		assert.equal(prepared.payload.request.message_sha256, MESSAGE_HASH);

		const duplicate = await client.call('prepare', draftArgs);
		assert.equal(duplicate.isError, false);
		assert.equal(duplicate.payload.duplicate, true);
		assert.equal(duplicate.payload.request.id, id);

		const changed = await client.call('prepare', { ...draftArgs, messageText: 'Anderer Text.' });
		assert.equal(changed.isError, true);
		assert.equal(changed.payload.error.code, 'duplicate_request');

		const shown = await client.call('show', { id });
		assert.equal(shown.isError, false);
		assert.equal(shown.payload.request.id, id);
		assert.equal(shown.payload.audit.length, 1);

		const thread = await client.call('thread', { id });
		assert.equal(thread.isError, false);
		assert.equal(thread.payload.state, 'prepared');
		assert.equal(thread.payload.verified, false);
		assert.equal(thread.payload.threadUrl, null);

		// No tool auto-approves: sending a prepared draft fails validation.
		const sendPrepared = await client.call('send', { id });
		assert.equal(sendPrepared.isError, true);
		assert.equal(sendPrepared.payload.error.code, 'invalid_transition');

		const badHash = await client.call('approve', {
			id,
			approvalRef: 'msg-52',
			approver: 'michael',
			messageSha256: sha256Hex('other')
		});
		assert.equal(badHash.isError, true);
		assert.equal(badHash.payload.error.code, 'approval_mismatch');
		assert.equal((await client.call('show', { id })).payload.request.state, 'prepared');

		const approved = await client.call('approve', {
			id,
			approvalRef: 'msg-52',
			approver: 'michael',
			messageSha256: MESSAGE_HASH
		});
		assert.equal(approved.isError, false);
		assert.equal(approved.payload.request.state, 'approved');
		assert.equal(approved.payload.request.approval_ref, 'msg-52');

		const send = await client.call('send', { id });
		assert.equal(send.isError, true);
		assert.equal(send.payload.error.code, 'send_adapter_not_implemented');
		const after = await client.call('show', { id });
		assert.equal(after.payload.request.state, 'approved');
		assert.equal(after.payload.audit.length, 2);

		const status = await client.call('status');
		assert.equal(status.isError, false);
		assert.equal(status.payload.total, 1);
		assert.equal(status.payload.byState.approved, 1);

		const listed = await client.call('list', { state: 'approved' });
		assert.equal(listed.isError, false);
		assert.equal(listed.payload.requests.length, 1);
		assert.equal(listed.payload.requests[0].id, id);

		const missing = await client.call('show', { id: 'does-not-exist' });
		assert.equal(missing.isError, true);
		assert.equal(missing.payload.error.code, 'not_found');

		for (const line of client.rawLines) {
			const parsed = JSON.parse(line) as { jsonrpc?: string };
			assert.equal(parsed.jsonrpc, '2.0');
		}
		assert.equal(client.stderr, '');
	});
});

test('MCP protocol errors use JSON-RPC errors and stdout stays protocol-only', async () => {
	await withClient(async (client) => {
		const unknownMethod = await client.request('does/not/exist');
		assert.equal(unknownMethod.error?.code, -32601);
		const unknownTool = await client.request('tools/call', { name: 'drop_table', arguments: {} });
		assert.equal(unknownTool.error?.code, -32602);
		const badParams = await client.request('tools/call', 'not-an-object');
		assert.equal(badParams.error?.code, -32602);
		const invalidRequest = await client.request('tools/list', undefined);
		assert.equal(invalidRequest.error, undefined);
		for (const line of client.rawLines) {
			assert.equal((JSON.parse(line) as { jsonrpc?: string }).jsonrpc, '2.0');
		}
	});

	const dir = mkdtempSync(join(tmpdir(), 'housing-mcp-parse-'));
	try {
		const result = spawnSync(process.execPath, [serverPath], {
			env: { ...process.env, HOUSING_TOOLSET_HOME: dir },
			input: 'not json at all\n',
			encoding: 'utf8',
			timeout: 30_000
		});
		assert.equal(result.status, 0, result.stderr);
		const lines = (result.stdout ?? '').trim().split('\n').filter(Boolean);
		assert.equal(lines.length, 1);
		const parsed = JSON.parse(lines[0]) as { jsonrpc: string; id: null; error: { code: number } };
		assert.equal(parsed.jsonrpc, '2.0');
		assert.equal(parsed.id, null);
		assert.equal(parsed.error.code, -32700);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
