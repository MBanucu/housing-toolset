// Typed errors for the housing-toolset core. Every rejection the core can
// report carries one of these codes so the CLI, the MCP server and later
// adapters can map them consistently.

export type HousingErrorCode =
	| 'validation_error'
	| 'not_found'
	| 'duplicate_request'
	| 'invalid_transition'
	| 'approval_mismatch'
	| 'approval_ref_reused'
	| 'send_adapter_not_implemented'
	| 'verify_adapter_not_implemented'
	| 'send_adapter_unavailable'
	| 'live_send_disabled'
	| 'pre_send_check_failed'
	| 'login_required'
	| 'human_check_required'
	| 'send_failed'
	| 'sent_unverified';

export class HousingToolsetError extends Error {
	readonly code: HousingErrorCode;
	readonly details: Record<string, unknown>;

	constructor(code: HousingErrorCode, message: string, details: Record<string, unknown> = {}) {
		super(message);
		this.name = 'HousingToolsetError';
		this.code = code;
		this.details = details;
	}
}

export function isHousingToolsetError(error: unknown): error is HousingToolsetError {
	return error instanceof HousingToolsetError;
}

// Process exit codes for the CLI. 0 is success. 6 means the outcome needs
// Michael's attention: a bot check waits in Chrome, or a send could not be
// verified and is terminal without retry.
export const EXIT_CODES = {
	ok: 0,
	unexpected: 1,
	validation: 2,
	notFound: 3,
	conflict: 4,
	notImplemented: 5,
	review: 6
} as const;

export function exitCodeForError(code: HousingErrorCode): number {
	switch (code) {
		case 'validation_error':
			return EXIT_CODES.validation;
		case 'not_found':
			return EXIT_CODES.notFound;
		case 'duplicate_request':
		case 'invalid_transition':
		case 'approval_mismatch':
		case 'approval_ref_reused':
			return EXIT_CODES.conflict;
		case 'send_adapter_not_implemented':
		case 'send_adapter_unavailable':
		case 'live_send_disabled':
		case 'verify_adapter_not_implemented':
			return EXIT_CODES.notImplemented;
		case 'pre_send_check_failed':
		case 'login_required':
		case 'send_failed':
			return EXIT_CODES.conflict;
		case 'human_check_required':
		case 'sent_unverified':
			return EXIT_CODES.review;
	}
}
