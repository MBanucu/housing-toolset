export type KarlsruheCityClassification = 'karlsruhe_city' | 'outside' | 'unknown';

export interface CityCheck {
  classification: KarlsruheCityClassification;
  postcode: string | null;
  city: string | null;
  reason: string;
}

export interface CityCheckInput {
  text?: string | null;
  postcode?: string | null;
  city?: string | null;
}

// Places outside the city of Karlsruhe (Landkreis Karlsruhe and neighbours).
// Jobcenter Stadt Karlsruhe is not responsible for these.
const OUTSIDE_PLACES = [
  'pfinztal',
  'ettlingen',
  'rheinstetten',
  'stutensee',
  'linkenheim-hochstetten',
  'eggenstein-leopoldshafen',
  'karlsbad',
  'waldbronn',
  'remchingen',
  'durmersheim',
  'murg',
  'weingarten',
  'rastatt',
  'bruchsal',
  'forchheim',
  'königsbach-stein',
  'neulingen',
  'graben-neudorf',
  'oberhausen-rheinhausen',
  'philippsburg',
  'dettenheim',
  'bad schönborn',
  'mühlacker',
  'rheinzabern',
];

// Districts and common short names of the city of Karlsruhe.
const KARLSRUHE_DISTRICTS = [
  'innenstadt',
  'weststadt',
  'oststadt',
  'südstadt',
  'südweststadt',
  'nordstadt',
  'nordweststadt',
  'mühlburg',
  'durlach',
  'knielingen',
  'neureut',
  'stupferich',
  'hohenwettersbach',
  'palmbach',
  'wolfartsweier',
  'rintheim',
  'rüppurr',
  'grünwinkel',
  'oberreut',
  'daxlanden',
  'hagsfeld',
  'waldstadt',
  'gartenstadt',
  'weiherfeld-dammerstock',
  'beiertheim-bulach',
  'entenfang',
  // Common ASCII transliterations used by some listings.
  'suedstadt',
  'suedweststadt',
  'suedoststadt',
];

// Postcode range of the city of Karlsruhe (76131-76229).
export function isKarlsruheCityPostcode(postcode: string): boolean {
  if (!/^\d{5}$/.test(postcode)) return false;
  const value = Number(postcode);
  return value >= 76131 && value <= 76229;
}

function normalize(input: string): string {
  return input.toLowerCase().replace(/\u00ad/g, '').replace(/\s+/g, ' ').trim();
}

function containsWord(haystack: string, needle: string): boolean {
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-zäöüß])${escaped}($|[^a-zäöüß])`).test(haystack);
}

export function isKarlsruheDistrict(name: string | null | undefined): boolean {
  const normalized = normalize(name ?? '');
  if (normalized === '') return false;
  if (normalized === 'karlsruhe') return true;
  return KARLSRUHE_DISTRICTS.some((district) => containsWord(normalized, district));
}

export function classifyKarlsruheLocation(input: string | CityCheckInput): CityCheck {
  const raw: CityCheckInput = typeof input === 'string' ? { text: input } : input;
  const text = normalize(raw.text ?? '');
  const cityPart = normalize(raw.city ?? '');
  const postcode = (raw.postcode && /^\d{5}$/.test(raw.postcode) ? raw.postcode : null) ?? (text.match(/\b(\d{5})\b/) ?? [])[1] ?? null;
  const combined = `${text} ${cityPart}`.trim();

  if (combined === '') {
    return { classification: 'unknown', postcode, city: null, reason: 'empty' };
  }
  if (/landkreis\s+karlsruhe|\blk\s+karlsruhe\b/.test(combined)) {
    return { classification: 'outside', postcode, city: null, reason: 'landkreis_karlsruhe' };
  }
  for (const place of OUTSIDE_PLACES) {
    if (containsWord(combined, place)) {
      return { classification: 'outside', postcode, city: null, reason: `other_town:${place}` };
    }
  }
  if (postcode && !isKarlsruheCityPostcode(postcode)) {
    return { classification: 'outside', postcode, city: null, reason: 'postcode_outside_city' };
  }
  if (containsWord(combined, 'karlsruhe')) {
    return { classification: 'karlsruhe_city', postcode, city: 'Karlsruhe', reason: 'city_name' };
  }
  for (const district of KARLSRUHE_DISTRICTS) {
    if (containsWord(combined, district)) {
      return { classification: 'karlsruhe_city', postcode, city: 'Karlsruhe', reason: `district:${district}` };
    }
  }
  return {
    classification: 'unknown',
    postcode,
    city: null,
    reason: postcode ? 'postcode_only' : 'no_city_evidence',
  };
}

export function isCityOfKarlsruhe(input: string | CityCheckInput): boolean {
  return classifyKarlsruheLocation(input).classification === 'karlsruhe_city';
}
