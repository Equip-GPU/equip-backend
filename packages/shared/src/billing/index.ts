/**
 * Escrow billing and settlement math shared by the backend projections and their tests.
 *
 * Two billing rules are supported until OQ-11 is decided (BILLING_MODE):
 * - `hourly`: ARCHITECTURE.md §9.3, BR-14 (user stop bills ceil(elapsed) periods, minimum 1)
 *   and BR-15 (provider-failure stop bills floor periods before effectiveEnd).
 * - `minute`: ARCHITECTURE.md §9.3.1, BR-30 (accrual per whole minute with full-precision mulDiv,
 *   equal to the order amount at expiry) and BR-31 (effectiveEnd floored to whole minutes).
 *
 * Both rules are PROPOSALS for the production contract. On-chain accounting is authoritative;
 * these functions only build backend projections and never move funds.
 *
 * All times are UNIX seconds as bigint; all amounts are USDG base units (6 decimals) as bigint.
 */
import { BPS, divCeil, max, min, mulDiv } from '../money';

export const BILLING_MODES = ['hourly', 'minute'] as const;
export type BillingMode = (typeof BILLING_MODES)[number];

export const PERIOD_SECONDS = 3600n;
export const MINUTE_SECONDS = 60n;

/** Order economics snapshotted at creation (BR-26: later SKU or fee changes never apply). */
export interface OrderTerms {
  /** USDG base units per unit-hour. */
  pricePerUnitHour: bigint;
  units: number;
  hours: number;
  /** Snapshotted marketplace fee in basis points. */
  feeBps: number;
}

export class BillingError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'BillingError';
  }
}

export function assertTerms(t: OrderTerms): void {
  if (t.pricePerUnitHour < 0n) throw new BillingError('INVALID_PRICE', 'pricePerUnitHour must be non-negative');
  if (!Number.isInteger(t.units) || t.units < 1) throw new BillingError('INVALID_UNITS', 'units must be a positive integer');
  if (!Number.isInteger(t.hours) || t.hours < 1) throw new BillingError('INVALID_HOURS', 'hours must be a positive integer');
  if (!Number.isInteger(t.feeBps) || t.feeBps < 0 || t.feeBps > 10_000) throw new BillingError('INVALID_FEE', 'feeBps must be within 0..10000');
}

/** Hourly rate for the whole order: price × units. */
export const orderRate = (t: OrderTerms): bigint => t.pricePerUnitHour * BigInt(t.units);
/** Order amount: price × units × hours (BR-06, ADR-22). */
export function orderAmount(t: OrderTerms): bigint {
  assertTerms(t);
  return orderRate(t) * BigInt(t.hours);
}
export const durationSeconds = (t: OrderTerms): bigint => BigInt(t.hours) * PERIOD_SECONDS;

/** Elapsed billable wall time, clamped to [0, duration]. */
function elapsedClamped(t: OrderTerms, startedAt: bigint, at: bigint): bigint {
  if (at <= startedAt) return 0n;
  return min(at - startedAt, durationSeconds(t));
}

/** Amount for a number of billable seconds; whole periods in hourly mode, mulDiv in minute mode. */
function amountForSeconds(t: OrderTerms, mode: BillingMode, billableSeconds: bigint): bigint {
  const amount = orderAmount(t);
  const duration = durationSeconds(t);
  const s = min(max(billableSeconds, 0n), duration);
  if (mode === 'hourly') return (s / PERIOD_SECONDS) * orderRate(t);
  return mulDiv(amount, s, duration);
}

/**
 * Accrued (earned) amount at time `at` for an active order. No accrual before the confirmed start
 * (BR-32) and none past the purchased duration.
 */
export function accruedAt(t: OrderTerms, mode: BillingMode, startedAt: bigint, at: bigint): bigint {
  const elapsed = elapsedClamped(t, startedAt, at);
  if (mode === 'hourly') return amountForSeconds(t, mode, (elapsed / PERIOD_SECONDS) * PERIOD_SECONDS);
  return amountForSeconds(t, mode, (elapsed / MINUTE_SECONDS) * MINUTE_SECONDS);
}

/**
 * Amount billed when the buyer stops an active order at `stopAt`.
 * hourly: ceil(elapsed / 1 h) periods, minimum 1, capped at hours (BR-14).
 * minute: elapsed rounded up to the started minute, minimum 1 minute, capped at duration (BR-30
 * proposal; the minimum of one minute mirrors the hourly minimum and is a documented assumption).
 */
export function userStopBilled(t: OrderTerms, mode: BillingMode, startedAt: bigint, stopAt: bigint): bigint {
  const elapsed = elapsedClamped(t, startedAt, stopAt);
  const unit = mode === 'hourly' ? PERIOD_SECONDS : MINUTE_SECONDS;
  const units = max(1n, divCeil(elapsed, unit));
  return amountForSeconds(t, mode, units * unit);
}

/**
 * Validates a provisioner effectiveEnd: startedAt ≤ effectiveEnd ≤ min(now, startedAt + duration)
 * (BR-31, FR-ESC-15). Throws when out of bounds.
 */
export function assertEffectiveEnd(t: OrderTerms, startedAt: bigint, effectiveEnd: bigint, now: bigint): void {
  const upper = min(now, startedAt + durationSeconds(t));
  if (effectiveEnd < startedAt || effectiveEnd > upper) {
    throw new BillingError('EFFECTIVE_END_OUT_OF_BOUNDS', 'effectiveEnd must satisfy startedAt <= effectiveEnd <= min(now, startedAt + duration)');
  }
}

/** Amount billed for a provider-failure stop: floor periods (BR-15) or floor minutes (BR-31). */
export function providerStopBilled(t: OrderTerms, mode: BillingMode, startedAt: bigint, effectiveEnd: bigint, now: bigint): bigint {
  assertEffectiveEnd(t, startedAt, effectiveEnd, now);
  return accruedAt(t, mode, startedAt, effectiveEnd);
}

/** Fee split of a gross release: fee rounds down, provider net is the exact remainder (§7.7). */
export function splitFee(gross: bigint, feeBps: number): { fee: bigint; providerNet: bigint } {
  if (gross < 0n) throw new BillingError('NEGATIVE_GROSS', 'gross must be non-negative');
  const fee = mulDiv(gross, BigInt(feeBps), BPS);
  return { fee, providerNet: gross - fee };
}

/**
 * Fee split of a release computed cumulatively, as GpuEscrow candidate-v1 does: the fee on the total
 * released amount rounds down once, and each release pays only the delta. Repeated releases therefore
 * never drift from floor(totalReleased x feeBps / 10000).
 */
export function cumulativeFeeSplit(previouslyReleased: bigint, gross: bigint, feeBps: number): { fee: bigint; providerNet: bigint } {
  if (gross < 0n || previouslyReleased < 0n) throw new BillingError('NEGATIVE_GROSS', 'amounts must be non-negative');
  const bps = BigInt(feeBps);
  const fee = mulDiv(previouslyReleased + gross, bps, BPS) - mulDiv(previouslyReleased, bps, BPS);
  return { fee, providerNet: gross - fee };
}

export type EscrowStatus = 'Pending' | 'Active' | 'Stopped' | 'Completed' | 'Cancelled' | 'Disputed' | 'Resolved';

/** Chain-mirrored order facts needed to project settlement. */
export interface EscrowFacts {
  status: EscrowStatus;
  startedAt: bigint | null;
  /** Time accrual ended (stop, effectiveEnd, expiry); null while active or pending. */
  endedAt: bigint | null;
  /** Billed amount fixed at stop/expiry; null while active or pending. */
  billed: bigint | null;
  released: bigint;
  refunded: bigint;
}

export interface SettlementParams {
  /** Delay applied to releases while active (ADR-23 releaseDelay; proposal value pending OQ-12). */
  releaseDelaySeconds: bigint;
  /** Dispute window after the end of the order (proposal pending OQ-12). */
  disputeWindowSeconds: bigint;
}

export interface SettlementProjection {
  amount: bigint;
  /** Earned so far (or final billed amount once ended). */
  accrued: bigint;
  /** Gross releasable to payout + treasury right now (0 while disputed). */
  releasable: bigint;
  /** Fee/provider split of `releasable`. */
  releasableFee: bigint;
  releasableProviderNet: bigint;
  /** Escrow liability still held for this order: amount − released − refunded. */
  outstanding: bigint;
  /** Refund still owed to the buyer by the projection (billed orders only). */
  refundDue: bigint;
  /** Invariant violations detected in the mirrored facts; non-empty means a reconciliation finding. */
  violations: string[];
}

/** Projects settlement for one order at time `now` from snapshotted terms and mirrored facts. */
export function projectSettlement(t: OrderTerms, mode: BillingMode, f: EscrowFacts, now: bigint, p: SettlementParams): SettlementProjection {
  const amount = orderAmount(t);
  const violations: string[] = [];
  if (f.released < 0n || f.refunded < 0n) violations.push('NEGATIVE_TOTALS');
  if (f.released + f.refunded > amount) violations.push('RELEASED_PLUS_REFUNDED_EXCEEDS_AMOUNT');
  const outstanding = amount - f.released - f.refunded;

  let accrued = 0n;
  let releasable = 0n;
  let refundDue = 0n;
  switch (f.status) {
    case 'Pending':
      if (f.released > 0n) violations.push('RELEASE_BEFORE_START');
      break;
    case 'Cancelled':
      if (f.released > 0n) violations.push('RELEASE_ON_CANCELLED_ORDER');
      refundDue = max(0n, amount - f.released - f.refunded);
      break;
    case 'Active': {
      if (f.startedAt === null) { violations.push('ACTIVE_WITHOUT_START'); break; }
      accrued = accruedAt(t, mode, f.startedAt, now);
      const end = f.startedAt + durationSeconds(t);
      if (now >= end) {
        // Expired but not finalized: the contract treats it as completed at `end` (dispute window applies).
        refundDue = 0n;
        const upTo = now >= end + p.disputeWindowSeconds ? amount : min(amount, accruedAt(t, mode, f.startedAt, end - p.releaseDelaySeconds));
        releasable = max(0n, upTo - f.released);
      } else {
        const releasableUpTo = accruedAt(t, mode, f.startedAt, now - p.releaseDelaySeconds);
        releasable = max(0n, releasableUpTo - f.released);
      }
      if (f.released > accrued) violations.push('RELEASED_EXCEEDS_ACCRUED');
      break;
    }
    case 'Stopped':
    case 'Completed':
    case 'Resolved':
    case 'Disputed': {
      if (f.billed === null || f.endedAt === null) {
        if (f.status !== 'Disputed') violations.push('ENDED_WITHOUT_BILLED');
        accrued = f.startedAt === null ? 0n : accruedAt(t, mode, f.startedAt, now);
        break;
      }
      accrued = f.billed;
      if (f.billed > amount) violations.push('BILLED_EXCEEDS_AMOUNT');
      if (f.released > f.billed) violations.push('RELEASED_EXCEEDS_BILLED');
      refundDue = max(0n, amount - f.billed - f.refunded);
      const windowOver = now >= f.endedAt + p.disputeWindowSeconds;
      if (f.status === 'Resolved' || (f.status !== 'Disputed' && windowOver)) {
        releasable = max(0n, f.billed - f.released);
      } else if (f.status !== 'Disputed' && f.startedAt !== null) {
        // Before the dispute window ends, only the portion that was releasable while active stays releasable.
        const upTo = min(f.billed, accruedAt(t, mode, f.startedAt, min(now, f.endedAt) - p.releaseDelaySeconds));
        releasable = max(0n, upTo - f.released);
      }
      break;
    }
  }
  if (f.status === 'Disputed') releasable = 0n;
  releasable = min(releasable, max(0n, outstanding));
  const { fee, providerNet } = cumulativeFeeSplit(f.released, releasable, t.feeBps);
  return { amount, accrued, releasable, releasableFee: fee, releasableProviderNet: providerNet, outstanding, refundDue, violations };
}

/**
 * Refund for a retroactive provider-failure effectiveEnd (BR-31, BR-33). Refunds are paid only from
 * the order's unreleased balance; if funds already released exceed the accrued amount at effectiveEnd,
 * the shortfall cannot be recovered on-chain and is reported as `compensationShortfall` for a dispute
 * or manual compensation decision. Nothing is assumed recoverable.
 */
export function effectiveEndRefund(
  t: OrderTerms, mode: BillingMode, startedAt: bigint, effectiveEnd: bigint, now: bigint, released: bigint, refunded: bigint,
): { billed: bigint; refund: bigint; compensationShortfall: bigint } {
  const amount = orderAmount(t);
  const billed = providerStopBilled(t, mode, startedAt, effectiveEnd, now);
  const unreleased = max(0n, amount - released - refunded);
  const ideal = amount - billed;
  const refund = min(ideal, unreleased);
  const compensationShortfall = released > billed ? released - billed : 0n;
  return { billed, refund, compensationShortfall };
}

/** Bound for a dispute resolution refund: never more than the unreleased balance (§9.3). */
export function maxDisputeRefund(amount: bigint, released: bigint, refunded: bigint): bigint {
  return max(0n, amount - released - refunded);
}

/** Whether an unstarted order may be cancelled by the buyer (start timeout, proposal OQ-12). */
export function canCancelUnstarted(createdAt: bigint, now: bigint, startTimeoutSeconds: bigint): boolean {
  return now >= createdAt + startTimeoutSeconds;
}
