/**
 * Settlement keeper, float monitor and catalog sync (UF-31, UF-34, §11.3; subphases 2.12/2.13/2.4).
 * The keeper only prepares permissionless releaseMany intents from projections; amounts are decided by
 * the contract. The float monitor stores balance observations (trusted only when verified or mocked in
 * non-production) and raises alerts; it never tops up or moves funds.
 */
import { inTx } from '@equip-gpu/db';
import { fenced, projectOrder, raiseAlert, readFloatPosition, recordFinding, usdgUnits, type ClaimedJob } from '@equip-gpu/server';
import { done, type HandlerResult, type WorkerDeps } from '../deps';
import { queueSignerTx } from './common';

export async function settlementHandler(job: ClaimedJob, deps: WorkerDeps): Promise<HandlerResult> {
  const now = deps.clock.now();
  const rows = await inTx(deps.pool, 'app_worker', {}, (c) => c.query<{ id: string; onchain_order_id: string; status: never; price_per_unit_hour: string; units: number; hours: number; fee_bps: number; amount: string; started_at: Date | null; ended_at: Date | null; billed: string | null; released_total: string; refunded_total: string }>(
    `select id, onchain_order_id, status, price_per_unit_hour, units, hours, fee_bps, amount, started_at, ended_at, billed, released_total, refunded_total
     from equip.orders where canonical and escrow_address = $1 and status in ('Active','Stopped','Completed','Resolved','Cancelled','Pending') order by onchain_order_id limit 500`,
    [Buffer.from(deps.registry.contracts.GpuEscrow.address.slice(2), 'hex')]));
  const params = { releaseDelaySeconds: BigInt(deps.env.RELEASE_DELAY_SECONDS), disputeWindowSeconds: BigInt(deps.env.DISPUTE_WINDOW_SECONDS) };
  const releasable: bigint[] = [];
  for (const o of rows.rows) {
    const p = projectOrder(o, deps.env.BILLING_MODE, now, params);
    if (p.violations.length) {
      await fenced(deps.pool, job, (c) => recordFinding(c, { kind: 'SETTLEMENT_INVARIANT', severity: 'critical', dedupeKey: `settle-inv:${o.id}`, orderId: o.id, details: { violations: p.violations } }));
    }
    if (p.releasable > 0n) releasable.push(BigInt(o.onchain_order_id));
  }
  if (releasable.length) {
    const bucket = Math.floor(now.getTime() / (deps.env.RECON_INTERVAL_SECONDS * 1000));
    await fenced(deps.pool, job, (c) => queueSignerTx(c, deps, 'releaseMany', null, `${deps.registry.contracts.GpuEscrow.address}:${bucket}:${releasable.join(',')}`, 'releaseMany', [releasable]));
  }
  deps.logger.info({ releasable: releasable.length }, 'settlement keeper pass');
  return done();
}

export async function floatHandler(job: ClaimedJob, deps: WorkerDeps): Promise<HandlerResult> {
  const now = deps.clock.now();
  const providers = await inTx(deps.pool, 'app_worker', {}, (c) => c.query<{ id: string; adapter: string; mode: string }>(
    `select p.id, p.adapter, p.mode from equip.providers p join equip.float_accounts f on f.provider_id = p.id where p.supply_model = 'reseller' and p.status = 'active'`));
  for (const p of providers.rows) {
    const adapter = deps.providers.get(p.adapter);
    if (adapter) {
      const b = await adapter.getBalance().catch(() => null);
      if (b?.supported) {
        // Documented-only API balances stay untrusted; mocked balances are trusted only outside production for simulated providers.
        const trusted = b.value.evidence === 'verified' || (b.value.evidence === 'mocked' && p.mode === 'mock' && deps.env.APP_ENV !== 'production');
        await fenced(deps.pool, job, (c) => c.query(
          `insert into equip.provider_balance_snapshots (provider_id, balance, source, trusted, observed_at, expires_at, created_by) values ($1,$2,'api',$3,$4,$5,$6)`,
          [p.id, b.value.amountUsd6.toString(), trusted, b.value.observedAt, new Date(b.value.observedAt.getTime() + deps.env.FLOAT_BALANCE_STALE_SECONDS * 1000), deps.workerId]));
      }
    }
    const pos = await inTx(deps.pool, 'app_worker', {}, (c) => readFloatPosition(c, p.id, { envExposureCap: usdgUnits(deps.env.FLOAT_EXPOSURE_CAP_USDG), envSafetyBuffer: usdgUnits(deps.env.FLOAT_SAFETY_BUFFER_USDG) }, now));
    if (!pos) continue;
    await fenced(deps.pool, job, async (c) => {
      if (pos.balanceState !== 'trusted') await raiseAlert(c, { kind: 'float_balance_unavailable', severity: 'warning', dedupeKey: `float-balance:${p.id}`, details: { providerId: p.id, state: pos.balanceState } });
      if (pos.trustedBalance !== null && pos.trustedBalance < pos.lowBalanceThreshold) await raiseAlert(c, { kind: 'float_low_balance', severity: 'critical', dedupeKey: `float-low:${p.id}`, details: { providerId: p.id } });
      if ((pos.reserved + pos.committed) * 100n >= pos.exposureCap * 80n) await raiseAlert(c, { kind: 'float_exposure_near_cap', severity: 'warning', dedupeKey: `float-cap:${p.id}`, details: { providerId: p.id } });
      if (pos.reserved + pos.committed > pos.exposureCap) await recordFinding(c, { kind: 'FLOAT_MISMATCH', severity: 'critical', dedupeKey: `float-over:${p.id}`, details: { providerId: p.id, reason: 'exposure above cap' } });
    });
  }
  return done();
}

/** Refreshes availability snapshots from provider adapters (simulated provider in local/test). */
export async function catalogHandler(job: ClaimedJob, deps: WorkerDeps): Promise<HandlerResult> {
  const skus = await inTx(deps.pool, 'app_worker', {}, (c) => c.query<{ id: string; ref: string; adapter: string }>(
    `select s.id, s.provider_offering_ref ref, p.adapter from equip.skus s join equip.providers p on p.id = s.provider_id where s.status = 'active' and p.status = 'active'`));
  const byAdapter = new Map<string, Array<{ id: string; ref: string }>>();
  for (const s of skus.rows) byAdapter.set(s.adapter, [...(byAdapter.get(s.adapter) ?? []), s]);
  for (const [adapterId, list] of byAdapter) {
    const adapter = deps.providers.get(adapterId);
    if (!adapter) continue;
    const avail = await adapter.getAvailability(list.map((s) => s.ref)).catch(() => null);
    if (!avail) continue;
    await fenced(deps.pool, job, async (c) => {
      for (const a of avail) {
        const sku = list.find((s) => s.ref === a.offeringRef);
        if (sku) await c.query(`insert into equip.availability_snapshots (sku_id, available_units, total_units, observed_at, source) values ($1,$2,$3,$4,$5)`, [sku.id, a.availableUnits, a.totalUnits ?? null, a.observedAt, a.source]);
      }
    });
  }
  return done();
}

/** Finished jobs kept for operations (2 days) and dead jobs kept for investigation (14 days). */
export const JOB_RETENTION = { finishedDays: 2, deadDays: 14, batch: 20_000 } as const;

/**
 * Queue retention (ADR-89 follow-up): the queue records every periodic tick, so finished jobs and their attempts
 * are deleted after the retention window, at most one batch per run. Pending and running jobs are never touched;
 * the active dedupe index only covers pending/running rows, so deleting finished rows never allows a duplicate.
 */
export async function retentionHandler(job: ClaimedJob, deps: WorkerDeps): Promise<HandlerResult> {
  await fenced(deps.pool, job, async (c) => {
    const ids = await c.query<{ id: string }>(
      `select id from equip.jobs
        where id <> $1
          and ((status in ('succeeded','cancelled') and coalesce(completed_at, updated_at) < now() - make_interval(days => $2))
            or (status = 'dead' and coalesce(completed_at, updated_at) < now() - make_interval(days => $3)))
        order by id limit $4`,
      [job.id.toString(), JOB_RETENTION.finishedDays, JOB_RETENTION.deadDays, JOB_RETENTION.batch]);
    if (!ids.rows.length) return;
    const list = ids.rows.map((r) => r.id);
    await c.query('delete from equip.job_attempts where job_id = any($1::bigint[])', [list]);
    await c.query('delete from equip.jobs where id = any($1::bigint[])', [list]);
  });
  return done();
}
