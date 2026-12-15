/**
 * Exports the simulated catalog fixtures (packages/db/src/fixtures.ts) into a JSON file consumed by the
 * Foundry deployment scripts, so on-chain SKU ids and prices match the database seed exactly.
 * TESTNET AND LOCAL FIXTURES ONLY: placeholder prices, simulated providers, no commercial partnership.
 *
 * Usage: pnpm chain:fixtures
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FIXTURE_PROVIDERS, FIXTURE_SKUS } from '../../db/src/fixtures.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const out = resolve(root, 'contracts/deployments/fixtures/catalog.json');

const providerIndex = new Map(FIXTURE_PROVIDERS.map((p, i) => [p.slug, i]));
const catalog = {
  note: 'TESTNET/LOCAL FIXTURE ONLY. Generated from packages/db/src/fixtures.ts by packages/chain/scripts/export-fixtures.mts. Do not edit by hand.',
  providerIds: FIXTURE_PROVIDERS.map((p) => p.onchainProviderId),
  providerSupplyModels: FIXTURE_PROVIDERS.map((p) => (p.supplyModel === 'reseller' ? 0 : 1)),
  providerUris: FIXTURE_PROVIDERS.map((p) => `equip-fixture://provider/${p.slug}`),
  skuIds: FIXTURE_SKUS.map((s) => s.onchainSkuId),
  skuProviderIndex: FIXTURE_SKUS.map((s) => {
    const i = providerIndex.get(s.providerSlug);
    if (i === undefined) throw new Error(`unknown provider ${s.providerSlug}`);
    return i;
  }),
  skuPrices: FIXTURE_SKUS.map((s) => s.pricePerUnitHour.toString()),
  skuGpuTypes: FIXTURE_SKUS.map((s) => `${s.gpuModel}-${s.vramGb}GB`),
  skuMaxUnits: FIXTURE_SKUS.map(() => 8),
  skuSlugs: FIXTURE_SKUS.map((s) => s.slug),
};
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, `${JSON.stringify(catalog, null, 2)}\n`);
process.stdout.write(`Wrote ${FIXTURE_SKUS.length} SKUs and ${FIXTURE_PROVIDERS.length} providers to contracts/deployments/fixtures/catalog.json\n`);
