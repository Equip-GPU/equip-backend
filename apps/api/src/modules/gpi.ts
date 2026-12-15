/**
 * GPI service (UF-24, subphase 2.6, ADR-48). Wallet GPI = eligible portfolio value ÷ reference hourly price;
 * Credit GPI = available borrowing capacity ÷ reference hourly price. They are separate and never summed.
 * Values are estimates, never executable quotes. Balances come from an injected reader: the simulated
 * reader (local/test, fixture balances, labelled) or an RPC multicall reader in Phase 3. Prices come from
 * the latest observation with a staleness flag; missing prices make the asset unavailable (never invented).
 */
import type { FastifyInstance } from 'fastify';
import { inTx } from '@equip-gpu/db';
import { gpi, mulDiv, pow10 } from '@equip-gpu/shared';
import { GpiResponse } from '@equip-gpu/shared/api';
import type { ICreditAdapter } from '@equip-gpu/credit';
import { parseUnits } from '@equip-gpu/shared';
import { route } from '../http';
import { referencePrice } from './catalog';
import type { AppOptions } from '../app';

export interface WalletBalance { symbol: string; amount: bigint }
export interface BalanceReader { readonly simulated: boolean; balances(wallet: `0x${string}`): Promise<WalletBalance[] | null> }
export interface GpiDeps { balances: BalanceReader; credit: ICreditAdapter }

export function registerGpi(app: FastifyInstance, opts: AppOptions): void {
  const { ctx } = opts;
  route(app, {
    method: 'GET', url: '/v1/gpi/me', summary: 'Wallet GPI and Credit GPI (separate estimates)', tags: ['gpi'], auth: 'session', response: GpiResponse,
    handler: async ({ session }) => {
      const now = ctx.clock.now();
      const reference = await referencePrice(ctx.pool, now);
      const credit = await opts.gpi.credit.getBorrowingCapacity(session!.wallet);
      const creditValue = credit.ok && reference.status === 'available'
        ? { status: 'available' as const, microHours: (gpi(credit.value.reduce((s, c) => s + c.capacityUsd6, 0n), BigInt(reference.pricePerHour)) ?? 0n).toString(), valueUsd6: credit.value.reduce((s, c) => s + c.capacityUsd6, 0n).toString(), observedAt: credit.value[0]?.observedAt.toISOString() ?? null, stale: false }
        : { status: 'unavailable' as const, reason: credit.ok ? 'Reference price unavailable' : credit.reason };
      if (reference.status !== 'available') return { wallet: { status: 'unavailable' as const, reason: reference.reason }, credit: creditValue, reference, kind: 'estimate' as const };
      const balances = await opts.gpi.balances.balances(session!.wallet);
      if (!balances) return { wallet: { status: 'unavailable' as const, reason: 'Wallet balances require a verified RPC reader (Phase 3)' }, credit: creditValue, reference, kind: 'estimate' as const };
      const prices = await inTx(ctx.pool, 'app_api', { userId: session!.userId }, (c) => c.query<{ symbol: string; decimals: number; price_usd: string; observed_at: Date }>(
        `select t.symbol, t.decimals, p.price_usd::text price_usd, p.observed_at from equip.tokens t
         join lateral (select price_usd, observed_at from equip.token_prices where token_id = t.id order by observed_at desc limit 1) p on true
         where t.chain_id = $1 and t.kind = 'stock_token' and t.collateral_enabled and t.status = 'enabled'`, [ctx.env.CHAIN_ID]));
      let value = 0n;
      let stale = false;
      let oldest: Date | null = null;
      for (const b of balances) {
        const p = prices.rows.find((x) => x.symbol === b.symbol);
        if (!p) continue; // ineligible or unpriced asset: excluded, never valued with an invented price
        const priceUsd6 = parseUnits(p.price_usd, 6);
        if (priceUsd6 === null || priceUsd6 <= 0n) continue;
        value += mulDiv(b.amount, priceUsd6, pow10(p.decimals));
        if (now.getTime() - p.observed_at.getTime() > ctx.env.PRICE_STALE_SECONDS * 1000) stale = true;
        if (!oldest || p.observed_at < oldest) oldest = p.observed_at;
      }
      const micro = gpi(value, BigInt(reference.pricePerHour));
      return {
        wallet: micro === null ? { status: 'unavailable' as const, reason: 'Reference price is zero' } : { status: 'available' as const, microHours: micro.toString(), valueUsd6: value.toString(), observedAt: oldest?.toISOString() ?? null, stale },
        credit: creditValue, reference, kind: 'estimate' as const,
      };
    },
  });
}
