/** Liveness and readiness (ARCHITECTURE.md §8.3). Readiness reports dependency states honestly. */
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import type { z } from 'zod';
import { inTx } from '@equip-gpu/db';
import { Healthz, Readyz } from '@equip-gpu/shared/api';
import { route } from '../http';
import type { AppOptions } from '../app';

const READY_CACHE_MS = 5_000;

export function registerHealth(app: FastifyInstance, opts: AppOptions): void {
  const { ctx } = opts;
  let cached: { at: number; ready: boolean; body: z.infer<typeof Readyz> } | null = null;
  let inflight: Promise<{ ready: boolean; body: z.infer<typeof Readyz> }> | null = null;
  route(app, { method: 'GET', url: '/healthz', summary: 'Liveness', tags: ['ops'], auth: 'none', response: Healthz, handler: async () => ({ status: 'ok' as const, service: 'equip-api', version: opts.version ?? '0.1.0' }) });
  route(app, {
    method: 'GET', url: '/readyz', summary: 'Readiness (database, migrations, worker heartbeat, indexer)', tags: ['ops'], auth: 'none', response: Readyz,
    rateLimit: { max: 60, timeWindow: '1 minute' },
    handler: async ({ reply }) => {
      // Public endpoint: one evaluation (4 DB transactions + 1 RPC call) is shared by all callers for
      // READY_CACHE_MS, so request floods cannot exhaust the DB pool or the RPC quota (M-F-08).
      const now = Date.now();
      if (!cached || now - cached.at >= READY_CACHE_MS) {
        inflight ??= evaluate().then((r) => { cached = { at: Date.now(), ...r }; return r; }).finally(() => { inflight = null; });
        await inflight;
      }
      reply.status(cached!.ready ? 200 : 503);
      return cached!.body;
    },
  });

  async function evaluate(): Promise<{ ready: boolean; body: z.infer<typeof Readyz> }> {
    const checks: Record<string, { status: 'ok' | 'degraded' | 'down' | 'disabled' | 'not_configured'; detail?: string }> = {};
    try {
      await ctx.pool.query('select 1');
      checks.database = { status: 'ok' };
      // The runtime login has no direct table privilege (ADR-72/77): read as app_admin (read-only, migration
      // 0005 for the journal). One transaction per check, so a failing check never aborts the others.
      const asAdmin = <T>(sql: string) => inTx(ctx.pool, 'app_admin', {}, (c) => c.query<T & pg.QueryResultRow>(sql)).catch(() => null);
      const m = await asAdmin<{ n: string }>('select count(*)::text n from equip_meta.__drizzle_migrations');
      checks.migrations = m ? { status: Number(m.rows[0]?.n ?? 0) >= 1 ? 'ok' : 'degraded', detail: `${m.rows[0]?.n ?? 0} applied` } : { status: 'down', detail: 'migration journal unreadable' };
      const hb = await asAdmin<{ age: string | null }>(`select extract(epoch from now() - max(last_seen_at))::text age from equip.worker_heartbeats where status = 'running'`);
      const hbAge = hb?.rows[0]?.age;
      checks.worker = hb === null ? { status: 'down', detail: 'heartbeat table unreadable' } : hbAge == null ? { status: 'degraded', detail: 'no running worker heartbeat' } : { status: Number(hbAge) < 60 ? 'ok' : 'degraded', detail: `heartbeat ${Math.round(Number(hbAge))} s ago` };
      const ix = await asAdmin<{ age: string | null; paused: boolean | null }>(`select extract(epoch from now() - max(updated_at))::text age, bool_or(paused) paused from equip.indexer_cursors`);
      const ixAge = ix?.rows[0]?.age;
      checks.indexer = ix === null ? { status: 'down', detail: 'cursor table unreadable' } : ix.rows[0]?.paused ? { status: 'down', detail: 'paused (reorg escalation)' } : ixAge == null ? { status: 'not_configured', detail: 'no cursor yet' } : { status: Number(ixAge) < 120 ? 'ok' : 'degraded', detail: `cursor updated ${Math.round(Number(ixAge))} s ago` };
    } catch {
      checks.database = { status: 'down' };
    }
    if (ctx.env.CHAIN_MODE === 'simulated') {
      checks.chain = { status: 'disabled', detail: 'simulated chain lives in the worker process' };
    } else {
      // Contracts, interface version and signer roles were verified at startup (fail closed); here only
      // RPC reachability and chain ID are re-checked. The RPC URL is never included in the response.
      try {
        const r = await fetch(ctx.env.RPC_URL_PRIMARY!, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }), signal: AbortSignal.timeout(3000) });
        const body = (await r.json().catch(() => null)) as { result?: string } | null;
        const id = body?.result ? Number(BigInt(body.result)) : null;
        // An error reply (bad key, quota, rate limit) is not a wrong chain; say which one it is. The URL stays out.
        checks.chain = id === ctx.env.CHAIN_ID ? { status: 'ok', detail: `chain ${id}` }
          : id === null ? { status: 'down', detail: `primary RPC returned no chain ID (HTTP ${r.status})` }
          : { status: 'down', detail: `RPC chain ID mismatch (got ${id})` };
      } catch {
        checks.chain = { status: 'down', detail: 'RPC unreachable' };
      }
    }
    checks.signer = { status: ctx.signers.admission ? 'ok' : 'disabled', detail: `mode ${ctx.signers.mode}` };
    checks.swap = { status: ctx.env.SWAP_MODE === 'disabled' ? 'disabled' : ctx.swap ? 'ok' : 'not_configured', detail: `mode ${ctx.env.SWAP_MODE}` };
    checks.credit = ctx.env.CREDIT_READ_ENABLED
      ? { status: 'ok', detail: ctx.env.CREDIT_ENABLED ? 'morpho read and borrow checkout (NC-25)' : 'morpho read-only' }
      : { status: 'disabled', detail: 'credit off' };
    const ready = checks.database?.status === 'ok' && checks.migrations?.status === 'ok';
    return { ready, body: { status: ready ? 'ready' as const : 'not_ready' as const, checks } };
  }
}
