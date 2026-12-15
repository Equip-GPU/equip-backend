/**
 * GPU catalog, reference price and token registry (UF-07, UF-08, UF-10, subphase 2.4). Server-side
 * filtering and keyset pagination; availability distinguishes observed, stale and unknown and subtracts
 * active admission reservations. Simulated supply is labelled `dataSource: "simulated"`.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { inTx } from '@equip-gpu/db';
import { ReferencePriceResponse, SkuListing, SkuListQuery, SkuListResponse, TokenListing, Uuid, type SkuListingDto } from '@equip-gpu/shared/api';
import { AppError } from '@equip-gpu/server';
import { route } from '../http';
import type { AppOptions } from '../app';

interface Row { id: string; onchain_sku_id: Buffer; gpu_model: string; vram_gb: number; vcpu: number; ram_gb: number; storage: string; software: string | null; network: string; region_code: string; price_per_unit_hour: string; max_units_per_order: number;
  slug: string; display_name: string; supply_model: 'reseller' | 'direct_usdg'; mode: 'mock' | 'sandbox' | 'live'; available_units: number | null; total_units: number | null; observed_at: Date | null; source: string | null; reserved: number; k: string }

const SELECT = `
  select s.id, s.onchain_sku_id, s.gpu_model, s.vram_gb, s.vcpu, s.ram_gb, s.storage, s.software, s.network, s.region_code, s.price_per_unit_hour, s.max_units_per_order,
         p.slug, p.display_name, p.supply_model, p.mode, a.available_units, a.total_units, a.observed_at, a.source, coalesce(r.reserved_units, 0) reserved
  from equip.skus s join equip.providers p on p.id = s.provider_id
  left join lateral (select available_units, total_units, observed_at, source from equip.availability_snapshots x where x.sku_id = s.id order by observed_at desc limit 1) a on true
  left join equip.sku_reserved_units r on r.sku_id = s.id
  where s.status = 'active' and p.status = 'active'`;

export function toListing(r: Omit<Row, 'k'>, staleMs: number, now: Date): SkuListingDto {
  const state = r.observed_at === null || r.available_units === null ? 'unknown' : now.getTime() - r.observed_at.getTime() > staleMs ? 'stale' : 'observed';
  return {
    skuId: r.id, onchainSkuId: `0x${r.onchain_sku_id.toString('hex')}` as `0x${string}`,
    provider: { slug: r.slug, displayName: r.display_name, supplyModel: r.supply_model, mode: r.mode },
    gpuModel: r.gpu_model, vramGb: r.vram_gb, vcpu: r.vcpu, ramGb: r.ram_gb, storage: r.storage, software: r.software, network: r.network, regionCode: r.region_code,
    pricePerUnitHour: r.price_per_unit_hour, usdgDecimals: 6, maxUnitsPerOrder: r.max_units_per_order,
    availability: { units: state === 'observed' ? Math.max(0, (r.available_units ?? 0) - r.reserved) : null, total: r.total_units, reserved: r.reserved, observedAt: r.observed_at?.toISOString() ?? null, source: r.source, state },
    dataSource: r.mode === 'live' ? 'live' : 'simulated',
  };
}

const encodeCursor = (k: string, id: string) => Buffer.from(JSON.stringify([k, id])).toString('base64url');
function decodeCursor(c: string): [string, string] {
  try {
    const v = JSON.parse(Buffer.from(c, 'base64url').toString()) as unknown;
    if (Array.isArray(v) && typeof v[0] === 'string' && /^-?[0-9]{1,78}$/.test(v[0]) && typeof v[1] === 'string' && Uuid.safeParse(v[1]).success) return [v[0], v[1]];
  } catch { /* fallthrough */ }
  throw new AppError('VALIDATION_FAILED', 'Invalid cursor');
}

export function registerCatalog(app: FastifyInstance, opts: AppOptions): void {
  const { ctx } = opts;
  const staleMs = ctx.env.INVENTORY_STALE_SECONDS * 1000;

  route(app, {
    method: 'GET', url: '/v1/catalog/skus', summary: 'List GPU listings (filters, keyset pagination)', tags: ['catalog'], auth: 'none', cache: 'public-60', query: SkuListQuery, response: SkuListResponse,
    rateLimit: { max: 120, timeWindow: '1 minute' },
    handler: async ({ query }) => {
      const sortExpr = { price_asc: 'price_per_unit_hour', price_desc: 'price_per_unit_hour', vram_desc: 'vram_gb', available_desc: 'coalesce(greatest(available_units - reserved, 0), -1)' }[query.sort];
      const desc = query.sort !== 'price_asc';
      const where: string[] = [];
      const vals: unknown[] = [];
      if (query.gpu?.length) { vals.push(query.gpu.map((g) => g.toUpperCase())); where.push(`upper(gpu_model) = any($${vals.length})`); }
      if (query.region) { vals.push(query.region); where.push(`region_code = $${vals.length}`); }
      if (query.maxPrice) { vals.push(query.maxPrice); where.push(`price_per_unit_hour <= $${vals.length}::numeric`); }
      if (query.available !== undefined) where.push(query.available ? 'coalesce(available_units - reserved, 0) > 0' : 'coalesce(available_units - reserved, 0) <= 0');
      if (query.cursor) {
        const [k, id] = decodeCursor(query.cursor);
        vals.push(k, id);
        where.push(desc ? `(k < $${vals.length - 1}::numeric or (k = $${vals.length - 1}::numeric and id > $${vals.length}::uuid))` : `(k, id) > ($${vals.length - 1}::numeric, $${vals.length}::uuid)`);
      }
      vals.push(query.limit + 1);
      const sql = `with base as (${SELECT}), keyed as (select base.*, (${sortExpr})::numeric k from base)
        select * from keyed ${where.length ? `where ${where.join(' and ')}` : ''} order by k ${desc ? 'desc' : 'asc'}, id asc limit $${vals.length}`;
      const rows = await inTx(ctx.pool, 'app_public', {}, (c) => c.query<Row>(sql, vals));
      const now = ctx.clock.now();
      const items = rows.rows.slice(0, query.limit);
      const last = items[items.length - 1];
      return { items: items.map((r) => toListing(r, staleMs, now)), nextCursor: rows.rows.length > query.limit && last ? encodeCursor(String(last.k), last.id) : null };
    },
  });

  route(app, {
    method: 'GET', url: '/v1/catalog/skus/{skuId}', summary: 'Listing detail', tags: ['catalog'], auth: 'none', cache: 'public-60', params: z.object({ skuId: Uuid }), response: SkuListing,
    handler: async ({ params }) => {
      const r = await inTx(ctx.pool, 'app_public', {}, (c) => c.query<Row>(`${SELECT} and s.id = $1`, [params.skuId]));
      if (!r.rows[0]) throw new AppError('NOT_FOUND');
      return toListing(r.rows[0], staleMs, ctx.clock.now());
    },
  });

  route(app, {
    method: 'GET', url: '/v1/catalog/reference-price', summary: 'Reference GPU price: cheapest active H100 80GB, else the cheapest listing with the most VRAM (BR-13)', tags: ['catalog'], auth: 'none', cache: 'public-60', response: ReferencePriceResponse,
    handler: async () => referencePrice(ctx.pool, ctx.clock.now()),
  });

  route(app, {
    method: 'GET', url: '/v1/tokens', summary: 'Enabled payment and collateral tokens', tags: ['catalog'], auth: 'none', cache: 'public-60', response: z.object({ items: z.array(TokenListing) }),
    handler: async () => {
      const r = await inTx(ctx.pool, 'app_public', {}, (c) => c.query<{ chain_id: number; address: Buffer; symbol: string; name: string; decimals: number; kind: 'stablecoin' | 'stock_token'; payment_enabled: boolean; collateral_enabled: boolean; status: 'enabled' | 'disabled' | 'issuer_paused'; simulated: boolean; verification: { verified?: boolean } | null }>(
        `select chain_id, address, symbol, name, decimals, kind, payment_enabled, collateral_enabled, status, simulated, verification from equip.tokens where chain_id = $1 and status <> 'disabled' order by kind, symbol`, [ctx.env.CHAIN_ID]));
      return { items: r.rows.map((t) => ({ chainId: t.chain_id, address: `0x${t.address.toString('hex')}` as `0x${string}`, symbol: t.symbol, name: t.name, decimals: t.decimals, kind: t.kind, paymentEnabled: t.payment_enabled, collateralEnabled: t.collateral_enabled, status: t.status, verified: t.verification?.verified === true, dataSource: t.simulated ? 'simulated' as const : 'live' as const })) };
    },
  });
}

export async function referencePrice(pool: import('pg').Pool, now: Date): Promise<z.infer<typeof ReferencePriceResponse>> {
  void now;
  // BR-13 reference: the cheapest active H100 80GB. When the catalog lists no H100 (mainnet 4663 on 2026-12-09), fall
  // back to the cheapest active listing with the most VRAM, so GPI is measured against a GPU a buyer can actually rent.
  const r = await inTx(pool, 'app_public', {}, (c) => c.query<{ id: string; gpu_model: string; vram_gb: number; price_per_unit_hour: string; observed_at: Date | null; mode: string }>(
    `select s.id, s.gpu_model, s.vram_gb, s.price_per_unit_hour, s.updated_at observed_at, p.mode from equip.skus s join equip.providers p on p.id = s.provider_id
     where s.status = 'active' and p.status = 'active'
     order by (upper(s.gpu_model) = 'H100' and s.vram_gb = 80) desc, s.vram_gb desc, s.price_per_unit_hour asc, s.id limit 1`));
  const row = r.rows[0];
  if (!row) return { status: 'unavailable', gpu: 'H100', vramGb: 80, reason: 'No active GPU listing' };
  return { status: 'available', gpu: row.gpu_model, vramGb: row.vram_gb, pricePerHour: row.price_per_unit_hour, skuId: row.id, observedAt: (row.observed_at ?? new Date()).toISOString(), dataSource: row.mode === 'live' ? 'live' : 'simulated' };
}
