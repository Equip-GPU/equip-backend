import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Address, QuoteRequest, Uint, SkuListQuery, Problem } from './index';

describe('API primitives', () => {
  it('Uint accepts base-unit strings only', () => {
    expect(Uint.safeParse('0').success).toBe(true);
    expect(Uint.safeParse('250000000').success).toBe(true);
    for (const bad of ['-1', '01', '1.5', '1e6', '', ' 1', '9'.repeat(79)]) expect(Uint.safeParse(bad).success, bad).toBe(false);
  });
  it('Address normalizes to lowercase', () => {
    expect(Address.parse('0xABCDEFabcdef0123456789abcdef0123456789AB')).toBe('0xabcdefabcdef0123456789abcdef0123456789ab');
    expect(Address.safeParse('0x123').success).toBe(false);
  });
  it('stock quotes require tokenIn and slippage', () => {
    const base = { skuId: '00000000-0000-4000-8000-000000000001', units: 1, hours: 1 };
    expect(QuoteRequest.safeParse({ ...base, method: 'usdg' }).success).toBe(true);
    expect(QuoteRequest.safeParse({ ...base, method: 'stock' }).success).toBe(false);
    expect(QuoteRequest.safeParse({ ...base, method: 'usdg', units: 0 }).success).toBe(false);
  });
  it('catalog query bounds the page size', () => {
    expect(SkuListQuery.parse({}).limit).toBe(25);
    expect(SkuListQuery.safeParse({ limit: '101' }).success).toBe(false);
    expect(SkuListQuery.parse({ gpu: 'H100,A100' }).gpu).toEqual(['H100', 'A100']);
  });
  it('schemas convert to JSON Schema for OpenAPI', () => {
    expect(() => z.toJSONSchema(Problem, { io: 'output', unrepresentable: 'any' })).not.toThrow();
    expect(() => z.toJSONSchema(QuoteRequest, { io: 'input', unrepresentable: 'any' })).not.toThrow();
  });
});
