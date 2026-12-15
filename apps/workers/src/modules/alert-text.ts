/**
 * Human-readable alert messages for the operations chat (Telegram HTML and plain text for webhooks).
 * Each known alert kind has a clear title, what happened and what to do. Unknown kinds fall back to the kind name.
 * Details are shown as indented JSON. Only stored alert details are included; no secret is ever added.
 */

export interface AlertMessage { text: string; html: string }

export interface AlertView { id: string; kind: string; severity: string; details: unknown; occurrences: number; opened_at: Date }

interface KindInfo { title: string; what: string; action?: string }

const KINDS: Readonly<Record<string, KindInfo>> = {
  indexer_deep_reorg: {
    title: 'Indexer stopped: deep reorg detected',
    what: 'Stored block hashes no longer match the chain across the whole check window, so the indexer paused itself. New orders are not processed until it resumes.',
    action: 'Compare the newest rows of equip.chain_blocks with the RPC. If the hashes match (false alarm from a lagging RPC), resume with: update equip.indexer_cursors set paused = false, paused_reason = null where paused;',
  },
  indexer_reorg: {
    title: 'Small reorg, indexer rewound automatically',
    what: 'A few recent blocks changed. The indexer stepped back and re-read them.',
    action: 'No action needed unless it repeats often.',
  },
  indexer_chain_mismatch: {
    title: 'RPC reports the wrong chain',
    what: 'The RPC answered with a different chain ID than configured. The indexer reads nothing from it.',
    action: 'Check RPC_URL_PRIMARY and RPC_URL_FALLBACK on the worker.',
  },
  float_low_balance: {
    title: 'Provider balance below the alert level',
    what: 'The prepaid balance at the provider is below the low balance threshold.',
    action: 'Top up the provider, then record it with float-topup and float-approve (packages/chain/scripts/admin-api.mts).',
  },
  float_exposure_near_cap: {
    title: 'Float exposure near the cap',
    what: 'Reserved plus committed spend is at least 80% of the exposure cap for this provider.',
    action: 'Watch new orders; raise the balance and cap only with approval.',
  },
  float_balance_unavailable: {
    title: 'Provider balance cannot be read',
    what: 'The provider balance is not trusted right now, so admission cannot rely on it.',
    action: 'Check the provider API key and the provider status page.',
  },
  provisioner_low_balance: {
    title: 'Provisioner wallet low on ETH',
    what: 'The provisioner wallet may soon be unable to pay gas for start, release and refund transactions.',
    action: 'Send ETH on Robinhood Chain to the address in the details.',
  },
  provisioning_rejected: {
    title: 'Provider rejected provisioning',
    what: 'The provider refused to create the instance for a paid order. EQUIP cancels the order on-chain and refunds the buyer in full automatically.',
    action: 'Read `detail`. A stock-out (code out_of_stock, warning) needs no action. A quota or balance problem (code quota) or any other code needs an operator before more orders fail.',
  },
  provider_charges_continuing: {
    title: 'Instance could not be stopped, provider still charging',
    what: 'Termination failed, so the provider may keep billing for this instance.',
    action: 'Stop the instance by hand in the provider dashboard, then confirm the order state.',
  },
  instance_unhealthy: {
    title: 'Instance unhealthy',
    what: 'Health checks for a running instance keep failing.',
    action: 'Check the instance at the provider and the order in the admin view.',
  },
  signer_tx_reverted: {
    title: 'Signer transaction reverted',
    what: 'An on-chain transaction sent by the worker failed.',
    action: 'Open the tx hash in the explorer and check the order.',
  },
  signer_nonce_conflict: {
    title: 'Signer nonce conflict',
    what: 'The signer nonce does not match the chain; transactions may be stuck.',
    action: 'Check pending transactions of the provisioner wallet before retrying.',
  },
  admission_signer_failure: {
    title: 'Admission signer failed',
    what: 'The API could not sign an order permit, so checkout cannot finish.',
    action: 'Check the admission signer (KMS) configuration and logs.',
  },
  admission_float_rejection: {
    title: 'Order refused: not enough provider float',
    what: 'A buyer tried to order but the available provider balance was too low.',
    action: 'Top up the provider if more orders are expected.',
  },
  reservation_stuck: {
    title: 'Reservation stuck',
    what: 'A reservation could not be confirmed or released after its permit expired.',
    action: 'Check that the indexer is running and up to date.',
  },
  escrow_payment_deferred: {
    title: 'Escrow payment deferred',
    what: 'The escrow could not pay a recipient directly and kept the amount as owed.',
    action: 'The recipient can claim it later; check the tx in the details.',
  },
  compensation_shortfall: {
    title: 'Compensation shortfall',
    what: 'The escrow could not pay the full compensation for an order.',
    action: 'Review the order and the escrow balance.',
  },
  job_dead_letter: {
    title: 'Background job failed permanently',
    what: 'A job used up all its retries and stopped.',
    action: 'Read the error in the details and re-run the job after fixing the cause.',
  },
  catalog_drift: {
    title: 'Catalog differs between database and chain',
    what: 'A SKU price on-chain does not match the database.',
    action: 'Align the database row or the on-chain SKU.',
  },
  price_feed_stale: { title: 'Price feed stale', what: 'The token price has not updated within the allowed time; quotes for it are blocked.' },
  price_feed_invalid: { title: 'Price feed invalid', what: 'The price feed returned a value that failed validation; quotes for it are blocked.' },
  price_feed_unpinned: { title: 'Price feed not pinned', what: 'The token has no verified feed in the feed registry; quotes for it are blocked.' },
};

const ICON: Readonly<Record<string, string>> = { critical: '🔴', warning: '🟠', info: '🔵' };
const MAX_DETAILS = 1500;

const escapeHtml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function kindInfo(kind: string): KindInfo {
  return KINDS[kind] ?? { title: kind.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()), what: '' };
}

/** `8 Dec 2026, 19:12 EST` (US Eastern, America/New_York; EDT in summer). */
export function usEastern(d: Date): string {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'short' });
  const p = Object.fromEntries(f.formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.day} ${p.month} ${p.year}, ${p.hour}:${p.minute} ${p.timeZoneName}`;
}

/** `5 min`, `3 h`, `2 d` since `from`. */
export function ago(from: Date, now: Date): string {
  const s = Math.max(0, Math.round((now.getTime() - from.getTime()) / 1000));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.round(s / 60)} min`;
  if (s < 86_400) return `${Math.round(s / 3600)} h`;
  return `${Math.round(s / 86_400)} d`;
}

function detailsJson(details: unknown): string {
  const j = JSON.stringify(details ?? {}, null, 2);
  return j.length > MAX_DETAILS ? `${j.slice(0, MAX_DETAILS)}\n…` : j;
}

function render(lines: Array<{ text: string; html: string }>): AlertMessage {
  return { text: lines.map((l) => l.text).join('\n'), html: lines.map((l) => l.html).join('\n') };
}

const plain = (s: string): { text: string; html: string } => ({ text: s, html: escapeHtml(s) });

export function formatAlert(env: { APP_ENV: string; CHAIN_ID: number }, a: AlertView, reminder: boolean, now: Date): AlertMessage {
  const info = kindInfo(a.kind);
  const sev = a.severity.toUpperCase();
  const icon = ICON[a.severity] ?? '⚪';
  const head = `${icon} ${sev}: ${info.title}`;
  const json = detailsJson(a.details);
  const lines: Array<{ text: string; html: string }> = [
    { text: head, html: `${icon} <b>${escapeHtml(`${sev}: ${info.title}`)}</b>` },
  ];
  if (reminder) lines.push(plain(`Still open (reminder every 6 h)`));
  lines.push(plain(''));
  if (info.what) lines.push({ text: `What happened: ${info.what}`, html: `<b>What happened:</b> ${escapeHtml(info.what)}` });
  if (info.action) lines.push({ text: `What to do: ${info.action}`, html: `<b>What to do:</b> ${escapeHtml(info.action)}` });
  if (info.what || info.action) lines.push(plain(''));
  lines.push({ text: `Details:\n${json}`, html: `<b>Details:</b>\n<pre>${escapeHtml(json)}</pre>` });
  lines.push(plain(''));
  lines.push(plain(`Opened: ${usEastern(a.opened_at)} (${ago(a.opened_at, now)} ago)`));
  lines.push(plain(`Seen ${a.occurrences}x · alert #${a.id} · type ${a.kind}`));
  lines.push(plain(`EQUIP ${env.APP_ENV} · chain ${env.CHAIN_ID}`));
  return render(lines);
}

export function formatDigest(env: { APP_ENV: string; CHAIN_ID: number }, open: readonly AlertView[], now: Date): AlertMessage {
  const lines: Array<{ text: string; html: string }> = [
    { text: `ℹ️ Worker started: ${open.length} open alert(s)`, html: `ℹ️ <b>Worker started: ${open.length} open alert(s)</b>` },
    plain(''),
  ];
  for (const a of open.slice(0, 30)) {
    const s = `${ICON[a.severity] ?? '⚪'} ${a.severity.toUpperCase()}: ${kindInfo(a.kind).title} (#${a.id}, ${a.occurrences}x, ${ago(a.opened_at, now)} old)`;
    lines.push(plain(s));
  }
  if (open.length > 30) lines.push(plain(`… and ${open.length - 30} more`));
  lines.push(plain(''));
  lines.push(plain(`EQUIP ${env.APP_ENV} · chain ${env.CHAIN_ID}`));
  return render(lines);
}
