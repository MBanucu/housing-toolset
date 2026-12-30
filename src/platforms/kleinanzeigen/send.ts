// Guarded Kleinanzeigen send path (issue 4).
//
// The send goes through the persistent one-tab browser worker and the
// platform's own contact form. It never calls `/s-anbieter-kontaktieren.json`
// or any other internal endpoint, never reads CSRF values or cookies, and
// never logs secrets. Every state change goes through the SQLite ledger.
//
// The contact button, dialog field and send button selectors below were
// checked read-only against the real logged-in page on 2026-12-30. Live
// sending still stays blocked in the CLI/MCP until Michael gives the go-ahead.
// Tests use an injected worker port and saved HTML.

import { HousingToolsetError } from '../../core/errors.ts';
import { sha256Hex, type HousingLedger, type RequestRecord } from '../../core/ledger.ts';
import { assertTransition } from '../../core/state-machine.ts';
import { classifyKarlsruheLocation } from './city.ts';
import { verifyMessageInThreads } from './messages.ts';
import { parseListingHtml } from './parse.ts';
import { tryParseListingUrl } from './url.ts';

export const MESSAGES_URL = 'https://www.kleinanzeigen.de/m-nachrichten.html';
export const CONTACT_BUTTON_SELECTOR = '#viewad-contact-button';
// The contact form opens in a native <dialog aria-modal="true"> with a
// textarea and a "Nachricht senden" button. The field and button have no
// stable ids; scope to the open dialog. These selectors contain spaces, so
// commands quote them as targets.
export const MESSAGE_FIELD_SELECTOR = 'dialog[aria-modal=true] textarea';
export const SUBMIT_BUTTON_SELECTOR = 'dialog[aria-modal=true] .flex.justify-end.mt-large button';

// URL fragments that mean a bot check is waiting in Chrome. The worker stops
// the batch, keeps the single tab open and returns human_check_required.
export const BLOCKED_URL_PATTERNS = ['captcha', 'cuva', 'cuba'];

const REMOVED_PAGE_PATTERN =
  /Diese Anzeige ist nicht mehr verfügbar|Anzeige wurde gelöscht|Anzeige wurde deaktiviert/i;
const LOGIN_WALL_PATTERN =
  /bitte melde dich an|melde dich an, um eine nachricht|viewad-contact-button-login/i;

export type WorkerRunResult = {
  ok: boolean;
  code?: string;
  message?: string;
  output?: string;
  url?: string;
  title?: string;
  tabId?: string;
  exitCode?: number;
};

export type SendWorkerPort = {
  run(
    agent: string,
    commands: string[],
    options: { blockedUrlPatterns?: string[] }
  ): Promise<WorkerRunResult>;
};

export type PageReadResult = { status: number; html: string | null };

export type SendPagePort = {
  readListingHtml(url: string): Promise<PageReadResult>;
  readMessagesHtml(url: string): Promise<PageReadResult>;
};

export type GuardedSendOptions = {
  agent: string;
  approvalRef?: string;
  actor?: string;
  worker: SendWorkerPort;
  pages: SendPagePort;
};

export type GuardedSendResult = {
  ok: true;
  status: 'verified';
  requestId: string;
  state: 'verified';
  threadUrl: string;
  conversationId: string | null;
  messageId: string | null;
  title: string;
};

function normalizeName(value: string): string {
  return value.replace(/\s+/g, ' ').trim().toLowerCase();
}

export function detectLoginWall(text: string): boolean {
  return LOGIN_WALL_PATTERN.test(text);
}

/** Browser commands that fill the contact form with the exact approved text. */
export function buildSendCommands(listingUrl: string, messageText: string): string[] {
  return [
    `goto ${listingUrl}`,
    `click ${CONTACT_BUTTON_SELECTOR}`,
    `fill ${JSON.stringify(MESSAGE_FIELD_SELECTOR)} ${JSON.stringify(messageText)}`,
    `click ${JSON.stringify(SUBMIT_BUTTON_SELECTOR)}`
  ];
}

async function runWorker(
  worker: SendWorkerPort,
  agent: string,
  commands: string[]
): Promise<WorkerRunResult> {
  try {
    const result = await worker.run(agent, commands, { blockedUrlPatterns: BLOCKED_URL_PATTERNS });
    return result ?? { ok: false, code: 'tool_error', message: 'worker returned no result' };
  } catch (error) {
    return {
      ok: false,
      code: 'tool_error',
      message: error instanceof Error ? error.message : String(error)
    };
  }
}

function failPreSend(
  ledger: HousingLedger,
  record: RequestRecord,
  check: string,
  reason: string,
  actor: string | undefined,
  extra: Record<string, unknown> = {}
): never {
  ledger.markFailed(record.id, { reason: `${check}: ${reason}`, actor });
  throw new HousingToolsetError('pre_send_check_failed', `pre-send check failed (${check}): ${reason}`, {
    requestId: record.id,
    check,
    state: 'failed',
    ...extra
  });
}

function pauseForHuman(
  ledger: HousingLedger,
  record: RequestRecord,
  result: WorkerRunResult,
  fallbackUrl: string,
  stage: string,
  actor: string | undefined
): void {
  const blockedUrl = result.url && /^https?:\/\//.test(result.url) ? result.url : fallbackUrl;
  const pageTitle = result.title ?? '';
  try {
    ledger.recordHumanCheck(record.id, {
      blockedUrl,
      pageTitle,
      reason: `human check page at ${stage}`,
      actor,
      metadata: { stage }
    });
  } catch {
    // A malformed blocked URL must not hide the pause itself.
  }
}

export async function runGuardedSend(
  ledger: HousingLedger,
  id: string,
  options: GuardedSendOptions
): Promise<GuardedSendResult> {
  const record = ledger.get(id);
  if (!record) throw new HousingToolsetError('not_found', `no request with id ${id}`, { id });
  if (record.platform !== 'kleinanzeigen') {
    throw new HousingToolsetError('validation_error', 'guarded send only supports kleinanzeigen requests', {
      platform: record.platform
    });
  }
  const actor = options.actor ?? options.agent;

  // 1. State, approval binding and message hash, before any browser work.
  assertTransition(record.state, 'sending');
  if (!record.approval_ref || !record.approver || !record.approved_at) {
    throw new HousingToolsetError('approval_mismatch', 'approved request has no complete approval binding', {
      requestId: record.id
    });
  }
  if (options.approvalRef !== undefined && options.approvalRef.trim() !== record.approval_ref) {
    throw new HousingToolsetError('approval_mismatch', 'approval reference does not match the bound approval', {
      requestId: record.id
    });
  }
  if (sha256Hex(record.message_text) !== record.message_sha256) {
    throw new HousingToolsetError('approval_mismatch', 'stored message text no longer matches the approved hash', {
      requestId: record.id
    });
  }

  // 2. Allowlisted host and listing URL, before any browser work.
  const ref = tryParseListingUrl(record.listing_url);
  if (!ref) {
    failPreSend(ledger, record, 'url_not_allowed', 'listing URL is not an allowlisted Kleinanzeigen listing URL', actor);
  }
  if (ref.adId !== record.listing_id) {
    failPreSend(ledger, record, 'listing_id_mismatch', 'listing URL ad id differs from the draft listing id', actor, {
      urlAdId: ref.adId,
      listingId: record.listing_id
    });
  }

  // 3. Re-read the listing and check that it is live, in Karlsruhe city and
  //    still by the same poster.
  let listingRead: PageReadResult;
  try {
    listingRead = await options.pages.readListingHtml(ref.url);
  } catch {
    failPreSend(ledger, record, 'listing_read_failed', 'could not re-read the listing page', actor);
  }
  if (!listingRead || listingRead.status !== 200 || !listingRead.html) {
    failPreSend(ledger, record, 'listing_gone', `listing page returned status ${listingRead?.status ?? 'none'}`, actor, {
      httpStatus: listingRead?.status ?? null
    });
  }
  if (REMOVED_PAGE_PATTERN.test(listingRead.html)) {
    failPreSend(ledger, record, 'listing_gone', 'listing page shows that the ad was removed', actor);
  }
  const listing = parseListingHtml(listingRead.html);
  if (!listing.adId || listing.adId !== record.listing_id) {
    failPreSend(ledger, record, 'listing_mismatch', 're-read listing page does not show the draft ad id', actor, {
      pageAdId: listing.adId,
      listingId: record.listing_id
    });
  }
  const city = classifyKarlsruheLocation({
    text: listing.location?.text ?? '',
    city: listing.location?.city ?? ''
  });
  if (city.classification !== 'karlsruhe_city') {
    failPreSend(
      ledger,
      record,
      'outside_karlsruhe',
      `listing location is not confirmed as city of Karlsruhe (${city.classification}: ${city.reason})`,
      actor,
      { classification: city.classification, reason: city.reason }
    );
  }
  if (normalizeName(listing.posterName ?? '') !== normalizeName(record.recipient_name)) {
    failPreSend(ledger, record, 'poster_mismatch', 'poster on the listing page differs from the draft recipient', actor, {
      draftRecipient: record.recipient_name
    });
  }
  if (!listing.title) {
    failPreSend(ledger, record, 'listing_title_missing', 'listing page has no title to verify the thread', actor);
  }
  if (!listing.hasContactForm) {
    failPreSend(ledger, record, 'contact_form_missing', 'listing page has no contact form', actor);
  }

  // 4. Login check from the re-read page. Nothing is clicked or changed.
  if (!listing.isLoggedIn || listing.hasLoginGate) {
    ledger.recordEvent(record.id, {
      event: 'login_required',
      reason: 'listing page shows a login gate or a logged-out state',
      actor,
      metadata: { isLoggedIn: listing.isLoggedIn, hasLoginGate: listing.hasLoginGate }
    });
    throw new HousingToolsetError(
      'login_required',
      'not logged in on Kleinanzeigen; log in in Chrome, then send the same approved draft again',
      { requestId: record.id, state: record.state, isLoggedIn: listing.isLoggedIn, hasLoginGate: listing.hasLoginGate }
    );
  }

  // 5. Open the listing in the one agent tab and check the visible page.
  const opened = await runWorker(options.worker, options.agent, [`goto ${ref.url}`, 'get text']);
  if (!opened.ok) {
    if (opened.code === 'human_check_required') {
      pauseForHuman(ledger, record, opened, ref.url, 'open_listing', actor);
      throw new HousingToolsetError('human_check_required', 'a bot check page is open in Chrome; handle it there', {
        requestId: record.id,
        state: record.state,
        blockedUrl: opened.url ?? ref.url,
        pageTitle: opened.title ?? ''
      });
    }
    ledger.recordEvent(record.id, {
      event: 'send_error',
      reason: `browser worker error before send: ${opened.code ?? 'tool_error'}`,
      actor,
      metadata: { stage: 'open_listing', code: opened.code ?? 'tool_error' }
    });
    ledger.markFailed(record.id, { reason: `browser worker error before send: ${opened.code ?? 'tool_error'}`, actor });
    throw new HousingToolsetError('send_failed', 'browser worker failed before anything was filled or clicked', {
      requestId: record.id,
      state: 'failed',
      code: opened.code ?? 'tool_error'
    });
  }
  if (detectLoginWall(opened.output ?? '')) {
    ledger.recordEvent(record.id, {
      event: 'login_required',
      reason: 'listing page in the browser shows a login wall',
      actor
    });
    throw new HousingToolsetError('login_required', 'not logged in on Kleinanzeigen; log in in Chrome, then send again', {
      requestId: record.id,
      state: record.state
    });
  }

  // 6. Take the approval lock: approved -> sending. A duplicate or concurrent
  //    call fails here, before the form is filled or the send button clicked.
  ledger.beginSend(record.id, { approvalRef: record.approval_ref, actor });

  // 7. Fill the platform's own contact form with the exact approved text and
  //    click the visible send button. The worker owns one tab per batch and
  //    closes it afterwards, so the fill and the click run in the same batch.
  //    From the first command of this batch on, the outcome is uncertain unless
  //    the thread is verified in the platform's own messages page.
  const send = await runWorker(options.worker, options.agent, buildSendCommands(ref.url, record.message_text));
  if (send.code === 'human_check_required') {
    pauseForHuman(ledger, record, send, ref.url, 'send_batch', actor);
    ledger.markSentUnverified(record.id, {
      reason: 'a bot check page appeared while filling or sending; outcome unverified',
      actor
    });
    throw new HousingToolsetError('human_check_required', 'a bot check page is open in Chrome; handle it there', {
      requestId: record.id,
      state: 'sent_unverified',
      blockedUrl: send.url ?? ref.url,
      pageTitle: send.title ?? ''
    });
  }
  if (!send.ok) {
    ledger.recordEvent(record.id, {
      event: 'send_error',
      reason: `browser worker error in the send batch: ${send.code ?? 'tool_error'}`,
      actor,
      metadata: { stage: 'send_batch', code: send.code ?? 'tool_error' }
    });
    ledger.markSentUnverified(record.id, {
      reason: `send batch outcome uncertain: ${send.code ?? 'tool_error'}`,
      actor
    });
    throw new HousingToolsetError(
      'sent_unverified',
      'the send batch failed; the outcome is uncertain and the request is terminal without retry',
      { requestId: record.id, state: 'sent_unverified', code: send.code ?? 'tool_error' }
    );
  }
  ledger.recordEvent(record.id, {
    event: 'send_clicked',
    reason: null,
    actor,
    metadata: { approvalRef: record.approval_ref, messageSha256: record.message_sha256 }
  });

  // 9. Verify in the platform's own messages page. A toast or button state is
  //    never accepted as proof.
  const nav = await runWorker(options.worker, options.agent, [`goto ${MESSAGES_URL}`, 'get text']);
  if (!nav.ok) {
    if (nav.code === 'human_check_required') {
      pauseForHuman(ledger, record, nav, MESSAGES_URL, 'verify_thread', actor);
      ledger.markSentUnverified(record.id, {
        reason: 'a bot check page appeared while opening the messages page; outcome unverified',
        actor
      });
      throw new HousingToolsetError('human_check_required', 'a bot check page is open in Chrome; handle it there', {
        requestId: record.id,
        state: 'sent_unverified',
        blockedUrl: nav.url ?? MESSAGES_URL,
        pageTitle: nav.title ?? ''
      });
    }
    ledger.markSentUnverified(record.id, {
      reason: `could not open the messages page after send: ${nav.code ?? 'tool_error'}`,
      actor
    });
    throw new HousingToolsetError(
      'sent_unverified',
      'the message could not be verified in the messages page; the request is terminal and will not retry',
      { requestId: record.id, state: 'sent_unverified', code: nav.code ?? 'tool_error' }
    );
  }
  if (detectLoginWall(nav.output ?? '')) {
    ledger.markSentUnverified(record.id, {
      reason: 'the messages page showed a login wall; outcome unverified',
      actor
    });
    throw new HousingToolsetError('sent_unverified', 'the messages page showed a login wall; outcome unverified', {
      requestId: record.id,
      state: 'sent_unverified'
    });
  }

  let messagesRead: PageReadResult;
  try {
    messagesRead = await options.pages.readMessagesHtml(MESSAGES_URL);
  } catch {
    messagesRead = { status: 0, html: null };
  }
  const verification =
    messagesRead && messagesRead.status === 200 && messagesRead.html
      ? verifyMessageInThreads(messagesRead.html, {
          recipientName: record.recipient_name,
          listingTitle: listing.title,
          messageText: record.message_text
        })
      : { found: false, threadUrl: null, conversationId: null, messageId: null, reason: 'messages_page_unavailable' };

  if (!verification.found || !verification.threadUrl) {
    const reason = `sent message not found in the messages page (${verification.reason ?? 'not_found'})`;
    ledger.markSentUnverified(record.id, { reason, actor });
    throw new HousingToolsetError(
      'sent_unverified',
      'the send click appeared to work but the thread with the exact message was not found; the request is terminal and will not retry',
      { requestId: record.id, state: 'sent_unverified', reason: verification.reason ?? 'not_found' }
    );
  }

  // 10. Record the thread, then mark verified.
  ledger.markSent(record.id, {
    conversationId: verification.conversationId ?? undefined,
    platformMessageId: verification.messageId ?? undefined,
    actor
  });
  ledger.markVerified(record.id, {
    threadUrl: verification.threadUrl,
    conversationId: verification.conversationId ?? undefined,
    platformMessageId: verification.messageId ?? undefined,
    actor
  });

  return {
    ok: true,
    status: 'verified',
    requestId: record.id,
    state: 'verified',
    threadUrl: verification.threadUrl,
    conversationId: verification.conversationId,
    messageId: verification.messageId,
    title: listing.title
  };
}
