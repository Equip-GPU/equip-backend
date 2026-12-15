/**
 * Morpho Blue direct user borrow (OQ-02 and OQ-57, decided 2026-12-05). EQUIP never holds authorization over user
 * collateral or debt: every borrow, repay and withdrawal is a transaction the user signs to Morpho, with the user as
 * `onBehalf` and `receiver`. This module only:
 * - pins a whitelist of markets (per market ID with every parameter; `markets/<chainId>.json`);
 * - reads capacity and positions on-chain (no Morpho API: it is deprecated, M-F-03);
 * - plans and encodes the user's own transactions (exact collateral approval, supplyCollateral, borrow).
 * Checkout with borrowed USDG then uses the normal USDG path. Enabling the checkout method needs approval (NC-25, CF-29).
 */
import { readFileSync } from 'node:fs';
import { encodeFunctionData, getAddress, parseAbi, type Address, type Hex } from 'viem';
import { BPS, mulDiv, mulDivUp } from '@equip-gpu/shared';
import type { BorrowingCapacity, CreditResult, DebtPosition, ICreditAdapter } from './index';
import { encodeBorrowCalls, erc20ApproveAbi, marketParamsOf, morphoBlueAbi, morphoIrmAbi, parseMorphoMarkets, type MarketParams, type MorphoMarket, type MorphoMarketRegistry, type WalletCall } from './calls';

export * from './calls';

const WAD = 10n ** 18n;
const ORACLE_PRICE_SCALE = 10n ** 36n;
const VIRTUAL_SHARES = 10n ** 6n;
const VIRTUAL_ASSETS = 1n;
const SECONDS_PER_YEAR = 365n * 24n * 3600n;

export const morphoOracleAbi = parseAbi(['function price() view returns (uint256)']);
export function loadMorphoMarkets(path: string): MorphoMarketRegistry {
  return parseMorphoMarkets(JSON.parse(readFileSync(path, 'utf8')));
}

/** Minimal read client (a viem PublicClient satisfies it). */
export interface ContractReader {
  readContract(args: { address: Address; abi: readonly unknown[]; functionName: string; args?: readonly unknown[] }): Promise<unknown>;
  getBlock?(): Promise<{ number: bigint | null; timestamp: bigint }>;
}

export interface MarketSnapshot {
  market: MorphoMarket;
  params: MarketParams;
  oraclePrice: bigint;
  totalSupplyAssets: bigint;
  totalBorrowAssets: bigint;
  totalBorrowShares: bigint;
  liquidity: bigint;
  borrowRatePerSecondWad: bigint;
}

/** Borrow shares to assets, rounded up (Morpho SharesMathLib.toAssetsUp). */
export function toAssetsUp(shares: bigint, totalAssets: bigint, totalShares: bigint): bigint {
  return mulDivUp(shares, totalAssets + VIRTUAL_ASSETS, totalShares + VIRTUAL_SHARES);
}

/** Collateral value in loan-token units (USDG 6 dp) at the market oracle price (1e36 scale). */
export function collateralValue(collateral: bigint, oraclePrice: bigint): bigint {
  return mulDiv(collateral, oraclePrice, ORACLE_PRICE_SCALE);
}

/**
 * Borrow capacity at EQUIP's conservative target: targetLtvBps is a fraction of LLTV (7000 = 70 % of LLTV, so a 77 %
 * market lends up to 53.9 %). Stock feeds do not move while markets are closed, so an open gap can liquidate at once;
 * the margin below LLTV is the user's buffer. Capped by available market liquidity. Never negative.
 */
export function borrowCapacity(args: { collateral: bigint; oraclePrice: bigint; lltv: bigint; debt: bigint; targetLtvBps: number; liquidity: bigint }): bigint {
  const maxDebt = mulDiv(mulDiv(collateralValue(args.collateral, args.oraclePrice), args.lltv, WAD), BigInt(args.targetLtvBps), BPS);
  const room = maxDebt > args.debt ? maxDebt - args.debt : 0n;
  return room < args.liquidity ? room : args.liquidity;
}

/** Health factor (WAD) = collateral value × LLTV ÷ debt; null without debt. Below 1e18 the position is liquidatable. */
export function healthFactor(collateral: bigint, oraclePrice: bigint, lltv: bigint, debt: bigint): bigint | null {
  if (debt === 0n) return null;
  return mulDiv(mulDiv(collateralValue(collateral, oraclePrice), lltv, WAD), WAD, debt);
}

/** Annual borrow rate in bps from the IRM per-second WAD rate (simple, for display). */
export function borrowAprBps(ratePerSecondWad: bigint): bigint {
  return mulDiv(ratePerSecondWad * SECONDS_PER_YEAR, BPS, WAD);
}

export interface MarketView {
  snapshot: MarketSnapshot;
  position: { collateral: bigint; debt: bigint };
  walletCollateral: bigint;
  capacityUsd6: bigint;
  healthFactor: bigint | null;
  borrowAprBps: bigint;
}

export interface MorphoAdapterOptions {
  reader: ContractReader;
  registry: MorphoMarketRegistry;
  /** Fraction of LLTV EQUIP shows as capacity, in bps. Default 7000. */
  targetLtvBps?: number;
  now?: () => Date;
}

/**
 * Read-only Morpho adapter. Verifies every pinned market on-chain before its first use (fail closed: a market whose
 * on-chain parameters differ, or whose oracle reverts, is left out). Credit capacity counts collateral already in the
 * market plus the same token still in the wallet, assigning the wallet balance to only one market per token (the one
 * with the largest capacity), so nothing is counted twice.
 */
export class MorphoCreditAdapter implements ICreditAdapter {
  readonly protocol = 'morpho' as const;
  readonly enabled = true;
  private verified = new Map<Hex, boolean>();
  private readonly targetLtvBps: number;

  constructor(private readonly opts: MorphoAdapterOptions) {
    this.targetLtvBps = opts.targetLtvBps ?? 7000;
    if (this.targetLtvBps <= 0 || this.targetLtvBps > 9000) throw new Error('targetLtvBps must be in (0, 9000]');
  }

  private read<T>(address: Address, abi: readonly unknown[], functionName: string, args: readonly unknown[] = []): Promise<T> {
    return this.opts.reader.readContract({ address, abi, functionName, args }) as Promise<T>;
  }

  private async verify(m: MorphoMarket): Promise<boolean> {
    const cached = this.verified.get(m.id);
    if (cached !== undefined) return cached;
    const reg = this.opts.registry;
    const [loan, coll, oracle, irm, lltv] = await this.read<readonly [Address, Address, Address, Address, bigint]>(reg.morpho, morphoBlueAbi, 'idToMarketParams', [m.id]);
    const ok = getAddress(loan) === reg.loanToken && getAddress(coll) === m.collateralToken && getAddress(oracle) === m.oracle && getAddress(irm) === m.irm && lltv === m.lltv;
    this.verified.set(m.id, ok);
    return ok;
  }

  /** Current market state; null when the market is not verified or its oracle reverts (for example a stale quote). */
  async snapshot(m: MorphoMarket): Promise<MarketSnapshot | null> {
    if (!(await this.verify(m))) return null;
    const reg = this.opts.registry;
    const params = marketParamsOf(reg, m);
    // The oracle price and the market state are independent reads; run them together.
    const [oraclePrice, mk] = await Promise.all([
      this.read<bigint>(m.oracle, morphoOracleAbi, 'price').catch(() => null),
      this.read<readonly [bigint, bigint, bigint, bigint, bigint, bigint]>(reg.morpho, morphoBlueAbi, 'market', [m.id]),
    ]);
    if (oraclePrice === null || oraclePrice <= 0n) return null;
    const [totalSupplyAssets, totalSupplyShares, totalBorrowAssets, totalBorrowShares, lastUpdate, fee] = mk;
    const rate = await this.read<bigint>(m.irm, morphoIrmAbi, 'borrowRateView', [params, { totalSupplyAssets, totalSupplyShares, totalBorrowAssets, totalBorrowShares, lastUpdate, fee }]).catch(() => 0n);
    const liquidity = totalSupplyAssets > totalBorrowAssets ? totalSupplyAssets - totalBorrowAssets : 0n;
    return { market: m, params, oraclePrice, totalSupplyAssets, totalBorrowAssets, totalBorrowShares, liquidity, borrowRatePerSecondWad: rate };
  }

  async positionOf(s: MarketSnapshot, user: Address): Promise<{ collateral: bigint; debt: bigint }> {
    const [, borrowShares, collateral] = await this.read<readonly [bigint, bigint, bigint]>(this.opts.registry.morpho, morphoBlueAbi, 'position', [s.market.id, user]);
    return { collateral, debt: toAssetsUp(borrowShares, s.totalBorrowAssets, s.totalBorrowShares) };
  }

  private async observedBlock(): Promise<bigint> {
    try { return (await this.opts.reader.getBlock?.())?.number ?? 0n; } catch { return 0n; }
  }

  async getBorrowingCapacity(user: Address): Promise<CreditResult<BorrowingCapacity[]>> {
    try {
      const observedAt = this.opts.now?.() ?? new Date();
      const observedBlock = await this.observedBlock();
      const rows = await this.readMarkets(user);
      if (!rows.length) return { ok: false, code: 'CREDIT_UNAVAILABLE', reason: 'No whitelisted lending market is readable right now' };
      const cap = (r: (typeof rows)[number], withWallet: boolean) => borrowCapacity({ collateral: r.pos.collateral + (withWallet ? r.wallet : 0n), oraclePrice: r.s.oraclePrice, lltv: r.s.market.lltv, debt: r.pos.debt, targetLtvBps: this.targetLtvBps, liquidity: r.s.liquidity });
      // One market per collateral token receives the wallet balance: the one where it adds the most capacity.
      const best = new Map<Address, Hex>();
      for (const r of rows) {
        const t = r.s.market.collateralToken;
        const cur = best.get(t);
        const gain = cap(r, true) - cap(r, false);
        const curRow = cur ? rows.find((x) => x.s.market.id === cur)! : null;
        if (!curRow || gain > cap(curRow, true) - cap(curRow, false)) best.set(t, r.s.market.id);
      }
      const value = rows
        .map((r) => ({ protocol: 'morpho' as const, marketId: r.s.market.id, capacityUsd6: cap(r, best.get(r.s.market.collateralToken) === r.s.market.id), observedAt, observedBlock }))
        .filter((c) => c.capacityUsd6 > 0n);
      return { ok: true, value };
    } catch (e) {
      return { ok: false, code: 'CREDIT_UNAVAILABLE', reason: `Lending market read failed: ${e instanceof Error ? e.message.slice(0, 120) : 'unknown'}` };
    }
  }

  /**
   * Snapshot and user position of every pinned market plus the wallet balance of each collateral token, in registry
   * order. Markets and tokens are read in parallel: one sequential pass over eight markets took about 40 RPC round
   * trips (14 to 17 s measured on 2026-12-10), which left the credit option of the checkout on "Checking".
   */
  private async readMarkets(user: Address): Promise<Array<{ s: MarketSnapshot; pos: { collateral: bigint; debt: bigint }; wallet: bigint }>> {
    const markets = this.opts.registry.markets;
    const tokens = Array.from(new Set(markets.map((m) => m.collateralToken)));
    const [rows, balances] = await Promise.all([
      Promise.all(markets.map(async (m) => {
        const s = await this.snapshot(m);
        return s ? { s, pos: await this.positionOf(s, user) } : null;
      })),
      Promise.all(tokens.map((t) => this.walletBalance(t, user))),
    ]);
    const wallet = new Map(tokens.map((t, i) => [t, balances[i] ?? 0n]));
    return rows.flatMap((r) => (r ? [{ ...r, wallet: wallet.get(r.s.market.collateralToken) ?? 0n }] : []));
  }

  get registry(): MorphoMarketRegistry { return this.opts.registry; }
  get targetLtv(): number { return this.targetLtvBps; }

  /** Wallet balance of a collateral token (what the user could still deposit). */
  walletBalance(token: Address, user: Address): Promise<bigint> {
    return this.read<bigint>(token, erc20ApproveAbi, 'balanceOf', [user]);
  }

  /**
   * Per-market view for the credit checkout: snapshot, the user's position, wallet balance of the collateral token,
   * capacity if the whole wallet balance were added (per market, so two markets of one token both show it), health
   * factor and borrow APR. Unverified or unreadable markets are left out.
   */
  async marketViews(user: Address): Promise<CreditResult<MarketView[]>> {
    try {
      const out: MarketView[] = (await this.readMarkets(user)).map(({ s, pos: position, wallet: walletCollateral }) => ({
        snapshot: s, position, walletCollateral,
        capacityUsd6: borrowCapacity({ collateral: position.collateral + walletCollateral, oraclePrice: s.oraclePrice, lltv: s.market.lltv, debt: position.debt, targetLtvBps: this.targetLtvBps, liquidity: s.liquidity }),
        healthFactor: healthFactor(position.collateral, s.oraclePrice, s.market.lltv, position.debt),
        borrowAprBps: borrowAprBps(s.borrowRatePerSecondWad),
      }));
      if (!out.length) return { ok: false, code: 'CREDIT_UNAVAILABLE', reason: 'No whitelisted lending market is readable right now' };
      return { ok: true, value: out };
    } catch (e) {
      return { ok: false, code: 'CREDIT_UNAVAILABLE', reason: `Lending market read failed: ${e instanceof Error ? e.message.slice(0, 120) : 'unknown'}` };
    }
  }

  async getPositions(user: Address): Promise<CreditResult<DebtPosition[]>> {
    try {
      const observedAt = this.opts.now?.() ?? new Date();
      const out: DebtPosition[] = [];
      // Markets in parallel, kept in registry order.
      const rows = await Promise.all(this.opts.registry.markets.map(async (m) => {
        const s = await this.snapshot(m);
        return s ? { m, s, p: await this.positionOf(s, user) } : null;
      }));
      for (const r of rows) {
        if (!r) continue;
        const { m, s, p } = r;
        if (p.collateral === 0n && p.debt === 0n) continue;
        out.push({ protocol: 'morpho', marketId: m.id, collateralAssets: p.collateral, debtAssetsUsd6: p.debt, observedAt, healthFactor1e18: healthFactor(p.collateral, s.oraclePrice, m.lltv, p.debt), lltvWad: m.lltv, collateralValueUsd6: collateralValue(p.collateral, s.oraclePrice) });
      }
      return { ok: true, value: out };
    } catch (e) {
      return { ok: false, code: 'CREDIT_UNAVAILABLE', reason: `Lending position read failed: ${e instanceof Error ? e.message.slice(0, 120) : 'unknown'}` };
    }
  }
}

export type BorrowPlan =
  | { ok: true; calls: WalletCall[]; healthFactorAfter: bigint; debtAfter: bigint; collateralAfter: bigint; atomicRequired: false }
  | { ok: false; code: 'INVALID_AMOUNT' | 'INSUFFICIENT_LIQUIDITY' | 'ABOVE_TARGET_LTV' | 'INSUFFICIENT_COLLATERAL_BALANCE'; reason: string };

/**
 * Plans the user's own borrow: optional exact approval of the collateral to Morpho, supplyCollateral with the user as
 * `onBehalf`, then borrow with the user as `onBehalf` and `receiver`. Refuses amounts above EQUIP's target LTV (not just
 * the LLTV) or above market liquidity. The checkout that follows is the normal USDG path, a separate step: when the
 * wallet cannot batch atomically (EIP-5792), the debt stays if checkout fails, and the UI must say so (NC-25).
 */
export function planDirectBorrow(args: {
  registry: MorphoMarketRegistry; snapshot: MarketSnapshot; user: Address; position: { collateral: bigint; debt: bigint };
  walletCollateral: bigint; addCollateral: bigint; borrowUsdg: bigint; targetLtvBps?: number;
}): BorrowPlan {
  const { registry, snapshot: s, user } = args;
  const target = args.targetLtvBps ?? 7000;
  if (args.borrowUsdg <= 0n || args.addCollateral < 0n) return { ok: false, code: 'INVALID_AMOUNT', reason: 'Borrow amount must be positive' };
  if (args.addCollateral > args.walletCollateral) return { ok: false, code: 'INSUFFICIENT_COLLATERAL_BALANCE', reason: `Wallet holds less ${s.market.symbol} than the collateral to add` };
  if (args.borrowUsdg > s.liquidity) return { ok: false, code: 'INSUFFICIENT_LIQUIDITY', reason: 'The lending market does not have enough USDG available' };
  const collateralAfter = args.position.collateral + args.addCollateral;
  const room = borrowCapacity({ collateral: collateralAfter, oraclePrice: s.oraclePrice, lltv: s.market.lltv, debt: args.position.debt, targetLtvBps: target, liquidity: s.liquidity });
  if (args.borrowUsdg > room) return { ok: false, code: 'ABOVE_TARGET_LTV', reason: 'Borrow amount is above the safe borrowing limit for this collateral' };
  const debtAfter = args.position.debt + args.borrowUsdg;
  const calls = encodeBorrowCalls({ registry, market: s.market, user, addCollateral: args.addCollateral, borrowUsdg: args.borrowUsdg });
  return { ok: true, calls, healthFactorAfter: healthFactor(collateralAfter, s.oraclePrice, s.market.lltv, debtAfter)!, debtAfter, collateralAfter, atomicRequired: false };
}

/** Encodes a repayment of `assets` USDG (after the user approves USDG to Morpho). Full repayment should use shares. */
export function encodeRepay(registry: MorphoMarketRegistry, s: MarketSnapshot, user: Address, amount: { assets: bigint } | { shares: bigint }): WalletCall {
  const [assets, shares] = 'assets' in amount ? [amount.assets, 0n] : [0n, amount.shares];
  return { to: registry.morpho, data: encodeFunctionData({ abi: morphoBlueAbi, functionName: 'repay', args: [s.params, assets, shares, user, '0x'] }), value: 0n, label: 'Repay USDG debt' };
}
