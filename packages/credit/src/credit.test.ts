import { describe, expect, it } from 'vitest';
import { availableCapacity, DisabledCreditAdapter, MockCreditAdapter, morphoHealthFactor, supportsAtomicBatch } from './index';

describe('deferred credit interfaces', () => {
  it('disabled adapter always reports CREDIT_UNAVAILABLE', async () => {
    const a = new DisabledCreditAdapter();
    expect(a.enabled).toBe(false);
    expect(await a.getBorrowingCapacity()).toMatchObject({ ok: false, code: 'CREDIT_UNAVAILABLE' });
  });
  it('Morpho HF formula: collateral × price × LLTV ÷ debt', () => {
    // 1 token (18 dp) at 600 USDG (6 dp) → price scale 1e36 × 600e6 / 1e18 = 600e24; LLTV 0.77.
    const hf = morphoHealthFactor({ collateralAssets: 10n ** 18n, oraclePrice: 600n * 10n ** 24n, lltvWad: 77n * 10n ** 16n, borrowAssets: 231_000_000n });
    expect(hf).toBe(2n * 10n ** 18n);
    expect(morphoHealthFactor({ collateralAssets: 1n, oraclePrice: 1n, lltvWad: 1n, borrowAssets: 0n })).toBeNull();
  });
  it('capacity is never negative', () => {
    expect(availableCapacity(1_000_000_000n, 100_000_000n, 6000)).toBe(500_000_000n);
    expect(availableCapacity(100n, 1_000n, 6000)).toBe(0n);
  });
  it('EIP-5792 atomic capability detection', () => {
    expect(supportsAtomicBatch({ '0x1237': { atomic: { status: 'supported' } } }, '0x1237')).toBe(true);
    expect(supportsAtomicBatch({ '0x1237': { atomic: { status: 'unsupported' } } }, '0x1237')).toBe(false);
    expect(supportsAtomicBatch(null, '0x1237')).toBe(false);
  });
  it('mock adapter refuses production', () => {
    expect(() => new MockCreditAdapter({ capacity: [], positions: [], appEnv: 'production' })).toThrow();
  });
});
