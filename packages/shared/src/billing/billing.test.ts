import { describe, expect, it } from 'vitest';
import { usd } from '../money';
import {
  accruedAt, effectiveEndRefund, maxDisputeRefund, orderAmount, projectSettlement, providerStopBilled,
  splitFee, userStopBilled, canCancelUnstarted, type OrderTerms, type BillingMode,
} from './index';

// Test fixture values only. Fee, delays and windows are proposals (OQ-10, OQ-11, OQ-12), not approved defaults.
const T: OrderTerms = { pricePerUnitHour: usd('2.50'), units: 2, hours: 3, feeBps: 800 };
const S = 1_000_000n; // startedAt
const H = 3600n;
const params = { releaseDelaySeconds: 3600n, disputeWindowSeconds: 86_400n };

describe('order amount', () => {
  it('is price × units × hours in base units', () => {
    expect(orderAmount(T)).toBe(15_000_000n);
  });
  it('rejects invalid terms', () => {
    expect(() => orderAmount({ ...T, units: 0 })).toThrow();
    expect(() => orderAmount({ ...T, hours: 1.5 })).toThrow();
    expect(() => orderAmount({ ...T, feeBps: 10_001 })).toThrow();
  });
});

describe('hourly accrual (BR-14/BR-15)', () => {
  it('accrues whole elapsed periods only', () => {
    expect(accruedAt(T, 'hourly', S, S)).toBe(0n);
    expect(accruedAt(T, 'hourly', S, S + H - 1n)).toBe(0n);
    expect(accruedAt(T, 'hourly', S, S + H)).toBe(5_000_000n);
    expect(accruedAt(T, 'hourly', S, S + 10n * H)).toBe(15_000_000n);
  });
  it('user stop bills ceil periods with minimum 1, capped', () => {
    expect(userStopBilled(T, 'hourly', S, S)).toBe(5_000_000n);
    expect(userStopBilled(T, 'hourly', S, S + 1n)).toBe(5_000_000n);
    expect(userStopBilled(T, 'hourly', S, S + H)).toBe(5_000_000n);
    expect(userStopBilled(T, 'hourly', S, S + H + 1n)).toBe(10_000_000n);
    expect(userStopBilled(T, 'hourly', S, S + 99n * H)).toBe(15_000_000n);
  });
  it('provider stop bills floor periods before effectiveEnd', () => {
    expect(providerStopBilled(T, 'hourly', S, S + H + 59n, S + 2n * H)).toBe(5_000_000n);
  });
});

describe('minute accrual (BR-30/BR-31 proposal)', () => {
  it('accrues whole minutes with mulDiv and equals amount at expiry', () => {
    expect(accruedAt(T, 'minute', S, S + 59n)).toBe(0n);
    // 1 minute of 180: 15_000_000 × 60 / 10_800 = 83_333.33 → floor
    expect(accruedAt(T, 'minute', S, S + 60n)).toBe(83_333n);
    expect(accruedAt(T, 'minute', S, S + 3n * H)).toBe(15_000_000n);
    expect(accruedAt(T, 'minute', S, S + 3n * H + 5000n)).toBe(15_000_000n);
  });
  it('user stop rounds up to the started minute (minimum one minute)', () => {
    expect(userStopBilled(T, 'minute', S, S)).toBe(83_333n);
    expect(userStopBilled(T, 'minute', S, S + 61n)).toBe(166_666n);
    expect(userStopBilled(T, 'minute', S, S + 120n)).toBe(166_666n);
  });
  it('provider stop floors to whole minutes and enforces bounds', () => {
    expect(providerStopBilled(T, 'minute', S, S + 119n, S + 200n)).toBe(83_333n);
    expect(() => providerStopBilled(T, 'minute', S, S - 1n, S + 200n)).toThrow(/effectiveEnd/);
    expect(() => providerStopBilled(T, 'minute', S, S + 201n, S + 200n)).toThrow(/effectiveEnd/);
    expect(() => providerStopBilled(T, 'minute', S, S + 4n * H, S + 5n * H)).toThrow(/effectiveEnd/);
  });
});

describe('fees', () => {
  it('rounds fee down, provider net is the exact remainder', () => {
    expect(splitFee(83_333n, 800)).toEqual({ fee: 6_666n, providerNet: 76_667n });
    expect(splitFee(0n, 800)).toEqual({ fee: 0n, providerNet: 0n });
    expect(() => splitFee(-1n, 800)).toThrow();
  });
});

describe('settlement projection', () => {
  it('Pending accrues nothing; Cancelled refunds the full amount', () => {
    const base = { startedAt: null, endedAt: null, billed: null, released: 0n, refunded: 0n };
    expect(projectSettlement(T, 'minute', { ...base, status: 'Pending' }, S, params).accrued).toBe(0n);
    expect(projectSettlement(T, 'minute', { ...base, status: 'Cancelled' }, S, params).refundDue).toBe(15_000_000n);
  });
  it('Active releases accrued minus delay minus released', () => {
    const p = projectSettlement(T, 'hourly', { status: 'Active', startedAt: S, endedAt: null, billed: null, released: 0n, refunded: 0n }, S + 2n * H, params);
    expect(p.accrued).toBe(10_000_000n);
    expect(p.releasable).toBe(5_000_000n);
    expect(p.releasableFee + p.releasableProviderNet).toBe(p.releasable);
  });
  it('repeated release projection never exceeds accrued', () => {
    const f = { status: 'Active' as const, startedAt: S, endedAt: null, billed: null, released: 5_000_000n, refunded: 0n };
    expect(projectSettlement(T, 'hourly', f, S + 2n * H, params).releasable).toBe(0n);
  });
  it('Disputed freezes releases', () => {
    const f = { status: 'Disputed' as const, startedAt: S, endedAt: S + H, billed: 5_000_000n, released: 0n, refunded: 10_000_000n };
    expect(projectSettlement(T, 'hourly', f, S + 100n * H, params).releasable).toBe(0n);
  });
  it('Stopped billed remainder becomes releasable after the dispute window', () => {
    const f = { status: 'Stopped' as const, startedAt: S, endedAt: S + H, billed: 5_000_000n, released: 0n, refunded: 10_000_000n };
    expect(projectSettlement(T, 'hourly', f, S + H + 10n, params).releasable).toBe(0n);
    expect(projectSettlement(T, 'hourly', f, S + H + 86_400n, params).releasable).toBe(5_000_000n);
  });
  it('flags invariant violations', () => {
    const f = { status: 'Active' as const, startedAt: S, endedAt: null, billed: null, released: 15_000_000n, refunded: 1n };
    expect(projectSettlement(T, 'hourly', f, S + H, params).violations).toContain('RELEASED_PLUS_REFUNDED_EXCEEDS_AMOUNT');
  });
});

describe('effectiveEnd below already released usage', () => {
  it('never refunds more than the unreleased balance and reports the shortfall', () => {
    // 2 h released, provider failure effective after 1 h 30 min (hourly bills 1 period).
    const r = effectiveEndRefund(T, 'hourly', S, S + H + 1800n, S + 2n * H, 10_000_000n, 0n);
    expect(r.billed).toBe(5_000_000n);
    expect(r.refund).toBe(5_000_000n);
    expect(r.compensationShortfall).toBe(5_000_000n);
  });
  it('dispute refund bound is the unreleased balance', () => {
    expect(maxDisputeRefund(15_000_000n, 5_000_000n, 2_000_000n)).toBe(8_000_000n);
    expect(maxDisputeRefund(1n, 1n, 1n)).toBe(0n);
  });
  it('start timeout boundary is inclusive', () => {
    expect(canCancelUnstarted(100n, 1899n, 1800n)).toBe(false);
    expect(canCancelUnstarted(100n, 1900n, 1800n)).toBe(true);
  });
});

/** Deterministic pseudo-random generator for invariant-style tests (no external dependency). */
function lcg(seed: number) {
  let s = BigInt(seed);
  return (n: number) => { s = (s * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n); return Number(s % BigInt(n)); };
}

describe('invariants (seeded property loops)', () => {
  const modes: BillingMode[] = ['hourly', 'minute'];
  it('accrual is monotonic, bounded by amount, and stop billing ≤ amount', () => {
    const rnd = lcg(42);
    for (let i = 0; i < 2000; i++) {
      const t: OrderTerms = { pricePerUnitHour: BigInt(1 + rnd(10_000_000)), units: 1 + rnd(8), hours: 1 + rnd(720), feeBps: rnd(1001) };
      const mode = modes[rnd(2)] as BillingMode;
      const amount = orderAmount(t);
      const a = BigInt(rnd(t.hours * 3600 + 7200));
      const b = a + BigInt(rnd(7200));
      const x = accruedAt(t, mode, S, S + a);
      const y = accruedAt(t, mode, S, S + b);
      expect(x <= y).toBe(true);
      expect(y <= amount).toBe(true);
      expect(userStopBilled(t, mode, S, S + a) <= amount).toBe(true);
      expect(userStopBilled(t, mode, S, S + a) >= x).toBe(true);
      const { fee, providerNet } = splitFee(y, t.feeBps);
      expect(fee + providerNet).toBe(y);
      expect(fee >= 0n && providerNet >= 0n).toBe(true);
    }
  });
  it('cumulative releases over time never exceed accrued and sum to amount at expiry', () => {
    const rnd = lcg(7);
    for (let i = 0; i < 300; i++) {
      const t: OrderTerms = { pricePerUnitHour: BigInt(1 + rnd(5_000_000)), units: 1 + rnd(4), hours: 1 + rnd(48), feeBps: rnd(1001) };
      const mode = modes[rnd(2)] as BillingMode;
      let released = 0n;
      let now = S;
      const end = S + BigInt(t.hours) * 3600n;
      while (now < end + 3n * 3600n) {
        now += BigInt(1 + rnd(5400));
        const p = projectSettlement(t, mode, { status: 'Active', startedAt: S, endedAt: null, billed: null, released, refunded: 0n }, now, { releaseDelaySeconds: 0n, disputeWindowSeconds: 0n });
        released += p.releasable;
        expect(released <= p.accrued).toBe(true);
        expect(p.violations).toEqual([]);
      }
      expect(released).toBe(orderAmount(t));
    }
  });
});

describe('candidate-v1 parity: cumulative fees and expired-but-active orders', () => {
  it('cumulative fee split never drifts from floor(total x bps)', async () => {
    const { cumulativeFeeSplit } = await import('./index');
    let released = 0n;
    let fees = 0n;
    for (const gross of [1n, 7n, 13n, 1_000_003n, 99n, 2n]) {
      const { fee, providerNet } = cumulativeFeeSplit(released, gross, 800);
      expect(fee + providerNet).toBe(gross);
      released += gross;
      fees += fee;
      expect(fees).toBe((released * 800n) / 10_000n);
    }
    expect(() => cumulativeFeeSplit(-1n, 1n, 800)).toThrow();
  });

  it('an active order past expiry honours the dispute window before full release', () => {
    const amount = orderAmount(T);
    const end = S + 3n * H;
    const facts = { status: 'Active' as const, startedAt: S, endedAt: null, billed: null, released: 0n, refunded: 0n };
    const inWindow = projectSettlement(T, 'minute', facts, end + 10n * H, params);
    expect(inWindow.releasable).toBe(accruedAt(T, 'minute', S, end - params.releaseDelaySeconds));
    const afterWindow = projectSettlement(T, 'minute', facts, end + params.disputeWindowSeconds, params);
    expect(afterWindow.releasable).toBe(amount);
    expect(afterWindow.releasableFee).toBe((amount * 800n) / 10_000n);
  });
});
