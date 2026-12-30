// End-to-end offline CLI tests for the guarded send path: core CLI +
// persistent worker + fake Browser MCP server + saved HTML. No network, no
// real browser, no real account, no real message.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { releaseHumanCheck } from '../../src/browser/client.ts';
import { HousingLedger } from '../../src/core/ledger.ts';
import {
	ROOT,
	cleanupSandbox,
	makeSandbox,
	readFakeState,
	readLog,
	startWorker,
	stopWorkerProc,
	type Sandbox
} from '../browser/helpers.ts';

const CORE_CLI = join(ROOT, 'src', 'cli.ts');
const LISTING_FIXTURE = readFileSync(join(ROOT, 'fixtures', 'kleinanzeigen', 'listing.html'), 'utf8');
const LISTING_URL = 'https://www.kleinanzeigen.de/s-anzeige/moebliertes-wg-zimmer/3607062728-199-9187';
const AD_ID = '3607062728';
const RECIPIENT = 'S.B';
const LISTING_TITLE = 'Möbliertes WG-Zimmer in Karlsruhe-Mühlburg – ab sofort frei!';
const MESSAGE = [
	'Guten Tag,',
	'',
	'bitte senden Sie mir ein Mietangebot für die Wohnung in der Bachstraße 33.',
	'',
	'Mit freundlichen Grüßen',
	'Michael Banucu'
].join('\n');
const SECRET_SENTINEL = 'SECRET-CSRF-VALUE-123';

function loggedInListing(): string {
	return LISTING_FIXTURE.replace(/<meta name="_csrf" content="[^"]*">/, `<meta name="_csrf" content="${SECRET_SENTINEL}">`)
		.replace('{ isLoggedIn: false, loggedInUserName: "" }', '{ isLoggedIn: true, loggedInUserName: "Michael" }')
		.replace(/<button id="viewad-contact-button-login"[\s\S]*?<\/button>/, '');
}

function messagesPage(threads: Array<{ conversationId: string; messageId: string }>): string {
	const items = threads
		.map(
			(thread) => `<li class="message-thread" data-conversation-id="${thread.conversationId}" data-thread-url="https://www.kleinanzeigen.de/m-nachrichten.html?conversationId=${thread.conversationId}">
  <span class="message-thread--poster">${RECIPIENT}</span>
  <span class="message-thread--ad-title">${LISTING_TITLE.replace(/&/g, '&amp;')}</span>
  <div class="message-thread--messages">
    <div class="message-item" data-message-id="${thread.messageId}" data-direction="outgoing">${MESSAGE.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>')}</div>
  </div>
</li>`
		)
		.join('\n');
	return `<html><head><title>Nachrichten</title></head><body><ul id="message-threads">${items}</ul></body></html>`;
}

function seedApproved(sandbox: Sandbox): string {
	const ledger = new HousingLedger({ stateDir: sandbox.home });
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

function writeSendConfig(sandbox: Sandbox, options: { listingHtml: string; messagesHtml: string }): string {
	const listingPath = join(sandbox.root, 'send-listing.html');
	const messagesPath = join(sandbox.root, 'send-messages.html');
	const configPath = join(sandbox.root, 'send-config.json');
	writeFileSync(listingPath, options.listingHtml, 'utf8');
	writeFileSync(messagesPath, options.messagesHtml, 'utf8');
	writeFileSync(configPath, JSON.stringify({ agent: 'freebuff-26', listingHtml: listingPath, messagesHtml: messagesPath }), 'utf8');
	return configPath;
}

function runCoreCli(
	sandbox: Sandbox,
	args: string[],
	extraEnv: Record<string, string> = {}
): Promise<{ code: number | null; stdout: string; stderr: string }> {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, [CORE_CLI, ...args], {
			cwd: ROOT,
			env: sandbox.env(extraEnv),
			stdio: ['ignore', 'pipe', 'pipe']
		});
		let stdout = '';
		let stderr = '';
		child.stdout!.setEncoding('utf8');
		child.stderr!.setEncoding('utf8');
		child.stdout!.on('data', (chunk: string) => {
			stdout += chunk;
		});
		child.stderr!.on('data', (chunk: string) => {
			stderr += chunk;
		});
		child.on('exit', (code) => resolve({ code, stdout, stderr }));
	});
}

function readLedgerState(sandbox: Sandbox, id: string): HousingLedger {
	return new HousingLedger({ stateDir: sandbox.home });
}

function lastErrorJson(stderr: string): Record<string, any> {
	const line = stderr.trim().split('\n').at(-1) ?? '';
	return JSON.parse(line) as Record<string, any>;
}

test('CLI send without a send config refuses and changes nothing', async () => {
	const sandbox = makeSandbox();
	try {
		const id = seedApproved(sandbox);
		const result = await runCoreCli(sandbox, ['send', id, '--json']);
		assert.equal(result.code, 5, result.stderr);
		assert.match(result.stderr, /error send_adapter_unavailable:/);
		assert.equal(lastErrorJson(result.stderr).error.code, 'send_adapter_unavailable');
		const ledger = readLedgerState(sandbox, id);
		try {
			assert.equal(ledger.get(id)?.state, 'approved');
		} finally {
			ledger.close();
		}
	} finally {
		cleanupSandbox(sandbox);
	}
});

test('CLI send with the offline config fills the contact form, clicks once and verifies the thread', async () => {
	const sandbox = makeSandbox();
	let proc = null;
	try {
		const configPath = writeSendConfig(sandbox, {
			listingHtml: loggedInListing(),
			messagesHtml: messagesPage([{ conversationId: 'conv-0003', messageId: 'msg-0009' }])
		});
		const id = seedApproved(sandbox);
		proc = await startWorker(sandbox);
		const result = await runCoreCli(sandbox, ['send', id, '--json'], {
			HOUSING_TOOLSET_SEND_CONFIG: configPath
		});
		assert.equal(result.code, 0, result.stderr);
		const payload = JSON.parse(result.stdout) as Record<string, any>;
		assert.equal(payload.ok, true);
		assert.equal(payload.status, 'verified');
		assert.equal(payload.state, 'verified');
		assert.equal(payload.threadUrl, 'https://www.kleinanzeigen.de/m-nachrichten.html?conversationId=conv-0003');
		assert.equal(payload.messageId, 'msg-0009');

		const ledger = readLedgerState(sandbox, id);
		try {
			const record = ledger.get(id)!;
			assert.equal(record.state, 'verified');
			assert.equal(record.verified_thread_url, payload.threadUrl);
			assert.equal(record.conversation_id, 'conv-0003');
			assert.equal(record.platform_message_id, 'msg-0009');
			const events = ledger.auditEvents(id).map((event) => event.event);
			assert.deepEqual(events, ['prepared', 'approved', 'send_started', 'send_clicked', 'sent', 'verified']);
			const auditText = JSON.stringify(ledger.auditEvents(id));
			assert.ok(!auditText.includes(SECRET_SENTINEL));
			assert.ok(!/csrf|cookie|token/i.test(auditText.replace(/"(approvalRef|messageSha256|token)"[^,}]*/g, '')));
		} finally {
			ledger.close();
		}

		const log = readLog(sandbox);
		const calls = log.filter((entry) => entry.event === 'call_start').map((entry) => String(entry.commands));
		assert.equal(log.filter((entry) => entry.event === 'form_open').length, 1);
		assert.equal(log.filter((entry) => entry.event === 'form_submit_click').length, 1);
		assert.equal(log.filter((entry) => entry.event === 'form_type').length, 1);
		const typed = calls.find((entry) => entry.includes('#viewad-contact-message')) ?? '';
		assert.ok(typed.includes(JSON.stringify(MESSAGE)));
		for (const command of calls) {
			assert.doesNotMatch(command, /s-anbieter-kontaktieren|X-CSRF|_csrf|csrf/i);
		}
		const fake = readFakeState(sandbox);
		assert.equal(fake.tabs.length, 0);
		assert.equal(fake.sentMessages.length, 1);
		assert.equal(fake.sentMessages[0].message, MESSAGE);
		assert.equal(fake.sentMessages[0].adUrl, LISTING_URL);

		const workerLog = readFileSync(join(sandbox.home, 'worker.log'), 'utf8');
		assert.ok(!workerLog.includes(SECRET_SENTINEL));
		assert.ok(!workerLog.includes('Guten Tag'));
		assert.ok(!/csrf|cookie|token/i.test(workerLog));

		// A second CLI send is refused without a second click.
		const again = await runCoreCli(sandbox, ['send', id, '--json'], {
			HOUSING_TOOLSET_SEND_CONFIG: configPath
		});
		assert.equal(again.code, 4, again.stderr);
		assert.equal(lastErrorJson(again.stderr).error.code, 'invalid_transition');
		assert.equal(readLog(sandbox).filter((entry) => entry.event === 'form_submit_click').length, 1);
	} finally {
		await stopWorkerProc(proc);
		cleanupSandbox(sandbox);
	}
});

test('CLI send with a lost thread ends sent_unverified, never retries, exit 6', async () => {
	const sandbox = makeSandbox({ FAKE_MCP_SEND_MODE: 'lost' });
	let proc = null;
	try {
		const configPath = writeSendConfig(sandbox, {
			listingHtml: loggedInListing(),
			messagesHtml: messagesPage([])
		});
		const id = seedApproved(sandbox);
		proc = await startWorker(sandbox, { FAKE_MCP_SEND_MODE: 'lost' });
		const result = await runCoreCli(sandbox, ['send', id, '--json'], {
			HOUSING_TOOLSET_SEND_CONFIG: configPath
		});
		assert.equal(result.code, 6, result.stderr);
		const error = lastErrorJson(result.stderr).error;
		assert.equal(error.code, 'sent_unverified');
		assert.equal(error.details.state, 'sent_unverified');
		const ledger = readLedgerState(sandbox, id);
		try {
			assert.equal(ledger.get(id)?.state, 'sent_unverified');
			assert.deepEqual(
				ledger.auditEvents(id).map((event) => event.event),
				['prepared', 'approved', 'send_started', 'send_clicked', 'sent_unverified']
			);
		} finally {
			ledger.close();
		}
		assert.equal(readLog(sandbox).filter((entry) => entry.event === 'form_submit_click').length, 1);

		const again = await runCoreCli(sandbox, ['send', id, '--json'], {
			HOUSING_TOOLSET_SEND_CONFIG: configPath
		});
		assert.equal(again.code, 4, again.stderr);
		assert.equal(lastErrorJson(again.stderr).error.code, 'invalid_transition');
		assert.equal(readLog(sandbox).filter((entry) => entry.event === 'form_submit_click').length, 1);
	} finally {
		await stopWorkerProc(proc);
		cleanupSandbox(sandbox);
	}
});

test('CLI send on a captcha page returns human_check_required, leaves the tab open and clicks nothing', async () => {
	const sandbox = makeSandbox({ FAKE_MCP_SEND_MODE: 'captcha_on_listing' });
	let proc = null;
	try {
		const configPath = writeSendConfig(sandbox, {
			listingHtml: loggedInListing(),
			messagesHtml: messagesPage([])
		});
		const id = seedApproved(sandbox);
		proc = await startWorker(sandbox, { FAKE_MCP_SEND_MODE: 'captcha_on_listing' });
		const result = await runCoreCli(sandbox, ['send', id, '--json'], {
			HOUSING_TOOLSET_SEND_CONFIG: configPath
		});
		assert.equal(result.code, 6, result.stderr);
		const error = lastErrorJson(result.stderr).error;
		assert.equal(error.code, 'human_check_required');
		assert.equal(error.details.blockedUrl, 'https://www.kleinanzeigen.de/captcha.html');
		assert.equal(error.details.pageTitle, 'CUBA human verification');
		assert.equal(readLog(sandbox).filter((entry) => entry.event === 'form_submit_click').length, 0);
		const fake = readFakeState(sandbox);
		assert.equal(fake.tabs.length, 1);
		const ledger = readLedgerState(sandbox, id);
		try {
			assert.equal(ledger.get(id)?.state, 'approved');
			const human = ledger.auditEvents(id).filter((event) => event.event === 'human_check');
			assert.equal(human.length, 1);
		} finally {
			ledger.close();
		}
		const released = await releaseHumanCheck({ home: sandbox.home });
		assert.equal(released.ok, true, JSON.stringify(released));
		assert.equal(readFakeState(sandbox).tabs.length, 0);
	} finally {
		await stopWorkerProc(proc);
		cleanupSandbox(sandbox);
	}
});
