/** Alert delivery and provisioner balance monitor (M-F-09) against a recording fake pool: no database, no network. */
import { describe, expect, it } from 'vitest';
import type { ClaimedJob } from '@equip-gpu/server';
import type pg from 'pg';
import { alertSinksFromEnv, createAlertsHandler, type AlertSink } from '../src/modules/alerting';
import { formatAlert } from '../src/modules/alert-text';
import type { WorkerDeps } from '../src/deps';
import { harnessEnv } from '../src/demo/harness';

const ADDR = '0x5b822364765d4e37383f5da64a413f62bfc157cb' as const;
const job = { id: 1n, queue: 'alerts', dedupeKey: 'a', payload: {}, attempts: 1, maxAttempts: 5, fencingToken: 3n, lockedBy: 'w', orderId: null, leaseUntil: new Date() } as ClaimedJob;

interface Row { id: string; kind: string; severity: string; details: unknown; occurrences: number; opened_at: Date }

function fakePool(rows: () => Row[]) {
  const writes: Array<{ sql: string; params: unknown[] }> = [];
  const client = {
    async query(sql: string, params: unknown[] = []) {
      if (/from equip\.alerts/.test(sql) && /^\s*select/i.test(sql)) return { rows: rows(), rowCount: rows().length };
      if (/from equip\.jobs/.test(sql)) return { rows: [{}], rowCount: 1 };
      if (/^\s*(insert|update)/i.test(sql)) writes.push({ sql, params });
      return { rows: [], rowCount: 0 };
    },
    release() {},
  };
  return { pool: { connect: async () => client } as unknown as pg.Pool, writes };
}

function deps(pool: pg.Pool, over: Partial<WorkerDeps> = {}, clock = { t: Date.parse('2026-12-06T10:00:00Z') }): WorkerDeps {
  const env = { ...harnessEnv(), APP_ENV: 'production', CHAIN_ID: 4663, PROVISIONER_MIN_BALANCE_WEI: 200_000_000_000_000n };
  const logger = { warn() {}, info() {}, error() {}, debug() {} };
  return { pool, env, clock: { now: () => new Date(clock.t) }, logger, signer: { address: ADDR }, nativeBalance: null, ...over } as unknown as WorkerDeps;
}

function recorder(fail = false): AlertSink & { sent: string[] } {
  const sent: string[] = [];
  return { name: 'test', sent, send: async (m) => { if (fail) throw new Error('down'); sent.push(m.text); } };
}

const alert = (id: string, severity = 'warning', kind = 'price_feed_stale'): Row => ({ id, kind, severity, details: { symbol: 'ANT' }, occurrences: 1, opened_at: new Date('2026-12-06T09:00:00Z') });

describe('alert delivery (M-F-09)', () => {
  it('sends one digest on the first run, then only new alerts, and repeats critical alerts after 6 h', async () => {
    let rows = [alert('1'), alert('2', 'critical', 'provisioner_low_balance')];
    const { pool } = fakePool(() => rows);
    const sink = recorder();
    const clock = { t: Date.parse('2026-12-06T10:00:00Z') };
    const h = createAlertsHandler({ sinks: [sink] });
    await h(job, deps(pool, {}, clock));
    expect(sink.sent).toHaveLength(1);
    expect(sink.sent[0]).toMatch(/^ℹ️ Worker started: 2 open alert\(s\)\n/);
    expect(sink.sent[0]).toContain('🔴 CRITICAL: Provisioner wallet low on ETH (#2, 1x, 1 h old)');
    expect(sink.sent[0]).toContain('EQUIP production · chain 4663');
    await h(job, deps(pool, {}, clock));
    expect(sink.sent).toHaveLength(1);
    rows = [...rows, alert('3')];
    await h(job, deps(pool, {}, clock));
    expect(sink.sent).toHaveLength(2);
    expect(sink.sent[1]).toMatch(/^🟠 WARNING: Price feed stale\n/);
    expect(sink.sent[1]).toContain('Details:\n{\n  "symbol": "ANT"\n}');
    expect(sink.sent[1]).toContain('Opened: 6 Dec 2026, 04:00 EST (1 h ago)');
    expect(sink.sent[1]).toContain('Seen 1x · alert #3 · type price_feed_stale');
    clock.t += 6 * 3600_000;
    await h(job, deps(pool, {}, clock));
    expect(sink.sent.slice(2)).toEqual([expect.stringMatching(/^🔴 CRITICAL: Provisioner wallet low on ETH\nStill open/)]);
  });
  it('retries a message on the next run when every sink failed', async () => {
    const rows = [alert('1')];
    const { pool } = fakePool(() => rows);
    let down = false;
    const sent: string[] = [];
    const flaky: AlertSink = { name: 'flaky', send: async (m) => { if (down) throw new Error('down'); sent.push(m.text); } };
    const h = createAlertsHandler({ sinks: [flaky] });
    await h(job, deps(pool));
    rows.push(alert('2'));
    down = true;
    await h(job, deps(pool));
    down = false;
    await h(job, deps(pool));
    await h(job, deps(pool));
    expect(sent.filter((t) => / alert #2 · /.test(t))).toHaveLength(1);
  });
  it('raises a critical alert when the provisioner balance is low and resolves it when it recovers', async () => {
    const { pool, writes } = fakePool(() => []);
    let bal = 100_000_000_000_000n;
    const h = createAlertsHandler({ sinks: [] });
    await h(job, deps(pool, { nativeBalance: async () => bal }));
    expect(writes[0]!.sql).toMatch(/insert into equip\.alerts/);
    expect(writes[0]!.params.slice(0, 3)).toEqual(['provisioner_low_balance', 'critical', `provisioner-balance:${ADDR}`]);
    bal = 500_000_000_000_000n;
    await h(job, deps(pool, { nativeBalance: async () => bal }));
    expect(writes[1]!.sql).toMatch(/update equip\.alerts set resolved_at = now\(\) where dedupe_key = \$1/);
    await h(job, deps(pool, { nativeBalance: async () => { throw new Error('rpc down'); } }));
    expect(writes).toHaveLength(2);
  });
  it('builds sinks only from configured env, Telegram and webhook', () => {
    const env = harnessEnv();
    expect(alertSinksFromEnv(env)).toHaveLength(0);
    expect(alertSinksFromEnv({ ...env, ALERT_TELEGRAM_BOT_TOKEN: '1:abc', ALERT_TELEGRAM_CHAT_ID: '-100123', ALERT_WEBHOOK_URL: 'https://hooks.example/x' }).map((s) => s.name)).toEqual(['telegram', 'webhook']);
  });
  it('posts Telegram messages without the token in errors', async () => {
    const calls: string[] = [];
    const f = (async (u: string | URL | Request) => { calls.push(String(u)); return new Response('{}', { status: 401 }); }) as typeof fetch;
    const [tg] = alertSinksFromEnv({ ...harnessEnv(), ALERT_TELEGRAM_BOT_TOKEN: '1:secret', ALERT_TELEGRAM_CHAT_ID: '-100123' }, f);
    await expect(tg!.send({ text: 'x', html: 'x' })).rejects.toThrow(/^HTTP 401$/);
    expect(calls[0]).toBe('https://api.telegram.org/bot1:secret/sendMessage');
  });
  it('sends Telegram HTML (escaped, pretty JSON) and plain text to webhooks', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const f = (async (_u: string | URL | Request, init?: RequestInit) => { bodies.push(JSON.parse(String(init?.body))); return new Response('{}'); }) as typeof fetch;
    const [tg, hook] = alertSinksFromEnv({ ...harnessEnv(), ALERT_TELEGRAM_BOT_TOKEN: '1:abc', ALERT_TELEGRAM_CHAT_ID: '-100123', ALERT_WEBHOOK_URL: 'https://hooks.example/x' }, f);
    const msg = formatAlert({ APP_ENV: 'production', CHAIN_ID: 4663 },
      { id: '9', kind: 'indexer_deep_reorg', severity: 'critical', details: { depth: 20, reason: 'a <b> & c' }, occurrences: 4, opened_at: new Date('2026-12-07T00:12:58Z') }, true, new Date('2026-12-09T00:12:58Z'));
    await tg!.send(msg);
    await hook!.send(msg);
    expect(bodies[0]).toMatchObject({ chat_id: '-100123', parse_mode: 'HTML' });
    const html = String(bodies[0]!.text);
    expect(html).toMatch(/^🔴 <b>CRITICAL: Indexer stopped: deep reorg detected<\/b>\nStill open/);
    expect(html).toContain('<pre>{\n  &quot;depth&quot;'.replace(/&quot;/g, '"'));
    expect(html).toContain('a &lt;b&gt; &amp; c');
    expect(html).toContain('Opened: 6 Dec 2026, 19:12 EST (2 d ago)');
    expect(html).not.toMatch(/WIB|Jakarta/);
    expect(bodies[1]).toEqual({ text: msg.text, content: msg.text });
    expect(msg.text).not.toContain('<b>CRITICAL');
  });
  it('falls back to a readable title for unknown alert kinds', () => {
    const m = formatAlert({ APP_ENV: 'staging', CHAIN_ID: 46630 }, { id: '1', kind: 'some_new_kind', severity: 'info', details: {}, occurrences: 1, opened_at: new Date(0) }, false, new Date(0));
    expect(m.text.split('\n')[0]).toBe('🔵 INFO: Some new kind');
  });
});
