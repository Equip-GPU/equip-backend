/**
 * Inserts the simulated development fixtures. Refuses unless the database marker is `development` or
 * `test` and APP_ENV is local or test. Idempotent (upserts by natural keys).
 */
import { sql } from 'drizzle-orm';
import type pg from 'pg';
import { createDb } from './client';
import { FIXTURE_CHAIN_ID, FIXTURE_FLOAT, FIXTURE_PROVIDERS, FIXTURE_SKUS, FIXTURE_TOKENS } from './fixtures';
import { DatabaseGuardError, readMarker } from './guard';
import { availabilitySnapshots, floatAccounts, providers, skus, tokenPrices, tokens } from './schema';

export async function seedDevFixtures(pool: pg.Pool, appEnv: string, now = new Date()): Promise<{ providers: number; skus: number; tokens: number }> {
  if (appEnv !== 'local' && appEnv !== 'test') throw new DatabaseGuardError('Fixtures can only be seeded with APP_ENV=local or APP_ENV=test');
  const marker = await readMarker(pool);
  if (marker !== 'development' && marker !== 'test') throw new DatabaseGuardError(`Refusing to seed: database marker is ${marker ?? 'missing'}`);
  const db = createDb(pool);
  return db.transaction(async (tx) => {
    const providerIds = new Map<string, string>();
    for (const p of FIXTURE_PROVIDERS) {
      const [row] = await tx.insert(providers).values({
        onchainProviderId: p.onchainProviderId, slug: p.slug, displayName: p.displayName, adapter: 'simulated', mode: 'mock',
        supplyModel: p.supplyModel, payoutAddress: p.payout, status: 'active', sla: { note: 'simulated fixture, no SLA' },
      }).onConflictDoUpdate({ target: providers.slug, set: { displayName: p.displayName, updatedAt: now } }).returning({ id: providers.id });
      if (row) providerIds.set(p.slug, row.id);
    }
    for (const s of FIXTURE_SKUS) {
      const providerId = providerIds.get(s.providerSlug);
      if (!providerId) throw new Error('fixture provider missing');
      const [row] = await tx.insert(skus).values({
        onchainSkuId: s.onchainSkuId, providerId, providerOfferingRef: s.offeringRef, gpuModel: s.gpuModel, vramGb: s.vramGb, vcpu: s.vcpu,
        ramGb: s.ramGb, storage: s.storage, network: s.network, regionCode: s.regionCode, pricePerUnitHour: s.pricePerUnitHour,
        // Fixture provider cost: 80 % of the listing price (illustrative only; real costs come from approved provider pricing).
        providerCostPerHour: (s.pricePerUnitHour * 80n) / 100n,
        maxUnitsPerOrder: 8, status: 'active',
      }).onConflictDoUpdate({ target: skus.onchainSkuId, set: { pricePerUnitHour: s.pricePerUnitHour, status: 'active', updatedAt: now } }).returning({ id: skus.id });
      if (row) await tx.insert(availabilitySnapshots).values({ skuId: row.id, availableUnits: s.available, totalUnits: s.total, observedAt: now, source: 'mock' });
    }
    for (const t of FIXTURE_TOKENS) {
      const [row] = await tx.insert(tokens).values({
        chainId: FIXTURE_CHAIN_ID, address: t.address, symbol: t.symbol, name: t.name, decimals: t.decimals, kind: t.kind,
        paymentEnabled: true, collateralEnabled: t.kind === 'stock_token', status: 'enabled', simulated: true,
        verification: { source: 'simulated fixture', verified: false },
      }).onConflictDoUpdate({ target: [tokens.chainId, tokens.address], set: { updatedAt: now } }).returning({ id: tokens.id });
      if (row) await tx.insert(tokenPrices).values({ tokenId: row.id, priceUsd: sql`${t.priceUsd6.toString()}::numeric / 1000000`, source: 'mock', observedAt: now }).onConflictDoNothing();
    }
    const resellerId = providerIds.get('demo-provider-a');
    if (resellerId) {
      await tx.insert(floatAccounts).values({ providerId: resellerId, exposureCap: FIXTURE_FLOAT.exposureCap, safetyBuffer: FIXTURE_FLOAT.safetyBuffer, lowBalanceThreshold: FIXTURE_FLOAT.lowBalanceThreshold, owner: 'fixture (OQ-55 pending)', status: 'active', approvalRef: 'TEST FIXTURE - not approved' }).onConflictDoNothing();
    }
    return { providers: FIXTURE_PROVIDERS.length, skus: FIXTURE_SKUS.length, tokens: FIXTURE_TOKENS.length };
  });
}
