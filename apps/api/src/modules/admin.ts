/**
 * Operational admin API (UF-28, UF-30, UF-32..35; FR-ADM-*). Role-gated, audited, rate limited, and
 * unable to move escrow funds (FR-ADM-05): dispute outcomes are prepared as proposals for the multisig;
 * float entries and manual balances require a second admin (dual control, enforced by DB policy).
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { inTx } from '@equip-gpu/db';
import { maxDisputeRefund } from '@equip-gpu/shared/billing';
import { AdmissionPauseRequest, DisputeProposalRequest, FlagUpdateRequest, FloatEntryApproval, FloatEntryRequest, JobRetryRequest, ManualBalanceRequest, Uuid } from '@equip-gpu/shared/api';
import { adminRetryDead, AppError, audit, enqueue, queueStats, readFloatPosition, usdgUnits } from '@equip-gpu/server';
import { route } from '../http';
import type { AppOptions } from '../app';

const Rows = z.object({ items: z.array(z.record(z.string(), z.unknown())) });
const json = (rows: unknown[]) => ({ items: JSON.parse(JSON.stringify(rows, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : Buffer.isBuffer(v) ? `0x${v.toString('hex')}` : v))) as Record<string, unknown>[] });
const RL = { max: 60, timeWindow: '1 minute' };

export function registerAdmin(app: FastifyInstance, opts: AppOptions): void {
  const { ctx } = opts;
  const env = ctx.env;
  const asAdmin = <T>(fn: (c: import('pg').PoolClient) => Promise<T>) => inTx(ctx.pool, 'app_admin', {}, fn);
  const list = (url: string, summary: string, sql: string) => route(app, { method: 'GET', url, summary, tags: ['admin'], auth: 'admin:viewer', rateLimit: RL, response: Rows, handler: async () => json((await asAdmin((c) => c.query(sql))).rows) });

  route(app, {
    method: 'GET', url: '/v1/admin/jobs', summary: 'Queue depth, age and dead-lettered jobs', tags: ['admin'], auth: 'admin:viewer', rateLimit: RL,
    response: z.object({ stats: z.array(z.record(z.string(), z.unknown())), dead: z.array(z.record(z.string(), z.unknown())) }),
    handler: async () => asAdmin(async (c) => ({ stats: (await queueStats(c)) as unknown as Record<string, unknown>[], dead: json((await c.query(`select id, queue, dedupe_key, attempts, last_error, order_id, updated_at from equip.jobs where status = 'dead' order by updated_at desc limit 100`)).rows).items })),
  });
  route(app, {
    method: 'POST', url: '/v1/admin/jobs/{jobId}/retry', summary: 'Replay a dead-lettered job (audited)', tags: ['admin'], auth: 'admin:operator', idempotent: true, rateLimit: RL,
    params: z.object({ jobId: z.string().regex(/^[0-9]+$/) }), body: JobRetryRequest, response: z.object({ ok: z.literal(true) }),
    handler: async ({ params, body, session, req }) => asAdmin(async (c) => {
      if (!(await adminRetryDead(c, BigInt(params.jobId)))) throw new AppError('NOT_FOUND', 'Dead job not found');
      await audit(c, { actorType: 'admin', actorId: session!.adminId!, action: 'job.retry', targetType: 'job', targetId: params.jobId, reason: body.reason, correlationId: req.id });
      return { ok: true as const };
    }),
  });

  list('/v1/admin/reservations', 'Admission reservations (non-terminal and recent)', `select id, sku_id, units, status, status_reason, expires_at, release_after, order_id, created_at from equip.admission_reservations where status <> 'released' or updated_at > now() - interval '1 day' order by created_at desc limit 200`);
  list('/v1/admin/alerts', 'Open operator alerts', `select id, kind, severity, dedupe_key, details, occurrences, opened_at, last_seen_at from equip.alerts where resolved_at is null order by opened_at desc limit 200`);
  list('/v1/admin/indexer', 'Indexer cursors and recent reorg alerts', `select chain_id, stream, block_number, block_hash, paused, paused_reason, updated_at from equip.indexer_cursors`);
  list('/v1/admin/signer', 'Signer intents (non-final)', `select id, chain_id, signer, purpose, order_id, status, nonce, final_tx_hash, last_error, updated_at from equip.signer_intents where status not in ('Final') order by created_at desc limit 200`);
  list('/v1/admin/findings', 'Open reconciliation findings', `select id, kind, severity, order_id, instance_id, details, auto_action, created_at from equip.reconciliation_findings where status = 'open' order by created_at desc limit 200`);
  list('/v1/admin/disputes', 'Disputes', `select id, order_id, status, reason, evidence_hash, proposal_refund, opened_at from equip.disputes order by opened_at desc limit 200`);
  list('/v1/admin/orders', 'Orders (latest)', `select id, onchain_order_id, status, amount, released_total, refunded_total, canonical, finality, created_at_chain from equip.orders order by created_at desc limit 200`);
  list('/v1/admin/instances', 'Instances (latest)', `select id, order_id, provider_instance_id, status, consecutive_failures, last_healthy_at, updated_at from equip.instances order by updated_at desc limit 200`);

  route(app, {
    method: 'POST', url: '/v1/admin/alerts/{alertId}/ack', summary: 'Acknowledge an alert', tags: ['admin'], auth: 'admin:operator', rateLimit: RL, params: z.object({ alertId: z.string().regex(/^[0-9]+$/) }), response: z.object({ ok: z.literal(true) }),
    handler: async ({ params, session, req }) => asAdmin(async (c) => {
      await c.query(`update equip.alerts set acknowledged_by = $2 where id = $1`, [params.alertId, session!.adminId]);
      await audit(c, { actorType: 'admin', actorId: session!.adminId!, action: 'alert.ack', targetType: 'alert', targetId: params.alertId, correlationId: req.id });
      return { ok: true as const };
    }),
  });

  route(app, {
    method: 'GET', url: '/v1/admin/float', summary: 'Reseller float positions (derived)', tags: ['admin'], auth: 'admin:viewer', rateLimit: RL, response: Rows,
    handler: async () => asAdmin(async (c) => {
      const ps = await c.query<{ provider_id: string }>(`select provider_id from equip.float_accounts`);
      const out = [];
      for (const p of ps.rows) out.push(await readFloatPosition(c, p.provider_id, { envExposureCap: usdgUnits(env.FLOAT_EXPOSURE_CAP_USDG), envSafetyBuffer: usdgUnits(env.FLOAT_SAFETY_BUFFER_USDG) }, ctx.clock.now()));
      return json(out);
    }),
  });
  route(app, {
    method: 'POST', url: '/v1/admin/float/{providerId}/entries', summary: 'Record a manual top-up or adjustment (pending second approval)', tags: ['admin'], auth: 'admin:finance', idempotent: true, status: 201, rateLimit: RL,
    params: z.object({ providerId: Uuid }), body: FloatEntryRequest, response: z.object({ entryId: z.string(), status: z.literal('pending_approval') }),
    handler: async ({ params, body, session, req }) => asAdmin(async (c) => {
      const r = await c.query<{ id: string }>(`insert into equip.float_ledger_entries (provider_id, kind, amount, sign, evidence_ref, reason, status, created_by) values ($1,$2,$3,$4,$5,$6,'pending_approval',$7) returning id`,
        [params.providerId, body.kind, body.amount, body.sign, body.evidenceRef, body.reason, session!.adminId]);
      await audit(c, { actorType: 'admin', actorId: session!.adminId!, action: 'float.entry.create', targetType: 'float_ledger_entry', targetId: r.rows[0]!.id, after: body, correlationId: req.id });
      return { entryId: r.rows[0]!.id, status: 'pending_approval' as const };
    }),
  });
  route(app, {
    method: 'POST', url: '/v1/admin/float/{providerId}/entries/approve', summary: 'Approve a pending float entry (a different admin)', tags: ['admin'], auth: 'admin:finance', rateLimit: RL,
    params: z.object({ providerId: Uuid }), body: FloatEntryApproval, response: z.object({ ok: z.literal(true) }),
    handler: async ({ params, body, session, req }) => asAdmin(async (c) => {
      const r = await c.query(`update equip.float_ledger_entries set status = 'posted', approved_by = $3 where id = $1 and provider_id = $2 and status = 'pending_approval' and created_by <> $3`, [body.entryId, params.providerId, session!.adminId]);
      if ((r.rowCount ?? 0) === 0) throw new AppError('FORBIDDEN', 'Entry not pending or approver is the creator');
      await audit(c, { actorType: 'admin', actorId: session!.adminId!, action: 'float.entry.approve', targetType: 'float_ledger_entry', targetId: body.entryId, correlationId: req.id });
      return { ok: true as const };
    }),
  });
  route(app, {
    method: 'POST', url: '/v1/admin/float/{providerId}/balance', summary: 'Record a manual provider balance observation (untrusted until approved)', tags: ['admin'], auth: 'admin:finance', idempotent: true, status: 201, rateLimit: RL,
    params: z.object({ providerId: Uuid }), body: ManualBalanceRequest, response: z.object({ snapshotId: z.string() }),
    handler: async ({ params, body, session, req }) => asAdmin(async (c) => {
      const observed = new Date(body.observedAt);
      const r = await c.query<{ id: string }>(`insert into equip.provider_balance_snapshots (provider_id, balance, source, trusted, evidence_ref, observed_at, expires_at, created_by) values ($1,$2,'manual',false,$3,$4,$5,$6) returning id`,
        [params.providerId, body.balance, body.evidenceRef, observed, new Date(observed.getTime() + env.FLOAT_BALANCE_STALE_SECONDS * 1000), session!.adminId]);
      await audit(c, { actorType: 'admin', actorId: session!.adminId!, action: 'float.balance.record', targetType: 'provider_balance_snapshot', targetId: r.rows[0]!.id, after: body, correlationId: req.id });
      return { snapshotId: r.rows[0]!.id };
    }),
  });
  route(app, {
    method: 'POST', url: '/v1/admin/float/{providerId}/balance/{snapshotId}/approve', summary: 'Approve a manual balance (a different admin)', tags: ['admin'], auth: 'admin:finance', rateLimit: RL,
    params: z.object({ providerId: Uuid, snapshotId: z.string().regex(/^[0-9]+$/) }), response: z.object({ ok: z.literal(true) }),
    handler: async ({ params, session, req }) => asAdmin(async (c) => {
      const r = await c.query(`update equip.provider_balance_snapshots set trusted = true, approved_by = $3 where id = $1 and provider_id = $2 and source = 'manual' and trusted = false and created_by <> $3`, [params.snapshotId, params.providerId, session!.adminId]);
      if ((r.rowCount ?? 0) === 0) throw new AppError('FORBIDDEN', 'Snapshot not pending or approver is the creator');
      await audit(c, { actorType: 'admin', actorId: session!.adminId!, action: 'float.balance.approve', targetType: 'provider_balance_snapshot', targetId: params.snapshotId, correlationId: req.id });
      return { ok: true as const };
    }),
  });

  route(app, {
    method: 'POST', url: '/v1/admin/disputes/{disputeId}/proposal', summary: 'Prepare a dispute resolution proposal for the multisig (no fund movement)', tags: ['admin'], auth: 'admin:finance', idempotent: true, rateLimit: RL,
    params: z.object({ disputeId: Uuid }), body: DisputeProposalRequest,
    response: z.object({ disputeId: z.string(), status: z.literal('ProposalPending'), proposal: z.object({ to: z.string(), functionName: z.literal('resolveDispute'), args: z.array(z.string()), note: z.string() }) }),
    handler: async ({ params, body, session, req }) => asAdmin(async (c) => {
      const d = await c.query<{ order_id: string; status: string; amount: string; released_total: string; refunded_total: string; onchain_order_id: string }>(
        `select d.order_id, d.status, o.amount, o.released_total, o.refunded_total, o.onchain_order_id from equip.disputes d join equip.orders o on o.id = d.order_id where d.id = $1`, [params.disputeId]);
      const row = d.rows[0];
      if (!row) throw new AppError('NOT_FOUND');
      if (!['Opened', 'UnderReview'].includes(row.status)) throw new AppError('CONFLICT', 'Dispute is not awaiting a proposal');
      const bound = maxDisputeRefund(BigInt(row.amount), BigInt(row.released_total), BigInt(row.refunded_total));
      if (BigInt(body.refundToBuyer) > bound) throw new AppError('VALIDATION_FAILED', 'refundToBuyer exceeds the unreleased escrow balance', { errors: [{ path: 'body.refundToBuyer', message: `max ${bound}` }] });
      await c.query(`update equip.disputes set status = 'ProposalPending', proposal_refund = $2, proposal_by = $3, updated_at = now() where id = $1`, [params.disputeId, body.refundToBuyer, session!.adminId]);
      await audit(c, { actorType: 'admin', actorId: session!.adminId!, action: 'dispute.proposal', targetType: 'dispute', targetId: params.disputeId, after: { refundToBuyer: body.refundToBuyer, bound: bound.toString() }, reason: body.rationale, correlationId: req.id });
      return { disputeId: params.disputeId, status: 'ProposalPending' as const, proposal: { to: ctx.registry.contracts.GpuEscrow.address, functionName: 'resolveDispute' as const, args: [row.onchain_order_id, body.refundToBuyer], note: 'For review and execution by the dispute resolver multisig outside the backend (provisional ABI).' } };
    }),
  });

  route(app, { method: 'GET', url: '/v1/admin/flags', summary: 'Feature flags', tags: ['admin'], auth: 'admin:viewer', rateLimit: RL, response: Rows, handler: async () => json((await asAdmin((c) => c.query(`select key, value, updated_by, updated_at from equip.feature_flags order by key`))).rows) });
  route(app, {
    method: 'PUT', url: '/v1/admin/flags', summary: 'Set a feature flag (audited)', tags: ['admin'], auth: 'admin:operator', rateLimit: RL, body: FlagUpdateRequest, response: z.object({ ok: z.literal(true) }),
    handler: async ({ body, session, req }) => asAdmin(async (c) => {
      const before = await c.query(`select value from equip.feature_flags where key = $1`, [body.key]);
      await c.query(`insert into equip.feature_flags (key, value, updated_by) values ($1,$2,$3) on conflict (key) do update set value = excluded.value, updated_by = excluded.updated_by, updated_at = now()`, [body.key, JSON.stringify(body.value), session!.adminId]);
      await audit(c, { actorType: 'admin', actorId: session!.adminId!, action: 'flag.set', targetType: 'feature_flag', targetId: body.key, before: before.rows[0]?.value ?? null, after: body.value, reason: body.reason, correlationId: req.id });
      return { ok: true as const };
    }),
  });
  route(app, {
    method: 'POST', url: '/v1/admin/admission/pause', summary: 'Pause or resume permit issuance', tags: ['admin'], auth: 'admin:operator', rateLimit: RL, body: AdmissionPauseRequest, response: z.object({ paused: z.boolean() }),
    handler: async ({ body, session, req }) => asAdmin(async (c) => {
      await c.query(`insert into equip.feature_flags (key, value, updated_by) values ('admission.paused', $1, $2) on conflict (key) do update set value = excluded.value, updated_by = excluded.updated_by, updated_at = now()`, [JSON.stringify(body.paused), session!.adminId]);
      await audit(c, { actorType: 'admin', actorId: session!.adminId!, action: body.paused ? 'admission.pause' : 'admission.resume', targetType: 'feature_flag', targetId: 'admission.paused', reason: body.reason, correlationId: req.id });
      return { paused: body.paused };
    }),
  });
  route(app, {
    method: 'POST', url: '/v1/admin/orders/{orderId}/resync', summary: 'Re-read chain state for an order (reconcile job)', tags: ['admin'], auth: 'admin:operator', rateLimit: RL, params: z.object({ orderId: Uuid }), response: z.object({ queued: z.boolean() }),
    handler: async ({ params, session, req }) => asAdmin(async (c) => {
      const id = await enqueue(c, { queue: 'reconcile', dedupeKey: `admin-resync:${params.orderId}`, payload: { orderId: params.orderId, reason: 'admin_resync' }, orderId: params.orderId, priority: 5 });
      await audit(c, { actorType: 'admin', actorId: session!.adminId!, action: 'order.resync', targetType: 'order', targetId: params.orderId, correlationId: req.id });
      return { queued: id !== null };
    }),
  });
}
