/**
 * DEVELOPMENT AND TEST FIXTURES ONLY (simulated). Mirrors the approved prototype demo data so the API
 * and the frontend stay comparable. Providers are unnamed simulated providers, prices are placeholders,
 * token addresses are simulated (chain 31337) and never deployed contracts. Not production seeds.
 */
import { DEMO_SKUS, DEMO_TOKENS } from '@equip-gpu/shared/fixtures';
import { keccak256, toHex } from 'viem';

export const FIXTURE_CHAIN_ID = 31337;
const idOf = (s: string) => keccak256(toHex(`equip-fixture:${s}`));
const simAddr = (s: string) => `0x${keccak256(toHex(`equip-fixture-address:${s}`)).slice(26)}` as `0x${string}`;

export const FIXTURE_PROVIDERS = [
  { slug: 'demo-provider-a', displayName: 'Demo provider A', supplyModel: 'reseller' as const, payout: simAddr('ops-wallet') },
  { slug: 'demo-provider-b', displayName: 'Demo provider B', supplyModel: 'direct_usdg' as const, payout: simAddr('host-b-payout') },
].map((p) => ({ ...p, onchainProviderId: idOf(p.slug) }));

export const FIXTURE_SKUS = DEMO_SKUS.map((s) => ({
  slug: s.id,
  onchainSkuId: idOf(`sku:${s.id}`),
  providerSlug: s.provider === 'Demo provider A' ? 'demo-provider-a' : 'demo-provider-b',
  offeringRef: `sim-${s.id}`,
  gpuModel: s.gpu, vramGb: s.vramGb, vcpu: s.vcpu, ramGb: s.ramGb, storage: s.disk, network: s.network, regionCode: s.region,
  pricePerUnitHour: s.pricePerHour,
  available: s.available, total: s.total,
}));

export const FIXTURE_TOKENS = [
  { symbol: 'USDG', name: 'Mock USDG (simulated)', decimals: 6, kind: 'stablecoin' as const, address: simAddr('usdg'), priceUsd6: 1_000_000n },
  ...DEMO_TOKENS.map((t) => ({ symbol: t.symbol, name: `Mock ${t.symbol} (simulated)`, decimals: 18, kind: 'stock_token' as const, address: simAddr(t.symbol), priceUsd6: t.priceUsd })),
];

/** Proposal values for tests only (OQ-55): exposure cap 1,000 USDG, buffer 50 USDG. Not approved defaults. */
export const FIXTURE_FLOAT = { exposureCap: 1_000_000_000n, safetyBuffer: 50_000_000n, lowBalanceThreshold: 200_000_000n };
