/** Morpho direct-borrow read and planning logic against a fake reader: no network. Fork evidence: scripts/fork-morpho-credit.mts. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { decodeFunctionData, getAddress, type Address } from 'viem';
import { describe, expect, it } from 'vitest';
import {
  borrowAprBps, borrowCapacity, healthFactor, marketId, marketParamsOf, morphoBlueAbi, MorphoCreditAdapter, parseMorphoMarkets, planDirectBorrow, toAssetsUp,
  type ContractReader, type MorphoMarketRegistry,
} from './morpho';

const raw = JSON.parse(readFileSync(resolve(import.meta.dirname, '../markets/4663.json'), 'utf8'));
const reg = parseMorphoMarkets(raw);
const USER = getAddress('0x1111111111111111111111111111111111111111');
const E18 = 10n ** 18n;
// 1 token (18 dp) = 500 USDG (6 dp): price = 500e6 × 1e36 / 1e18 = 500e24.
const PRICE = 500n * 10n ** 24n;

function fakeReader(opts: { reg: MorphoMarketRegistry; wallet?: bigint; collateral?: bigint; borrowShares?: bigint; liquidity?: bigint; badId?: string; revertOracle?: string }): ContractReader {
  return {
    async readContract({ address, functionName, args }) {
      const id = (args?.[0] ?? '') as string;
      const m = opts.reg.markets.find((x) => x.id === id);
      switch (functionName) {
        case 'idToMarketParams': {
          const p = marketParamsOf(opts.reg, m!);
          return [p.loanToken, p.collateralToken, id === opts.badId ? '0x000000000000000000000000000000000000dEaD' : p.oracle, p.irm, p.lltv];
        }
        case 'price':
          if (opts.revertOracle && getAddress(address) === getAddress(opts.revertOracle)) throw new Error('stale');
          return PRICE;
        case 'market': return [1_000_000_000_000n, 1_000_000_000_000n * 10n ** 6n, 1_000_000_000_000n - (opts.liquidity ?? 50_000_000_000n), (1_000_000_000_000n - (opts.liquidity ?? 50_000_000_000n)) * 10n ** 6n, 1n, 0n];
        case 'borrowRateView': return 1_585_489_599n; // ≈ 5 % a year
        case 'position': return [0n, opts.borrowShares ?? 0n, opts.collateral ?? 0n];
        case 'balanceOf': return opts.wallet ?? 0n;
        default: throw new Error(`unexpected ${functionName}`);
      }
    },
  };
}

describe('Morpho market whitelist', () => {
  it('pins 8 markets whose IDs equal the hash of their parameters, without ANT', () => {
    expect(reg.markets).toHaveLength(8);
    for (const m of reg.markets) expect(marketId(marketParamsOf(reg, m))).toBe(m.id);
    expect(reg.markets.some((m) => m.symbol === 'ANT')).toBe(false);
  });
  it('refuses a pinned ID that does not match its parameters, duplicates and invalid LLTV', () => {
    const m0 = raw.markets[0];
    expect(() => parseMorphoMarkets({ ...raw, markets: [{ ...m0, oracle: '0x000000000000000000000000000000000000dEaD' }] })).toThrow(/does not match/);
    expect(() => parseMorphoMarkets({ ...raw, markets: [m0, m0] })).toThrow(/duplicate/);
    expect(() => parseMorphoMarkets({ ...raw, markets: [{ ...m0, lltv: '1000000000000000000' }] })).toThrow(/LLTV/);
  });
});

describe('Morpho math', () => {
  it('shares to assets rounds up, health factor and capacity use LLTV × target', () => {
    expect(toAssetsUp(10n ** 6n, 100n, 99n * 10n ** 6n)).toBe(2n); // 1e6 × 101 ÷ 100e6 = 1.01, rounded up
    // 2 tokens = 1,000 USDG; LLTV 77 %; target 70 % of LLTV = 539 USDG.
    expect(borrowCapacity({ collateral: 2n * E18, oraclePrice: PRICE, lltv: 77n * 10n ** 16n, debt: 0n, targetLtvBps: 7000, liquidity: 10n ** 12n })).toBe(539_000_000n);
    expect(borrowCapacity({ collateral: 2n * E18, oraclePrice: PRICE, lltv: 77n * 10n ** 16n, debt: 600_000_000n, targetLtvBps: 7000, liquidity: 10n ** 12n })).toBe(0n);
    expect(borrowCapacity({ collateral: 2n * E18, oraclePrice: PRICE, lltv: 77n * 10n ** 16n, debt: 0n, targetLtvBps: 7000, liquidity: 100_000_000n })).toBe(100_000_000n);
    expect(healthFactor(2n * E18, PRICE, 77n * 10n ** 16n, 385_000_000n)).toBe(2n * E18);
    expect(healthFactor(1n, 1n, 1n, 0n)).toBeNull();
    expect(borrowAprBps(1_585_489_599n)).toBe(499n);
  });
});

describe('MorphoCreditAdapter (read-only)', () => {
  it('counts wallet collateral once per token and leaves out unverified or stale markets', async () => {
    const nvda = reg.markets.filter((m) => m.symbol === 'NVDA');
    const qqq = reg.markets.find((m) => m.symbol === 'QQQ')!;
    const a = new MorphoCreditAdapter({ registry: reg, reader: fakeReader({ reg, wallet: 2n * E18, badId: qqq.id, revertOracle: reg.markets.find((m) => m.symbol === 'SPY')!.oracle }) });
    const r = await a.getBorrowingCapacity(USER);
    if (!r.ok) throw new Error(r.reason);
    const ids = r.value.map((c) => c.marketId);
    expect(ids).not.toContain(qqq.id);
    expect(ids).not.toContain(reg.markets.find((m) => m.symbol === 'SPY')!.id);
    // Two NVDA markets with the same LLTV: wallet balance assigned to exactly one.
    expect(ids.filter((id) => nvda.some((m) => m.id === id))).toHaveLength(1);
    // GOOGL: the 77 % market gets the wallet balance (2 tokens = 1,000 USDG × 0.77 × 0.7 = 539).
    const googl77 = reg.markets.find((m) => m.symbol === 'GOOGL' && m.lltv === 77n * 10n ** 16n)!;
    expect(r.value.find((c) => c.marketId === googl77.id)?.capacityUsd6).toBe(539_000_000n);
  });
  it('reports positions with debt and health factor', async () => {
    const a = new MorphoCreditAdapter({ registry: reg, reader: fakeReader({ reg, collateral: 2n * E18, borrowShares: 100_000_000n * 10n ** 6n }) });
    const r = await a.getPositions(USER);
    if (!r.ok) throw new Error(r.reason);
    expect(r.value).toHaveLength(8);
    expect(r.value[0]!.debtAssetsUsd6).toBeGreaterThanOrEqual(100_000_000n);
    expect(r.value[0]!.healthFactor1e18).toBeGreaterThan(E18);
  });
  it('fails closed with CREDIT_UNAVAILABLE when reads fail', async () => {
    const a = new MorphoCreditAdapter({ registry: reg, reader: { readContract: async () => { throw new Error('rpc down'); } } });
    expect(await a.getBorrowingCapacity(USER)).toMatchObject({ ok: false, code: 'CREDIT_UNAVAILABLE' });
  });
});

describe('planDirectBorrow', () => {
  const m = reg.markets.find((x) => x.symbol === 'QQQ')!;
  const snapshot = { market: m, params: marketParamsOf(reg, m), oraclePrice: PRICE, totalSupplyAssets: 10n ** 12n, totalBorrowAssets: 0n, totalBorrowShares: 0n, liquidity: 50_000_000_000n, borrowRatePerSecondWad: 0n };
  it('encodes exact approval, supplyCollateral and borrow with the user as onBehalf and receiver', () => {
    const plan = planDirectBorrow({ registry: reg, snapshot, user: USER, position: { collateral: 0n, debt: 0n }, walletCollateral: 2n * E18, addCollateral: 2n * E18, borrowUsdg: 100_000_000n });
    if (!plan.ok) throw new Error(plan.reason);
    expect(plan.calls.map((c) => c.to)).toEqual([m.collateralToken, reg.morpho, reg.morpho]);
    const supply = decodeFunctionData({ abi: morphoBlueAbi, data: plan.calls[1]!.data });
    expect(supply.functionName).toBe('supplyCollateral');
    expect(supply.args[2]).toBe(USER);
    const borrow = decodeFunctionData({ abi: morphoBlueAbi, data: plan.calls[2]!.data });
    expect(borrow.functionName).toBe('borrow');
    expect([borrow.args[1], borrow.args[2], borrow.args[3], borrow.args[4]]).toEqual([100_000_000n, 0n, USER, USER]);
    expect(plan.healthFactorAfter).toBe(77n * 10n ** 17n); // 1,000 USDG × 0.77 ÷ 100
  });
  it('refuses amounts above the target LTV, liquidity or wallet balance', () => {
    const base = { registry: reg, snapshot, user: USER as Address, position: { collateral: 0n, debt: 0n }, walletCollateral: 2n * E18, addCollateral: 2n * E18 };
    expect(planDirectBorrow({ ...base, borrowUsdg: 540_000_000n })).toMatchObject({ ok: false, code: 'ABOVE_TARGET_LTV' });
    expect(planDirectBorrow({ ...base, borrowUsdg: 0n })).toMatchObject({ ok: false, code: 'INVALID_AMOUNT' });
    expect(planDirectBorrow({ ...base, snapshot: { ...snapshot, liquidity: 1n }, borrowUsdg: 2n })).toMatchObject({ ok: false, code: 'INSUFFICIENT_LIQUIDITY' });
    expect(planDirectBorrow({ ...base, walletCollateral: 1n, borrowUsdg: 1n })).toMatchObject({ ok: false, code: 'INSUFFICIENT_COLLATERAL_BALANCE' });
  });
});
