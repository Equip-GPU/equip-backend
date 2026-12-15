/** Browser-side validation of the borrow calls the API returns (NC-25): only the exact local encoding passes. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { decodeFunctionData, encodeFunctionData, getAddress } from 'viem';
import { describe, expect, it } from 'vitest';
import { REPAY_APPROVAL_HORIZON_SEC, encodeBorrowCalls, encodeRepayWithdrawCalls, erc20ApproveAbi, marketParamsOf, morphoBlueAbi, parseMorphoMarkets, repayAllAssetsAt, repayApproval, validateBorrowCalls } from './calls';
import { planDirectBorrow, type MarketSnapshot } from './morpho';

const reg = parseMorphoMarkets(JSON.parse(readFileSync(resolve(import.meta.dirname, '../markets/4663.json'), 'utf8')));
const m = reg.markets[0]!;
const USER = getAddress('0x1111111111111111111111111111111111111111');
const OTHER = getAddress('0x2222222222222222222222222222222222222222');
const E18 = 10n ** 18n;
const dto = (calls: ReturnType<typeof encodeBorrowCalls>) => calls.map((c) => ({ to: c.to, data: c.data, value: '0' }));
const base = { registry: reg, chainId: 4663, marketId: m.id, user: USER, addCollateral: 2n * E18, borrowUsdg: 100_000_000n };

describe('encodeBorrowCalls', () => {
  it('approves the exact collateral to Morpho, supplies and borrows for the user', () => {
    const calls = encodeBorrowCalls({ registry: reg, market: m, user: USER, addCollateral: 2n * E18, borrowUsdg: 100_000_000n });
    expect(calls.map((c) => c.to)).toEqual([m.collateralToken, reg.morpho, reg.morpho]);
    const ap = decodeFunctionData({ abi: erc20ApproveAbi, data: calls[0]!.data });
    expect(ap.functionName).toBe('approve');
    expect(ap.args).toEqual([reg.morpho, 2n * E18]);
    const sc = decodeFunctionData({ abi: morphoBlueAbi, data: calls[1]!.data });
    expect(sc.functionName).toBe('supplyCollateral');
    expect(sc.args).toEqual([marketParamsOf(reg, m), 2n * E18, USER, '0x']);
    const b = decodeFunctionData({ abi: morphoBlueAbi, data: calls[2]!.data });
    expect(b.functionName).toBe('borrow');
    expect(b.args).toEqual([marketParamsOf(reg, m), 100_000_000n, 0n, USER, USER]);
  });
  it('only borrows when no collateral is added', () => {
    expect(encodeBorrowCalls({ registry: reg, market: m, user: USER, addCollateral: 0n, borrowUsdg: 1n })).toHaveLength(1);
  });
});

describe('validateBorrowCalls', () => {
  const good = dto(encodeBorrowCalls({ registry: reg, market: m, user: USER, addCollateral: base.addCollateral, borrowUsdg: base.borrowUsdg }));

  it('accepts the API plan produced by planDirectBorrow', () => {
    const snap: MarketSnapshot = { market: m, params: marketParamsOf(reg, m), oraclePrice: 500n * 10n ** 24n, totalSupplyAssets: 10n ** 12n, totalBorrowAssets: 0n, totalBorrowShares: 0n, liquidity: 10n ** 12n, borrowRatePerSecondWad: 0n };
    const plan = planDirectBorrow({ registry: reg, snapshot: snap, user: USER, position: { collateral: 0n, debt: 0n }, walletCollateral: 2n * E18, addCollateral: 2n * E18, borrowUsdg: 100_000_000n });
    if (!plan.ok) throw new Error(plan.reason);
    expect(validateBorrowCalls({ ...base, calls: dto(plan.calls) })).toHaveLength(3);
  });
  it('refuses a market that is not pinned, the wrong chain and invalid amounts', () => {
    expect(() => validateBorrowCalls({ ...base, marketId: `0x${'ab'.repeat(32)}`, calls: good })).toThrow(/whitelist/);
    expect(() => validateBorrowCalls({ ...base, chainId: 46630, calls: good })).toThrow(/chain/);
    expect(() => validateBorrowCalls({ ...base, borrowUsdg: 0n, calls: good })).toThrow(/invalid amounts/);
  });
  it('refuses a borrow to another receiver, an unlimited approval, a different target, extra calls and native value', () => {
    const toOther = dto(encodeBorrowCalls({ registry: reg, market: m, user: OTHER, addCollateral: base.addCollateral, borrowUsdg: base.borrowUsdg }));
    expect(() => validateBorrowCalls({ ...base, calls: toOther })).toThrow(/does not match/);
    const unlimited = [{ ...good[0]!, data: encodeFunctionData({ abi: erc20ApproveAbi, functionName: 'approve', args: [reg.morpho, 2n ** 256n - 1n] }) }, good[1]!, good[2]!];
    expect(() => validateBorrowCalls({ ...base, calls: unlimited })).toThrow(/call 1 does not match/);
    expect(() => validateBorrowCalls({ ...base, calls: [{ ...good[0]!, to: OTHER }, good[1]!, good[2]!] })).toThrow(/unexpected contract/);
    expect(() => validateBorrowCalls({ ...base, calls: [...good, good[2]!] })).toThrow(/expected 3/);
    expect(() => validateBorrowCalls({ ...base, calls: [good[0]!, good[1]!, { ...good[2]!, value: '1' }] })).toThrow(/native value/);
  });
});

describe('repay and withdraw (NC-21)', () => {
  // 0.03 USDG debt as 3e10 shares at the virtual-share ratio, 0.0007 collateral, ~1.25 % a year.
  const st = { borrowShares: 30_000_000_000n, collateral: 7n * 10n ** 14n, totalBorrowAssets: 1_000_000_000n, totalBorrowShares: 1_000_000_000_000_000n, lastUpdate: 1_000n, borrowRatePerSecondWad: 396_372_399n };

  it('estimates debt rounded up and growing with time', () => {
    const now = repayAllAssetsAt(st, 1_000n);
    expect(now).toBe(30_000n); // 3e10 * (1e9 + 1) / (1e15 + 1e6), exact
    expect(repayAllAssetsAt({ ...st, borrowShares: st.borrowShares + 1n }, 1_000n)).toBe(30_001n); // rounded up
    expect(repayAllAssetsAt(st, 1_000n + 365n * 86_400n)).toBeGreaterThan(now);
    expect(repayAllAssetsAt({ ...st, borrowShares: 0n }, 9_999n)).toBe(0n);
  });

  it('approval covers one hour of interest plus 0.5 %', () => {
    const ahead = repayAllAssetsAt(st, 1_000n + REPAY_APPROVAL_HORIZON_SEC);
    expect(repayApproval(st, 1_000n)).toBe(ahead + (ahead * 50n + 9_999n) / 10_000n);
    expect(repayApproval({ ...st, borrowShares: 0n }, 1_000n)).toBe(0n);
  });

  it('approves USDG, repays all shares and withdraws all collateral for the user', () => {
    const calls = encodeRepayWithdrawCalls({ registry: reg, market: m, user: USER, state: st, approval: 40_000n, allowance: 0n });
    expect(calls.map((c) => c.to)).toEqual([reg.loanToken, reg.morpho, reg.morpho]);
    expect(decodeFunctionData({ abi: erc20ApproveAbi, data: calls[0]!.data }).args).toEqual([reg.morpho, 40_000n]);
    const r = decodeFunctionData({ abi: morphoBlueAbi, data: calls[1]!.data });
    expect(r.functionName).toBe('repay');
    expect(r.args).toEqual([marketParamsOf(reg, m), 0n, st.borrowShares, USER, '0x']);
    const w = decodeFunctionData({ abi: morphoBlueAbi, data: calls[2]!.data });
    expect(w.functionName).toBe('withdrawCollateral');
    expect(w.args).toEqual([marketParamsOf(reg, m), st.collateral, USER, USER]);
    expect(calls.every((c) => c.value === 0n)).toBe(true);
  });

  it('skips the approval when the allowance covers it, and skips empty steps', () => {
    expect(encodeRepayWithdrawCalls({ registry: reg, market: m, user: USER, state: st, approval: 40_000n, allowance: 40_000n }).map((c) => c.to)).toEqual([reg.morpho, reg.morpho]);
    const onlyWithdraw = encodeRepayWithdrawCalls({ registry: reg, market: m, user: USER, state: { ...st, borrowShares: 0n }, approval: 0n, allowance: 0n });
    expect(onlyWithdraw.map((c) => decodeFunctionData({ abi: morphoBlueAbi, data: c.data }).functionName)).toEqual(['withdrawCollateral']);
    expect(encodeRepayWithdrawCalls({ registry: reg, market: m, user: USER, state: { ...st, collateral: 0n }, approval: 40_000n, allowance: 0n })).toHaveLength(2);
  });
});
