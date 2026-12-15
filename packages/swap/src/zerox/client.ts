/**
 * 0x Swap API v2 AllowanceHolder client (docs.0x.org getQuote, read 2026-12-01). Mocked HTTP only in
 * Phase 2. Headers `0x-api-key` and `0x-version: v2`; `slippagePpm` (slippageBps is deprecated);
 * `taker` = PayRouter and `txOrigin` = buyer because the taker is a contract.
 * Two requests (M-F-05, verified on a 4663 fork 2026-12-05): an indicative exact-out `GET /price` sizes the input,
 * then an exact-in `GET /quote` sells that fixed amount. Exact-out calldata for stock tokens was not used because its
 * route buys the sell token back with surplus output and that leg reverted on the fork; exact-in has no such leg, and
 * PayRouter refunds any USDG above the order amount to the buyer.
 * Firm quotes are requested only when the PayRouter and the AllowanceHolder for the chain are verified
 * in the contract registry; otherwise the adapter returns SWAP_UNAVAILABLE without any request.
 * 0x lists no testnets, so testnet stock payments use the mock adapter (ARCHITECTURE.md §10.5).
 */
import { BPS, mulDivUp } from '@equip-gpu/shared';
import { z } from 'zod';
import type { FirmSwapRequest, SwapAdapter, SwapQuoteResult } from '../types';

export const ZEROX_API_ORIGIN = 'https://api.0x.org';

const uintStr = z.string().regex(/^[0-9]{1,78}$/);
const addr = z.string().regex(/^0x[0-9a-fA-F]{40}$/);

const zxTx = z.object({ to: addr, data: z.string().regex(/^0x[0-9a-fA-F]*$/), value: uintStr }).passthrough();
const zxIssues = z.object({ allowance: z.object({ actual: uintStr, spender: addr }).nullable().optional() }).passthrough();

/**
 * 0x returns different fields per mode (verified live on 4663, 2026-12-05): exact-in quotes carry `sellAmount` and
 * `minBuyAmount`; exact-out quotes (our `buyAmount` requests) carry `maxSellAmount` and `estimatedNetSellAmount`
 * instead, with `buyAmount` as the exact output. Both shapes are accepted.
 */
export const ZeroExQuoteResponse = z.union([
  z.object({ liquidityAvailable: z.literal(false) }).passthrough(),
  z.object({
    liquidityAvailable: z.literal(true), mode: z.literal('exact-out'),
    buyAmount: uintStr, maxSellAmount: uintStr, estimatedNetSellAmount: uintStr.optional(),
    buyToken: addr, sellToken: addr, issues: zxIssues, transaction: zxTx,
  }).passthrough(),
  z.object({
    liquidityAvailable: z.literal(true), mode: z.literal('exact-in').optional(),
    buyAmount: uintStr, minBuyAmount: uintStr, sellAmount: uintStr,
    buyToken: addr, sellToken: addr, issues: zxIssues, transaction: zxTx,
  }).passthrough(),
]);

/** Indicative exact-out price used only to size the exact-in sell amount. */
export const ZeroExPriceResponse = z.union([
  z.object({ liquidityAvailable: z.literal(false) }).passthrough(),
  z.object({ liquidityAvailable: z.literal(true), maxSellAmount: uintStr, estimatedNetSellAmount: uintStr.optional() }).passthrough(),
]);

export interface ZeroExClientOptions {
  apiKey: string | undefined;
  /** Verified registry entries; absent or unverified → firm quotes disabled. */
  payRouter: { address: `0x${string}`; verified: boolean } | null;
  allowanceHolder: { address: `0x${string}`; verified: boolean } | null;
  fetch?: typeof fetch;
  timeoutMs?: number;
  now?: () => Date;
}

export class ZeroExSwapAdapter implements SwapAdapter {
  readonly id = '0x' as const;
  private readonly fetchImpl: typeof fetch;
  constructor(private readonly o: ZeroExClientOptions) {
    this.fetchImpl = o.fetch ?? fetch;
  }

  async getFirmQuote(req: FirmSwapRequest): Promise<SwapQuoteResult> {
    if (!this.o.apiKey) return { ok: false, code: 'SWAP_UNAVAILABLE', reason: 'ZEROX_API_KEY is not configured' };
    if (!this.o.payRouter?.verified || !this.o.allowanceHolder?.verified) return { ok: false, code: 'SWAP_UNAVAILABLE', reason: 'PayRouter or AllowanceHolder is not verified for this chain' };
    if (req.taker.toLowerCase() !== this.o.payRouter.address.toLowerCase()) return { ok: false, code: 'SWAP_UNAVAILABLE', reason: 'Taker must be the verified PayRouter' };
    const slippageBps = BigInt(req.slippageBps);
    // 1. Indicative exact-out price: how much sellToken buys the order amount.
    const price = await this.get('/swap/allowance-holder/price', {
      chainId: String(req.chainId), sellToken: req.sellToken, buyToken: req.buyToken, buyAmount: req.minUsdgOut.toString(), taker: req.taker,
    });
    if (!price.ok) return price.result;
    const pp = ZeroExPriceResponse.safeParse(price.body);
    if (!pp.success) return { ok: false, code: 'UPSTREAM_UNAVAILABLE', reason: 'Unparseable 0x response' };
    if (pp.data.liquidityAvailable !== true) return { ok: false, code: 'SWAP_UNAVAILABLE', reason: 'No liquidity available' };
    const pd = pp.data as Exclude<z.infer<typeof ZeroExPriceResponse>, { liquidityAvailable: false }>;
    const estimate = BigInt(pd.estimatedNetSellAmount ?? pd.maxSellAmount);
    if (estimate <= 0n) return { ok: false, code: 'SWAP_UNAVAILABLE', reason: 'Empty 0x price' };
    // 2. Firm exact-in quote for a fixed input with a 2x slippage buffer, so the slippage-adjusted minimum output
    //    still covers the order amount; PayRouter refunds the USDG surplus to the buyer.
    const sellAmountReq = mulDivUp(estimate, BPS + 2n * slippageBps, BPS);
    const quote = await this.get('/swap/allowance-holder/quote', {
      chainId: String(req.chainId), sellToken: req.sellToken, buyToken: req.buyToken, sellAmount: sellAmountReq.toString(),
      taker: req.taker, txOrigin: req.txOrigin, slippagePpm: String(req.slippageBps * 100),
    });
    if (!quote.ok) return quote.result;
    const parsed = ZeroExQuoteResponse.safeParse(quote.body);
    if (!parsed.success) return { ok: false, code: 'UPSTREAM_UNAVAILABLE', reason: 'Unparseable 0x response' };
    const d = parsed.data;
    if (d.liquidityAvailable !== true) return { ok: false, code: 'SWAP_UNAVAILABLE', reason: 'No liquidity available' };
    const q = d as Exclude<z.infer<typeof ZeroExQuoteResponse>, { liquidityAvailable: false }>;
    if (q.mode === 'exact-out') return { ok: false, code: 'SWAP_UNAVAILABLE', reason: 'Unexpected exact-out firm quote' };
    const sellAmount = BigInt(q.sellAmount);
    const minBuyAmount = BigInt(q.minBuyAmount);
    if (sellAmount !== sellAmountReq) return { ok: false, code: 'SWAP_UNAVAILABLE', reason: 'Firm quote sell amount differs from the request' };
    if (minBuyAmount < req.minUsdgOut) return { ok: false, code: 'SWAP_UNAVAILABLE', reason: 'Quote minimum output does not cover the order amount' };
    const spender = q.issues.allowance?.spender ?? this.o.allowanceHolder.address;
    return {
      ok: true,
      quote: {
        source: '0x', chainId: req.chainId,
        sellToken: q.sellToken.toLowerCase() as `0x${string}`, buyToken: q.buyToken.toLowerCase() as `0x${string}`,
        sellAmount, estimatedSellAmount: sellAmount, buyAmount: BigInt(q.buyAmount), minBuyAmount,
        target: q.transaction.to.toLowerCase() as `0x${string}`, spender: spender.toLowerCase() as `0x${string}`,
        data: q.transaction.data as `0x${string}`, value: BigInt(q.transaction.value), observedAt: (this.o.now ?? (() => new Date()))(),
      },
    };
  }

  /** One GET to the 0x API; never includes the API key in a returned reason. */
  private async get(path: string, params: Record<string, string>): Promise<{ ok: true; body: unknown } | { ok: false; result: SwapQuoteResult }> {
    const url = new URL(path, ZEROX_API_ORIGIN);
    url.search = new URLSearchParams(params).toString();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.o.timeoutMs ?? 5_000);
    let status: number;
    let body: unknown;
    try {
      const res = await this.fetchImpl(url, { method: 'GET', signal: ctrl.signal, headers: { '0x-api-key': this.o.apiKey ?? '', '0x-version': 'v2', accept: 'application/json' } });
      status = res.status;
      body = await res.json().catch(() => null);
    } catch {
      return { ok: false, result: { ok: false, code: 'UPSTREAM_UNAVAILABLE', reason: '0x request failed or timed out' } };
    } finally {
      clearTimeout(timer);
    }
    if (status !== 200) return { ok: false, result: { ok: false, code: status >= 500 || status === 429 ? 'UPSTREAM_UNAVAILABLE' : 'SWAP_UNAVAILABLE', reason: `0x HTTP ${status}` } };
    return { ok: true, body };
  }
}
