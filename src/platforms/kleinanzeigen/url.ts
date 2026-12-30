export class KleinanzeigenUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KleinanzeigenUrlError';
  }
}

const ALLOWED_HOSTS = new Set(['kleinanzeigen.de', 'www.kleinanzeigen.de', 'm.kleinanzeigen.de']);

const LISTING_PATH = /^\/s-anzeige\/([^/]+)\/(\d+)-(\d+)(?:-(\d+))?\/?$/;

export interface ListingRef {
  url: string;
  adId: string;
  slug: string;
  categoryId: string | null;
  locationId: string | null;
}

export function isKleinanzeigenHost(host: string): boolean {
  return ALLOWED_HOSTS.has(host.toLowerCase());
}

export function tryParseListingUrl(input: string): ListingRef | null {
  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  if (!isKleinanzeigenHost(parsed.hostname)) return null;
  const match = parsed.pathname.match(LISTING_PATH);
  if (!match) return null;
  const [, slug, adId, categoryId, locationId] = match;
  const suffix = locationId ? `${adId}-${categoryId}-${locationId}` : `${adId}-${categoryId}`;
  return {
    url: `https://www.kleinanzeigen.de/s-anzeige/${slug}/${suffix}`,
    adId,
    slug,
    categoryId,
    locationId: locationId ?? null,
  };
}

export function parseListingUrl(input: string): ListingRef {
  const ref = tryParseListingUrl(input);
  if (!ref) {
    throw new KleinanzeigenUrlError(`Not a supported Kleinanzeigen listing URL: ${input}`);
  }
  return ref;
}

export function canonicalizeListingUrl(input: string): string {
  return parseListingUrl(input).url;
}

export function extractAdId(input: string): string | null {
  const ref = tryParseListingUrl(input);
  if (ref) return ref.adId;
  const match = input.match(/(\d{6,})-\d{2,4}(?:-\d+)?(?:\/)?(?:[?#].*)?$/);
  return match ? match[1] : null;
}
