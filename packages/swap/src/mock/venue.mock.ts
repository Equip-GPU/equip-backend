/**
 * TESTNET AND LOCAL ONLY. Swap adapter for the deployed MockSwapRouter (contracts/src/mocks). Quotes
 * are read on-chain from the venue's configured rate and encoded as real `swap(...)` calldata that
 * PayRouter executes atomically. These are deterministic test quotes, not market prices and not 0x
 * executions; they must never be presented as verified 0x routes. Rejected in staging/production.
 */
import { BPS, mulDiv } from '@equip-gpu/shared';
import { encodeFunctionData, type PublicClient } from 'viem';
import type { FirmSwapRequest, SwapAdapter, SwapQuoteResult } from '../types';

export const mockSwapRouterQuoteAbi = [
  { type: 'function', name: 'quoteIn', stateMutability: 'view', inputs: [{ name: 'tokenIn', type: 'address' }, { name: 'tokenOut', type: 'address' }, { name: 'amountOut', type: 'uint256' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'quoteOut', stateMutability: 'view', inputs: [{ name: 'tokenIn', type: 'address' }, { name: 'tokenOut', type: 'address' }, { name: 'amountIn', type: 'uint256' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'swap', stateMutability: 'nonpayable', inputs: [{ name: 'tokenIn', type: 'address' }, { name: 'tokenOut', type: 'address' }, { name: 'amountIn', type: 'uint256' }, { name: 'minAmountOut', type: 'uint256' }, { name: 'recipient', type: 'address' }, { name: 'deadline', type: 'uint64' }], outputs: [{ type: 'uint256' }] },
] as const;

export interface MockVenueSwapOptions {
  appEnv: string;
  client: PublicClient;
  /** Deployed MockSwapRouter (target and allowance spender). */
  venue: `0x${string}`;
  /** Spend headroom above the exact input, in basis points (unused input is refunded on-chain). */
  headroomBps: number;
  /** Quote lifetime used for the on-chain deadline. */
  ttlSeconds: number;
  now?: () => Date;
}

export class MockVenueSwapAdapter implements SwapAdapter {
  readonly id = 'mock' as const;
  constructor(private readonly o: MockVenueSwapOptions) {
    if (o.appEnv === 'production' || o.appEnv === 'staging') throw new Error('MockVenueSwapAdapter is testnet/local only');
  }

  async getFirmQuote(req: FirmSwapRequest): Promise<SwapQuoteResult> {
    let exactIn: bigint;
    try {
      exactIn = await this.o.client.readContract({ address: this.o.venue, abi: mockSwapRouterQuoteAbi, functionName: 'quoteIn', args: [req.sellToken, req.buyToken, req.minUsdgOut] });
    } catch {
      return { ok: false, code: 'TOKEN_DISABLED', reason: 'Mock venue has no rate for this token' };
    }
    const sellAmount = mulDiv(exactIn, BPS + BigInt(this.o.headroomBps), BPS);
    const buyAmount = await this.o.client.readContract({ address: this.o.venue, abi: mockSwapRouterQuoteAbi, functionName: 'quoteOut', args: [req.sellToken, req.buyToken, sellAmount] });
    const slipped = mulDiv(buyAmount, BPS - BigInt(req.slippageBps), BPS);
    const minBuyAmount = slipped >= req.minUsdgOut ? slipped : req.minUsdgOut;
    const now = (this.o.now ?? (() => new Date()))();
    const deadline = BigInt(Math.floor(now.getTime() / 1000) + this.o.ttlSeconds);
    const data = encodeFunctionData({ abi: mockSwapRouterQuoteAbi, functionName: 'swap', args: [req.sellToken, req.buyToken, sellAmount, minBuyAmount, req.taker, deadline] });
    return {
      ok: true,
      quote: {
        source: 'mock', chainId: req.chainId, sellToken: req.sellToken.toLowerCase() as `0x${string}`, buyToken: req.buyToken.toLowerCase() as `0x${string}`,
        sellAmount, buyAmount, minBuyAmount, target: this.o.venue, spender: this.o.venue, data, value: 0n, observedAt: now,
      },
    };
  }
}
