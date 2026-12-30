export type SellerType = 'private' | 'commercial' | null;

export type PosterType = 'private' | 'commercial' | 'unknown';

export interface ListingLocation {
  text: string | null;
  postcode: string | null;
  city: string | null;
}

export interface SearchCard {
  adId: string;
  url: string;
  title: string | null;
  shortDescription: string | null;
  location: ListingLocation | null;
  sizeSqm: number | null;
  rooms: number | null;
  priceText: string | null;
  priceEur: number | null;
  sellerType: SellerType;
  imageUrl: string | null;
}

export interface SearchPageResult {
  pageTitle: string | null;
  cards: SearchCard[];
  nextPageUrl: string | null;
}

export interface ListingPageResult {
  adId: string | null;
  adType: PosterType;
  title: string | null;
  description: string | null;
  posterName: string | null;
  location: ListingLocation | null;
  sizeSqm: number | null;
  rooms: number | null;
  priceText: string | null;
  priceEur: number | null;
  coldRentEur: number | null;
  operatingCostsEur: number | null;
  heatingCostsEur: number | null;
  warmRentEur: number | null;
  depositEur: number | null;
  availableFrom: string | null;
  isLoggedIn: boolean;
  hasLoginGate: boolean;
  hasContactForm: boolean;
  hasCsrfMeta: boolean;
}
