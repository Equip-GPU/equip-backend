/**
 * Alert delivery and provisioner balance monitor (M-F-09). Before this, alerts were only stored in equip.alerts and
 * nobody was told. Every minute the `alerts` job:
 * 1. reads the provisioner ETH balance (rpc mode only) and raises a critical `provisioner_low_balance` alert below
 *    PROVISIONER_MIN_BALANCE_WEI, resolving it again once the balance recovers;
 * 2. sends newly opened, unacknowledged alerts to the configured sinks (Telegram and/or an https webhook). The first
 *    run after a restart sends one digest of everything still open; critical alerts are repeated every 6 hours
 *    while open. Delivery state lives in memory, so a restart can repeat a message but never loses an open alert.
 * Messages carry the alert kind, severity and stored details only; no secret is ever included or logged.
 */
import { inTx } from '@equip-gpu/db';
import { fenced, raiseAlert, type ClaimedJob, type Env } from '@equip-gpu/server';
import { done, type Handler, type HandlerResult, type WorkerDeps } from '../deps';
import { formatAlert, formatDigest, type AlertMessage, type AlertView } from './alert-text';

export interface AlertSink { readonly name: string; send(msg: AlertMessage): Promise<void> }

const SEND_TIMEOUT_MS = 10_000;
const CRITICAL_REPEAT_MS = 6 * 3600_000;
const MAX_PER_RUN = 20;

async function post(fetchImpl: typeof fetch, url: string, body: unknown): Promise<void> {
  const res = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

export function alertSinksFromEnv(env: Env, fetchImpl: typeof fetch = fetch): AlertSink[] {
  const sinks: AlertSink[] = [];
  const token = env.ALERT_TELEGRAM_BOT_TOKEN;
  const chat = env.ALERT_TELEGRAM_CHAT_ID;
  if (token && chat) {
    sinks.push({ name: 'telegram', send: (m) => post(fetchImpl, `https://api.telegram.org/bot${token}/sendMessage`, { chat_id: chat, text: m.html, parse_mode: 'HTML', disable_web_page_preview: true }) });
  }
  const hook = env.ALERT_WEBHOOK_URL;
  // `text` (Slack-style) and `content` (Discord-style) so common webhooks render the message.
  if (hook) sinks.push({ name: 'webhook', send: (m) => post(fetchImpl, hook, { text: m.text, content: m.text }) });
  return sinks;
}

type OpenAlert = AlertView;

export function createAlertsHandler(opts: { sinks?: AlertSink[] } = {}): Handler {
  let sinks: AlertSink[] | null = opts.sinks ?? null;
  let started = false;
  const notified = new Map<string, number>();

  return async (job: ClaimedJob, deps: WorkerDeps): Promise<HandlerResult> => {
    sinks ??= alertSinksFromEnv(deps.env);
    const now = deps.clock.now().getTime();

    // 1. Provisioner balance (external read outside any transaction).
    const addr = deps.signer?.address;
    if (deps.nativeBalance && addr) {
      let balance: bigint | null = null;
      try { balance = await deps.nativeBalance(addr); } catch (err) { deps.logger.warn({ err: (err as Error).message }, 'provisioner balance read failed'); }
      if (balance !== null) {
        const low = balance < deps.env.PROVISIONER_MIN_BALANCE_WEI;
        const key = `provisioner-balance:${addr}`;
        await fenced(deps.pool, job, async (c) => {
          if (low) await raiseAlert(c, { kind: 'provisioner_low_balance', severity: 'critical', dedupeKey: key, details: { address: addr, balanceWei: balance.toString(), minWei: deps.env.PROVISIONER_MIN_BALANCE_WEI.toString() } });
          else await c.query(`update equip.alerts set resolved_at = now() where dedupe_key = $1 and resolved_at is null`, [key]);
        });
      }
    }

    // 2. Delivery.
    if (!sinks.length) return done();
    const open = await inTx(deps.pool, 'app_worker', {}, (c) => c.query<OpenAlert>(
      `select id::text id, kind, severity, details, occurrences, opened_at from equip.alerts
       where resolved_at is null and acknowledged_by is null order by id limit 200`));
    const live = new Set(open.rows.map((a) => a.id));
    for (const id of notified.keys()) if (!live.has(id)) notified.delete(id);

    const messages: Array<{ id: string; msg: AlertMessage }> = [];
    const nowDate = deps.clock.now();
    if (!started) {
      started = true;
      if (open.rows.length) {
        messages.push({ id: '', msg: formatDigest(deps.env, open.rows, nowDate) });
      }
      for (const a of open.rows) notified.set(a.id, now);
    } else {
      for (const a of open.rows) {
        const last = notified.get(a.id);
        if (last === undefined) messages.push({ id: a.id, msg: formatAlert(deps.env, a, false, nowDate) });
        else if (a.severity === 'critical' && now - last >= CRITICAL_REPEAT_MS) messages.push({ id: a.id, msg: formatAlert(deps.env, a, true, nowDate) });
      }
    }
    for (const m of messages.slice(0, MAX_PER_RUN)) {
      let sent = false;
      for (const s of sinks) {
        try { await s.send(m.msg); sent = true; } catch (err) { deps.logger.warn({ sink: s.name, err: (err as Error).message }, 'alert delivery failed'); }
      }
      // Retry next run when every sink failed.
      if (m.id && sent) notified.set(m.id, now);
    }
    return done();
  };
}
