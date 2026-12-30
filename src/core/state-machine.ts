// Draft/approval state machine for a housing request.
//
//   prepared -> approved -> sending -> sent -> verified
//                    \       \  \-> sent_unverified (terminal, never retried)
//                     \       \-> approved (login_required before any click; retry after login)
//                      \-> failed (nothing reached the platform)
//                           \-> approved (correctRecipient on an unsent draft only)
//
// Pre-send checks (listing gone, poster mismatch, ...) do not move an approved
// draft to failed. They record a `pre_send_check_failed` audit row and leave
// the draft approved. `failed` is kept for failures before any click and can
// only return to approved through correctRecipient for an unsent draft.
//
// Every transition is checked here; the ledger only calls assertTransition.

import { HousingToolsetError } from './errors.ts';

export const REQUEST_STATES = [
	'prepared',
	'approved',
	'sending',
	'sent',
	'verified',
	'failed',
	'sent_unverified'
] as const;

export type RequestState = (typeof REQUEST_STATES)[number];

// `failed` is not a terminal state: an unsent failed draft with an approval
// binding can be corrected (recipient) and returned to `approved` by
// correctRecipient. No other action moves a failed draft anywhere.
export const TERMINAL_STATES: readonly RequestState[] = ['verified', 'sent_unverified'];

export const ALLOWED_TRANSITIONS: Readonly<Record<RequestState, readonly RequestState[]>> = {
	prepared: ['approved', 'failed'],
	approved: ['sending', 'failed'],
	sending: ['sent', 'sent_unverified', 'failed', 'approved'],
	sent: ['verified'],
	verified: [],
	failed: ['approved'],
	sent_unverified: []
};

// Documented allowlists. A new platform or purpose needs an explicit edit
// here and in the README so a typo can never become a new contact category.
export const ALLOWED_PLATFORMS = ['kleinanzeigen', 'wg-gesucht'] as const;
export const ALLOWED_PURPOSES = ['mietangebot', 'viewing', 'availability_check', 'followup'] as const;

export type Platform = (typeof ALLOWED_PLATFORMS)[number];
export type Purpose = (typeof ALLOWED_PURPOSES)[number];

export function isRequestState(value: unknown): value is RequestState {
	return typeof value === 'string' && (REQUEST_STATES as readonly string[]).includes(value);
}

export function isTerminalState(state: RequestState): boolean {
	return TERMINAL_STATES.includes(state);
}

export function canTransition(from: RequestState, to: RequestState): boolean {
	return ALLOWED_TRANSITIONS[from].includes(to);
}

export function assertTransition(from: RequestState, to: RequestState): void {
	if (isTerminalState(from)) {
		throw new HousingToolsetError(
			'invalid_transition',
			`request is in terminal state ${from} and cannot move to ${to}`,
			{ from, to }
		);
	}
	if (!canTransition(from, to)) {
		throw new HousingToolsetError('invalid_transition', `cannot move request from ${from} to ${to}`, {
			from,
			to
		});
	}
}
