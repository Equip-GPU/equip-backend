/** Admission reservations and permits under concurrency on real PostgreSQL (UF-32, subphase 2.7/2.12). */
import { verifyPermit } from '@equip-gpu/chain';
import { inTx } from '@equip-gpu/db';
import type { TestDatabase } from '@equip-gpu/db/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import { admitOrder } from '../src/admission';
import { createQuote } from '../src/admission/quotes';
import { reconcileReservation } from '../src/admission/reservations';
import { ManualClock } from '../src/clock';
import { AppError } from '../src/errors';
import { readFloatPosition } from '../src/float';
import { freshDb, makeContext, makeUser, seed } from './helpers';

let t: TestDatabase;
beforeEach(async () => { t = await freshDb(); await seed(t); });

async function skuWithCapacity(slug: string, units: number) {
  const r = await t.pool.query<{ id: string; provider_id: string }>(`select s.id, s.provider_id from equip.skus s where provider_offering_ref = $1`, [`sim-${slug}`]);
  await t.pool.query(`insert into equip.availability_snapshots (sku_id, available_units, total_units, observed_at, source) values ($1, $2, $2, now(), 'mock')`, [r.rows[0]!.id, units]);
  return r.rows[0]!;
}

async function trustFloat(providerId: string, balance: bigint) {
  await t.pool.query(`insert into equip.provider_balance_snapshots (provider_id, balance, source, trusted, observed_at, expires_at, created_by) values ($1, $2, 'api', true, now(), now() + interval '1 hour', 'test')`, [providerId, balance.toString()]);
}

describe('admission', () => {
  it('issues a verifiable provisional permit and consumes the quote once', async () => {
    const ctx = makeContext(t);
    const sku = await skuWithCapacity('h100-aps', 5); // direct_usdg fixture provider: no float
    const u = await makeUser(t, 1);
    const q = await createQuote(ctx, u, { skuId: sku.id, units: 1, hours: 2, method: 'usdg' });
    const r = await admitOrder(ctx, u, { quoteId: q.quoteId, sshKeyId: u.sshKeyId, refundPreference: 'wallet' });
    expect(r.reservationStatus).toBe('permit_issued');
    const m = r.permit.typedData.message;
    const v = await verifyPermit({
      domain: r.permit.typedData.domain as never, signature: r.permit.signature as `0x${string}`,
      message: { ...m, maxPrice: BigInt(m.maxPrice), nonce: BigInt(m.nonce), expiry: BigInt(m.expiry) } as never,
      expected: { chainId: 31337, verifyingContract: ctx.registry.contracts.GpuEscrow.address, signer: ctx.signers.admission!.address, nowSeconds: BigInt(Math.floor(Date.now() / 1000)) },
    });
    expect(v.ok).toBe(true);
    await expect(admitOrder(ctx, u, { quoteId: q.quoteId, sshKeyId: u.sshKeyId, refundPreference: 'wallet' })).rejects.toMatchObject({ code: 'QUOTE_CONSUMED' });
  });
  it('simultaneous requests never over-reserve capacity (3 units, 12 buyers)', async () => {
    const ctx = makeContext(t);
    const sku = await skuWithCapacity('h100-aps', 3);
    const users = await Promise.all(Array.from({ length: 12 }, (_, i) => makeUser(t, 100 + i)));
    const quotes = await Promise.all(users.map((u) => createQuote(ctx, u, { skuId: sku.id, units: 1, hours: 1, method: 'usdg' })));
    const results = await Promise.allSettled(users.map((u, i) => admitOrder(ctx, u, { quoteId: quotes[i]!.quoteId, sshKeyId: u.sshKeyId, refundPreference: 'wallet' })));
    const ok = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(ok).toHaveLength(3);
    for (const r of rejected) expect((r.reason as AppError).code).toBe('ADMISSION_REJECTED');
    const nonces = await t.pool.query(`select count(distinct nonce)::int n, count(*)::int total from equip.order_permits`);
    expect(nonces.rows[0]).toEqual({ n: 3, total: 3 });
  });
  it('fails closed on stale inventory and expired quotes', async () => {
    const clock = new ManualClock(Date.now());
    const ctx = makeContext(t, clock);
    const sku = await skuWithCapacity('h100-aps', 5);
    await t.pool.query(`update equip.availability_snapshots set observed_at = now() - interval '2 hours'`);
    const u = await makeUser(t, 2);
    const q = await createQuote(ctx, u, { skuId: sku.id, units: 1, hours: 1, method: 'usdg' });
    await expect(admitOrder(ctx, u, { quoteId: q.quoteId, sshKeyId: u.sshKeyId, refundPreference: 'wallet' })).rejects.toMatchObject({ code: 'ADMISSION_REJECTED', extra: { reason: 'inventory_stale' } });
    clock.advance(10 * 60_000);
    const q2 = await createQuote(makeContext(t, new ManualClock(Date.now() - 600_000)), u, { skuId: sku.id, units: 1, hours: 1, method: 'usdg' });
    await expect(admitOrder(ctx, u, { quoteId: q2.quoteId, sshKeyId: u.sshKeyId, refundPreference: 'wallet' })).rejects.toMatchObject({ code: 'QUOTE_EXPIRED' });
  });
  it('reseller: unknown float rejects; competing reservations respect the exposure cap', async () => {
    const ctx = makeContext(t);
    const sku = await skuWithCapacity('h100-eun', 20); // reseller fixture provider, cost 2.00/h
    const u = await makeUser(t, 3);
    const q = await createQuote(ctx, u, { skuId: sku.id, units: 1, hours: 100, method: 'usdg' });
    await expect(admitOrder(ctx, u, { quoteId: q.quoteId, sshKeyId: u.sshKeyId, refundPreference: 'wallet' })).rejects.toMatchObject({ extra: { reason: 'float_insufficient' } });
    await trustFloat(sku.provider_id, 10_000_000_000n);
    // Fixture cap 1,000 USDG; each order costs 200 USDG (2.00 × 100 h) → at most 4 fit with buffer limits.
    const users = await Promise.all(Array.from({ length: 8 }, (_, i) => makeUser(t, 200 + i)));
    const quotes = await Promise.all(users.map((x) => createQuote(ctx, x, { skuId: sku.id, units: 1, hours: 100, method: 'usdg' })));
    const res = await Promise.allSettled(users.map((x, i) => admitOrder(ctx, x, { quoteId: quotes[i]!.quoteId, sshKeyId: x.sshKeyId, refundPreference: 'wallet' })));
    expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(5);
    const pos = await inTx(t.pool, 'app_worker', {}, (c) => readFloatPosition(c, sku.provider_id, { envExposureCap: 1_000_000_000n, envSafetyBuffer: 50_000_000n }, new Date()));
    expect(pos!.reserved).toBe(1_000_000_000n);
    expect(res.filter((r) => r.status === 'rejected').every((r) => ((r as PromiseRejectedResult).reason as AppError).extra.reason === 'exposure_cap')).toBe(true);
  });
  it('pending order after local TTL: capacity is released only after the chain cursor confirms past expiry', async () => {
    const clock = new ManualClock(Date.now());
    const ctx = makeContext(t, clock);
    const sku = await skuWithCapacity('h100-aps', 1);
    const u = await makeUser(t, 4);
    const q = await createQuote(ctx, u, { skuId: sku.id, units: 1, hours: 1, method: 'usdg' });
    const r = await admitOrder(ctx, u, { quoteId: q.quoteId, sshKeyId: u.sshKeyId, refundPreference: 'wallet' });
    const later = new Date(Date.now() + 11 * 60_000);
    const opts = { graceSeconds: 120, escalateAfterSeconds: 3600 };
    expect(await inTx(t.pool, 'app_worker', {}, (c) => reconcileReservation(c, r.reservationId, { confirmedBlockTime: null }, later, opts))).toBe('reschedule');
    expect((await t.pool.query(`select status from equip.admission_reservations`)).rows[0].status).toBe('expired');
    const u2 = await makeUser(t, 5);
    const q2 = await createQuote(ctx, u2, { skuId: sku.id, units: 1, hours: 1, method: 'usdg' });
    await expect(admitOrder(ctx, u2, { quoteId: q2.quoteId, sshKeyId: u2.sshKeyId, refundPreference: 'wallet' })).rejects.toMatchObject({ code: 'ADMISSION_REJECTED' });
    const confirmed = new Date(new Date(r.expiresAt).getTime() + 121_000);
    expect(await inTx(t.pool, 'app_worker', {}, (c) => reconcileReservation(c, r.reservationId, { confirmedBlockTime: confirmed }, later, opts))).toBe('released');
  });
  it('signer failure releases the reservation', async () => {
    const ctx = makeContext(t);
    ctx.signers.admission = { ...ctx.signers.admission!, signTypedData: async () => { throw new Error('signer down'); } } as never;
    const sku = await skuWithCapacity('h100-aps', 1);
    const u = await makeUser(t, 6);
    const q = await createQuote(ctx, u, { skuId: sku.id, units: 1, hours: 1, method: 'usdg' });
    await expect(admitOrder(ctx, u, { quoteId: q.quoteId, sshKeyId: u.sshKeyId, refundPreference: 'wallet' })).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
    expect((await t.pool.query(`select status, status_reason from equip.admission_reservations`)).rows[0]).toEqual({ status: 'released', status_reason: 'signer_failure' });
  });
  it('admission pause flag blocks new permits', async () => {
    const ctx = makeContext(t);
    const sku = await skuWithCapacity('h100-aps', 1);
    await t.pool.query(`insert into equip.feature_flags (key, value, updated_by) values ('admission.paused', 'true', 'test')`);
    const u = await makeUser(t, 7);
    const q = await createQuote(ctx, u, { skuId: sku.id, units: 1, hours: 1, method: 'usdg' });
    await expect(admitOrder(ctx, u, { quoteId: q.quoteId, sshKeyId: u.sshKeyId, refundPreference: 'wallet' })).rejects.toMatchObject({ code: 'ADMISSION_PAUSED' });
  });
});
