// Phone CDP send worker: implements SendWorkerPort using a PhoneCdpSendSession.
// Translates Browser MCP worker commands (goto, click, fill, wait, eval) into
// CDP operations on a single background target with the 960x1040 viewport.
// Consent and human-check pages are detected after every navigation and eval.

import type { SendWorkerPort, WorkerRunResult } from '../platforms/wg-gesucht/send.ts';
import { PhoneCdpSendSession, isConsentPage, isHumanCheckPage } from './phone-cdp.ts';

export class PhoneCdpSendWorker implements SendWorkerPort {
  private readonly session: PhoneCdpSendSession;
  private readonly cdp: any;

  constructor(cdp: any) {
    this.cdp = cdp;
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

    try {
      // Open the session with the first goto URL.
      const firstGoto = commands.find((c) => c.startsWith('goto '));
      const initialUrl = firstGoto ? firstGoto.slice(5).trim() : 'about:blank';
      await this.session.open(initialUrl);

      // Check consent/human-check after initial navigation.
      const initialCheck = await this.session.isConsentOrHumanCheck();
      if (initialCheck.consent) {
        await this.session.close();
        return {
          ok: false,
          code: 'consent_required',
          message: 'consent page detected',
          url: initialCheck.url,
          title: initialCheck.title ?? undefined,
        };
      }
      if (initialCheck.humanCheck) {
        await this.session.close();
        return {
          ok: false,
          code: 'human_check_required',
          message: 'human check page detected',
          url: initialCheck.url,
          title: initialCheck.title ?? undefined,
        };
      }

      for (let i = 0; i < commands.length; i++) {
        const cmd = commands[i].trim();
        if (!cmd) continue;

        // Skip the first goto since we already navigated.
        if (i === commands.indexOf(firstGoto) && cmd === firstGoto) continue;

        if (cmd.startsWith('goto ')) {
          const targetUrl = cmd.slice(5).trim();
          await this.session.navigate(targetUrl);
          const check = await this.session.isConsentOrHumanCheck();
          if (check.consent || check.humanCheck) {
            await this.session.close();
            return {
              ok: false,
              code: check.consent ? 'consent_required' : 'human_check_required',
              message: check.consent ? 'consent page detected' : 'human check page detected',
              url: check.url,
              title: check.title ?? undefined,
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
          const clicked = await this.session.click(selector);
          if (!clicked) {
            await this.session.close();
            return {
              ok: false,
              code: 'tool_error',
              message: `click failed: element not found ${selector}`,
              url,
              title: title ?? undefined,
            };
          }
          continue;
        }

        if (cmd.startsWith('fill ')) {
          // fill <selector> <text>
          const parts = cmd.slice(5).trim();
          // Parse: first JSON string is selector, rest is text
          const selectorMatch = parts.match(/^("(?:[^"\\]|\\.)*")\s+(.*)$/s);
          if (!selectorMatch) {
            await this.session.close();
            return { ok: false, code: 'tool_error', message: 'fill: invalid format', url, title: title ?? undefined };
          }
          const selector = JSON.parse(selectorMatch[1]);
          const text = JSON.parse(selectorMatch[2]);
          const filled = await this.session.fill(selector, text);
          if (!filled) {
            await this.session.close();
            return {
              ok: false,
              code: 'tool_error',
              message: `fill failed: element not found ${selector}`,
              url,
              title: title ?? undefined,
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
            // Check if it's a human-check or consent error
            if (msg.includes('human_check') || msg.includes('cuba.html')) {
              await this.session.close();
              return {
                ok: false,
                code: 'human_check_required',
                message: msg,
                url,
                title: title ?? undefined,
              };
            }
            await this.session.close();
            return {
              ok: false,
              code: 'tool_error',
              message: msg,
              url,
              title: title ?? undefined,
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
        message: String(error?.message ?? error),
        url,
        title: title ?? undefined,
      };
    }
  }
}
