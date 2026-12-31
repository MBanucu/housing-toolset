import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PhoneCdpBackend,
  PHONE_CDP_VIEWPORT,
  isConsentPage,
  isHumanCheckPage,
  detectLoginState,
} from '../../src/browser/phone-cdp.ts';
import type { CdpClient } from '../../src/browser/phone-cdp.ts';

// ---------------------------------------------------------------------------
// Fake CDP client for testing
// ---------------------------------------------------------------------------

function makeFakeCdp(overrides: Partial<CdpClient> = {}): CdpClient & { calls: { method: string; args: any[] }[]; targetId: string } {
  const calls: { method: string; args: any[] }[] = [];
  const targetId = 'test-target-1';
  const client = {
    calls,
    targetId,
    async createTarget(url: string, background: boolean) {
      calls.push({ method: 'createTarget', args: [url, background] });
      return targetId;
    },
    async closeTarget(id: string) {
      calls.push({ method: 'closeTarget', args: [id] });
    },
    async navigate(id: string, url: string) {
      calls.push({ method: 'navigate', args: [id, url] });
    },
    async evaluate(id: string, expression: string) {
      calls.push({ method: 'evaluate', args: [id, expression] });
      // Default: return values based on expression
      if (expression === 'document.title') return 'Test Page Title';
      if (expression.includes('document.body ? document.body.innerText')) return 'Page body text content';
      if (expression === 'location.href') return 'https://www.wg-gesucht.de/test-listing.html';
      return null;
    },
    async setViewport(id: string, width: number, height: number) {
      calls.push({ method: 'setViewport', args: [id, width, height] });
    },
    ...overrides,
  };
  return client as any;
}

// ---------------------------------------------------------------------------
// isConsentPage
// ---------------------------------------------------------------------------

test('isConsentPage detects consent banner text', () => {
  assert.equal(isConsentPage('WG-Gesucht needs your consent. Accept all cookies.'), true);
  assert.equal(isConsentPage('Accept All cookies to continue'), true);
  assert.equal(isConsentPage('Normal listing page with no consent banner'), false);
  assert.equal(isConsentPage(null), false);
  assert.equal(isConsentPage(''), false);
});

// ---------------------------------------------------------------------------
// isHumanCheckPage
// ---------------------------------------------------------------------------

test('isHumanCheckPage detects cuba.html URL', () => {
  assert.equal(isHumanCheckPage('https://www.wg-gesucht.de/cuba.html', null, null), true);
});

test('isHumanCheckPage detects human-check text in title', () => {
  assert.equal(isHumanCheckPage(null, 'CUBA human verification', null), true);
});

test('isHumanCheckPage detects human-check text in page text', () => {
  assert.equal(isHumanCheckPage(null, null, 'Bitte bestätigen Sie, dass Sie ein Mensch sind'), true);
});

test('isHumanCheckPage returns false for normal pages', () => {
  assert.equal(isHumanCheckPage('https://www.wg-gesucht.de/listing.html', 'Zimmer in WG', 'Normal listing text'), false);
});

// ---------------------------------------------------------------------------
// detectLoginState
// ---------------------------------------------------------------------------

test('detectLoginState WG-Gesucht: logged out when Anmelden present', () => {
  assert.equal(detectLoginState('wg-gesucht', 'Welcome. Anmelden to continue.'), 'logged_out');
});

test('detectLoginState WG-Gesucht: logged in when Mein WG-Gesucht present', () => {
  assert.equal(detectLoginState('wg-gesucht', 'Mein WG-Gesucht dashboard'), 'logged_in');
});

test('detectLoginState Kleinanzeigen: logged out when Einloggen present', () => {
  assert.equal(detectLoginState('kleinanzeigen', 'Please Einloggen to continue.'), 'logged_out');
});

test('detectLoginState Kleinanzeigen: logged in when Mein Konto present', () => {
  assert.equal(detectLoginState('kleinanzeigen', 'Mein Konto settings'), 'logged_in');
});

test('detectLoginState returns unknown for ambiguous text', () => {
  assert.equal(detectLoginState('wg-gesucht', 'Some random text'), 'unknown');
  assert.equal(detectLoginState('kleinanzeigen', null), 'unknown');
});

// ---------------------------------------------------------------------------
// PhoneCdpBackend.readPage
// ---------------------------------------------------------------------------

test('readPage creates a background target, sets viewport, navigates, evaluates, and closes target', async () => {
  const cdp = makeFakeCdp();
  const backend = new PhoneCdpBackend(cdp);
  const result = await backend.readPage('https://www.wg-gesucht.de/test.html');

  assert.equal(result.type, 'page');
  if (result.type === 'page') {
    assert.equal(result.title, 'Test Page Title');
    assert.equal(result.text, 'Page body text content');
    assert.equal(result.url, 'https://www.wg-gesucht.de/test-listing.html');
  }

  // Verify the sequence of calls
  const methods = cdp.calls.map((c) => c.method);
  assert.deepEqual(methods, ['createTarget', 'setViewport', 'navigate', 'evaluate', 'evaluate', 'evaluate', 'evaluate', 'closeTarget']);

  // Verify background target
  assert.equal(cdp.calls[0].args[1], true);

  // Verify viewport
  assert.equal(cdp.calls[1].args[1], PHONE_CDP_VIEWPORT.width);
  assert.equal(cdp.calls[1].args[2], PHONE_CDP_VIEWPORT.height);

  // Verify only the created target is closed
  assert.equal(cdp.calls[6].args[0], cdp.targetId);
});

test('readPage returns consent_required and closes target on consent page', async () => {
  const cdp = makeFakeCdp({
    evaluate: async (id: string, expr: string) => {
      if (expr === 'document.title') return 'Consent Page';
      if (expr.includes('document.body ? document.body.innerText')) return 'WG-Gesucht needs your consent. Accept all cookies.';
      if (expr === 'location.href') return 'https://www.wg-gesucht.de/listing.html';
      return null;
    },
  });
  const backend = new PhoneCdpBackend(cdp as any);
  const result = await backend.readPage('https://www.wg-gesucht.de/listing.html');

  assert.equal(result.type, 'consent_required');
  if (result.type === 'consent_required') {
    assert.deepEqual(result.markers, ['consent_banner']);
  }

  // Target must be closed
  const closeCalls = cdp.calls.filter((c) => c.method === 'closeTarget');
  assert.equal(closeCalls.length, 1);
});

test('readPage returns human_check_required and closes target on cuba.html', async () => {
  const cdp = makeFakeCdp({
    evaluate: async (id: string, expr: string) => {
      if (expr === 'document.title') return 'CUBA human verification';
      if (expr.includes('document.body ? document.body.innerText')) return 'Please confirm that you are a human';
      if (expr === 'location.href') return 'https://www.wg-gesucht.de/cuba.html';
      return null;
    },
  });
  const backend = new PhoneCdpBackend(cdp as any);
  const result = await backend.readPage('https://www.wg-gesucht.de/listing.html');

  assert.equal(result.type, 'human_check_required');
  if (result.type === 'human_check_required') {
    assert.ok(result.markers.includes('challenge_url:cuba.html'));
  }

  const closeCalls = cdp.calls.filter((c) => c.method === 'closeTarget');
  assert.equal(closeCalls.length, 1);
});

test('readPage returns error and closes target on exception', async () => {
  const cdp = makeFakeCdp({
    navigate: async () => { throw new Error('navigation failed'); },
  });
  const backend = new PhoneCdpBackend(cdp as any);
  const result = await backend.readPage('https://www.wg-gesucht.de/test.html');

  assert.equal(result.type, 'error');
  if (result.type === 'error') {
    assert.equal(result.code, 'tool_error');
    assert.match(result.message, /navigation failed/);
  }

  const closeCalls = cdp.calls.filter((c) => c.method === 'closeTarget');
  assert.equal(closeCalls.length, 1);
});

// ---------------------------------------------------------------------------
// checkElement
// ---------------------------------------------------------------------------

test('checkElement returns exists and hasSize for a visible element', async () => {
  const cdp = makeFakeCdp({
    evaluate: async () => ({ exists: true, hasSize: true, text: 'Nachricht senden' }),
  });
  const backend = new PhoneCdpBackend(cdp as any);
  const result = await backend.checkElement('target-1', '#contact-btn');

  assert.equal(result.exists, true);
  assert.equal(result.hasSize, true);
  assert.equal(result.text, 'Nachricht senden');
});

test('checkElement returns not exists for missing element', async () => {
  const cdp = makeFakeCdp({
    evaluate: async () => ({ exists: false, hasSize: false, text: null }),
  });
  const backend = new PhoneCdpBackend(cdp as any);
  const result = await backend.checkElement('target-1', '#missing');

  assert.equal(result.exists, false);
  assert.equal(result.hasSize, false);
});

test('checkElement handles null result gracefully', async () => {
  const cdp = makeFakeCdp({
    evaluate: async () => null,
  });
  const backend = new PhoneCdpBackend(cdp as any);
  const result = await backend.checkElement('target-1', '#missing');

  assert.equal(result.exists, false);
  assert.equal(result.hasSize, false);
  assert.equal(result.text, null);
});

// ---------------------------------------------------------------------------
// setViewport
// ---------------------------------------------------------------------------

test('setViewport sets 960x1040', async () => {
  const cdp = makeFakeCdp();
  const backend = new PhoneCdpBackend(cdp as any);
  await backend.setViewport('target-1');

  const viewportCall = cdp.calls.find((c) => c.method === 'setViewport');
  assert.ok(viewportCall);
  assert.equal(viewportCall.args[1], 960);
  assert.equal(viewportCall.args[2], 1040);
});

// ---------------------------------------------------------------------------
// PHONE_CDP_VIEWPORT constant
// ---------------------------------------------------------------------------

test('PHONE_CDP_VIEWPORT is 960x1040', () => {
  assert.equal(PHONE_CDP_VIEWPORT.width, 960);
  assert.equal(PHONE_CDP_VIEWPORT.height, 1040);
});

// ---------------------------------------------------------------------------
// Combined read + element check
// ---------------------------------------------------------------------------

test('readPage with elementSelector checks element before closing target', async () => {
  const cdp = makeFakeCdp({
    evaluate: async (id: string, expr: string) => {
      if (expr === 'document.title') return 'Listing Page';
      if (expr.includes('document.body ? document.body.innerText')) return 'Normal listing text';
      if (expr === 'location.href') return 'https://www.wg-gesucht.de/listing.html';
      if (expr.includes('document.querySelector')) return { exists: true, hasSize: true, text: 'Nachricht senden' };
      return null;
    },
  });
  const backend = new PhoneCdpBackend(cdp as any);
  const result = await backend.readPage('https://www.wg-gesucht.de/listing.html', '#contact-btn');

  assert.equal(result.type, 'page');
  if (result.type === 'page') {
    assert.ok(result.elementCheck);
    assert.equal(result.elementCheck!.exists, true);
    assert.equal(result.elementCheck!.hasSize, true);
    assert.equal(result.elementCheck!.text, 'Nachricht senden');
  }

  // Target must still be closed after the combined operation
  const closeCalls = cdp.calls.filter((c) => c.method === 'closeTarget');
  assert.equal(closeCalls.length, 1);
});

test('readPageAndCheckElement delegates to readPage with selector', async () => {
  const cdp = makeFakeCdp({
    evaluate: async (id: string, expr: string) => {
      if (expr === 'document.title') return 'Listing Page';
      if (expr.includes('document.body ? document.body.innerText')) return 'Normal listing text';
      if (expr === 'location.href') return 'https://www.wg-gesucht.de/listing.html';
      if (expr.includes('document.querySelector')) return { exists: true, hasSize: false, text: 'Hidden button' };
      return null;
    },
  });
  const backend = new PhoneCdpBackend(cdp as any);
  const result = await backend.readPageAndCheckElement('https://www.wg-gesucht.de/listing.html', '#hidden-btn');

  assert.equal(result.type, 'page');
  if (result.type === 'page') {
    assert.ok(result.elementCheck);
    assert.equal(result.elementCheck!.exists, true);
    assert.equal(result.elementCheck!.hasSize, false);
  }
});
