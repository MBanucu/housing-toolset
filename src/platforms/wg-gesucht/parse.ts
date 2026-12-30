import {
  extractPageTitle,
  parseAttribute,
  parseGermanAmount,
  stripTags,
} from '../../shared/html.ts';
import { detectHumanCheck } from './human-check.ts';
import { classifyWgGesuchtLocation } from './location.ts';
import { isAllowedWgGesuchtPageUrl, tryParseListingUrl } from './url.ts';
import type {
  ListingPageResult,
  ListingReadResult,
  OfferType,
  PosterType,
  SearchCard,
  SearchPageResult,
  SearchReadResult,
  WgGesuchtLocation,
} from './types.ts';

const DEFAULT_BASE_URL = 'https://www.wg-gesucht.de';

export class WgGesuchtParseError extends Error {
  code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'WgGesuchtParseError';
    this.code = code;
  }
}

export interface ParseWgGesuchtOptions {
  /** Page URL, used for canonical/blocked URL reporting. */
  url?: string;
  /** Base URL for relative links in search results. */
  baseUrl?: string;
}

function normalizeText(input: string | null | undefined): string {
  return (input ?? '').replace(/\s+/g, ' ').trim();
}

function firstMatchText(html: string, re: RegExp): string | null {
  const match = html.match(re);
  if (!match) return null;
  const text = normalizeText(stripTags(match[1] ?? ''));
  return text === '' ? null : text;
}

function parseSqm(input: string | null | undefined): number | null {
  if (!input) return null;
  const text = stripTags(String(input)).replace(/\u00a0/g, ' ');
  const match = text.match(/(\d+(?:[.,]\d+)?)\s*m(?:²|2|\u00b2)/i);
  return match ? parseGermanAmount(match[1]) : null;
}

function parseAvailability(text: string | null | undefined): { availableFrom: string | null; availableUntil: string | null } {
  const normalized = normalizeText(text);
  if (normalized === '') return { availableFrom: null, availableUntil: null };
  if (/sofort/i.test(normalized)) return { availableFrom: 'sofort', availableUntil: null };
  const dates = [...normalized.matchAll(/\b(\d{1,2}\.\d{1,2}\.\d{4})\b/g)].map((match) => match[1]);
  return { availableFrom: dates[0] ?? null, availableUntil: dates[1] ?? null };
}

function parseWgSize(text: string | null | undefined): number | null {
  const match = (text ?? '').match(/(\d+)\s*er\s*WG/i);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isInteger(value) && value > 0 ? value : null;
}

function offerTypeFromSlug(slug: string | null | undefined): OfferType {
  const value = (slug ?? '').toLowerCase();
  if (value.startsWith('wg-zimmer-')) return 'wg_room';
  if (value.startsWith('1-zimmer-wohnung-')) return 'one_room_apartment';
  if (value.startsWith('wohnung-')) return 'apartment';
  if (value.startsWith('haus-')) return 'house';
  return 'unknown';
}

function offerTypeFromPageTitle(pageTitle: string | null | undefined): OfferType {
  const value = pageTitle ?? '';
  if (/Wohngemeinschaften/i.test(value)) return 'wg_room';
  if (/1-Zimmer-Wohnungen/i.test(value)) return 'one_room_apartment';
  if (/Wohnungen/i.test(value)) return 'apartment';
  if (/Häuser/i.test(value)) return 'house';
  return 'unknown';
}

function posterTypeFromBadge(text: string | null | undefined): PosterType {
  const value = normalizeText(text);
  if (/^privat$/i.test(value) || /^privat$/i.test(value.replace(/\s+/g, ''))) return 'private';
  if (/gewerblich|firma|unternehmen/i.test(value)) return 'commercial';
  return 'unknown';
}

function makeLocation(input: {
  text?: string | null;
  street?: string | null;
  postcode?: string | null;
  city?: string | null;
  district?: string | null;
}): WgGesuchtLocation | null {
  const street = normalizeText(input.street) || null;
  const postcode = normalizeText(input.postcode) || null;
  const city = normalizeText(input.city) || null;
  const district = normalizeText(input.district) || null;
  const text = normalizeText(
    input.text !== undefined && input.text !== null
      ? input.text
      : [street, postcode, city, district].filter(Boolean).join(' '),
  );
  if (text === '') return null;
  return { text, street, postcode, city, district };
}

function removeIconSpans(html: string): string {
  return html.replace(/<span class="material-symbols-outlined[^"]*"[^>]*>[\s\S]*?<\/span>/gi, ' ');
}

interface CardDetails {
  wgText: string | null;
  wgSize: number | null;
  city: string | null;
  district: string | null;
  street: string | null;
}

function parseCardDetails(detailsHtml: string): CardDetails {
  const clean = removeIconSpans(detailsHtml);
  const spans = [...clean.matchAll(/<span class="text-nowrap">([\s\S]*?)<\/span>/gi)];
  const values = spans.map((span) => normalizeText(stripTags(span[1])));
  const wgText = values[0] || null;
  const city = values[1] || null;
  const street = values[2] || null;
  let district: string | null = null;
  if (spans.length >= 2) {
    const start = (spans[1].index ?? 0) + spans[1][0].length;
    const end = spans[2]?.index ?? clean.length;
    district = normalizeText(stripTags(clean.slice(start, end))) || null;
  }
  return {
    wgText,
    wgSize: parseWgSize(wgText),
    city,
    district,
    street,
  };
}

function findNextPageUrl(html: string, baseUrl: string): string | null {
  const tagRe = /<(?:a|link)\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(html)) !== null) {
    const tag = match[0];
    const rel = (parseAttribute(tag, 'rel') ?? '').toLowerCase();
    const className = (parseAttribute(tag, 'class') ?? '').toLowerCase();
    const label = (parseAttribute(tag, 'aria-label') ?? '').toLowerCase();
    const isNext =
      rel.split(/\s+/).includes('next') ||
      className.split(/\s+/).includes('next') ||
      /(nächste|naechste|\bnext\b|weiter)/.test(label);
    if (!isNext) continue;
    const href = parseAttribute(tag, 'href');
    if (!href) continue;
    let absolute: string;
    try {
      absolute = new URL(href, baseUrl).toString();
    } catch {
      continue;
    }
    if (isAllowedWgGesuchtPageUrl(absolute)) return absolute;
  }
  return null;
}

export function parseSearchHtml(html: string, options: ParseWgGesuchtOptions = {}): SearchReadResult {
  const challenge = detectHumanCheck({ url: options.url ?? null, html });
  if (challenge.type === 'human_check_required') return challenge;

  if (!/offer_list|liste-details-ad-|wgg-list-card|card-offer/i.test(html)) {
    throw new WgGesuchtParseError(
      'unexpected_page',
      'HTML is not a WG-Gesucht search result page (no result cards or offer list found)',
    );
  }

  const baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
  const pageTitle = extractPageTitle(html);
  const cards: SearchCard[] = [];
  const anchorRe = /<a\b([^>]*\bclass="[^"]*(?:wgg-list-card|offer_list_item)[^"]*"[^>]*)>([\s\S]*?)<\/a>/gi;
  let anchor: RegExpExecArray | null;
  while ((anchor = anchorRe.exec(html)) !== null) {
    const tag = `<a ${anchor[1]}>`;
    const body = anchor[2];
    const href = parseAttribute(tag, 'href');
    if (!href) continue;
    let absolute: string;
    try {
      absolute = new URL(href, baseUrl).toString();
    } catch {
      continue;
    }
    const ref = tryParseListingUrl(absolute);
    if (!ref) continue;

    const title =
      firstMatchText(body, /class="card-main-text card-offer-title-text"[^>]*>([\s\S]*?)<\/span>/i) ??
      (normalizeText(parseAttribute(tag, 'aria-label')) || null);

    const priceText = firstMatchText(
      body,
      /id="card-\d+-price"[\s\S]*?<span class="card-main-text">([\s\S]*?)<\/span>/i,
    );
    const rentEur = parseGermanAmount(priceText);

    const sizeText = firstMatchText(
      body,
      /card-offer-property-size[\s\S]*?<span class="card-subtitle">([\s\S]*?)<\/span>/i,
    );
    const sizeSqm = parseSqm(sizeText);

    const detailsMatch = body.match(/id="card-\d+-details"[^>]*>([\s\S]*?)<\/div>/i);
    const details = parseCardDetails(detailsMatch ? detailsMatch[1] : '');
    const location = makeLocation({
      text: [details.city, details.district, details.street].filter(Boolean).join(' '),
      street: details.street,
      city: details.city,
      district: details.district,
      postcode: null,
    });
    const cityCheck = classifyWgGesuchtLocation(location);

    const dateText = firstMatchText(
      body,
      /id="card-\d+-dates"[^>]*>([\s\S]*?)<\/div>/i,
    );
    const availability = parseAvailability(dateText);

    const advertiser = body.match(/class="card-subtitle user-name"[^>]*>([\s\S]*?)<\/div>/i);
    const advertiserHtml = advertiser ? removeIconSpans(advertiser[1]) : '';
    const advertiserVerified = /Verifiziert/i.test(advertiserHtml);
    const advertiserName = normalizeText(stripTags(advertiserHtml).replace(/\s*Verifiziert$/i, '')) || null;

    const badge = firstMatchText(
      body,
      /wgg-badge-tertiary[^>]*>\s*<span>([\s\S]*?)<\/span>/i,
    );
    const slugType = offerTypeFromSlug(ref.slug);
    const offerType = slugType !== 'unknown' ? slugType : offerTypeFromPageTitle(pageTitle);

    cards.push({
      listingId: ref.listingId,
      url: ref.url,
      title,
      offerType,
      wgSize: details.wgSize,
      priceText,
      rentEur,
      sizeSqm,
      location,
      cityCheck,
      inKarlsruheCity: cityCheck.classification === 'karlsruhe_city',
      availableFrom: availability.availableFrom,
      availableUntil: availability.availableUntil,
      advertiserName,
      advertiserVerified,
      posterType: posterTypeFromBadge(badge),
    });
  }

  if (cards.length === 0) {
    throw new WgGesuchtParseError(
      'unexpected_page',
      'WG-Gesucht search page has no parseable listing cards',
    );
  }

  const page: SearchPageResult = {
    pageTitle,
    cards,
    nextPageUrl: findNextPageUrl(html, baseUrl),
  };
  return { type: 'search', page };
}

function parseDescription(html: string): string | null {
  const start = html.search(/id="ad_description_text"/i);
  if (start < 0) return null;
  const rest = html.slice(start);
  const endRel = rest.search(/<h2[^>]*class="[^"]*section_panel_title/i);
  const block = endRel > 0 ? rest.slice(0, endRel) : rest.slice(0, 40000);
  const paragraphs: string[] = [];
  const paragraphRe = /<p\b[^>]*>([\s\S]*?)<\/p>/gi;
  let match: RegExpExecArray | null;
  while ((match = paragraphRe.exec(block)) !== null) {
    const withoutScripts = match[1]
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<br\s*\/?>/gi, ' ');
    const text = normalizeText(stripTags(withoutScripts));
    if (text !== '') paragraphs.push(text);
  }
  return paragraphs.length > 0 ? paragraphs.join('\n\n') : null;
}

function parseCosts(html: string): Record<string, number | null> {
  const values: Record<string, number | null> = {
    Miete: null,
    Nebenkosten: null,
    'Sonstige Kosten': null,
    Kaution: null,
    Ablösevereinbarung: null,
    Gesamtmiete: null,
  };
  const rowRe =
    /<span class="section_panel_detail">\s*(Miete|Nebenkosten|Sonstige Kosten|Kaution|Ablösevereinbarung|Gesamtmiete)\s*:?\s*<\/span>[\s\S]*?<span class="section_panel_value">\s*([\s\S]*?)<\/span>/gi;
  let match: RegExpExecArray | null;
  while ((match = rowRe.exec(html)) !== null) {
    const label = normalizeText(match[1]);
    if (values[label] === null) {
      values[label] = parseGermanAmount(stripTags(match[2]));
    }
  }
  return values;
}

function parseListingLocation(html: string): WgGesuchtLocation | null {
  const addressHtml = firstMatchText(
    html,
    /Adresse\s*<\/h2>[\s\S]{0,1500}?<span class="section_panel_detail">([\s\S]*?)<\/span>/i,
  );
  if (!addressHtml) return null;
  const text = normalizeText(addressHtml.replace(/<br\s*\/?>/gi, ' '));
  const match = text.match(/^(.*?)\s*\b(\d{5})\s+(.+)$/);
  if (!match) {
    return { text, street: null, postcode: null, city: null, district: null };
  }
  const street = normalizeText(match[1]) || null;
  const postcode = match[2];
  const locality = normalizeText(match[3]);
  const tokens = locality.split(/\s+/).filter(Boolean);
  let city: string | null = tokens[0] ?? null;
  let district: string | null = tokens.slice(1).join(' ') || null;
  if (city && city.includes('-') && !district) {
    const parts = city.split('-');
    city = parts[0];
    district = parts.slice(1).join('-') || null;
  }
  return makeLocation({ street, postcode, city, district });
}

function parsePosterType(pageText: string): PosterType {
  if (/Private:r Nutzer:in|Privater Anbieter|Von privat|Privatanbieter/i.test(pageText)) return 'private';
  if (/Gewerbliche:r Nutzer:in|Gewerblicher Anbieter|Firmenprofil|Immobilienprofi/i.test(pageText)) {
    return 'commercial';
  }
  return 'unknown';
}

export function parseListingHtml(html: string, options: ParseWgGesuchtOptions = {}): ListingReadResult {
  const challenge = detectHumanCheck({ url: options.url ?? null, html });
  if (challenge.type === 'human_check_required') return challenge;

  const pageTitle = extractPageTitle(html);
  const canonicalTag = html.match(/<link\b[^>]*\brel="canonical"[^>]*>/i)?.[0] ?? null;
  const canonicalHref = canonicalTag ? parseAttribute(canonicalTag, 'href') : null;
  const canonicalRef = canonicalHref ? tryParseListingUrl(canonicalHref) : null;
  const optionRef = options.url ? tryParseListingUrl(options.url) : null;

  const shapeLookup = html.match(/Anzeigennummer\s*:?\s*(?:<\/b>\s*)?(\d{5,})/i);
  const hasListingShape =
    Boolean(shapeLookup) ||
    /id="basic_ad_details"|id="ad_description_text"|detailed-view-title/i.test(html) ||
    canonicalRef !== null;
  if (!hasListingShape) {
    throw new WgGesuchtParseError(
      'unexpected_page',
      'HTML is not a WG-Gesucht listing page (no Anzeigennummer, listing details or canonical listing link found)',
    );
  }

  const listingId = shapeLookup?.[1] ?? canonicalRef?.listingId ?? optionRef?.listingId ?? null;
  if (!listingId) {
    throw new WgGesuchtParseError(
      'unexpected_page',
      'WG-Gesucht listing page has no listing id (Anzeigennummer or canonical URL)',
    );
  }
  const canonicalUrl =
    canonicalRef?.url ?? optionRef?.url ?? `https://www.wg-gesucht.de/${listingId}.html`;

  const h1Text = firstMatchText(
    html,
    /<h1\b[^>]*class="[^"]*detailed-view-title[^"]*"[^>]*>([\s\S]*?)<\/h1>/i,
  );
  const metaTitleTag = html.match(/<meta\b[^>]*\bname="title"[^>]*>/i)?.[0] ?? null;
  const metaTitle = metaTitleTag ? normalizeText(parseAttribute(metaTitleTag, 'content')) || null : null;
  const title = h1Text ?? metaTitle ?? pageTitle;

  const keyFact = (label: string): string | null =>
    firstMatchText(
      html,
      new RegExp(`<span class="key_fact_detail">\\s*${label}\\s*</span>[\\s\\S]{0,600}?<b class="key_fact_value">([\\s\\S]*?)</b>`, 'i'),
    );

  const costValues = parseCosts(html);
  const rentEur = costValues.Miete;
  const sideCostsEur = costValues.Nebenkosten;
  const otherCostsEur = costValues['Sonstige Kosten'];
  const depositEur = costValues.Kaution;
  const handoverFeeEur = costValues.Ablösevereinbarung;
  let totalRentEur =
    parseGermanAmount(keyFact('Gesamtmiete')) ?? costValues.Gesamtmiete;
  if (totalRentEur === null && rentEur !== null && (sideCostsEur !== null || otherCostsEur !== null)) {
    totalRentEur = rentEur + (sideCostsEur ?? 0) + (otherCostsEur ?? 0);
  }

  const sizeSqm =
    parseSqm(keyFact('Zimmergröße')) ??
    parseSqm(html.match(/Zimmergröße\s*:?\s*([\d.,]+\s*m(?:²|2)?)/i)?.[1]) ??
    parseSqm(title);

  const wgSectionMatch = html.match(/<h2[^>]*>\s*WG-Details\s*<\/h2>([\s\S]*?)(?:<h2\b|$)/i);
  const wgSection = wgSectionMatch ? wgSectionMatch[1] : '';
  const wgSize =
    parseWgSize(wgSection) ??
    parseWgSize(html.match(/title="(\d+er\s*WG)/i)?.[1]) ??
    parseWgSize(stripTags(html).match(/(\d+er\s*WG)/i)?.[1]);
  const propertySizeSqm = parseSqm(
    wgSection.match(/Wohnungsgröße\s*:?\s*([^<]{0,40})/i)?.[1] ??
      html.match(/Wohnungsgröße\s*:?\s*([\d.,]+\s*m(?:²|2)?)/i)?.[1],
  );

  const location = parseListingLocation(html);
  const cityCheck = classifyWgGesuchtLocation(location);

  const fromHtml = firstMatchText(
    html,
    /frei\s+ab:\s*<\/span>[\s\S]{0,500}?<span class="section_panel_value">([\s\S]*?)<\/span>/i,
  );
  const untilHtml = firstMatchText(
    html,
    /frei\s+bis:\s*<\/span>[\s\S]{0,500}?<span class="section_panel_value">([\s\S]*?)<\/span>/i,
  );
  const fromParsed = parseAvailability(fromHtml);
  const untilParsed = parseAvailability(untilHtml);

  const posterCard = html.match(/class="[^"]*\buser-name\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
  const posterName = posterCard
    ? normalizeText(stripTags(removeIconSpans(posterCard[1])).replace(/\s*Verifiziert$/i, '')) || null
    : null;
  const pageText = stripTags(html);
  const posterType = parsePosterType(pageText);

  const contactAnchors = html.match(/<a\b[^>]*href="[^"]*nachricht-senden[^"]*"[^>]*>/gi) ?? [];
  const hasContactLink = contactAnchors.length > 0;
  const contactRequiresLogin = contactAnchors.some((tag) =>
    /(?:^|\s)auth_required(?:\s|$)/.test(parseAttribute(tag, 'class') ?? ''),
  );
  const loggedInMatch = html.match(/var\s+logged_in\s*=\s*(['"])(.*?)\1/i);
  const loggedInValue = loggedInMatch ? loggedInMatch[2].trim() : '';
  const isLoggedIn = loggedInValue !== '' && loggedInValue !== '0' && loggedInValue.toLowerCase() !== 'false';

  const slugType = offerTypeFromSlug(canonicalRef?.slug ?? optionRef?.slug ?? null);
  const offerType = slugType !== 'unknown' ? slugType : offerTypeFromPageTitle(pageTitle);

  const listing: ListingPageResult = {
    listingId,
    url: canonicalUrl,
    title,
    description: parseDescription(html),
    location,
    cityCheck,
    inKarlsruheCity: cityCheck.classification === 'karlsruhe_city',
    sizeSqm,
    offerType,
    wgSize,
    propertySizeSqm,
    totalRentEur,
    rentEur,
    sideCostsEur,
    otherCostsEur,
    depositEur,
    handoverFeeEur,
    availableFrom: fromParsed.availableFrom,
    availableUntil: untilParsed.availableFrom,
    posterName,
    posterType,
    hasContactLink,
    contactRequiresLogin,
    isLoggedIn,
  };
  return { type: 'listing', listing, pageTitle };
}
