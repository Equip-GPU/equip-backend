/**
 * `pnpm demo:lifecycle` — local backend-only acceptance run (subphase 2.19) against the dedicated test
 * database (TEST_DATABASE_URL, marker `test`). Resets the `equip` schema, then runs the happy path and
 * failure/recovery scenarios with simulated chain and provider. Writes an evidence summary JSON.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { openTestDatabase, resetAndMigrate } from '@equip-gpu/db/testing';
import { REPO_ROOT } from '@equip-gpu/server';
import { createHarness } from './harness';
import { crashBeforePersist, expiryDuringDowntime, happyPath, orphanSafety, reorgBeforeStart } from './scenarios';

const scenarios = { happyPath, crashBeforePersist, reorgBeforeStart, expiryDuringDowntime, orphanSafety };
const results: Array<{ scenario: string; ok: boolean; steps: unknown[]; error?: string }> = [];
const t = await openTestDatabase();
for (const [name, fn] of Object.entries(scenarios)) {
  process.stdout.write(`\n=== ${name} (simulated) ===\n`);
  await resetAndMigrate(t);
  const h = await createHarness(t, undefined, true);
  try {
    await fn(h);
    results.push({ scenario: name, ok: true, steps: h.steps });
  } catch (e) {
    results.push({ scenario: name, ok: false, steps: h.steps, error: e instanceof Error ? e.message : String(e) });
    process.stdout.write(`FAILED: ${e instanceof Error ? e.message : String(e)}\n`);
  }
}
await t.pool.end();
const dir = `${REPO_ROOT}docs/evidence/phase-2`;
mkdirSync(dir, { recursive: true });
writeFileSync(`${dir}/lifecycle-demo.json`, `${JSON.stringify({ generatedAt: new Date().toISOString(), simulated: true, results }, null, 2)}\n`);
const failed = results.filter((r) => !r.ok).length;
process.stdout.write(`\n${results.length - failed}/${results.length} scenarios passed. Evidence: docs/evidence/phase-2/lifecycle-demo.json\n`);
process.exit(failed ? 1 : 0);
