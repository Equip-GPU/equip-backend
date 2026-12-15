/**
 * Browser-safe part of the Morpho direct borrow (no `node:fs`): the pinned market whitelist schema, market IDs, the
 * user's own borrow calls and their validation. The web app imports this module (`@equip-gpu/credit/calls`) and the pinned
 * list (`@equip-gpu/credit/markets/<chainId>.json`), re-encodes the borrow calls locally and refuses any wallet request whose
 * target or calldata differs from that encoding (NC-25, CLAUDE.md §9). The API plans the same calls with the same
 * function, so an honest plan matches byte for byte.
 */
import { encodeAbiParameters, encodeFunctionData, getAddress, keccak256, parseAbi, type Address, type Hex } from 'viem';
import { z } from 'zod';

const WAD = 10n ** 18n;

export const morphoBlueAbi = parseAbi([
  'struct MarketParams { address loanToken; address collateralToken; address oracle; address irm; uint256 lltv; }',
  'function idToMarketParams(bytes32 id) view returns (address loanToken, address collateralToken, address oracle, address irm, uint256 lltv)',
  'function market(bytes32 id) view returns (uint128 totalSupplyAssets, uint128 totalSupplyShares, uint128 totalBorrowAssets, uint128 totalBorrowShares, uint128 lastUpdate, uint128 fee)',
  'function position(bytes32 id, address user) view returns (uint256 supplyShares, uint128 borrowShares, uint128 collateral)',
  'function supplyCollateral(MarketParams marketParams, uint256 assets, address onBehalf, bytes data)',
  'function borrow(MarketParams marketParams, uint256 assets, uint256 shares, address onBehalf, address receiver) returns (uint256, uint256)',
  'function repay(MarketParams marketParams, uint256 assets, uint256 shares, address onBehalf, bytes data) returns (uint256, uint256)',
  'function withdrawCollateral(MarketParams marketParams, uint256 assets, address onBehalf, address receiver)',
]);
export const erc20ApproveAbi = parseAbi(['function balanceOf(address) view returns (uint256)', 'function approve(address spender, uint256 amount) returns (bool)']);
export const morphoIrmAbi = parseAbi([
  'struct MarketParams { address loanToken; address collateralToken; address oracle; address irm; uint256 lltv; }',
  'struct Market { uint128 totalSupplyAssets; uint128 totalSupplyShares; uint128 totalBorrowAssets; uint128 totalBorrowShares; uint128 lastUpdate; uint128 fee; }',
  'function borrowRateView(MarketParams marketParams, Market market) view returns (uint256)',
]);

const addr = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform((a) => getAddress(a));
export const MarketSchema = z.object({
  id: z.string().regex(/^0x[0-9a-f]{64}$/).transform((v) => v as Hex),
  symbol: z.string().regex(/^[A-Z0-9.]{1,12}$/),
  collateralToken: addr,
  collateralDecimals: z.number().int().min(0).max(36),
  oracle: addr,
  irm: addr,
  lltv: z.string().regex(/^[0-9]{1,19}$/).transform((v) => BigInt(v)),
});
export const RegistrySchema = z.object({ chainId: z.number().int().positive(), morpho: addr, loanToken: addr, markets: z.array(MarketSchema).min(1) });

export type MorphoMarket = z.infer<typeof MarketSchema>;
export type MorphoMarketRegistry = z.infer<typeof RegistrySchema>;
export interface MarketParams { loanToken: Address; collateralToken: Address; oracle: Address; irm: Address; lltv: bigint }

export function marketParamsOf(reg: MorphoMarketRegistry, m: MorphoMarket): MarketParams {
  return { loanToken: reg.loanToken, collateralToken: m.collateralToken, oracle: m.oracle, irm: m.irm, lltv: m.lltv };
}

/** Morpho market ID = keccak256(abi.encode(MarketParams)). */
export function marketId(p: MarketParams): Hex {
  return keccak256(encodeAbiParameters(
    [{ type: 'address' }, { type: 'address' }, { type: 'address' }, { type: 'address' }, { type: 'uint256' }],
    [p.loanToken, p.collateralToken, p.oracle, p.irm, p.lltv],
  ));
}

/** Parses the whitelist; every pinned ID must equal the hash of its own parameters, IDs are unique, LLTV is in (0, 1). */
export function parseMorphoMarkets(raw: unknown): MorphoMarketRegistry {
  const reg = RegistrySchema.parse(raw);
  const seen = new Set<string>();
  for (const m of reg.markets) {
    if (seen.has(m.id)) throw new Error(`duplicate Morpho market ${m.id}`);
    seen.add(m.id);
    if (m.lltv <= 0n || m.lltv >= WAD) throw new Error(`Morpho market ${m.id} has an invalid LLTV`);
    if (marketId(marketParamsOf(reg, m)) !== m.id) throw new Error(`Morpho market ${m.id} does not match its pinned parameters`);
  }
  return reg;
}

export interface WalletCall { to: Address; data: Hex; value: 0n; label: string }

/**
 * The user's own borrow, in order: exact approval of the collateral to Morpho and supplyCollateral (only when collateral
 * is added), then borrow with the user as `onBehalf` and `receiver`. No other call, no native value, no callback data.
 */
export function encodeBorrowCalls(args: { registry: MorphoMarketRegistry; market: MorphoMarket; user: Address; addCollateral: bigint; borrowUsdg: bigint }): WalletCall[] {
  const { registry, market: m } = args;
  const user = getAddress(args.user);
  const params = marketParamsOf(registry, m);
  const calls: WalletCall[] = [];
  if (args.addCollateral > 0n) {
    calls.push({ to: m.collateralToken, data: encodeFunctionData({ abi: erc20ApproveAbi, functionName: 'approve', args: [registry.morpho, args.addCollateral] }), value: 0n, label: `Approve ${m.symbol} for the lending market (exact amount)` });
    calls.push({ to: registry.morpho, data: encodeFunctionData({ abi: morphoBlueAbi, functionName: 'supplyCollateral', args: [params, args.addCollateral, user, '0x'] }), value: 0n, label: `Deposit ${m.symbol} as collateral` });
  }
  calls.push({ to: registry.morpho, data: encodeFunctionData({ abi: morphoBlueAbi, functionName: 'borrow', args: [params, args.borrowUsdg, 0n, user, user] }), value: 0n, label: 'Borrow USDG to your wallet' });
  return calls;
}

export interface CallLike { to: string; data: string; value: string | bigint }

/**
 * Validates wallet calls received from the API against the pinned whitelist: the market must be pinned, amounts
 * positive, and every call must equal the local encoding exactly (target, calldata, zero value, count and order).
 * Returns the locally encoded calls, which are the only ones the caller may send. Throws on any mismatch.
 */
export function validateBorrowCalls(args: {
  registry: MorphoMarketRegistry; chainId: number; marketId: string; user: Address; addCollateral: bigint; borrowUsdg: bigint; calls: readonly CallLike[];
}): WalletCall[] {
  const { registry } = args;
  if (args.chainId !== registry.chainId) throw new Error(`The lending market list is for chain ${registry.chainId}, not ${args.chainId}.`);
  const market = registry.markets.find((m) => m.id === args.marketId.toLowerCase());
  if (!market) throw new Error('Refusing to borrow: the market is not on the reviewed whitelist.');
  if (args.borrowUsdg <= 0n || args.addCollateral < 0n) throw new Error('Refusing to borrow: invalid amounts.');
  const expected = encodeBorrowCalls({ registry, market, user: args.user, addCollateral: args.addCollateral, borrowUsdg: args.borrowUsdg });
  if (args.calls.length !== expected.length) throw new Error(`Refusing to borrow: expected ${expected.length} wallet calls, received ${args.calls.length}.`);
  expected.forEach((e, i) => {
    const c = args.calls[i]!;
    if (!/^0x[0-9a-fA-F]{40}$/.test(c.to) || getAddress(c.to) !== e.to) throw new Error(`Refusing to borrow: call ${i + 1} targets an unexpected contract.`);
    if (c.data.toLowerCase() !== e.data.toLowerCase()) throw new Error(`Refusing to borrow: call ${i + 1} does not match the reviewed borrow.`);
    if (BigInt(c.value) !== 0n) throw new Error(`Refusing to borrow: call ${i + 1} sends native value.`);
  });
  return expected;
}

// ---------------------------------------------------------------------------------------------
// Repay and withdraw (NC-21, approved 2026-12-10). Full repayment uses borrow shares, so no debt dust is left and
// all collateral can be withdrawn. The USDG amount a share repayment takes is only known when the call is mined
// (interest accrues every second), so the approval covers the debt expected one hour ahead plus 0.5 %.
// ---------------------------------------------------------------------------------------------

const VIRTUAL_SHARES = 10n ** 6n;
const VIRTUAL_ASSETS = 1n;
/** Seconds of interest the repay approval covers beyond the read, and the extra margin on top (bps). */
export const REPAY_APPROVAL_HORIZON_SEC = 3600n;
export const REPAY_APPROVAL_MARGIN_BPS = 50n;

export interface RepayState {
  borrowShares: bigint; collateral: bigint;
  totalBorrowAssets: bigint; totalBorrowShares: bigint; lastUpdate: bigint; borrowRatePerSecondWad: bigint;
}

const divUp = (a: bigint, b: bigint): bigint => (a === 0n ? 0n : (a - 1n) / b + 1n);

/**
 * USDG (base units) that repaying all `borrowShares` takes at `atSec`: market interest since `lastUpdate` accrued
 * with Morpho's three-term Taylor expansion of e^(rt) - 1, then shares to assets rounded up (SharesMathLib).
 * Ignores the protocol fee, which only mints supply shares and does not change borrow assets.
 */
export function repayAllAssetsAt(s: RepayState, atSec: bigint): bigint {
  if (s.borrowShares === 0n) return 0n;
  const dt = atSec > s.lastUpdate ? atSec - s.lastUpdate : 0n;
  const x = s.borrowRatePerSecondWad * dt;
  const second = (x * x) / (2n * WAD);
  const third = (second * x) / (3n * WAD);
  const growth = x + second + third;
  const totalAssets = s.totalBorrowAssets + (s.totalBorrowAssets * growth) / WAD;
  return divUp(s.borrowShares * (totalAssets + VIRTUAL_ASSETS), s.totalBorrowShares + VIRTUAL_SHARES);
}

/** The exact USDG approval requested for a full repayment read at `nowSec`: debt one hour ahead plus 0.5 %, rounded up. */
export function repayApproval(s: RepayState, nowSec: bigint): bigint {
  const ahead = repayAllAssetsAt(s, nowSec + REPAY_APPROVAL_HORIZON_SEC);
  return ahead === 0n ? 0n : ahead + divUp(ahead * REPAY_APPROVAL_MARGIN_BPS, 10_000n);
}

/**
 * The user's own full exit from one pinned market, in order: exact USDG approval to Morpho (skipped when the current
 * allowance already covers it), repay all borrow shares, withdraw all collateral to the user. Every call names the
 * user as `onBehalf` and `receiver`; no callback data, no native value. Steps with nothing to do are left out.
 */
export function encodeRepayWithdrawCalls(args: {
  registry: MorphoMarketRegistry; market: MorphoMarket; user: Address; state: RepayState; approval: bigint; allowance: bigint;
}): WalletCall[] {
  const { registry, market: m, state: s } = args;
  const user = getAddress(args.user);
  const params = marketParamsOf(registry, m);
  const calls: WalletCall[] = [];
  if (s.borrowShares > 0n) {
    if (args.allowance < args.approval) {
      calls.push({ to: registry.loanToken, data: encodeFunctionData({ abi: erc20ApproveAbi, functionName: 'approve', args: [registry.morpho, args.approval] }), value: 0n, label: 'Approve USDG for the repayment (exact amount)' });
    }
    calls.push({ to: registry.morpho, data: encodeFunctionData({ abi: morphoBlueAbi, functionName: 'repay', args: [params, 0n, s.borrowShares, user, '0x'] }), value: 0n, label: 'Repay the whole USDG debt' });
  }
  if (s.collateral > 0n) {
    calls.push({ to: registry.morpho, data: encodeFunctionData({ abi: morphoBlueAbi, functionName: 'withdrawCollateral', args: [params, s.collateral, user, user] }), value: 0n, label: `Withdraw all ${m.symbol} to your wallet` });
  }
  return calls;
}
