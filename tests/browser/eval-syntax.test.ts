// Syntax check for every browser `eval` command string the send flows build.
// The worker runs these strings in the page through the Browser MCP daemon,
// so a JavaScript syntax error like a broken ternary is not caught at build
// time. Each command must parse as a JavaScript function body.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	buildSendCommands as buildKlSendCommands,
	LOGIN_GATE_EVAL_COMMAND as KL_LOGIN_GATE_EVAL_COMMAND,
	VERIFICATION_EVAL_COMMAND as KL_VERIFICATION_EVAL_COMMAND
} from '../../src/platforms/kleinanzeigen/send.ts';
import {
	buildOpenThreadCommand,
	buildPreSendGuardCommand,
	buildSendCommands as buildWgSendCommands,
	THREAD_VERIFICATION_EVAL_COMMAND
} from '../../src/platforms/wg-gesucht/send.ts';

function assertEvalCommandParses(name: string, command: string): void {
	assert.ok(command.startsWith('eval '), `${name} starts with "eval "`);
	const code = command.slice('eval '.length);
	assert.doesNotThrow(
		() => new Function(code),
		`${name} is valid JavaScript`
	);
}

function assertAllEvalCommandsParse(platform: string, commands: string[]): void {
	let evalCount = 0;
	for (const [index, command] of commands.entries()) {
		if (!command.startsWith('eval ')) continue;
		evalCount += 1;
		assertEvalCommandParses(`${platform} command ${index}`, command);
	}
	assert.ok(evalCount > 0, `${platform} batch has at least one eval command`);
}

test('kleinanzeigen eval command strings parse as JavaScript', () => {
	assertEvalCommandParses('LOGIN_GATE_EVAL_COMMAND', KL_LOGIN_GATE_EVAL_COMMAND);
	assertEvalCommandParses('VERIFICATION_EVAL_COMMAND', KL_VERIFICATION_EVAL_COMMAND);
	assertAllEvalCommandsParse(
		'kleinanzeigen',
		buildKlSendCommands(
			'https://www.kleinanzeigen.de/s-anzeige/moebliertes-wg-zimmer/3607062728-199-9187',
			'Test message'
		)
	);
});

test('wg-gesucht eval command strings parse as JavaScript', () => {
	assertEvalCommandParses('THREAD_VERIFICATION_EVAL_COMMAND', THREAD_VERIFICATION_EVAL_COMMAND);
	assertEvalCommandParses('buildPreSendGuardCommand("Jonas Huber")', buildPreSendGuardCommand('Jonas Huber'));
	assertEvalCommandParses(
		'buildOpenThreadCommand("12 m2 – Helles WG-Zimmer")',
		buildOpenThreadCommand('12 m2 – Helles WG-Zimmer')
	);
	assertAllEvalCommandsParse(
		'wg-gesucht',
		buildWgSendCommands(
			'https://www.wg-gesucht.de/wg-zimmer-in-Karlsruhe-Weststadt.14491385.html',
			'Test message',
			'Jonas Huber',
			'12 m2 – Helles WG-Zimmer in der Weststadt | 3er-WG im Neustart | 350 €'
		)
	);
});
