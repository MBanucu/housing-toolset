import { extractPageTitle } from '../../shared/html.ts';
import { detectHumanCheck, isHumanCheckUrl } from './human-check.ts';
import { parseListingHtml, parseSearchHtml } from './parse.ts';
import { isAllowedWgGesuchtPageUrl } from './url.ts';
import type {
  FetchHtmlResult,
  ListingReadResult,
  SearchReadResult,
} from './types.ts';

export class WgGesuchtFetchError extends Error {
  code: string;
  status: number | null;

  constructor(code: string, message: string, status: number | null = null) {
    super(message);
    this.name = 'WgGesuchtFetchError';
    this.code = code;
    this.status = status;
  }
}

export interface FetchResponseLike {
  status: number;
  ok: boolean;
  url: string;
  headers?: { get(name: string): string | null } | null;
  text(): Promise<string>;
}

export interface FetchInitLike {
  method?: string;
  redirect?: 'follow' | 'manual' | 'error';
  headers?: Record<string, string>;
  credentials?: string;
  signal?: AbortSignal;
}

export type FetchLike = (url: string, init?: FetchInitLike) => Promise<FetchResponseLike>;

export interface FetchOptions {
  /** Injected fetch for tests. Defaults to the runtime fetch. */
  fetchImpl?: FetchLike;
  /** Optional per-request timeout in milliseconds. */
  timeoutMs?: number;
}

function defaultFetch(): FetchLike {
  const impl = (globalThis as any).fetch;
  if (typeof impl !== 'function') {
    throw new WgGesuchtFetchError('fetch_unavailable', 'no fetch implementation is available');
  }
  return impl.bind(globalThis) as FetchLike;
}

/**
 * Read-only GET of a public WG-Gesucht listing or search page.
 *
 * - Only public listing/search URLs on wg-gesucht.de are allowed.
 * - Requests are GET without cookies, credentials or auth headers.
 * - The request is never retried.
 * - A cuba.html human check is returned as human_check_required, never solved.
 */
export async function fetchWgGesuchtPage(
  url: string,
  options: FetchOptions = {},
): Promise<FetchHtmlResult> {
  if (typeof url !== 'string' || url.trim() === '') {
    throw new WgGesuchtFetchError('validation_error', 'a WG-Gesucht page URL is required');
  }
  if (isHumanCheckUrl(url)) {
    const challenge = detectHumanCheck({ url });
    if (challenge.type === 'human_check_required') return { ...challenge, blockedUrl: url };
  }
  if (!isAllowedWgGesuchtPageUrl(url)) {
    throw new WgGesuchtFetchError(
      'validation_error',
      `URL is not an allowed public WG-Gesucht listing or search page: ${url}`,
    );
  }

  const fetchImpl = options.fetchImpl ?? defaultFetch();
  const timeoutMs = options.timeoutMs ?? 20000;
  const init: FetchInitLike = {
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

  let response: FetchResponseLike;
  try {
    response = await fetchImpl(url, init);
  } catch (error: any) {
    throw new WgGesuchtFetchError(
      'network_error',
      `WG-Gesucht request failed: ${String(error?.message ?? error)}`,
    );
  }

  const finalUrl = typeof response.url === 'string' && response.url !== '' ? response.url : url;
  let html: string;
  try {
    html = await response.text();
  } catch (error: any) {
    throw new WgGesuchtFetchError(
      'network_error',
      `WG-Gesucht response could not be read: ${String(error?.message ?? error)}`,
      response.status ?? null,
    );
  }

  const pageTitle = extractPageTitle(html);
  const challenge = detectHumanCheck({ url: finalUrl, title: pageTitle, html });
  if (challenge.type === 'human_check_required') {
    return { ...challenge, blockedUrl: finalUrl };
  }
  if (finalUrl !== url && !isAllowedWgGesuchtPageUrl(finalUrl)) {
    throw new WgGesuchtFetchError(
      'unexpected_redirect',
      `WG-Gesucht redirected to a URL that is not an allowed public page: ${finalUrl}`,
      response.status ?? null,
    );
  }

  if (!response.ok || response.status < 200 || response.status >= 300) {
    throw new WgGesuchtFetchError(
      'http_error',
      `WG-Gesucht returned HTTP ${response.status}`,
      response.status ?? null,
    );
  }
  const contentType = response.headers?.get?.('content-type');
  if (contentType && !/text\/html/i.test(contentType)) {
    throw new WgGesuchtFetchError(
      'unexpected_content',
      `WG-Gesucht returned unexpected content type: ${contentType}`,
      response.status,
    );
  }
  if (html.trim() === '') {
    throw new WgGesuchtFetchError(
      'unexpected_content',
      'WG-Gesucht returned an empty page',
      response.status,
    );
  }

  return { type: 'html', url: finalUrl, html, pageTitle };
}

export async function fetchListingPage(
  url: string,
  options: FetchOptions = {},
): Promise<ListingReadResult> {
  const fetched = await fetchWgGesuchtPage(url, options);
  if (fetched.type === 'human_check_required') return fetched;
  return parseListingHtml(fetched.html, { url: fetched.url });
}

export async function fetchSearchPage(
  url: string,
  options: FetchOptions = {},
): Promise<SearchReadResult> {
  const fetched = await fetchWgGesuchtPage(url, options);
  if (fetched.type === 'human_check_required') return fetched;
  return parseSearchHtml(fetched.html, { url: fetched.url, baseUrl: fetched.url });
}
