// Deterministic Mietangebot offer-URL importer.
//
// It accepts only allowlisted public listing URLs on WG-Gesucht and
// Kleinanzeigen, reads the public HTML with a plain HTTPS GET (no cookies, no
// login, no browser), parses it with the existing platform parsers and maps the
// result into the Mietangebot form schema. Missing fields stay empty and are
// reported; the importer never guesses.

import { HousingToolsetError } from './errors.ts';
import {
	parseListingHtml as parseKleinanzeigenListingHtml,
	tryParseListingUrl as tryParseKleinanzeigenListingUrl,
} from '../platforms/kleinanzeigen/index.ts';
import type { ListingPageResult as KleinanzeigenListing } from '../platforms/kleinanzeigen/types.ts';
import { fetchListingPage as fetchWgGesuchtListingPage } from '../platforms/wg-gesucht/http.ts';
import {
	tryParseListingUrl as tryParseWgGesuchtListingUrl,
} from '../platforms/wg-gesucht/index.ts';
import type { ListingPageResult as WgGesuchtListing } from '../platforms/wg-gesucht/types.ts';

export type OfferPlatform = 'wg-gesucht' | 'kleinanzeigen';
export type OfferLang = 'de' | 'en';

export interface OfferForm {
	landlordName: string;
	landlordAddress: string;
	landlordPhone: string;
	landlordEmail: string;
	propertyAddress: string;
	propertyType: string;
	livingArea: string;
	rooms: string;
	yearBuilt: string;
	coldRent: string;
	coldOperating: string;
	heating: string;
	heatingType: string;
	hotWater: string;
	heatingPayment: string;
	warmRent: string;
	parkingCost: string;
	furnitureCost: string;
	stepRent: string;
	deposit: string;
	depositInstallments: string;
	startDate: string;
	term: string;
	noticePeriod: string;
	tenantName: string;
	notes: string;
	flatRate: boolean;
}

export interface OfferImportResult {
	ok: true;
	platform: OfferPlatform;
	listingUrl: string;
	listingId: string;
	form: OfferForm;
	missingFields: string[];
	hash: string;
	link: string;
}

export const MIETANGEBOT_ORIGIN = 'https://michaelbanucu.is-a.dev';
export const MIETANGEBOT_PATH = '/housing/mietangebot';
export const DEFAULT_TENANT_NAME = 'Michael Banucu';

export type OfferFetchLike = (url: string, init?: {
	method?: string;
	redirect?: 'follow' | 'manual' | 'error';
	headers?: Record<string, string>;
	credentials?: string;
	signal?: AbortSignal;
}) => Promise<{
	status: number;
	ok: boolean;
	url: string;
	headers?: { get(name: string): string | null } | null;
	text(): Promise<string>;
}>;

export interface OfferImportOptions {
	lang?: OfferLang;
	fetchImpl?: OfferFetchLike;
	timeoutMs?: number;
}

const WG_PROPERTY_TYPES: Record<string, string> = {
	wg_room: 'Zimmer in WG',
	one_room_apartment: '1-Zimmer-Wohnung',
	apartment: 'Wohnung',
	house: 'Haus',
};

function decodeUrlSafeBase64(encoded: string): string {
	const padded = encoded.replace(/-/g, '+').replace(/_/g, '/');
	const binary = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return new TextDecoder().decode(bytes);
}

/** Base64url-encode a UTF-8 string; same shape as the generator's encoder. */
export function base64urlEncode(value: string): string {
	const bytes = new TextEncoder().encode(value);
	let binary = '';
	for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Decode a #offer= payload; exposed for tests and verification. */
export function decodeOfferHash(hash: string): OfferForm {
	const parsed = (JSON.parse(decodeUrlSafeBase64(hash)) ?? {}) as Partial<OfferForm>;
	return {
		landlordName: parsed.landlordName || '',
		landlordAddress: parsed.landlordAddress || '',
		landlordPhone: parsed.landlordPhone || '',
		landlordEmail: parsed.landlordEmail || '',
		propertyAddress: parsed.propertyAddress || '',
		propertyType: parsed.propertyType || '',
		livingArea: parsed.livingArea || '',
		rooms: parsed.rooms || '',
		yearBuilt: parsed.yearBuilt || '',
		coldRent: parsed.coldRent || '',
		coldOperating: parsed.coldOperating || '',
		heating: parsed.heating || '',
		heatingType: parsed.heatingType || '',
		hotWater: parsed.hotWater || '',
		heatingPayment: parsed.heatingPayment || '',
		warmRent: parsed.warmRent || '',
		parkingCost: parsed.parkingCost || '',
		furnitureCost: parsed.furnitureCost || '',
		stepRent: parsed.stepRent || '',
		deposit: parsed.deposit || '',
		depositInstallments: parsed.depositInstallments || '',
		startDate: parsed.startDate || '',
		term: parsed.term || '',
		noticePeriod: parsed.noticePeriod || '',
		tenantName: parsed.tenantName || '',
		notes: parsed.notes || '',
		flatRate: parsed.flatRate === true,
	};
}

export function buildOfferHash(form: OfferForm): string {
	return base64urlEncode(JSON.stringify(form));
}

export function buildOfferLink(form: OfferForm, lang: OfferLang = 'de'): string {
	return `${MIETANGEBOT_ORIGIN}${MIETANGEBOT_PATH}?lang=${lang}#offer=${buildOfferHash(form)}`;
}

/** Form keys that are still empty and must be filled by the user. */
export function missingOfferFields(form: OfferForm): string[] {
	return (Object.keys(form) as Array<keyof OfferForm>)
		.filter((key) => key !== 'flatRate')
		.filter((key) => (form[key] ?? '').trim() === '');
}

function text(value: string | number | null | undefined): string {
	return value === null || value === undefined ? '' : String(value).trim();
}

// The Mietangebot PDF renders `notes` with jsPDF Helvetica in
// WinAnsiEncoding. Characters outside WinAnsi (for example emoji) are not
// rendered or garble the line, so they are replaced by spaces here.
const WIN_ANSI_EXTRA = new Set(Array.from('€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ'));
const NOTES_DESCRIPTION_MAX = 600;

function winAnsiOnly(value: string): string {
	let out = '';
	for (const char of value) {
		const code = char.codePointAt(0) ?? 0;
		if ((code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff) || WIN_ANSI_EXTRA.has(char)) {
			out += char;
		} else {
			out += ' ';
		}
	}
	return out;
}

function notesText(value: string): string {
	return winAnsiOnly(value)
		.replace(/\s+/g, ' ')
		.replace(/\s+([,.;:!?)\]])/g, '$1')
		.trim();
}

function trimNotesEnd(value: string): string {
	return value.replace(/[\s,;:–—-]+$/u, '');
}

// Cut the description at a sentence or word boundary so the notes never stop
// mid-word.
function notesExcerpt(value: string, max = NOTES_DESCRIPTION_MAX): string {
	const clean = notesText(value);
	if (clean.length <= max) return clean;
	const slice = clean.slice(0, max);
	if (clean[max] !== ' ') {
		let sentenceEnd = -1;
		for (const match of slice.matchAll(/[.!?;](?=\s)/g)) sentenceEnd = match.index ?? -1;
		if (sentenceEnd >= Math.floor(max / 2)) return slice.slice(0, sentenceEnd + 1);
		const lastSpace = slice.lastIndexOf(' ');
		if (lastSpace > 0) return trimNotesEnd(slice.slice(0, lastSpace));
	}
	return trimNotesEnd(slice);
}

function notesFrom(parts: Array<string | null | undefined>): string {
	return parts.map((part) => notesText(part ?? '')).filter(Boolean).join(' — ');
}

// Only an explicit statement sets the term. "unbefristet" contains the word
// "befristet", so check for whole words and require no conflict.
function termFromText(...texts: Array<string | null | undefined>): string {
	const haystack = texts.filter(Boolean).join(' ').toLowerCase();
	const befristet = /\bbefristet\w*/.test(haystack);
	const unbefristet = /\bunbefristet\w*/.test(haystack);
	if (befristet && !unbefristet) return 'befristet';
	if (unbefristet && !befristet) return 'unbefristet';
	return '';
}

export function offerFormFromWgGesucht(listing: WgGesuchtListing): OfferForm {
	const loc = listing.location;
	const propertyAddress = loc?.street && loc?.postcode && loc?.city
		? `${loc.street}, ${loc.postcode} ${loc.city}`
		: (loc?.text ?? '');
	return {
		landlordName: text(listing.posterName),
		landlordAddress: '',
		landlordPhone: '',
		landlordEmail: '',
		propertyAddress,
		propertyType: WG_PROPERTY_TYPES[listing.offerType] ?? '',
		livingArea: text(listing.sizeSqm),
		rooms: '',
		yearBuilt: '',
		coldRent: text(listing.rentEur),
		// Warm rent includes Nebenkosten and Sonstige Kosten. An explicit 0 in
		// sideCostsEur must not hide the Sonstige Kosten in otherCostsEur, and
		// unknown operating costs (both null) stay blank instead of 0.
		coldOperating: listing.sideCostsEur == null && listing.otherCostsEur == null
			? ''
			: text((listing.sideCostsEur ?? 0) + (listing.otherCostsEur ?? 0)),
		heating: '',
		heatingType: '',
		hotWater: '',
		heatingPayment: '',
		warmRent: text(listing.totalRentEur),
		parkingCost: '',
		furnitureCost: '',
		stepRent: '',
		deposit: text(listing.depositEur),
		depositInstallments: '',
		startDate: text(listing.availableFrom),
		term: termFromText(listing.title, listing.description),
		noticePeriod: '',
		tenantName: DEFAULT_TENANT_NAME,
		flatRate: false,
		notes: notesFrom([
			listing.title,
			listing.availableUntil ? `Frei bis: ${listing.availableUntil}` : '',
			notesExcerpt(listing.description ?? ''),
		]),
	};
}

export function offerFormFromKleinanzeigen(listing: KleinanzeigenListing): OfferForm {
	const loc = listing.location;
	const propertyAddress = loc?.postcode && loc?.city
		? `${loc.postcode} ${loc.city}`
		: (loc?.text ?? '');
	// No offer-type field is exposed on the listing; keep it empty instead of
	// inferring it from the title.
	return {
		landlordName: text(listing.posterName),
		landlordAddress: '',
		landlordPhone: '',
		landlordEmail: '',
		propertyAddress,
		propertyType: '',
		livingArea: text(listing.sizeSqm),
		rooms: text(listing.rooms),
		yearBuilt: '',
		coldRent: text(listing.coldRentEur),
		coldOperating: text(listing.operatingCostsEur),
		heating: text(listing.heatingCostsEur),
		heatingType: '',
		hotWater: '',
		heatingPayment: '',
		warmRent: text(listing.warmRentEur),
		parkingCost: '',
		furnitureCost: '',
		stepRent: '',
		deposit: text(listing.depositEur),
		depositInstallments: '',
		startDate: text(listing.availableFrom),
		term: termFromText(listing.title, listing.description),
		noticePeriod: '',
		tenantName: DEFAULT_TENANT_NAME,
		flatRate: false,
		notes: notesFrom([listing.title, notesExcerpt(listing.description ?? '')]),
	};
}

export interface ResolvedOfferListingUrl {
	platform: OfferPlatform;
	url: string;
	listingId: string;
}

/** Accept only allowlisted public listing URLs on the two supported sites. */
export function resolveOfferListingUrl(input: string): ResolvedOfferListingUrl | null {
	const wg = tryParseWgGesuchtListingUrl(input);
	if (wg) return { platform: 'wg-gesucht', url: wg.url, listingId: wg.listingId };
	const ka = tryParseKleinanzeigenListingUrl(input);
	if (ka) return { platform: 'kleinanzeigen', url: ka.url, listingId: ka.adId };
	return null;
}

function defaultFetch(): OfferFetchLike {
	const impl = (globalThis as { fetch?: OfferFetchLike }).fetch;
	if (typeof impl !== 'function') {
		throw new HousingToolsetError('validation_error', 'no fetch implementation is available');
	}
	return impl.bind(globalThis) as OfferFetchLike;
}

async function fetchKleinanzeigenListing(
	url: string,
	options: { fetchImpl?: OfferFetchLike; timeoutMs?: number },
): Promise<KleinanzeigenListing> {
	if (!tryParseKleinanzeigenListingUrl(url)) {
		throw new HousingToolsetError('validation_error', `URL is not an allowlisted Kleinanzeigen listing URL: ${url}`);
	}
	const fetchImpl = options.fetchImpl ?? defaultFetch();
	const timeoutMs = options.timeoutMs ?? 20000;
	const init: Parameters<OfferFetchLike>[1] = {
		method: 'GET',
		redirect: 'follow',
		credentials: 'omit',
		headers: {
			accept: 'text/html,application/xhtml+xml;q=0.9',
			'accept-language': 'de-DE,de;q=0.9',
		},
	};
	if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
		init.signal = AbortSignal.timeout(timeoutMs);
	}
	let response;
	try {
		response = await fetchImpl(url, init);
	} catch (error) {
		throw new HousingToolsetError(
			'validation_error',
			`Kleinanzeigen request failed: ${String((error as Error)?.message ?? error)}`,
		);
	}
	const finalUrl = typeof response.url === 'string' && response.url !== '' ? response.url : url;
	if (finalUrl !== url && !tryParseKleinanzeigenListingUrl(finalUrl)) {
		throw new HousingToolsetError(
			'validation_error',
			`Kleinanzeigen redirected to a URL that is not an allowlisted listing page: ${finalUrl}`,
		);
	}
	if (!response.ok || response.status < 200 || response.status >= 300) {
		throw new HousingToolsetError('validation_error', `Kleinanzeigen returned HTTP ${response.status}`);
	}
	const contentType = response.headers?.get?.('content-type');
	if (contentType && !/text\/html/i.test(contentType)) {
		throw new HousingToolsetError('validation_error', `Kleinanzeigen returned unexpected content type: ${contentType}`);
	}
	const html = await response.text();
	if (html.trim() === '') {
		throw new HousingToolsetError('validation_error', 'Kleinanzeigen returned an empty page');
	}
	const listing = parseKleinanzeigenListingHtml(html);
	if (listing.adId === null && listing.title === null && listing.description === null) {
		throw new HousingToolsetError('validation_error', 'HTML is not a recognizable Kleinanzeigen listing page');
	}
	return listing;
}

/**
 * Read one allowlisted listing URL and build the prefilled Mietangebot result.
 * Read-only: one plain HTML GET, no cookies, no login, no browser and no model.
 */
export async function importOfferFromUrl(input: string, options: OfferImportOptions = {}): Promise<OfferImportResult> {
	if (typeof input !== 'string' || input.trim() === '') {
		throw new HousingToolsetError('validation_error', 'an offer listing URL is required');
	}
	const resolved = resolveOfferListingUrl(input.trim());
	if (!resolved) {
		throw new HousingToolsetError(
			'validation_error',
			`not an allowlisted WG-Gesucht or Kleinanzeigen listing URL: ${input}`,
			{ url: input },
		);
	}
	let form: OfferForm;
	if (resolved.platform === 'wg-gesucht') {
		const result = await fetchWgGesuchtListingPage(resolved.url, {
			fetchImpl: options.fetchImpl ?? defaultFetch(),
			timeoutMs: options.timeoutMs ?? 20000,
		});
		if (result.type === 'human_check_required') {
			throw new HousingToolsetError(
				'human_check_required',
				'WG-Gesucht returned a human check; the importer does not solve or bypass it',
				{ url: resolved.url, blockedUrl: result.blockedUrl },
			);
		}
		form = offerFormFromWgGesucht(result.listing);
	} else {
		const listing = await fetchKleinanzeigenListing(resolved.url, options);
		form = offerFormFromKleinanzeigen(listing);
	}
	const lang = options.lang ?? 'de';
	return {
		ok: true,
		platform: resolved.platform,
		listingUrl: resolved.url,
		listingId: resolved.listingId,
		form,
		missingFields: missingOfferFields(form),
		hash: buildOfferHash(form),
		link: buildOfferLink(form, lang),
	};
}
