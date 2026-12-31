import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PhoneCdpBackend } from '../../src/browser/phone-cdp.ts';
import { PhoneCdpPagePort } from '../../src/browser/phone-cdp-page-port.ts';

function makeFakeCdp() {
  const targetId = 'test-target-1';
  return {
    targetId,
    calls: [] as any[],
    async createTarget(url: string, bg: boolean) { return targetId; },
    async closeTarget(id: string) {},
    async navigate(id: string, url: string) {},
    async evaluate(id: string, expr: string) {
      if (expr === 'document.title') return 'Test';
      if (expr.includes('document.body ? document.body.innerText')) return 'Page body text content';
      if (expr.includes('document.documentElement ? document.documentElement.outerHTML')) return '<html><body>Page body text content</body></html>';
      if (expr.includes('location.href')) return 'https://www.wg-gesucht.de/test.html';
      return null;
    },
    async setViewport(id: string, w: number, h: number) {},
    async click(id: string, x: number, y: number) {},
    async insertText(id: string, text: string) {},
  };
}

test('PhoneCdpPagePort reads listing HTML', async () => {
  const cdp = makeFakeCdp();
  const backend = new PhoneCdpBackend(cdp);
  const port = new PhoneCdpPagePort(backend);
  const result = await port.readListingHtml('https://www.wg-gesucht.de/test.html');
  assert.equal(result.status, 200);
  assert.ok(result.html);
});

test('PhoneCdpPagePort returns 403 on consent page', async () => {
  const cdp = makeFakeCdp();
  (cdp as any).evaluate = async (id: string, expr: string) => {
    if (expr === 'document.title') return 'Consent';
    if (expr.includes('document.body ? document.body.innerText')) return 'WG-Gesucht needs your consent. Accept all cookies.';
    if (expr.includes('location.href')) return 'https://www.wg-gesucht.de/test.html';
    return null;
  };
  const backend = new PhoneCdpBackend(cdp);
  const port = new PhoneCdpPagePort(backend);
  const result = await port.readListingHtml('https://www.wg-gesucht.de/test.html');
  assert.equal(result.status, 403);
  assert.equal(result.html, null);
});
