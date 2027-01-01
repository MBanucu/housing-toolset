// Guarded WG-Gesucht send path (issue 6, single-batch live verification).
//
// The send goes through the persistent one-tab browser worker and WG-Gesucht's
// own contact form. It never calls internal endpoints (`/api/`, `/qs.php`,
// `/nachricht-senden.html`), never reads CSRF values or cookies, and never
// logs secrets. Every state change goes through the SQLite ledger.
//
// One send is one worker batch in one tab. A new-contact send opens the
// listing, runs a pre-click guard eval (logged-in contact link and contact box
// with the approved recipient), clicks the contact link, fills the exact
// approved text, clicks the visible send button, opens the conversation list
// at `/nachrichten.html`, opens the matching conversation thread page from the
// list, and reads a bounded verification payload from that thread page in the
// same tab. A `purpose=followup` draft replies inside the existing thread: it
// opens the conversation list, requires one matching ad title, opens the
// thread, runs a pre-send guard (conversation id, ad title, recipient, reply
// field and unique submit button), fills the exact approved text there, clicks
// the reply submit button, and verifies in the same thread. The worker closes
// the owned tab once at the end of the batch.
//
// The real Browser MCP `eval` prints `compactJson(result)` capped at 10,000
// characters by default, and the worker's tool output prefixes it with a
// `✓ eval ...` trace line. The thread verification eval therefore returns a
// small structured payload (conversation id, ad card title/text, the last own
// messages with text and timestamp) that fits that cap; the adapter decodes
// the JSON string or its trace-prefixed form. A truncated or unparseable
// payload ends terminal `sent_unverified`.
//
// A human check (`cuba.html` or challenge text) is never solved, bypassed,
// ticked, retried or continued. The worker keeps the single tab open and the
// request pauses until Michael handles the check in Chrome.
//
// The contact link, message field and submit button selectors below were
// checked read-only against the logged-in WG-Gesucht pages on 2026-12-30.
// The listing has three matching "Nachricht senden" anchors: one in a hidden
// modal, one in `#utilities_rhs`, and one in the hidden `.contact_box_sticky`
// clone. The desktop layout (for example Chrome's default 1920 px window) hides
// the round sticky button and shows the recipient only in the right-hand
// profile box. The send batch therefore overrides the tab viewport to 960x1040
// with CDP before the readiness check, which exposes the sticky button
// `#ad_detail_contact_sticky` and opens `#ad_detail_contact_sticky_modal` with
// the unique modal contact link. The default Browser MCP args enable the `cdp`
// capability.
// The send flow therefore clicks the visible sticky button, waits for the
// modal contact link to become visible, and clicks that unique modal link.
// Both pre-click guards require exactly one visible sticky button, one modal
// contact link, and a visible approved recipient (the narrow layout shows the
// name in `.bottom_contact_box .user_profile_info p.mb0`, the desktop layout in
// `.rhs_contact_information .user_profile_info p.mb0`; `.contact_box_sticky b`
// is accepted only while visible). The contact link still carries the
// `auth_required` class while logged in, so the guards check the visible
// recipient and contact targets, not that class. The thread markup read by
// `messages.ts` and opened from the conversation list was checked read-only on
// the logged-in account on 2026-12-30.

import { detectHumanCheck, HUMAN_CHECK_MESSAGE, HUMAN_CHECK_URL_PATTERNS } from './human-check.ts';
import { HousingToolsetError } from '../../core/errors.ts';
import { sha256Hex, type HousingLedger, type RequestRecord } from '../../core/ledger.ts';
import {
	WG_CONTACT_CLICK_COMMAND_INDEX,
	WG_CONTACT_OPEN_SELECTOR,
	WG_MODAL_CONTACT_LINK_SELECTOR,
	boundedWorkerErrorForAudit,
	parseStrictContactClickProof,
	parseWorkerErrorCommand
} from '../../core/pre-send-recovery.ts';
import { assertTransition } from '../../core/state-machine.ts';
import { parseThreadVerificationPayload, verifyThreadPayload } from './messages.ts';
import { parseListingHtml } from './parse.ts';
import { tryParseListingUrl } from './url.ts';

// Conversation list. The thread page itself is `/nachricht.html?nachrichten-id=<id>`.
export const MESSAGES_URL = 'https://www.wg-gesucht.de/nachrichten.html';

// Selectors checked read-only on the logged-in WG-Gesucht pages on 2026-12-30:
// the narrow layout exposes the sticky button that opens the modal contact
// link; the modal link points to /nachricht-senden/<slug>.<id>.html. The
// contact page has form#messenger_form with textarea#message_input
// (name=content) and a submit button.
export const CONTACT_OPEN_SELECTOR = WG_CONTACT_OPEN_SELECTOR;
export const CONTACT_LINK_SELECTOR = WG_MODAL_CONTACT_LINK_SELECTOR;
export const MESSAGE_FIELD_SELECTOR = '#message_input';
export const SUBMIT_BUTTON_SELECTOR = '#messenger_form button[type=submit]';
// Existing-thread reply form on `/nachricht.html?nachrichten-id=<id>`:
// form#message_input_container with textarea#message_input and one visible
// submit button. Checked read-only on four logged-in threads on 2027-01-01.
export const REPLY_MESSAGE_FIELD_SELECTOR = '#message_input';
export const REPLY_SUBMIT_BUTTON_SELECTOR = '#message_input_container button[type=submit]';

export const WG_VIEWPORT_COMMAND =
	'cdp Emulation.setDeviceMetricsOverride {"width":960,"height":1040,"deviceScaleFactor":1,"mobile":false}';
export const READINESS_TIMEOUT_MS = 3000;
export const MODAL_READINESS_TIMEOUT_MS = 3000;
export const PRE_SEND_READY_TIMEOUT_MARKER = 'PRE_SEND_READY_TIMEOUT';
// Eval markers let the fake daemon and tests identify readiness/modal checks.
export const CONTACT_READY_MARKER = 'WGG_CONTACT_READY';
export const CONTACT_MODAL_GUARD_MARKER = 'WGG_CONTACT_MODAL_GUARD';

const VISIBLE_HELPER =
	'(el)=>{if(!el)return false;const r=el.getBoundingClientRect();const s=getComputedStyle(el);return r.width>0&&r.height>0&&s.display!=="none"&&s.visibility!=="hidden"&&s.opacity!=="0"}';

// Event-driven readiness after goto: wait for the page to finish loading and
// for the visible sticky contact button plus the modal contact link to exist.
// Uses the load/readystatechange events and a MutationObserver, not a fixed
// sleep or polling. The timeout throws a pre-click marker that the adapter
// releases back to approved instead of ending terminal sent_unverified.
export function buildReadinessCommand(timeoutMs: number = READINESS_TIMEOUT_MS): string {
	return `eval (async ()=>{/* ${CONTACT_READY_MARKER} */const timeoutMs=${timeoutMs};const visible=${VISIBLE_HELPER};const openSel=${JSON.stringify(CONTACT_OPEN_SELECTOR)};const linkSel=${JSON.stringify(CONTACT_LINK_SELECTOR)};const ready=()=>document.readyState==="complete"&&visible(document.querySelector(openSel))&&!!document.querySelector(linkSel);if(ready())return "contact_ready";const ok=await new Promise((resolve)=>{let done=false;const finish=(value)=>{if(done)return;done=true;observer.disconnect();window.removeEventListener("load",onLoad);document.removeEventListener("readystatechange",onLoad);clearTimeout(timer);resolve(value)};const check=()=>{if(ready())finish(true)};const onLoad=check;const observer=new MutationObserver(check);if(document.documentElement)observer.observe(document.documentElement,{childList:true,subtree:true,attributes:true,attributeFilter:["class","style","hidden","aria-hidden"]});window.addEventListener("load",onLoad);document.addEventListener("readystatechange",onLoad);const timer=setTimeout(()=>finish(ready()),timeoutMs);check()});if(!ok)throw new Error("${PRE_SEND_READY_TIMEOUT_MARKER}");return "contact_ready"})()`;
}

// Guard before any click: the logged-in listing must show exactly one sticky
// contact button, exactly one modal contact link, and a visible approved
// recipient name. At 960 px the recipient is in `.bottom_contact_box`; on
// desktop it is in `.rhs_contact_information`. On a logged-out page the
// contact box shows "Private:r Nutzer:in" instead of the name, so the guard
// throws and the worker stops the batch before any click. The adapter maps
// this marker to `login_required` (or the readiness timeout marker) and
// releases the draft back to `approved`.
export const PRE_SEND_GUARD_MARKER = 'PRE_SEND_LOGIN_REQUIRED';
// Marks the list-page eval that opens the matching conversation thread. The
// eval schedules the link click on the current tab; the following wait lets
// the thread page load before the verification eval reads it.
export const OPEN_THREAD_MARKER = 'WGG_OPEN_THREAD';
// Thrown by the list-page eval when no conversation matches the ad title.
// The send click already happened, so the adapter ends terminal
// `sent_unverified`.
export const THREAD_NOT_FOUND_MARKER = 'POST_SEND_THREAD_NOT_FOUND';
// Existing-thread reply flow: list match must be unique before any click; the
// thread pre-send guard checks the conversation id, ad title and recipient, the
// visible reply textarea and one visible submit button before any fill or
// click. Both failures are pre-send and release the draft back to approved.
export const OPEN_REPLY_THREAD_MARKER = 'WGG_OPEN_REPLY_THREAD';
export const REPLY_THREAD_NOT_UNIQUE_MARKER = 'PRE_SEND_REPLY_THREAD_NOT_FOUND';
export const REPLY_PRE_SEND_GUARD_MARKER = 'PRE_SEND_REPLY_GUARD_FAILED';
// Command index of the reply submit click in buildReplyCommands; failures at a
// lower index cannot have reached the platform.
export const WG_REPLY_SUBMIT_COMMAND_INDEX = 6;

export const CONTACT_WAIT_MS = 3000;
export const SEND_WAIT_MS = 3000;
export const LIST_WAIT_MS = 3500;
export const THREAD_WAIT_MS = 3500;
// One extra short wait and read: if the thread page is still loading, the
// first read sees the list page and the second read after this wait gets the
// thread payload instead of ending terminal sent_unverified.
export const THREAD_RETRY_WAIT_MS = 2500;
// Per-message preview cap keeps the bounded payload inside the daemon's
// 10,000-character eval cap. The full normalized text is also hashed in the
// browser (SHA-256) with its length, so approved messages up to the ledger
// limit (20,000 characters) verify without returning their full text. Only the
// last own message is hashed; an older own message is returned only when it is
// short enough (1000 characters).
export const THREAD_MESSAGE_TEXT_CAP = 4000;
export const THREAD_OLDER_MESSAGE_TEXT_CAP = 1000;

export function buildPreSendGuardCommand(recipientName: string): string {
	const wanted = normalizeName(recipientName);
	return `eval (()=>{const openSel=${JSON.stringify(CONTACT_OPEN_SELECTOR)};const linkSel=${JSON.stringify(CONTACT_LINK_SELECTOR)};const visible=${VISIBLE_HELPER};const openers=[...document.querySelectorAll(openSel)];if(openers.length!==1||!visible(openers[0])){throw new Error('${PRE_SEND_GUARD_MARKER}')}const links=[...document.querySelectorAll(linkSel)];if(links.length!==1){throw new Error('${PRE_SEND_GUARD_MARKER}')}const names=[...document.querySelectorAll('.rhs_contact_information .user_profile_info p.mb0, .bottom_contact_box .user_profile_info p.mb0, .contact_box_sticky b, .user_profile_info b')].filter(visible);const norm=(v)=>String(v||'').replace(/\\s+/g,' ').trim().toLowerCase();if(!names.some((el)=>norm(el.textContent).includes(${JSON.stringify(wanted)}))){throw new Error('${PRE_SEND_GUARD_MARKER}')}return 'contact_ready'})()`;
}

// After the visible sticky button is clicked, wait (with MutationObserver and a
// bounded timeout) until the modal contact link is visible, then re-check the
// visible approved recipient and that the modal link is the unique visible
// contact target. This prevents clicking a hidden link or a wrong recipient if
// the modal did not open or the recipient changed during the transition.
export function buildModalContactGuardCommand(
	recipientName: string,
	timeoutMs: number = MODAL_READINESS_TIMEOUT_MS
): string {
	const wanted = normalizeName(recipientName);
	return `eval (async ()=>{/* ${CONTACT_MODAL_GUARD_MARKER} */const timeoutMs=${timeoutMs};const visible=${VISIBLE_HELPER};const linkSel=${JSON.stringify(CONTACT_LINK_SELECTOR)};const namesSel='.rhs_contact_information .user_profile_info p.mb0, .bottom_contact_box .user_profile_info p.mb0, .contact_box_sticky b, .user_profile_info b';const norm=(v)=>String(v||'').replace(/\\s+/g,' ').trim().toLowerCase();const ready=()=>visible(document.querySelector(linkSel));if(!ready()){const ok=await new Promise((resolve)=>{let done=false;const finish=(value)=>{if(done)return;done=true;observer.disconnect();clearTimeout(timer);resolve(value)};const check=()=>{if(ready())finish(true)};const observer=new MutationObserver(check);if(document.documentElement)observer.observe(document.documentElement,{childList:true,subtree:true,attributes:true,attributeFilter:["class","style","hidden","aria-hidden"]});const timer=setTimeout(()=>finish(ready()),timeoutMs);check()});if(!ok)throw new Error("${PRE_SEND_READY_TIMEOUT_MARKER}");}const links=[...document.querySelectorAll(linkSel)];if(links.length!==1||!visible(links[0]))throw new Error('${PRE_SEND_GUARD_MARKER}');const names=[...document.querySelectorAll(namesSel)].filter(visible);if(!names.some((el)=>norm(el.textContent).includes(${JSON.stringify(wanted)})))throw new Error('${PRE_SEND_GUARD_MARKER}');return "contact_modal_ready"})()`;
}

export function buildOpenThreadCommand(listingTitle: string): string {
	const wanted = normalizeSpace(listingTitle).toLowerCase();
	return `eval (()=>{/* ${OPEN_THREAD_MARKER} */const want=${JSON.stringify(wanted)};const norm=(v)=>String(v||'').replace(/\\u00a0/g,' ').replace(/\\s+/g,' ').trim().toLowerCase();const pref=(v)=>norm(v).replace(/[\\u2026.]+$/,'').slice(0,40);const items=[...document.querySelectorAll('div.panel-body[data-conversation_id]')];for(const item of items){const titleEl=item.querySelector('.conversations_list_ad_title');const t=norm(titleEl?titleEl.textContent:'');const match=t&&(t.includes(want)||want.includes(t)||(pref(t).length>=20&&pref(t)===pref(want)));if(!match)continue;const link=item.querySelector('a.link-conversation-list[href*="/nachricht.html"]');if(!link)continue;setTimeout(()=>link.click(),100);return {opened:true,conversationId:item.getAttribute('data-conversation_id')}}throw new Error('${THREAD_NOT_FOUND_MARKER}')})()`;
}

// Existing-thread reply path: open the conversation list, find exactly one
// conversation whose ad title matches, click it, then guard the open thread
// before any fill or click. The unique-match requirement stops a duplicate ad
// title from selecting an arbitrary conversation. The pre-send guard checks the
// hidden conversation id (digits only and equal to the URL parameter), the ad
// card title, the approved recipient in the ad card text, a visible reply
// textarea and one visible submit button. On failure the worker stops before
// any fill or click and `runGuardedSend` releases `sending -> approved` with a
// `pre_send_check_failed` audit row.
export function buildOpenReplyThreadCommand(listingTitle: string): string {
	const wanted = normalizeSpace(listingTitle).toLowerCase();
	return `eval (()=>{/* ${OPEN_REPLY_THREAD_MARKER} */const want=${JSON.stringify(wanted)};const norm=(v)=>String(v||'').replace(/\\\\u00a0/g,' ').replace(/\\\\s+/g,' ').trim().toLowerCase();const pref=(v)=>norm(v).replace(/[\\\\u2026.]+$/,'').slice(0,40);const items=[...document.querySelectorAll('div.panel-body[data-conversation_id]')];const matches=[];for(const item of items){const titleEl=item.querySelector('.conversations_list_ad_title');const t=norm(titleEl?titleEl.textContent:'');const match=t&&(t.includes(want)||want.includes(t)||(pref(t).length>=20&&pref(t)===pref(want)));if(!match)continue;const link=item.querySelector('a.link-conversation-list[href*="/nachricht.html"]');if(!link)continue;matches.push({item,link})}if(matches.length!==1)throw new Error('${REPLY_THREAD_NOT_UNIQUE_MARKER}');const {item,link}=matches[0];setTimeout(()=>link.click(),100);return {opened:true,conversationId:item.getAttribute('data-conversation_id')}})()`;
}

export function buildReplyPreSendGuardCommand(recipientName: string, listingTitle: string): string {
	const wantedName = normalizeName(recipientName);
	const wantedTitle = normalizeSpace(listingTitle).toLowerCase();
	return `eval (()=>{/* ${REPLY_PRE_SEND_GUARD_MARKER} */const visible=${VISIBLE_HELPER};const norm=(v)=>String(v||'').replace(/\\\\u00a0/g,' ').replace(/\\\\s+/g,' ').trim().toLowerCase();const wantTitle=${JSON.stringify(wantedTitle)};const wantName=${JSON.stringify(wantedName)};const fail=()=>{throw new Error('${REPLY_PRE_SEND_GUARD_MARKER}')};if(location.pathname!=='/nachricht.html')fail();const conv=document.querySelector('#message_input_container input#conversation_id')||document.querySelector('input#conversation_id');const convId=conv?String(conv.value||'').trim():'';if(!convId||convId.length>20||![...convId].every((c)=>c>='0'&&c<='9'))fail();const urlId=new URLSearchParams(location.search).get('nachrichten-id');if(urlId!==convId)fail();const card=document.querySelector('.conversation_ad_card');if(!card)fail();const titleEl=card.querySelector('.conversation_ad_card_title');const title=titleEl?norm(titleEl.innerText||titleEl.textContent||''):'';if(!title||!(title===wantTitle||title.includes(wantTitle)||wantTitle.includes(title)))fail();const cardText=norm(card.innerText||card.textContent||'');if(!cardText.includes(wantName))fail();const field=document.querySelector('#message_input_container textarea#message_input');if(!field||!visible(field))fail();const buttons=[...document.querySelectorAll('#message_input_container button[type=submit]')];if(buttons.length!==1||!visible(buttons[0]))fail();return {conversationId:convId,titleReady:true,replyReady:true}})()`;
}

// Bounded verification payload from the open thread page in the same tab: the
// hidden conversation id, the ad card title and text (recipient), the last own
// (`my_message`) message with a 4000-character text preview, full normalized
// length and SHA-256, and the timestamp of its message group. The previous own
// message is returned only when it is at most 1000 characters (one
// `.last_message_selector` group can hold several message divs, for example a
// message with attachments). The preview keeps the worst-case payload inside
// the daemon's 10,000-character eval cap; the full-text digest verifies
// approved messages up to the ledger's 20,000-character limit. JSON-encoded by
// the daemon's compactJson; no tokens, cookies or account identifiers are read.
export const THREAD_VERIFICATION_EVAL_COMMAND =
	String.raw`eval (async()=>{const norm=(v)=>String(v||'').replace(/\\u00a0/g,' ').replace(/\\r\\n/g,'\\n').split('\\n').map((l)=>l.replace(/[ \\t]+$/g,'')).join('\\n').trim();const space=(v)=>String(v||'').replace(/\\s+/g,' ').trim();const sha=async(v)=>{if(typeof crypto==='undefined'||!crypto.subtle||typeof TextEncoder==='undefined')return '';const d=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(v));return Array.from(new Uint8Array(d)).map((b)=>b.toString(16).padStart(2,'0')).join('')};const conv=document.querySelector('input#conversation_id');const card=document.querySelector('.conversation_ad_card');const titleEl=card?card.querySelector('.conversation_ad_card_title'):null;const adCardText=card?space(card.innerText||card.textContent||'').slice(0,500):'';const title=titleEl?space(titleEl.innerText||titleEl.textContent||'').slice(0,300):'';const own=[];for(const block of Array.from(document.querySelectorAll('#messages_container .last_message_selector'))){const tsEl=block.querySelector('#message_timestamp');const timestamp=space(tsEl?tsEl.innerText||tsEl.textContent||'':'').slice(0,60);for(const el of Array.from(block.querySelectorAll('div[id^="last_message_id_"]'))){if(!el.classList.contains('message')||!el.classList.contains('my_message'))continue;const textEl=el.querySelector('.message_text');if(!textEl)continue;const id=(el.id||'').replace(/^last_message_id_/,'').slice(0,30);own.push({id,text:norm(textEl.innerText||textEl.textContent||''),timestamp})}}const messages=[];const last=own[own.length-1];if(last){const older=own.length>1?own[own.length-2]:null;if(older&&older.text.length<=1000)messages.push(older);const digest=await sha(last.text);const entry={id:last.id,text:last.text.slice(0,4000),textLength:last.text.length,timestamp:last.timestamp};if(digest)entry.textSha256=digest;messages.push(entry)}return {conversationId:conv?String(conv.value||'').trim().slice(0,30):'',title,adCardText,messages}})()`;

// The worker stops the batch, keeps the single tab open and returns
// human_check_required when one of these URL patterns is reached.
export const BLOCKED_URL_PATTERNS = [...HUMAN_CHECK_URL_PATTERNS];

const REMOVED_PAGE_PATTERN =
	/Diese Anzeige ist nicht mehr verfügbar|Anzeige wurde gelöscht|Anzeige ist deaktiviert|nicht mehr online/i;
const LOGIN_WALL_PATTERN = /bitte melde dich an|melde dich an, um|einloggen, um eine nachricht/i;

export type WorkerRunResult = {
	ok: boolean;
	code?: string;
	message?: string;
	output?: string;
	outputs?: string[];
	url?: string;
	title?: string;
	tabId?: string;
	exitCode?: number;
	/** Structured index of the command that failed (0-based). Preferred over
	 * message parsing when present. */
	failedCommandIndex?: number | null;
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
};

// `logged-in` requires the re-read listing HTML to show the logged-in state
// and poster name (saved or browser-authenticated HTML). `public` is for the
// live entrypoint, where the re-read is one plain public HTTP GET without
// cookies: it still checks liveness, listing id, city, title and (for a
// new-contact draft) a contact link, and the batch's own pre-click guard is the
// login and recipient gate (a logged-out page hides the recipient name, so the
// guard stops the batch before the contact link is clicked). A followup does
// not need the contact link because it replies inside the existing thread.
export type ListingCheckMode = 'logged-in' | 'public';

export type GuardedSendOptions = {
	agent: string;
	approvalRef?: string;
	actor?: string;
	worker: SendWorkerPort;
	pages: SendPagePort;
	listingCheck?: ListingCheckMode;
};

export type GuardedSendResult = {
	ok: true;
	status: 'verified';
	requestId: string;
	state: 'verified';
	threadUrl: string;
	conversationId: string | null;
	messageId: string | null;
	messageTimestamp: string | null;
	title: string;
};

function normalizeSpace(value: string): string {
	return value.replace(/\s+/g, ' ').trim();
}

function normalizeName(value: string): string {
	return normalizeSpace(value).toLowerCase();
}

export function detectLoginWall(text: string): boolean {
	return LOGIN_WALL_PATTERN.test(text);
}

/** Browser commands that guard, fill and send the contact form, then verify the thread. */
export function buildSendCommands(
	listingUrl: string,
	messageText: string,
	recipientName: string,
	listingTitle: string
): string[] {
	return [
		`goto ${listingUrl}`,
		WG_VIEWPORT_COMMAND,
		buildReadinessCommand(),
		buildPreSendGuardCommand(recipientName),
		`click ${JSON.stringify(CONTACT_OPEN_SELECTOR)}`,
		buildModalContactGuardCommand(recipientName),
		`click ${JSON.stringify(CONTACT_LINK_SELECTOR)}`,
		`wait ${CONTACT_WAIT_MS}`,
		`fill ${JSON.stringify(MESSAGE_FIELD_SELECTOR)} ${JSON.stringify(messageText)}`,
		`click ${JSON.stringify(SUBMIT_BUTTON_SELECTOR)}`,
		`wait ${SEND_WAIT_MS}`,
		`goto ${MESSAGES_URL}`,
		`wait ${LIST_WAIT_MS}`,
		buildOpenThreadCommand(listingTitle),
		`wait ${THREAD_WAIT_MS}`,
		THREAD_VERIFICATION_EVAL_COMMAND,
		`wait ${THREAD_RETRY_WAIT_MS}`,
		THREAD_VERIFICATION_EVAL_COMMAND
	];
}

/** Browser commands for a followup inside an existing conversation thread. */
export function buildReplyCommands(
	messageText: string,
	recipientName: string,
	listingTitle: string
): string[] {
	return [
		`goto ${MESSAGES_URL}`,
		`wait ${LIST_WAIT_MS}`,
		buildOpenReplyThreadCommand(listingTitle),
		`wait ${THREAD_WAIT_MS}`,
		buildReplyPreSendGuardCommand(recipientName, listingTitle),
		`fill ${JSON.stringify(REPLY_MESSAGE_FIELD_SELECTOR)} ${JSON.stringify(messageText)}`,
		`click ${JSON.stringify(REPLY_SUBMIT_BUTTON_SELECTOR)}`,
		`wait ${SEND_WAIT_MS}`,
		`goto ${MESSAGES_URL}`,
		`wait ${LIST_WAIT_MS}`,
		buildOpenThreadCommand(listingTitle),
		`wait ${THREAD_WAIT_MS}`,
		THREAD_VERIFICATION_EVAL_COMMAND,
		`wait ${THREAD_RETRY_WAIT_MS}`,
		THREAD_VERIFICATION_EVAL_COMMAND
	];
}

/** True when the reply batch stopped at the list match or thread guard before fill/click. */
export function isReplyPreSendGateFailure(result: WorkerRunResult): boolean {
	if (result.ok) return false;
	const text = `${result.message ?? ''}\n${result.output ?? ''}`;
	return text.includes(REPLY_PRE_SEND_GUARD_MARKER) || text.includes(REPLY_THREAD_NOT_UNIQUE_MARKER);
}

/** The verification payload is the last output of the single send batch. */
// Record where a failed batch stopped so a narrow pre-send recovery can be
// checked later from the audit trail. Only a failure at the contact-link click
// rejected by strict mode, or before that click, counts as a pre-send proof.
export function classifySendBatchFailure(
	result: WorkerRunResult,
	commands: string[],
	messageText: string
): {
	failedCommandIndex: number | null;
	failedCommandKind: string | null;
	failureStage: 'before_contact_click' | 'contact_click_not_executed' | 'after_contact_click' | 'unknown';
	preSendProof: boolean;
	workerStep: number | null;
	workerError: string;
} {
	const raw = String(result.message ?? '');
	let clean = raw;
	if (messageText) {
		clean = clean.split(messageText).join('[message text redacted]');
	}
	const workerError = boundedWorkerErrorForAudit(clean);
	const parsed = parseWorkerErrorCommand(raw);
	let failedCommandIndex: number | null = null;
	let failedCommandKind: string | null = parsed?.kind || null;
	// Prefer the structured failedCommandIndex from the worker when present.
	if (typeof result.failedCommandIndex === 'number' && result.failedCommandIndex >= 0) {
		failedCommandIndex = result.failedCommandIndex;
		if (failedCommandIndex < commands.length) {
			failedCommandKind = commands[failedCommandIndex].split(/\s+/, 1)[0] ?? failedCommandKind;
		}
	} else if (parsed) {
		const truncated = parsed.command.endsWith('…');
		const withoutEllipsis = truncated ? parsed.command.slice(0, -1) : parsed.command;
		const index = commands.findIndex((command) =>
			command === parsed.command || (truncated && command.startsWith(withoutEllipsis))
		);
		if (index >= 0) {
			failedCommandIndex = index;
			failedCommandKind = commands[index].split(/\s+/, 1)[0] ?? failedCommandKind;
		}
	}
	const strictProof = parseStrictContactClickProof(raw);
	let failureStage: 'before_contact_click' | 'contact_click_not_executed' | 'after_contact_click' | 'unknown' =
		'unknown';
	let preSendProof = false;
	if (strictProof && failedCommandIndex === WG_CONTACT_CLICK_COMMAND_INDEX) {
		failureStage = 'contact_click_not_executed';
		preSendProof = true;
	} else if (
		failedCommandIndex !== null &&
		failedCommandIndex >= 0 &&
		failedCommandIndex < WG_CONTACT_CLICK_COMMAND_INDEX
	) {
		failureStage = 'before_contact_click';
		preSendProof = true;
	} else if (failedCommandIndex !== null && failedCommandIndex > WG_CONTACT_CLICK_COMMAND_INDEX) {
		failureStage = 'after_contact_click';
	}
	return {
		failedCommandIndex,
		failedCommandKind,
		failureStage,
		preSendProof,
		workerStep: parsed?.step ?? null,
		workerError
	};
}

export type ReplyBatchFailure = {
	failedCommandIndex: number | null;
	failedCommandKind: string | null;
	failureStage: 'before_reply_submit' | 'reply_submit_uncertain' | 'after_reply_submit' | 'unknown';
	preSendProof: boolean;
	workerStep: number | null;
	workerError: string;
};

/** Locate a failed command in the reply batch; indices below the submit click cannot have sent. */
export function classifyReplyBatchFailure(
	result: WorkerRunResult,
	commands: string[],
	messageText: string
): ReplyBatchFailure {
	const base = classifySendBatchFailure(result, commands, messageText);
	const index = base.failedCommandIndex;
	const beforeSubmit = index !== null && index >= 0 && index < WG_REPLY_SUBMIT_COMMAND_INDEX;
	let failureStage: ReplyBatchFailure['failureStage'] = 'unknown';
	if (beforeSubmit) failureStage = 'before_reply_submit';
	else if (index === WG_REPLY_SUBMIT_COMMAND_INDEX) failureStage = 'reply_submit_uncertain';
	else if (index !== null && index > WG_REPLY_SUBMIT_COMMAND_INDEX) failureStage = 'after_reply_submit';
	return {
		failedCommandIndex: base.failedCommandIndex,
		failedCommandKind: base.failedCommandKind,
		failureStage,
		preSendProof: beforeSubmit,
		workerStep: base.workerStep,
		workerError: base.workerError
	};
}

export function extractVerificationOutput(result: WorkerRunResult): string | null {
	if (Array.isArray(result.outputs) && result.outputs.length > 0) {
		const last = result.outputs[result.outputs.length - 1];
		return typeof last === 'string' && last.trim() !== '' ? last : null;
	}
	return typeof result.output === 'string' && result.output.trim() !== '' ? result.output : null;
}

/** True when the batch stopped at pre-click readiness or a guard before any click. */
export function isLoginGateFailure(result: WorkerRunResult): boolean {
	if (result.ok) return false;
	const text = `${result.message ?? ''}\n${result.output ?? ''}`;
	return text.includes(PRE_SEND_GUARD_MARKER) || text.includes(PRE_SEND_READY_TIMEOUT_MARKER);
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

// A pre-send check failed before any browser work: nothing was clicked or
// sent. Record an audit row on the approved draft and leave it approved so a
// corrected draft (for example a fixed recipient after poster_mismatch) can be
// sent again without creating a new draft or contact.
function failPreSend(
	ledger: HousingLedger,
	record: RequestRecord,
	check: string,
	reason: string,
	actor: string | undefined,
	extra: Record<string, unknown> = {}
): never {
	ledger.recordEvent(record.id, {
		event: 'pre_send_check_failed',
		reason: `${check}: ${reason}`,
		actor,
		metadata: { check, ...extra }
	});
	throw new HousingToolsetError('pre_send_check_failed', `pre-send check failed (${check}): ${reason}`, {
		requestId: record.id,
		check,
		state: record.state,
		...extra
	});
}

type ChallengeInfo = { blockedUrl: string; pageTitle: string };

function challengeFromWorker(result: WorkerRunResult, fallbackUrl: string): ChallengeInfo | null {
	const url = result.url && /^https?:\/\//.test(result.url) ? result.url : null;
	const detection = detectHumanCheck({
		url,
		title: result.title ?? null,
		html: result.output ?? null
	});
	if (result.code === 'human_check_required' || detection.type === 'human_check_required') {
		return {
			blockedUrl: url ?? fallbackUrl,
			pageTitle: result.title?.trim() || 'WG-Gesucht human check'
		};
	}
	return null;
}

function pauseForHuman(
	ledger: HousingLedger,
	record: RequestRecord,
	challenge: ChallengeInfo,
	stage: string,
	actor: string | undefined
): void {
	try {
		ledger.recordHumanCheck(record.id, {
			blockedUrl: challenge.blockedUrl,
			pageTitle: challenge.pageTitle,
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
	if (record.platform !== 'wg-gesucht') {
		throw new HousingToolsetError('validation_error', 'guarded send only supports wg-gesucht requests', {
			platform: record.platform
		});
	}
	const actor = options.actor ?? options.agent;
	const listingCheck: ListingCheckMode = options.listingCheck ?? 'logged-in';
	const isFollowup = record.purpose === 'followup';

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
		failPreSend(ledger, record, 'url_not_allowed', 'listing URL is not an allowlisted WG-Gesucht listing URL', actor);
	}
	if (ref.listingId !== record.listing_id) {
		failPreSend(ledger, record, 'listing_id_mismatch', 'listing URL id differs from the draft listing id', actor, {
			urlListingId: ref.listingId,
			listingId: record.listing_id
		});
	}

	// 3. Re-read the listing and check that it is live, in Karlsruhe city and
	//    still by the same poster (when the page shows a poster name).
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
	let parsedListing;
	try {
		parsedListing = parseListingHtml(listingRead.html, { url: ref.url });
	} catch {
		failPreSend(ledger, record, 'listing_mismatch', 're-read listing page is not a WG-Gesucht listing page', actor);
	}
	if (parsedListing.type === 'human_check_required') {
		const challenge: ChallengeInfo = {
			blockedUrl:
				parsedListing.blockedUrl && /^https?:\/\//.test(parsedListing.blockedUrl) ? parsedListing.blockedUrl : ref.url,
			pageTitle: parsedListing.pageTitle?.trim() || 'WG-Gesucht human check'
		};
		pauseForHuman(ledger, record, challenge, 'read_listing', actor);
		throw new HousingToolsetError('human_check_required', HUMAN_CHECK_MESSAGE, {
			requestId: record.id,
			state: record.state,
			blockedUrl: challenge.blockedUrl,
			pageTitle: challenge.pageTitle
		});
	}
	const listing = parsedListing.listing;
	if (!listing.listingId || listing.listingId !== record.listing_id) {
		failPreSend(ledger, record, 'listing_mismatch', 're-read listing page does not show the draft listing id', actor, {
			pageListingId: listing.listingId,
			listingId: record.listing_id
		});
	}
	if (listing.cityCheck.classification !== 'karlsruhe_city') {
		failPreSend(
			ledger,
			record,
			'outside_karlsruhe',
			`listing location is not confirmed as city of Karlsruhe (${listing.cityCheck.classification}: ${listing.cityCheck.reason})`,
			actor,
			{ classification: listing.cityCheck.classification, reason: listing.cityCheck.reason }
		);
	}
	// 4. Login and poster check from the re-read page. In `public` mode the
	//    re-read is a logged-out public GET: the poster name is hidden, so the
	//    batch's pre-click guard checks the logged-in contact box and recipient
	//    before any click. A poster name that is shown is still compared.
	if (listingCheck === 'logged-in') {
		if (!listing.isLoggedIn || listing.contactRequiresLogin) {
			ledger.recordEvent(record.id, {
				event: 'login_required',
				reason: 'listing page shows a login gate or a logged-out state',
				actor,
				metadata: { isLoggedIn: listing.isLoggedIn, contactRequiresLogin: listing.contactRequiresLogin }
			});
			throw new HousingToolsetError(
				'login_required',
				'not logged in on WG-Gesucht; log in in Chrome, then send the same approved draft again',
				{ requestId: record.id, state: record.state, isLoggedIn: listing.isLoggedIn, contactRequiresLogin: listing.contactRequiresLogin }
			);
		}
	}
	if (listing.posterName && normalizeName(listing.posterName) !== normalizeName(record.recipient_name)) {
		failPreSend(ledger, record, 'poster_mismatch', 'poster on the listing page differs from the draft recipient', actor, {
			draftRecipient: record.recipient_name
		});
	}
	if (!listing.title) {
		failPreSend(ledger, record, 'listing_title_missing', 'listing page has no title to verify the thread', actor);
	}
	// A followup replies inside the existing conversation thread; the listing no
	// longer needs a contact button (after the first message it shows
	// "Unterhaltung ansehen"). The reply pre-send guard checks the thread itself.
	if (!isFollowup && !listing.hasContactLink) {
		failPreSend(ledger, record, 'contact_form_missing', 'listing page has no contact link', actor);
	}

	// 5. Take the approval lock: approved -> sending. A duplicate or concurrent
	//    call fails here, before the form is touched.
	ledger.beginSend(record.id, { approvalRef: record.approval_ref, actor });

	// 6. One worker batch in one tab: open the listing, run the pre-click
	//    guard, open the contact form, fill the exact approved text, click the
	//    visible send button, open the conversation list, open the matching
	//    thread page and read its verification payload from the same tab.
	//    From the first command of this batch on, the outcome is uncertain
	//    unless the thread is verified in the platform's own thread page.
	const sendCommands = isFollowup
		? buildReplyCommands(record.message_text, record.recipient_name, listing.title)
		: buildSendCommands(ref.url, record.message_text, record.recipient_name, listing.title);
	const batch = await runWorker(options.worker, options.agent, sendCommands);

	const batchChallenge = challengeFromWorker(batch, ref.url);
	if (batchChallenge) {
		pauseForHuman(ledger, record, batchChallenge, 'send_batch', actor);
		ledger.markSentUnverified(record.id, {
			reason: 'a human check page appeared while opening, filling or sending; outcome unverified',
			actor
		});
		throw new HousingToolsetError('human_check_required', HUMAN_CHECK_MESSAGE, {
			requestId: record.id,
			state: 'sent_unverified',
			blockedUrl: batchChallenge.blockedUrl,
			pageTitle: batchChallenge.pageTitle
		});
	}
	// A followup list/thread guard failure happened before any fill or click.
	// Nothing reached the platform; release the draft back to approved.
	if (isFollowup && isReplyPreSendGateFailure(batch)) {
		ledger.releasePreSendCheck(record.id, {
			reason: 'existing-thread reply pre-send guard failed before any fill or send click',
			actor,
			stage: 'reply_pre_send_guard',
			batchCode: batch.code ?? 'tool_error'
		});
		throw new HousingToolsetError(
			'pre_send_check_failed',
			'WG-Gesucht reply pre-send check failed before any fill or send click; the draft stays approved and can be retried',
			{ requestId: record.id, state: 'approved', code: batch.code ?? 'tool_error' }
		);
	}
	// The pre-click guard failed: Chrome is logged out, or the listing does not
	// show the approved recipient. Nothing was clicked, filled or sent, so the
	// draft goes back to approved and can be sent again after login.
	if (!isFollowup && isLoginGateFailure(batch)) {
		ledger.releaseLoginRequired(record.id, {
			reason: 'page not ready, login required, or approved recipient/contact target not shown before any click: pre-send readiness/guard failed',
			actor
		});
		throw new HousingToolsetError(
			'login_required',
			'WG-Gesucht page did not become ready, is logged out, or does not show the approved recipient and a unique visible contact target; try the same approved draft again',
			{ requestId: record.id, state: 'approved', code: batch.code ?? 'tool_error' }
		);
	}
	if (!batch.ok) {
		const failure = isFollowup
			? classifyReplyBatchFailure(batch, sendCommands, record.message_text)
			: classifySendBatchFailure(batch, sendCommands, record.message_text);
		ledger.recordEvent(record.id, {
			event: 'send_error',
			reason: `browser worker error in the send batch: ${batch.code ?? 'tool_error'}`,
			actor,
			metadata: { stage: 'send_batch', code: batch.code ?? 'tool_error', ...failure }
		});
		// A failure that stopped before the contact click (or at the contact-link
		// click rejected before execution) did not reach the platform: release the
		// draft back to approved so it can be retried, instead of becoming
		// terminal sent_unverified.
		if (failure.preSendProof) {
			if (isFollowup) {
				ledger.releasePreSendCheck(record.id, {
					reason: `pre-send failure before reply submit click: ${batch.code ?? 'tool_error'}`,
					actor,
					stage: 'before_reply_submit',
					batchCode: batch.code ?? 'tool_error'
				});
				throw new HousingToolsetError(
					'pre_send_check_failed',
					'WG-Gesucht reply batch stopped before the send click; the draft stays approved and can be retried',
					{ requestId: record.id, state: 'approved', code: batch.code ?? 'tool_error' }
				);
			}
			ledger.releaseLoginRequired(record.id, {
				reason: `pre-send failure before contact click: ${batch.code ?? 'tool_error'}`,
				actor
			});
			throw new HousingToolsetError(
				'login_required',
				'WG-Gesucht send batch stopped before the contact link was clicked; the draft stays approved and can be retried',
				{ requestId: record.id, state: 'approved', code: batch.code ?? 'tool_error' }
			);
		}
		ledger.markSentUnverified(record.id, {
			reason: `send batch outcome uncertain: ${batch.code ?? 'tool_error'}`,
			actor
		});
		throw new HousingToolsetError(
			'sent_unverified',
			'the send batch failed; the outcome is uncertain and the request is terminal without retry',
			{ requestId: record.id, state: 'sent_unverified', code: batch.code ?? 'tool_error' }
		);
	}
	ledger.recordEvent(record.id, {
		event: 'send_clicked',
		reason: null,
		actor,
		metadata: { approvalRef: record.approval_ref, messageSha256: record.message_sha256 }
	});

	// 7. Verify in the platform's own thread page using the bounded payload the
	//    batch read from the same tab. A toast or button state is never
	//    accepted as proof; a truncated or malformed payload never verifies.
	const rawVerification = extractVerificationOutput(batch);
	const payload = parseThreadVerificationPayload(rawVerification);
	if (!payload) {
		ledger.markSentUnverified(record.id, {
			reason: 'the thread verification payload was missing or invalid; outcome unverified',
			actor
		});
		throw new HousingToolsetError(
			'sent_unverified',
			'the send batch returned no usable thread verification payload; the outcome is unverified and the request is terminal',
			{ requestId: record.id, state: 'sent_unverified', reason: 'verification_payload_invalid' }
		);
	}

	const verification = verifyThreadPayload(payload, {
		recipientName: record.recipient_name,
		listingTitle: listing.title,
		messageText: record.message_text
	});

	if (!verification.found || !verification.threadUrl) {
		const reason = `sent message not found in the thread page (${verification.reason ?? 'not_found'})`;
		ledger.markSentUnverified(record.id, { reason, actor });
		throw new HousingToolsetError(
			'sent_unverified',
			'the send click appeared to work but the thread with the exact message was not found; the request is terminal and will not retry',
			{ requestId: record.id, state: 'sent_unverified', reason: verification.reason ?? 'not_found' }
		);
	}

	// 8. Record the thread, then mark verified.
	ledger.markSent(record.id, {
		sentAt: verification.messageTimestamp ?? undefined,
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
		messageTimestamp: verification.messageTimestamp,
		title: listing.title
	};
}
