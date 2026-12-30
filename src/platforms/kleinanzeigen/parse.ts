import type {
  ListingLocation,
  ListingPageResult,
  PosterType,
  SearchCard,
  SearchPageResult,
  SellerType,
} from './types.ts';
import {
  decodeEntities,
  extractPageTitle,
  parseAttribute,
  parseGermanAmount,
  parseJsonLdBlocks,
  stripTags,
} from './text.ts';
import { tryParseListingUrl } from './url.ts';

const DEFAULT_BASE_URL = 'https://www.kleinanzeigen.de';

interface JsonLdImage {
  title?: unknown;
  name?: unknown;
  description?: unknown;
  contentUrl?: unknown;
  creditText?: unknown;
}

function jsonLdTitle(ld: JsonLdImage | null): string | null {
  if (!ld) return null;
  return asText(ld.title) ?? asText(ld.name);
}

function asText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function parseLocation(text: string): ListingLocation | null {
  const match = text.match(/\b(\d{5})\s+((?:[A-ZÄÖÜ][A-Za-zÄÖÜäöüß.-]*)(?:\s+[A-ZÄÖÜ][A-Za-zÄÖÜäöüß.-]*){0,2})/);
  if (!match) return null;
  const postcode = match[1];
  let cityText = match[2].trim();
  // "Karlsruhe Waldstadt" -> city Karlsruhe, keep the full text as label.
  const city = cityText.toLowerCase().startsWith('karlsruhe') ? 'Karlsruhe' : cityText;
  return { text: `${postcode} ${cityText}`, postcode, city };
}

/** Live search cards show only a place label (usually without postcode). */
function parseLocationLabel(label: string | null): ListingLocation | null {
  const text = (label ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  const city = text.toLowerCase().startsWith('karlsruhe') ? 'Karlsruhe' : text.split(/[\s,-]/)[0];
  return { text, postcode: null, city: city || text };
}

function parseSellerType(text: string): SellerType {
  if (/\bVon Privat\b/i.test(text)) return 'private';
  if (/\bGewerblich\b|\bGewerblicher Anbieter\b/i.test(text)) return 'commercial';
  return null;
}

function resolveKleinanzeigenUrl(href: string, baseUrl: string): string {
  const absolute = new URL(href, baseUrl).toString();
  const ref = tryParseListingUrl(absolute);
  return ref ? ref.url : absolute;
}

function extractJsonLdImage(html: string): JsonLdImage | null {
  for (const block of parseJsonLdBlocks(html)) {
    if (block && typeof block === 'object') {
      const candidate = block as JsonLdImage;
      if (typeof candidate.contentUrl === 'string' && (typeof candidate.title === 'string' || typeof candidate.name === 'string')) {
        return candidate;
      }
    }
  }
  return null;
}

export interface ParseSearchOptions {
  baseUrl?: string;
}

export function parseSearchHtml(html: string, options: ParseSearchOptions = {}): SearchPageResult {
  const baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
  const pageTitle = extractPageTitle(html);
  const cards: SearchCard[] = [];

  // Fixture markup uses <article>; the live 2026-12 search page uses
  // <li class="j-adlistitem" data-adid=...> cards. Both are supported.
  const cardRe = /<(article|li)\b([^>]*\bdata-adid="[^"]+"[^>]*)>([\s\S]*?)<\/\1>/gi;
  let article: RegExpExecArray | null;
  while ((article = cardRe.exec(html)) !== null) {
    const tag = `<${article[1]} ${article[2]}>`;
    const body = article[3];
    const adId = parseAttribute(tag, 'data-adid');
    let href = parseAttribute(tag, 'data-href');
    if (!href) {
      const anchor = body.match(/<a\b[^>]*href="([^"]*\/s-anzeige\/[^"]*)"/i);
      href = anchor ? decodeEntities(anchor[1]) : null;
    }
    if (!adId || !href) continue;

    const ld = extractJsonLdImage(body);
    const text = stripTags(body);
    const locLabelMatch = body.match(/class="[^"]*adlist--item--info--location[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
    const location = parseLocation(text) ?? parseLocationLabel(locLabelMatch ? stripTags(locLabelMatch[1]) : null);
    const sizeMatch = text.match(/(\d+(?:[.,]\d+)?)\s*m²(?:\s*·\s*(\d+)\s*Zi\.?)?/);
    const priceBlockMatch = body.match(/class="[^"]*adlist--item--price[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
    const priceSource = priceBlockMatch ? stripTags(priceBlockMatch[1]) : text;
    const priceMatch = priceSource.match(/(\d[\d.]*)\s*€/);
    const titleBlockMatch = body.match(/<strong[^>]*class="[^"]*adlist--item--boldtitle[^"]*"[^>]*>([\s\S]*?)<\/strong>/i);
    const title = asText(ld?.title) ?? asText(ld?.name)
      ?? (titleBlockMatch ? decodeEntities(stripTags(titleBlockMatch[1])).trim() || null : null);
    const descBlockMatch = body.match(/<div[^>]*class="[^"]*long-description[^"]*"[^>]*>([\s\S]*?)<\/div>/i);

    cards.push({
      adId,
      url: resolveKleinanzeigenUrl(href, baseUrl),
      title,
      shortDescription: asText(ld?.description)
        ?? (descBlockMatch ? decodeEntities(stripTags(descBlockMatch[1])).trim() || null : null),
      location,
      sizeSqm: sizeMatch ? parseGermanAmount(sizeMatch[1]) : null,
      rooms: sizeMatch && sizeMatch[2] ? Number(sizeMatch[2]) : null,
      priceText: priceMatch ? `${priceMatch[1]} €` : null,
      priceEur: priceMatch ? parseGermanAmount(priceMatch[1]) : null,
      sellerType: parseSellerType(text),
      imageUrl: asText(ld?.contentUrl),
    });
  }

  let nextPageUrl: string | null = null;
  const nextMatch = html.match(/href="([^"]*\/seite:\d+\/[^"]*)"/i);
  if (nextMatch) {
    nextPageUrl = new URL(decodeEntities(nextMatch[1]), baseUrl).toString();
  }

  return { pageTitle, cards, nextPageUrl };
}

function parseEuroField(description: string, labels: string[]): number | null {
  for (const label of labels) {
    const match = description.match(new RegExp(`${label}\\s*:?\\s*([\\d.,]+)\\s*€`, 'i'));
    if (match) {
      const value = parseGermanAmount(match[1]);
      if (value !== null) return value;
    }
  }
  return null;
}

function parseAvailableFrom(description: string): string | null {
  const sofort = description.match(/Einzug\s*:?\s*(?:ab\s+)?sofort/i);
  if (sofort) return 'sofort';
  const date = description.match(/(?:Einzug|Verfügbar|frei)\s*:?\s*(?:ab\s+)?(\d{1,2}\.\d{1,2}\.\d{4})/i)
    ?? description.match(/\bab\s+(\d{1,2}\.\d{1,2}\.\d{4})/i);
  return date ? date[1] : null;
}

function parsePosterType(value: string | null): PosterType {
  const normalized = (value ?? '').toLowerCase();
  if (normalized === 'private') return 'private';
  if (normalized === 'trade' || normalized === 'commercial' || normalized === 'gewerblich') return 'commercial';
  return 'unknown';
}

function parseListingLocation(pageTitle: string | null): ListingLocation | null {
  if (!pageTitle) return null;
  // Title pattern: "<ad title> in <state> - <city> | kleinanzeigen.de".
  // The ad title can itself contain " in ", so take the last match before the suffix.
  const match = pageTitle.match(/^.*\sin\s+([^|]+?)\s*\|\s*kleinanzeigen\.de\s*$/i);
  if (!match) return null;
  const parts = match[1].split(' - ').map((part) => part.trim()).filter(Boolean);
  const city = parts.length > 0 ? parts[parts.length - 1] : null;
  if (!city) return null;
  return { text: match[1].trim(), postcode: null, city };
}

export function parseListingHtml(html: string): ListingPageResult {
  const pageTitle = extractPageTitle(html);

  let mainLd: JsonLdImage | null = null;
  for (const block of parseJsonLdBlocks(html)) {
    if (block && typeof block === 'object') {
      const candidate = block as JsonLdImage;
      if (candidate.creditText === 'Kleinanzeigen' && typeof candidate.contentUrl === 'string' && typeof candidate.description === 'string') {
        mainLd = candidate;
        break;
      }
    }
  }

  const formStart = html.search(/<form[^>]*id="viewad-contact-modal-form"/i);
  const formHtml = formStart >= 0 ? html.slice(formStart) : '';
  const formInput = (name: string): string | null => {
    const match = formHtml.match(new RegExp(`<input[^>]*\\bname="${name}"[^>]*>`, 'i'));
    if (!match) return null;
    return parseAttribute(match[0], 'value');
  };

  const description = asText(mainLd?.description);
  const usercardMatch = html.match(/<div class="usercard--info">[\s\S]*?<h2[^>]*>([\s\S]*?)<\/h2>/i);
  const posterName = usercardMatch ? decodeEntities(usercardMatch[1].replace(/\s+/g, ' ').trim()) || null : null;

  const titleAndDescriptionText = `${pageTitle ?? ''} ${description ?? ''}`;
  const sizeMatch = titleAndDescriptionText.match(/(\d+(?:[.,]\d+)?)\s*m²/);
  const priceMatch = description ? description.match(/(?:Warmmiete|Miete|Preis)\s*:?\s*([\d.,]+)\s*€/i) : null;

  const adTypeRaw = formInput('adType');

  return {
    adId: formInput('adId'),
    adType: parsePosterType(adTypeRaw),
    title: asText(mainLd?.title),
    description,
    posterName,
    location: parseListingLocation(pageTitle),
    sizeSqm: sizeMatch ? parseGermanAmount(sizeMatch[1]) : null,
    rooms: null,
    priceText: priceMatch ? `${priceMatch[1]} €` : null,
    priceEur: priceMatch ? parseGermanAmount(priceMatch[1]) : null,
    coldRentEur: description ? parseEuroField(description, ['Kaltmiete']) : null,
    operatingCostsEur: description ? parseEuroField(description, ['Nebenkosten', 'Betriebskosten', 'kalte Nebenkosten']) : null,
    heatingCostsEur: description ? parseEuroField(description, ['Heizkosten']) : null,
    warmRentEur: description ? parseEuroField(description, ['Warmmiete']) : null,
    depositEur: description ? parseEuroField(description, ['Kaution']) : null,
    availableFrom: description ? parseAvailableFrom(description) : null,
    isLoggedIn: /\bisLoggedIn\s*:\s*true\b/.test(html),
    hasLoginGate: /id="viewad-contact-button-login"/i.test(html),
    hasContactForm:
      /id="viewad-contact-modal-form"/i.test(html) || /id="viewad-contact-button"/i.test(html),
    hasCsrfMeta: /<meta[^>]*name="_csrf"[^>]*>/i.test(html),
  };
}
