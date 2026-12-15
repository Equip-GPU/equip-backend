/**
 * Settlement and refund projections from the chain-mirrored order (subphase 2.13). On-chain accounting
 * is authoritative; this module only projects and flags mismatches. It never moves funds.
 */
import { projectSettlement, type BillingMode, type EscrowStatus, type OrderTerms, type SettlementParams, type SettlementProjection } from '@equip-gpu/shared/billing';
import { toUnixSeconds } from '../clock';

export interface OrderRowForSettlement {
  status: EscrowStatus;
  price_per_unit_hour: string;
  units: number;
  hours: number;
  fee_bps: number;
  amount: string;
  started_at: Date | null;
  ended_at: Date | null;
  billed: string | null;
  released_total: string;
  refunded_total: string;
}

export function termsOf(o: OrderRowForSettlement): OrderTerms {
  return { pricePerUnitHour: BigInt(o.price_per_unit_hour), units: o.units, hours: o.hours, feeBps: o.fee_bps };
}

export function projectOrder(o: OrderRowForSettlement, mode: BillingMode, now: Date, p: SettlementParams): SettlementProjection {
  const proj = projectSettlement(termsOf(o), mode, {
    status: o.status, startedAt: o.started_at ? toUnixSeconds(o.started_at) : null, endedAt: o.ended_at ? toUnixSeconds(o.ended_at) : null,
    billed: o.billed === null ? null : BigInt(o.billed), released: BigInt(o.released_total), refunded: BigInt(o.refunded_total),
  }, toUnixSeconds(now), p);
  if (proj.amount !== BigInt(o.amount)) proj.violations.push('AMOUNT_SNAPSHOT_MISMATCH');
  return proj;
}
