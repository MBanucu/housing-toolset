// Convenience: run the existing guarded send flow through the phone CDP backend.
// Reuses all ledger guards (approval, hash, recipient, listing) from
// runGuardedSend; only the browser worker and page port differ.

import { runGuardedSend } from '../platforms/wg-gesucht/send.ts';
import { PhoneCdpBackend } from './phone-cdp.ts';
import { PhoneCdpSendWorker } from './phone-cdp-send-worker.ts';
import { PhoneCdpPagePort } from './phone-cdp-page-port.ts';
import type { HousingLedger } from '../core/ledger.ts';

export async function runPhoneCdpGuardedSend(
  ledger: HousingLedger,
  id: string,
  cdp: any,
  options: { agent: string; approvalRef?: string; actor?: string } = { agent: 'phone-cdp' }
) {
  const backend = new PhoneCdpBackend(cdp);
  const worker = new PhoneCdpSendWorker(cdp);
  const pages = new PhoneCdpPagePort(backend);

  return runGuardedSend(ledger, id, {
    agent: options.agent,
    approvalRef: options.approvalRef,
    actor: options.actor,
    worker,
    pages,
    listingCheck: 'public', // phone CDP uses public re-read; batch guard checks login
  });
}
