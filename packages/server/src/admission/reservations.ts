/**
 * Reservation release reconciliation (SM-RESERVATION, UF-32). Capacity and float are released only
 * when the indexer's confirmed cursor has passed the permit expiry plus grace and no order with the
 * permit nonce exists. Uncertain cases are rescheduled with a bounded deadline, then escalated.
 */
import type { Sql } from '@equip-gpu/db';
import { SM_RESERVATION, type ReservationState } from '@equip-gpu/shared/state';
import { audit, raiseAlert } from '../alerts';
import { releaseReservationFloat } from '../float';

export type ReservationOutcome = 'released' | 'order_detected' | 'reschedule' | 'escalated' | 'noop';

export interface ChainProgress {
  /** Timestamp of the latest block the indexer has applied at the configured confirmation depth. */
  confirmedBlockTime: Date | null;
}

async function transition(c: Sql, id: string, from: ReservationState, to: ReservationState, reason: string): Promise<boolean> {
  SM_RESERVATION.assertTransition(from, to);
  const r = await c.query(`update equip.admission_reservations set status = $3, status_reason = $4, updated_at = now() where id = $1 and status = $2`, [id, from, to, reason]);
  return (r.rowCount ?? 0) === 1;
}

/** Decides and applies the next step for one reservation (call inside an app_worker transaction). */
export async function reconcileReservation(c: Sql, reservationId: string, progress: ChainProgress, now: Date, opts: { graceSeconds: number; escalateAfterSeconds: number }): Promise<ReservationOutcome> {
  const r = await c.query<{ status: ReservationState; expires_at: Date; release_after: Date; nonce: string; chain_id: number; verifying_contract: Buffer; order_id: string | null }>(
    `select r.status, r.expires_at, r.release_after, p.nonce, p.chain_id, p.verifying_contract, r.order_id
     from equip.admission_reservations r join equip.order_permits p on p.reservation_id = r.id where r.id = $1 for update of r`, [reservationId]);
  const row = r.rows[0];
  if (!row) return 'noop';
  if (['released', 'consumed', 'provisioning', 'order_detected'].includes(row.status)) return 'noop';

  const order = await c.query<{ id: string; canonical: boolean }>(
    `select id, canonical from equip.orders where chain_id = $1 and escrow_address = $2 and permit_nonce = $3 order by canonical desc limit 1`,
    [row.chain_id, row.verifying_contract, row.nonce]);
  if (order.rows[0]?.canonical) return 'noop'; // the indexer owns order_detected/consumed transitions

  if (row.status === 'reserved') {
    // Signing never completed (crash or signer failure); no permit was returned, so release directly.
    if (now >= row.release_after && await transition(c, reservationId, 'reserved', 'released', 'permit_never_issued')) {
      await releaseReservationFloat(c, reservationId, 'worker:reservation');
      await c.query(`update equip.order_intents set status = 'Abandoned', updated_at = now() where reservation_id = $1 and status = 'AwaitingSignature'`, [reservationId]);
      return 'released';
    }
    return 'reschedule';
  }
  let status = row.status;
  if (status === 'permit_issued') {
    if (now < row.expires_at) return 'reschedule';
    await transition(c, reservationId, 'permit_issued', 'expired', 'permit_expired_locally');
    status = 'expired';
  }
  const confirmedPastExpiry = progress.confirmedBlockTime !== null && progress.confirmedBlockTime.getTime() >= row.expires_at.getTime() + opts.graceSeconds * 1000;
  if (!confirmedPastExpiry) {
    if (now.getTime() > row.release_after.getTime() + opts.escalateAfterSeconds * 1000) {
      await raiseAlert(c, { kind: 'reservation_stuck', severity: 'warning', dedupeKey: `reservation-stuck:${reservationId}`, details: { reservationId, status, reason: 'chain cursor has not confirmed past permit expiry' } });
      return 'escalated';
    }
    return 'reschedule';
  }
  if (status === 'expired' || status === 'cancelled' || status === 'reconciliation_required') {
    if (await transition(c, reservationId, status, 'released', 'chain_reconciled_nonce_unused')) {
      await releaseReservationFloat(c, reservationId, 'worker:reservation');
      await c.query(`update equip.order_intents set status = 'Abandoned', updated_at = now() where reservation_id = $1 and status in ('AwaitingSignature','Submitted')`, [reservationId]);
      await audit(c, { actorType: 'worker', actorId: 'reservation-reconciler', action: 'reservation.release', targetType: 'admission_reservation', targetId: reservationId, after: { status: 'released' } });
      return 'released';
    }
  }
  return 'noop';
}
