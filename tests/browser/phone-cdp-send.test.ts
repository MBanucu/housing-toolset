import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PhoneCdpSendSession, PHONE_CDP_VIEWPORT } from '../../src/browser/phone-cdp.ts';
import { PhoneCdpSendWorker as Worker } from '../../src/browser/phone-cdp-send-worker.ts';

function makeFakeCdp(overrides: Partial<any> = {}): any {
  const calls: { method: string; args: any[] }[] = [];
  const targetId = 'test-target-1';
  const client: any = {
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
      if (expression === 'document.title') return 'Test Page';
      if (expression.includes('document.body ? document.body.innerText')) return 'Page body text';
      if (expression.includes('location.href')) return 'https://www.wg-gesucht.de/test.html';
      if (expression.includes('document.querySelector')) return { x: 100, y: 200 };
      return null;
    },
    async setViewport(id: string, width: number, height: number) {
      calls.push({ method: 'setViewport', args: [id, width, height] });
    },
    async click(id: string, x: number, y: number) {
      calls.push({ method: 'click', args: [id, x, y] });
    },
    async insertText(id: string, text: string) {
      calls.push({ method: 'insertText', args: [id, text] });
    },
    ...overrides,
  };
  return client;
}

test('PhoneCdpSendSession opens target with viewport and navigates', async () => {
  const cdp = makeFakeCdp();
  const session = new PhoneCdpSendSession(cdp);
  await session.open('https://www.wg-gesucht.de/test.html');

  const methods = cdp.calls.map((c: any) => c.method);
  assert.deepEqual(methods, ['createTarget', 'setViewport', 'navigate']);

  assert.equal(cdp.calls[0].args[1], true); // background
  assert.equal(cdp.calls[1].args[1], PHONE_CDP_VIEWPORT.width);
  assert.equal(cdp.calls[1].args[2], PHONE_CDP_VIEWPORT.height);

  await session.close();
  const closeCalls = cdp.calls.filter((c: any) => c.method === 'closeTarget');
  assert.equal(closeCalls.length, 1);
});

test('PhoneCdpSendSession readPage returns url, title, text', async () => {
  const cdp = makeFakeCdp();
  const session = new PhoneCdpSendSession(cdp);
  await session.open('https://www.wg-gesucht.de/test.html');
  const page = await session.readPage();
  assert.equal(page.title, 'Test Page');
  assert.equal(page.text, 'Page body text');
  await session.close();
});

test('PhoneCdpSendSession click returns true when element found', async () => {
  const cdp = makeFakeCdp();
  const session = new PhoneCdpSendSession(cdp);
  await session.open('https://www.wg-gesucht.de/test.html');
  const clicked = await session.click('#contact-btn');
  assert.equal(clicked, true);
  const clickCalls = cdp.calls.filter((c: any) => c.method === 'click');
  assert.equal(clickCalls.length, 1);
  await session.close();
});

test('PhoneCdpSendSession fill returns true when element found', async () => {
  const cdp = makeFakeCdp();
  const session = new PhoneCdpSendSession(cdp);
  await session.open('https://www.wg-gesucht.de/test.html');
  const filled = await session.fill('#message', 'Hello world');
  assert.equal(filled, true);
  const insertCalls = cdp.calls.filter((c: any) => c.method === 'insertText');
  assert.equal(insertCalls.length, 1);
  assert.equal(insertCalls[0].args[1], 'Hello world');
  await session.close();
});

test('PhoneCdpSendSession wait resolves after ms', async () => {
  const cdp = makeFakeCdp();
  const session = new PhoneCdpSendSession(cdp);
  await session.open('https://www.wg-gesucht.de/test.html');
  const start = Date.now();
  await session.wait(50);
  const elapsed = Date.now() - start;
  assert.ok(elapsed >= 40, `wait should take at least 40ms, got ${elapsed}`);
  await session.close();
});

test('PhoneCdpSendWorker translates goto command', async () => {
  const cdp = makeFakeCdp();
  const worker = new Worker(cdp);
  const result = await worker.run('test-agent', ['goto https://www.wg-gesucht.de/test.html'], {});
  assert.equal(result.ok, true);
  const navCalls = cdp.calls.filter((c: any) => c.method === 'navigate');
  assert.ok(navCalls.length >= 1);
});

test('PhoneCdpSendWorker translates wait command', async () => {
  const cdp = makeFakeCdp();
  const worker = new Worker(cdp);
  const result = await worker.run('test-agent', [
    'goto https://www.wg-gesucht.de/test.html',
    'wait 10',
  ], {});
  assert.equal(result.ok, true);
});

test('PhoneCdpSendWorker translates eval command', async () => {
  const cdp = makeFakeCdp();
  const worker = new Worker(cdp);
  const result = await worker.run('test-agent', [
    'goto https://www.wg-gesucht.de/test.html',
    'eval document.title',
  ], {});
  assert.equal(result.ok, true);
  assert.ok(result.outputs && result.outputs.length > 0);
});

test('PhoneCdpSendWorker translates click command', async () => {
  const cdp = makeFakeCdp();
  const worker = new Worker(cdp);
  const result = await worker.run('test-agent', [
    'goto https://www.wg-gesucht.de/test.html',
    'click "#contact-btn"',
  ], {});
  assert.equal(result.ok, true);
  // Worker now uses JS click (el.click()) via evaluate instead of mouse events.
  const jsClickCalls = cdp.calls.filter((c: any) => c.method === 'evaluate' && c.args[1].includes('el.click()') && c.args[1].includes('#contact-btn'));
  assert.equal(jsClickCalls.length, 1);
});

test('PhoneCdpSendWorker translates fill command', async () => {
  const cdp = makeFakeCdp();
  const worker = new Worker(cdp);
  const result = await worker.run('test-agent', [
    'goto https://www.wg-gesucht.de/test.html',
    'fill "#message" "Hello world"',
  ], {});
  assert.equal(result.ok, true);
  const insertCalls = cdp.calls.filter((c: any) => c.method === 'insertText');
  assert.equal(insertCalls.length, 1);
  assert.equal(insertCalls[0].args[1], 'Hello world');
});

test('PhoneCdpSendWorker returns error when click element not found', async () => {
  const cdp = makeFakeCdp({
    evaluate: async (id: string, expr: string) => {
      if (expr === 'document.title') return 'Test Page';
      if (expr.includes('document.body ? document.body.innerText')) return 'Page body text';
      if (expr.includes('location.href')) return 'https://www.wg-gesucht.de/test.html';
      if (expr.includes('document.querySelector')) return null; // element not found
      return null;
    },
  });
  const worker = new Worker(cdp);
  const result = await worker.run('test-agent', [
    'goto https://www.wg-gesucht.de/test.html',
    'click "#missing-btn"',
  ], {});
  assert.equal(result.ok, false);
  assert.equal(result.code, 'tool_error');
});
