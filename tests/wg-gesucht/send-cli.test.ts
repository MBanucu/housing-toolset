// CLI refusal test for the guarded WG-Gesucht send path (issue 6).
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
const LISTING_FIXTURE = readFileSync(join(ROOT, 'fixtures', 'wg-gesucht', 'listing-weststadt.html'), 'utf8');
const LISTING_URL = 'https://www.wg-gesucht.de/wg-zimmer-in-Karlsruhe-Weststadt.14491385.html';
const LISTING_ID = '14491385';
const RECIPIENT = 'Jonas';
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
