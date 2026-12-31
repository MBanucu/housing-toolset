#!/usr/bin/env node
// Offline CLI for the housing-toolset core (issue 2). It reads and writes the
// SQLite ledger only; send and verify are validated placeholders until the
// guarded platform adapters (issues 4 and 6) exist.

import { readFileSync } from 'node:fs';
import { EXIT_CODES, HousingToolsetError, exitCodeForError, isHousingToolsetError } from './core/errors.ts';
import { HousingLedger, type RequestRecord } from './core/ledger.ts';
import { importOfferFromUrl } from './core/offer-import.ts';
import { assertTransition } from './core/state-machine.ts';
import { runGuardedSend as runKleinanzeigenGuardedSend } from './platforms/kleinanzeigen/send.ts';
import {
	createPublicListingPages as createKleinanzeigenListingPages,
	createWorkerPort as createKleinanzeigenWorkerPort,
	isLiveSendEnabled,
	LIVE_SEND_ENV
} from './platforms/kleinanzeigen/live.ts';
import { runGuardedSend as runWgGesuchtGuardedSend } from './platforms/wg-gesucht/send.ts';
import {
	createPublicListingPages as createWgGesuchtListingPages,
	createWorkerPort as createWgGesuchtWorkerPort
} from './platforms/wg-gesucht/live.ts';


type ParsedArgs = {
	positionals: string[];
	flags: Record<string, string | true>;
};

function parseArgs(argv: string[], allowedValueFlags: readonly string[], allowJson: boolean): ParsedArgs {
	const positionals: string[] = [];
	const flags: Record<string, string | true> = {};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === '--json') {
			if (!allowJson) throw new HousingToolsetError('validation_error', '--json is not allowed here');
			flags.json = true;
			continue;
		}
		if (arg.startsWith('--')) {
			const key = arg.slice(2);
			if (!allowedValueFlags.includes(key)) {
				throw new HousingToolsetError('validation_error', `unknown option --${key}`, { option: key });
			}
			const value = argv[i + 1];
			if (value === undefined || value.startsWith('--')) {
				throw new HousingToolsetError('validation_error', `option --${key} needs a value`, { option: key });
			}
			flags[key] = value;
			i++;
			continue;
		}
		positionals.push(arg);
	}
	return { positionals, flags };
}

function stringFlag(flags: Record<string, string | true>, key: string): string | undefined {
	const value = flags[key];
	return typeof value === 'string' ? value : undefined;
}

function requireFlag(flags: Record<string, string | true>, key: string): string {
	const value = stringFlag(flags, key);
	if (value === undefined) throw new HousingToolsetError('validation_error', `missing required option --${key}`, { option: key });
	return value;
}

function printJson(value: unknown): void {
	process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function printRequest(record: RequestRecord): void {
	process.stdout.write(`id: ${record.id}\n`);
	process.stdout.write(`state: ${record.state}\n`);
	process.stdout.write(`platform: ${record.platform}\n`);
	process.stdout.write(`listing: ${record.listing_id} (${record.listing_url})\n`);
	process.stdout.write(`recipient: ${record.recipient_name}\n`);
	process.stdout.write(`purpose: ${record.purpose}\n`);
	process.stdout.write(`message sha256: ${record.message_sha256}\n`);
	if (record.approval_ref) process.stdout.write(`approval ref: ${record.approval_ref}\n`);
	if (record.approver) process.stdout.write(`approver: ${record.approver}\n`);
	if (record.approved_at) process.stdout.write(`approved at: ${record.approved_at}\n`);
	if (record.verified_thread_url) process.stdout.write(`verified thread: ${record.verified_thread_url}\n`);
	if (record.last_error) process.stdout.write(`last error: ${record.last_error}\n`);
}

function usage(): string {
	return [
		'Usage: node src/cli.ts <command> [options] [--json]',
		'',
		'Commands:',
		'  status                         show ledger location and counts by state',
		'  list [--state <state>]         list requests',
		'  show <id>                      show one request',
		'  prepare --platform <p> --listing-url <url> --listing-id <id> --recipient <name>',
		'          --purpose <purpose> (--message <text> | --message-file <path>) [--actor <name>]',
		'  approve <id> --approval-ref <ref> --approver <name> --message-sha256 <hash>',
		'          [--listing-id <id>] [--actor <name>]',
		'  correct-recipient <id> --recipient <name> [--reason <text>] [--actor <name>]',
		'          correct the recipient of an unsent approved draft (also failed -> approved);',
		'          message text, hash and approval stay unchanged',
		'  recover-pre-send <id> --worker-error <text> --worker-log-file <path> --reason <text>',
		'          [--actor <name>] [--recovery-ref <ref>]',
		'          narrow audited recovery of sent_unverified -> approved only when the worker error',
		'          and worker log prove the batch stopped before any click, fill or submit',
		'  confirm-sent-unverified <id> --proof-file <path> --approval-ref <ref> --actor <name>',
		'          one-off verification-only correction for the pinned Weststadt sent_unverified',
		'          record from its bounded read-only thread-proof JSON; reads no browser, sends nothing',
		'  send <id>                      placeholder; validates the request and exits non-zero',
		'  send-live <id> --agent <name>  explicit live send: one guarded worker batch in one tab;',
		'          [--approval-ref <ref>] [--actor <name>]',
		'          (requires ' + LIVE_SEND_ENV + '=1 and an approved draft with matching hash)',
		'  verify <id>                    placeholder; validates the request and exits non-zero',
		'  thread <id>                    show recorded thread verification evidence',
		'  offer-import <url> [--lang de|en]  read one allowlisted WG-Gesucht or Kleinanzeigen listing URL',
		'          and print a prefilled Mietangebot link (#offer=...); missing fields are listed,',
		'          never guessed; read-only, no cookies, no login, no browser',
		'',
		'Exit codes: 0 ok, 2 validation error, 3 not found, 4 state/approval conflict or pre-send check,',
		'            5 adapter not implemented or not configured, 6 human check or unverified send.',
		'State directory: $HOUSING_TOOLSET_HOME or ~/.local/share/housing-toolset.'
	].join('\n');
}

async function run(argv: string[]): Promise<number> {
	if (argv.length === 0 || argv[0] === '-h' || argv[0] === '--help' || argv[0] === 'help') {
		process.stdout.write(`${usage()}\n`);
		return EXIT_CODES.ok;
	}
	const command = argv[0];
	const rawRest = argv.slice(1);
	const wantsJson = rawRest.includes('--json');
	const parse = (allowed: readonly string[]): ParsedArgs => parseArgs(rawRest, allowed, true);

	let ledger: HousingLedger | null = null;
	const open = (): HousingLedger => {
		ledger = new HousingLedger();
		return ledger;
	};

	try {
		switch (command) {
			case 'status': {
				parse([]);
				const result = open().status();
				if (wantsJson) printJson(result);
				else {
					process.stdout.write(`state dir: ${result.stateDir}\n`);
					process.stdout.write(`database: ${result.dbPath}\n`);
					process.stdout.write(`requests: ${result.total}\n`);
					for (const state of Object.keys(result.byState)) {
						const count = result.byState[state as keyof typeof result.byState];
						if (count > 0) process.stdout.write(`  ${state}: ${count}\n`);
					}
				}
				return EXIT_CODES.ok;
			}
			case 'list': {
				const parsed = parse(['state']);
				if (parsed.positionals.length > 0) {
					throw new HousingToolsetError('validation_error', 'list takes no positional arguments');
				}
				const state = stringFlag(parsed.flags, 'state');
				const rows = open().list({ state });
				if (wantsJson) printJson({ requests: rows });
				else if (rows.length === 0) process.stdout.write('no requests\n');
				else {
					for (const row of rows) {
						process.stdout.write(`${row.id}\t${row.state}\t${row.platform}/${row.listing_id}\t${row.purpose}\t${row.recipient_name}\n`);
					}
				}
				return EXIT_CODES.ok;
			}
			case 'show': {
				const parsed = parse([]);
				if (parsed.positionals.length !== 1) {
					throw new HousingToolsetError('validation_error', 'show needs exactly one request id');
				}
				const record = open().get(parsed.positionals[0]);
				if (!record) {
					throw new HousingToolsetError('not_found', `no request with id ${parsed.positionals[0]}`, {
						id: parsed.positionals[0]
					});
				}
				if (wantsJson) printJson({ request: record, audit: open().auditEvents(record.id) });
				else printRequest(record);
				return EXIT_CODES.ok;
			}
			case 'prepare': {
				const parsed = parse([
					'platform',
					'listing-url',
					'listing-id',
					'recipient',
					'purpose',
					'message',
					'message-file',
					'actor'
				]);
				if (parsed.positionals.length > 0) {
					throw new HousingToolsetError('validation_error', 'prepare takes no positional arguments');
				}
				const messageFlag = stringFlag(parsed.flags, 'message');
				const messageFile = stringFlag(parsed.flags, 'message-file');
				if ((messageFlag === undefined) === (messageFile === undefined)) {
					throw new HousingToolsetError('validation_error', 'give exactly one of --message or --message-file');
				}
				let messageText: string;
				if (messageFile !== undefined) {
					try {
						messageText = readFileSync(messageFile, 'utf8');
					} catch {
						throw new HousingToolsetError('validation_error', `could not read message file ${messageFile}`, {
							file: messageFile
						});
					}
				} else {
					messageText = messageFlag as string;
				}
				const result = open().prepare(
					{
						platform: requireFlag(parsed.flags, 'platform'),
						listingUrl: requireFlag(parsed.flags, 'listing-url'),
						listingId: requireFlag(parsed.flags, 'listing-id'),
						recipientName: requireFlag(parsed.flags, 'recipient'),
						purpose: requireFlag(parsed.flags, 'purpose'),
						messageText
					},
					{ actor: stringFlag(parsed.flags, 'actor') }
				);
				if (result.duplicate && result.hashMismatch) {
					if (wantsJson) {
						printJson({
							ok: false,
							duplicate: true,
							hashMismatch: true,
							request: result.request,
							error: { code: 'duplicate_request', message: 'message text differs from the existing draft' }
						});
					}
					throw new HousingToolsetError(
						'duplicate_request',
						`a draft for ${result.request.platform}/${result.request.listing_id}/${result.request.purpose} already exists as ${result.request.id} and the message text differs; the existing draft was not changed`,
						{ id: result.request.id, existingSha256: result.request.message_sha256 }
					);
				}
				if (wantsJson) {
					printJson({
						ok: true,
						duplicate: result.duplicate,
						hashMismatch: false,
						request: result.request
					});
				} else if (result.duplicate) {
					process.stdout.write(`duplicate: draft ${result.request.id} already exists with the same message text\n`);
					printRequest(result.request);
				} else {
					process.stdout.write(`prepared ${result.request.id}\n`);
					printRequest(result.request);
				}
				return EXIT_CODES.ok;
			}
			case 'approve': {
				const parsed = parse(['approval-ref', 'approver', 'message-sha256', 'listing-id', 'actor']);
				if (parsed.positionals.length !== 1) {
					throw new HousingToolsetError('validation_error', 'approve needs exactly one request id');
				}
				const record = open().approve(
					parsed.positionals[0],
					{
						approvalRef: requireFlag(parsed.flags, 'approval-ref'),
						approver: requireFlag(parsed.flags, 'approver'),
						messageSha256: requireFlag(parsed.flags, 'message-sha256'),
						listingId: stringFlag(parsed.flags, 'listing-id')
					},
					{ actor: stringFlag(parsed.flags, 'actor') }
				);
				if (wantsJson) printJson({ ok: true, request: record });
				else {
					process.stdout.write(`approved ${record.id} (approval ref ${record.approval_ref})\n`);
					printRequest(record);
				}
				return EXIT_CODES.ok;
			}
			case 'correct-recipient': {
				const parsed = parse(['recipient', 'reason', 'actor']);
				if (parsed.positionals.length !== 1) {
					throw new HousingToolsetError('validation_error', 'correct-recipient needs exactly one request id');
				}
				const record = open().correctRecipient(parsed.positionals[0], {
					recipientName: requireFlag(parsed.flags, 'recipient'),
					reason: stringFlag(parsed.flags, 'reason'),
					actor: stringFlag(parsed.flags, 'actor')
				});
				if (wantsJson) printJson({ ok: true, request: record });
				else {
					process.stdout.write(`recipient corrected ${record.id} (${record.recipient_name})\n`);
					printRequest(record);
				}
				return EXIT_CODES.ok;
			}
			case 'recover-pre-send': {
				const parsed = parse(['worker-error', 'worker-log-file', 'reason', 'actor', 'recovery-ref']);
				if (parsed.positionals.length !== 1) {
					throw new HousingToolsetError('validation_error', 'recover-pre-send needs exactly one request id');
				}
				const workerError = requireFlag(parsed.flags, 'worker-error');
				const logFile = requireFlag(parsed.flags, 'worker-log-file');
				const reason = requireFlag(parsed.flags, 'reason');
				let logText: string;
				try {
					logText = readFileSync(logFile, 'utf8');
				} catch {
					throw new HousingToolsetError('validation_error', 'could not read worker log file', { path: logFile });
				}
				const record = open().recoverPreSendFailure(parsed.positionals[0], {
					workerError,
					workerLogLines: logText.split(/\r?\n/),
					reason,
					actor: stringFlag(parsed.flags, 'actor'),
					recoveryRef: stringFlag(parsed.flags, 'recovery-ref')
				});
				if (wantsJson) printJson({ ok: true, request: record });
				else {
					process.stdout.write(`recovered ${record.id} to ${record.state}\n`);
					printRequest(record);
				}
				return EXIT_CODES.ok;
			}
			case 'confirm-sent-unverified': {
				const parsed = parse(['proof-file', 'approval-ref', 'actor']);
				if (parsed.positionals.length !== 1) {
					throw new HousingToolsetError(
						'validation_error',
						'confirm-sent-unverified needs exactly one request id'
					);
				}
				const proofFile = requireFlag(parsed.flags, 'proof-file');
				const approvalRef = requireFlag(parsed.flags, 'approval-ref');
				const actor = requireFlag(parsed.flags, 'actor');
				let rawProof: string;
				try {
					rawProof = readFileSync(proofFile, 'utf8');
				} catch {
					throw new HousingToolsetError('validation_error', 'could not read thread proof file', {
						path: proofFile
					});
				}
				const record = open().confirmSentUnverified(parsed.positionals[0], {
					rawProof,
					approvalRef,
					actor
				});
				if (wantsJson) printJson({ ok: true, request: record });
				else {
					process.stdout.write(`verified ${record.id} after sent_unverified\n`);
					printRequest(record);
				}
				return EXIT_CODES.ok;
			}
			case 'send': {
				const parsed = parse(['agent', 'approval-ref', 'actor']);
				if (parsed.positionals.length !== 1) {
					throw new HousingToolsetError('validation_error', 'send needs exactly one request id');
				}
				const db = open();
				const record = db.get(parsed.positionals[0]);
				if (!record) {
					throw new HousingToolsetError('not_found', `no request with id ${parsed.positionals[0]}`, {
						id: parsed.positionals[0]
					});
				}
				// Validates the transition without changing any state.
				assertTransition(record.state, 'sending');
				throw new HousingToolsetError(
					'send_adapter_unavailable',
					'the guarded send adapter is not available in this build; live sending stays blocked and the request was not changed',
					{ id: record.id, state: record.state }
				);
			}
			case 'send-live': {
				const parsed = parse(['agent', 'approval-ref', 'actor']);
				if (parsed.positionals.length !== 1) {
					throw new HousingToolsetError('validation_error', 'send-live needs exactly one request id');
				}
				const agent = requireFlag(parsed.flags, 'agent');
				if (!/^[a-z0-9][a-z0-9_-]{1,30}$/.test(agent)) {
					throw new HousingToolsetError('validation_error', `invalid agent name: ${agent}`);
				}
				if (!isLiveSendEnabled()) {
					throw new HousingToolsetError(
						'live_send_disabled',
						`live sending is disabled; set ${LIVE_SEND_ENV}=1 to enable the explicit send-live command`,
						{ id: parsed.positionals[0] }
					);
				}
				const db = open();
				const record = db.get(parsed.positionals[0]);
				if (!record) {
					throw new HousingToolsetError('not_found', `no request with id ${parsed.positionals[0]}`, {
						id: parsed.positionals[0]
					});
				}
				const approvalRef = stringFlag(parsed.flags, 'approval-ref');
				const actor = stringFlag(parsed.flags, 'actor') ?? agent;
				let result;
				if (record.platform === 'wg-gesucht') {
					result = await runWgGesuchtGuardedSend(db, record.id, {
						agent,
						approvalRef,
						actor,
						worker: createWgGesuchtWorkerPort(),
						pages: createWgGesuchtListingPages(),
						listingCheck: 'public'
					});
				} else if (record.platform === 'kleinanzeigen') {
					result = await runKleinanzeigenGuardedSend(db, record.id, {
						agent,
						approvalRef,
						actor,
						worker: createKleinanzeigenWorkerPort(),
						pages: createKleinanzeigenListingPages(),
						listingCheck: 'public'
					});
				} else {
					throw new HousingToolsetError(
						'validation_error',
						'send-live only supports kleinanzeigen and wg-gesucht requests',
						{ platform: record.platform }
					);
				}
				if (wantsJson) printJson(result);
				else {
					process.stdout.write(`verified ${result.requestId}\n`);
					process.stdout.write(`thread: ${result.threadUrl}\n`);
					process.stdout.write(`message id: ${result.messageId ?? '(none)'}\n`);
				}
				return EXIT_CODES.ok;
			}
			case 'verify': {
				const parsed = parse([]);
				if (parsed.positionals.length !== 1) {
					throw new HousingToolsetError('validation_error', 'verify needs exactly one request id');
				}
				const db = open();
				const record = db.get(parsed.positionals[0]);
				if (!record) {
					throw new HousingToolsetError('not_found', `no request with id ${parsed.positionals[0]}`, {
						id: parsed.positionals[0]
					});
				}
				assertTransition(record.state, 'verified');
				throw new HousingToolsetError(
					'verify_adapter_not_implemented',
					'the thread verification adapter is not implemented in this issue; the request was not changed',
					{ id: record.id, state: record.state }
				);
			}
			case 'thread': {
				const parsed = parse([]);
				if (parsed.positionals.length !== 1) {
					throw new HousingToolsetError('validation_error', 'thread needs exactly one request id');
				}
				const record = open().get(parsed.positionals[0]);
				if (!record) {
					throw new HousingToolsetError('not_found', `no request with id ${parsed.positionals[0]}`, {
						id: parsed.positionals[0]
					});
				}
				const view = {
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
				if (wantsJson) printJson(view);
				else {
					process.stdout.write(`request: ${view.id}\nstate: ${view.state}\nverified: ${view.verified}\n`);
					process.stdout.write(`thread url: ${view.threadUrl ?? '(none)'}\n`);
					process.stdout.write(`conversation id: ${view.conversationId ?? '(none)'}\n`);
					process.stdout.write(`platform message id: ${view.platformMessageId ?? '(none)'}\n`);
					if (view.lastError) process.stdout.write(`last error: ${view.lastError}\n`);
				}
				return EXIT_CODES.ok;
			}
			case 'offer-import': {
				const parsed = parse(['lang']);
				if (parsed.positionals.length !== 1) {
					throw new HousingToolsetError('validation_error', 'offer-import needs exactly one listing URL');
				}
				const lang = stringFlag(parsed.flags, 'lang') ?? 'de';
				if (lang !== 'de' && lang !== 'en') {
					throw new HousingToolsetError('validation_error', '--lang must be de or en', { lang });
				}
				const result = await importOfferFromUrl(parsed.positionals[0], { lang });
				if (wantsJson) printJson(result);
				else {
					process.stdout.write(`platform: ${result.platform}\n`);
					process.stdout.write(`listing: ${result.listingUrl}\n`);
					process.stdout.write(`link: ${result.link}\n`);
					process.stdout.write(
						`missing fields: ${result.missingFields.length ? result.missingFields.join(', ') : '(none)'}\n`
					);
				}
				return EXIT_CODES.ok;
			}
			default:
				throw new HousingToolsetError('validation_error', `unknown command ${command}\n\n${usage()}`);
		}
	} finally {
		ledger?.close();
	}
}

try {
	process.exitCode = await run(process.argv.slice(2));
} catch (error) {
	if (isHousingToolsetError(error)) {
		process.stderr.write(`error ${error.code}: ${error.message}\n`);
		if (process.argv.includes('--json')) {
			process.stderr.write(
				`${JSON.stringify({ ok: false, error: { code: error.code, message: error.message, details: error.details } })}\n`
			);
		}
		process.exitCode = exitCodeForError(error.code);
	} else {
		const message = error instanceof Error ? error.message : String(error);
		process.stderr.write(`error unexpected: ${message}\n`);
		process.exitCode = EXIT_CODES.unexpected;
	}
}
