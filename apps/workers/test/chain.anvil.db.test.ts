/**
 * Real-EVM lifecycle on the Supabase test database (Phase 3.10-3.12): Anvil + Foundry-deployed
 * candidate-v1 contracts + viem transport + indexer + signer manager + SimulatedProvider (simulated GPU).
 * Requires TEST_DATABASE_URL (isolated test project) and Foundry; skips with a reason otherwise.
 */
import { openTestDatabase, resetAndMigrate, type TestDatabase } from '@equip-gpu/db/testing';
import { anvilAvailable, startAnvilWithDeployment, type AnvilHarness } from '@equip-gpu/chain/anvil-testing';
import { afterAll, afterEach, beforeEach, describe, it } from 'vitest';
import { createChainHarness, type ChainHarness } from '../src/demo/chain-harness';
import { chainReorg, directBypass, provisioningFailure, startTimeout, stockLifecycle, usdgLifecycle } from '../src/demo/chain-scenarios';

const run = anvilAvailable() ? describe : describe.skip;
if (!anvilAvailable()) process.stderr.write('Skipping real-EVM lifecycle tests: Foundry (anvil/forge) is not installed.\n');

run('real EVM (Anvil) + simulated GPU lifecycle', () => {
  let t: TestDatabase;
  let anvil: AnvilHarness;
  let h: ChainHarness;
  beforeEach(async () => {
    t = await openTestDatabase();
    await resetAndMigrate(t);
    anvil = await startAnvilWithDeployment();
    h = await createChainHarness(t, anvil);
  });
  // openTestDatabase() returns a shared pool; stop only this test's Anvil node here and end the pool once.
  afterEach(async () => { await anvil?.stop(); });
  afterAll(async () => { await t?.pool.end().catch(() => undefined); });

  it('USDG checkout → permit → escrow → provisioning → confirmStart → release → stop → refund → settlement reconciled', async () => { await usdgLifecycle(h); });
  it('mock stock-token checkout swaps MockANT into mUSDG atomically through PayRouter', async () => { await stockLifecycle(h); });
  it('provider failure before readiness is cancelled on-chain with a full refund', async () => { await provisioningFailure(h); });
  it('start timeout lets the buyer cancel for a full refund', async () => { await startTimeout(h); });
  it('real reorg invalidates and re-includes an indexed order without duplication', async () => { await chainReorg(h); });
  it('direct contract call with a forged permit is rejected on-chain', async () => { await directBypass(h); });
});
