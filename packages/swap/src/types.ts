/**
 * Swap adapter boundary (ARCHITECTURE.md §10.5, ADR-05/ADR-47). The backend only prepares and
 * validates quotes; it never executes swaps. A firm quote is returned to the wallet only after
 * validation against allowlisted targets, tokens, recipient/taker and minimum output. On-chain
 * PayRouter checks remain the final safeguard (Phase 3).
 */

export interface FirmSwapRequest {
  chainId: number;
  sellToken: `0x${string}`;
  /** USDG on the configured chain. */
  buyToken: `0x${string}`;
  /** Required USDG output (order amount) in base units; the quote must guarantee at least this. */
  minUsdgOut: bigint;
  slippageBps: number;
  /** PayRouter (contract taker). */
  taker: `0x${string}`;
  /** Buyer EOA (required by 0x when the taker is a contract). */
  txOrigin: `0x${string}`;
}

export interface FirmSwapQuote {
  source: '0x' | 'mock';
  chainId: number;
  sellToken: `0x${string}`;
  buyToken: `0x${string}`;
  /** Exact sell amount encoded in the calldata (PayRouter maxAmountIn). */
  sellAmount: bigint;
  /** Expected spend (exact-out: 0x `estimatedNetSellAmount`); used for display and price impact. Defaults to sellAmount. */
  estimatedSellAmount?: bigint;
  buyAmount: bigint;
  minBuyAmount: bigint;
  target: `0x${string}`;
  spender: `0x${string}`;
  data: `0x${string}`;
  value: bigint;
  observedAt: Date;
}

export type SwapQuoteResult =
  | { ok: true; quote: FirmSwapQuote }
  | { ok: false; code: 'SWAP_UNAVAILABLE' | 'UPSTREAM_UNAVAILABLE' | 'TOKEN_DISABLED'; reason: string };

export interface SwapAdapter {
  readonly id: '0x' | 'mock';
  getFirmQuote(req: FirmSwapRequest): Promise<SwapQuoteResult>;
}
