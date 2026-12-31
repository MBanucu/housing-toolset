// Phone CDP send worker: implements SendWorkerPort using a PhoneCdpSendSession.
// Translates Browser MCP worker commands (goto, click, fill, wait, eval) into
// CDP operations on a single background target with the 960x1040 viewport.
// Consent and human-check pages are detected after every navigation and eval.

import type { SendWorkerPort, WorkerRunResult } from '../platforms/wg-gesucht/send.ts';
import { PhoneCdpSendSession, isConsentPage, isHumanCheckPage } from './phone-cdp.ts';

export class PhoneCdpSendWorker implements SendWorkerPort {
  private readonly session: PhoneCdpSendSession;

  constructor(cdp: any) {
    this.session = new PhoneCdpSendSession(cdp);
  }

  async run(
    _agent: string,
    commands: string[],
    options: { blockedUrlPatterns?: string[] } = {}
  ): Promise<WorkerRunResult> {
    const outputs: string[] = [];
    let url = '';
    let title: string | null = null;
    const blockedPatterns = options.blockedUrlPatterns ?? [];

    const checkBlocked = (u: string): boolean => {
      return blockedPatterns.some((pattern) => {
        try { return new RegExp(pattern).test(u); } catch { return u.includes(pattern); }
      });
    };

    try {
      // Open the session with the first goto URL.
      const firstGoto = commands.find((c) => c.startsWith('goto '));
      const initialUrl = firstGoto ? firstGoto.slice(5).trim() : 'about:blank';
      await this.session.open(initialUrl);

      // Check consent/human-check/blocked after initial navigation.
      const initialCheck = await this.session.isConsentOrHumanCheck();
      if (initialCheck.consent || checkBlocked(initialCheck.url)) {
        await this.session.close();
        return {
          ok: false,
          code: 'consent_required',
          message: `step 1: goto ${initialUrl} - consent page detected`,
          url: initialCheck.url,
          title: initialCheck.title ?? undefined,
          failedCommandIndex: 0,
        };
      }
      if (initialCheck.humanCheck) {
        await this.session.close();
        return {
          ok: false,
          code: 'human_check_required',
          message: `step 1: goto ${initialUrl} - human check page detected`,
          url: initialCheck.url,
          title: initialCheck.title ?? undefined,
          failedCommandIndex: 0,
        };
      }

      for (let i = 0; i < commands.length; i++) {
        const cmd = commands[i].trim();
        if (!cmd) continue;

        // Skip the first goto since we already navigated.
        if (i === commands.indexOf(firstGoto) && cmd === firstGoto) continue;

        const stepNum = i + 1;

        if (cmd.startsWith('goto ')) {
          const targetUrl = cmd.slice(5).trim();
          await this.session.navigate(targetUrl);
          const check = await this.session.isConsentOrHumanCheck();
          if (check.consent || check.humanCheck || checkBlocked(check.url)) {
            await this.session.close();
            return {
              ok: false,
              code: check.consent || checkBlocked(check.url) ? 'consent_required' : 'human_check_required',
              message: `step ${stepNum}: goto ${targetUrl} - ${check.consent || checkBlocked(check.url) ? 'consent page detected' : 'human check page detected'}`,
              url: check.url,
              title: check.title ?? undefined,
              failedCommandIndex: i,
            };
          }
          const page = await this.session.readPage();
          url = page.url;
          title = page.title;
          continue;
        }

        if (cmd.startsWith('wait ')) {
          const ms = parseInt(cmd.slice(5).trim(), 10) || 0;
          await this.session.wait(ms);
          continue;
        }

        if (cmd.startsWith('click ')) {
          const selector = JSON.parse(cmd.slice(6).trim());
          // Resolve selector to coordinates explicitly before clicking.
          const coords = await this.session.evaluate(`(function(){var el=document.querySelector(${JSON.stringify(selector)});if(!el)return null;var r=el.getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2};})()`) as { x: number; y: number } | null;
          if (!coords) {
            await this.session.close();
            return {
              ok: false,
              code: 'tool_error',
              message: `step ${stepNum}: click ${selector} - element not found`,
              url,
              title: title ?? undefined,
              failedCommandIndex: i,
            };
          }
          // Use JS click (el.click()) instead of mouse-event dispatch, because
          // Bootstrap modals and other JS-driven UI (data-toggle="modal") only
          // respond to the DOM click event, not to CDP Input.dispatchMouseEvent.
          const clicked = await this.session.evaluate(`(function(){var el=document.querySelector(${JSON.stringify(selector)});if(!el)return false;el.click();return true;})()`) as boolean;
          if (!clicked) {
            await this.session.close();
            return {
              ok: false,
              code: 'tool_error',
              message: `step ${stepNum}: click ${selector} - click failed`,
              url,
              title: title ?? undefined,
              failedCommandIndex: i,
            };
          }
          continue;
        }

        if (cmd.startsWith('fill ')) {
          const parts = cmd.slice(5).trim();
          const selectorMatch = parts.match(/^("(?:[^"\\]|\\.)*")\s+(.*)$/s);
          if (!selectorMatch) {
            await this.session.close();
            return { ok: false, code: 'tool_error', message: `step ${stepNum}: fill - invalid format`, url, title: title ?? undefined, failedCommandIndex: i };
          }
          const selector = JSON.parse(selectorMatch[1]);
          const text = JSON.parse(selectorMatch[2]);
          const filled = await this.session.fill(selector, text);
          if (!filled) {
            await this.session.close();
            return {
              ok: false,
              code: 'tool_error',
              message: `step ${stepNum}: fill ${selector} - element not found`,
              url,
              title: title ?? undefined,
              failedCommandIndex: i,
            };
          }
          continue;
        }

        if (cmd.startsWith('eval ')) {
          const expression = cmd.slice(5).trim();
          try {
            const result = await this.session.evaluate(expression);
            const outputStr = typeof result === 'string' ? result : JSON.stringify(result);
            outputs.push(outputStr);
            const page = await this.session.readPage();
            url = page.url;
            title = page.title;
          } catch (error: any) {
            const msg = String(error?.message ?? error);
            await this.session.close();
            return {
              ok: false,
              code: msg.includes('human_check') || msg.includes('cuba.html') ? 'human_check_required' : 'tool_error',
              message: `step ${stepNum}: eval - ${msg}`,
              url,
              title: title ?? undefined,
              failedCommandIndex: i,
            };
          }
          continue;
        }

        if (cmd.startsWith('cdp ')) {
          // Viewport override - already set on session open, skip.
          continue;
        }

        // Unknown command - skip.
      }

      const page = await this.session.readPage();
      await this.session.close();

      return {
        ok: true,
        output: outputs.length > 0 ? outputs[outputs.length - 1] : undefined,
        outputs,
        url: page.url,
        title: page.title ?? undefined,
        tabId: this.session.getTargetId() ?? undefined,
      };
    } catch (error: any) {
      try { await this.session.close(); } catch { /* best effort */ }
      return {
        ok: false,
        code: 'tool_error',
        message: `worker error: ${String(error?.message ?? error)}`,
        url,
        title: title ?? undefined,
        failedCommandIndex: null,
      };
    }
  }
}
