// Phone CDP backend: page access and guarded sending through Michael's normal
// Chrome profile on the Android phone, via the Chrome DevTools Protocol over
// ADB.
//
// This is an OPTIONAL path next to the NixOS Browser MCP worker. It supports
// read-only page access (readPage, readPageAndCheckElement) and guarded sending
// (PhoneCdpSendSession, PhoneCdpSendWorker) with one background target,
// 960x1040 viewport, consent and human-check stops, and thread verification.
// Guarded sending reuses the existing ledger approval, exact-text hash,
// recipient and listing guards from runGuardedSend.
//
// Design:
// - One background target at a time. The target is created, used and closed
//   within a single operation. Only the target this module creates is closed;
//   Michael's existing tabs are never touched.
// - Existence and bounding-rect checks instead of offsetParent, because
//   offsetParent is null on hidden/background tabs even for visible elements.
// - Viewport is set to 960 x 1040 before any page read, matching the narrow
//   layout the guarded send assumes.
// - Consent and human-check pages are detected and the operation stops
//   instead of solving or bypassing them.

import { containsHumanCheckText, HUMAN_CHECK_TEXTS } from '../platforms/wg-gesucht/human-check.ts';

// ---------------------------------------------------------------------------
// CDP client interface (injectable for tests)
// ---------------------------------------------------------------------------

export interface CdpClient {
  /** Create a new browser target. Returns the target id. */
  createTarget(url: string, background: boolean): Promise<string>;
  /** Close a target by id. Only close targets this module created. */
  closeTarget(targetId: string): Promise<void>;
  /** Navigate a target to a URL and wait for load. */
  navigate(targetId: string, url: string): Promise<void>;
  /** Evaluate a JS expression in a target and return the value. */
  evaluate(targetId: string, expression: string): Promise<unknown>;
  /** Set the viewport dimensions for a target. */
  setViewport(targetId: string, width: number, height: number): Promise<void>;
  /** Click at coordinates using CDP Input.dispatchMouseEvent. */
  click(targetId: string, x: number, y: number): Promise<void>;
  /** Insert text into the focused element using CDP Input.insertText. */
  insertText(targetId: string, text: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// Result types
// ---------------------------------------------------------------------------

export type ElementCheck = {
  exists: boolean;
  /** True when the element has non-zero width and height (bounding rect). */
  hasSize: boolean;
  text: string | null;
};

export type PhoneCdpReadResult =
  | { type: 'page'; url: string; title: string | null; text: string; html: string; targetId: string; elementCheck?: ElementCheck }
  | { type: 'consent_required'; url: string; title: string | null; targetId: string; markers: string[] }
  | { type: 'human_check_required'; url: string; title: string | null; targetId: string; markers: string[] }
  | { type: 'error'; code: string; message: string; targetId: string | null };

export type LoginState = 'logged_in' | 'logged_out' | 'unknown';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const PHONE_CDP_VIEWPORT = { width: 960, height: 1040 } as const;

const CONSENT_MARKERS = [
  'WG-Gesucht needs your consent',
  'Accept all',
] as const;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function isConsentPage(text: string | null | undefined): boolean {
  if (!text) return false;
  const lower = text.toLowerCase();
  return CONSENT_MARKERS.some((marker) => lower.includes(marker.toLowerCase()));
}

export function isHumanCheckPage(url: string | null, title: string | null, text: string | null): boolean {
  if (url && url.includes('cuba.html')) return true;
  if (title && containsHumanCheckText(title)) return true;
  if (text && containsHumanCheckText(text)) return true;
  return false;
}

export function detectLoginState(
  platform: 'wg-gesucht' | 'kleinanzeigen',
  text: string | null,
): LoginState {
  if (!text) return 'unknown';
  const lower = text.toLowerCase();
  if (platform === 'wg-gesucht') {
    // A logged-in page shows 'Mein WG-Gesucht' or 'Abmelden'. A stray
    // 'Anmelden' mention in a registration promo or footer does not make a
    // logged-in page look logged out, so require the absence of the logged-in
    // markers before classifying as logged_out.
    if (lower.includes('mein wg-gesucht') || lower.includes('abmelden')) return 'logged_in';
    if (lower.includes('anmelden') || lower.includes('einloggen')) return 'logged_out';
    // Recipient name present means logged in (contact box shows real name).
    return 'unknown';
  }
  // kleinanzeigen
  if (lower.includes('mein konto') || lower.includes('abmelden') || lower.includes('logout')) return 'logged_in';
  if (lower.includes('einloggen') || lower.includes('anmelden')) return 'logged_out';
  return 'unknown';
}

// ---------------------------------------------------------------------------
// Phone CDP backend
// ---------------------------------------------------------------------------

export class PhoneCdpBackend {
  private readonly cdp: CdpClient;

  constructor(cdp: CdpClient) {
    this.cdp = cdp;
  }

  /**
   * Read a page in a single background target. The target is created, used and
   * closed within this call. Only the target created here is closed.
   *
   * Returns a consent_required or human_check_required result instead of
   * solving or bypassing those pages.
   */
  async readPage(url: string, elementSelector?: string): Promise<PhoneCdpReadResult> {
    let targetId: string | null = null;
    try {
      targetId = await this.cdp.createTarget('about:blank', true);
      await this.cdp.setViewport(targetId, PHONE_CDP_VIEWPORT.width, PHONE_CDP_VIEWPORT.height);
      await this.cdp.navigate(targetId, url);

      const title = await this.cdp.evaluate(targetId, 'document.title') as string | null;
      const text = await this.cdp.evaluate(targetId, 'document.body ? document.body.innerText : ""') as string;
      const html = await this.cdp.evaluate(targetId, 'document.documentElement ? document.documentElement.outerHTML : ""') as string;
      const pageUrl = await this.cdp.evaluate(targetId, 'location.href') as string;

      // Stop on consent pages.
      if (isConsentPage(text)) {
        return { type: 'consent_required', url: pageUrl || url, title: title ?? null, targetId, markers: ['consent_banner'] };
      }

      // Stop on human-check pages.
      if (isHumanCheckPage(pageUrl || url, title ?? null, text)) {
        const markers: string[] = [];
        if (pageUrl && pageUrl.includes('cuba.html')) markers.push('challenge_url:cuba.html');
        if (title && containsHumanCheckText(title)) markers.push('challenge_text:title');
        if (text && containsHumanCheckText(text)) markers.push('challenge_text:page');
        return { type: 'human_check_required', url: pageUrl || url, title: title ?? null, targetId, markers };
      }

      let elementCheck: ElementCheck | undefined;
      if (elementSelector && targetId) {
        elementCheck = await this.checkElement(targetId, elementSelector);
      }
      return { type: 'page', url: pageUrl || url, title: title ?? null, text: text || '', html: html || '', targetId, elementCheck };
    } catch (error: any) {
      return { type: 'error', code: 'tool_error', message: String(error?.message ?? error), targetId };
    } finally {
      if (targetId) {
        try { await this.cdp.closeTarget(targetId); } catch { /* best effort */ }
      }
    }
  }

  /**
   * Check whether an element exists and has non-zero size, using existence
   * and bounding-rect checks (not offsetParent, which is null on hidden tabs).
   */
  /**
   * Combined read-and-check: reads a page and checks an element selector on
   * the same target before it is closed. Keeps the target alive until cleanup.
   */
  async readPageAndCheckElement(url: string, selector: string): Promise<PhoneCdpReadResult> {
    return this.readPage(url, selector);
  }

  async checkElement(targetId: string, selector: string): Promise<ElementCheck> {
    const result = await this.cdp.evaluate(targetId, `
      (function() {
        var el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return { exists: false, hasSize: false, text: null };
        var rect = el.getBoundingClientRect();
        return { exists: true, hasSize: rect.width > 0 && rect.height > 0, text: (el.innerText || el.textContent || '').trim() || null };
      })()
    `) as ElementCheck | null;

    return result ?? { exists: false, hasSize: false, text: null };
  }

  /**
   * Set the viewport to the narrow layout (960 x 1040) required by the
   * guarded send flow.
   */
  async setViewport(targetId: string): Promise<void> {
    await this.cdp.setViewport(targetId, PHONE_CDP_VIEWPORT.width, PHONE_CDP_VIEWPORT.height);
  }

  /**
   * Click an element by selector. Evaluates the element's center coordinates
   * and dispatches a CDP mouse click event. Returns true if the element was
   * found and clicked.
   */
  async clickElement(targetId: string, selector: string): Promise<boolean> {
    const coords = await this.cdp.evaluate(targetId, `
      (function() {
        var el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        var rect = el.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      })()
    `) as { x: number; y: number } | null;
    if (!coords) return false;
    await this.cdp.click(targetId, coords.x, coords.y);
    return true;
  }

  /**
   * Fill a text field by selector. Focuses the element and inserts text.
   */
  async fillField(targetId: string, selector: string, text: string): Promise<boolean> {
    const exists = await this.cdp.evaluate(targetId, `
      (function() {
        var el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        el.focus();
        el.value = '';
        return true;
      })()
    `) as boolean;
    if (!exists) return false;
    await this.cdp.insertText(targetId, text);
    return true;
  }
}

// ---------------------------------------------------------------------------
// Phone CDP send session: keeps one target open for the full send batch.
// ---------------------------------------------------------------------------

export class PhoneCdpSendSession {
  private readonly cdp: CdpClient;
  private targetId: string | null = null;

  constructor(cdp: CdpClient) {
    this.cdp = cdp;
  }

  /** Create a background target, set viewport, and navigate to the initial URL. */
  async open(initialUrl: string): Promise<void> {
    this.targetId = await this.cdp.createTarget('about:blank', true);
    await this.cdp.setViewport(this.targetId, PHONE_CDP_VIEWPORT.width, PHONE_CDP_VIEWPORT.height);
    await this.cdp.navigate(this.targetId, initialUrl);
  }

  /** Navigate the open target to a URL. */
  async navigate(url: string): Promise<void> {
    if (!this.targetId) throw new Error('session not open');
    await this.cdp.navigate(this.targetId, url);
  }

  /** Evaluate a JS expression in the open target. */
  async evaluate(expression: string): Promise<unknown> {
    if (!this.targetId) throw new Error('session not open');
    return this.cdp.evaluate(this.targetId, expression);
  }

  /** Click an element by selector. */
  async click(selector: string): Promise<boolean> {
    if (!this.targetId) throw new Error('session not open');
    const coords = await this.cdp.evaluate(this.targetId, `
      (function() {
        var el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        var rect = el.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      })()
    `) as { x: number; y: number } | null;
    if (!coords) return false;
    await this.cdp.click(this.targetId, coords.x, coords.y);
    return true;
  }

  /** Fill a text field by selector. */
  async fill(selector: string, text: string): Promise<boolean> {
    if (!this.targetId) throw new Error('session not open');
    const exists = await this.cdp.evaluate(this.targetId, `
      (function() {
        var el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        el.focus();
        el.value = '';
        return true;
      })()
    `) as boolean;
    if (!exists) return false;
    await this.cdp.insertText(this.targetId, text);
    return true;
  }

  /** Wait for a number of milliseconds. */
  async wait(ms: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** Read the current page URL, title, and text. */
  async readPage(): Promise<{ url: string; title: string | null; text: string }> {
    if (!this.targetId) throw new Error('session not open');
    const title = await this.cdp.evaluate(this.targetId, 'document.title') as string | null;
    const text = await this.cdp.evaluate(this.targetId, 'document.body ? document.body.innerText : ""') as string;
    const url = await this.cdp.evaluate(this.targetId, 'location.href') as string;
    return { url: url || '', title: title ?? null, text: text || '' };
  }

  /** Check if the current page is a consent or human-check page. */
  async isConsentOrHumanCheck(): Promise<{ consent: boolean; humanCheck: boolean; url: string; title: string | null; text: string }> {
    const { url, title, text } = await this.readPage();
    return {
      consent: isConsentPage(text),
      humanCheck: isHumanCheckPage(url, title, text),
      url,
      title,
      text,
    };
  }

  /** Get the target id (for testing). */
  getTargetId(): string | null {
    return this.targetId;
  }

  /** Close the target. */
  async close(): Promise<void> {
    if (this.targetId) {
      try { await this.cdp.closeTarget(this.targetId); } catch { /* best effort */ }
      this.targetId = null;
    }
  }
}
