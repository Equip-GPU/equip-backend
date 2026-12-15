/**
 * Health monitor, orphan reconciler, reorg reconciliation, reservation release, indexer and signer ticks
 * (UF-17, UF-30, UF-32, UF-33, UF-35; subphases 2.11 and 2.14).
 *
 * Health: provider/API/RPC errors and unknown states are never counted as instance failures; only a
 * verified unhealthy instance increments the consecutive failure counter. Termination happens only after
 * HEALTH_FAIL_THRESHOLD and RECOVERY_WINDOW, with a bounded effectiveEnd (BR-31).
 * Orphans: only verified EQUIP-managed resources in this namespace are ever terminated, after grace and
 * pending-operation checks; unknown resources are reported only.
 */
import { ProviderUnavailableError, sameNamespace, type ProviderInstance } from '@equip-gpu/providers';
import { inTx } from '@equip-gpu/db';
import { audit, enqueue, fenced, raiseAlert, recordFinding, reconcileReservation, type ClaimedJob } from '@equip-gpu/server';
import type { HealthClass } from '@equip-gpu/shared/state';
import { z } from 'zod';
import { done, later, type HandlerResult, type WorkerDeps } from '../deps';
import { adapterFor, chainOrder, instanceEvent, managedRefOf, nowSec, queueSignerTx, readOrder, setInstanceStatus } from './common';
import { OrderPayload } from './provisioner';

export async function healthHandler(job: ClaimedJob, deps: WorkerDeps): Promise<HandlerResult> {
  const { orderId } = OrderPayload.parse(job.payload);
  const o = await readOrder(deps, orderId);
  if (!o?.instance?.providerInstanceId) return done();
  if (['Terminating', 'Terminated', 'TerminateFailed'].includes(o.instance.status)) return done();
  const interval = deps.env.HEALTH_INTERVAL_SECONDS * 1000;
  const jitter = Math.floor(interval * 0.1 * Math.random());
  let chain;
  try { chain = await chainOrder(deps, o); } catch { return recordHealth(deps, job, o.instance.id, orderId, 'rpc_or_network_outage', null, interval + jitter); }
  if (!chain || chain.status !== 'Active') return done();

  const adapter = adapterFor(deps, o);
  let inst: ProviderInstance | null;
  try {
    inst = await adapter.getInstance(o.instance.providerInstanceId);
  } catch (e) {
    if (e instanceof ProviderUnavailableError) return recordHealth(deps, job, o.instance.id, orderId, 'provider_api_outage', null, interval + jitter);
    return recordHealth(deps, job, o.instance.id, orderId, 'ambiguous', null, interval + jitter);
  }
  const cls: HealthClass = inst && inst.status === 'running' && inst.access ? 'healthy'
    : !inst || inst.status === 'error' || inst.status === 'exited' || inst.status === 'terminated' ? 'instance_failure' : 'ambiguous';
  const now = deps.clock.now();
  await fenced(deps.pool, job, async (c) => {
    await c.query(`insert into equip.health_checks (instance_id, checked_at, classification, provider_status, probe_ok) values ($1,$2,$3,$4,$5)`, [o.instance!.id, now, cls, inst?.status ?? 'missing', cls === 'healthy']);
    if (cls === 'healthy') {
      await c.query(`update equip.instances set consecutive_failures = 0, last_healthy_at = $2, status = case when status = 'Unhealthy' then 'Running' else status end, updated_at = now() where id = $1`, [o.instance!.id, now]);
    } else if (cls === 'instance_failure') {
      await c.query(`update equip.instances set consecutive_failures = consecutive_failures + 1, updated_at = now() where id = $1`, [o.instance!.id]);
    }
  });
  if (cls !== 'instance_failure') return later(interval + jitter, cls);

  const failures = o.instance.consecutiveFailures + 1;
  if (failures < deps.env.HEALTH_FAIL_THRESHOLD) return later(interval + jitter, `instance failure ${failures}/${deps.env.HEALTH_FAIL_THRESHOLD}`);
  const lastHealthy = o.instance.lastHealthyAt ?? o.instance.runningAt ?? o.startedAt ?? now;
  if (o.instance.status === 'Running') {
    await fenced(deps.pool, job, async (c) => {
      await setInstanceStatus(c, o.instance!.id, ['Running'], 'Unhealthy');
      await raiseAlert(c, { kind: 'instance_unhealthy', severity: 'critical', dedupeKey: `unhealthy:${orderId}`, details: { orderId, failures, lastHealthyAt: lastHealthy.toISOString() } });
    });
    await adapter.restartInstance(o.instance.providerInstanceId).catch(() => undefined);
    return later(interval + jitter, 'unhealthy; recovery window started');
  }
  if (now.getTime() - lastHealthy.getTime() < deps.env.RECOVERY_WINDOW_SECONDS * 1000) return later(interval + jitter, 'within recovery window');
  // Sustained verified failure: provider-failure stop with a bounded effectiveEnd (never earlier than start, never in the future).
  const start = chain.startedAt;
  const end = start + BigInt(chain.hours) * 3600n;
  let effectiveEnd = nowSec(lastHealthy);
  if (effectiveEnd < start) effectiveEnd = start;
  const chainNow = await deps.orders.latestTimestamp();
  const upper = chainNow < end ? chainNow : end;
  if (effectiveEnd > upper) effectiveEnd = upper;
  await fenced(deps.pool, job, async (c) => {
    await queueSignerTx(c, deps, 'stopByProvisioner', orderId, `${deps.registry.contracts.GpuEscrow.address}:${o.onchainOrderId}`, 'stopByProvisioner', [o.onchainOrderId, 1, effectiveEnd]);
    await instanceEvent(c, o.instance!.id, orderId, 'provider_failure_stop', { effectiveEnd: effectiveEnd.toString(), failures });
    await audit(c, { actorType: 'worker', actorId: deps.workerId, action: 'health.stop_by_provisioner', targetType: 'order', targetId: orderId, after: { effectiveEnd: effectiveEnd.toString() } });
  });
  return done();
}

async function recordHealth(deps: WorkerDeps, job: ClaimedJob, instanceId: string, orderId: string, cls: HealthClass, status: string | null, delay: number): Promise<HandlerResult> {
  await fenced(deps.pool, job, (c) => c.query(`insert into equip.health_checks (instance_id, checked_at, classification, provider_status, probe_ok) values ($1,$2,$3,$4,false)`, [instanceId, deps.clock.now(), cls, status]));
  deps.logger.info({ orderId, classification: cls }, 'health check could not verify instance state (not counted as failure)');
  return later(delay, cls);
}

/** Orphan and duplicate reconciliation (UF-30). Never terminates unknown or unverifiable resources. */
export async function orphanHandler(job: ClaimedJob, deps: WorkerDeps): Promise<HandlerResult> {
  const graceMs = deps.env.ORPHAN_GRACE_SECONDS * 1000;
  const now = deps.clock.now().getTime();
  const ns = managedRefOf(deps, 0n);
  let terminated = 0;
  for (const [adapterId, adapter] of deps.providers) {
    let all: ProviderInstance[];
    try { all = await adapter.listAllInstances(); } catch (e) {
      if (e instanceof ProviderUnavailableError) continue;
      throw e;
    }
    for (const inst of all) {
      if (!inst.managedRef || !sameNamespace(inst.managedRef, ns)) {
        await fenced(deps.pool, job, (c) => recordFinding(c, { kind: 'UNMANAGED_RESOURCE', severity: 'info', dedupeKey: `unmanaged:${adapterId}:${inst.providerInstanceId}`, details: { adapter: adapterId, name: inst.name, note: 'reported only; never terminated' } }));
        continue;
      }
      const ref = inst.managedRef;
      const db = await inTx(deps.pool, 'app_worker', {}, async (c) => {
        const r = await c.query<{ id: string; status: string; provider_instance_id: string | null; intent_status: string | null; pending_jobs: number; pending_signer: number }>(
          `select o.id, o.status, i.provider_instance_id, pi.status intent_status,
                  (select count(*)::int from equip.jobs j where j.order_id = o.id and j.status in ('pending','running') and j.queue in ('provision','terminate')) pending_jobs,
                  (select count(*)::int from equip.signer_intents s where s.order_id = o.id and s.status not in ('Final','Reverted')) pending_signer
           from equip.orders o left join equip.instances i on i.order_id = o.id left join equip.provisioning_intents pi on pi.order_id = o.id and pi.step = 'create'
           where o.chain_id = $1 and o.escrow_address = $2 and o.onchain_order_id = $3 and o.canonical`,
          [deps.env.CHAIN_ID, Buffer.from(deps.registry.contracts.GpuEscrow.address.slice(2), 'hex'), ref.onchainOrderId.toString()]);
        return r.rows[0] ?? null;
      });
      const age = inst.createdAt ? now - inst.createdAt.getTime() : null;
      if (age === null || age < graceMs) continue; // cannot verify grace → never terminate
      if (db && (db.pending_jobs > 0 || db.pending_signer > 0 || db.intent_status === 'uncertain' || db.intent_status === 'in_progress')) continue;
      let reason: string | null = null;
      if (!db) {
        const chain = await deps.orders.readOrder(deps.registry.contracts.GpuEscrow.address, ref.onchainOrderId).catch(() => undefined);
        if (chain === undefined) continue; // RPC unavailable: cannot verify
        if (chain && ['Pending', 'Active'].includes(chain.status)) continue; // indexer lag: expected resource
        reason = 'no_order_for_managed_resource';
      } else if (db.provider_instance_id && db.provider_instance_id !== inst.providerInstanceId) {
        reason = 'duplicate_of_recorded_instance';
      } else if (['Stopped', 'Completed', 'Cancelled', 'Resolved'].includes(db.status)) {
        reason = 'order_terminal';
      }
      if (!reason) continue;
      const r = await adapter.terminateInstance(inst.providerInstanceId).catch(() => ({ status: 'failed' as const, retryable: true, reason: 'error' }));
      terminated += r.status === 'failed' ? 0 : 1;
      await fenced(deps.pool, job, async (c) => {
        await recordFinding(c, { kind: reason === 'duplicate_of_recorded_instance' ? 'DUPLICATE_INSTANCE' : 'ORPHAN_INSTANCE', severity: 'warning', dedupeKey: `orphan:${adapterId}:${inst.providerInstanceId}`, orderId: db?.id ?? null, details: { reason, providerInstanceId: inst.providerInstanceId, terminate: r.status }, autoAction: 'terminate_verified_orphan' });
        await audit(c, { actorType: 'worker', actorId: deps.workerId, action: 'orphan.terminate', targetType: 'provider_instance', targetId: inst.providerInstanceId, reason, after: { result: r.status } });
      });
    }
  }
  deps.logger.info({ terminated }, 'orphan reconciliation pass complete');
  return done();
}

/** Reorg follow-up: re-derives affected orders from contract state and cleans up vanished orders. */
export async function reconcileHandler(job: ClaimedJob, deps: WorkerDeps): Promise<HandlerResult> {
  const p = z.object({ orderId: z.string().uuid(), reason: z.string() }).parse(job.payload);
  const o = await readOrder(deps, p.orderId);
  if (!o) return done();
  const chain = await chainOrder(deps, o);
  if (chain && o.canonical) return done(); // re-included: the indexer re-applied the event
  if (chain && !o.canonical) return later(10_000, 'order exists on-chain but mirror not yet re-indexed');
  // Order absent on the canonical chain: terminate anything provisioned; the reservation release waits for chain confirmation.
  await fenced(deps.pool, job, async (c) => {
    await enqueue(c, { queue: 'terminate', dedupeKey: `terminate:${p.orderId}`, payload: { orderId: p.orderId, reason: 'reorged_order' }, orderId: p.orderId, priority: 10 });
    const r = await c.query<{ reservation_id: string | null }>(`select reservation_id from equip.orders where id = $1`, [p.orderId]);
    if (r.rows[0]?.reservation_id) await enqueue(c, { queue: 'reservation', dedupeKey: `reservation:${r.rows[0].reservation_id}`, payload: { reservationId: r.rows[0].reservation_id }, priority: 10 });
  });
  return done();
}

export async function reservationHandler(job: ClaimedJob, deps: WorkerDeps): Promise<HandlerResult> {
  const { reservationId } = z.object({ reservationId: z.string().uuid() }).parse(job.payload);
  const confirmed = deps.indexer ? await deps.indexer.confirmedBlockTime() : null;
  const outcome = await fenced(deps.pool, job, (c) => reconcileReservation(c, reservationId, { confirmedBlockTime: confirmed }, deps.clock.now(), { graceSeconds: deps.env.RESERVATION_RELEASE_GRACE_SECONDS, escalateAfterSeconds: 3600 }));
  if (outcome === 'reschedule') return later(15_000, 'awaiting chain confirmation past permit expiry');
  return done();
}

export async function indexerHandler(job: ClaimedJob, deps: WorkerDeps): Promise<HandlerResult> {
  if (!deps.indexer) return done();
  for (let i = 0; i < 20; i++) {
    const r = await deps.indexer.poll();
    if (r.status !== 'advanced' && r.status !== 'reorg') break;
  }
  // Block-header retention (ADR-89 follow-up): failures never block indexing; the next run retries.
  await deps.indexer.pruneBlocks().catch((e: unknown) => deps.logger.warn({ err: e instanceof Error ? e.message : String(e) }, 'chain_blocks prune failed'));
  void job;
  return done();
}

export async function signerHandler(job: ClaimedJob, deps: WorkerDeps): Promise<HandlerResult> {
  const { intentId } = z.object({ intentId: z.string().uuid() }).parse(job.payload);
  if (!deps.signer) return { kind: 'dead', message: 'no provisioner signer configured' };
  for (let i = 0; i < 6; i++) {
    const r = await deps.signer.step(intentId);
    if (r.next === 'done') return done();
    if (r.next === 'wait') return later(r.delayMs ?? 2000, `signer ${r.state}`);
  }
  return later(500, 'signer continuing');
}
