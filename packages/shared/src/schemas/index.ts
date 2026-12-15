/**
 * Zod schemas for the shared domain types (separate entry point `@equip-gpu/shared/schemas`).
 * Use at trust boundaries: API responses, queue jobs, webhooks, provider data, environment.
 * Each schema is checked against its TypeScript type so the two cannot drift.
 */
import { z } from 'zod';
import { PAYMENT_METHODS, type ProtocolParams, type ReferenceGpu, type Sku, type StockToken } from '../domain';

export const PaymentMethodSchema = z.enum(PAYMENT_METHODS);
export const DataSourceSchema = z.enum(['demo', 'live']);
const usd6 = z.bigint().nonnegative();

export const SkuSchema: z.ZodType<Sku> = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  gpu: z.string().min(1),
  vramGb: z.number().int().positive(),
  region: z.string().min(1),
  provider: z.string().min(1),
  pricePerHour: usd6,
  available: z.number().int().nonnegative(),
  total: z.number().int().positive(),
  vcpu: z.number().int().positive(),
  ramGb: z.number().int().positive(),
  disk: z.string(),
  network: z.string(),
  source: DataSourceSchema,
});

export const StockTokenSchema: z.ZodType<StockToken> = z.object({
  symbol: z.string().regex(/^[A-Z0-9]{1,10}$/),
  decimals: z.literal(18),
  priceUsd: usd6,
  priceAt: z.number().int().nonnegative(),
  source: DataSourceSchema,
});

export const ProtocolParamsSchema: z.ZodType<ProtocolParams> = z.object({
  feeBps: z.bigint(),
  swapSpreadBps: z.bigint(),
  maxLtvBps: z.bigint(),
  liquidationBps: z.bigint(),
  borrowAprBps: z.bigint(),
  maxUnitsPerOrder: z.number().int().positive(),
  maxOrderHours: z.number().int().positive(),
  slippagePresetsBps: z.array(z.bigint()).min(1),
  source: DataSourceSchema,
});

export const ReferenceGpuSchema: z.ZodType<ReferenceGpu> = z.object({
  gpu: z.string(),
  label: z.string(),
  pricePerHour: usd6,
  source: DataSourceSchema,
});
