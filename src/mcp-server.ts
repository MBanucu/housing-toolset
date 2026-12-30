#!/usr/bin/env node
// Dependency-free MCP stdio server for the housing-toolset core (issue 2).
// Newline-delimited JSON-RPC 2.0 on stdin/stdout; diagnostics go to stderr.
// Only protocol messages are written to stdout.

import { createInterface } from 'node:readline';
import { HousingToolsetError, isHousingToolsetError } from './core/errors.ts';
import { HousingLedger } from './core/ledger.ts';
import { ALLOWED_PLATFORMS, ALLOWED_PURPOSES, REQUEST_STATES, assertTransition } from './core/state-machine.ts';


const PROTOCOL_VERSION = '2025-06-18';
const SERVER_INFO = { name: 'housing-toolset', version: '0.1.0' };

const TOOLS = [
	{
		name: 'status',
		description: 'Show the ledger location and request counts by state.',
		inputSchema: { type: 'object', properties: {}, additionalProperties: false }
	},
	{
		name: 'list',
		description: 'List housing requests, optionally filtered by state.',
		inputSchema: {
			type: 'object',
			properties: { state: { type: 'string', enum: [...REQUEST_STATES] } },
			additionalProperties: false
		}
	},
	{
		name: 'show',
		description: 'Show one housing request and its audit trail.',
		inputSchema: {
			type: 'object',
			properties: { id: { type: 'string' } },
			required: ['id'],
			additionalProperties: false
		}
	},
	{
		name: 'prepare',
		description:
			'Create a prepared draft for a listing and purpose. A duplicate key returns the existing draft; a changed message text is reported as a hash mismatch.',
		inputSchema: {
			type: 'object',
			properties: {
				platform: { type: 'string', enum: [...ALLOWED_PLATFORMS] },
				listingUrl: { type: 'string' },
				listingId: { type: 'string' },
				recipientName: { type: 'string' },
				purpose: { type: 'string', enum: [...ALLOWED_PURPOSES] },
				messageText: { type: 'string' },
				actor: { type: 'string' }
			},
			required: ['platform', 'listingUrl', 'listingId', 'recipientName', 'purpose', 'messageText'],
			additionalProperties: false
		}
	},
	{
		name: 'approve',
		description:
			'Record the approval for a prepared draft. Requires the approval reference, approver and the exact draft message hash; never approves automatically.',
		inputSchema: {
			type: 'object',
			properties: {
				id: { type: 'string' },
				approvalRef: { type: 'string' },
				approver: { type: 'string' },
				messageSha256: { type: 'string' },
				listingId: { type: 'string' },
				actor: { type: 'string' }
			},
			required: ['id', 'approvalRef', 'approver', 'messageSha256'],
			additionalProperties: false
		}
	},
	{
		name: 'send',
		description:
			'Placeholder for the guarded send path. Validates the request and returns send_adapter_unavailable without changing state; live sending stays blocked.',
		inputSchema: {
			type: 'object',
			properties: {
				id: { type: 'string' },
				agent: { type: 'string' },
				approvalRef: { type: 'string' },
				actor: { type: 'string' }
			},
			required: ['id'],
			additionalProperties: false
		}
	},
	{
		name: 'verify',
		description:
			'Placeholder for thread verification. Validates the request and returns verify_adapter_not_implemented without changing state.',
		inputSchema: {
			type: 'object',
			properties: { id: { type: 'string' } },
			required: ['id'],
			additionalProperties: false
		}
	},
	{
		name: 'thread',
		description: 'Show recorded thread verification evidence for one request.',
		inputSchema: {
			type: 'object',
			properties: { id: { type: 'string' } },
			required: ['id'],
			additionalProperties: false
		}
	}
] as const;

type JsonRpcId = string | number | null;
type JsonRpcRequest = { jsonrpc?: unknown; id?: JsonRpcId; method?: unknown; params?: unknown };

let ledger: HousingLedger | null = null;
function db(): HousingLedger {
	ledger ??= new HousingLedger();
	return ledger;
}

function asRecord(value: unknown): Record<string, unknown> {
	if (value === undefined) return {};
	if (value === null || typeof value !== 'object' || Array.isArray(value)) {
		throw new HousingToolsetError('validation_error', 'arguments must be an object');
	}
	return value as Record<string, unknown>;
}

async function callTool(name: string, rawArgs: unknown): Promise<Record<string, unknown>> {
	const args = asRecord(rawArgs);
	switch (name) {
		case 'status':
			return { ok: true, ...db().status() };
		case 'list': {
			const filter = args.state === undefined ? {} : { state: args.state as string };
			return { ok: true, requests: db().list(filter) };
		}
		case 'show': {
			const record = db().get(args.id as string);
			if (!record) {
				throw new HousingToolsetError('not_found', `no request with id ${String(args.id)}`, { id: args.id });
			}
			return { ok: true, request: record, audit: db().auditEvents(record.id) };
		}
		case 'prepare': {
			const result = db().prepare(
				{
					platform: args.platform as string,
					listingUrl: args.listingUrl as string,
					listingId: args.listingId as string,
					recipientName: args.recipientName as string,
					purpose: args.purpose as string,
					messageText: args.messageText as string
				},
				{ actor: typeof args.actor === 'string' ? args.actor : undefined }
			);
			if (result.duplicate && result.hashMismatch) {
				throw new HousingToolsetError(
					'duplicate_request',
					`a draft for ${result.request.platform}/${result.request.listing_id}/${result.request.purpose} already exists as ${result.request.id} and the message text differs; the existing draft was not changed`,
					{ id: result.request.id, existingSha256: result.request.message_sha256, hashMismatch: true }
				);
			}
			return { ok: true, duplicate: result.duplicate, hashMismatch: false, request: result.request };
		}
		case 'approve': {
			const record = db().approve(
				args.id as string,
				{
					approvalRef: args.approvalRef as string,
					approver: args.approver as string,
					messageSha256: args.messageSha256 as string,
					listingId: typeof args.listingId === 'string' ? args.listingId : undefined
				},
				{ actor: typeof args.actor === 'string' ? args.actor : undefined }
			);
			return { ok: true, request: record };
		}
		case 'send': {
			const record = db().get(args.id as string);
			if (!record) {
				throw new HousingToolsetError('not_found', `no request with id ${String(args.id)}`, { id: args.id });
			}
			// Validates the transition without changing any state.
			assertTransition(record.state, 'sending');
			throw new HousingToolsetError(
				'send_adapter_unavailable',
				'the guarded send adapter is not available in this build; live sending stays blocked and the request was not changed',
				{ id: record.id, state: record.state }
			);
		}
		case 'verify': {
			const record = db().get(args.id as string);
			if (!record) {
				throw new HousingToolsetError('not_found', `no request with id ${String(args.id)}`, { id: args.id });
			}
			assertTransition(record.state, 'verified');
			throw new HousingToolsetError(
				'verify_adapter_not_implemented',
				'the thread verification adapter is not implemented in this issue; the request was not changed',
				{ id: record.id, state: record.state }
			);
		}
		case 'thread': {
			const record = db().get(args.id as string);
			if (!record) {
				throw new HousingToolsetError('not_found', `no request with id ${String(args.id)}`, { id: args.id });
			}
			return {
				ok: true,
				id: record.id,
				state: record.state,
				platform: record.platform,
				listingId: record.listing_id,
				recipient: record.recipient_name,
				verified: record.state === 'verified',
				threadUrl: record.verified_thread_url,
				conversationId: record.conversation_id,
				platformMessageId: record.platform_message_id,
				sentAt: record.sent_at,
				verifiedAt: record.verified_at,
				lastError: record.last_error
			};
		}
		default:
			throw new HousingToolsetError('validation_error', `unknown tool: ${name}`);
	}
}

function write(message: unknown): void {
	process.stdout.write(`${JSON.stringify(message)}\n`);
}

function rpcResult(id: JsonRpcId, result: unknown): void {
	write({ jsonrpc: '2.0', id, result });
}

function rpcError(id: JsonRpcId, code: number, message: string): void {
	write({ jsonrpc: '2.0', id, error: { code, message } });
}

function toolError(code: string, message: string, details: Record<string, unknown> = {}): unknown {
	const payload = { ok: false, error: { code, message, details } };
	return { content: [{ type: 'text', text: JSON.stringify(payload) }], isError: true };
}

async function handleRequest(message: JsonRpcRequest): Promise<void> {
	const id = (message.id ?? null) as JsonRpcId;
	const method = message.method;
	if (typeof method !== 'string') {
		rpcError(id, -32600, 'Invalid Request');
		return;
	}
	if (method === 'initialize') {
		rpcResult(id, {
			protocolVersion: PROTOCOL_VERSION,
			capabilities: { tools: {} },
			serverInfo: SERVER_INFO
		});
		return;
	}
	if (method === 'ping') {
		rpcResult(id, {});
		return;
	}
	if (method === 'tools/list') {
		rpcResult(id, { tools: TOOLS });
		return;
	}
	if (method === 'tools/call') {
		const params = message.params;
		if (params === null || typeof params !== 'object' || Array.isArray(params)) {
			rpcError(id, -32602, 'Invalid params: tools/call needs a params object');
			return;
		}
		const { name, arguments: toolArgs } = params as { name?: unknown; arguments?: unknown };
		if (typeof name !== 'string' || !TOOLS.some((tool) => tool.name === name)) {
			rpcError(id, -32602, `Unknown tool: ${typeof name === 'string' ? name : String(name)}`);
			return;
		}
		try {
			const payload = await callTool(name, toolArgs);
			rpcResult(id, {
				content: [{ type: 'text', text: JSON.stringify(payload) }],
				structuredContent: payload,
				isError: false
			});
		} catch (error) {
			if (isHousingToolsetError(error)) {
				rpcResult(id, toolError(error.code, error.message, error.details));
			} else {
				const messageText = error instanceof Error ? error.message : String(error);
				process.stderr.write(`housing-toolset mcp: internal error: ${messageText}\n`);
				rpcResult(id, toolError('internal_error', 'unexpected server error'));
			}
		}
		return;
	}
	rpcError(id, -32601, `Method not found: ${method}`);
}

function handleLine(line: string): void {
	const trimmed = line.trim();
	if (!trimmed) return;
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		rpcError(null, -32700, 'Parse error');
		return;
	}
	if (Array.isArray(parsed) || parsed === null || typeof parsed !== 'object') {
		rpcError(null, -32600, 'Invalid Request');
		return;
	}
	const message = parsed as JsonRpcRequest;
	// Notifications carry no id and get no response.
	if (!Object.prototype.hasOwnProperty.call(message, 'id')) {
		if (message.method === 'notifications/initialized' || message.method === 'initialized') return;
		return;
	}
	chain = chain.then(() => handleRequest(message)).catch(() => undefined);
}

let chain: Promise<void> = Promise.resolve();

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', handleLine);
input.on('close', () => {
	try {
		ledger?.close();
	} catch {
		// nothing to report to a closed client
	}
	process.exitCode = 0;
});
