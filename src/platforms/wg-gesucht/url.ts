export class WgGesuchtUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WgGesuchtUrlError';
  }
}

const ALLOWED_HOSTS = new Set(['wg-gesucht.de', 'www.wg-gesucht.de', 'm.wg-gesucht.de']);

// Listing URL: /wg-zimmer-in-Karlsruhe-Weststadt.14491385.html or the short
// form /14491385.html (linked from the print view).
const LISTING_PATH = /^\/(?:([A-Za-z0-9][A-Za-z0-9-]*)\.)?(\d{5,})\.html$/;

// Search result/list URL: /wg-zimmer-in-Karlsruhe.68.0.1.0.html and similar.
const SEARCH_PATH = /^\/[A-Za-z0-9-]+-in-[A-Za-z0-9-]+(?:-[A-Za-z0-9-]+)*\.\d+\.\d+\.\d+\.\d+\.html$/;

// Paths that robots.txt disallows or that require a session. The read-only
// adapter never fetches these.
const DISALLOWED_PREFIXES = [
  '/angebot-bearbeiten.html',
  '/gesuch-bearbeiten.html',
  '/eintrag-loeschen.html',
  '/nachricht-senden.html',
  '/nachricht-senden/',
  '/qs.php',
  '/qs.html',
  '/userdata.php',
  '/api/',
  '/security-information.html',
  '/agb.html',
  '/nachrichten.html',
  '/my-profile.html',
  '/login',
];

export interface ListingRef {
  url: string;
  listingId: string;
  slug: string | null;
}

export function isWgGesuchtHost(host: string): boolean {
  return ALLOWED_HOSTS.has(host.toLowerCase());
}

export function isHumanCheckUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl) return false;
  const value = String(rawUrl);
  try {
    const parsed = new URL(value);
    const path = parsed.pathname.toLowerCase();
    return path === '/cuba.html' || path.includes('/cuba.html');
  } catch {
    return /(^|\/)cuba\.html(?:[?#]|$)/i.test(value);
  }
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
  if (!isWgGesuchtHost(parsed.hostname)) return null;
  if (isHumanCheckUrl(parsed.toString())) return null;
  const match = parsed.pathname.match(LISTING_PATH);
  if (!match) return null;
  const [, slug, listingId] = match;
  if (slug && !/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(slug)) return null;
  const path = slug ? `/${slug}.${listingId}.html` : `/${listingId}.html`;
  return {
    url: `https://www.wg-gesucht.de${path}`,
    listingId,
    slug: slug ?? null,
  };
}

export function parseListingUrl(input: string): ListingRef {
  const ref = tryParseListingUrl(input);
  if (!ref) {
    throw new WgGesuchtUrlError(`Not a supported WG-Gesucht listing URL: ${input}`);
  }
  return ref;
}

export function canonicalizeListingUrl(input: string): string {
  return parseListingUrl(input).url;
}

export function extractListingId(input: string): string | null {
  const ref = tryParseListingUrl(input);
  if (ref) return ref.listingId;
  const match = input.match(/(?:^|\/)([A-Za-z0-9-]+)?\.?(\d{5,})\.html(?:[?#].*)?$/);
  return match ? match[2] : null;
}

export function isWgGesuchtSearchUrl(input: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  if (parsed.username !== '' || parsed.password !== '') return false;
  if (!isWgGesuchtHost(parsed.hostname)) return false;
  if (isHumanCheckUrl(parsed.toString())) return false;
  return SEARCH_PATH.test(parsed.pathname);
}

export function isAllowedWgGesuchtPageUrl(input: string): boolean {
  if (typeof input !== 'string' || input.trim() === '') return false;
  if (isHumanCheckUrl(input)) return false;
  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username !== '' || parsed.password !== '') return false;
  if (!isWgGesuchtHost(parsed.hostname)) return false;
  const path = parsed.pathname.toLowerCase();
  for (const prefix of DISALLOWED_PREFIXES) {
    if (path === prefix || path.startsWith(prefix)) return false;
  }
  if (tryParseListingUrl(parsed.toString())) return true;
  return SEARCH_PATH.test(parsed.pathname) && !path.startsWith('/api/');
}

