import {
  isValidAgentName,
  releaseHumanCheck,
  resumeHumanCheck,
  runBrowserCommands,
  workerStatus,
} from '../../browser/client.ts';
import type { ClientOptions } from '../../browser/client.ts';
import { detectHumanCheck, HUMAN_CHECK_MESSAGE, HUMAN_CHECK_URL_PATTERNS } from './human-check.ts';
import type { HumanCheckRequired } from './types.ts';
import { isAllowedWgGesuchtPageUrl, tryParseListingUrl } from './url.ts';
import type {
  WorkerErrorResult,
  WorkerHumanCheckResult,
  WorkerReadResult,
  WorkerReleaseResult,
} from './types.ts';

export interface WorkerAdapterOptions {
  /** Housing toolset state directory (defaults to HOUSING_TOOLSET_HOME). */
  home?: string;
  /** Start the worker lazily when it is not running. Off by default. */
  start?: boolean;
  timeoutMs?: number;
}

function errorResult(code: string, message: string, details?: Record<string, unknown>): WorkerErrorResult {
  return details ? { type: 'error', code, message, details } : { type: 'error', code, message };
}

function challengeFromWorker(
  agent: string,
  base: HumanCheckRequired,
  tabId: string | null,
): WorkerHumanCheckResult {
  return {
    ...base,
    message: base.message || HUMAN_CHECK_MESSAGE,
    agent,
    tabId,
  };
}

function detectFromWorker(
  agent: string,
  input: { url?: string | null; title?: string | null; text?: string | null },
  fallbackTabId: string | null,
  fallbackMarkers: string[] = [],
): WorkerHumanCheckResult | null {
  const detection = detectHumanCheck({
    url: input.url ?? null,
    title: input.title ?? null,
    html: input.text ?? null,
  });
  if (detection.type === 'human_check_required') {
    return challengeFromWorker(
      agent,
      {
        ...detection,
        markers: [...new Set([...detection.markers, ...fallbackMarkers])],
      },
      fallbackTabId,
    );
  }
  if (fallbackMarkers.length > 0) {
    return challengeFromWorker(
      agent,
      {
        type: 'human_check_required',
        blockedUrl: input.url ?? null,
        pageTitle: input.title ?? null,
        markers: fallbackMarkers,
        message: HUMAN_CHECK_MESSAGE,
      },
      fallbackTabId,
    );
  }
  return null;
}

function workerCallsOptions(options: WorkerAdapterOptions): ClientOptions {
  return {
    home: options.home,
    start: options.start ?? false,
    timeoutMs: options.timeoutMs,
  };
}

/**
 * Open a listing (or search) page in the agent's one worker-owned tab.
 *
 * The cuba.html pattern is always passed as blocked URL policy, so the worker
 * keeps the single tab open, records `awaitingHuman`, and returns
 * `human_check_required`. No second tab is opened and the check is never
 * solved, bypassed or retried.
 */
export async function readViaBrowserWorker(
  agent: string,
  url: string,
  options: WorkerAdapterOptions = {},
): Promise<WorkerReadResult> {
  if (typeof url !== 'string' || url.trim() === '') {
    return errorResult('validation_error', 'a WG-Gesucht page URL is required');
  }
  if (!isAllowedWgGesuchtPageUrl(url)) {
    return errorResult(
      'validation_error',
      `URL is not an allowed public WG-Gesucht listing or search page: ${url}`,
    );
  }
  const listingRef = tryParseListingUrl(url);
  const canonical = listingRef ? listingRef.url : url;

  const result = await runBrowserCommands(
    agent,
    [`goto ${canonical}`, 'get text'],
    {
      home: options.home,
      start: options.start ?? false,
      timeoutMs: options.timeoutMs,
      blockedUrlPatterns: [...HUMAN_CHECK_URL_PATTERNS],
    },
  );

  const tabId = typeof result.tabId === 'string' ? result.tabId : null;
  const resultUrl = typeof result.url === 'string' ? result.url : canonical;
  const resultTitle = typeof result.title === 'string' ? result.title : null;
  const resultAgent = typeof result.agent === 'string' ? result.agent : agent;
  const output = typeof result.output === 'string' ? result.output : '';

  if (result.ok === true) {
    const challenged = detectFromWorker(resultAgent, { url: resultUrl, title: resultTitle, text: output }, tabId);
    if (challenged) return challenged;
    return {
      type: 'page',
      agent: resultAgent,
      tabId,
      url: resultUrl,
      title: resultTitle,
      text: output,
    };
  }

  if (result.code === 'human_check_required') {
    const challenged = detectFromWorker(
      resultAgent,
      { url: resultUrl, title: resultTitle, text: output },
      tabId,
      ['worker_policy:cuba.html'],
    );
    return challenged!;
  }

  return errorResult(
    String(result.code ?? 'tool_error'),
    String(result.message ?? 'browser worker failed'),
    {
      exitCode: result.exitCode,
      ...(typeof result.tabId === 'string' ? { tabId: result.tabId } : {}),
      ...(typeof result.url === 'string' ? { url: result.url } : {}),
    },
  );
}

/**
 * Continue after Michael solved the human check in Chrome.
 *
 * The worker's held tab is reused (no second tab). If the check is still
 * present, the worker keeps the tab open and blocks again; the adapter returns
 * `human_check_required` and changes nothing else.
 */
export async function resumeViaBrowserWorker(
  agent: string,
  options: WorkerAdapterOptions = {},
): Promise<WorkerReadResult> {
  const status = await workerStatus({ home: options.home, start: false });
  if (!status.running) {
    return errorResult('worker_not_running', 'browser worker is not running; no human check to resume');
  }
  const awaiting = status.awaitingHuman;
  if (!awaiting) {
    return errorResult('no_human_check_awaiting', 'no human check is awaiting handoff');
  }
  if (awaiting.agent !== agent) {
    return errorResult(
      'human_check_owned_by_other_agent',
      `the held tab belongs to ${awaiting.agent}, not ${agent}`,
      { agent: awaiting.agent, tabId: awaiting.tabId, url: awaiting.url, title: awaiting.title },
    );
  }

  const resumed = await resumeHumanCheck(workerCallsOptions(options));
  if (!resumed.ok) {
    return errorResult(
      String(resumed.code ?? 'tool_error'),
      String(resumed.message ?? 'could not resume the held tab'),
      typeof resumed.exitCode === 'number' ? { exitCode: resumed.exitCode } : undefined,
    );
  }
  if (!resumed.resumed) {
    return errorResult('no_human_check_awaiting', 'no human check is awaiting handoff');
  }

  const result = await runBrowserCommands(agent, ['get title', 'get text'], {
    home: options.home,
    start: false,
    timeoutMs: options.timeoutMs,
    blockedUrlPatterns: [...HUMAN_CHECK_URL_PATTERNS],
  });

  const tabId = typeof result.tabId === 'string' ? result.tabId : (awaiting.tabId ?? null);
  const resultUrl = typeof result.url === 'string' ? result.url : awaiting.url;
  const resultTitle = typeof result.title === 'string' ? result.title : (awaiting.title ?? null);
  const resultAgent = typeof result.agent === 'string' ? result.agent : agent;
  const output = typeof result.output === 'string' ? result.output : '';

  if (result.ok === true) {
    const challenged = detectFromWorker(resultAgent, { url: resultUrl, title: resultTitle, text: output }, tabId);
    if (challenged) return challenged;
    return {
      type: 'page',
      agent: resultAgent,
      tabId,
      url: resultUrl,
      title: resultTitle,
      text: output,
    };
  }

  if (result.code === 'human_check_required') {
    const challenged = detectFromWorker(
      resultAgent,
      { url: resultUrl, title: resultTitle, text: output },
      tabId,
      ['worker_policy:cuba.html'],
    );
    return challenged!;
  }

  return errorResult(
    String(result.code ?? 'tool_error'),
    String(result.message ?? 'browser worker failed after resume'),
    {
      exitCode: result.exitCode,
      ...(typeof result.tabId === 'string' ? { tabId: result.tabId } : {}),
      ...(typeof result.url === 'string' ? { url: result.url } : {}),
    },
  );
}

/**
 * Close the held human-check tab after Michael handled it in Chrome.
 * Nothing is closed before handoff: the worker only closes its awaiting tab.
 */
export async function releaseViaBrowserWorker(
  agent: string,
  options: WorkerAdapterOptions = {},
): Promise<WorkerReleaseResult> {
  if (!isValidAgentName(agent)) {
    return errorResult('validation_error', `invalid agent name: ${JSON.stringify(agent)}`);
  }
  const status = await workerStatus({ home: options.home, start: false });
  const awaiting = status.running ? status.awaitingHuman : null;
  if (awaiting && awaiting.agent !== agent) {
    return errorResult(
      'human_check_owned_by_other_agent',
      `the held tab belongs to ${awaiting.agent}, not ${agent}`,
      { agent: awaiting.agent, tabId: awaiting.tabId, url: awaiting.url, title: awaiting.title },
    );
  }
  const result = await releaseHumanCheck(workerCallsOptions(options));
  if (!result.ok) {
    return errorResult(
      String(result.code ?? 'tool_error'),
      String(result.message ?? 'could not release the held tab'),
      typeof result.exitCode === 'number' ? { exitCode: result.exitCode } : undefined,
    );
  }
  return {
    type: 'released',
    released: Boolean(result.released),
    agent: typeof result.agent === 'string' ? result.agent : null,
    tabId: typeof result.tabId === 'string' ? result.tabId : null,
    url: typeof result.url === 'string' ? result.url : null,
  };
}
