/**
 * `pnpm demo:chain-lifecycle`: runs the real-EVM scenarios once against the isolated test database and a
 * private Anvil node, then writes docs/evidence/phase-3/anvil-lifecycle.json. Real EVM transactions on a
 * local chain + SIMULATED GPU supply + MOCK tokens. No public network, no paid resources.
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { openTestDatabase, resetAndMigrate } from '@equip-gpu/db/testing';
import { startAnvilWithDeployment, REPO_ROOT } from '@equip-gpu/chain/anvil-testing';
import { createChainHarness } from './chain-harness';
import { chainReorg, directBypass, provisioningFailure, startTimeout, stockLifecycle, usdgLifecycle } from './chain-scenarios';

const scenarios = { usdgLifecycle, stockLifecycle, provisioningFailure, startTimeout, chainReorg, directBypass } as const;
const results: Array<{ scenario: string; ok: boolean; durationMs: number; steps: unknown[]; result?: unknown; error?: string }> = [];
const t = await openTestDatabase();
const onlyIdx = process.argv.indexOf('--only');
const only = onlyIdx >= 0 ? process.argv[onlyIdx + 1]?.split(',') : undefined;
for (const [name, fn] of Object.entries(scenarios)) {
  if (only && !only.includes(name)) continue;
  const started = Date.now();
  await resetAndMigrate(t);
  const anvil = await startAnvilWithDeployment();
  const h = await createChainHarness(t, anvil, true);
  process.stdout.write(`\n== ${name}\n`);
  try {
    const result = await fn(h);
    results.push({ scenario: name, ok: true, durationMs: Date.now() - started, steps: h.steps, result });
  } catch (e) {
    results.push({ scenario: name, ok: false, durationMs: Date.now() - started, steps: h.steps, error: e instanceof Error ? e.message : String(e) });
  } finally {
    await anvil.stop();
  }
}
await t.pool.end();
const out = only ? `/tmp/equip-anvil-lifecycle-${only.join('-')}.json` : `${REPO_ROOT}/docs/evidence/phase-3/anvil-lifecycle.json`;
mkdirSync(`${REPO_ROOT}/docs/evidence/phase-3`, { recursive: true });
writeFileSync(out, `${JSON.stringify({
  generatedAt: new Date().toISOString(),
  environment: 'Local Anvil 31337 (real EVM, Foundry-deployed candidate-v1) + Supabase test DB + SimulatedProvider (simulated GPU) + mock tokens',
  notRealGpu: true, notPublicNetwork: true, results,
}, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v), 2)}\n`);
process.stdout.write(`\n${results.filter((r) => r.ok).length}/${results.length} scenarios passed. Evidence: ${out}\n`);
process.exit(results.every((r) => r.ok) ? 0 : 1);
