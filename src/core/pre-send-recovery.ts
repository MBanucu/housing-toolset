// Narrow recovery support for a `sent_unverified` draft whose send batch
// stopped before any click, fill or submit.
//
// The normal rule stays: `sent_unverified` is terminal and is never retried.
// The only exception is a batch whose worker error proves that the first
// contact-link click was rejected by Playwright strict mode (the selector
// matched more than one element) or that the batch failed before reaching that
// click. The worker log must also show one operation with one owned tab that
// was opened and closed inside the send attempt's audit window, without a
// human check and without a successful operation_complete event.

import { HousingToolsetError } from './errors.ts';

export const LEGACY_WG_CONTACT_LINK_SELECTOR = "a.wgg-btn-primary[href*='nachricht-senden']";
export const WG_CONTACT_LINK_SELECTOR = "#utilities_rhs a.wgg-btn-primary[href*='nachricht-senden']";
// Current narrow/desktop contact flow: the sticky button opens the modal and
// the modal's unique contact link is the only contact target that is clicked.
export const WG_CONTACT_OPEN_SELECTOR = '#ad_detail_contact_sticky';
export const WG_MODAL_CONTACT_LINK_SELECTOR =
	"#ad_detail_contact_sticky_modal a.wgg-btn-primary[href*='nachricht-senden']";
export const RECOVERABLE_WG_CONTACT_LINK_SELECTORS = [
	LEGACY_WG_CONTACT_LINK_SELECTOR,
	WG_CONTACT_LINK_SELECTOR,
	WG_MODAL_CONTACT_LINK_SELECTOR
] as const;

// Command sequence positions shared with buildSendCommands:
// 0 goto, 1 cdp viewport override, 2 load-readiness eval, 3 pre-contact guard
// eval, 4 open modal, 5 modal-readiness/guard eval, 6 click the unique modal
// contact link. Indices 0-5 cannot submit the contact form; index 4 only opens
// the modal.
export const WG_CONTACT_CLICK_COMMAND_INDEX = 6;
export const WG_PRE_CONTACT_COMMAND_KINDS = ['goto', 'cdp', 'eval', 'eval', 'click', 'eval'] as const;

// The legacy fallback (rows whose send_error predates stored preSendProof)
// is pinned to the one approved pre-click record: Weststadt draft
// de3a3366-0ef1-4851-9987-d8cea39e5851 and its send_started timestamp. No other
// sent_unverified row without stored preSendProof can use recovery.
export const PINNED_LEGACY_PRE_CLICK_RECOVERY = {
	requestId: 'de3a3366-0ef1-4851-9987-d8cea39e5851',
	sendStartedAt: '2026-12-30T10:04:52.549Z'
} as const;

export function isPinnedLegacyPreClickRecovery(requestId: string, sendStartedAt: string): boolean {
	return (
		requestId === PINNED_LEGACY_PRE_CLICK_RECOVERY.requestId &&
		sendStartedAt === PINNED_LEGACY_PRE_CLICK_RECOVERY.sendStartedAt
	);
}

export type WorkerFailedCommand = {
	step: number;
	command: string;
	underlying: string;
	kind: string;
};

export type StrictContactClickProof = {
	kind: 'contact_click_not_executed';
	workerStep: number;
	failedCommand: string;
	clickSelector: string;
	matchedElements: number;
	clickExecuted: false;
	fillOrSubmitExecuted: false;
};

export type WorkerLogRecoveryEvidence = {
	agent: string;
	tabId: string;
	operationStartAt: string;
	tabOwnedAt: string;
	tabClosedAt: string;
	commandCount: number;
};

function validationError(message: string, details: Record<string, unknown> = {}): HousingToolsetError {
	return new HousingToolsetError('validation_error', message, details);
}

export function normalizeEvidenceText(value: string): string {
	return String(value).replace(/\s+/g, ' ').trim();
}

export function parseWorkerErrorCommand(message: string | null | undefined): WorkerFailedCommand | null {
	const text = String(message ?? '').trim();
	// Real worker trace format: `✗ step 1: click "<selector>" — <underlying error>`.
	const match = /^✗\s+step\s+(\d+):\s+([\s\S]*?)\s+—\s+([\s\S]*)$/.exec(text);
	if (!match) return null;
	const command = match[2].trim();
	const kind = command.split(/\s+/, 1)[0] ?? '';
	return {
		step: Number(match[1]),
		command,
		underlying: match[3].trim(),
		kind
	};
}

// Playwright strict-mode ambiguity error for the contact-link click. The click
// is rejected before any navigation or side effect, so no fill or submit ran.
export function parseStrictContactClickProof(workerError: string | null | undefined): StrictContactClickProof | null {
	const raw = String(workerError ?? '');
	if (/POST_SEND_THREAD_NOT_FOUND|WGG_OPEN_THREAD|conversation_ad_card/i.test(raw)) return null;
	const parsed = parseWorkerErrorCommand(raw);
	if (!parsed || parsed.kind !== 'click') return null;
	const quoted = /^click\s+("(?:[^"\\]|\\.)+")\s*$/.exec(parsed.command);
	if (!quoted) return null;
	let selector: string;
	try {
		selector = JSON.parse(quoted[1]);
	} catch {
		return null;
	}
	if (!(RECOVERABLE_WG_CONTACT_LINK_SELECTORS as readonly string[]).includes(selector)) return null;
	const strict =
		/matched\s+(\d+)\s+elements\.\s+Use a ref from\s+`snapshot -i`,\s*add\s+\{\s*exact:\s*true\s*\},\s*or pick one with\s+\.first\(\)\s+or\s+\.nth\(i\)/i.exec(
			parsed.underlying
		);
	if (!strict) return null;
	const matchedElements = Number(strict[1]);
	if (!Number.isInteger(matchedElements) || matchedElements < 2) return null;
	return {
		kind: 'contact_click_not_executed',
		workerStep: parsed.step,
		failedCommand: parsed.command,
		clickSelector: selector,
		matchedElements,
		clickExecuted: false,
		fillOrSubmitExecuted: false
	};
}

type ParsedWorkerLogLine = {
	at: string;
	event: string;
	agent?: string;
	tabId?: string;
	lines?: number;
};

function parseWorkerLogLines(rawLines: string[]): ParsedWorkerLogLine[] {
	if (!Array.isArray(rawLines) || rawLines.length === 0) {
		throw validationError('worker log evidence needs at least one log line', { field: 'workerLogLines' });
	}
	if (rawLines.length > 50_000) {
		throw validationError('worker log evidence is too long', { field: 'workerLogLines' });
	}
	const entries: ParsedWorkerLogLine[] = [];
	for (const raw of rawLines) {
		if (typeof raw !== 'string') {
			throw validationError('worker log lines must be strings', { field: 'workerLogLines' });
		}
		const line = raw.trim();
		if (!line) continue;
		let parsed: any;
		try {
			parsed = JSON.parse(line);
		} catch {
			throw validationError('worker log evidence contains a non-JSON line', { field: 'workerLogLines' });
		}
		if (!parsed || typeof parsed !== 'object' || typeof parsed.at !== 'string' || typeof parsed.event !== 'string') {
			throw validationError('worker log line is missing at/event', { field: 'workerLogLines' });
		}
		entries.push({
			at: parsed.at,
			event: parsed.event,
			agent: typeof parsed.agent === 'string' ? parsed.agent : undefined,
			tabId: parsed.tabId === undefined || parsed.tabId === null ? undefined : String(parsed.tabId),
			lines: typeof parsed.lines === 'number' ? parsed.lines : undefined
		});
	}
	if (entries.length === 0) {
		throw validationError('worker log evidence has no entries', { field: 'workerLogLines' });
	}
	return entries;
}

export function validateWorkerLogEvidence(input: {
	rawLines: string[];
	expectedAgent: string;
	startedAt: string;
	endedAt: string;
}): WorkerLogRecoveryEvidence {
	const start = Date.parse(input.startedAt);
	const end = Date.parse(input.endedAt);
	if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) {
		throw validationError('send audit window is invalid', { field: 'startedAt' });
	}
	const entries = parseWorkerLogLines(input.rawLines);
	const inWindow = entries.filter((entry) => {
		const at = Date.parse(entry.at);
		return Number.isFinite(at) && at >= start && at <= end;
	});
	const operationStarts = inWindow.filter((entry) => entry.event === 'operation_start');
	if (operationStarts.length !== 1) {
		throw validationError('worker log evidence must show exactly one operation in the send audit window', {
			operationStarts: operationStarts.length
		});
	}
	const operation = operationStarts[0];
	if (operation.agent !== input.expectedAgent) {
		throw validationError('worker log operation agent does not match the send actor', {
			expectedAgent: input.expectedAgent,
			actualAgent: operation.agent ?? null
		});
	}
	if (!Number.isInteger(operation.lines) || (operation.lines ?? 0) < 1) {
		throw validationError('worker log operation has no valid command count', { field: 'lines' });
	}
	const operationStartMs = Date.parse(operation.at);
	const tabOwned = inWindow.filter(
		(entry) => entry.event === 'tab_owned' && entry.agent === input.expectedAgent && Date.parse(entry.at) >= operationStartMs
	);
	if (tabOwned.length !== 1 || !tabOwned[0].tabId) {
		throw validationError('worker log evidence must show exactly one owned tab for the send operation', {
			tabOwned: tabOwned.length
		});
	}
	const tabId = tabOwned[0].tabId;
	const tabOwnedMs = Date.parse(tabOwned[0].at);
	const tabClosed = inWindow.filter(
		(entry) =>
			entry.event === 'tab_closed' &&
			entry.agent === input.expectedAgent &&
			entry.tabId === tabId &&
			Date.parse(entry.at) >= tabOwnedMs
	);
	if (tabClosed.length !== 1) {
		throw validationError('worker log evidence must show the owned tab closed once', {
			tabClosed: tabClosed.length
		});
	}
	if (inWindow.some((entry) => entry.event === 'operation_complete' && (entry.tabId === undefined || entry.tabId === tabId))) {
		throw validationError('worker log evidence shows a completed operation; a failed send batch cannot use recovery', {});
	}
	if (inWindow.some((entry) => entry.event === 'human_check_required')) {
		throw validationError('worker log evidence shows a human check; recovery is not allowed', {});
	}
	if (
		inWindow.some(
			(entry) =>
				(entry.event === 'operation_start' && entry !== operation) ||
				(entry.event === 'tab_owned' && (entry.agent !== input.expectedAgent || entry.tabId !== tabId))
		)
	) {
		throw validationError('worker log evidence shows another operation or tab in the send window', {});
	}
	return {
		agent: input.expectedAgent,
		tabId,
		operationStartAt: operation.at,
		tabOwnedAt: tabOwned[0].at,
		tabClosedAt: tabClosed[0].at,
		commandCount: operation.lines ?? 0
	};
}

// Keep stored audit text under the ledger metadata string cap without losing
// the proof part of a real worker error (usually well under 500 characters).
export function boundedWorkerErrorForAudit(workerError: string, max = 500): string {
	const clean = String(workerError).replace(/\u0000/g, '');
	if (clean.length <= max) return clean;
	return `${clean.slice(0, max - 1)}…`;
}

export function workerErrorMatchesStored(provided: string, stored: string): boolean {
	const a = normalizeEvidenceText(provided);
	const b = normalizeEvidenceText(stored);
	if (!b) return true;
	if (b.endsWith('…')) {
		const prefix = b.slice(0, -1).trim();
		return prefix.length > 0 && a.startsWith(prefix);
	}
	return a === b;
}
