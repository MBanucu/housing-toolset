// Ports for the guarded send path.
//
// The real page read (listing and messages page from the worker's logged-in
// session) is not implemented yet: live sending stays blocked. The only
// available configuration is an explicit offline test config, set with
// `HOUSING_TOOLSET_SEND_CONFIG` pointing at a JSON file:
//
//   { "agent": "freebuff-26", "listingHtml": "<path>", "messagesHtml": "<path>" }
//
// The read port then returns those saved HTML files instead of a live page.
// Without the config, send refuses with `send_adapter_unavailable` and does
// not touch the browser worker.

import { readFileSync, statSync } from 'node:fs';
import { isValidAgentName } from '../../browser/protocol.ts';
import { runBrowserCommands } from '../../browser/client.ts';
import type { PageReadResult, SendPagePort, SendWorkerPort } from './send.ts';

export type OfflineSendConfig = {
  agent: string;
  listingHtml: string;
  messagesHtml: string;
};

export type SendPorts = {
  agent: string;
  worker: SendWorkerPort;
  pages: SendPagePort;
};

export function loadSendConfigFromEnv(env: NodeJS.ProcessEnv = process.env): OfflineSendConfig | null {
  const configPath = env.HOUSING_TOOLSET_SEND_CONFIG?.trim();
  if (!configPath) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const raw = parsed as Record<string, unknown>;
  if (typeof raw.agent !== 'string' || !isValidAgentName(raw.agent)) return null;
  if (typeof raw.listingHtml !== 'string' || typeof raw.messagesHtml !== 'string') return null;
  if (!raw.listingHtml.trim() || !raw.messagesHtml.trim()) return null;
  return { agent: raw.agent, listingHtml: raw.listingHtml, messagesHtml: raw.messagesHtml };
}

function readHtmlFile(path: string): PageReadResult {
  if (!path) return { status: 0, html: null };
  try {
    if (!statSync(path).isFile()) return { status: 0, html: null };
    return { status: 200, html: readFileSync(path, 'utf8') };
  } catch {
    return { status: 0, html: null };
  }
}

export function createSendPortsFromConfig(config: OfflineSendConfig, env: NodeJS.ProcessEnv = process.env): SendPorts {
  const worker: SendWorkerPort = {
    async run(agent, commands, options) {
      const home = env.HOUSING_TOOLSET_HOME?.trim() || undefined;
      const result = await runBrowserCommands(agent, commands, {
        home,
        blockedUrlPatterns: options.blockedUrlPatterns
      });
      return {
        ok: Boolean(result.ok),
        code: typeof result.code === 'string' ? result.code : undefined,
        message: typeof result.message === 'string' ? result.message : undefined,
        output: typeof result.output === 'string' ? result.output : undefined,
        url: typeof result.url === 'string' ? result.url : undefined,
        title: typeof result.title === 'string' ? result.title : undefined,
        tabId: typeof result.tabId === 'string' ? result.tabId : undefined,
        exitCode: typeof result.exitCode === 'number' ? result.exitCode : undefined
      };
    }
  };
  const pages: SendPagePort = {
    async readListingHtml(url) {
      return readHtmlFile(config.listingHtml);
    },
    async readMessagesHtml(url) {
      return readHtmlFile(config.messagesHtml);
    }
  };
  return { agent: config.agent, worker, pages };
}
