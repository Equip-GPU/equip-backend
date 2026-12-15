/**
 * Provisioner and termination (UF-15, UF-18/19, subphase 2.10, SM-PROVJOB, SM-INSTANCE).
 *
 * Rules: read canonical contract state before side effects; persist the creating intent before calling
 * the provider; look up existing EQUIP-managed resources before any create; record the external ID
 * immediately; on uncertain outcomes reconcile (lookup) instead of creating again; quarantine and alert on
 * ambiguous matches; recheck the order before queuing confirmStart; clean up on expiry, cancellation,
 * reorg or terminal failure. No database transaction is held during provider or RPC calls; every write
 * made for a job is fenced by its lease. Names are lookup aids only (not idempotency or ownership proof).
 */
import { parseSshPublicKey } from '@equip-gpu/crypto';
import { managedName, ProviderUnavailableError, sameRef, type ProviderInstance } from '@equip-gpu/providers';
import { audit, enqueue, fenced, raiseAlert, recordFinding, type ClaimedJob } from '@equip-gpu/server';
import { z } from 'zod';
import { done, later, type HandlerResult, type WorkerDeps } from '../deps';
import { adapterFor, chainOrder, instanceEvent, managedRefOf, nowSec, queueSignerTx, readOrder, setInstanceStatus } from './common';

export const OrderPayload = z.object({ orderId: z.string().uuid() });
export const TerminatePayload = z.object({ orderId: z.string().uuid(), reason: z.string().max(64) });

async function setIntent(deps: WorkerDeps, job: ClaimedJob, orderId: string, providerId: string, patch: { status: string; state: string; providerInstanceId?: string | null; requestRef?: string | null; error?: string | null }): Promise<void> {
  await fenced(deps.pool, job, async (c) => {
    await c.query(
      `insert into equip.provisioning_intents (order_id, step, status, provjob_state, provider_id, provider_instance_id, provider_request_ref, attempts, fencing_token, last_error)
       values ($1, 'create', $2, $3, $4, $5, $6, 1, $7, $8)
       on conflict (order_id, step) do update set status = excluded.status, provjob_state = excluded.provjob_state,
         provider_instance_id = coalesce(excluded.provider_instance_id, equip.provisioning_intents.provider_instance_id),
         provider_request_ref = coalesce(excluded.provider_request_ref, equip.provisioning_intents.provider_request_ref),
         attempts = equip.provisioning_intents.attempts + 1, fencing_token = excluded.fencing_token, last_error = excluded.last_error, updated_at = now()`,
      [orderId, patch.status, patch.state, providerId, patch.providerInstanceId ?? null, patch.requestRef ?? null, job.fencingToken.toString(), patch.error ?? null]);
  });
}

async function readIntent(deps: WorkerDeps, job: ClaimedJob, orderId: string) {
  return fenced(deps.pool, job, async (c) => {
    const r = await c.query<{ status: string; provjob_state: string; provider_instance_id: string | null; updated_at: Date }>(`select status, provjob_state, provider_instance_id, updated_at from equip.provisioning_intents where order_id = $1 and step = 'create'`, [orderId]);
    return r.rows[0] ?? null;
  });
}

/** Compensation: terminate anything created and cancel the unstarted order on-chain (full refund). */
async function compensate(deps: WorkerDeps, job: ClaimedJob, orderId: string, onchainOrderId: bigint, reason: string, chainPending: boolean): Promise<HandlerResult> {
  await fenced(deps.pool, job, async (c) => {
    await c.query(`update equip.provisioning_intents set provjob_state = 'Compensating', last_error = $2, updated_at = now() where order_id = $1 and step = 'create'`, [orderId, reason]);
    await enqueue(c, { queue: 'terminate', dedupeKey: `terminate:${orderId}`, payload: { orderId, reason }, orderId, priority: 20 });
    if (chainPending) await queueSignerTx(c, deps, 'cancelByProvisioner', orderId, `${deps.registry.contracts.GpuEscrow.address}:${onchainOrderId}`, 'cancelByProvisioner', [onchainOrderId]);
    await audit(c, { actorType: 'worker', actorId: deps.workerId, action: 'provision.compensate', targetType: 'order', targetId: orderId, reason });
  });
  deps.logger.warn({ orderId, jobId: job.id.toString(), reason }, 'provisioning compensation');
  return done();
}

export async function provisionHandler(job: ClaimedJob, deps: WorkerDeps): Promise<HandlerResult> {
  const { orderId } = OrderPayload.parse(job.payload);
  const o = await readOrder(deps, orderId);
  if (!o) return { kind: 'dead', message: 'order not found' };
  const log = deps.logger.child({ orderId, jobId: job.id.toString(), fencingToken: job.fencingToken.toString() });

  // 1) Canonical contract state (authoritative) before any side effect.
  const chain = await chainOrder(deps, o);
  if (!chain) {
    log.warn('order not found on-chain (reorg or not yet indexed); cleaning up');
    return compensate(deps, job, orderId, o.onchainOrderId, 'order_absent_on_chain', false);
  }
  if (chain.status === 'Active') {
    await fenced(deps.pool, job, (c) => c.query(`update equip.provisioning_intents set provjob_state = 'Done', status = 'done', updated_at = now() where order_id = $1 and step = 'create'`, [orderId]));
    return done();
  }
  if (chain.status !== 'Pending') return compensate(deps, job, orderId, o.onchainOrderId, `order_${chain.status.toLowerCase()}`, false);
  const chainNow = await deps.orders.latestTimestamp();
  const intent0 = await readIntent(deps, job, orderId);
  if (chainNow >= chain.createdAt + BigInt(deps.env.START_TIMEOUT_SECONDS)) return compensate(deps, job, orderId, o.onchainOrderId, 'start_timeout_reached', true);
  // CONF_PROVISION: soft confirmation plus a delay before paid side effects (ARCHITECTURE.md §10.4).
  const confirmAt = chain.createdAt * 1000n + BigInt(deps.env.CONF_PROVISION_DELAY_MS);
  if (chainNow * 1000n < confirmAt && !intent0) return later(Number(confirmAt - chainNow * 1000n), 'waiting for CONF_PROVISION delay');
  if (!o.providerId || !o.offeringRef || !o.sshPublicKey) return compensate(deps, job, orderId, o.onchainOrderId, 'order_not_eligible_missing_context', true);

  const adapter = adapterFor(deps, o);
  const ref = managedRefOf(deps, o.onchainOrderId);
  // 2) Persist the intent and the instance placeholder before calling the provider.
  const intent = intent0;
  await fenced(deps.pool, job, async (c) => {
    await c.query(`insert into equip.instances (order_id, provider_id, managed_name, status, ssh_key_fingerprint) values ($1,$2,$3,'Requested',$4) on conflict (order_id) do nothing`,
      [orderId, o.providerId, managedName(ref), o.sshFingerprint]);
  });
  if (!intent) await setIntent(deps, job, orderId, o.providerId, { status: 'pending', state: 'IntentPersisted' });

  let providerInstanceId = intent?.provider_instance_id ?? o.instance?.providerInstanceId ?? null;
  if (!providerInstanceId) {
    // 3) Lookup before create (also reconciles a previous uncertain create).
    let found: ProviderInstance[];
    try {
      found = (await adapter.findManaged(ref)).filter((i) => i.managedRef && sameRef(i.managedRef, ref));
    } catch (e) {
      if (e instanceof ProviderUnavailableError) return later(5_000, 'provider lookup unavailable');
      throw e;
    }
    if (found.length > 1) {
      // Duplicates of a verified EQUIP-managed name for this exact order: keep the oldest, terminate the rest (cost to EQUIP, BR-27).
      const sorted = [...found].sort((a, b) => (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0));
      const keep = sorted[0]!;
      for (const dup of sorted.slice(1)) {
        const t = await adapter.terminateInstance(dup.providerInstanceId).catch(() => ({ status: 'failed' as const, retryable: true, reason: 'terminate error' }));
        await fenced(deps.pool, job, (c) => recordFinding(c, { kind: 'DUPLICATE_INSTANCE', severity: 'warning', dedupeKey: `dup:${dup.providerInstanceId}`, orderId, details: { kept: keep.providerInstanceId, duplicate: dup.providerInstanceId, terminate: t.status }, autoAction: 'terminate_duplicate' }));
      }
      providerInstanceId = keep.providerInstanceId;
    } else if (found.length === 1) {
      providerInstanceId = found[0]!.providerInstanceId;
    } else if (intent?.status === 'uncertain' && deps.clock.now().getTime() - intent.updated_at.getTime() < 15_000) {
      return later(5_000, 'waiting for provider consistency after an uncertain create');
    }
    if (providerInstanceId) {
      await setIntent(deps, job, orderId, o.providerId, { status: 'done', state: 'AwaitingProvider', providerInstanceId });
      await fenced(deps.pool, job, async (c) => {
        await c.query(`update equip.instances set provider_instance_id = $2, status = case when status in ('Requested','CreateUncertain') then 'Creating' else status end, updated_at = now() where order_id = $1`, [orderId, providerInstanceId]);
        await instanceEvent(c, o.instance?.id ?? null, orderId, 'adopted', { providerInstanceId });
      });
    } else {
      // 4) Create (intent marked in_progress first; an uncertain outcome is reconciled on the next attempt).
      await setIntent(deps, job, orderId, o.providerId, { status: 'in_progress', state: 'Creating' });
      const ssh = parseSshPublicKey(o.sshPublicKey).openssh;
      let result;
      try {
        result = await adapter.createInstance({ ref, offeringRef: o.offeringRef, units: o.units, sshPublicKey: ssh });
      } catch (e) {
        if (!(e instanceof ProviderUnavailableError)) throw e;
        result = { status: 'uncertain' as const, reason: e.message };
      }
      if (result.status === 'created') {
        providerInstanceId = result.instance.providerInstanceId;
        await setIntent(deps, job, orderId, o.providerId, { status: 'done', state: 'AwaitingProvider', providerInstanceId });
        await fenced(deps.pool, job, async (c) => {
          await c.query(`update equip.instances set provider_instance_id = $2, status = 'Creating', updated_at = now() where order_id = $1 and status in ('Requested','CreateUncertain')`, [orderId, providerInstanceId]);
          await instanceEvent(c, null, orderId, 'created', { providerInstanceId });
          await audit(c, { actorType: 'worker', actorId: deps.workerId, action: 'provider.create', targetType: 'order', targetId: orderId, after: { providerInstanceId, adapter: adapter.id } });
        });
      } else if (result.status === 'queued' || result.status === 'uncertain') {
        await setIntent(deps, job, orderId, o.providerId, { status: 'uncertain', state: 'CreateUncertain', requestRef: result.status === 'queued' ? result.requestRef : null, error: result.status === 'uncertain' ? result.reason : 'queued' });
        await fenced(deps.pool, job, (c) => c.query(`update equip.instances set status = 'CreateUncertain', updated_at = now() where order_id = $1 and status = 'Requested'`, [orderId]));
        log.warn({ outcome: result.status }, 'create outcome uncertain; will reconcile by lookup before retrying');
        return later(3_000, `create ${result.status}`);
      } else {
        await fenced(deps.pool, job, async (c) => {
          await c.query(`update equip.instances set status = 'CreateFailed', updated_at = now() where order_id = $1 and status in ('Requested','CreateUncertain')`, [orderId]);
          if (result.code === 'out_of_stock') await c.query(`insert into equip.availability_snapshots (sku_id, available_units, observed_at, source) select sku_id, 0, now(), 'mock' from equip.orders where id = $1 and sku_id is not null`, [orderId]);
          // Stock-outs are expected and refunded automatically (warning); anything else needs an operator (critical).
          await raiseAlert(c, { kind: 'provisioning_rejected', severity: result.code === 'out_of_stock' ? 'warning' : 'critical', dedupeKey: `prov-reject:${orderId}`, details: { orderId, code: result.code, detail: result.detail } });
        });
        if (result.retryable) return later(10_000, `create rejected (${result.code}), retryable`);
        return compensate(deps, job, orderId, o.onchainOrderId, `create_rejected_${result.code}: ${result.detail}`.slice(0, 300), true);
      }
    }
  }

  // 5) Readiness.
  let inst: ProviderInstance | null;
  try {
    inst = await adapter.getInstance(providerInstanceId);
  } catch (e) {
    if (e instanceof ProviderUnavailableError) return later(5_000, 'provider status unavailable');
    throw e;
  }
  if (!inst || inst.status === 'error' || inst.status === 'terminated' || inst.status === 'exited') {
    return compensate(deps, job, orderId, o.onchainOrderId, `instance_${inst?.status ?? 'missing'}_before_ready`, true);
  }
  if (inst.status !== 'running' || !inst.access) {
    const createdMs = inst.createdAt?.getTime() ?? deps.clock.now().getTime();
    if (deps.clock.now().getTime() - createdMs > deps.env.BOOT_TIMEOUT_SECONDS * 1000) {
      await fenced(deps.pool, job, (c) => c.query(`update equip.instances set status = 'BootTimeout', updated_at = now() where order_id = $1 and status in ('Creating','Booting')`, [orderId]));
      return compensate(deps, job, orderId, o.onchainOrderId, 'boot_timeout', true);
    }
    await fenced(deps.pool, job, (c) => c.query(`update equip.instances set status = 'Booting', updated_at = now() where order_id = $1 and status = 'Creating'`, [orderId]));
    return later(2_000, 'waiting for instance readiness');
  }
  // 6) Recheck the contract before confirmStart (cancel/reorg race).
  const again = await chainOrder(deps, o);
  if (!again || again.status !== 'Pending') return compensate(deps, job, orderId, o.onchainOrderId, 'order_changed_before_confirm', false);
  await fenced(deps.pool, job, async (c) => {
    await c.query(`update equip.instances set status = 'Running', access = $2, running_at = coalesce(running_at, now()), last_healthy_at = now(), updated_at = now()
                   where order_id = $1 and status in ('Creating','Booting')`, [orderId, JSON.stringify(inst.access)]);
    await c.query(`update equip.provisioning_intents set provjob_state = 'ConfirmingOnChain', updated_at = now() where order_id = $1 and step = 'create'`, [orderId]);
    await queueSignerTx(c, deps, 'confirmStart', orderId, `${deps.registry.contracts.GpuEscrow.address}:${o.onchainOrderId}`, 'confirmStart', [o.onchainOrderId]);
    await instanceEvent(c, null, orderId, 'ready', { providerInstanceId });
  });
  log.info({ providerInstanceId }, 'instance ready; confirmStart intent queued');
  // Keep watching until OrderStarted is observed (or the order changes) — next run returns done when Active.
  return later(3_000, 'awaiting confirmStart');
}

/** Terminates every EQUIP-managed resource for an order and verifies termination (UF-19). */
export async function terminateHandler(job: ClaimedJob, deps: WorkerDeps): Promise<HandlerResult> {
  const { orderId, reason } = TerminatePayload.parse(job.payload);
  const o = await readOrder(deps, orderId);
  if (!o) return { kind: 'dead', message: 'order not found' };
  if (!o.adapterId) return done();
  const adapter = adapterFor(deps, o);
  const ref = managedRefOf(deps, o.onchainOrderId);
  let targets: string[];
  try {
    const found = (await adapter.findManaged(ref)).filter((i) => i.managedRef && sameRef(i.managedRef, ref)).map((i) => i.providerInstanceId);
    targets = [...new Set([...(o.instance?.providerInstanceId ? [o.instance.providerInstanceId] : []), ...found])];
  } catch (e) {
    if (e instanceof ProviderUnavailableError) return { kind: 'retry', message: 'provider unavailable during termination lookup' };
    throw e;
  }
  if (o.instance) await fenced(deps.pool, job, (c) => setInstanceStatus(c, o.instance!.id, ['Requested', 'Creating', 'Booting', 'Running', 'Unhealthy', 'BootTimeout', 'TerminateFailed', 'CreateUncertain'], 'Terminating'));
  for (const id of targets) {
    let r;
    try { r = await adapter.terminateInstance(id); } catch (e) { r = { status: 'failed' as const, retryable: true, reason: e instanceof Error ? e.message : 'error' }; }
    if (r.status === 'failed') {
      if (job.attempts >= deps.env.TERMINATE_RETRY_LIMIT) {
        await fenced(deps.pool, job, async (c) => {
          if (o.instance) await setInstanceStatus(c, o.instance.id, ['Terminating'], 'TerminateFailed');
          await raiseAlert(c, { kind: 'provider_charges_continuing', severity: 'critical', dedupeKey: `terminate-failed:${id}`, details: { orderId, providerInstanceId: id, reason } });
        });
      }
      return { kind: 'retry', message: `terminate failed: ${r.reason}` };
    }
    // Verify actual termination with the provider (not only the terminate response).
    const still = await adapter.getInstance(id).catch(() => undefined);
    if (still === undefined || (still && still.status !== 'terminated')) return { kind: 'retry', message: 'termination not yet verified' };
  }
  await fenced(deps.pool, job, async (c) => {
    if (o.instance) await setInstanceStatus(c, o.instance.id, ['Terminating', 'TerminateFailed', 'Requested', 'CreateFailed'], 'Terminated', { terminated_at: deps.clock.now() });
    // Informational provider cost for reseller reconciliation (actual billing comes from provider records).
    if (o.supplyModel === 'reseller' && o.providerId && o.instance?.runningAt && o.providerCostPerHour !== null) {
      const seconds = BigInt(Math.max(0, Math.floor((deps.clock.now().getTime() - o.instance.runningAt.getTime()) / 1000)));
      const cost = (o.providerCostPerHour * BigInt(o.units) * seconds) / 3600n;
      await c.query(`insert into equip.float_ledger_entries (provider_id, kind, amount, sign, order_id, created_by, reason) values ($1,'provider_cost',$2,-1,$3,$4,'estimated runtime cost')`, [o.providerId, cost.toString(), orderId, deps.workerId]);
    }
    await instanceEvent(c, o.instance?.id ?? null, orderId, 'terminated', { reason, targets });
    await audit(c, { actorType: 'worker', actorId: deps.workerId, action: 'provider.terminate', targetType: 'order', targetId: orderId, reason, after: { targets } });
  });
  return done();
}

/** Expiry killer (UF-18): finalize on-chain and terminate at purchased expiry, even after restarts. */
export async function expiryHandler(job: ClaimedJob, deps: WorkerDeps): Promise<HandlerResult> {
  const { orderId } = OrderPayload.parse(job.payload);
  const o = await readOrder(deps, orderId);
  if (!o) return { kind: 'dead', message: 'order not found' };
  const chain = await chainOrder(deps, o);
  if (!chain) return later(30_000, 'order not visible on-chain');
  if (chain.status === 'Active') {
    const end = chain.startedAt + BigInt(chain.hours) * 3600n;
    const now = await deps.orders.latestTimestamp();
    if (now < end) return later(Number(end - now) * 1000, 'not yet expired');
    await fenced(deps.pool, job, async (c) => {
      await queueSignerTx(c, deps, 'finalize', orderId, `${deps.registry.contracts.GpuEscrow.address}:${o.onchainOrderId}`, 'finalize', [o.onchainOrderId]);
      await enqueue(c, { queue: 'terminate', dedupeKey: `terminate:${orderId}`, payload: { orderId, reason: 'expiry' }, orderId, priority: 15, runAt: new Date(deps.clock.now().getTime() + deps.env.EXPIRY_GRACE_SECONDS * 1000) });
    });
    return done();
  }
  if (['Stopped', 'Completed', 'Cancelled', 'Resolved'].includes(chain.status)) {
    await fenced(deps.pool, job, (c) => enqueue(c, { queue: 'terminate', dedupeKey: `terminate:${orderId}`, payload: { orderId, reason: 'expiry_after_end' }, orderId, priority: 15 }));
  }
  return done();
}

export { nowSec };
