/**
 * DEMO DATA reproduced from the approved prototype (`index-v2.html`, "Demo data" block).
 *
 * Every value here is illustrative: providers are unnamed ("Demo provider A/B"), prices are
 * placeholders below real provider list prices (PRD.md RSK-16), and protocol parameters are
 * prototype placeholders (OQ-10). Nothing in this module may be presented as live data; every
 * record carries `source: 'demo'`.
 */
import type { CreditPosition, ProtocolParams, ReferenceGpu, Sku, StockToken, WalletAccount } from '../domain';
import { tokens, usd } from '../money';

/** Prototype placeholders: fee 7.5%, spread 0.30%, max LTV 60%, liquidation 75%, APR 8.4%. */
export const DEMO_PARAMS: ProtocolParams = {
  feeBps: 750n,
  swapSpreadBps: 30n,
  maxLtvBps: 6000n,
  liquidationBps: 7500n,
  borrowAprBps: 840n,
  maxUnitsPerOrder: 8,
  maxOrderHours: 720,
  slippagePresetsBps: [50n, 100n, 200n],
  source: 'demo',
};

/** Real milliseconds per simulated instance-hour on the demo clock. */
export const DEMO_HOUR_MS = 10_000;

/** Reference GPU for GPI (BR-13): H100 80GB at the cheapest demo listing. */
export const DEMO_REFERENCE: ReferenceGpu = { gpu: 'H100', label: 'H100 80GB', pricePerHour: usd('2.50'), source: 'demo' };

/** Reference GPU options of the public GPI calculator (demo prices, editable by the user). */
export const DEMO_REFERENCE_OPTIONS: readonly ReferenceGpu[] = [
  DEMO_REFERENCE,
  { gpu: 'A100', label: 'A100 80GB', pricePerHour: usd('1.35'), source: 'demo' },
  { gpu: 'B200', label: 'B200 180GB', pricePerHour: usd('5.40'), source: 'demo' },
];

const DEMO_PRICE_AT = 0;

/** Illustrative tickers; prices are demo values, not market data. */
export const DEMO_TOKENS: readonly StockToken[] = [
  { symbol: 'ANT', decimals: 18, priceUsd: usd('612.40'), priceAt: DEMO_PRICE_AT, source: 'demo' },
  { symbol: 'NVDA', decimals: 18, priceUsd: usd('148.30'), priceAt: DEMO_PRICE_AT, source: 'demo' },
  { symbol: 'AMD', decimals: 18, priceUsd: usd('121.75'), priceAt: DEMO_PRICE_AT, source: 'demo' },
];

const sku = (s: Omit<Sku, 'source' | 'pricePerHour'> & { price: string }): Sku => {
  const { price, ...rest } = s;
  return { ...rest, pricePerHour: usd(price), source: 'demo' };
};

export const DEMO_SKUS: readonly Sku[] = [
  sku({ id: 'h100-eun', gpu: 'H100', vramGb: 80, region: 'EU-North', provider: 'Demo provider A', price: '2.50', available: 14, total: 32, vcpu: 24, ramGb: 192, disk: '1 TB NVMe', network: '10 Gbps' }),
  sku({ id: 'h100-aps', gpu: 'H100', vramGb: 80, region: 'AP-Southeast', provider: 'Demo provider B', price: '2.72', available: 3, total: 16, vcpu: 24, ramGb: 192, disk: '1 TB NVMe', network: '10 Gbps' }),
  sku({ id: 'a100-euw', gpu: 'A100', vramGb: 80, region: 'EU-West', provider: 'Demo provider A', price: '1.35', available: 22, total: 40, vcpu: 16, ramGb: 128, disk: '512 GB NVMe', network: '10 Gbps' }),
  sku({ id: 'a100-aps', gpu: 'A100', vramGb: 40, region: 'AP-Southeast', provider: 'Demo provider B', price: '0.98', available: 9, total: 24, vcpu: 12, ramGb: 96, disk: '512 GB NVMe', network: '5 Gbps' }),
  sku({ id: 'b200-eun', gpu: 'B200', vramGb: 180, region: 'EU-North', provider: 'Demo provider A', price: '5.40', available: 2, total: 8, vcpu: 32, ramGb: 384, disk: '2 TB NVMe', network: '25 Gbps' }),
  sku({ id: 'b200-mec', gpu: 'B200', vramGb: 180, region: 'ME-Central', provider: 'Demo provider B', price: '5.85', available: 0, total: 4, vcpu: 32, ramGb: 384, disk: '2 TB NVMe', network: '25 Gbps' }),
  sku({ id: 'h200-euw', gpu: 'H200', vramGb: 141, region: 'EU-West', provider: 'Demo provider A', price: '3.60', available: 4, total: 12, vcpu: 24, ramGb: 256, disk: '1 TB NVMe', network: '10 Gbps' }),
  sku({ id: 'l40s-apn', gpu: 'L40S', vramGb: 48, region: 'AP-Northeast', provider: 'Demo provider B', price: '0.86', available: 30, total: 48, vcpu: 12, ramGb: 96, disk: '512 GB NVMe', network: '5 Gbps' }),
  sku({ id: '4090-euc', gpu: 'RTX 4090', vramGb: 24, region: 'EU-Central', provider: 'Demo provider A', price: '0.42', available: 18, total: 36, vcpu: 8, ramGb: 64, disk: '256 GB NVMe', network: '1 Gbps' }),
];

/** SKUs shown in the landing marketplace preview, in order. */
export const LANDING_PREVIEW_SKU_IDS = ['h100-eun', 'a100-euw', 'b200-eun'] as const;

/** Demo wallet. The address is deliberately not a valid hex address. */
export const DEMO_WALLET: WalletAccount = {
  connected: false,
  address: '0xD3M0…4663',
  balances: {
    tokens: { ANT: tokens('1.2'), NVDA: tokens('4.5'), AMD: tokens('2') },
    usdg: usd('1840'),
  },
  source: 'demo',
};

export const DEMO_CREDIT: CreditPosition = { collateralUsd: usd('2400'), debtUsdg: usd('420'), source: 'demo' };

/** Seed orders from the prototype: [id, skuId, units, hours, hours ago, method, token, status]. */
export const DEMO_SEED_ORDERS = [
  ['EQP-D-0003', 'h100-eun', 1, 24, 7.4, 'stocks', 'ANT', 'active'],
  ['EQP-D-0002', 'a100-euw', 2, 72, 30.2, 'credit', null, 'active'],
  ['EQP-D-0001', 'l40s-apn', 1, 12, 40, 'usdg', null, 'completed'],
] as const;
