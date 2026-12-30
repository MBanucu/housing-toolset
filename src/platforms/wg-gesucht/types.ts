import type { CityCheck } from '../../shared/location.ts';

export type OfferType = 'wg_room' | 'one_room_apartment' | 'apartment' | 'house' | 'unknown';

export type PosterType = 'private' | 'commercial' | 'unknown';

export interface WgGesuchtLocation {
  /** Normalised location text, for example "76135 Karlsruhe Weststadt". */
  text: string | null;
  street: string | null;
  postcode: string | null;
  city: string | null;
  district: string | null;
}

export interface SearchCard {
  listingId: string;
  /** Canonical listing URL on www.wg-gesucht.de. */
  url: string;
  title: string | null;
  offerType: OfferType;
  wgSize: number | null;
  priceText: string | null;
  /** Monthly rent shown on the card (WG-Gesucht shows the total/warm rent). */
  rentEur: number | null;
  sizeSqm: number | null;
  location: WgGesuchtLocation | null;
  cityCheck: CityCheck;
  inKarlsruheCity: boolean;
  availableFrom: string | null;
  availableUntil: string | null;
  advertiserName: string | null;
  advertiserVerified: boolean;
  posterType: PosterType;
}

export interface SearchPageResult {
  pageTitle: string | null;
  cards: SearchCard[];
  nextPageUrl: string | null;
}

export interface ListingPageResult {
  listingId: string;
  /** Canonical listing URL, or the supplied page URL when it is valid. */
  url: string | null;
  title: string | null;
  description: string | null;
  location: WgGesuchtLocation | null;
  cityCheck: CityCheck;
  inKarlsruheCity: boolean;
  sizeSqm: number | null;
  offerType: OfferType;
  wgSize: number | null;
  propertySizeSqm: number | null;
  /** Gesamtmiete shown on the listing page. */
  totalRentEur: number | null;
  /** Miete / cold component when the page shows it. */
  rentEur: number | null;
  sideCostsEur: number | null;
  otherCostsEur: number | null;
  depositEur: number | null;
  handoverFeeEur: number | null;
  availableFrom: string | null;
  availableUntil: string | null;
  posterName: string | null;
  posterType: PosterType;
  hasContactLink: boolean;
  contactRequiresLogin: boolean;
  isLoggedIn: boolean;
}

export interface HumanCheckRequired {
  type: 'human_check_required';
  blockedUrl: string | null;
  pageTitle: string | null;
  markers: string[];
  message: string;
}

export type HumanCheckDetection = HumanCheckRequired | { type: 'ok' };

export type SearchReadResult =
  | { type: 'search'; page: SearchPageResult }
  | HumanCheckRequired;

export type ListingReadResult =
  | { type: 'listing'; listing: ListingPageResult; pageTitle: string | null }
  | HumanCheckRequired;

export type FetchHtmlResult =
  | { type: 'html'; url: string; html: string; pageTitle: string | null }
  | HumanCheckRequired;

export type WorkerPageResult = {
  type: 'page';
  agent: string;
  tabId: string | null;
  url: string;
  title: string | null;
  text: string;
};

export type WorkerHumanCheckResult = HumanCheckRequired & {
  agent: string;
  tabId: string | null;
};

export type WorkerErrorResult = {
  type: 'error';
  code: string;
  message: string;
  details?: Record<string, unknown>;
};

export type WorkerReadResult = WorkerPageResult | WorkerHumanCheckResult | WorkerErrorResult;

export type WorkerReleaseResult =
  | { type: 'released'; released: boolean; agent: string | null; tabId: string | null; url: string | null }
  | WorkerErrorResult;
