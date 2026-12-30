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
