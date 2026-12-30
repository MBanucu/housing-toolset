import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  HUMAN_CHECK_TEXTS,
  HUMAN_CHECK_URL_PATTERNS,
  WgGesuchtFetchError,
  WgGesuchtParseError,
  WgGesuchtUrlError,
  canonicalizeListingUrl,
  classifyWgGesuchtLocation,
  containsHumanCheckText,
  detectHumanCheck,
  extractListingId,
  fetchListingPage,
  fetchSearchPage,
  fetchWgGesuchtPage,
  isAllowedWgGesuchtPageUrl,
  isHumanCheckUrl,
  isWgGesuchtHost,
  parseListingHtml,
  parseListingUrl,
  parseSearchHtml,
  readViaBrowserWorker,
  releaseViaBrowserWorker,
  resumeViaBrowserWorker,
  tryParseListingUrl,
} from '../../src/platforms/wg-gesucht/index.ts';
import type { FetchLike, FetchResponseLike } from '../../src/platforms/wg-gesucht/index.ts';
import {
  cleanupSandbox,
  makeSandbox,
  readFakeState,
  readLog,
  readWorkerState,
  startWorker,
  stopWorkerProc,
} from '../browser/helpers.ts';

const searchHtml = readFileSync(new URL('../../fixtures/wg-gesucht/search-karlsruhe.html', import.meta.url), 'utf8');
const listingHtml = readFileSync(new URL('../../fixtures/wg-gesucht/listing-weststadt.html', import.meta.url), 'utf8');
const cubaHtml = readFileSync(new URL('../../fixtures/wg-gesucht/cuba.html', import.meta.url), 'utf8');

const LISTING_URL = 'https://www.wg-gesucht.de/wg-zimmer-in-Karlsruhe-Weststadt.14491385.html';
const SEARCH_URL = 'https://www.wg-gesucht.de/wg-zimmer-in-Karlsruhe.68.0.1.0.html';
const CHALLENGE_URL = 'https://www.wg-gesucht.de/cuba.html?page=/wg-zimmer-in-Karlsruhe-Weststadt.14491385.html';
const CHALLENGE_TITLE = 'Bitte bestätigen Sie, dass Sie ein Mensch sind';

function response(
  body: string,
  init: { status?: number; url?: string; contentType?: string | null } = {},
): FetchResponseLike {
  const status = init.status ?? 200;
  const contentType = init.contentType === undefined ? 'text/html; charset=UTF-8' : init.contentType;
  return {
    status,
    ok: status >= 200 && status < 300,
    url: init.url ?? LISTING_URL,
    headers: {
      get(name: string) {
        return name.toLowerCase() === 'content-type' ? contentType : null;
      },
    },
    text: async () => body,
  };
}

function recordingFetch(responder: (url: string, init: any) => FetchResponseLike): {
  fetchImpl: FetchLike;
  calls: { url: string; init: any }[];
} {
  const calls: { url: string; init: any }[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return responder(url, init);
  };
  return { fetchImpl, calls };
}

function syntheticListing(input: {
  listingId: string;
  slug?: string;
  address?: string;
  posterCard?: string;
  extra?: string;
}): string {
  const slug = input.slug ?? `wg-zimmer-in-Karlsruhe-Weststadt.${input.listingId}`;
  const canonical = `https://www.wg-gesucht.de/${slug}.html`;
  return `<!doctype html>
<html lang="de">
<head>
  <title>Test listing - Wohngemeinschaften Karlsruhe</title>
  <link rel="canonical" href="${canonical}"/>
</head>
<body>
  <h1 class="detailed-view-title"></h1>
  <div id="basic_ad_details"><b>Anzeigennummer:</b> ${input.listingId}</div>
  ${input.address ? `<div class="panel"><h2 class="section_panel_title">Adresse</h2><span class="section_panel_detail">${input.address}</span></div>` : ''}
  ${input.posterCard ?? ''}
  ${input.extra ?? ''}
</body>
</html>`;
}

test('search fixture parses 20 cards with id, URL, rent, size, location, dates and advertiser', () => {
  const result = parseSearchHtml(searchHtml, { url: SEARCH_URL });
  assert.equal(result.type, 'search');
  if (result.type !== 'search') return;
  const page = result.page;
  assert.equal(page.pageTitle, 'WG-Zimmer mieten in Karlsruhe - Neue WG-Angebote & Mitbewohner entdecken');
  assert.equal(page.cards.length, 20);
  assert.equal(page.nextPageUrl, null);

  const waldstadt = page.cards.find((card) => card.listingId === '9590350');
  assert.ok(waldstadt, 'expected Waldstadt card');
  assert.equal(waldstadt.url, 'https://www.wg-gesucht.de/wg-zimmer-in-Karlsruhe-Waldstadt.9590350.html');
  assert.equal(waldstadt.title, 'großes möbliertes Studentenzimmer II');
  assert.equal(waldstadt.offerType, 'wg_room');
  assert.equal(waldstadt.wgSize, 3);
  assert.equal(waldstadt.priceText, '520 €');
  assert.equal(waldstadt.rentEur, 520);
  assert.equal(waldstadt.sizeSqm, 20);
  assert.deepEqual(waldstadt.location, {
    text: 'Karlsruhe Waldstadt Breslauer Str.',
    street: 'Breslauer Str.',
    postcode: null,
    city: 'Karlsruhe',
    district: 'Waldstadt',
  });
  assert.equal(waldstadt.cityCheck.classification, 'karlsruhe_city');
  assert.equal(waldstadt.inKarlsruheCity, true);
  assert.equal(waldstadt.availableFrom, '16.01.2027');
  assert.equal(waldstadt.availableUntil, null);
  assert.equal(waldstadt.advertiserName, 'Alexander');
  assert.equal(waldstadt.advertiserVerified, false);
  assert.equal(waldstadt.posterType, 'private');

  const rangeCard = page.cards.find((card) => card.listingId === '14498186');
  assert.ok(rangeCard, 'expected Innenstadt-Ost card');
  assert.equal(rangeCard.availableFrom, '01.02.2027');
  assert.equal(rangeCard.availableUntil, '30.06.2027');
  assert.equal(rangeCard.cityCheck.classification, 'karlsruhe_city');

  const verifiedCard = page.cards.find((card) => card.listingId === '14340457');
  assert.ok(verifiedCard, 'expected Rintheim commercial card');
  assert.equal(verifiedCard.advertiserName, 'Dering Immo');
  assert.equal(verifiedCard.advertiserVerified, true);

  // 19 of the 20 cards are in Karlsruhe city; the first one (rheinzabern) is not.
  assert.equal(page.cards.filter((card) => card.inKarlsruheCity).length, 19);
  const rheinzabern = page.cards.find((card) => card.listingId === '14228911');
  assert.ok(rheinzabern, 'expected rheinzabern card');
  assert.equal(rheinzabern.inKarlsruheCity, false);
  assert.equal(rheinzabern.cityCheck.classification, 'outside');
});

test('listing fixture parses id, canonical URL, title, location, rent components, deposit, availability, type and description', () => {
  const result = parseListingHtml(listingHtml, { url: LISTING_URL });
  assert.equal(result.type, 'listing');
  if (result.type !== 'listing') return;
  const listing = result.listing;
  assert.equal(result.pageTitle, '12 m2 – Helles WG-Zimmer in der Weststadt | 3er-WG im Neustart | 350 € - Wohngemeinschaften Karlsruhe-Weststadt');
  assert.equal(listing.listingId, '14491385');
  assert.equal(listing.url, LISTING_URL);
  assert.equal(listing.title, '12 m2 – Helles WG-Zimmer in der Weststadt | 3er-WG im Neustart | 350 €');
  assert.deepEqual(listing.location, {
    text: 'Moningerstr. 15 76135 Karlsruhe Weststadt',
    street: 'Moningerstr. 15',
    postcode: '76135',
    city: 'Karlsruhe',
    district: 'Weststadt',
  });
  assert.equal(listing.cityCheck.classification, 'karlsruhe_city');
  assert.equal(listing.inKarlsruheCity, true);
  assert.equal(listing.sizeSqm, 12);
  assert.equal(listing.offerType, 'wg_room');
  assert.equal(listing.wgSize, 3);
  assert.equal(listing.propertySizeSqm, 84);
  assert.equal(listing.totalRentEur, 365);
  assert.equal(listing.rentEur, 365);
  assert.equal(listing.sideCostsEur, 0);
  assert.equal(listing.otherCostsEur, 0);
  assert.equal(listing.depositEur, 0);
  assert.equal(listing.handoverFeeEur, 60);
  assert.equal(listing.availableFrom, '01.02.2027');
  assert.equal(listing.availableUntil, null);
  assert.equal(listing.posterType, 'private');
  assert.equal(listing.posterName, null);
  assert.match(listing.description ?? '', /Dein zukünftiges Zimmer ist 12 m2 groß/);
  assert.match(listing.description ?? '', /Bis dann Jonas$/);
  assert.match(listing.description ?? '', /Moningerstraße/);
  assert.equal(listing.isLoggedIn, false);
  assert.equal(listing.hasContactLink, true);
  assert.equal(listing.contactRequiresLogin, true);
});

test('listing parser reads a visible poster name and computes total rent when the key fact is absent', () => {
  const html = syntheticListing({
    listingId: '12345678',
    address: '76185 Karlsruhe<br/>',
    posterCard:
      '<div class="card-subtitle user-name">Anna M. <span class="material-symbols-outlined check_circle">check_circle</span><span>Verifiziert</span></div>',
    extra:
      '<div class="panel"><h2 class="section_panel_title">Kosten</h2><span class="section_panel_detail">Miete:</span><span class="section_panel_value">300€</span><span class="section_panel_detail">Nebenkosten:</span><span class="section_panel_value">50€</span><span class="section_panel_detail">Sonstige Kosten:</span><span class="section_panel_value">20€</span><span class="section_panel_detail">Kaution:</span><span class="section_panel_value">600€</span><span class="section_panel_detail">Ablösevereinbarung:</span><span class="section_panel_value">0€</span></div>',
  });
  const result = parseListingHtml(html);
  assert.equal(result.type, 'listing');
  if (result.type !== 'listing') return;
  assert.equal(result.listing.posterName, 'Anna M.');
  assert.equal(result.listing.rentEur, 300);
  assert.equal(result.listing.sideCostsEur, 50);
  assert.equal(result.listing.otherCostsEur, 20);
  assert.equal(result.listing.depositEur, 600);
  assert.equal(result.listing.handoverFeeEur, 0);
  assert.equal(result.listing.totalRentEur, 370);
  assert.equal(result.listing.cityCheck.classification, 'karlsruhe_city');
});

test('next-page link is extracted from a rel=next or pagination anchor', () => {
  const withRelNext = searchHtml.replace(
    '</main>',
    '<a rel="next" href="/wg-zimmer-in-Karlsruhe.68.0.2.0.html">Weiter</a></main>',
  );
  const parsed = parseSearchHtml(withRelNext);
  assert.equal(parsed.type, 'search');
  if (parsed.type !== 'search') return;
  assert.equal(parsed.page.nextPageUrl, 'https://www.wg-gesucht.de/wg-zimmer-in-Karlsruhe.68.0.2.0.html');

  const withNextClass = searchHtml.replace(
    '</main>',
    '<a class="pager-next" aria-label="Nächste Seite" href="https://www.wg-gesucht.de/wg-zimmer-in-Karlsruhe.68.0.2.0.html">2</a></main>',
  );
  const parsedClass = parseSearchHtml(withNextClass);
  assert.equal(parsedClass.type, 'search');
  if (parsedClass.type !== 'search') return;
  assert.equal(parsedClass.page.nextPageUrl, 'https://www.wg-gesucht.de/wg-zimmer-in-Karlsruhe.68.0.2.0.html');
});

test('human-check detector recognizes cuba.html and the German challenge text', () => {
  const fromUrl = detectHumanCheck({ url: CHALLENGE_URL });
  assert.equal(fromUrl.type, 'human_check_required');
  if (fromUrl.type === 'human_check_required') {
    assert.equal(fromUrl.blockedUrl, CHALLENGE_URL);
    assert.deepEqual(fromUrl.markers, ['challenge_url:cuba.html']);
    assert.match(fromUrl.message, /must not solve, bypass or retry/i);
  }

  const fromFixture = detectHumanCheck({ url: CHALLENGE_URL, html: cubaHtml });
  assert.equal(fromFixture.type, 'human_check_required');
  if (fromFixture.type === 'human_check_required') {
    assert.equal(fromFixture.blockedUrl, CHALLENGE_URL);
    assert.equal(fromFixture.pageTitle, CHALLENGE_TITLE);
    assert.ok(fromFixture.markers.includes('challenge_url:cuba.html'));
    assert.ok(fromFixture.markers.includes('challenge_text:title'));
    assert.ok(fromFixture.markers.includes('challenge_text:page'));
    assert.equal('solution' in fromFixture, false);
    assert.equal('token' in fromFixture, false);
  }

  const textOnly = detectHumanCheck({
    url: LISTING_URL,
    title: 'WG-Zimmer',
    html: `<html><head><title>WG-Zimmer</title></head><body><main><h1>${CHALLENGE_TITLE}</h1><p>Bitte lösen Sie die Prüfung.</p></main></body></html>`,
  });
  assert.equal(textOnly.type, 'human_check_required');
  if (textOnly.type === 'human_check_required') {
    assert.equal(textOnly.blockedUrl, LISTING_URL);
    assert.equal(textOnly.pageTitle, 'WG-Zimmer');
    assert.ok(textOnly.markers.includes('challenge_text:page'));
    assert.ok(!textOnly.markers.includes('challenge_url:cuba.html'));
  }

  assert.equal(detectHumanCheck({ url: LISTING_URL, html: listingHtml }).type, 'ok');
  assert.equal(detectHumanCheck({ url: SEARCH_URL, html: searchHtml }).type, 'ok');
  assert.equal(isHumanCheckUrl(CHALLENGE_URL), true);
  assert.equal(isHumanCheckUrl('https://www.wg-gesucht.de/cuba.html'), true);
  assert.equal(isHumanCheckUrl(LISTING_URL), false);
  assert.equal(containsHumanCheckText(CHALLENGE_TITLE), true);
  assert.equal(containsHumanCheckText(HUMAN_CHECK_TEXTS[1]), true);
  assert.equal(containsHumanCheckText('Helles WG-Zimmer'), false);
  assert.deepEqual([...HUMAN_CHECK_URL_PATTERNS], ['cuba.html']);
});

test('parsers return a typed human_check_required result for challenge pages and never attempt a bypass', () => {
  const listing = parseListingHtml(cubaHtml, { url: CHALLENGE_URL });
  assert.equal(listing.type, 'human_check_required');
  if (listing.type === 'human_check_required') {
    assert.equal(listing.blockedUrl, CHALLENGE_URL);
    assert.equal(listing.pageTitle, CHALLENGE_TITLE);
    assert.ok(listing.markers.length > 0);
  }
  assert.equal('listing' in listing, false);

  const search = parseSearchHtml(cubaHtml, { url: CHALLENGE_URL });
  assert.equal(search.type, 'human_check_required');
  if (search.type === 'human_check_required') {
    assert.equal(search.blockedUrl, CHALLENGE_URL);
    assert.equal(search.pageTitle, CHALLENGE_TITLE);
  }
  assert.equal('page' in search, false);

  // A challenge HTML page with a normal URL is still detected by its text.
  const hijacked = parseListingHtml(cubaHtml, { url: LISTING_URL });
  assert.equal(hijacked.type, 'human_check_required');
});

test('city filter accepts Karlsruhe city and rejects Pfinztal, Ettlingen, Rheinstetten and Stutensee', () => {
  assert.equal(classifyWgGesuchtLocation({ text: '76135 Karlsruhe Weststadt', street: null, postcode: '76135', city: 'Karlsruhe', district: 'Weststadt' }).classification, 'karlsruhe_city');
  assert.equal(classifyWgGesuchtLocation({ text: 'Durlach', street: null, postcode: null, city: 'Karlsruhe', district: 'Durlach' }).classification, 'karlsruhe_city');
  const unknownDistrict = classifyWgGesuchtLocation({ text: 'Karlsruhe Musterstadt', street: null, postcode: null, city: 'Karlsruhe', district: 'Musterstadt' });
  assert.equal(unknownDistrict.classification, 'unknown');
  assert.match(unknownDistrict.reason, /unverified_district/);

  const towns: [string, string][] = [
    ['Pfinztal', '76327 Pfinztal'],
    ['Ettlingen', '76275 Ettlingen'],
    ['Rheinstetten', '76287 Rheinstetten'],
    ['Stutensee', '76297 Stutensee'],
  ];
  for (const [town, address] of towns) {
    const classification = classifyWgGesuchtLocation({
      text: address,
      street: null,
      postcode: address.slice(0, 5),
      city: town,
      district: null,
    });
    assert.equal(classification.classification, 'outside', `expected outside for ${town}`);

    const html = syntheticListing({ listingId: '20000001', slug: `wg-zimmer-in-${town}.20000001`, address });
    const result = parseListingHtml(html);
    assert.equal(result.type, 'listing');
    if (result.type === 'listing') {
      assert.equal(result.listing.cityCheck.classification, 'outside', `expected listing outside for ${town}`);
      assert.equal(result.listing.inKarlsruheCity, false);
    }
  }

  const karlsruheHtml = syntheticListing({ listingId: '20000002', address: '76131 Karlsruhe' });
  const karlsruhe = parseListingHtml(karlsruheHtml);
  assert.equal(karlsruhe.type, 'listing');
  if (karlsruhe.type === 'listing') {
    assert.equal(karlsruhe.listing.cityCheck.classification, 'karlsruhe_city');
    assert.equal(karlsruhe.listing.inKarlsruheCity, true);
  }
});

test('listing URL canonicalization accepts WG-Gesucht listing hosts and rejects other hosts and paths', () => {
  const url = 'http://www.wg-gesucht.de/wg-zimmer-in-Karlsruhe-Weststadt.14491385.html?utm_source=x#top';
  const ref = parseListingUrl(url);
  assert.equal(ref.listingId, '14491385');
  assert.equal(ref.slug, 'wg-zimmer-in-Karlsruhe-Weststadt');
  assert.equal(ref.url, LISTING_URL);
  assert.equal(canonicalizeListingUrl('https://wg-gesucht.de/wg-zimmer-in-Karlsruhe-Weststadt.14491385.html'), LISTING_URL);
  assert.equal(canonicalizeListingUrl('https://www.wg-gesucht.de/14491385.html'), 'https://www.wg-gesucht.de/14491385.html');
  assert.equal(extractListingId(LISTING_URL), '14491385');
  assert.equal(extractListingId('https://www.wg-gesucht.de/14228911.html'), '14228911');
  assert.equal(isWgGesuchtHost('www.wg-gesucht.de'), true);
  assert.equal(isWgGesuchtHost('wg-gesucht.de.evil.example'), false);
  assert.equal(isAllowedWgGesuchtPageUrl(LISTING_URL), true);
  assert.equal(isAllowedWgGesuchtPageUrl(SEARCH_URL), true);

  const rejected = [
    'https://www.kleinanzeigen.de/s-anzeige/x/3607062728-199-9187',
    'https://www.wg-gesucht.de.evil.example/wg-zimmer-in-Karlsruhe-Weststadt.14491385.html',
    'https://www.wg-gesucht.de/cuba.html?page=/wg-zimmer-in-Karlsruhe-Weststadt.14491385.html',
    'https://www.wg-gesucht.de/nachricht-senden/wg-zimmer-in-Karlsruhe-Weststadt.14491385.html',
    'https://www.wg-gesucht.de/api/v1/offers/14491385',
    'https://www.wg-gesucht.de/nachrichten.html',
    'ftp://www.wg-gesucht.de/wg-zimmer-in-Karlsruhe-Weststadt.14491385.html',
    'https://user:pass@www.wg-gesucht.de/wg-zimmer-in-Karlsruhe-Weststadt.14491385.html',
    'not a url',
  ];
  for (const candidate of rejected) {
    assert.equal(tryParseListingUrl(candidate), null, `expected rejection: ${candidate}`);
    assert.throws(() => parseListingUrl(candidate), WgGesuchtUrlError);
    assert.equal(isAllowedWgGesuchtPageUrl(candidate), false, `expected fetch rejection: ${candidate}`);
  }
  // A search page URL is allowed for read-only HTTP fetching but is not a listing URL.
  assert.equal(tryParseListingUrl(SEARCH_URL), null);
  assert.equal(isAllowedWgGesuchtPageUrl(SEARCH_URL), true);
  assert.equal(extractListingId('https://www.kleinanzeigen.de/s-anzeige/x/3607062728-199-9187'), null);
});

test('logged-out or unexpected page shapes produce clear errors, not sends', () => {
  assert.throws(
    () => parseListingHtml('<html><head><title>Anmelden</title></head><body><form>Bitte einloggen</form></body></html>'),
    (error: any) => error instanceof WgGesuchtParseError && error.code === 'unexpected_page',
  );
  assert.throws(
    () => parseSearchHtml('<html><head><title>Fehler</title></head><body><p>Bitte erneut versuchen</p></body></html>'),
    (error: any) => error instanceof WgGesuchtParseError && error.code === 'unexpected_page',
  );
  assert.throws(
    () => parseListingHtml('<div id="basic_ad_details"><b>Anzeigennummer:</b></div>'),
    (error: any) => error instanceof WgGesuchtParseError && error.code === 'unexpected_page',
  );

  // A logged-out listing page still parses read-only, with explicit contact/login flags and no send path.
  const parsed = parseListingHtml(listingHtml, { url: LISTING_URL });
  assert.equal(parsed.type, 'listing');
  if (parsed.type === 'listing') {
    assert.equal(parsed.listing.isLoggedIn, false);
    assert.equal(parsed.listing.contactRequiresLogin, true);
    assert.equal(parsed.listing.hasContactLink, true);
  }
});

test('read-only HTTP fetch parses public pages with an injected fetch and never retries a challenge', async () => {
  const listingFetch = recordingFetch(() => response(listingHtml, { url: LISTING_URL }));
  const listing = await fetchListingPage(LISTING_URL, { fetchImpl: listingFetch.fetchImpl });
  assert.equal(listing.type, 'listing');
  assert.equal(listingFetch.calls.length, 1);
  assert.equal(listingFetch.calls[0].url, LISTING_URL);
  assert.equal(listingFetch.calls[0].init.method, 'GET');
  assert.equal(listingFetch.calls[0].init.credentials, 'omit');
  assert.equal(listingFetch.calls[0].init.body, undefined);
  const sentHeaders = Object.keys(listingFetch.calls[0].init.headers ?? {}).map((key) => key.toLowerCase());
  assert.equal(sentHeaders.some((key) => key === 'cookie' || key === 'authorization'), false);

  const searchFetch = recordingFetch(() => response(searchHtml, { url: SEARCH_URL }));
  const search = await fetchListingPage(SEARCH_URL, { fetchImpl: searchFetch.fetchImpl }).catch((error) => error);
  // fetchListingPage parses as a listing; a search URL page must fail as an unexpected listing shape.
  assert.ok(search instanceof WgGesuchtParseError);
  assert.equal(search.code, 'unexpected_page');

  const searchPageFetch = recordingFetch(() => response(searchHtml, { url: SEARCH_URL }));
  const searchResult = await fetchSearchPage(SEARCH_URL, { fetchImpl: searchPageFetch.fetchImpl });
  assert.equal(searchResult.type, 'search');
  if (searchResult.type === 'search') assert.equal(searchResult.page.cards.length, 20);

  const challengeFetch = recordingFetch(() =>
    response(cubaHtml, { status: 503, url: CHALLENGE_URL }),
  );
  const challenged = await fetchListingPage(LISTING_URL, { fetchImpl: challengeFetch.fetchImpl });
  assert.equal(challenged.type, 'human_check_required');
  if (challenged.type === 'human_check_required') {
    assert.equal(challenged.blockedUrl, CHALLENGE_URL);
    assert.equal(challenged.pageTitle, CHALLENGE_TITLE);
  }
  assert.equal(challengeFetch.calls.length, 1, 'a challenge response must not be retried');

  const directChallengeFetch = recordingFetch(() => response('should not be requested'));
  const directChallenge = await fetchWgGesuchtPage(CHALLENGE_URL, { fetchImpl: directChallengeFetch.fetchImpl });
  assert.equal(directChallenge.type, 'human_check_required');
  if (directChallenge.type === 'human_check_required') {
    assert.equal(directChallenge.blockedUrl, CHALLENGE_URL);
  }
  assert.equal(directChallengeFetch.calls.length, 0, 'a cuba.html URL must never be fetched');

  const disallowedRedirectFetch = recordingFetch(() =>
    response(listingHtml, { url: 'https://www.wg-gesucht.de/nachrichten.html' }),
  );
  await assert.rejects(
    () => fetchListingPage(LISTING_URL, { fetchImpl: disallowedRedirectFetch.fetchImpl }),
    (error: any) =>
      error instanceof WgGesuchtFetchError &&
      error.code === 'unexpected_redirect' &&
      error.message.includes('nachrichten.html'),
  );
  assert.equal(disallowedRedirectFetch.calls.length, 1, 'a disallowed redirect must not be retried');

  const disallowedFetch = recordingFetch(() => response(listingHtml));
  for (const url of [
    'https://www.wg-gesucht.de/api/v1/offers/14491385',
    'https://www.wg-gesucht.de/nachricht-senden.html',
    'https://www.wg-gesucht.de/angebot-bearbeiten.html',
    'https://www.wg-gesucht.de/nachrichten.html',
    'https://www.wg-gesucht.de/my-profile.html',
    'https://example.com/wg-zimmer-in-Karlsruhe.14491385.html',
    'http://www.wg-gesucht.de/wg-zimmer-in-Karlsruhe-Weststadt.14491385.html',
  ]) {
    await assert.rejects(
      () => fetchWgGesuchtPage(url, { fetchImpl: disallowedFetch.fetchImpl }),
      (error: any) => error instanceof WgGesuchtFetchError && error.code === 'validation_error',
    );
  }
  assert.equal(disallowedFetch.calls.length, 0);

  await assert.rejects(
    () =>
      fetchListingPage(LISTING_URL, {
        fetchImpl: async () => response('<html><head><title></title></head><body>busy</body></html>', { status: 503 }),
      }),
    (error: any) => error instanceof WgGesuchtFetchError && error.code === 'http_error' && error.status === 503,
  );
  await assert.rejects(
    () =>
      fetchListingPage(LISTING_URL, {
        fetchImpl: async () => response('{"error":"busy"}', { contentType: 'application/json' }),
      }),
    (error: any) => error instanceof WgGesuchtFetchError && error.code === 'unexpected_content',
  );
  await assert.rejects(
    () =>
      fetchListingPage(LISTING_URL, {
        fetchImpl: async () => response(''),
      }),
    (error: any) => error instanceof WgGesuchtFetchError && error.code === 'unexpected_content',
  );
});

test('browser-worker handoff keeps the one tab open, blocks other agents, and releases only after handoff', async () => {
  const sandbox = makeSandbox({
    FAKE_MCP_REDIRECTS: JSON.stringify([
      { from: LISTING_URL, to: CHALLENGE_URL, title: CHALLENGE_TITLE },
    ]),
  });
  let proc: any = null;
  try {
    proc = await startWorker(sandbox);

    const blocked = await readViaBrowserWorker('muse', LISTING_URL, { home: sandbox.home });
    assert.equal(blocked.type, 'human_check_required', JSON.stringify(blocked));
    if (blocked.type !== 'human_check_required') return;
    assert.equal(blocked.blockedUrl, CHALLENGE_URL);
    assert.equal(blocked.pageTitle, CHALLENGE_TITLE);
    assert.equal(blocked.agent, 'muse');
    assert.equal(blocked.tabId, '1');
    assert.ok(blocked.markers.includes('challenge_url:cuba.html'));
    assert.ok(blocked.markers.includes('worker_policy:cuba.html'));

    const fakeOpen = readFakeState(sandbox);
    assert.equal(fakeOpen.tabs.length, 1);
    assert.equal(fakeOpen.tabs[0].id, '1');
    assert.equal(fakeOpen.tabs[0].url, CHALLENGE_URL);
    assert.equal(fakeOpen.maxOpenTabs, 1);

    const workerState = readWorkerState(sandbox);
    assert.equal(workerState.awaitingHuman.agent, 'muse');
    assert.equal(workerState.awaitingHuman.tabId, '1');
    assert.equal(workerState.awaitingHuman.url, CHALLENGE_URL);

    // Another agent is blocked by the same held tab; no second tab opens.
    const other = await readViaBrowserWorker(
      'hermes',
      'https://www.wg-gesucht.de/wg-zimmer-in-Karlsruhe-Waldstadt.9590350.html',
      { home: sandbox.home },
    );
    assert.equal(other.type, 'human_check_required', JSON.stringify(other));
    if (other.type === 'human_check_required') {
      assert.equal(other.tabId, '1');
      assert.equal(other.blockedUrl, CHALLENGE_URL);
    }
    assert.equal(readFakeState(sandbox).tabs.length, 1);
    assert.equal(readFakeState(sandbox).maxOpenTabs, 1);

    // The wrong agent cannot resume someone else's held tab.
    const wrongResume = await resumeViaBrowserWorker('hermes', { home: sandbox.home });
    assert.equal(wrongResume.type, 'error');
    if (wrongResume.type === 'error') {
      assert.equal(wrongResume.code, 'human_check_owned_by_other_agent');
    }
    assert.equal(readWorkerState(sandbox).awaitingHuman.tabId, '1');
    assert.equal(readFakeState(sandbox).tabs.length, 1);

    // The wrong agent cannot release someone else's held tab either.
    const wrongRelease = await releaseViaBrowserWorker('hermes', { home: sandbox.home });
    assert.equal(wrongRelease.type, 'error');
    if (wrongRelease.type === 'error') {
      assert.equal(wrongRelease.code, 'human_check_owned_by_other_agent');
    }
    assert.equal(readWorkerState(sandbox).awaitingHuman.tabId, '1');
    assert.equal(readFakeState(sandbox).tabs.length, 1);

    // Michael has not solved the check yet: resume reuses the held tab, blocks again and keeps it open.
    const stillBlocked = await resumeViaBrowserWorker('muse', { home: sandbox.home });
    assert.equal(stillBlocked.type, 'human_check_required', JSON.stringify(stillBlocked));
    if (stillBlocked.type === 'human_check_required') {
      assert.equal(stillBlocked.tabId, '1');
      assert.equal(stillBlocked.blockedUrl, CHALLENGE_URL);
      assert.equal(stillBlocked.pageTitle, CHALLENGE_TITLE);
    }
    assert.equal(readFakeState(sandbox).tabs.length, 1);
    assert.equal(readWorkerState(sandbox).awaitingHuman.tabId, '1');
    const openBeforeRelease = readLog(sandbox).filter((entry) => entry.event === 'tab_open').length;
    assert.equal(openBeforeRelease, 1, 'resume must not open a second tab');
    assert.equal(readLog(sandbox).filter((entry) => entry.event === 'tab_close').length, 0);

    // Release closes the held tab only now, and only for the owning agent.
    const released = await releaseViaBrowserWorker('muse', { home: sandbox.home });
    assert.equal(released.type, 'released', JSON.stringify(released));
    if (released.type !== 'released') return;
    assert.equal(released.released, true);
    assert.equal(released.agent, 'muse');
    assert.equal(released.tabId, '1');
    assert.equal(readFakeState(sandbox).tabs.length, 0);
    assert.equal(readWorkerState(sandbox).awaitingHuman, null);

    // After release, other browser work runs again with at most one tab.
    const after = await readViaBrowserWorker(
      'muse',
      'https://www.wg-gesucht.de/wg-zimmer-in-Karlsruhe-Waldstadt.9590350.html',
      { home: sandbox.home },
    );
    assert.equal(after.type, 'page', JSON.stringify(after));
    assert.equal(readFakeState(sandbox).tabs.length, 0);
    assert.equal(readFakeState(sandbox).maxOpenTabs, 1);
  } finally {
    await stopWorkerProc(proc);
    cleanupSandbox(sandbox);
  }
});

test('worker read rejects invalid URLs without touching the worker', async () => {
  const result = await readViaBrowserWorker('muse', 'https://www.wg-gesucht.de/api/v1/offers/14491385', {
    home: '/nonexistent-housing-home',
  });
  assert.equal(result.type, 'error');
  if (result.type === 'error') {
    assert.equal(result.code, 'validation_error');
  }

  const release = await releaseViaBrowserWorker('muse', { home: '/nonexistent-housing-home' });
  assert.equal(release.type, 'error');
});

test('saved fixtures contain no session, cookie, token or contact secrets', () => {
  for (const [name, html] of [
    ['search-karlsruhe.html', searchHtml],
    ['listing-weststadt.html', listingHtml],
    ['cuba.html', cubaHtml],
  ]) {
    assert.equal(/PHPSESSID/i.test(html), false, `${name} mentions PHPSESSID`);
    assert.equal(/set-cookie/i.test(html), false, `${name} mentions set-cookie`);
    assert.equal(/session[_-]?id\s*[:=]/i.test(html), false, `${name} has a session id`);
    assert.equal(/csrf_token[^>]*value="[^"]+"/i.test(html), false, `${name} has a CSRF token value`);
    assert.equal(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(html), false, `${name} has an email address`);
    assert.equal(/\b(?:sitekey|g-recaptcha|recaptcha)\b/i.test(html), false, `${name} has a captcha key`);
    assert.equal(/\b(?:token|password|passwort)\s*[:=]\s*["'][^"']{8,}["']/i.test(html), false, `${name} has a secret assignment`);
  }
  const listingScripts = [...listingHtml.matchAll(/<script[\s\S]*?<\/script>/gi)].map((match) => match[0]);
  assert.deepEqual(listingScripts, ["<script>var logged_in = '';</script>"]);
  assert.equal(/<script/i.test(searchHtml), false, 'search fixture has scripts');
  assert.equal(/<script/i.test(cubaHtml), false, 'cuba fixture has scripts');
});
