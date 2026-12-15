/**
 * Mock swap adapter for local and test environments (mirrors the planned MockSwapRouter). Prices are
 * deterministic fixtures, explicitly labelled as mock, never presented as executable market quotes.
 */
import { BPS, TOKEN_ONE, mulDiv, mulDivUp } from '@equip-gpu/shared';
import { concatHex, padHex } from 'viem';
import { ALLOWANCE_HOLDER_EXEC_SELECTOR } from '../validate';
import type { FirmSwapRequest, SwapAdapter, SwapQuoteResult } from '../types';

export interface MockSwapOptions {
  appEnv: string;
  /** Mock USD price per whole token (6 decimals), keyed by lowercase token address. */
  pricesUsd6: Record<string, bigint>;
  /** Mock router address (simulated registry), used as target and spender. */
  router: `0x${string}`;
  spreadBps: number;
  now?: () => Date;
}

export class MockSwapAdapter implements SwapAdapter {
  readonly id = 'mock' as const;
  constructor(private readonly o: MockSwapOptions) {
    if (o.appEnv === 'production') throw new Error('MockSwapAdapter cannot be used in production');
  }
  async getFirmQuote(req: FirmSwapRequest): Promise<SwapQuoteResult> {
    const price = this.o.pricesUsd6[req.sellToken.toLowerCase()];
    if (price === undefined || price <= 0n) return { ok: false, code: 'TOKEN_DISABLED', reason: 'No mock price for token' };
    const target = mulDivUp(req.minUsdgOut, BPS + BigInt(this.o.spreadBps), BPS);
    // Tokens are 18 decimals; price is USD (6 dp) per whole token. Round the user's spend up.
    const sellAmount = mulDivUp(target, TOKEN_ONE, price);
    const buyAmount = mulDiv(sellAmount, price, TOKEN_ONE);
    const minBuyAmount = mulDiv(buyAmount, BPS - BigInt(req.slippageBps), BPS) >= req.minUsdgOut ? mulDiv(buyAmount, BPS - BigInt(req.slippageBps), BPS) : req.minUsdgOut;
    return {
      ok: true,
      quote: {
        source: 'mock', chainId: req.chainId, sellToken: req.sellToken.toLowerCase() as `0x${string}`, buyToken: req.buyToken.toLowerCase() as `0x${string}`,
        sellAmount, buyAmount, minBuyAmount, target: this.o.router, spender: this.o.router,
        data: concatHex([ALLOWANCE_HOLDER_EXEC_SELECTOR, padHex('0x00', { size: 32 })]), value: 0n, observedAt: (this.o.now ?? (() => new Date()))(),
      },
    };
  }
}
