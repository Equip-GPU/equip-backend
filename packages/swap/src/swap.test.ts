import { describe, expect, it } from 'vitest';
import { MockSwapAdapter } from './mock/swap.mock';
import { ALLOWANCE_HOLDER_EXEC_SELECTOR, validateSwapQuote, type SwapExpectations } from './validate';
import { ZeroExSwapAdapter } from './zerox/client';
import type { FirmSwapRequest } from './types';

const AH = '0x00000000000000000000000000000000000000a1' as const;
const ROUTER = '0x00000000000000000000000000000000000000b2' as const;
const ANT = '0x00000000000000000000000000000000000000c3' as const;
const USDG = '0x00000000000000000000000000000000000000d4' as const;
const BUYER = '0x00000000000000000000000000000000000000e5' as const;
const NOW = new Date('2026-12-01T00:00:00Z');
const req: FirmSwapRequest = { chainId: 4663, sellToken: ANT, buyToken: USDG, minUsdgOut: 10_000_000n, slippageBps: 100, taker: ROUTER, txOrigin: BUYER };
const exp: SwapExpectations = { chainId: 4663, sellToken: ANT, buyToken: USDG, minUsdgOut: 10_000_000n, allowanceHolder: AH, allowedSelectors: [ALLOWANCE_HOLDER_EXEC_SELECTOR], maxQuoteAgeMs: 30_000, now: NOW };

// 0x is called twice: an exact-out /price to size the input, then an exact-in /quote (M-F-05).
const priceBody = { liquidityAvailable: true, mode: 'exact-out', buyAmount: '10000000', maxSellAmount: '16700000000000000', estimatedNetSellAmount: '16500000000000000', buyToken: USDG, sellToken: ANT };
const SELL = 16_830_000_000_000_000n; // ceil(16.5e15 * (10_000 + 2 * 100) / 10_000)
const okBody = { liquidityAvailable: true, mode: 'exact-in', buyAmount: '10100000', minBuyAmount: '10000000', sellAmount: SELL.toString(), buyToken: USDG, sellToken: ANT, issues: { allowance: { actual: '0', spender: AH } }, transaction: { to: AH, data: `${ALLOWANCE_HOLDER_EXEC_SELECTOR}${'00'.repeat(64)}`, value: '0', gas: '300000', gasPrice: '1' } };

function zx(quote: unknown, status = 200, opts: Partial<ConstructorParameters<typeof ZeroExSwapAdapter>[0]> = {}, price: unknown = priceBody, priceStatus = 200) {
  const calls: URL[] = [];
  const f = (async (u: URL | string | Request, init?: RequestInit) => {
    const url = new URL(String(u));
    calls.push(url);
    expect(new Headers(init?.headers).get('0x-version')).toBe('v2');
    const isPrice = url.pathname.endsWith('/price');
    return new Response(JSON.stringify(isPrice ? price : quote), { status: isPrice ? priceStatus : status });
  }) as typeof fetch;
  const a = new ZeroExSwapAdapter({ apiKey: 'k-test', payRouter: { address: ROUTER, verified: true }, allowanceHolder: { address: AH, verified: true }, fetch: f, now: () => NOW, ...opts });
  return { a, calls };
}

describe('0x AllowanceHolder adapter (mocked HTTP)', () => {
  it('refuses firm quotes without key or verified registry entries, with no request', async () => {
    for (const o of [{ apiKey: undefined }, { payRouter: null }, { allowanceHolder: { address: AH, verified: false } }]) {
      const { a, calls } = zx(okBody, 200, o);
      expect((await a.getFirmQuote(req)).ok).toBe(false);
      expect(calls).toHaveLength(0);
    }
  });
  it('sizes the input with an exact-out price, then takes an exact-in firm quote that passes validation', async () => {
    const { a, calls } = zx(okBody);
    const r = await a.getFirmQuote(req);
    expect(r).toMatchObject({ ok: true, quote: { sellAmount: SELL, estimatedSellAmount: SELL, minBuyAmount: 10_000_000n } });
    const [p, q] = calls as [URL, URL];
    expect(p.origin + p.pathname).toBe('https://api.0x.org/swap/allowance-holder/price');
    expect(p.searchParams.get('buyAmount')).toBe('10000000');
    expect(q.origin + q.pathname).toBe('https://api.0x.org/swap/allowance-holder/quote');
    expect(q.searchParams.get('sellAmount')).toBe(SELL.toString());
    expect(q.searchParams.get('buyAmount')).toBeNull();
    expect(q.searchParams.get('slippagePpm')).toBe('10000');
    expect(q.searchParams.get('taker')).toBe(ROUTER);
    expect(q.searchParams.get('txOrigin')).toBe(BUYER);
    if (r.ok) expect(validateSwapQuote(r.quote, exp)).toEqual([]);
  });
  it('refuses quotes that do not cover the order, change the input, or come back exact-out', async () => {
    expect(await zx({ ...okBody, minBuyAmount: '9999999' }).a.getFirmQuote(req)).toMatchObject({ ok: false, code: 'SWAP_UNAVAILABLE' });
    expect(await zx({ ...okBody, sellAmount: (SELL + 1n).toString() }).a.getFirmQuote(req)).toMatchObject({ ok: false, code: 'SWAP_UNAVAILABLE' });
    const exactOut = { liquidityAvailable: true, mode: 'exact-out', buyAmount: '10100000', maxSellAmount: '18150000000000000', buyToken: USDG, sellToken: ANT, issues: {}, transaction: okBody.transaction };
    expect(await zx(exactOut).a.getFirmQuote(req)).toMatchObject({ ok: false, code: 'SWAP_UNAVAILABLE' });
  });
  it('maps price-step failures without a second request', async () => {
    const noLiq = zx(okBody, 200, {}, { liquidityAvailable: false });
    expect(await noLiq.a.getFirmQuote(req)).toMatchObject({ ok: false, code: 'SWAP_UNAVAILABLE' });
    expect(noLiq.calls).toHaveLength(1);
    expect(await zx(okBody, 200, {}, {}, 503).a.getFirmQuote(req)).toMatchObject({ ok: false, code: 'UPSTREAM_UNAVAILABLE' });
    expect(await zx(okBody, 200, {}, { liquidityAvailable: true }).a.getFirmQuote(req)).toMatchObject({ ok: false, code: 'UPSTREAM_UNAVAILABLE' });
  });
  it('maps no-liquidity, 5xx and malformed responses without leaking the API key', async () => {
    expect(await zx({ liquidityAvailable: false }).a.getFirmQuote(req)).toMatchObject({ ok: false, code: 'SWAP_UNAVAILABLE' });
    const e = await zx({}, 503).a.getFirmQuote(req);
    expect(e).toMatchObject({ ok: false, code: 'UPSTREAM_UNAVAILABLE' });
    expect(JSON.stringify(e)).not.toContain('k-test');
    expect(await zx({ liquidityAvailable: true }).a.getFirmQuote(req)).toMatchObject({ ok: false, code: 'UPSTREAM_UNAVAILABLE' });
  });
});

describe('swap quote validation', () => {
  const base = { source: '0x' as const, chainId: 4663, sellToken: ANT, buyToken: USDG, sellAmount: 1n, buyAmount: 10_100_000n, minBuyAmount: 10_000_000n, target: AH, spender: AH, data: `${ALLOWANCE_HOLDER_EXEC_SELECTOR}00` as `0x${string}`, value: 0n, observedAt: NOW };
  it('flags every tampered field', () => {
    const v = validateSwapQuote({ ...base, chainId: 1, sellToken: USDG, buyToken: ANT, target: BUYER, spender: BUYER, data: '0xdeadbeef', value: 1n, minBuyAmount: 9_999_999n, observedAt: new Date(NOW.getTime() - 60_000) }, exp);
    expect(v.sort()).toEqual(['BUY_TOKEN_MISMATCH', 'CHAIN_MISMATCH', 'MIN_OUTPUT_TOO_LOW', 'NONZERO_VALUE', 'QUOTE_STALE', 'SELECTOR_NOT_ALLOWED', 'SELL_TOKEN_MISMATCH', 'SPENDER_NOT_ALLOWLISTED', 'TARGET_NOT_ALLOWLISTED'].sort());
  });
  it('enforces price impact only with an oracle reference', () => {
    expect(validateSwapQuote(base, { ...exp, maxPriceImpactBps: 100 })).toContain('PRICE_IMPACT_UNVERIFIABLE');
    expect(validateSwapQuote(base, { ...exp, maxPriceImpactBps: 100, oracleValueUsd6: 10_150_000n })).toEqual([]);
    expect(validateSwapQuote(base, { ...exp, maxPriceImpactBps: 100, oracleValueUsd6: 11_000_000n })).toContain('PRICE_IMPACT_TOO_HIGH');
  });
});

describe('mock swap adapter', () => {
  it('guarantees the minimum USDG output and rounds the token spend up', async () => {
    const m = new MockSwapAdapter({ appEnv: 'test', pricesUsd6: { [ANT]: 612_400_000n }, router: AH, spreadBps: 30, now: () => NOW });
    const r = await m.getFirmQuote(req);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.quote.minBuyAmount >= req.minUsdgOut).toBe(true);
      expect(validateSwapQuote(r.quote, exp)).toEqual([]);
    }
    expect(() => new MockSwapAdapter({ appEnv: 'production', pricesUsd6: {}, router: AH, spreadBps: 0 })).toThrow();
    expect((await m.getFirmQuote({ ...req, sellToken: BUYER })).ok).toBe(false);
  });
});
