import { describe, expect, it } from 'vitest';
import { DEMO_CREDIT, DEMO_PARAMS, DEMO_SKUS, DEMO_TOKENS, DEMO_WALLET } from '../fixtures';
import { formatHealthFactor, formatHours, formatPercent, formatToken, formatUsdg } from '../format';
import { tokens, usd } from '../money';
import type { HistoryEntry, Sku } from '../domain';
import {
  availability,
  borrowCapacity,
  collateralHeadroom,
  defaultMarketFilters,
  escrowAt,
  filterHistory,
  filterSkus,
  gpi,
  gpiEquivalence,
  healthFactor,
  latticeFill,
  liquidationRisk,
  loanToValue,
  maxUnits,
  portfolioValue,
  quote,
  skuGlyph,
  tokensForUsd,
  usage,
  validateHours,
  vaultPreview,
} from './index';

const sku = (id: string): Sku => DEMO_SKUS.find((s) => s.id === id)!;
const ANT = DEMO_TOKENS[0]!;
const base = { params: DEMO_PARAMS, balances: DEMO_WALLET.balances, credit: DEMO_CREDIT, token: ANT, slippageBps: 100n };

describe('GPU Power Index (BR-12, BR-21, BR-22)', () => {
  it('matches the prototype defaults: $1,030 and $450 at $2.50/h', () => {
    expect(formatHours(gpi(usd('1030'), usd('2.50')))).toBe('412');
    expect(formatHours(gpi(usd('450'), usd('2.50')))).toBe('180');
  });

  it('is not computable for a zero or negative price, or a negative value', () => {
    expect(gpi(usd('100'), 0n)).toBeNull();
    expect(gpi(usd('100'), -1n)).toBeNull();
    expect(gpi(-1n, usd('2.5'))).toBeNull();
    expect(gpi(0n, usd('2.5'))).toBe(0n);
  });

  it('chooses the lattice scale and cell counts like the prototype', () => {
    const f = latticeFill(gpi(usd('1030'), usd('2.50'))!, gpi(usd('450'), usd('2.50'))!);
    expect(f).toEqual({ scale: 5, walletCells: 82, creditCells: 36 });
    expect(latticeFill(0n, 0n)).toEqual({ scale: 1, walletCells: 0, creditCells: 0 });
  });

  it('writes the equivalence line in hours below a day, in days above', () => {
    expect(gpiEquivalence(gpi(usd('1030'), usd('2.50')), 'H100')).toBe('About 17.1 days of one H100, running continuously');
    expect(gpiEquivalence(gpi(usd('450'), usd('2.50')), 'H100')).toBe('About 7.5 days of one H100, running continuously');
    expect(gpiEquivalence(usd('10.55'), 'A100')).toBe('About 10.5 hours of one A100, running continuously');
    expect(gpiEquivalence(usd('2400'), 'H100')).toBe('About 100 days of one H100, running continuously');
    expect(gpiEquivalence(null, 'H100')).toBe('');
  });

  it('values only stock tokens in the wallet (USDG excluded)', () => {
    expect(portfolioValue(DEMO_WALLET.balances, DEMO_TOKENS)).toBe(usd('734.88') + usd('667.35') + usd('243.5'));
  });
});

describe('credit position (BR-16, BR-18)', () => {
  it('computes capacity, health factor and headroom exactly', () => {
    expect(borrowCapacity(usd('2400'), usd('420'), 6000n)).toBe(usd('1020'));
    expect(borrowCapacity(usd('100'), usd('420'), 6000n)).toBe(0n);
    expect(formatHealthFactor(healthFactor(usd('5000'), usd('1200'), 7500n))).toBe('3.13');
    expect(healthFactor(usd('5000'), 0n, 7500n)).toBeNull();
    expect(formatPercent(collateralHeadroom(usd('5000'), usd('1200'), 7500n)!, 1)).toBe('68.0%');
    expect(loanToValue(usd('5000'), usd('1200'))).toBe(240_000n);
    expect(loanToValue(0n, usd('1'))).toBeNull();
    expect(loanToValue(0n, 0n)).toBe(0n);
  });

  it('labels liquidation risk with the prototype thresholds', () => {
    expect(liquidationRisk(null, 0n).label).toBe('No debt');
    expect(liquidationRisk(999_999n, 1n)).toEqual({ tone: 'bad', label: 'Liquidatable' });
    expect(liquidationRisk(1_499_999n, 1n)).toEqual({ tone: 'bad', label: 'High liquidation risk' });
    expect(liquidationRisk(1_999_999n, 1n)).toEqual({ tone: 'warn', label: 'Elevated liquidation risk' });
    expect(liquidationRisk(2_000_000n, 1n)).toEqual({ tone: 'ok', label: 'Low liquidation risk' });
  });

  it('reproduces the landing vault preview states', () => {
    expect(vaultPreview(30, 7500n, 6000n)).toMatchObject({ hf6: 2_500_000n, label: 'Comfortable' });
    expect(vaultPreview(40, 7500n, 6000n).label).toBe('Caution');
    expect(vaultPreview(60, 7500n, 6000n).label).toBe('Caution');
    expect(vaultPreview(61, 7500n, 6000n).label).toBe('At risk');
    expect(vaultPreview(80, 7500n, 6000n).label).toBe('Liquidatable');
  });
});

describe('checkout quote (FR-CHK-03, BR-03, BR-06, BR-10)', () => {
  it('stock-token quote: subtotal, fee from provider share, spread, max pulled at slippage', () => {
    const q = quote({ ...base, sku: sku('h100-eun'), units: 1, hours: 24, method: 'stocks' });
    expect(q.method).toBe('stocks');
    if (q.method !== 'stocks') return;
    expect(formatUsdg(q.subtotal)).toBe('60.00 USDG');
    expect(formatUsdg(q.fee)).toBe('4.50 USDG');
    expect(q.providerNet + q.fee).toBe(q.subtotal);
    expect(formatUsdg(q.spread)).toBe('0.18 USDG');
    expect(formatToken(q.tokensIn)).toBe('0.0983');
    expect(formatToken(q.maxTokensIn)).toBe('0.0993');
    expect(q.ok).toBe(true);
  });

  it('blocks a stock-token order the wallet cannot cover including slippage', () => {
    const q = quote({ ...base, sku: sku('h100-eun'), units: 8, hours: 168, method: 'stocks' });
    expect(q.ok).toBe(false);
    expect(q.reason).toBe('Not enough ANT in the demo wallet for this order, including the slippage allowance.');
  });

  it('USDG quote with balance after, and a blocking reason when short', () => {
    const q = quote({ ...base, sku: sku('h100-eun'), units: 1, hours: 24, method: 'usdg' });
    expect(q.method === 'usdg' && formatUsdg(q.balanceAfter)).toBe('1,780.00 USDG');
    const big = quote({ ...base, sku: sku('h100-eun'), units: 8, hours: 168, method: 'usdg' });
    expect(big.reason).toBe('Not enough USDG in the demo wallet for this order.');
  });

  it('credit quote: capacity, debt and health factor before and after', () => {
    const q = quote({ ...base, sku: sku('h100-eun'), units: 1, hours: 24, method: 'credit' });
    if (q.method !== 'credit') throw new Error('expected credit quote');
    expect(formatUsdg(q.capacityBefore)).toBe('1,020.00 USDG');
    expect(formatUsdg(q.capacityAfter)).toBe('960.00 USDG');
    expect(formatUsdg(q.debtAfter)).toBe('480.00 USDG');
    expect(formatHealthFactor(q.hfBefore)).toBe('4.29');
    expect(formatHealthFactor(q.hfAfter)).toBe('3.75');
    const big = quote({ ...base, sku: sku('h100-eun'), units: 8, hours: 168, method: 'credit' });
    expect(big.reason).toBe('This order exceeds your remaining borrowing capacity of 1,020.00 USDG.');
  });

  it('caps units at min(8, available)', () => {
    expect(maxUnits(sku('h100-eun'), DEMO_PARAMS)).toBe(8);
    expect(maxUnits(sku('b200-eun'), DEMO_PARAMS)).toBe(2);
    expect(maxUnits(sku('b200-mec'), DEMO_PARAMS)).toBe(1);
  });

  it('validates custom durations in whole hours (FR-CHK-01)', () => {
    expect(validateHours('24', 720)).toEqual({ hours: 24, error: '' });
    expect(validateHours('', 720).error).toBe('Enter a duration in whole hours.');
    expect(validateHours('abc', 720).error).toBe('Enter a duration in whole hours.');
    expect(validateHours('1.5', 720).error).toBe('Use whole hours. Escrow releases per hour.');
    expect(validateHours('0', 720).error).toBe('Minimum rental is 1 hour.');
    expect(validateHours('721', 720).error).toBe('Maximum rental in this prototype is 720 hours (30 days).');
  });

  it('computes the landing swap quote: 100 H100-hours in ANT', () => {
    expect(formatToken(tokensForUsd(usd('250'), ANT.priceUsd, 30n))).toBe('0.4095');
  });
});

describe('instance usage and refunds (BR-14)', () => {
  const inst = { startedAt: 0, stoppedAt: null, status: 'active' as const, hours: 24, ratePerHour: usd('2.50'), units: 2, total: usd('120') };

  it('bills ceil(elapsed) hours, minimum 1, and refunds the remainder', () => {
    const u = usage(inst, 25_000, 10_000);
    expect(u.used).toBe(3);
    expect(u.paid).toBe(usd('15'));
    expect(u.refund).toBe(usd('105'));
    expect(u.done).toBe(false);
    expect(usage(inst, 0, 10_000).used).toBe(1);
    expect(usage(inst, 30_000, 10_000).used).toBe(3);
  });

  it('bills nothing while provisioning and caps at the rental length', () => {
    expect(usage({ ...inst, status: 'provisioning' }, 50_000, 10_000).used).toBe(0);
    const over = usage(inst, 500_000, 10_000);
    expect(over.used).toBe(24);
    expect(over.refund).toBe(0n);
    expect(over.done).toBe(true);
  });

  it('escrow simulator: released and remaining for a 24-hour H100 order', () => {
    expect(escrowAt(9, 24, usd('2.50'))).toEqual({ released: usd('22.5'), remaining: usd('37.5'), total: usd('60') });
    expect(escrowAt(24, 24, usd('2.50')).remaining).toBe(0n);
  });
});

describe('marketplace (FR-MKT-01, FR-MKT-02)', () => {
  it('sorts by price ascending by default', () => {
    expect(filterSkus(DEMO_SKUS, defaultMarketFilters()).map((s) => s.id)[0]).toBe('4090-euc');
  });

  it('filters by type, region, max price and availability', () => {
    const f = defaultMarketFilters();
    expect(filterSkus(DEMO_SKUS, { ...f, types: ['B200'] }).map((s) => s.id)).toEqual(['b200-eun', 'b200-mec']);
    expect(filterSkus(DEMO_SKUS, { ...f, types: ['B200'], availableOnly: true }).map((s) => s.id)).toEqual(['b200-eun']);
    expect(filterSkus(DEMO_SKUS, { ...f, region: 'EU-West' })).toHaveLength(2);
    expect(filterSkus(DEMO_SKUS, { ...f, maxPrice: usd('1.0') })).toHaveLength(3);
    expect(filterSkus(DEMO_SKUS, { ...f, maxPrice: usd('0.4') })).toHaveLength(0);
  });

  it('searches by GPU name, memory, provider or region, ignoring case and spacing', () => {
    const f = defaultMarketFilters();
    expect(filterSkus(DEMO_SKUS, { ...f, query: 'h100' }).map((s) => s.id).sort()).toEqual(['h100-aps', 'h100-eun']);
    expect(filterSkus(DEMO_SKUS, { ...f, query: 'rtx4090' }).map((s) => s.id)).toEqual(['4090-euc']);
    expect(filterSkus(DEMO_SKUS, { ...f, query: 'a100 40 gb' }).map((s) => s.id)).toEqual(['a100-aps']);
    expect(filterSkus(DEMO_SKUS, { ...f, query: '  ' })).toHaveLength(DEMO_SKUS.length);
    expect(filterSkus(DEMO_SKUS, { ...f, query: 'tpu' })).toHaveLength(0);
  });

  it('filters by minimum GPU memory', () => {
    const f = defaultMarketFilters();
    expect(filterSkus(DEMO_SKUS, { ...f, minVram: 141 }).map((s) => s.gpu).sort()).toEqual(['B200', 'B200', 'H200']);
    expect(filterSkus(DEMO_SKUS, { ...f, minVram: 0 })).toHaveLength(DEMO_SKUS.length);
  });

  it('sorts by VRAM (price as tie-breaker) and by availability', () => {
    const f = defaultMarketFilters();
    expect(filterSkus(DEMO_SKUS, { ...f, sort: 'vram-desc' }).slice(0, 2).map((s) => s.id)).toEqual(['b200-eun', 'b200-mec']);
    expect(filterSkus(DEMO_SKUS, { ...f, sort: 'avail-desc' })[0]?.id).toBe('l40s-apn');
    expect(filterSkus(DEMO_SKUS, { ...f, sort: 'price-desc' })[0]?.id).toBe('b200-mec');
  });

  it('labels availability: Available, Limited (≤ 25%), Waitlist', () => {
    expect(availability({ available: 14, total: 32 }).label).toBe('Available');
    expect(availability({ available: 2, total: 8 }).label).toBe('Limited');
    expect(availability({ available: 0, total: 4 }).label).toBe('Waitlist');
  });

  it('draws the VRAM glyph grid', () => {
    const g6 = skuGlyph(180);
    expect(g6.n).toBe(6);
    expect(g6.cells.filter(Boolean)).toHaveLength(4);
    const g5 = skuGlyph(80);
    expect(g5.n).toBe(5);
    expect(g5.cells.filter(Boolean)).toHaveLength(9);
    expect(skuGlyph(24).n).toBe(3);
  });
});

describe('history (FR-HIS-01)', () => {
  const row = (id: string, ts: number, type: HistoryEntry['type'], amount: bigint): HistoryEntry => ({
    id, ts, type, ref: id, description: '', method: 'usdg', token: null, tokens: 0n, amount, live: false, refundDestination: null, txHash: null, source: 'demo',
  });
  const rows = [row('a', 1, 'order', -usd('60')), row('b', 3, 'release', usd('5')), row('c', 2, 'refund', usd('80'))];

  it('filters by type and sorts by date or absolute amount', () => {
    expect(filterHistory(rows, 'all', 'ts', 'desc').map((r) => r.id)).toEqual(['b', 'c', 'a']);
    expect(filterHistory(rows, 'all', 'amount', 'desc').map((r) => r.id)).toEqual(['c', 'a', 'b']);
    expect(filterHistory(rows, 'refund', 'ts', 'asc').map((r) => r.id)).toEqual(['c']);
  });
});

describe('fixtures are labelled demo data (BR-24)', () => {
  it('marks every demo record with source "demo"', () => {
    expect(DEMO_SKUS.every((s) => s.source === 'demo')).toBe(true);
    expect(DEMO_TOKENS.every((t) => t.source === 'demo')).toBe(true);
    expect(DEMO_PARAMS.source).toBe('demo');
    expect(DEMO_WALLET.address).not.toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(tokens('1')).toBe(10n ** 18n);
  });
});
