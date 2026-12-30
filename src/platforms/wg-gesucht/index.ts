export type {
  FetchHtmlResult,
  HumanCheckDetection,
  HumanCheckRequired,
  ListingPageResult,
  ListingReadResult,
  OfferType,
  PosterType,
  SearchCard,
  SearchPageResult,
  SearchReadResult,
  WgGesuchtLocation,
  WorkerErrorResult,
  WorkerHumanCheckResult,
  WorkerPageResult,
  WorkerReadResult,
  WorkerReleaseResult,
} from './types.ts';

export {
  WgGesuchtUrlError,
  canonicalizeListingUrl,
  extractListingId,
  isAllowedWgGesuchtPageUrl,
  isHumanCheckUrl,
  isWgGesuchtHost,
  isWgGesuchtSearchUrl,
  parseListingUrl,
  tryParseListingUrl,
} from './url.ts';
export type { ListingRef } from './url.ts';

export {
  HUMAN_CHECK_MESSAGE,
  HUMAN_CHECK_TEXTS,
  HUMAN_CHECK_URL_PATTERNS,
  containsHumanCheckText,
  detectHumanCheck,
} from './human-check.ts';
export type { HumanCheckInput } from './human-check.ts';

export { classifyWgGesuchtLocation, isKarlsruheLocation } from './location.ts';

export { WgGesuchtParseError, parseListingHtml, parseSearchHtml } from './parse.ts';
export type { ParseWgGesuchtOptions } from './parse.ts';

export { WgGesuchtFetchError, fetchListingPage, fetchSearchPage, fetchWgGesuchtPage } from './http.ts';
export type { FetchInitLike, FetchLike, FetchOptions, FetchResponseLike } from './http.ts';

export {
  readViaBrowserWorker,
  releaseViaBrowserWorker,
  resumeViaBrowserWorker,
} from './worker.ts';
export type { WorkerAdapterOptions } from './worker.ts';
