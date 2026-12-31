// Post-checks for weak-model Mietangebot extraction output.
//
// The weak model returns a form plus an evidence quote per field. These checks
// sanitize that output before it is trusted:
// - literal "empty" markers copied from the page (for example "n.a.", "k.A.",
//   "keine Angabe", "-") become empty strings and are reported as missing;
// - a term ("befristet" / "unbefristet") is kept only when the term evidence
//   quote itself contains that explicit term wording; a fixed end date alone
//   or a conflicting statement clears the term;
// - evidence for cleared or empty fields is dropped, and missing fields are
//   recomputed from the sanitized form.

import { HousingToolsetError } from './errors.ts';
import { missingOfferFields, type OfferForm } from './offer-import.ts';

export const EMPTY_OFFER_FORM: OfferForm = {
	landlordName: '',
	landlordAddress: '',
	landlordPhone: '',
	landlordEmail: '',
	propertyAddress: '',
	propertyType: '',
	livingArea: '',
	rooms: '',
	yearBuilt: '',
	coldRent: '',
	coldOperating: '',
	heating: '',
	heatingType: '',
	hotWater: '',
	heatingPayment: '',
	warmRent: '',
	parkingCost: '',
	furnitureCost: '',
	stepRent: '',
	deposit: '',
	depositInstallments: '',
	startDate: '',
	term: '',
	noticePeriod: '',
	tenantName: '',
	notes: '',
	flatRate: false,
};

export const OFFER_FORM_FIELDS = Object.keys(EMPTY_OFFER_FORM) as Array<keyof OfferForm>;

const ALLOWED_TERMS = new Set(['befristet', 'unbefristet']);

// Exact markers that mean "not stated" on listing pages. Comparison is done on
// the lowercased value with collapsed spaces and trailing periods removed.
const LITERAL_EMPTY_MARKERS = new Set([
	'n.a',
	'n/a',
	'na',
	'k.a',
	'ka',
	'keine angabe',
	'keine angaben',
	'nicht angegeben',
	'nicht bekannt',
	'unbekannt',
	'unknown',
	'none',
	'null',
	'-',
	'--',
	'---',
	'–',
	'—',
	'?',
	'/',
]);

export type OfferExtractionClearReason =
	| 'literal_empty_marker'
	| 'invalid_term'
	| 'term_without_explicit_evidence';

export interface OfferExtractionClearedField {
	field: keyof OfferForm;
	value: string;
	reason: OfferExtractionClearReason;
}

export interface OfferExtractionCheckResult {
	form: OfferForm;
	missingFields: string[];
	evidence: Record<string, string>;
	cleared: OfferExtractionClearedField[];
}

/** Recognize literal "not stated" markers such as "n.a." or "keine Angabe". */
export function isLiteralEmptyMarker(value: string): boolean {
	const trimmed = value.trim();
	if (trimmed === '') return true;
	const compact = trimmed.toLowerCase().replace(/\s+/g, ' ').replace(/[.。]+$/u, '').trim();
	return LITERAL_EMPTY_MARKERS.has(compact);
}

/** Trim a raw model value. Numbers become strings; markers become empty. */
export function normalizeOfferFieldValue(value: unknown): string {
	if (typeof value === 'number' && Number.isFinite(value)) return String(value);
	if (typeof value !== 'string') return '';
	const trimmed = value.trim();
	if (trimmed === '') return '';
	if (isLiteralEmptyMarker(trimmed)) return '';
	return trimmed;
}

/**
 * A term is explicit only when the evidence quote contains the same term
 * wording and does not contain the opposite wording. "unbefristet" contains
 * "befristet" as a substring, so word boundaries are required.
 */
export function termEvidenceIsExplicit(term: string, evidence: string | null | undefined): boolean {
	const quote = String(evidence ?? '').toLowerCase();
	if (quote.trim() === '') return false;
	const hasBefristet = /\bbefristet\w*/u.test(quote);
	const hasUnbefristet = /\bunbefristet\w*/u.test(quote);
	if (hasBefristet && hasUnbefristet) return false;
	if (term === 'befristet') return hasBefristet;
	if (term === 'unbefristet') return hasUnbefristet;
	return false;
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return value && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

/**
 * Sanitize one weak-model extraction output (`{ form, evidence }`).
 * Throws `validation_error` when the shape has no `form` object.
 */
export function checkOfferExtraction(raw: unknown): OfferExtractionCheckResult {
	const root = asRecord(raw);
	const rawForm = root ? asRecord(root.form) : null;
	if (!root || !rawForm) {
		throw new HousingToolsetError('validation_error', 'offer extraction output has no form object');
	}
	const rawEvidence = asRecord(root.evidence) ?? {};
	const form: OfferForm = { ...EMPTY_OFFER_FORM };
	const cleared: OfferExtractionClearedField[] = [];

	for (const field of OFFER_FORM_FIELDS) {
		if (field === 'flatRate') {
			form.flatRate = rawForm[field] === true || rawForm[field] === 'true';
			continue;
		}
		const before = rawForm[field];
		const normalized = normalizeOfferFieldValue(before);
		if (typeof before === 'string' && before.trim() !== '' && normalized === '') {
			cleared.push({ field, value: before.trim(), reason: 'literal_empty_marker' });
		}
		form[field] = normalized;
	}

	if (form.term !== '') {
		const termEvidence = typeof rawEvidence.term === 'string' ? rawEvidence.term : '';
		if (!ALLOWED_TERMS.has(form.term)) {
			cleared.push({ field: 'term', value: form.term, reason: 'invalid_term' });
			form.term = '';
		} else if (!termEvidenceIsExplicit(form.term, termEvidence)) {
			cleared.push({ field: 'term', value: form.term, reason: 'term_without_explicit_evidence' });
			form.term = '';
		}
	}

	const evidence: Record<string, string> = {};
	for (const field of OFFER_FORM_FIELDS) {
		if (field === 'flatRate') continue;
		if (form[field] === '') continue;
		const quote = normalizeOfferFieldValue(rawEvidence[field]);
		if (quote !== '') evidence[field] = quote;
	}

	return {
		form,
		missingFields: missingOfferFields(form),
		evidence,
		cleared,
	};
}
