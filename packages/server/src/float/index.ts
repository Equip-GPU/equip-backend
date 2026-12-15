/**
 * Reseller float ledger and operational admission control (ADR-40, UF-34, subphase 2.12).
 *
 * - Ledger entries are append-only; balances are derived.
 * - reserved   = Σ reserve − Σ release_reserve     (short-lived permit reservations)
 * - committed  = Σ commit − Σ release_commit       (accepted orders until they end)
 * - exposure   = reserved + committed; a reservation converts to a commitment (release_reserve + commit)
 *   so it is never counted twice.
 * - The provider prepaid balance comes only from trusted, unexpired snapshots (verified API observation
 *   or a dual-controlled manual record). Missing, stale or untrusted balances count as zero (fail closed).
 * - USDG escrow revenue is tracked separately (`escrow_revenue`) and never added to the provider balance;
 *   there is no automatic conversion, off-ramp or top-up. Caps are configuration proposals (OQ-55).
 * Direct-USDG providers never use the float.
 */
import type { Sql } from '@equip-gpu/db';

export interface FloatPosition {
  providerId: string;
  status: string;
  exposureCap: bigint;
  safetyBuffer: bigint;
  lowBalanceThreshold: bigint;
  reserved: bigint;
  committed: bigint;
  trustedBalance: bigint | null;
  balanceObservedAt: Date | null;
  balanceState: 'trusted' | 'stale' | 'untrusted' | 'missing';
  /** trustedBalance − safetyBuffer − reserved − committed (0 when the balance is not trusted). */
  available: bigint;
  revenue: bigint;
  providerCost: bigint;
}

export interface FloatLimits { envExposureCap: bigint; envSafetyBuffer: bigint }

/** Reads (and optionally locks) the float account and derives the current position. */
export async function readFloatPosition(c: Sql, providerId: string, limits: FloatLimits, now: Date, opts: { lock?: boolean } = {}): Promise<FloatPosition | null> {
  const acct = await c.query<{ status: string; exposure_cap: string; safety_buffer: string; low_balance_threshold: string }>(
    `select status, exposure_cap, safety_buffer, low_balance_threshold from equip.float_accounts where provider_id = $1 ${opts.lock ? 'for update' : ''}`, [providerId]);
  const a = acct.rows[0];
  if (!a) return null;
  const sums = await c.query<{ kind: string; total: string }>(
    `select kind, coalesce(sum(amount * sign), 0)::text total from equip.float_ledger_entries where provider_id = $1 and status = 'posted' group by kind`, [providerId]);
  const by = (k: string) => BigInt(sums.rows.find((r) => r.kind === k)?.total ?? '0');
  const reserved = by('reserve') + by('release_reserve');
  const committed = by('commit') + by('release_commit');
  const snap = await c.query<{ balance: string; trusted: boolean; observed_at: Date; expires_at: Date }>(
    `select balance, trusted, observed_at, expires_at from equip.provider_balance_snapshots where provider_id = $1 order by observed_at desc limit 1`, [providerId]);
  const s = snap.rows[0];
  let balanceState: FloatPosition['balanceState'] = 'missing';
  let trustedBalance: bigint | null = null;
  if (s) {
    if (!s.trusted) balanceState = 'untrusted';
    else if (s.expires_at.getTime() <= now.getTime()) balanceState = 'stale';
    else { balanceState = 'trusted'; trustedBalance = BigInt(s.balance); }
  }
  const exposureCap = minBig(BigInt(a.exposure_cap), limits.envExposureCap);
  const safetyBuffer = maxBig(BigInt(a.safety_buffer), limits.envSafetyBuffer);
  const available = trustedBalance === null ? 0n : maxBig(0n, trustedBalance - safetyBuffer - reserved - committed);
  return {
    providerId, status: a.status, exposureCap, safetyBuffer, lowBalanceThreshold: BigInt(a.low_balance_threshold), reserved, committed,
    trustedBalance, balanceObservedAt: s?.observed_at ?? null, balanceState, available, revenue: by('escrow_revenue'), providerCost: by('provider_cost'),
  };
}

const minBig = (a: bigint, b: bigint) => (a < b ? a : b);
const maxBig = (a: bigint, b: bigint) => (a > b ? a : b);

export type FloatDecision = { ok: true } | { ok: false; reason: 'float_insufficient' | 'exposure_cap'; detail: string };

/** Admission check for a new reseller commitment of `cost` (USD base units). Pure. */
export function checkFloat(pos: FloatPosition | null, cost: bigint | null): FloatDecision {
  if (!pos || pos.status !== 'active') return { ok: false, reason: 'float_insufficient', detail: 'Float account missing or not active' };
  if (cost === null) return { ok: false, reason: 'float_insufficient', detail: 'Provider cost unknown (fail closed)' };
  if (pos.balanceState !== 'trusted') return { ok: false, reason: 'float_insufficient', detail: `Provider balance ${pos.balanceState} (treated as zero)` };
  if (pos.reserved + pos.committed + cost > pos.exposureCap) return { ok: false, reason: 'exposure_cap', detail: 'Exposure cap would be exceeded' };
  if (pos.available < cost) return { ok: false, reason: 'float_insufficient', detail: 'Insufficient available float' };
  return { ok: true };
}

export async function postFloatEntry(c: Sql, e: { providerId: string; kind: string; amount: bigint; sign: 1 | -1; orderId?: string | null; reservationId?: string | null; createdBy: string; reason?: string; evidenceRef?: string; status?: string; approvedBy?: string | null }): Promise<bigint | null> {
  if (e.amount < 0n) throw new Error('Float entry amount must be non-negative');
  const r = await c.query<{ id: string }>(
    `insert into equip.float_ledger_entries (provider_id, kind, amount, sign, order_id, reservation_id, created_by, approved_by, reason, evidence_ref, status)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) on conflict do nothing returning id`,
    [e.providerId, e.kind, e.amount.toString(), e.sign, e.orderId ?? null, e.reservationId ?? null, e.createdBy, e.approvedBy ?? null, e.reason ?? null, e.evidenceRef ?? null, e.status ?? 'posted'],
  );
  return r.rows[0] ? BigInt(r.rows[0].id) : null;
}

/** Releases a reservation's float hold exactly once (idempotent by the unique reservation/kind index). */
export async function releaseReservationFloat(c: Sql, reservationId: string, actor: string): Promise<void> {
  const r = await c.query<{ provider_id: string; amount: string }>(
    `select provider_id, amount from equip.float_ledger_entries where reservation_id = $1 and kind = 'reserve' and status = 'posted'`, [reservationId]);
  const row = r.rows[0];
  if (!row) return;
  await postFloatEntry(c, { providerId: row.provider_id, kind: 'release_reserve', amount: BigInt(row.amount), sign: -1, reservationId, createdBy: actor });
}

/** Converts a reservation hold into a committed exposure for an accepted order (no double counting). */
export async function commitReservationFloat(c: Sql, reservationId: string, orderId: string, actor: string): Promise<void> {
  const r = await c.query<{ provider_id: string; amount: string }>(
    `select provider_id, amount from equip.float_ledger_entries where reservation_id = $1 and kind = 'reserve' and status = 'posted'`, [reservationId]);
  const row = r.rows[0];
  if (!row) return;
  await postFloatEntry(c, { providerId: row.provider_id, kind: 'release_reserve', amount: BigInt(row.amount), sign: -1, reservationId, orderId, createdBy: actor });
  await postFloatEntry(c, { providerId: row.provider_id, kind: 'commit', amount: BigInt(row.amount), sign: 1, reservationId, orderId, createdBy: actor });
}

/** Releases an order's committed exposure when the order ends (Stopped, Completed, Cancelled). */
export async function releaseOrderCommit(c: Sql, orderId: string, actor: string): Promise<void> {
  const r = await c.query<{ provider_id: string; total: string }>(
    `select provider_id, coalesce(sum(amount * sign), 0)::text total from equip.float_ledger_entries
     where order_id = $1 and kind in ('commit','release_commit') and status = 'posted' group by provider_id`, [orderId]);
  for (const row of r.rows) {
    const remaining = BigInt(row.total);
    if (remaining > 0n) await postFloatEntry(c, { providerId: row.provider_id, kind: 'release_commit', amount: remaining, sign: -1, orderId, createdBy: actor });
  }
}
