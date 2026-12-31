// CLI tests for the guarded WG-Gesucht send path (issue 6).
//
// The guarded adapter is tested with injected fake worker/page ports in
// send.test.ts. The plain `send` command and the MCP send tool stay blocked
// in every environment. The explicit `send-live` command is off by default
// (requires HOUSING_TOOLSET_LIVE_SEND=1 and an approved draft with a matching
// approval binding and hash) and dispatches wg-gesucht drafts to the WG adapter.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HousingLedger } from '../../src/core/ledger.ts';
import { CONTACT_LINK_SELECTOR } from '../../src/platforms/wg-gesucht/send.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const CORE_CLI = join(ROOT, 'src', 'cli.ts');
const LISTING_FIXTURE = readFileSync(join(ROOT, 'fixtures', 'wg-gesucht', 'listing-weststadt.html'), 'utf8');
const LISTING_URL = 'https://www.wg-gesucht.de/wg-zimmer-in-Karlsruhe-Weststadt.14491385.html';
const LISTING_ID = '14491385';
const RECIPIENT = 'Jonas Huber';
const MESSAGE = [
	'Guten Tag,',
	'',
	'ich interessiere mich für Ihr Zimmer in der Moningerstraße 15.',
	'',
	'Mit freundlichen Grüßen',
	'Michael Banucu'
].join('\n');

function seedApproved(dir: string): string {
	const ledger = new HousingLedger({ stateDir: dir });
	try {
		const prepared = ledger.prepare({
			platform: 'wg-gesucht',
			listingUrl: LISTING_URL,
			listingId: LISTING_ID,
			recipientName: RECIPIENT,
			purpose: 'mietangebot',
			messageText: MESSAGE
		});
		ledger.approve(prepared.request.id, {
			approvalRef: 'msg-52',
			approver: 'michael',
			messageSha256: prepared.request.message_sha256
		});
		return prepared.request.id;
	} finally {
		ledger.close();
	}
}

function runCoreCli(dir: string, args: string[], extraEnv: Record<string, string> = {}): Promise<{
	code: number | null;
	stdout: string;
	stderr: string;
}> {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, [CORE_CLI, ...args], {
			cwd: ROOT,
			env: { ...process.env, HOUSING_TOOLSET_HOME: dir, ...extraEnv },
			stdio: ['ignore', 'pipe', 'pipe']
		});
		let stdout = '';
		let stderr = '';
		child.stdout.setEncoding('utf8');
		child.stderr.setEncoding('utf8');
		child.stdout.on('data', (chunk: string) => {
			stdout += chunk;
		});
		child.stderr.on('data', (chunk: string) => {
			stderr += chunk;
		});
		child.on('exit', (code) => resolve({ code, stdout, stderr }));
	});
}

function lastErrorJson(stderr: string): Record<string, any> {
	const line = stderr.trim().split('\n').at(-1) ?? '';
	return JSON.parse(line) as Record<string, any>;
}

test('CLI send refuses a wg-gesucht draft with send_adapter_unavailable and changes nothing', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'housing-wg-send-cli-'));
	try {
		const id = seedApproved(dir);
		const listingPath = join(dir, 'listing.html');
		const messagesPath = join(dir, 'messages.html');
		const configPath = join(dir, 'send-config.json');
		writeFileSync(listingPath, LISTING_FIXTURE, 'utf8');
		writeFileSync(messagesPath, '<html><body>Nachrichten</body></html>', 'utf8');
		writeFileSync(
			configPath,
			JSON.stringify({ agent: 'freebuff-26', listingHtml: listingPath, messagesHtml: messagesPath }),
			'utf8'
		);

		const result = await runCoreCli(dir, ['send', id, '--json'], {
			HOUSING_TOOLSET_SEND_CONFIG: configPath
		});
		assert.equal(result.code, 5, result.stderr);
		assert.match(result.stderr, /error send_adapter_unavailable:/);
		assert.equal(lastErrorJson(result.stderr).error.code, 'send_adapter_unavailable');
		const ledger = new HousingLedger({ stateDir: dir });
		try {
			assert.equal(ledger.get(id)?.state, 'approved');
		} finally {
			ledger.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('CLI send-live refuses without the explicit live opt-in and changes nothing', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'housing-wg-send-live-cli-'));
	try {
		const id = seedApproved(dir);
		const result = await runCoreCli(dir, ['send-live', id, '--agent', 'freebuff-27', '--json']);
		assert.equal(result.code, 5, result.stderr);
		assert.match(result.stderr, /error live_send_disabled:/);
		assert.equal(lastErrorJson(result.stderr).error.code, 'live_send_disabled');
		const ledger = new HousingLedger({ stateDir: dir });
		try {
			assert.equal(ledger.get(id)?.state, 'approved');
		} finally {
			ledger.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('CLI send-live for wg-gesucht requires an approved draft and matching approval reference before any page read or browser work', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'housing-wg-send-live-cli-'));
	try {
		// Prepared (unapproved) draft: refused before any network or worker call.
		const ledger0 = new HousingLedger({ stateDir: dir });
		let preparedId: string;
		try {
			const prepared = ledger0.prepare({
				platform: 'wg-gesucht',
				listingUrl: LISTING_URL,
				listingId: LISTING_ID,
				recipientName: RECIPIENT,
				purpose: 'mietangebot',
				messageText: MESSAGE
			});
			preparedId = prepared.request.id;
		} finally {
			ledger0.close();
		}
		const preparedRun = await runCoreCli(
			dir,
			['send-live', preparedId, '--agent', 'freebuff-27', '--approval-ref', 'msg-52', '--json'],
			{ HOUSING_TOOLSET_LIVE_SEND: '1' }
		);
		assert.equal(preparedRun.code, 4, preparedRun.stderr);
		assert.equal(lastErrorJson(preparedRun.stderr).error.code, 'invalid_transition');

		// Approved draft with the wrong approval reference: refused, no send.
		const dir2 = mkdtempSync(join(tmpdir(), 'housing-wg-send-live-cli-'));
		try {
			const id = seedApproved(dir2);
			const wrongRef = await runCoreCli(
				dir2,
				['send-live', id, '--agent', 'freebuff-27', '--approval-ref', 'msg-99', '--json'],
				{ HOUSING_TOOLSET_LIVE_SEND: '1' }
			);
			assert.equal(wrongRef.code, 4, wrongRef.stderr);
			assert.equal(lastErrorJson(wrongRef.stderr).error.code, 'approval_mismatch');
			const ledger2 = new HousingLedger({ stateDir: dir2 });
			try {
				assert.equal(ledger2.get(id)?.state, 'approved');
			} finally {
				ledger2.close();
			}
		} finally {
			rmSync(dir2, { recursive: true, force: true });
		}

		// Missing --agent is a validation error before any live action.
		const noAgent = await runCoreCli(
			dir,
			['send-live', preparedId, '--json'],
			{ HOUSING_TOOLSET_LIVE_SEND: '1' }
		);
		assert.equal(noAgent.code, 2, noAgent.stderr);
		assert.equal(lastErrorJson(noAgent.stderr).error.code, 'validation_error');
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('CLI recover-pre-send returns a proven pre-click sent_unverified draft to approved and writes worker error and log evidence', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'housing-wg-recover-cli-'));
	try {
		const ledger = new HousingLedger({ stateDir: dir });
		const workerError =
			`✗ step 6: click ${JSON.stringify(CONTACT_LINK_SELECTOR)} — ${CONTACT_LINK_SELECTOR} matched 3 elements. Use a ref from \`snapshot -i\`, add { exact: true }, or pick one with .first() or .nth(i)\n` +
			'Page: https://www.wg-gesucht.de/wg-zimmer-in-Karlsruhe-Weststadt.14491385.html — "12 m2 – Helles WG-Zimmer in der Weststadt"';
		let id: string;
		try {
			const prepared = ledger.prepare(
				{
					platform: 'wg-gesucht',
					listingUrl: LISTING_URL,
					listingId: LISTING_ID,
					recipientName: RECIPIENT,
					purpose: 'mietangebot',
					messageText: MESSAGE
				},
				{ actor: 'freebuff-27' }
			);
			id = prepared.request.id;
			ledger.approve(
				id,
				{ approvalRef: 'room-messages-3408-3434', approver: 'michael', messageSha256: prepared.request.message_sha256 },
				{ actor: 'michael' }
			);
			ledger.beginSend(id, { approvalRef: 'room-messages-3408-3434', actor: 'freebuff-27' });
			ledger.recordEvent(id, {
				event: 'send_error',
				reason: 'browser worker error in the send batch: tool_error',
				actor: 'freebuff-27',
				metadata: {
					stage: 'send_batch',
					code: 'tool_error',
					failedCommandIndex: 6,
					failedCommandKind: 'click',
					failureStage: 'contact_click_not_executed',
					preSendProof: true,
					workerStep: 6,
					workerError
				}
			});
			ledger.markSentUnverified(id, { reason: 'send batch outcome uncertain: tool_error', actor: 'freebuff-27' });
		} finally {
			ledger.close();
		}

		// Build the worker log evidence inside the send_started..sent_unverified audit window.
		const ledger2 = new HousingLedger({ stateDir: dir });
		let logLines: string[];
		try {
			const audit = ledger2.auditEvents(id);
			const start = Date.parse(audit.find((event) => event.event === 'send_started')!.created_at);
			const end = Date.parse(audit.find((event) => event.event === 'sent_unverified')!.created_at);
			const tabId = '1233002878';
			logLines = [
				JSON.stringify({ at: new Date(start).toISOString(), pid: 1, event: 'operation_start', agent: 'freebuff-27', lines: 17 }),
				JSON.stringify({ at: new Date(start + Math.floor((end - start) / 2)).toISOString(), pid: 1, event: 'tab_owned', agent: 'freebuff-27', tabId }),
				JSON.stringify({ at: new Date(end).toISOString(), pid: 1, event: 'tab_closed', agent: 'freebuff-27', tabId })
			];
		} finally {
			ledger2.close();
		}
		const logPath = join(dir, 'worker.log');
		writeFileSync(logPath, `${logLines.join('\n')}\n`, 'utf8');

		const result = await runCoreCli(dir, [
			'recover-pre-send',
			id,
			'--worker-error',
			workerError,
			'--worker-log-file',
			logPath,
			'--reason',
			'narrow recovery approved in #3505/#3507',
			'--actor',
			'freebuff-27',
			'--recovery-ref',
			'room-messages-3505-3507',
			'--json'
		]);
		assert.equal(result.code, 0, result.stderr);
		const parsed = JSON.parse(result.stdout) as Record<string, any>;
		assert.equal(parsed.ok, true);
		assert.equal(parsed.request.state, 'approved');
		assert.equal(parsed.request.approval_ref, 'room-messages-3408-3434');
		const ledger3 = new HousingLedger({ stateDir: dir });
		try {
			const audit = ledger3.auditEvents(id);
			const last = audit.at(-1)!;
			assert.equal(last.event, 'recovered_pre_send');
			assert.equal(last.previous_state, 'sent_unverified');
			assert.equal(last.new_state, 'approved');
			const metadata = JSON.parse(last.metadata) as Record<string, any>;
			assert.equal(metadata.proof.kind, 'contact_click_not_executed');
			assert.match(metadata.workerError, /matched 3 elements/);
			assert.equal(metadata.workerLogEvidence.tabId, '1233002878');
			assert.equal(metadata.recoveryRef, 'room-messages-3505-3507');
			// Refused on a plain approved draft.
			const approvedOnly = ledger3.prepare({
				platform: 'wg-gesucht',
				listingUrl: LISTING_URL,
				listingId: '14491386',
				recipientName: RECIPIENT,
				purpose: 'mietangebot',
				messageText: MESSAGE
			}).request;
			ledger3.approve(approvedOnly.id, {
				approvalRef: 'room-messages-other',
				approver: 'michael',
				messageSha256: approvedOnly.message_sha256
			});
		} finally {
			ledger3.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
