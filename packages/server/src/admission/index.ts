/**
 * Admission reservations and OrderPermit issuance (ADR-42, UF-32, subphases 2.7 and 3.8).
 *
 * One database transaction locks the SKU row (and the provider float account in reseller mode), checks
 * pause flags, quote validity, eligibility attestation, SSH key, SKU/provider eligibility, fresh
 * inventory minus active reservations, per-buyer limits and float/exposure; it then inserts the
 * reservation, the permit nonce, the float hold, consumes the quote and creates the order intent.
 * The EIP-712 permit is signed AFTER commit by the dedicated admission signer; a signer failure releases
 * the reservation. Capacity is never freed on local TTL alone: release waits for chain reconciliation.
 *
 * GpuEscrow candidate-v1 verifies the same permit on-chain on every creation path (direct createOrder and
 * PayRouter.payWithToken -> createOrderFor), so a direct contract call without a permit is rejected.
 * The wallet receives a typed call descriptor: escrow.createOrder for USDG, or PayRouter.payWithToken
 * (swap into USDG, then escrow order) for stock tokens, plus the exact token approval required.
 */
import { ABI_VERSION, createOrderCall, ORDER_PERMIT_TYPES, PAYMENT_PATH, PERMIT_SCHEMA, permitDomain, permitHash, routerCall, signPermit, type CallDescriptor, type OrderPermitMessage } from '@equip-gpu/chain';
import { accessKeyCommitment, parseSshPublicKey } from '@equip-gpu/crypto';
import { inTx, type Sql } from '@equip-gpu/db';
import { keccak256, toHex } from 'viem';
import { raiseAlert } from '../alerts';
import { AppError } from '../errors';
import { checkFloat, postFloatEntry, readFloatPosition, releaseReservationFloat } from '../float';
import { enqueue } from '../queue';
import { toUnixSeconds } from '../clock';
import { usdgUnits, type ServiceContext } from '../context';

export interface AdmissionInput { quoteId: string; sshKeyId: string; refundPreference: 'wallet' | 'repay' }
export interface AdmissionUser { userId: string; wallet: `0x${string}`; countryCode: string | null }

const ZERO_ADDR = '0x0000000000000000000000000000000000000000' as const;
const reservationHash = (id: string) => keccak256(toHex(`equip-reservation:${id}`));

export async function isAdmissionPaused(c: Sql): Promise<boolean> {
  const r = await c.query<{ value: unknown }>(`select value from equip.feature_flags where key = 'admission.paused'`);
  return r.rows[0]?.value === true;
}

interface Admitted {
  reservationId: string; intentId: string; permitId: string; nonce: bigint; expiresAt: Date; skuOnchainId: `0x${string}`;
  units: number; hours: number; maxPrice: bigint; commitment: `0x${string}`; method: string; tokenIn: `0x${string}` | null;
  swap: { maxAmountIn: bigint; minUsdgOut: bigint; target: `0x${string}`; data: `0x${string}`; deadline: bigint } | null;
}

/** True when the buyer may be admitted under `ADMISSION_BUYER_ALLOWLIST` (an empty list admits every buyer). */
export function isBuyerAllowlisted(allowlist: readonly string[], wallet: string): boolean {
  return allowlist.length === 0 || allowlist.includes(wallet.toLowerCase());
}

export async function admitOrder(ctx: ServiceContext, user: AdmissionUser, input: AdmissionInput) {
  const { env, clock } = ctx;
  if (!env.ADMISSION_ENABLED) throw new AppError('ADMISSION_PAUSED', 'Admission is disabled by configuration');
  if (!isBuyerAllowlisted(env.ADMISSION_BUYER_ALLOWLIST, user.wallet)) {
    throw new AppError('ADMISSION_REJECTED', 'Orders are limited to allowlisted wallets', { reason: 'not_allowlisted' });
  }
  const signer = ctx.signers.admission;
  if (!signer) throw new AppError('ADMISSION_PAUSED', 'No admission signer is configured');
  const now = clock.now();
  const escrow = ctx.registry.contracts.GpuEscrow.address;

  const admitted: Admitted = await inTx(ctx.pool, 'app_api', { userId: user.userId, wallet: user.wallet }, async (c) => {
    if (await isAdmissionPaused(c)) throw new AppError('ADMISSION_PAUSED');
    const q = await c.query<{ id: string; sku_id: string; units: number; hours: number; method: string; price_per_unit_hour: string; amount: string;
      expires_at: Date; consumed_at: Date | null; blockers: string[]; token_in: Buffer | null;
      max_amount_in: string | null; min_usdg_out: string | null; swap_target: Buffer | null; swap_calldata: Buffer | null }>(
      `select q.id, q.sku_id, q.units, q.hours, q.method, q.price_per_unit_hour, q.amount, q.expires_at, q.consumed_at, q.blockers,
              t.address token_in, q.max_amount_in, q.min_usdg_out, q.swap_target, q.swap_calldata
       from equip.quotes q left join equip.tokens t on t.id = q.token_in_id where q.id = $1 and q.user_id = $2 for update of q`, [input.quoteId, user.userId]);
    const quote = q.rows[0];
    if (!quote) throw new AppError('NOT_FOUND', 'Quote not found');
    if (quote.consumed_at) throw new AppError('QUOTE_CONSUMED');
    if (quote.expires_at.getTime() <= now.getTime()) throw new AppError('QUOTE_EXPIRED');
    if (quote.blockers.length) throw new AppError('ADMISSION_REJECTED', 'Quote has blockers', { reason: 'sku_inactive' });

    const att = await c.query('select 1 from equip.eligibility_attestations where user_id = $1 limit 1', [user.userId]);
    if ((att.rowCount ?? 0) === 0) throw new AppError('FORBIDDEN', 'Eligibility attestation required');

    const key = await c.query<{ public_key: string }>('select public_key from equip.user_ssh_keys where id = $1 and user_id = $2 and revoked_at is null', [input.sshKeyId, user.userId]);
    if (!key.rows[0]) throw new AppError('INVALID_SSH_KEY', 'SSH key not found or revoked');
    const commitment = accessKeyCommitment(parseSshPublicKey(key.rows[0].public_key).blob);

    // Lock the SKU row: serializes admissions for this SKU (capacity check below is race-free).
    const s = await c.query<{ id: string; onchain_sku_id: Buffer; status: string; price_per_unit_hour: string; provider_cost_per_hour: string | null;
      provider_id: string; provider_status: string; supply_model: string }>(
      `select s.id, s.onchain_sku_id, s.status, s.price_per_unit_hour, s.provider_cost_per_hour, s.provider_id, p.status provider_status, p.supply_model
       from equip.skus s join equip.providers p on p.id = s.provider_id where s.id = $1 for update of s`, [quote.sku_id]);
    const sku = s.rows[0];
    if (!sku || sku.status !== 'active') throw new AppError('ADMISSION_REJECTED', 'SKU is not active', { reason: 'sku_inactive' });
    if (sku.provider_status !== 'active') throw new AppError('ADMISSION_REJECTED', 'Provider is not active', { reason: 'provider_inactive' });
    if (BigInt(sku.price_per_unit_hour) !== BigInt(quote.price_per_unit_hour)) throw new AppError('PRICE_CHANGED');

    const snap = await c.query<{ available_units: number | null; observed_at: Date }>(
      'select available_units, observed_at from equip.availability_snapshots where sku_id = $1 order by observed_at desc limit 1', [sku.id]);
    const avail = snap.rows[0];
    if (!avail || avail.available_units === null || now.getTime() - avail.observed_at.getTime() > env.INVENTORY_STALE_SECONDS * 1000) {
      throw new AppError('ADMISSION_REJECTED', 'Inventory is unknown or stale (fail closed)', { reason: 'inventory_stale' });
    }
    const reserved = await c.query<{ units: string }>(
      `select coalesce(sum(units), 0)::text units from equip.admission_reservations
       where sku_id = $1 and status in ('reserved','permit_issued','order_detected','consumed','expired','cancelled','reconciliation_required')`, [sku.id]);
    // RLS limits this read to the caller's rows; the global count comes from the aggregated view.
    const reservedAll = await c.query<{ reserved_units: number }>('select reserved_units from equip.sku_reserved_units where sku_id = $1', [sku.id]);
    const reservedUnits = Math.max(Number(reserved.rows[0]?.units ?? 0), reservedAll.rows[0]?.reserved_units ?? 0);
    if (avail.available_units - reservedUnits < quote.units) {
      throw new AppError('ADMISSION_REJECTED', 'Insufficient capacity', { reason: avail.available_units < quote.units ? 'sold_out' : 'reserved_capacity' });
    }
    const mine = await c.query<{ n: string }>(`select count(*)::text n from equip.admission_reservations where user_id = $1 and status in ('reserved','permit_issued')`, [user.userId]);
    if (Number(mine.rows[0]?.n ?? 0) >= env.RESERVATION_MAX_PER_BUYER) throw new AppError('ADMISSION_REJECTED', 'Too many open reservations', { reason: 'buyer_limit' });

    let floatCost: bigint | null = null;
    if (sku.supply_model === 'reseller') {
      floatCost = sku.provider_cost_per_hour === null ? null : BigInt(sku.provider_cost_per_hour) * BigInt(quote.units) * BigInt(quote.hours);
      const pos = await readFloatPosition(c, sku.provider_id, { envExposureCap: usdgUnits(env.FLOAT_EXPOSURE_CAP_USDG), envSafetyBuffer: usdgUnits(env.FLOAT_SAFETY_BUFFER_USDG) }, now, { lock: true });
      const decision = checkFloat(pos, floatCost);
      if (!decision.ok) {
        await raiseAlert(c, { kind: 'admission_float_rejection', severity: 'warning', dedupeKey: `float-reject:${sku.provider_id}`, details: { providerId: sku.provider_id, reason: decision.reason } });
        throw new AppError('ADMISSION_REJECTED', decision.detail, { reason: decision.reason });
      }
    }

    const expiresAt = new Date(now.getTime() + env.PERMIT_TTL_SECONDS * 1000);
    const releaseAfter = new Date(expiresAt.getTime() + env.RESERVATION_RELEASE_GRACE_SECONDS * 1000);
    const res = await c.query<{ id: string }>(
      `insert into equip.admission_reservations (user_id, sku_id, quote_id, units, duration_seconds, max_price, float_reserved, status, expires_at, release_after)
       values ($1,$2,$3,$4,$5,$6,$7,'reserved',$8,$9) returning id`,
      [user.userId, sku.id, quote.id, quote.units, quote.hours * 3600, quote.price_per_unit_hour, floatCost?.toString() ?? null, expiresAt, releaseAfter]);
    const reservationId = res.rows[0]!.id;
    const nonceRow = await c.query<{ n: string }>(`select nextval('equip.permit_nonce_seq')::text n`);
    const nonce = BigInt(nonceRow.rows[0]!.n);
    const permit = await c.query<{ id: string }>(
      `insert into equip.order_permits (reservation_id, chain_id, verifying_contract, schema, nonce, expires_at) values ($1,$2,decode($3,'hex'),$4,$5,$6) returning id`,
      [reservationId, env.CHAIN_ID, escrow.slice(2), PERMIT_SCHEMA, nonce.toString(), expiresAt]);
    if (floatCost !== null) await postFloatEntry(c, { providerId: sku.provider_id, kind: 'reserve', amount: floatCost, sign: 1, reservationId, createdBy: `user:${user.userId}` });
    await c.query('update equip.quotes set consumed_at = $2 where id = $1', [quote.id, now]);
    const intent = await c.query<{ id: string }>(
      `insert into equip.order_intents (quote_id, user_id, reservation_id, permit_id, ssh_key_id, access_key_commitment, refund_preference, status, expires_at)
       values ($1,$2,$3,$4,$5,decode($6,'hex'),$7,'AwaitingSignature',$8) returning id`,
      [quote.id, user.userId, reservationId, permit.rows[0]!.id, input.sshKeyId, commitment.slice(2), input.refundPreference, expiresAt]);
    // Durable release check (never released on local TTL alone; the worker reconciles chain state first).
    await enqueue(c, { queue: 'reservation', dedupeKey: `reservation:${reservationId}`, payload: { reservationId }, runAt: releaseAfter });
    return {
      reservationId, intentId: intent.rows[0]!.id, permitId: permit.rows[0]!.id, nonce, expiresAt, skuOnchainId: `0x${sku.onchain_sku_id.toString('hex')}` as `0x${string}`,
      units: quote.units, hours: quote.hours, maxPrice: BigInt(quote.price_per_unit_hour), commitment, method: quote.method,
      tokenIn: quote.token_in ? (`0x${quote.token_in.toString('hex')}` as `0x${string}`) : null,
      swap: quote.method === 'stock' && quote.max_amount_in && quote.min_usdg_out && quote.swap_target && quote.swap_calldata
        ? { maxAmountIn: BigInt(quote.max_amount_in), minUsdgOut: BigInt(quote.min_usdg_out), target: `0x${quote.swap_target.toString('hex')}` as `0x${string}`,
          data: `0x${quote.swap_calldata.toString('hex')}` as `0x${string}`, deadline: toUnixSeconds(quote.expires_at) }
        : null,
    };
  });

  const message: OrderPermitMessage = {
    buyer: user.wallet, skuId: admitted.skuOnchainId, units: admitted.units, durationSeconds: admitted.hours * 3600, maxPrice: admitted.maxPrice,
    reservationId: reservationHash(admitted.reservationId), nonce: admitted.nonce, accessKeyCommitment: admitted.commitment,
    paymentPath: admitted.method === 'stock' ? PAYMENT_PATH.router : PAYMENT_PATH.direct, tokenIn: admitted.tokenIn ?? ZERO_ADDR,
    expiry: toUnixSeconds(admitted.expiresAt),
  };
  const domain = permitDomain(env.CHAIN_ID, escrow);
  let signature: `0x${string}`;
  try {
    signature = await signPermit(signer, domain, message);
  } catch (e) {
    await inTx(ctx.pool, 'app_api', { userId: user.userId }, async (c) => {
      await c.query(`update equip.admission_reservations set status = 'released', status_reason = 'signer_failure', updated_at = now() where id = $1 and status = 'reserved'`, [admitted.reservationId]);
      await releaseReservationFloat(c, admitted.reservationId, 'system:signer-failure');
      await c.query(`update equip.order_intents set status = 'Abandoned', updated_at = now() where id = $1`, [admitted.intentId]);
      await raiseAlert(c, { kind: 'admission_signer_failure', severity: 'critical', dedupeKey: 'admission-signer-failure', details: { reservationId: admitted.reservationId } });
    });
    ctx.logger.error({ err: e instanceof Error ? e.message : 'unknown', reservationId: admitted.reservationId }, 'admission signer failed');
    throw new AppError('UPSTREAM_UNAVAILABLE', 'Permit signing failed; the reservation was released');
  }
  await inTx(ctx.pool, 'app_api', { userId: user.userId }, async (c) => {
    await c.query(`update equip.order_permits set signer = decode($2,'hex'), typed_data_hash = decode($3,'hex'), signature = decode($4,'hex'), message = $5 where id = $1`,
      [admitted.permitId, signer.address.slice(2).toLowerCase(), permitHash(domain, message).slice(2), signature.slice(2), JSON.stringify(serializePermit(message))]);
    const r = await c.query(`update equip.admission_reservations set status = 'permit_issued', updated_at = now() where id = $1 and status = 'reserved'`, [admitted.reservationId]);
    if ((r.rowCount ?? 0) !== 1) throw new AppError('CONFLICT', 'Reservation changed during permit issuance');
  });

  const { call, approvals } = intentCall(ctx, {
    method: admitted.method, tokenIn: admitted.tokenIn, skuOnchainId: admitted.skuOnchainId, units: admitted.units, hours: admitted.hours, maxPrice: admitted.maxPrice, swap: admitted.swap,
  }, message, signature);
  return {
    intentId: admitted.intentId, reservationId: admitted.reservationId, status: 'AwaitingSignature', expiresAt: admitted.expiresAt.toISOString(),
    reservationStatus: 'permit_issued' as const,
    permit: {
      schema: PERMIT_SCHEMA, provisional: true as const,
      typedData: { domain, types: { OrderPermit: [...ORDER_PERMIT_TYPES.OrderPermit] }, primaryType: 'OrderPermit' as const, message: serializePermit(message) },
      signature, signer: signer.address.toLowerCase() as `0x${string}`, expiresAt: admitted.expiresAt.toISOString(),
    },
    call,
    approvals,
  };
}

export interface IntentCallInput {
  method: string; tokenIn: `0x${string}` | null; skuOnchainId: `0x${string}`; units: number; hours: number; maxPrice: bigint;
  swap: { maxAmountIn: bigint; minUsdgOut: bigint; target: `0x${string}`; data: `0x${string}`; deadline: bigint } | null;
}

/**
 * Builds the wallet call descriptor and the exact approvals for an admitted intent. Used when the permit
 * is issued and again when a client recovers a pending intent after a reload (GET intent).
 */
export function intentCall(ctx: ServiceContext, p: IntentCallInput, message: OrderPermitMessage, signature: `0x${string}`) {
  const escrow = ctx.registry.contracts.GpuEscrow.address;
  const router = ctx.registry.contracts.PayRouter.address;
  let call: CallDescriptor | null = null;
  let approvals: Array<{ token: `0x${string}`; spender: `0x${string}`; amount: string }> = [];
  if (p.method === 'usdg') {
    call = createOrderCall(ctx.env.CHAIN_ID, escrow, { skuId: p.skuOnchainId, units: p.units, hours: p.hours, maxPricePerUnitHour: p.maxPrice, permit: message, signature });
    approvals = [{ token: ctx.registry.tokens.usdg.address, spender: escrow, amount: (p.maxPrice * BigInt(p.units) * BigInt(p.hours)).toString() }];
  } else if (p.method === 'stock' && p.swap && p.tokenIn) {
    // Exact approval of the quoted input to PayRouter; unused input is refunded on-chain in the same transaction.
    call = routerCall(ctx.env.CHAIN_ID, router, 'payWithToken', [{
      tokenIn: p.tokenIn, maxAmountIn: p.swap.maxAmountIn, skuId: p.skuOnchainId, units: p.units, hours_: p.hours,
      maxPricePerUnitHour: p.maxPrice, swapTarget: p.swap.target, swapData: p.swap.data, minUsdgOut: p.swap.minUsdgOut, deadline: p.swap.deadline,
    }, message, signature]);
    approvals = [{ token: p.tokenIn, spender: router, amount: p.swap.maxAmountIn.toString() }];
  }
  return {
    call: call ? { chainId: call.chainId, to: call.to, functionName: call.functionName, args: jsonArgs(call.args), value: '0', provisional: true, abiVersion: ABI_VERSION, data: call.data } : null,
    approvals,
  };
}

/** Parses a permit message stored as JSON (bigint fields as decimal strings). */
export function parseStoredPermit(m: Record<string, unknown>): OrderPermitMessage {
  return {
    buyer: m.buyer as `0x${string}`, skuId: m.skuId as `0x${string}`, units: Number(m.units), durationSeconds: Number(m.durationSeconds), maxPrice: BigInt(m.maxPrice as string),
    reservationId: m.reservationId as `0x${string}`, nonce: BigInt(m.nonce as string), accessKeyCommitment: m.accessKeyCommitment as `0x${string}`,
    paymentPath: Number(m.paymentPath), tokenIn: m.tokenIn as `0x${string}`, expiry: BigInt(m.expiry as string),
  };
}

export function serializePermit(m: OrderPermitMessage) {
  return { ...m, maxPrice: m.maxPrice.toString(), nonce: m.nonce.toString(), expiry: m.expiry.toString() };
}

/** JSON-safe call arguments (bigint → decimal string). */
export function jsonArgs(args: unknown[]): unknown[] {
  return JSON.parse(JSON.stringify(args, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))) as unknown[];
}
