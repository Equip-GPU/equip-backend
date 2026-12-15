import { describe, expect, it } from 'vitest';
import { DEMO_PARAMS, DEMO_REFERENCE_OPTIONS, DEMO_SKUS, DEMO_TOKENS } from '../fixtures';
import { ProtocolParamsSchema, ReferenceGpuSchema, SkuSchema, StockTokenSchema } from './index';

describe('Zod schemas', () => {
  it('accept every demo fixture', () => {
    DEMO_SKUS.forEach((s) => expect(SkuSchema.parse(s)).toEqual(s));
    DEMO_TOKENS.forEach((t) => expect(StockTokenSchema.parse(t)).toEqual(t));
    DEMO_REFERENCE_OPTIONS.forEach((r) => expect(ReferenceGpuSchema.parse(r)).toEqual(r));
    expect(ProtocolParamsSchema.parse(DEMO_PARAMS)).toEqual(DEMO_PARAMS);
  });

  it('reject malformed data at the boundary', () => {
    expect(SkuSchema.safeParse({ ...DEMO_SKUS[0], pricePerHour: -1n }).success).toBe(false);
    expect(SkuSchema.safeParse({ ...DEMO_SKUS[0], id: 'Bad ID' }).success).toBe(false);
    expect(StockTokenSchema.safeParse({ ...DEMO_TOKENS[0], decimals: 6 }).success).toBe(false);
    expect(SkuSchema.safeParse({ ...DEMO_SKUS[0], source: 'mainnet' }).success).toBe(false);
  });
});
