/**
 * Firm quote service (subphase 2.6, ARCHITECTURE.md §6.16, UF-11). Server-side exact arithmetic; client
 * totals are never trusted. Quotes are single use, short-lived and bound to {user, sku, units, hours,
 * method, tokenIn, slippage}. The swap call happens outside any database transaction. On-chain price
 * computation and maxPrice remain the final safeguards in Phase 3.
 */
import { inTx } from '@equip-gpu/db';
import { orderAmount } from '@equip-gpu/shared/billing';
import type { ErrorCodeValue } from '@equip-gpu/shared/api';
import { ALLOWANCE_HOLDER_EXEC_SELECTOR, validateSwapQuote, type FirmSwapQuote } from '@equip-gpu/swap';
import { mulDiv, parseUnits, TOKEN_ONE } from '@equip-gpu/shared';
import type { z } from 'zod';
import type { QuoteRequest } from '@equip-gpu/shared/api';
import { AppError } from '../errors';
import { usdgUnits, type ServiceContext } from '../context';

type QuoteReq = z.infer<typeof QuoteRequest>;

interface SkuRow { id: string; price_per_unit_hour: string; max_units_per_order: number; status: string; provider_status: string }

export async function createQuote(ctx: ServiceContext, user: { userId: string; wallet: `0x${string}` }, req: QuoteReq) {
  const { env, clock } = ctx;
  if (req.method === 'credit') throw new AppError('CREDIT_UNAVAILABLE', 'Credit checkout is a disabled preview on the initial testnet');
  const sku = await inTx(ctx.pool, 'app_api', { userId: user.userId, wallet: user.wallet }, async (c) => {
    const r = await c.query<SkuRow>(`select s.id, s.price_per_unit_hour, s.max_units_per_order, s.status, p.status provider_status
      from equip.skus s join equip.providers p on p.id = s.provider_id where s.id = $1`, [req.skuId]);
    return r.rows[0];
  });
  if (!sku || sku.status !== 'active' || sku.provider_status !== 'active') throw new AppError('SKU_UNAVAILABLE');
  if (req.units > sku.max_units_per_order) throw new AppError('VALIDATION_FAILED', 'units exceeds the SKU maximum', { errors: [{ path: 'units', message: `max ${sku.max_units_per_order}` }] });
  if (req.hours > env.MAX_ORDER_HOURS) throw new AppError('VALIDATION_FAILED', 'hours exceeds MAX_ORDER_HOURS', { errors: [{ path: 'hours', message: `max ${env.MAX_ORDER_HOURS}` }] });
  const price = BigInt(sku.price_per_unit_hour);
  const amount = orderAmount({ pricePerUnitHour: price, units: req.units, hours: req.hours, feeBps: env.PROTOCOL_FEE_BPS });
  if (amount > usdgUnits(env.MAX_ORDER_AMOUNT_USDG)) throw new AppError('CAP_EXCEEDED', 'Order amount exceeds the per-order cap (proposal OQ-22)');

  const blockers: ErrorCodeValue[] = [];
  let stock: (FirmSwapQuote & { decimals: number; priceImpactBps: number; tokenId: string }) | null = null;
  if (req.method === 'stock') {
    const tokenIn = req.tokenIn as `0x${string}`;
    const tok = await inTx(ctx.pool, 'app_api', { userId: user.userId }, async (c) => {
      const r = await c.query<{ id: string; decimals: number; price_usd: string | null; observed_at: Date | null }>(
        `select t.id, t.decimals, p.price_usd::text price_usd, p.observed_at from equip.tokens t
         left join lateral (select price_usd, observed_at from equip.token_prices where token_id = t.id order by observed_at desc limit 1) p on true
         where t.chain_id = $1 and t.address = decode($2, 'hex') and t.kind = 'stock_token' and t.payment_enabled and t.status = 'enabled'`,
        [env.CHAIN_ID, tokenIn.slice(2)]);
      return r.rows[0];
    });
    if (!tok) throw new AppError('TOKEN_DISABLED');
    if (!ctx.swap) throw new AppError('SWAP_UNAVAILABLE', 'Stock payments are disabled (SWAP_MODE)');
    const payRouter = ctx.registry.contracts.PayRouter.address;
    const res = await ctx.swap.getFirmQuote({ chainId: env.CHAIN_ID, sellToken: tokenIn, buyToken: ctx.registry.tokens.usdg.address, minUsdgOut: amount, slippageBps: req.slippageBps ?? 100, taker: payRouter, txOrigin: user.wallet });
    if (!res.ok) throw new AppError(res.code, res.reason);
    // Allowlisted target/spender and selector: the deployed MockSwapRouter on Anvil/testnet (registry.mockSwap),
    // the Phase 2 in-memory mock (PayRouter placeholder) or the verified 0x AllowanceHolder.
    const mockVenue = ctx.swap.id === 'mock' ? ctx.registry.mockSwap : undefined;
    const allowanceHolder = mockVenue ? mockVenue.venue : ctx.swap.id === 'mock' ? payRouter : (ctx.registry.swap?.allowanceHolder ?? '0x0000000000000000000000000000000000000000');
    const allowedSelectors = mockVenue ? [mockVenue.selector] : [ALLOWANCE_HOLDER_EXEC_SELECTOR];
    let oracleValue: bigint | undefined;
    let staleOracle = false;
    if (tok.price_usd && tok.observed_at) {
      // Exact decimal parse of numeric(38,18) into 6-decimal USD (truncated); never via floating point.
      const priceUsd6 = parseUnits(tok.price_usd, 6) ?? 0n;
      oracleValue = mulDiv(res.quote.estimatedSellAmount ?? res.quote.sellAmount, priceUsd6, TOKEN_ONE);
      staleOracle = clock.now().getTime() - tok.observed_at.getTime() > env.PRICE_STALE_SECONDS * 1000;
    }
    const violations = validateSwapQuote(res.quote, {
      chainId: env.CHAIN_ID, sellToken: tokenIn, buyToken: ctx.registry.tokens.usdg.address, minUsdgOut: amount, allowanceHolder,
      allowedSelectors, maxQuoteAgeMs: env.QUOTE_TTL_STOCK_SECONDS * 1000, now: clock.now(),
      maxPriceImpactBps: env.MAX_PRICE_IMPACT_BPS, ...(oracleValue !== undefined && !staleOracle ? { oracleValueUsd6: oracleValue } : {}),
    });
    if (violations.length) {
      ctx.logger.warn({ violations, source: res.quote.source }, 'swap quote rejected by validation');
      blockers.push(violations.includes('PRICE_IMPACT_UNVERIFIABLE') && staleOracle ? 'ORACLE_STALE' : 'SWAP_UNAVAILABLE');
    }
    const impact = oracleValue !== undefined && oracleValue > 0n && res.quote.buyAmount < oracleValue ? Number(mulDiv(oracleValue - res.quote.buyAmount, 10_000n, oracleValue)) : 0;
    stock = { ...res.quote, decimals: tok.decimals, priceImpactBps: impact, tokenId: tok.id };
  }

  const ttl = req.method === 'stock' ? env.QUOTE_TTL_STOCK_SECONDS : env.QUOTE_TTL_DEFAULT_SECONDS;
  const expiresAt = new Date(clock.now().getTime() + ttl * 1000);
  const row = await inTx(ctx.pool, 'app_api', { userId: user.userId, wallet: user.wallet }, async (c) => {
    // Re-check the price after the external call (BR-26: never reprice silently).
    const again = await c.query<{ price_per_unit_hour: string; status: string }>('select price_per_unit_hour, status from equip.skus where id = $1', [req.skuId]);
    if (!again.rows[0] || again.rows[0].status !== 'active') throw new AppError('SKU_UNAVAILABLE');
    if (BigInt(again.rows[0].price_per_unit_hour) !== price) throw new AppError('PRICE_CHANGED');
    const r = await c.query<{ id: string }>(
      `insert into equip.quotes (user_id, sku_id, units, hours, method, token_in_id, slippage_bps, price_per_unit_hour, amount, fee_bps, billing_mode,
         token_amount_estimate, max_amount_in, min_usdg_out, swap_provider, swap_target, swap_calldata, price_impact_bps, blockers, expires_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) returning id`,
      [user.userId, req.skuId, req.units, req.hours, req.method, stock?.tokenId ?? null, req.slippageBps ?? null, price.toString(), amount.toString(),
        env.PROTOCOL_FEE_BPS, env.BILLING_MODE, (stock?.estimatedSellAmount ?? stock?.sellAmount)?.toString() ?? null, stock?.sellAmount.toString() ?? null, stock?.minBuyAmount.toString() ?? null,
        stock?.source ?? null, stock ? Buffer.from(stock.target.slice(2), 'hex') : null, stock ? Buffer.from(stock.data.slice(2), 'hex') : null,
        stock?.priceImpactBps ?? null, JSON.stringify(blockers), expiresAt]);
    return r.rows[0]!;
  });
  return {
    quoteId: row.id, expiresAt: expiresAt.toISOString(), method: req.method, skuId: req.skuId, units: req.units, hours: req.hours,
    pricePerUnitHour: price.toString(), amount: amount.toString(), usdgDecimals: 6 as const, feeBps: env.PROTOCOL_FEE_BPS, billingMode: env.BILLING_MODE,
    ...(stock ? { stock: { tokenIn: stock.sellToken, decimals: stock.decimals, estimateIn: (stock.estimatedSellAmount ?? stock.sellAmount).toString(), maxAmountIn: stock.sellAmount.toString(), minUsdgOut: stock.minBuyAmount.toString(), swapTarget: stock.target, swapData: stock.data, priceImpactBps: stock.priceImpactBps, source: stock.source } } : {}),
    blockers, consumed: false, kind: 'firm' as const,
  };
}
