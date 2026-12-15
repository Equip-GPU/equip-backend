/**
 * Deferred lending interfaces (subphase 2.15, ARCHITECTURE.md §6.12, ADR-46). Live credit is excluded
 * from the initial testnet (OQ-56) and stays in product scope. Nothing here borrows, repays, grants
 * Morpho authorization or calls Stockade. No market IDs, oracle addresses or ANT collateral availability
 * are asserted. Core marketplace startup never depends on this package being enabled.
 */
import { BPS, mulDiv } from '@equip-gpu/shared';

export type CreditProtocol = 'morpho' | 'stockade';

export interface BorrowingCapacity { protocol: CreditProtocol; marketId: `0x${string}`; capacityUsd6: bigint; observedAt: Date; observedBlock: bigint }
export interface DebtPosition {
  protocol: CreditProtocol; marketId: `0x${string}`; collateralAssets: bigint; debtAssetsUsd6: bigint; observedAt: Date;
  healthFactor1e18?: bigint | null; lltvWad?: bigint; collateralValueUsd6?: bigint;
}
export interface HealthFactorView { value1e18: bigint | null; liquidationThreshold1e18: bigint }
export interface RepaymentPlan { kind: 'wallet' | 'repay'; amountUsd6: bigint }

export type CreditResult<T> = { ok: true; value: T } | { ok: false; code: 'CREDIT_UNAVAILABLE' | 'ORACLE_STALE'; reason: string };

/** Planned adapter interface (Stockade path, FR-CRD-11). Read-only in Phase 2. */
export interface ICreditAdapter {
  readonly protocol: CreditProtocol;
  readonly enabled: boolean;
  getBorrowingCapacity(user: `0x${string}`): Promise<CreditResult<BorrowingCapacity[]>>;
  getPositions(user: `0x${string}`): Promise<CreditResult<DebtPosition[]>>;
}

/** Disabled adapter used whenever CREDIT_ENABLED=false (initial testnet: disabled preview, FR-CRD-12). */
export class DisabledCreditAdapter implements ICreditAdapter {
  readonly enabled = false;
  constructor(readonly protocol: CreditProtocol = 'morpho') {}
  async getBorrowingCapacity(): Promise<CreditResult<BorrowingCapacity[]>> { return { ok: false, code: 'CREDIT_UNAVAILABLE', reason: 'Credit is a disabled preview on the initial testnet' }; }
  async getPositions(): Promise<CreditResult<DebtPosition[]>> { return { ok: false, code: 'CREDIT_UNAVAILABLE', reason: 'Credit is a disabled preview on the initial testnet' }; }
}

const WAD = 10n ** 18n;

/**
 * Morpho Blue health factor: collateral × oraclePrice / ORACLE_PRICE_SCALE × LLTV / borrowAssets,
 * all in WAD (ARCHITECTURE.md §6.12). Cross-checked against fork tests in the credit milestone.
 * `oraclePrice` uses Morpho's 1e36 scale. Returns null when there is no debt.
 */
export function morphoHealthFactor(args: { collateralAssets: bigint; oraclePrice: bigint; lltvWad: bigint; borrowAssets: bigint }): bigint | null {
  if (args.borrowAssets === 0n) return null;
  const ORACLE_PRICE_SCALE = 10n ** 36n;
  const collateralValue = mulDiv(args.collateralAssets, args.oraclePrice, ORACLE_PRICE_SCALE);
  const maxBorrow = mulDiv(collateralValue, args.lltvWad, WAD);
  return mulDiv(maxBorrow, WAD, args.borrowAssets);
}

/** Available borrowing capacity at a target LTV (bps), never negative. */
export function availableCapacity(collateralValueUsd6: bigint, debtUsd6: bigint, maxLtvBps: number): bigint {
  const max = mulDiv(collateralValueUsd6, BigInt(maxLtvBps), BPS);
  return max > debtUsd6 ? max - debtUsd6 : 0n;
}

/**
 * EIP-5792 capability detection for the proposed Morpho direct-borrow path (ADR-46): atomic batching is
 * used only when wallet_getCapabilities reports `atomic.status` = supported | ready for the chain.
 */
export function supportsAtomicBatch(capabilities: unknown, chainIdHex: string): boolean {
  if (typeof capabilities !== 'object' || capabilities === null) return false;
  const chain = (capabilities as Record<string, unknown>)[chainIdHex];
  if (typeof chain !== 'object' || chain === null) return false;
  const atomic = (chain as Record<string, unknown>).atomic;
  if (typeof atomic !== 'object' || atomic === null) return false;
  const status = (atomic as Record<string, unknown>).status;
  return status === 'supported' || status === 'ready';
}

export * from './mock/credit.mock';
export * from './morpho';
