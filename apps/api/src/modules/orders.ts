/**
 * Quotes, admission/permits, order intents, orders, instances, SSH keys, history, disputes and credit
 * preview (UF-09..UF-26, UF-32; subphases 2.5, 2.6, 2.7, 2.13). Every query filters by the session user
 * AND runs under RLS (broken object-level authorization is answered with 404). Client-reported
 * transaction hashes are recorded as `Submitted` only; confirmation comes from the indexer.
 */
import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { escrowCall } from '@equip-gpu/chain';
import { MorphoCreditAdapter, planDirectBorrow } from '@equip-gpu/credit';
import { parseSshPublicKey, SshKeyError } from '@equip-gpu/crypto';
import { inTx } from '@equip-gpu/db';
import { userStopBilled, canCancelUnstarted, maxDisputeRefund, type EscrowStatus } from '@equip-gpu/shared/billing';
import {
  BorrowPlanRequest, BorrowPlanResponse, CancelCallResponse, CreateOrderRequest, CreditMarketsResponse, CreditPositionResponse, DisputeRequest, DisputeResponse, HistoryQuery, HistoryResponse, InstanceAccess, InstanceListResponse,
  InstanceSummary, OrderDetail, OrderIntentResponse, OrderListResponse, PageQuery, QuoteRequest, QuoteResponse, ReportOrderTxRequest, ReportTxRequest, ReportTxResponse, SshKey, SshKeyCreate,
  SshKeyListResponse, StopCallResponse, Uuid,
} from '@equip-gpu/shared/api';
import type { OrderState } from '@equip-gpu/shared/state';
import { admitOrder, AppError, audit, createQuote, intentCall, jsonArgs, parseStoredPermit, projectOrder, toUnixSeconds } from '@equip-gpu/server';
import { route } from '../http';
import type { AppOptions } from '../app';

const P = { quoteId: z.object({ quoteId: Uuid }), intentId: z.object({ intentId: Uuid }), orderId: z.object({ orderId: Uuid }), keyId: z.object({ keyId: Uuid }) };
const hex = (b: Buffer | null) => (b ? (`0x${b.toString('hex')}` as `0x${string}`) : null);
const cursorOf = (at: Date, id: string) => Buffer.from(JSON.stringify([at.toISOString(), id])).toString('base64url');
function parseCursor(c: string | undefined, idOk: (v: string) => boolean = (v) => Uuid.safeParse(v).success): [string, string] | null {
  if (!c) return null;
  try {
    const v = JSON.parse(Buffer.from(c, 'base64url').toString()) as unknown;
    if (Array.isArray(v) && typeof v[0] === 'string' && !Number.isNaN(Date.parse(v[0])) && typeof v[1] === 'string' && idOk(v[1])) return [v[0], v[1]];
  } catch { /* invalid */ }
  throw new AppError('VALIDATION_FAILED', 'Invalid cursor');
}

interface OrderRow { id: string; chain_id: number; onchain_order_id: string; status: EscrowStatus; sku_id: string | null; units: number; hours: number; amount: string; price_per_unit_hour: string; fee_bps: number;
  created_at_chain: Date; started_at: Date | null; ended_at: Date | null; released_total: string; refunded_total: string; finality: 'soft' | 'safe' | 'final'; billed: string | null;
  escrow_address: Buffer; payout_address: Buffer; treasury_address: Buffer; supply_model: 'reseller' | 'direct_usdg' | null; inst_status: string | null; last_healthy_at: Date | null; canonical: boolean; created_at: Date;
  gpu_model?: string | null; region_code?: string | null }

/** SM-ORDER aggregate derived from the chain mirror (authoritative) and instance state. */
export function aggregateStatus(o: Pick<OrderRow, 'status' | 'inst_status' | 'canonical'>): OrderState {
  if (!o.canonical) return 'Failed';
  if (o.status === 'Pending') return o.inst_status && o.inst_status !== 'Requested' ? 'Provisioning' : 'Escrowed';
  return o.status as OrderState;
}

const ORDER_SELECT = `select o.id, o.chain_id, o.onchain_order_id, o.status, o.sku_id, o.units, o.hours, o.amount, o.price_per_unit_hour, o.fee_bps, o.created_at_chain, o.started_at, o.ended_at,
  o.released_total, o.refunded_total, o.finality, o.billed, o.escrow_address, o.payout_address, o.treasury_address, o.supply_model, i.status inst_status, i.last_healthy_at, o.canonical, o.created_at,
  s.gpu_model, s.region_code
  from equip.orders o left join equip.instances i on i.order_id = o.id left join equip.skus s on s.id = o.sku_id`;

function summary(o: OrderRow, disputable?: boolean) {
  return {
    orderId: o.id, chainId: o.chain_id, onchainOrderId: o.onchain_order_id, status: o.status, aggregateStatus: aggregateStatus(o), skuId: o.sku_id ?? '00000000-0000-0000-0000-000000000000',
    units: o.units, hours: o.hours, amount: o.amount, pricePerUnitHour: o.price_per_unit_hour, feeBps: o.fee_bps, createdAt: o.created_at_chain.toISOString(),
    startedAt: o.started_at?.toISOString() ?? null, endedAt: o.ended_at?.toISOString() ?? null, releasedTotal: o.released_total, refundedTotal: o.refunded_total, finality: o.finality,
    gpuModel: o.gpu_model ?? null, regionCode: o.region_code ?? null,
    ...(disputable === undefined ? {} : { disputable }),
  };
}

export function registerOrders(app: FastifyInstance, opts: AppOptions): void {
  const { ctx } = opts;
  const env = ctx.env;
  const escrow = ctx.registry.contracts.GpuEscrow.address;
  /**
   * Escrow that holds this order. Every order is keyed by (chain, escrow, on-chain id); after a
   * contract redeployment (ADR-89) orders created on the retired escrow keep their address and must never be sent to
   * the current escrow, where the same on-chain id belongs to a different order.
   */
  const escrowOf = (o: OrderRow): `0x${string}` => {
    const own = hex(o.escrow_address) as `0x${string}`;
    if (own.toLowerCase() !== escrow.toLowerCase()) throw new AppError('CONFLICT', 'This order belongs to a retired escrow contract; on-chain actions are no longer offered for it');
    return own;
  };
  /** Same rule as POST /disputes: current escrow, and active or ended inside the dispute window. */
  const inDisputeWindow = (o: OrderRow, now: Date): boolean =>
    o.status === 'Active' || ((o.status === 'Stopped' || o.status === 'Completed') && o.ended_at !== null && now.getTime() <= o.ended_at.getTime() + env.DISPUTE_WINDOW_SECONDS * 1000);
  const disputableOf = (o: OrderRow): boolean =>
    (hex(o.escrow_address) ?? '').toLowerCase() === escrow.toLowerCase() && inDisputeWindow(o, ctx.clock.now());
  const settleParams = { releaseDelaySeconds: BigInt(env.RELEASE_DELAY_SECONDS), disputeWindowSeconds: BigInt(env.DISPUTE_WINDOW_SECONDS) };

  async function ownOrder(userId: string, wallet: string, orderId: string): Promise<OrderRow> {
    const r = await inTx(ctx.pool, 'app_api', { userId, wallet }, (c) => c.query<OrderRow>(`${ORDER_SELECT} where o.id = $1 and (o.user_id = $2 or o.buyer_address = decode($3,'hex'))`, [orderId, userId, wallet.slice(2)]));
    if (!r.rows[0]) throw new AppError('NOT_FOUND');
    return r.rows[0];
  }

  // ------------------------------------------------------------------------- quotes
  route(app, {
    method: 'POST', url: '/v1/quotes', summary: 'Create a firm quote (server-side exact arithmetic)', tags: ['quotes'], auth: 'session', geo: true, idempotent: true, status: 201, body: QuoteRequest, response: QuoteResponse,
    rateLimit: { max: 30, timeWindow: '1 minute' },
    handler: async ({ body, session }) => createQuote(ctx, { userId: session!.userId, wallet: session!.wallet }, body),
  });
  route(app, {
    method: 'GET', url: '/v1/quotes/{quoteId}', summary: 'Quote state', tags: ['quotes'], auth: 'session', params: P.quoteId, response: QuoteResponse,
    handler: async ({ params, session }) => {
      const r = await inTx(ctx.pool, 'app_api', { userId: session!.userId }, (c) => c.query<{ id: string; expires_at: Date; method: 'usdg' | 'stock' | 'credit'; sku_id: string; units: number; hours: number; price_per_unit_hour: string; amount: string; fee_bps: number; billing_mode: 'hourly' | 'minute'; blockers: string[]; consumed_at: Date | null }>(
        `select id, expires_at, method, sku_id, units, hours, price_per_unit_hour, amount, fee_bps, billing_mode, blockers, consumed_at from equip.quotes where id = $1 and user_id = $2`, [params.quoteId, session!.userId]));
      const q = r.rows[0];
      if (!q) throw new AppError('NOT_FOUND');
      return { quoteId: q.id, expiresAt: q.expires_at.toISOString(), method: q.method, skuId: q.sku_id, units: q.units, hours: q.hours, pricePerUnitHour: q.price_per_unit_hour, amount: q.amount, usdgDecimals: 6 as const, feeBps: q.fee_bps, billingMode: q.billing_mode, blockers: q.blockers as never, consumed: q.consumed_at !== null, kind: 'firm' as const };
    },
  });

  // ------------------------------------------------------------------------- admission and intents
  route(app, {
    method: 'POST', url: '/v1/orders', summary: 'Admission: reserve capacity and issue a provisional OrderPermit', tags: ['orders'], auth: 'session', geo: true, idempotent: true, status: 201, body: CreateOrderRequest, response: OrderIntentResponse,
    rateLimit: { max: 10, timeWindow: '1 minute' },
    handler: async ({ body, session, req }) => {
      const geo = app.geoDecision(req);
      return admitOrder(ctx, { userId: session!.userId, wallet: session!.wallet, countryCode: geo.countryCode }, body);
    },
  });
  route(app, {
    method: 'GET', url: '/v1/orders/intents/{intentId}', summary: 'Intent, reservation and permit status', tags: ['orders'], auth: 'session', params: P.intentId, response: OrderIntentResponse,
    handler: async ({ params, session }) => {
      const r = await inTx(ctx.pool, 'app_api', { userId: session!.userId }, (c) => c.query<{ id: string; status: string; expires_at: Date; reservation_id: string; rstatus: never; message: Record<string, unknown> | null; signature: Buffer | null; signer: Buffer | null; pexp: Date | null; chain_id: number | null; vc: Buffer | null; schema: string | null;
        method: string | null; qexp: Date | null; max_amount_in: string | null; min_usdg_out: string | null; swap_target: Buffer | null; swap_calldata: Buffer | null }>(
        `select i.id, i.status, i.expires_at, i.reservation_id, r.status rstatus, p.message, p.signature, p.signer, p.expires_at pexp, p.chain_id, p.verifying_contract vc, p.schema,
                q.method, q.expires_at qexp, q.max_amount_in, q.min_usdg_out, q.swap_target, q.swap_calldata
         from equip.order_intents i join equip.admission_reservations r on r.id = i.reservation_id left join equip.order_permits p on p.id = i.permit_id
         left join equip.quotes q on q.id = i.quote_id
         where i.id = $1 and i.user_id = $2`, [params.intentId, session!.userId]));
      const x = r.rows[0];
      if (!x) throw new AppError('NOT_FOUND');
      const { ORDER_PERMIT_TYPES, permitDomain } = await import('@equip-gpu/chain');
      const permit = x.signature && x.message && x.signer && x.pexp && x.chain_id && x.vc
        ? { schema: x.schema ?? '', provisional: true as const, typedData: { domain: permitDomain(x.chain_id, hex(x.vc)!), types: { OrderPermit: [...ORDER_PERMIT_TYPES.OrderPermit] }, primaryType: 'OrderPermit' as const, message: x.message as never }, signature: hex(x.signature)!, signer: hex(x.signer)!, expiresAt: x.pexp.toISOString() }
        : null;
      // Rebuild the wallet call so a client can recover a pending intent after a reload (only while signable).
      let call = null;
      let approvals: Array<{ token: `0x${string}`; spender: `0x${string}`; amount: string }> = [];
      if (permit && x.message && x.signature && x.method && (x.status === 'AwaitingSignature' || x.status === 'Submitted') && x.chain_id === env.CHAIN_ID) {
        const m = parseStoredPermit(x.message);
        const built = intentCall(ctx, {
          method: x.method, tokenIn: m.tokenIn === '0x0000000000000000000000000000000000000000' ? null : m.tokenIn, skuOnchainId: m.skuId, units: m.units, hours: m.durationSeconds / 3600, maxPrice: m.maxPrice,
          swap: x.method === 'stock' && x.max_amount_in && x.min_usdg_out && x.swap_target && x.swap_calldata && x.qexp
            ? { maxAmountIn: BigInt(x.max_amount_in), minUsdgOut: BigInt(x.min_usdg_out), target: hex(x.swap_target)!, data: hex(x.swap_calldata)!, deadline: BigInt(Math.floor(x.qexp.getTime() / 1000)) }
            : null,
        }, m, hex(x.signature)!);
        call = built.call;
        approvals = built.approvals;
      }
      return { intentId: x.id, reservationId: x.reservation_id, status: x.status, expiresAt: x.expires_at.toISOString(), reservationStatus: x.rstatus, permit, call, approvals };
    },
  });
  route(app, {
    method: 'DELETE', url: '/v1/orders/intents/{intentId}', summary: 'Abandon an intent before signing (release waits for chain reconciliation)', tags: ['orders'], auth: 'session', params: P.intentId, response: z.object({ ok: z.literal(true), reservationStatus: z.string() }),
    handler: async ({ params, session, req }) => inTx(ctx.pool, 'app_api', { userId: session!.userId }, async (c) => {
      const i = await c.query<{ reservation_id: string; status: string }>(`update equip.order_intents set status = 'Abandoned', updated_at = now() where id = $1 and user_id = $2 and status = 'AwaitingSignature' returning reservation_id, status`, [params.intentId, session!.userId]);
      if (!i.rows[0]) throw new AppError('NOT_FOUND', 'Intent not found or no longer abandonable');
      const r = await c.query<{ status: string }>(`update equip.admission_reservations set status = case when status = 'reserved' then 'released' else 'cancelled' end, status_reason = 'abandoned_by_buyer', updated_at = now()
        where id = $1 and status in ('reserved','permit_issued') returning status`, [i.rows[0].reservation_id]);
      await audit(c, { actorType: 'user', actorId: session!.userId, action: 'intent.abandon', targetType: 'order_intent', targetId: params.intentId, correlationId: req.id });
      return { ok: true as const, reservationStatus: r.rows[0]?.status ?? 'unchanged' };
    }),
  });
  route(app, {
    method: 'POST', url: '/v1/orders/intents/{intentId}/transactions', summary: 'Report a submitted transaction hash (never treated as confirmation)', tags: ['orders'], auth: 'session', params: P.intentId, body: ReportTxRequest, response: ReportTxResponse, status: 202,
    handler: async ({ params, body, session }) => inTx(ctx.pool, 'app_api', { userId: session!.userId, wallet: session!.wallet }, async (c) => {
      const i = await c.query(`select 1 from equip.order_intents where id = $1 and user_id = $2`, [params.intentId, session!.userId]);
      if ((i.rowCount ?? 0) === 0) throw new AppError('NOT_FOUND');
      const r = await c.query<{ id: string }>(`insert into equip.payments (intent_id, user_id, kind, chain_id, tx_hash, from_address, status) values ($1,$2,$3,$4,decode($5,'hex'),decode($6,'hex'),'Submitted')
        on conflict (chain_id, tx_hash) do nothing returning id`, [params.intentId, session!.userId, body.kind, env.CHAIN_ID, body.txHash.slice(2), session!.wallet.slice(2)]);
      if (!r.rows[0]) throw new AppError('CONFLICT', 'Transaction hash already reported');
      await c.query(`update equip.order_intents set status = 'Submitted', updated_at = now() where id = $1 and status = 'AwaitingSignature'`, [params.intentId]);
      return { paymentId: r.rows[0].id, status: 'Submitted' as const, note: 'Recorded as submitted. Confirmation requires the indexed on-chain event at the configured depth.' };
    }),
  });
  route(app, {
    method: 'POST', url: '/v1/orders/{orderId}/transactions', summary: 'Report a submitted stop/cancel/dispute transaction (never treated as confirmation)', tags: ['orders'], auth: 'session', params: P.orderId, body: ReportOrderTxRequest, response: ReportTxResponse, status: 202,
    handler: async ({ params, body, session }) => {
      const o = await ownOrder(session!.userId, session!.wallet, params.orderId);
      return inTx(ctx.pool, 'app_api', { userId: session!.userId, wallet: session!.wallet }, async (c) => {
        const r = await c.query<{ id: string }>(`insert into equip.payments (order_id, user_id, kind, chain_id, tx_hash, from_address, status) values ($1,$2,$3,$4,decode($5,'hex'),decode($6,'hex'),'Submitted')
          on conflict (chain_id, tx_hash) do nothing returning id`, [o.id, session!.userId, body.kind, env.CHAIN_ID, body.txHash.slice(2), session!.wallet.slice(2)]);
        if (!r.rows[0]) throw new AppError('CONFLICT', 'Transaction hash already reported');
        return { paymentId: r.rows[0].id, status: 'Submitted' as const, note: 'Recorded as submitted. The order state changes only after the indexed on-chain event.' };
      });
    },
  });

  // ------------------------------------------------------------------------- orders
  route(app, {
    method: 'GET', url: '/v1/orders', summary: "Buyer's orders (keyset pagination)", tags: ['orders'], auth: 'session', query: PageQuery, response: OrderListResponse,
    handler: async ({ query, session }) => {
      const cur = parseCursor(query.cursor);
      const vals: unknown[] = [session!.userId, session!.wallet.slice(2), query.limit + 1];
      let cond = '';
      if (cur) { vals.push(cur[0], cur[1]); cond = `and (o.created_at, o.id) < ($4::timestamptz, $5::uuid)`; }
      const r = await inTx(ctx.pool, 'app_api', { userId: session!.userId, wallet: session!.wallet }, (c) => c.query<OrderRow>(
        `${ORDER_SELECT} where (o.user_id = $1 or o.buyer_address = decode($2,'hex')) ${cond} order by o.created_at desc, o.id desc limit $3`, vals));
      const items = r.rows.slice(0, query.limit);
      const last = items[items.length - 1];
      return { items: items.map((o) => summary(o, disputableOf(o))), nextCursor: r.rows.length > query.limit && last ? cursorOf(last.created_at, last.id) : null };
    },
  });
  route(app, {
    method: 'GET', url: '/v1/orders/{orderId}', summary: 'Order with chain state, instance summary and settlement projection', tags: ['orders'], auth: 'session', params: P.orderId, response: OrderDetail,
    handler: async ({ params, session }) => {
      const o = await ownOrder(session!.userId, session!.wallet, params.orderId);
      const p = projectOrder(o, env.BILLING_MODE, ctx.clock.now(), settleParams);
      return { ...summary(o, disputableOf(o)), payoutAddress: hex(o.payout_address)!, treasuryAddress: hex(o.treasury_address)!, supplyModel: o.supply_model ?? 'direct_usdg',
        instance: o.inst_status ? { status: o.inst_status as never, lastHealthyAt: o.last_healthy_at?.toISOString() ?? null } : null,
        settlement: { accrued: p.accrued.toString(), releasable: p.releasable.toString(), outstanding: p.outstanding.toString(), refundDue: p.refundDue.toString(), billingMode: env.BILLING_MODE, kind: 'projection' as const } };
    },
  });
  route(app, {
    method: 'POST', url: '/v1/orders/{orderId}/stop-call', summary: 'Contract call descriptor for stop with billing preview', tags: ['orders'], auth: 'session', params: P.orderId, response: StopCallResponse,
    handler: async ({ params, session }) => {
      const o = await ownOrder(session!.userId, session!.wallet, params.orderId);
      const orderEscrow = escrowOf(o);
      if (o.status !== 'Active' || !o.started_at) throw new AppError('CONFLICT', 'Only active orders can be stopped');
      const billed = userStopBilled({ pricePerUnitHour: BigInt(o.price_per_unit_hour), units: o.units, hours: o.hours, feeBps: o.fee_bps }, env.BILLING_MODE, toUnixSeconds(o.started_at), toUnixSeconds(ctx.clock.now()));
      const call = escrowCall(o.chain_id, orderEscrow, 'stop', [BigInt(o.onchain_order_id)]);
      return { call: { chainId: call.chainId, to: call.to, functionName: call.functionName, args: jsonArgs(call.args), value: '0', provisional: true, abiVersion: call.abiVersion, data: call.data }, preview: { billed: billed.toString(), refund: (BigInt(o.amount) - billed).toString(), billingMode: env.BILLING_MODE, kind: 'projection' as const } };
    },
  });
  route(app, {
    method: 'POST', url: '/v1/orders/{orderId}/cancel-call', summary: 'Contract call for cancelUnstarted (after START_TIMEOUT)', tags: ['orders'], auth: 'session', params: P.orderId, response: CancelCallResponse,
    handler: async ({ params, session }) => {
      const o = await ownOrder(session!.userId, session!.wallet, params.orderId);
      const orderEscrow = escrowOf(o);
      if (o.status !== 'Pending') throw new AppError('CONFLICT', 'Only unstarted orders can be cancelled');
      const eligibleAt = new Date(o.created_at_chain.getTime() + env.START_TIMEOUT_SECONDS * 1000);
      const call = escrowCall(o.chain_id, orderEscrow, 'cancelUnstarted', [BigInt(o.onchain_order_id)]);
      return { call: { chainId: call.chainId, to: call.to, functionName: call.functionName, args: jsonArgs(call.args), value: '0', provisional: true, abiVersion: call.abiVersion, data: call.data }, eligibleAt: eligibleAt.toISOString(), eligible: canCancelUnstarted(toUnixSeconds(o.created_at_chain), toUnixSeconds(ctx.clock.now()), BigInt(env.START_TIMEOUT_SECONDS)) };
    },
  });
  route(app, {
    method: 'POST', url: '/v1/orders/{orderId}/disputes', summary: 'Open a dispute (record + openDispute call)', tags: ['orders'], auth: 'session', idempotent: true, status: 201, params: P.orderId, body: DisputeRequest, response: DisputeResponse,
    handler: async ({ params, body, session, req }) => {
      const o = await ownOrder(session!.userId, session!.wallet, params.orderId);
      const orderEscrow = escrowOf(o);
      const now = ctx.clock.now();
      const inWindow = inDisputeWindow(o, now);
      if (!inWindow) throw new AppError('DISPUTE_WINDOW_CLOSED');
      const evidenceHash = body.evidence ? (`0x${createHash('sha256').update(body.evidence).digest('hex')}` as `0x${string}`) : null;
      const d = await inTx(ctx.pool, 'app_api', { userId: session!.userId, wallet: session!.wallet }, async (c) => {
        const r = await c.query<{ id: string }>(`insert into equip.disputes (order_id, user_id, reason, evidence_hash) values ($1,$2,$3,$4) on conflict do nothing returning id`,
          [o.id, session!.userId, body.reason, evidenceHash ? Buffer.from(evidenceHash.slice(2), 'hex') : null]);
        if (!r.rows[0]) throw new AppError('CONFLICT', 'A dispute is already open for this order');
        await audit(c, { actorType: 'user', actorId: session!.userId, action: 'dispute.open', targetType: 'order', targetId: o.id, correlationId: req.id });
        return r.rows[0].id;
      });
      const call = escrowCall(o.chain_id, orderEscrow, 'openDispute', [BigInt(o.onchain_order_id)]);
      return { disputeId: d, status: 'Opened' as const, evidenceHash, call: { chainId: call.chainId, to: call.to, functionName: call.functionName, args: jsonArgs(call.args), value: '0', provisional: true, abiVersion: call.abiVersion, data: call.data } };
    },
  });

  // ------------------------------------------------------------------------- instances
  const instRow = `select o.id order_id, i.status, i.region, i.running_at, i.terminated_at, i.last_healthy_at, i.consecutive_failures, p.mode, i.created_at, i.access, i.ssh_key_fingerprint,
      s.gpu_model, o.units, o.hours
    from equip.instances i join equip.orders o on o.id = i.order_id join equip.providers p on p.id = i.provider_id left join equip.skus s on s.id = o.sku_id`;
  type InstRow = { order_id: string; status: never; region: string | null; running_at: Date | null; terminated_at: Date | null; last_healthy_at: Date | null; consecutive_failures: number; mode: 'mock' | 'sandbox' | 'live'; created_at: Date; access: { host: string; port: number; username: string } | null; ssh_key_fingerprint: string | null; gpu_model: string | null; units: number; hours: number };
  const instOut = (i: InstRow) => ({ orderId: i.order_id, status: i.status, region: i.region, runningAt: i.running_at?.toISOString() ?? null, terminatedAt: i.terminated_at?.toISOString() ?? null, lastHealthyAt: i.last_healthy_at?.toISOString() ?? null, consecutiveFailures: i.consecutive_failures, providerMode: i.mode, gpuModel: i.gpu_model, units: i.units, hours: i.hours });
  route(app, {
    method: 'GET', url: '/v1/instances', summary: "Buyer's instances", tags: ['instances'], auth: 'session', query: PageQuery, response: InstanceListResponse,
    handler: async ({ query, session }) => {
      const cur = parseCursor(query.cursor);
      const vals: unknown[] = [session!.userId, session!.wallet.slice(2), query.limit + 1];
      let cond = '';
      if (cur) { vals.push(cur[0], cur[1]); cond = 'and (i.created_at, o.id) < ($4::timestamptz, $5::uuid)'; }
      const r = await inTx(ctx.pool, 'app_api', { userId: session!.userId, wallet: session!.wallet }, (c) => c.query<InstRow>(`${instRow} where (o.user_id = $1 or o.buyer_address = decode($2,'hex')) ${cond} order by i.created_at desc, o.id desc limit $3`, vals));
      const items = r.rows.slice(0, query.limit);
      const last = items[items.length - 1];
      return { items: items.map(instOut), nextCursor: r.rows.length > query.limit && last ? cursorOf(last.created_at, last.order_id) : null };
    },
  });
  async function ownInstance(session: { userId: string; wallet: string }, orderId: string): Promise<InstRow> {
    const r = await inTx(ctx.pool, 'app_api', { userId: session.userId, wallet: session.wallet }, (c) => c.query<InstRow>(`${instRow} where o.id = $1 and (o.user_id = $2 or o.buyer_address = decode($3,'hex'))`, [orderId, session.userId, session.wallet.slice(2)]));
    if (!r.rows[0]) throw new AppError('NOT_FOUND');
    return r.rows[0];
  }
  route(app, { method: 'GET', url: '/v1/instances/{orderId}', summary: 'Instance detail and health summary', tags: ['instances'], auth: 'session', params: P.orderId, response: InstanceSummary, handler: async ({ params, session }) => instOut(await ownInstance(session!, params.orderId)) });
  route(app, {
    method: 'GET', url: '/v1/instances/{orderId}/access', summary: 'Connection details (host, port, username, SSH key fingerprint); no secrets', tags: ['instances'], auth: 'session', params: P.orderId, response: InstanceAccess,
    rateLimit: { max: 10, timeWindow: '1 minute' },
    handler: async ({ params, session }) => {
      const i = await ownInstance(session!, params.orderId);
      if (i.status !== 'Running' || !i.access) throw new AppError('CONFLICT', 'Instance is not running');
      return { host: i.access.host, port: i.access.port, username: i.access.username, sshKeyFingerprint: i.ssh_key_fingerprint ?? '' };
    },
  });

  // ------------------------------------------------------------------------- SSH keys
  route(app, {
    method: 'GET', url: '/v1/account/ssh-keys', summary: 'List SSH public keys', tags: ['account'], auth: 'session', response: SshKeyListResponse,
    handler: async ({ session }) => {
      const r = await inTx(ctx.pool, 'app_api', { userId: session!.userId }, (c) => c.query<{ id: string; name: string; fingerprint: string; algorithm: string; created_at: Date }>(`select id, name, fingerprint, algorithm, created_at from equip.user_ssh_keys where user_id = $1 and revoked_at is null order by created_at`, [session!.userId]));
      return { items: r.rows.map((k) => ({ id: k.id, name: k.name, fingerprint: k.fingerprint, algorithm: k.algorithm, createdAt: k.created_at.toISOString() })) };
    },
  });
  route(app, {
    method: 'PUT', url: '/v1/account/ssh-keys', summary: 'Add an SSH public key (private keys are rejected)', tags: ['account'], auth: 'session', body: SshKeyCreate, response: SshKey, status: 201,
    handler: async ({ body, session }) => {
      let k;
      try { k = parseSshPublicKey(body.publicKey); } catch (e) { throw new AppError('INVALID_SSH_KEY', e instanceof SshKeyError ? e.message : 'Invalid SSH public key'); }
      const r = await inTx(ctx.pool, 'app_api', { userId: session!.userId }, (c) => c.query<{ id: string; created_at: Date }>(
        `insert into equip.user_ssh_keys (user_id, name, algorithm, public_key, fingerprint) values ($1,$2,$3,$4,$5)
         on conflict (user_id, fingerprint) do update set name = excluded.name, revoked_at = null returning id, created_at`, [session!.userId, body.name, k.algorithm, k.openssh, k.fingerprint]));
      return { id: r.rows[0]!.id, name: body.name, fingerprint: k.fingerprint, algorithm: k.algorithm, createdAt: r.rows[0]!.created_at.toISOString() };
    },
  });
  route(app, {
    method: 'DELETE', url: '/v1/account/ssh-keys/{keyId}', summary: 'Revoke an SSH public key', tags: ['account'], auth: 'session', params: P.keyId, response: z.object({ ok: z.literal(true) }),
    handler: async ({ params, session }) => {
      const r = await inTx(ctx.pool, 'app_api', { userId: session!.userId }, (c) => c.query(`update equip.user_ssh_keys set revoked_at = now() where id = $1 and user_id = $2 and revoked_at is null`, [params.keyId, session!.userId]));
      if ((r.rowCount ?? 0) === 0) throw new AppError('NOT_FOUND');
      return { ok: true as const };
    },
  });

  // ------------------------------------------------------------------------- history and credit
  route(app, {
    method: 'GET', url: '/v1/history', summary: 'Order, release and refund history from indexed events', tags: ['history'], auth: 'session', query: HistoryQuery, response: HistoryResponse,
    handler: async ({ query, session }) => {
      const cur = parseCursor(query.cursor, (v) => /^[orf]:[0-9a-f-]{1,40}$/.test(v));
      const vals: unknown[] = [session!.userId, session!.wallet.slice(2), query.limit + 1, query.type];
      let cond = '';
      if (cur) { vals.push(cur[0], cur[1]); cond = 'where (at, id) < ($5::timestamptz, $6::text)'; }
      const r = await inTx(ctx.pool, 'app_api', { userId: session!.userId, wallet: session!.wallet }, (c) => c.query<{ id: string; type: 'order' | 'release' | 'refund'; order_id: string; amount: string; at: Date; tx_hash: Buffer | null; finality: string }>(
        `with mine as (select id, finality from equip.orders where (user_id = $1 or buyer_address = decode($2,'hex')) and canonical),
         h as (
           select 'o:' || o.id::text id, 'order' type, o.id order_id, o.amount::text amount, o.created_at_chain at, o.created_tx tx_hash, o.finality from equip.orders o join mine m on m.id = o.id where $4 in ('all','order')
           union all select 'r:' || r.id::text, 'release', r.order_id, r.gross::text, r.block_time, r.tx_hash, m.finality from equip.escrow_releases r join mine m on m.id = r.order_id where r.canonical and $4 in ('all','release')
           union all select 'f:' || f.id::text, 'refund', f.order_id, f.amount::text, f.block_time, f.tx_hash, m.finality from equip.refunds f join mine m on m.id = f.order_id where f.canonical and $4 in ('all','refund'))
         select * from h ${cond} order by at desc, id desc limit $3`, vals));
      const items = r.rows.slice(0, query.limit);
      const last = items[items.length - 1];
      return {
        items: items.map((x) => ({ id: x.id, type: x.type, orderId: x.order_id, amount: x.amount, at: x.at.toISOString(), txHash: hex(x.tx_hash), status: x.finality === 'final' ? 'finalized' as const : 'confirmed' as const })),
        nextCursor: r.rows.length > query.limit && last ? Buffer.from(JSON.stringify([last.at.toISOString(), last.id])).toString('base64url') : null,
      };
    },
  });
  route(app, {
    method: 'GET', url: '/v1/credit/position', summary: 'Credit position: read-only Morpho positions when CREDIT_READ_ENABLED, otherwise a disabled preview', tags: ['credit'], auth: 'session', response: CreditPositionResponse,
    handler: async ({ session }) => {
      const credit = opts.gpi.credit;
      if (!credit.enabled) return { status: 'unavailable' as const, reason: 'Live credit is deferred (OQ-56); no lending protocol is queried', preview: true as const };
      const r = await credit.getPositions(session!.wallet);
      if (!r.ok) return { status: 'unavailable' as const, reason: r.reason, preview: true as const };
      return {
        status: 'available' as const, protocol: 'morpho' as const, observedAt: (r.value[0]?.observedAt ?? new Date()).toISOString(),
        positions: r.value.map((x) => ({
          marketId: x.marketId.toLowerCase(), collateralAssets: x.collateralAssets.toString(), debtUsd6: x.debtAssetsUsd6.toString(),
          collateralValueUsd6: (x.collateralValueUsd6 ?? 0n).toString(), healthFactorWad: x.healthFactor1e18 == null ? null : x.healthFactor1e18.toString(), lltvWad: (x.lltvWad ?? 0n).toString(),
        })),
      };
    },
  });

  // Credit checkout (NC-25, approved 2026-12-06): sequential borrow then the normal USDG payment. EQUIP only reads Morpho
  // and plans the user's own calls; the web re-encodes them from the pinned list and refuses any difference.
  route(app, {
    method: 'GET', url: '/v1/credit/markets', summary: 'Whitelisted Morpho markets with the user position, wallet collateral and capacity', tags: ['credit'], auth: 'session', response: CreditMarketsResponse,
    handler: async ({ session }) => {
      const credit = opts.gpi.credit;
      if (!(credit instanceof MorphoCreditAdapter)) return { status: 'unavailable' as const, reason: 'Credit is off on this deployment', preview: true as const };
      const r = await credit.marketViews(session!.wallet);
      if (!r.ok) return { status: 'unavailable' as const, reason: r.reason, preview: true as const };
      const reg = credit.registry;
      return {
        status: 'available' as const, protocol: 'morpho' as const, chainId: reg.chainId, morpho: reg.morpho.toLowerCase() as `0x${string}`, loanToken: reg.loanToken.toLowerCase() as `0x${string}`,
        checkoutEnabled: ctx.env.CREDIT_ENABLED, targetLtvBps: credit.targetLtv, observedAt: new Date().toISOString(),
        markets: r.value.map((v) => ({
          marketId: v.snapshot.market.id, symbol: v.snapshot.market.symbol, collateralToken: v.snapshot.market.collateralToken.toLowerCase() as `0x${string}`,
          collateralDecimals: v.snapshot.market.collateralDecimals, lltvWad: v.snapshot.market.lltv.toString(), oraclePrice: v.snapshot.oraclePrice.toString(),
          walletCollateral: v.walletCollateral.toString(), collateral: v.position.collateral.toString(), debtUsd6: v.position.debt.toString(),
          capacityUsd6: v.capacityUsd6.toString(), liquidityUsd6: v.snapshot.liquidity.toString(), borrowAprBps: Number(v.borrowAprBps),
          healthFactorWad: v.healthFactor === null ? null : v.healthFactor.toString(),
        })),
      };
    },
  });
  route(app, {
    method: 'POST', url: '/v1/credit/borrow-plan', summary: 'Plan the user\'s own Morpho borrow (exact collateral approval, supplyCollateral, borrow) below the target LTV', tags: ['credit'], auth: 'session', geo: true, body: BorrowPlanRequest, response: BorrowPlanResponse,
    handler: async ({ body, session }) => {
      const credit = opts.gpi.credit;
      if (!ctx.env.CREDIT_ENABLED || !(credit instanceof MorphoCreditAdapter)) throw new AppError('CREDIT_UNAVAILABLE', 'Credit checkout is off on this deployment');
      const market = credit.registry.markets.find((m) => m.id === body.marketId);
      if (!market) throw new AppError('VALIDATION_FAILED', 'The lending market is not on the reviewed whitelist');
      const snapshot = await credit.snapshot(market);
      if (!snapshot) throw new AppError('CREDIT_UNAVAILABLE', 'The lending market cannot be read right now (for example a stale price outside market hours)');
      const [position, walletCollateral] = await Promise.all([credit.positionOf(snapshot, session!.wallet), credit.walletBalance(market.collateralToken, session!.wallet)]);
      const plan = planDirectBorrow({ registry: credit.registry, snapshot, user: session!.wallet, position, walletCollateral, addCollateral: BigInt(body.addCollateral), borrowUsdg: BigInt(body.borrowUsdg), targetLtvBps: credit.targetLtv });
      if (!plan.ok) throw new AppError('VALIDATION_FAILED', plan.reason, { reason: plan.code.toLowerCase() });
      return {
        marketId: market.id, atomic: false as const,
        calls: plan.calls.map((c) => ({ to: c.to.toLowerCase() as `0x${string}`, data: c.data, value: '0' as const, label: c.label })),
        healthFactorAfterWad: plan.healthFactorAfter.toString(), debtAfterUsd6: plan.debtAfter.toString(), collateralAfter: plan.collateralAfter.toString(),
      };
    },
  });

  void maxDisputeRefund;
}
