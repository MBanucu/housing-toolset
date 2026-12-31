// Tests for the weak-model offer-extraction post-checks (offline).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
	checkOfferExtraction,
	isLiteralEmptyMarker,
	normalizeOfferFieldValue,
	termEvidenceIsExplicit,
} from '../../src/core/offer-extraction-check.ts';
import { missingOfferFields, type OfferForm } from '../../src/core/offer-import.ts';

const weakModelOutput = JSON.parse(
	readFileSync(new URL('../../fixtures/offer-extraction/solar-mini-beiertheim-14476805.json', import.meta.url), 'utf8'),
) as { form: Record<string, unknown>; evidence: Record<string, unknown> };

const DETERMINISTIC_MISSING = [
	'landlordName',
	'landlordAddress',
	'landlordPhone',
	'landlordEmail',
	'rooms',
	'yearBuilt',
	'coldOperating',
	'heating',
	'heatingType',
	'hotWater',
	'heatingPayment',
	'parkingCost',
	'furnitureCost',
	'stepRent',
	'deposit',
	'depositInstallments',
	'term',
	'noticePeriod',
];

test('literal empty markers are recognized and become empty strings', () => {
	for (const marker of ['n.a.', 'N.A.', 'n/a', 'k.A.', 'keine Angabe', 'keine Angaben', 'unbekannt', 'unknown', '-', '–', '—', '?', ' none ', '']) {
		assert.equal(isLiteralEmptyMarker(marker), true, `${JSON.stringify(marker)} must be a marker`);
		assert.equal(normalizeOfferFieldValue(marker), '', `${JSON.stringify(marker)} must normalize to empty`);
	}
	for (const value of ['350', '15', '01.02.2027', 'sofort', '0', 'Zimmer in WG', 'Marie-Alexandra-Straße']) {
		assert.equal(isLiteralEmptyMarker(value), false, `${JSON.stringify(value)} must stay`);
		assert.equal(normalizeOfferFieldValue(value), value, `${JSON.stringify(value)} must stay unchanged`);
	}
	assert.equal(normalizeOfferFieldValue(15), '15');
	assert.equal(normalizeOfferFieldValue(null), '');
	assert.equal(normalizeOfferFieldValue(undefined), '');
});

test('term is accepted only with explicit term wording in its evidence', () => {
	assert.equal(termEvidenceIsExplicit('befristet', 'Befristet bis Juli'), true);
	assert.equal(termEvidenceIsExplicit('unbefristet', 'ab dem 01.02.2027 unbefristet vermietet'), true);
	assert.equal(termEvidenceIsExplicit('befristet', 'frei bis: 01.07.2027'), false, 'a fixed end date is not term wording');
	assert.equal(termEvidenceIsExplicit('unbefristet', 'unbefristet'), true);
	assert.equal(termEvidenceIsExplicit('befristet', 'unbefristet vermietet'), false, 'unbefristet must not satisfy befristet');
	assert.equal(termEvidenceIsExplicit('unbefristet', 'befristet bis Juli'), false);
	assert.equal(termEvidenceIsExplicit('befristet', 'befristet oder unbefristet möglich'), false, 'conflicting wording is not explicit');
	assert.equal(termEvidenceIsExplicit('befristet', ''), false);
});

function formWith(overrides: Record<string, unknown>): Record<string, unknown> {
	return {
		ok: true,
		form: {
			landlordName: '',
			landlordAddress: '',
			landlordPhone: '',
			landlordEmail: '',
			propertyAddress: 'Marie-Alexandra-Straße, 76135 Karlsruhe',
			propertyType: 'Zimmer in WG',
			livingArea: '15',
			rooms: '',
			coldRent: '350',
			coldOperating: '',
			heating: '',
			warmRent: '350',
			deposit: '',
			depositInstallments: '',
			startDate: '01.02.2027',
			term: '',
			noticePeriod: '',
			tenantName: 'Michael Banucu',
			notes: '1 Zimmer in 4er WG',
			flatRate: false,
			...overrides,
		},
		evidence: {},
	};
}

test('captured weak-model output: literal "n.a." and fixed-end term are cleared, missing list matches deterministic importer', () => {
	const result = checkOfferExtraction(weakModelOutput);
	assert.equal(result.form.coldOperating, '', '"n.a." must become empty');
	assert.equal(result.form.term, '', 'term without explicit wording must be cleared');
	// Fields the model extracted correctly stay untouched.
	assert.equal(result.form.propertyAddress, 'Marie-Alexandra-Straße 76135 Karlsruhe Beiertheim-Bulach');
	assert.equal(result.form.coldRent, '350');
	assert.equal(result.form.warmRent, '350');
	assert.equal(result.form.livingArea, '15');
	assert.equal(result.form.startDate, '01.02.2027');
	assert.deepEqual(result.missingFields, DETERMINISTIC_MISSING);
	assert.deepEqual(missingOfferFields(result.form), DETERMINISTIC_MISSING);
	// Evidence for cleared fields is dropped; evidence for kept fields stays.
	assert.equal('coldOperating' in result.evidence, false);
	assert.equal('term' in result.evidence, false);
	assert.match(result.evidence.notes ?? '', /Studenten-WG/);
	assert.deepEqual(
		result.cleared.map((entry) => `${entry.field}:${entry.reason}`),
		['coldOperating:literal_empty_marker', 'term:term_without_explicit_evidence'],
	);
});

test('flatRate is preserved from the extracted form and not reported as missing', () => {
	const raw = formWith({ flatRate: true });
	const result = checkOfferExtraction(raw);
	assert.equal(result.form.flatRate, true);
	assert.equal(result.missingFields.includes('flatRate'), false, 'flatRate must not be a missing field');
	assert.deepEqual(missingOfferFields(result.form), result.missingFields);
});

test('checkOfferExtraction defaults an absent flatRate to false', () => {
	const raw = formWith({});
	delete (raw.form as Record<string, unknown>).flatRate;
	const result = checkOfferExtraction(raw);
	assert.equal(result.form.flatRate, false, 'an absent flatRate must default to false');
	assert.equal(Object.hasOwn(result.form, 'flatRate'), true);
	assert.equal(result.missingFields.includes('flatRate'), false, 'flatRate must not be a missing field');
});

test('kept explicit term and explicit term evidence survive the check', () => {
	const raw = formWith({ term: 'befristet' });
	raw.evidence = { term: 'Befristet bis Juli 2027' };
	const result = checkOfferExtraction(raw);
	assert.equal(result.form.term, 'befristet');
	assert.equal(result.evidence.term, 'Befristet bis Juli 2027');
	assert.equal(result.missingFields.includes('term'), false);
	assert.deepEqual(result.cleared, []);
});

test('invalid term values are cleared and reported', () => {
	const raw = formWith({ term: 'unbegrenzt' });
	raw.evidence = { term: 'unbegrenzt' };
	const result = checkOfferExtraction(raw);
	assert.equal(result.form.term, '');
	assert.equal(result.missingFields.includes('term'), true);
	assert.deepEqual(result.cleared, [{ field: 'term', value: 'unbegrenzt', reason: 'invalid_term' }]);
});

test('exact markers are cleared and reported; a sentence containing "n.a." is not a marker; unknown keys and numbers are handled', () => {
	const raw = formWith({ coldOperating: 'Nebenkosten: n.a.', rooms: 'k.A.', heating: '—', deposit: 'n/a' });
	raw.evidence = { coldOperating: 'Nebenkosten: n.a.', rooms: 'k.A.' };
	raw.extra = { ignored: true };
	raw.form.notes = 123;
	const result = checkOfferExtraction(raw);
	// Only an exact marker is cleared; a sentence with "n.a." in it is not an exact marker.
	assert.equal(result.form.coldOperating, 'Nebenkosten: n.a.');
	assert.equal(result.form.rooms, '');
	assert.equal(result.form.heating, '');
	assert.equal(result.form.deposit, '');
	assert.equal(result.form.notes, '123');
	assert.equal('extra' in result, false);
	assert.equal('rooms' in result.evidence, false, 'evidence for a cleared field is dropped');
	assert.ok(result.missingFields.includes('rooms'));
	assert.ok(result.missingFields.includes('heating'));
	assert.ok(result.missingFields.includes('deposit'));
});

test('shape validation rejects output without a form object', () => {
	for (const bad of [null, undefined, 'text', [], {}, { form: [] }, { form: 'x' }]) {
		assert.throws(
			() => checkOfferExtraction(bad),
			(error: unknown) => (error as { code?: string }).code === 'validation_error',
			`${JSON.stringify(bad)} must be rejected`,
		);
	}
});

test('sanitized form round-trips through the generator schema keys', () => {
	const result = checkOfferExtraction(weakModelOutput);
	const keys = Object.keys(result.form) as Array<keyof OfferForm>;
	assert.equal(keys.length, 27);
	assert.deepEqual([...keys].sort(), [...new Set(keys)].sort());
	for (const key of keys) {
		if (key === 'flatRate') {
			assert.equal(typeof result.form[key], 'boolean', `${key} must be a boolean`);
		} else {
			assert.equal(typeof result.form[key], 'string', `${key} must be a string`);
		}
	}
});
