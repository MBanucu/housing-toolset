import { extractPageTitle, stripTags } from '../../shared/html.ts';
import { isHumanCheckUrl } from './url.ts';
import type { HumanCheckDetection } from './types.ts';

// The known WG-Gesucht human-check URL path. The browser worker uses the same
// pattern as its blocked URL policy, so a challenge tab is never closed or
// bypassed automatically.
export const HUMAN_CHECK_URL_PATTERNS = ['cuba.html'] as const;

// Known challenge markers. They are matched against the page title and the
// visible page text. The detector never clicks, submits, solves or retries the
// check; it only reports the block.
export const HUMAN_CHECK_TEXTS = [
  'Bitte bestätigen Sie, dass Sie ein Mensch sind',
  'Please confirm that you are a human',
  'Please verify that you are a human',
  'CUBA human verification',
] as const;

export const HUMAN_CHECK_MESSAGE =
  'WG-Gesucht requires a human check (cuba.html). Michael must complete it in Chrome. Agents must not solve, bypass or retry the check.';

export interface HumanCheckInput {
  url?: string | null;
  title?: string | null;
  html?: string | null;
}

function normalizeText(input: string): string {
  return input.toLowerCase().replace(/\u00ad/g, '').replace(/\s+/g, ' ').trim();
}

const NORMALIZED_MARKERS = HUMAN_CHECK_TEXTS.map((text) => normalizeText(text));

export function containsHumanCheckText(input: string | null | undefined): boolean {
  if (!input) return false;
  const normalized = normalizeText(input);
  return NORMALIZED_MARKERS.some((marker) => normalized.includes(marker));
}

export { isHumanCheckUrl };

export function detectHumanCheck(input: HumanCheckInput): HumanCheckDetection {
  const blockedUrl = input.url ?? null;
  const html = input.html ?? null;
  const htmlTitle = html ? extractPageTitle(html) : null;
  const pageTitle = input.title ?? htmlTitle ?? null;
  const markers: string[] = [];

  if (isHumanCheckUrl(blockedUrl)) {
    markers.push('challenge_url:cuba.html');
  }
  if (pageTitle && containsHumanCheckText(pageTitle)) {
    markers.push('challenge_text:title');
  }
  if (html && containsHumanCheckText(stripTags(html))) {
    markers.push('challenge_text:page');
  }

  if (markers.length === 0) {
    return { type: 'ok' };
  }
  return {
    type: 'human_check_required',
    blockedUrl,
    pageTitle,
    markers,
    message: HUMAN_CHECK_MESSAGE,
  };
}
