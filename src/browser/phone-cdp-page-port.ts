// Phone CDP page port: implements SendPagePort using the phone CDP backend.
// Re-reads the listing HTML through a background target with consent/human-check
// stops.

import type { SendPagePort, PageReadResult } from '../platforms/wg-gesucht/send.ts';
import { PhoneCdpBackend } from './phone-cdp.ts';

export class PhoneCdpPagePort implements SendPagePort {
  private readonly backend: PhoneCdpBackend;

  constructor(backend: PhoneCdpBackend) {
    this.backend = backend;
  }

  async readListingHtml(url: string): Promise<PageReadResult> {
    const result = await this.backend.readPage(url);
    if (result.type === 'consent_required') {
      return { status: 403, html: null };
    }
    if (result.type === 'human_check_required') {
      return { status: 403, html: null };
    }
    if (result.type === 'error') {
      return { status: 0, html: null };
    }
    return { status: 200, html: result.html };
  }
}
