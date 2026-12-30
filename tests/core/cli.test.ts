// Subprocess tests for the offline CLI over a temporary state directory.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HousingLedger, sha256Hex } from '../../src/core/ledger.ts';

const repoDir = join(import.meta.dirname, '..', '..');
const cliPath = join(repoDir, 'src', 'cli.ts');
const MESSAGE = 'Guten Tag,\n\nbitte senden Sie mir ein Mietangebot.\n\nMit freundlichen Grüßen\nMichael Banucu';
const MESSAGE_HASH = sha256Hex(MESSAGE);

function runCli(args: string[], stateDir: string): { status: number | null; stdout: string; stderr: string } {
	const result = spawnSync(process.execPath, [cliPath, ...args], {
		env: { ...process.env, HOUSING_TOOLSET_HOME: stateDir },
		encoding: 'utf8',
		timeout: 30_000
	});
	return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function parseJson(stdout: string): Record<string, any> {
	return JSON.parse(stdout) as Record<string, any>;
}

function prepareArgs(overrides: Record<string, string> = {}): string[] {
	const values: Record<string, string> = {
		'--platform': 'kleinanzeigen',
		'--listing-url': 'https://www.kleinanzeigen.de/s-anzeige/moebliertes-wg-zimmer/3607062728-199-9187',
		'--listing-id': '3607062728',
		'--recipient': 'S.B',
		'--purpose': 'mietangebot',
		'--message': MESSAGE,
		...overrides
	};
	return ['prepare', ...Object.entries(values).flat()];
}

function withStateDir<T>(fn: (dir: string) => T): T {
	const dir = mkdtempSync(join(tmpdir(), 'housing-cli-'));
	try {
		return fn(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test('CLI status, prepare, show, approve, list and the send placeholder', () => {
	withStateDir((dir) => {
		const emptyStatus = runCli(['status', '--json'], dir);
		assert.equal(emptyStatus.status, 0, emptyStatus.stderr);
		const status0 = parseJson(emptyStatus.stdout);
		assert.equal(status0.total, 0);
		assert.equal(status0.byState.prepared, 0);
		assert.equal(status0.dbPath, join(dir, 'ledger.sqlite'));

		const prepared = runCli([...prepareArgs(), '--actor', 'freebuff-27', '--json'], dir);
		assert.equal(prepared.status, 0, prepared.stderr);
		const preparedJson = parseJson(prepared.stdout);
		assert.equal(preparedJson.ok, true);
		assert.equal(preparedJson.duplicate, false);
		const id = preparedJson.request.id as string;
		assert.equal(preparedJson.request.state, 'prepared');
		assert.equal(preparedJson.request.message_sha256, MESSAGE_HASH);

		const shown = runCli(['show', id, '--json'], dir);
		assert.equal(shown.status, 0, shown.stderr);
		const shownJson = parseJson(shown.stdout);
		assert.equal(shownJson.request.id, id);
		assert.equal(shownJson.audit.length, 1);
		assert.equal(shownJson.audit[0].event, 'prepared');

		const badApprove = runCli(
			['approve', id, '--approval-ref', 'msg-52', '--approver', 'michael', '--message-sha256', sha256Hex('other'), '--json'],
			dir
		);
		assert.equal(badApprove.status, 4);
		assert.match(badApprove.stderr, /error approval_mismatch:/);
		assert.equal(parseJson(runCli(['show', id, '--json'], dir).stdout).request.state, 'prepared');

		const approved = runCli(
			['approve', id, '--approval-ref', 'msg-52', '--approver', 'michael', '--message-sha256', MESSAGE_HASH, '--json'],
			dir
		);
		assert.equal(approved.status, 0, approved.stderr);
		const approvedJson = parseJson(approved.stdout);
		assert.equal(approvedJson.request.state, 'approved');
		assert.equal(approvedJson.request.approval_ref, 'msg-52');

		const status1 = parseJson(runCli(['status', '--json'], dir).stdout);
		assert.equal(status1.total, 1);
		assert.equal(status1.byState.approved, 1);

		const listed = parseJson(runCli(['list', '--state', 'approved', '--json'], dir).stdout);
		assert.equal(listed.requests.length, 1);
		assert.equal(listed.requests[0].id, id);
		assert.equal(parseJson(runCli(['list', '--state', 'prepared', '--json'], dir).stdout).requests.length, 0);

		const send = runCli(['send', id, '--json'], dir);
		assert.equal(send.status, 5);
		assert.match(send.stderr, /error send_adapter_unavailable:/);
		const errorLine = send.stderr.trim().split('\n').at(-1) ?? '';
		assert.equal(JSON.parse(errorLine).error.code, 'send_adapter_unavailable');
		assert.equal(parseJson(runCli(['show', id, '--json'], dir).stdout).request.state, 'approved');
	});
});

test('CLI correct-recipient corrects an unsent approved draft and refuses prepared drafts', () => {
	withStateDir((dir) => {
		const id = parseJson(runCli([...prepareArgs(), '--json'], dir).stdout).request.id as string;

		const tooEarly = runCli(['correct-recipient', id, '--recipient', 'M.K', '--json'], dir);
		assert.equal(tooEarly.status, 4);
		assert.match(tooEarly.stderr, /error invalid_transition:/);

		const approved = runCli(
			['approve', id, '--approval-ref', 'msg-52', '--approver', 'michael', '--message-sha256', MESSAGE_HASH, '--json'],
			dir
		);
		assert.equal(approved.status, 0, approved.stderr);

		const corrected = runCli(
			['correct-recipient', id, '--recipient', 'M.K', '--actor', 'freebuff-26', '--reason', 'account name differs', '--json'],
			dir
		);
		assert.equal(corrected.status, 0, corrected.stderr);
		const correctedJson = parseJson(corrected.stdout);
		assert.equal(correctedJson.request.state, 'approved');
		assert.equal(correctedJson.request.recipient_name, 'M.K');
		assert.equal(correctedJson.request.message_sha256, MESSAGE_HASH);
		assert.equal(correctedJson.request.approval_ref, 'msg-52');

		const shown = parseJson(runCli(['show', id, '--json'], dir).stdout);
		assert.equal(shown.request.recipient_name, 'M.K');
		assert.equal(shown.audit.at(-1).event, 'recipient_corrected');
		assert.equal(shown.audit.at(-1).previous_state, 'approved');
		assert.equal(shown.audit.at(-1).new_state, 'approved');
	})
});

test('CLI prepare accepts a message file, reports duplicates and hash mismatch', () => {
	withStateDir((dir) => {
		const messageFile = join(dir, 'message.txt');
		writeFileSync(messageFile, MESSAGE, 'utf8');
		const args = prepareArgs();
		const withoutMessage = args.slice(0, -2).concat('--message-file', messageFile, '--json');
		const first = runCli(withoutMessage, dir);
		assert.equal(first.status, 0, first.stderr);
		const id = parseJson(first.stdout).request.id as string;

		const duplicate = runCli(withoutMessage, dir);
		assert.equal(duplicate.status, 0, duplicate.stderr);
		const duplicateJson = parseJson(duplicate.stdout);
		assert.equal(duplicateJson.duplicate, true);
		assert.equal(duplicateJson.hashMismatch, false);
		assert.equal(duplicateJson.request.id, id);

		const changed = runCli([...prepareArgs({ '--message': 'Ein ganz anderer Text.' }), '--json'], dir);
		assert.equal(changed.status, 4);
		assert.match(changed.stderr, /error duplicate_request:/);
		assert.equal(parseJson(runCli(['show', id, '--json'], dir).stdout).request.message_text, MESSAGE);
		assert.equal(parseJson(runCli(['status', '--json'], dir).stdout).total, 1);
	});
});

test('CLI placeholders validate state and exit codes are clear', () => {
	withStateDir((dir) => {
		const prepared = parseJson(runCli([...prepareArgs(), '--json'], dir).stdout).request.id as string;

		const sendPrepared = runCli(['send', prepared], dir);
		assert.equal(sendPrepared.status, 4);
		assert.match(sendPrepared.stderr, /error invalid_transition:/);
		assert.equal(parseJson(runCli(['show', prepared, '--json'], dir).stdout).request.state, 'prepared');

		const verifyPrepared = runCli(['verify', prepared], dir);
		assert.equal(verifyPrepared.status, 4);
		assert.match(verifyPrepared.stderr, /error invalid_transition:/);

		// Build a sent request through the API, then check the verify placeholder.
		const ledger = new HousingLedger({ stateDir: dir });
		const sentId = prepared;
		ledger.approve(sentId, { approvalRef: 'msg-52', approver: 'michael', messageSha256: MESSAGE_HASH });
		ledger.beginSend(sentId);
		ledger.markSent(sentId);
		ledger.close();

		const verifySent = runCli(['verify', sentId, '--json'], dir);
		assert.equal(verifySent.status, 5);
		assert.match(verifySent.stderr, /error verify_adapter_not_implemented:/);
		const after = new HousingLedger({ stateDir: dir });
		try {
			assert.equal(after.get(sentId)?.state, 'sent');
		} finally {
			after.close();
		}

		assert.equal(runCli(['show', 'missing-id'], dir).status, 3);
		assert.equal(runCli(['show'], dir).status, 2);
		assert.equal(runCli(['prepare', '--platform', 'kleinanzeigen'], dir).status, 2);
		assert.equal(runCli(['nonsense'], dir).status, 2);
		assert.equal(runCli(['status'], dir).status, 0);
	});
});
