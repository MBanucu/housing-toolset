import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  KleinanzeigenUrlError,
  canonicalizeListingUrl,
  classifyKarlsruheLocation,
  extractAdId,
  isCityOfKarlsruhe,
  isKarlsruheCityPostcode,
  parseListingHtml,
  parseListingUrl,
  parseSearchHtml,
  tryParseListingUrl,
} from '../../src/platforms/kleinanzeigen/index.ts';

const searchHtml = readFileSync(new URL('../../fixtures/kleinanzeigen/search-ka.html', import.meta.url), 'utf8');
const listingHtml = readFileSync(new URL('../../fixtures/kleinanzeigen/listing.html', import.meta.url), 'utf8');

test('search fixture parses all 27 cards with expected fields', () => {
  const result = parseSearchHtml(searchHtml);
  assert.equal(result.pageTitle, 'Mietwohnung in Karlsruhe - Baden-Württemberg | kleinanzeigen.de');
  // The saved page lists 27 ad cards; two ads appear twice (top placement + list).
  assert.equal(result.cards.length, 27);
  assert.equal(new Set(result.cards.map((card) => card.adId)).size, 25);

  const sample = result.cards.find((card) => card.adId === '3610909684');
  assert.ok(sample, 'expected sample card');
  assert.equal(sample.url, 'https://www.kleinanzeigen.de/s-anzeige/3-zi-whg-73qm-saniert-karlsruhe-waldstadt-ab-01-03-zu-vermieten/3610909684-203-9191');
  assert.equal(sample.title, '3-Zi WHG 73qm saniert Karlsruhe Waldstadt ab 01.03. zu vermieten');
  assert.match(sample.shortDescription ?? '', /^Wunderschöne, sanierte 3-Zimmer-Wohnung/);
  assert.deepEqual(sample.location, { text: '76139 Karlsruhe', postcode: '76139', city: 'Karlsruhe' });
  assert.equal(sample.sizeSqm, 73);
  assert.equal(sample.rooms, 3);
  assert.equal(sample.priceText, '1.130 €');
  assert.equal(sample.priceEur, 1130);
  assert.equal(sample.sellerType, 'private');
  assert.match(sample.imageUrl ?? '', /^https:\/\/img\.kleinanzeigen\.de\//);

  const last = result.cards.at(-1);
  assert.equal(last?.adId, '3397234305');
  assert.equal(last?.priceEur, 630);
  assert.equal(last?.sizeSqm, 55);
  assert.equal(last?.rooms, 2);
});

test('search fixture next-page link is extracted and made absolute', () => {
  const result = parseSearchHtml(searchHtml);
  assert.equal(result.nextPageUrl, 'https://www.kleinanzeigen.de/s-wohnung-mieten/karlsruhe/seite:2/c203l9186');
});

test('search page without pagination has no next page', () => {
  const result = parseSearchHtml('<html><head><title>Test</title></head><body><main></main></body></html>');
  assert.equal(result.nextPageUrl, null);
  assert.equal(result.cards.length, 0);
});

test('listing fixture parses the main fields', () => {
  const result = parseListingHtml(listingHtml);
  assert.equal(result.adId, '3607062728');
  assert.equal(result.adType, 'private');
  assert.equal(result.title, 'Möbliertes WG-Zimmer in Karlsruhe-Mühlburg – ab sofort frei!');
  assert.equal(result.posterName, 'S.B');
  assert.deepEqual(result.location, { text: 'Baden-Württemberg - Karlsruhe', postcode: null, city: 'Karlsruhe' });
  assert.equal(result.sizeSqm, null);
  assert.equal(result.coldRentEur, 500);
  assert.equal(result.operatingCostsEur, 50);
  assert.equal(result.heatingCostsEur, null);
  assert.equal(result.warmRentEur, 550);
  assert.equal(result.depositEur, 1500);
  assert.equal(result.availableFrom, 'sofort');
  assert.match(result.description ?? '', /Bachstraße/);
});

test('listing fixture reports logged-out state flags', () => {
  const result = parseListingHtml(listingHtml);
  assert.equal(result.isLoggedIn, false);
  assert.equal(result.hasLoginGate, true);
  assert.equal(result.hasContactForm, true);
  assert.equal(result.hasCsrfMeta, true);
});

test('listing parser never returns the CSRF token value', () => {
  const result = parseListingHtml(listingHtml);
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes('REDACTED-CSRF-TOKEN'), false);
  assert.equal('csrf' in result, false);
  assert.equal(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(serialized), false);
});

test('login-gate, contact-form and CSRF flag variations on synthetic HTML', () => {
  const loggedInWithForm = parseListingHtml(`
    <html><head><title>WG-Zimmer in Karlsruhe | kleinanzeigen.de</title>
    <meta name="_csrf" content="synthetic-value"></head><body>
    <form id="viewad-contact-modal-form"><input type="hidden" value="1234567890" name="adId"/><input type="hidden" value="trade" name="adType"/></form>
    <script>window.__KA_LOGIN_STATE__ = { isLoggedIn: true, loggedInUserName: "Michael" };</script>
    </body></html>`);
  assert.equal(loggedInWithForm.isLoggedIn, true);
  assert.equal(loggedInWithForm.hasLoginGate, false);
  assert.equal(loggedInWithForm.hasContactForm, true);
  assert.equal(loggedInWithForm.hasCsrfMeta, true);
  assert.equal(loggedInWithForm.adId, '1234567890');
  assert.equal(loggedInWithForm.adType, 'commercial');

  // The real logged-in listing checked on 2026-12-30 has the contact button
  // with id viewad-contact-button and no id viewad-contact-modal-form.
  const loggedInLive = parseListingHtml(`
    <html><head><title>WG-Zimmer in Karlsruhe | kleinanzeigen.de</title></head><body>
    <button id="viewad-contact-button" type="button">Nachricht schreiben</button>
    <script>window.__KA_LOGIN_STATE__ = { isLoggedIn: true };</script>
    </body></html>`);
  assert.equal(loggedInLive.isLoggedIn, true);
  assert.equal(loggedInLive.hasLoginGate, false);
  assert.equal(loggedInLive.hasContactForm, true);

  const loggedOutNoForm = parseListingHtml(`
    <html><head><title>WG-Zimmer in Karlsruhe | kleinanzeigen.de</title></head><body>
    <button id="viewad-contact-button-login" type="button">Nachricht senden</button>
    <script>window.__KA_LOGIN_STATE__ = { isLoggedIn: false };</script>
    </body></html>`);
  assert.equal(loggedOutNoForm.isLoggedIn, false);
  assert.equal(loggedOutNoForm.hasLoginGate, true);
  assert.equal(loggedOutNoForm.hasContactForm, false);
  assert.equal(loggedOutNoForm.hasCsrfMeta, false);
  assert.equal(loggedOutNoForm.adId, null);
  assert.equal(loggedOutNoForm.adType, 'unknown');
});

test('listing URL canonicalization accepts Kleinanzeigen hosts and drops query/hash', () => {
  const url = 'http://www.kleinanzeigen.de/s-anzeige/moebliertes-wg-zimmer-in-karlsruhe-muehlburg-ab-sofort-frei-/3607062728-199-9187?utm_source=x#top';
  const ref = parseListingUrl(url);
  assert.equal(ref.adId, '3607062728');
  assert.equal(ref.categoryId, '199');
  assert.equal(ref.locationId, '9187');
  assert.equal(ref.url, 'https://www.kleinanzeigen.de/s-anzeige/moebliertes-wg-zimmer-in-karlsruhe-muehlburg-ab-sofort-frei-/3607062728-199-9187');
  assert.equal(canonicalizeListingUrl('https://kleinanzeigen.de/s-anzeige/1-zimmer-wg/3583104303-203-9194'), 'https://www.kleinanzeigen.de/s-anzeige/1-zimmer-wg/3583104303-203-9194');
  assert.equal(extractAdId('https://www.kleinanzeigen.de/s-anzeige/1-zimmer-wg/3583104303-203-9194'), '3583104303');
});

test('listing URL parsing rejects non-Kleinanzeigen hosts and bad paths', () => {
  const rejected = [
    'https://www.wg-gesucht.de/wg-zimmer-in-Karlsruhe-Weststadt.14491385.html',
    'https://www.kleinanzeigen.de.evil.example/s-anzeige/x/3607062728-199-9187',
    'https://evil.kleinanzeigen.de.example/s-anzeige/x/3607062728-199-9187',
    'https://www.kleinanzeigen.de/s-wohnung-mieten/karlsruhe/c203l9186',
    'https://www.kleinanzeigen.de/s-anzeige/x/not-an-id',
    'ftp://www.kleinanzeigen.de/s-anzeige/x/3607062728-199-9187',
    'https://user:pass@www.kleinanzeigen.de/s-anzeige/x/3607062728-199-9187',
    'not a url',
  ];
  for (const candidate of rejected) {
    assert.equal(tryParseListingUrl(candidate), null, `expected rejection: ${candidate}`);
    assert.throws(() => parseListingUrl(candidate), KleinanzeigenUrlError);
  }
  assert.equal(extractAdId('https://www.wg-gesucht.de/wg-zimmer-in-Karlsruhe-Weststadt.14491385.html'), null);
});

test('Karlsruhe city classifier accepts city and district evidence', () => {
  assert.equal(classifyKarlsruheLocation('76139 Karlsruhe').classification, 'karlsruhe_city');
  assert.equal(classifyKarlsruheLocation({ text: '76199 Karlsruhe', postcode: '76199', city: 'Karlsruhe' }).classification, 'karlsruhe_city');
  assert.equal(classifyKarlsruheLocation('Karlsruhe-Mühlburg').classification, 'karlsruhe_city');
  assert.equal(classifyKarlsruheLocation('Waldstadt, Karlsruhe').classification, 'karlsruhe_city');
  assert.equal(classifyKarlsruheLocation('Durlach').classification, 'karlsruhe_city');
  assert.equal(isCityOfKarlsruhe('76228 Karlsruhe'), true);
  assert.equal(isKarlsruheCityPostcode('76131'), true);
  assert.equal(isKarlsruheCityPostcode('76229'), true);
});

test('Karlsruhe city classifier rejects the four excluded towns', () => {
  for (const town of ['Pfinztal', 'Ettlingen', 'Rheinstetten', 'Stutensee']) {
    const result = classifyKarlsruheLocation(`${town} bei Karlsruhe`);
    assert.equal(result.classification, 'outside', `expected outside: ${town}`);
  }
  assert.equal(classifyKarlsruheLocation({ text: '76351 Linkenheim-Hochstetten' }).classification, 'outside');
  assert.equal(classifyKarlsruheLocation({ postcode: '76275', city: 'Ettlingen' }).classification, 'outside');
  assert.equal(classifyKarlsruheLocation('Landkreis Karlsruhe').classification, 'outside');
  assert.equal(classifyKarlsruheLocation({ text: 'Karlsruhe', postcode: '76829' }).classification, 'outside');
});

test('Karlsruhe city classifier treats a bare postcode as unknown', () => {
  const postcodeOnly = classifyKarlsruheLocation('76185');
  assert.equal(postcodeOnly.classification, 'unknown');
  assert.equal(postcodeOnly.reason, 'postcode_only');
  assert.equal(postcodeOnly.postcode, '76185');
  assert.equal(isCityOfKarlsruhe('76185'), false);

  assert.equal(classifyKarlsruheLocation('').classification, 'unknown');
  assert.equal(classifyKarlsruheLocation('Gartenstadt').classification, 'karlsruhe_city');
});

test('saved fixtures contain no real CSRF or session secret values', () => {
  for (const [name, html] of [['search-ka.html', searchHtml], ['listing.html', listingHtml]]) {
    const csrfValues = [...html.matchAll(/name="_csrf"\s+content="([^"]*)"/gi)].map((match) => match[1]);
    for (const value of csrfValues) {
      assert.equal(value, 'REDACTED-CSRF-TOKEN', `${name} has an unsanitized CSRF value`);
    }
    assert.equal(/PHPSESSID/i.test(html), false, `${name} mentions PHPSESSID`);
    assert.equal(/session[_-]?id\s*[:=]/i.test(html), false, `${name} has a session id`);
    const uuids = [...html.matchAll(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi)];
    for (const match of uuids) {
      const context = html.slice(Math.max(0, (match.index ?? 0) - 160), (match.index ?? 0) + match[0].length + 10);
      const isImageAsset = /img\.kleinanzeigen\.de\/api\/v1\/prod-(?:ads|user)\/images\//.test(context);
      assert.ok(isImageAsset, `${name} has a non-image UUID value: ${match[0]}`);
    }
    assert.equal(/token\s*[:=]\s*"?[A-Za-z0-9-]{16,}/i.test(html), false, `${name} has a token assignment`);
    assert.equal(/fb88ae41/i.test(html), false, `${name} still has the old CSRF token`);
  }
});
