// CLI: seed simulated development fixtures (APP_ENV local|test and marker development|test only).
import { createPool, loadRootEnv, seedDevFixtures, type SslMode } from '../src/index';

loadRootEnv();
const url = process.env.DATABASE_URL_MIGRATOR;
if (!url) { process.stderr.write('DATABASE_URL_MIGRATOR is not set.\n'); process.exit(2); }
const pool = createPool({ url, sslMode: (process.env.DATABASE_SSL_MODE as SslMode | undefined) ?? 'verify-full', caPath: process.env.DATABASE_SSL_CA_PATH, max: 1, applicationName: 'equip-seed' });
try {
  const r = await seedDevFixtures(pool, process.env.APP_ENV ?? '');
  process.stdout.write(`Seeded simulated fixtures: ${r.providers} providers, ${r.skus} SKUs, ${r.tokens} tokens.\n`);
} catch (e) {
  process.stderr.write(`Seeding failed: ${e instanceof Error ? e.message : 'unknown error'}\n`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
