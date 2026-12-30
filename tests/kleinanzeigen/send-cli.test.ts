// CLI refusal tests for the guarded send path.
//
// The guarded adapter is tested with injected fake worker/page ports in
// send.test.ts. The CLI and MCP send tools must stay blocked in every
// environment until a live deployment is reviewed and approved: no
// environment variable may switch them onto a real or fake browser worker.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HousingLedger } from '../../src/core/ledger.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const CORE_CLI = join(ROOT, 'src', 'cli.ts');
const LISTING_FIXTURE = readFileSync(join(ROOT, 'fixtures', 'kleinanzeigen', 'listing.html'), 'utf8');
const LISTING_URL = 'https://www.kleinanzeigen.de/s-anzeige/moebliertes-wg-zimmer/3607062728-199-9187';
const AD_ID = '3607062728';
const RECIPIENT = 'S.B';
const MESSAGE = [
	'Guten Tag,',
	'',
	'bitte senden Sie mir ein Mietangebot für die Wohnung in der Bachstraße 33.',
	'',
	'Mit freundlichen Grüßen',
	'Michael Banucu'
].join('\n');

function seedApproved(dir: string): string {
	const ledger = new HousingLedger({ stateDir: dir });
	try {
		const prepared = ledger.prepare({
			platform: 'kleinanzeigen',
			listingUrl: LISTING_URL,
			listingId: AD_ID,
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

test('CLI send refuses with send_adapter_unavailable and changes nothing', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'housing-send-cli-'));
	try {
		const id = seedApproved(dir);
		const result = await runCoreCli(dir, ['send', id, '--json']);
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

test('CLI send still refuses when an offline config JSON is present', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'housing-send-cli-'));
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

test('send-live refuses without the explicit live opt-in and changes nothing', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'housing-send-live-cli-'));
	try {
		const id = seedApproved(dir);
		const result = await runCoreCli(dir, ['send-live', id, '--agent', 'freebuff-26', '--json']);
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

test('send-live requires an approved draft and a matching approval reference before any page read or browser work', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'housing-send-live-cli-'));
	try {
		// Prepared (unapproved) draft: refused before any network or worker call.
		const ledger0 = new HousingLedger({ stateDir: dir });
		let preparedId: string;
		try {
			const prepared = ledger0.prepare({
				platform: 'kleinanzeigen',
				listingUrl: LISTING_URL,
				listingId: AD_ID,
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
			['send-live', preparedId, '--agent', 'freebuff-26', '--approval-ref', 'msg-52', '--json'],
			{ HOUSING_TOOLSET_LIVE_SEND: '1' }
		);
		assert.equal(preparedRun.code, 4, preparedRun.stderr);
		assert.equal(lastErrorJson(preparedRun.stderr).error.code, 'invalid_transition');

		// Approved draft with the wrong approval reference: refused, no send.
		const dir2 = mkdtempSync(join(tmpdir(), 'housing-send-live-cli-'));
		try {
			const id = seedApproved(dir2);
			const wrongRef = await runCoreCli(
				dir2,
				['send-live', id, '--agent', 'freebuff-26', '--approval-ref', 'msg-99', '--json'],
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
