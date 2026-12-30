// Live send entrypoint helpers for the guarded Kleinanzeigen send path.
//
// The adapter (`send.ts`) takes an injected worker port and page port so
// every test stays offline with fakes. This module provides the production
// ports used by the explicit `send-live` CLI command:
// - the worker port runs exactly one `runBrowserCommands` batch in the named
//   agent tab group (one owned tab, opened once and closed once by the
//   worker);
// - the page port reads the public listing HTML with one plain HTTPS GET, no
//   cookies, no credentials and no login, to re-check liveness, ad id, city,
//   poster and title before the batch. The batch's own contact-button click
//   is the login gate.
//
// Live sending is still off by default: the CLI refuses `send-live` unless
// `HOUSING_TOOLSET_LIVE_SEND=1` is set, and the adapter refuses unless the
// ledger draft is approved with a matching approval binding and hash.

import { runBrowserCommands } from '../../browser/client.ts';
import type { PageReadResult, SendPagePort, SendWorkerPort, WorkerRunResult } from './send.ts';
import { tryParseListingUrl } from './url.ts';

export const LIVE_SEND_ENV = 'HOUSING_TOOLSET_LIVE_SEND';
export const LIVE_SEND_ENABLED_VALUE = '1';

export function isLiveSendEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[LIVE_SEND_ENV] === LIVE_SEND_ENABLED_VALUE;
}

/** One call to `worker.run` is one worker batch in the agent's own tab group. */
export function createWorkerPort(options: { home?: string } = {}): SendWorkerPort {
  return {
    async run(agent, commands, runOptions) {
      const result = await runBrowserCommands(agent, commands, {
        home: options.home,
        blockedUrlPatterns: runOptions.blockedUrlPatterns
      });
      return result as WorkerRunResult;
    }
  };
}

/** Plain public read of one allowlisted listing page. No cookies or auth. */
export function createPublicListingPages(options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {}): SendPagePort {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 20000;
  return {
    async readListingHtml(url: string): Promise<PageReadResult> {
      const ref = tryParseListingUrl(url);
      if (!ref) throw new Error('listing URL is not an allowlisted Kleinanzeigen listing URL');
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetchImpl(ref.url, {
          method: 'GET',
          redirect: 'follow',
          signal: controller.signal,
          headers: {
            accept: 'text/html,application/xhtml+xml',
            'user-agent': 'housing-toolset/0.1 (read-only public listing check)'
          }
        });
        const html = await response.text();
        return { status: response.status, html: html.trim() === '' ? null : html };
      } finally {
        clearTimeout(timer);
      }
    }
  };
}
