// Tests for the deterministic Mietangebot offer-URL importer (no network).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
	MIETANGEBOT_ORIGIN,
	MIETANGEBOT_PATH,
	base64urlEncode,
	buildOfferHash,
	buildOfferLink,
	decodeOfferHash,
	importOfferFromUrl,
	missingOfferFields,
	offerFormFromKleinanzeigen,
	offerFormFromWgGesucht,
	resolveOfferListingUrl,
} from '../../src/core/offer-import.ts';
import type { OfferFetchLike } from '../../src/core/offer-import.ts';
import type { ListingPageResult as KleinanzeigenListing } from '../../src/platforms/kleinanzeigen/types.ts';
import type { ListingPageResult as WgGesuchtListing } from '../../src/platforms/wg-gesucht/types.ts';

const repoDir = join(import.meta.dirname, '..', '..');
const cliPath = join(repoDir, 'src', 'cli.ts');
const wgListingHtml = readFileSync(new URL('../../fixtures/wg-gesucht/listing-weststadt.html', import.meta.url), 'utf8');
const cubaHtml = readFileSync(new URL('../../fixtures/wg-gesucht/cuba.html', import.meta.url), 'utf8');
const kaListingHtml = readFileSync(new URL('../../fixtures/kleinanzeigen/listing.html', import.meta.url), 'utf8');

const WG_LISTING_URL = 'https://www.wg-gesucht.de/wg-zimmer-in-Karlsruhe-Weststadt.14491385.html';
const KA_LISTING_URL = 'https://www.kleinanzeigen.de/s-anzeige/moebliertes-wg-zimmer/3607062728-199-9187';

function htmlResponse(html: string, url: string, status = 200): Awaited<ReturnType<OfferFetchLike>> {
	return {
		status,
		ok: status >= 200 && status < 300,
		url,
		headers: {
			get(name: string) {
				return name.toLowerCase() === 'content-type' ? 'text/html; charset=UTF-8' : null;
			},
		},
		async text() {
			return html;
		},
	};
}

function fixtureFetch(html: string, finalUrl: string): { fetchImpl: OfferFetchLike; calls: string[] } {
	const calls: string[] = [];
	const fetchImpl: OfferFetchLike = async (url) => {
		calls.push(url);
		return htmlResponse(html, finalUrl);
	};
	return { fetchImpl, calls };
}

test('WG-Gesucht listing URL maps to the Mietangebot form with a reversible hash', async () => {
	const { fetchImpl, calls } = fixtureFetch(wgListingHtml, WG_LISTING_URL);
	const result = await importOfferFromUrl(WG_LISTING_URL, { fetchImpl });

	assert.equal(result.ok, true);
	assert.equal(result.platform, 'wg-gesucht');
	assert.equal(result.listingId, '14491385');
	assert.equal(calls.length, 1);
	assert.equal(result.form.landlordName, '');
	assert.equal(result.form.propertyAddress, 'Moningerstr. 15, 76135 Karlsruhe');
	assert.equal(result.form.propertyType, 'Zimmer in WG');
	assert.equal(result.form.livingArea, '12');
	assert.equal(result.form.coldRent, '365');
	assert.equal(result.form.coldOperating, '0');
	assert.equal(result.form.warmRent, '365');
	assert.equal(result.form.deposit, '0');
	assert.equal(result.form.startDate, '01.02.2027');
	assert.equal(result.form.tenantName, 'Michael Banucu');
	assert.equal(result.form.flatRate, false, 'flatRate must default to false');
	assert.equal(result.missingFields.includes('flatRate'), false, 'flatRate must not be reported missing');
	assert.match(result.form.notes ?? '', /12 m2/);
	// The listing description says "ab dem 01.02.2027 unbefristet vermietet".
	assert.equal(result.form.term, 'unbefristet');

	// Empty fields stay empty and are reported; found fields are not listed.
	for (const field of ['landlordAddress', 'landlordPhone', 'landlordEmail', 'rooms', 'yearBuilt', 'heating', 'heatingType', 'hotWater', 'heatingPayment', 'parkingCost', 'furnitureCost', 'stepRent', 'depositInstallments', 'noticePeriod']) {
		assert.equal(result.form[field as keyof typeof result.form], '', `${field} must stay empty`);
		assert.ok(result.missingFields.includes(field), `${field} must be reported missing`);
	}
	for (const field of ['propertyAddress', 'propertyType', 'livingArea', 'coldRent', 'warmRent', 'startDate', 'term', 'tenantName']) {
		assert.equal(result.missingFields.includes(field), false, `${field} must not be reported missing`);
	}
	assert.deepEqual(missingOfferFields(result.form), result.missingFields);

	// The hash decodes back to the exact form and the link uses the public generator.
	assert.deepEqual(decodeOfferHash(result.hash), result.form);
	assert.equal(result.link, `${MIETANGEBOT_ORIGIN}${MIETANGEBOT_PATH}?lang=de#offer=${result.hash}`);
	assert.equal(buildOfferHash(result.form), result.hash);
	assert.equal(buildOfferLink(result.form, 'en'), `${MIETANGEBOT_ORIGIN}${MIETANGEBOT_PATH}?lang=en#offer=${result.hash}`);
});

test('Kleinanzeigen listing URL maps to the Mietangebot form with a reversible hash', async () => {
	const { fetchImpl, calls } = fixtureFetch(kaListingHtml, KA_LISTING_URL);
	const result = await importOfferFromUrl(KA_LISTING_URL, { fetchImpl, lang: 'en' });

	assert.equal(result.ok, true);
	assert.equal(result.platform, 'kleinanzeigen');
	assert.equal(result.listingId, '3607062728');
	assert.equal(calls.length, 1);
	assert.equal(result.form.landlordName, 'S.B');
	assert.equal(result.form.propertyAddress, 'Baden-Württemberg - Karlsruhe');
	assert.equal(result.form.propertyType, '');
	assert.equal(result.form.livingArea, '');
	assert.equal(result.form.rooms, '');
	assert.equal(result.form.coldRent, '500');
	assert.equal(result.form.coldOperating, '50');
	assert.equal(result.form.heating, '');
	assert.equal(result.form.warmRent, '550');
	assert.equal(result.form.deposit, '1500');
	assert.equal(result.form.startDate, 'sofort');
	assert.equal(result.form.term, '');
	assert.equal(result.form.tenantName, 'Michael Banucu');
	assert.equal(result.form.flatRate, false, 'flatRate must default to false');
	assert.equal(result.missingFields.includes('flatRate'), false, 'flatRate must not be reported missing');
	assert.match(result.form.notes ?? '', /Möbliertes WG-Zimmer/);

	// Missing fields are explicit: no guessed property type, size, rooms, heating or term.
	for (const field of ['landlordAddress', 'landlordPhone', 'landlordEmail', 'propertyType', 'livingArea', 'rooms', 'yearBuilt', 'heating', 'heatingType', 'hotWater', 'heatingPayment', 'parkingCost', 'furnitureCost', 'stepRent', 'depositInstallments', 'term', 'noticePeriod']) {
		assert.ok(result.missingFields.includes(field), `${field} must be reported missing`);
	}
	for (const field of ['landlordName', 'propertyAddress', 'coldRent', 'coldOperating', 'warmRent', 'deposit', 'startDate', 'tenantName']) {
		assert.equal(result.missingFields.includes(field), false, `${field} must not be reported missing`);
	}
	assert.deepEqual(decodeOfferHash(result.hash), result.form);
	assert.equal(result.link, `${MIETANGEBOT_ORIGIN}${MIETANGEBOT_PATH}?lang=en#offer=${result.hash}`);
});

test('term comes only from explicit listing text and never defaults', () => {
	const base = {
		title: 'Zimmer',
		description: '',
		location: null,
		sizeSqm: null,
		offerType: 'unknown',
		totalRentEur: null,
		rentEur: null,
		sideCostsEur: null,
		otherCostsEur: null,
		depositEur: null,
		availableFrom: null,
		availableUntil: null,
		posterName: null,
	} as unknown as WgGesuchtListing;

	assert.equal(offerFormFromWgGesucht({ ...base, description: 'Nur an Studenten' }).term, '');
	assert.equal(offerFormFromWgGesucht({ ...base, description: 'Unbefristeter Vertrag' }).term, 'unbefristet');
	assert.equal(offerFormFromWgGesucht({ ...base, description: 'Befristet bis Juli' }).term, 'befristet');
	assert.equal(
		offerFormFromWgGesucht({ ...base, description: 'Befristet oder unbefristet möglich' }).term,
		'',
		'conflicting statements must not guess a term',
	);
});

test('WG-Gesucht coldOperating adds Nebenkosten and Sonstige Kosten', () => {
	const base = {
		title: 'Zimmer',
		description: '',
		location: null,
		sizeSqm: null,
		offerType: 'unknown',
		totalRentEur: 452,
		rentEur: 422,
		sideCostsEur: 0,
		otherCostsEur: 30,
		depositEur: 800,
		availableFrom: null,
		availableUntil: null,
		posterName: null,
	} as unknown as WgGesuchtListing;

	assert.equal(offerFormFromWgGesucht(base).coldOperating, '30', '0 Nebenkosten plus 30 Sonstige Kosten');
	assert.equal(offerFormFromWgGesucht({ ...base, sideCostsEur: 50, otherCostsEur: null }).coldOperating, '50');
	assert.equal(offerFormFromWgGesucht({ ...base, sideCostsEur: 20, otherCostsEur: 30 }).coldOperating, '50');
	assert.equal(
		offerFormFromWgGesucht({ ...base, sideCostsEur: null, otherCostsEur: null }).coldOperating,
		'',
		'unknown operating costs stay blank, not 0',
	);
	assert.equal(
		offerFormFromWgGesucht({ ...base, sideCostsEur: undefined, otherCostsEur: undefined }).coldOperating,
		'',
		'undefined operating costs stay blank, not 0',
	);
});

test('both importers default flatRate to false', () => {
	const wgListing = {
		title: 'Zimmer',
		description: '',
		location: null,
		sizeSqm: null,
		offerType: 'unknown',
		totalRentEur: null,
		rentEur: null,
		sideCostsEur: null,
		otherCostsEur: null,
		depositEur: null,
		availableFrom: null,
		availableUntil: null,
		posterName: null,
	} as unknown as WgGesuchtListing;
	const kaListing = {
		title: 'Zimmer',
		description: '',
		posterName: null,
		location: null,
		sizeSqm: null,
		rooms: null,
		coldRentEur: null,
		operatingCostsEur: null,
		heatingCostsEur: null,
		warmRentEur: null,
		depositEur: null,
		availableFrom: null,
	} as unknown as KleinanzeigenListing;
	assert.equal(offerFormFromWgGesucht(wgListing).flatRate, false, 'WG-Gesucht importer must default flatRate to false');
	assert.equal(offerFormFromKleinanzeigen(kaListing).flatRate, false, 'Kleinanzeigen importer must default flatRate to false');
});

test('an old offer hash without flatRate decodes flatRate to false', () => {
	const legacyPayload = {
		landlordName: 'S.B',
		propertyAddress: 'Baden-Württemberg - Karlsruhe',
		coldRent: '500',
		warmRent: '550',
		tenantName: 'Michael Banucu',
		notes: 'Möbliertes WG-Zimmer',
	};
	const legacyHash = base64urlEncode(JSON.stringify(legacyPayload));
	const decoded = decodeOfferHash(legacyHash);
	assert.equal(decoded.flatRate, false, 'an absent flatRate must decode to false');
	assert.equal(Object.hasOwn(decoded, 'flatRate'), true);
	assert.equal(decoded.landlordName, 'S.B');
	assert.equal(decoded.propertyAddress, 'Baden-Württemberg - Karlsruhe');
	assert.equal(decoded.coldRent, '500');
	assert.equal(decoded.warmRent, '550');
	assert.equal(decoded.tenantName, 'Michael Banucu');
	assert.equal(decoded.notes, 'Möbliertes WG-Zimmer');
	assert.deepEqual(missingOfferFields(decoded), missingOfferFields({ ...decoded, flatRate: false }));
});

test('flatRate true round-trips through buildOfferHash, buildOfferLink and decodeOfferHash', async () => {
	const { fetchImpl } = fixtureFetch(kaListingHtml, KA_LISTING_URL);
	const imported = await importOfferFromUrl(KA_LISTING_URL, { fetchImpl });
	const flatRateForm = { ...imported.form, flatRate: true };
	const hash = buildOfferHash(flatRateForm);
	assert.notEqual(hash, imported.hash, 'flatRate must change the hash');
	const decoded = decodeOfferHash(hash);
	assert.equal(decoded.flatRate, true);
	assert.deepEqual(decoded, flatRateForm);
	const link = buildOfferLink(flatRateForm, 'en');
	assert.equal(link, `${MIETANGEBOT_ORIGIN}${MIETANGEBOT_PATH}?lang=en#offer=${hash}`);
	const linkHash = link.split('#offer=')[1];
	assert.equal(linkHash, hash);
	assert.equal(decodeOfferHash(linkHash).flatRate, true);
});

test('non-allowlisted URLs are rejected before any fetch', async () => {
	for (const url of [
		'',
		'not a url',
		'https://example.com/listing/123',
		'https://www.wg-gesucht.de/login',
		'https://www.wg-gesucht.de/cuba.html?page=/wg-zimmer-in-Karlsruhe.68.0.1.0.html',
		'https://www.wg-gesucht.de/wg-zimmer-in-Karlsruhe.68.0.1.0.html',
		'https://www.kleinanzeigen.de/s-wohnung-mieten/karlsruhe/c203l9186',
		'http://127.0.0.1:18082/housing/mietangebot',
	]) {
		assert.equal(resolveOfferListingUrl(url), null, `${url} must not resolve`);
		let called = false;
		const fetchImpl: OfferFetchLike = async () => {
			called = true;
			return htmlResponse('', url);
		};
		await assert.rejects(
			() => importOfferFromUrl(url, { fetchImpl }),
			(error: unknown) => (error as { code?: string }).code === 'validation_error',
			`${url} must be rejected`,
		);
		assert.equal(called, false, `${url} must be rejected before fetch`);
	}
});

test('a WG-Gesucht human check stops the import instead of returning a link', async () => {
	const { fetchImpl } = fixtureFetch(cubaHtml, WG_LISTING_URL);
	await assert.rejects(
		() => importOfferFromUrl(WG_LISTING_URL, { fetchImpl }),
		(error: unknown) => (error as { code?: string }).code === 'human_check_required',
	);
});

test('Kleinanzeigen HTTP errors and redirects off the allowlist are rejected', async () => {
	const errorFetch: OfferFetchLike = async () => htmlResponse('', KA_LISTING_URL, 503);
	await assert.rejects(
		() => importOfferFromUrl(KA_LISTING_URL, { fetchImpl: errorFetch }),
		(error: unknown) => (error as { code?: string }).code === 'validation_error',
	);
	const redirectFetch: OfferFetchLike = async () => htmlResponse(kaListingHtml, 'https://example.com/other');
	await assert.rejects(
		() => importOfferFromUrl(KA_LISTING_URL, { fetchImpl: redirectFetch }),
		(error: unknown) => (error as { code?: string }).code === 'validation_error',
	);
});

test('CLI offer-import rejects a non-allowlisted URL with exit code 2 and no network call', () => {
	const result = spawnSync(process.execPath, [cliPath, 'offer-import', 'https://example.com/listing/123', '--json'], {
		encoding: 'utf8',
		timeout: 30_000,
	});
	assert.equal(result.status, 2);
	assert.match(result.stderr ?? '', /error validation_error: not an allowlisted WG-Gesucht or Kleinanzeigen listing URL/);
	const jsonLine = (result.stderr ?? '').trim().split('\n').at(-1) ?? '{}';
	const parsed = JSON.parse(jsonLine) as { ok: boolean; error: { code: string } };
	assert.equal(parsed.ok, false);
	assert.equal(parsed.error.code, 'validation_error');
});

test('CLI offer-import needs exactly one URL and validates --lang', () => {
	const missing = spawnSync(process.execPath, [cliPath, 'offer-import', '--json'], { encoding: 'utf8', timeout: 30_000 });
	assert.equal(missing.status, 2);
	assert.match(missing.stderr ?? '', /offer-import needs exactly one listing URL/);

	const badLang = spawnSync(
		process.execPath,
		[cliPath, 'offer-import', WG_LISTING_URL, '--lang', 'fr', '--json'],
		{ encoding: 'utf8', timeout: 30_000 },
	);
	assert.equal(badLang.status, 2);
	assert.match(badLang.stderr ?? '', /--lang must be de or en/);
});

function isWinAnsi(text: string): boolean {
	const extra = new Set(Array.from('€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ'));
	for (const char of text) {
		const code = char.codePointAt(0) ?? 0;
		if ((code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff) || extra.has(char)) continue;
		return false;
	}
	return true;
}

test('notes strip non-WinAnsi characters such as emoji and keep WinAnsi text', () => {
	const wgBase = {
		title: 'Zimmer in WG 🌼',
		description: 'Schönes Zimmer ✔ mit Küche, 500 € warm, 28 m² und „Balkon“',
		location: null,
		sizeSqm: null,
		offerType: 'unknown',
		totalRentEur: null,
		rentEur: null,
		sideCostsEur: null,
		otherCostsEur: null,
		depositEur: null,
		availableFrom: null,
		availableUntil: null,
		posterName: null,
	} as unknown as WgGesuchtListing;
	const wg = offerFormFromWgGesucht(wgBase);
	assert.equal(wg.notes.includes('🌼'), false, 'emoji title must be stripped');
	assert.equal(wg.notes.includes('✔'), false, 'emoji description mark must be stripped');
	assert.match(wg.notes, /Zimmer in WG/);
	assert.match(wg.notes, /Küche, 500 € warm, 28 m² und „Balkon“/);
	assert.equal(isWinAnsi(wg.notes), true, 'notes must contain only WinAnsi characters');

	const kaBase = {
		title: 'Möbliertes Zimmer ✅',
		description: 'Hell und ruhig 🏡, 550 € warm, möbliert',
		posterName: null,
		location: null,
		sizeSqm: null,
		rooms: null,
		coldRentEur: null,
		operatingCostsEur: null,
		heatingCostsEur: null,
		warmRentEur: null,
		depositEur: null,
		availableFrom: null,
	} as unknown as KleinanzeigenListing;
	const ka = offerFormFromKleinanzeigen(kaBase);
	assert.equal(ka.notes.includes('✅'), false, 'emoji title must be stripped');
	assert.equal(ka.notes.includes('🏡'), false, 'emoji description must be stripped');
	assert.match(ka.notes, /Möbliertes Zimmer/);
	assert.match(ka.notes, /Hell und ruhig, 550 € warm, möbliert/);
	assert.equal(isWinAnsi(ka.notes), true, 'notes must contain only WinAnsi characters');
});

test('long descriptions are cut at a word boundary, never mid-word', () => {
	const wgBase = {
		title: 'Zimmer',
		description: 'Wort '.repeat(200),
		location: null,
		sizeSqm: null,
		offerType: 'unknown',
		totalRentEur: null,
		rentEur: null,
		sideCostsEur: null,
		otherCostsEur: null,
		depositEur: null,
		availableFrom: null,
		availableUntil: null,
		posterName: null,
	} as unknown as WgGesuchtListing;
	const form = offerFormFromWgGesucht(wgBase);
	const parts = form.notes.split(' — ');
	assert.equal(parts[0], 'Zimmer');
	assert.ok(parts[1].length <= 600, 'description part stays within 600 characters');
	assert.ok(parts[1].endsWith('Wort'), 'cut must keep the last word whole');
	assert.ok(!form.notes.endsWith('Wor'), 'notes must not stop mid-word');
	assert.equal(isWinAnsi(form.notes), true);

	// A comma-separated description with a mid-word cut at 600 stays a clean word.
	const longKa = {
		title: 'Zimmer in WG',
		description: 'Zimmer mit Balkon und sehr guter Anbindung an die Uni, ' + 'viele Einkaufsmöglichkeiten und ruhige Nachbarn, '.repeat(20),
		posterName: null,
		location: null,
		sizeSqm: null,
		rooms: null,
		coldRentEur: null,
		operatingCostsEur: null,
		heatingCostsEur: null,
		warmRentEur: null,
		depositEur: null,
		availableFrom: null,
	} as unknown as KleinanzeigenListing;
	const kaForm = offerFormFromKleinanzeigen(longKa);
	const kaDesc = kaForm.notes.split(' — ')[1];
	assert.ok(kaDesc.length <= 600, 'description part stays within 600 characters');
	assert.ok(longKa.description.startsWith(kaDesc));
	assert.equal(longKa.description[kaDesc.length], ' ', 'cut must end at a word boundary');
	assert.equal(/[,;:]$/.test(kaDesc), false, 'cut must not end with dangling punctuation');
});
