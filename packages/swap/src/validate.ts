/**
 * Swap quote validation before anything reaches a wallet (CLAUDE.md §9, ARCHITECTURE.md §10.5).
 * Returns every violation; an empty list means the quote passes the backend checks.
 */
import { BPS, mulDiv } from '@equip-gpu/shared';
import type { FirmSwapQuote } from './types';

/** AllowanceHolder entry point `exec(address,address,uint256,address,bytes)`; verify per chain in Phase 3.10. */
export const ALLOWANCE_HOLDER_EXEC_SELECTOR = '0x2213bc0b';

export interface SwapExpectations {
  chainId: number;
  sellToken: `0x${string}`;
  buyToken: `0x${string}`;
  minUsdgOut: bigint;
  /** Allowlisted AllowanceHolder (target and spender). */
  allowanceHolder: `0x${string}`;
  allowedSelectors: string[];
  maxQuoteAgeMs: number;
  now: Date;
  /** Optional oracle valuation of the sell amount in USDG base units (for price impact). */
  oracleValueUsd6?: bigint;
  maxPriceImpactBps?: number;
}

export type SwapViolation =
  | 'CHAIN_MISMATCH' | 'SELL_TOKEN_MISMATCH' | 'BUY_TOKEN_MISMATCH' | 'TARGET_NOT_ALLOWLISTED' | 'SPENDER_NOT_ALLOWLISTED'
  | 'SELECTOR_NOT_ALLOWED' | 'NONZERO_VALUE' | 'MIN_OUTPUT_TOO_LOW' | 'QUOTE_STALE' | 'PRICE_IMPACT_TOO_HIGH' | 'PRICE_IMPACT_UNVERIFIABLE'
  | 'ZERO_SELL_AMOUNT';

const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function priceImpactBps(oracleValueUsd6: bigint, buyAmount: bigint): number {
  if (oracleValueUsd6 <= 0n) return Number.POSITIVE_INFINITY;
  if (buyAmount >= oracleValueUsd6) return 0;
  return Number(mulDiv(oracleValueUsd6 - buyAmount, BPS, oracleValueUsd6));
}

export function validateSwapQuote(q: FirmSwapQuote, e: SwapExpectations): SwapViolation[] {
  const v: SwapViolation[] = [];
  if (q.chainId !== e.chainId) v.push('CHAIN_MISMATCH');
  if (!eq(q.sellToken, e.sellToken)) v.push('SELL_TOKEN_MISMATCH');
  if (!eq(q.buyToken, e.buyToken)) v.push('BUY_TOKEN_MISMATCH');
  if (!eq(q.target, e.allowanceHolder)) v.push('TARGET_NOT_ALLOWLISTED');
  if (!eq(q.spender, e.allowanceHolder)) v.push('SPENDER_NOT_ALLOWLISTED');
  const selector = q.data.slice(0, 10).toLowerCase();
  if (!e.allowedSelectors.map((s) => s.toLowerCase()).includes(selector)) v.push('SELECTOR_NOT_ALLOWED');
  if (q.value !== 0n) v.push('NONZERO_VALUE');
  if (q.minBuyAmount < e.minUsdgOut) v.push('MIN_OUTPUT_TOO_LOW');
  if (q.sellAmount <= 0n) v.push('ZERO_SELL_AMOUNT');
  if (e.now.getTime() - q.observedAt.getTime() > e.maxQuoteAgeMs || q.observedAt.getTime() > e.now.getTime() + 5_000) v.push('QUOTE_STALE');
  if (e.maxPriceImpactBps !== undefined) {
    if (e.oracleValueUsd6 === undefined) v.push('PRICE_IMPACT_UNVERIFIABLE');
    else if (priceImpactBps(e.oracleValueUsd6, q.buyAmount) > e.maxPriceImpactBps) v.push('PRICE_IMPACT_TOO_HIGH');
  }
  return v;
}
