// Live send entrypoint helpers for the guarded WG-Gesucht send path.
//
// The adapter (`send.ts`) takes an injected worker port and page port so
// every test stays offline with fakes. This module provides the production
// ports used by the explicit `send-live` CLI command:
// - the worker port runs exactly one `runBrowserCommands` batch in the named
//   agent tab group (one owned tab, opened once and closed once by the
//   worker); the batch opens the listing, the contact form, the conversation
//   list, the matching thread page and reads the verification payload there;
// - the page port reads the public listing HTML with one plain HTTPS GET, no
//   cookies, no credentials and no login, to re-check liveness, listing id,
//   city, title and contact link before the batch. The batch's own pre-click
//   guard is the login and recipient gate.
//
// Live sending is still off by default: the CLI refuses `send-live` unless
// `HOUSING_TOOLSET_LIVE_SEND=1` is set, and the adapter refuses unless the
// ledger draft is approved with a matching approval binding and hash.

import { runBrowserCommands } from '../../browser/client.ts';
import type { PageReadResult, SendPagePort, SendWorkerPort, WorkerRunResult } from './send.ts';
import { tryParseListingUrl } from './url.ts';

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

/** Plain public read of one allowlisted WG-Gesucht listing page. No cookies or auth. */
export function createPublicListingPages(
	options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {}
): SendPagePort {
	const fetchImpl = options.fetchImpl ?? fetch;
	const timeoutMs = options.timeoutMs ?? 20000;
	return {
		async readListingHtml(url: string): Promise<PageReadResult> {
			const ref = tryParseListingUrl(url);
			if (!ref) throw new Error('listing URL is not an allowlisted WG-Gesucht listing URL');
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), timeoutMs);
			try {
				const response = await fetchImpl(ref.url, {
					method: 'GET',
					redirect: 'follow',
					signal: controller.signal,
					headers: {
						accept: 'text/html,application/xhtml+xml',
						'accept-language': 'de-DE,de;q=0.9',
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
