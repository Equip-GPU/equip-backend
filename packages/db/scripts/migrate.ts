// CLI: apply migrations with DATABASE_URL_MIGRATOR (forward-only, guarded). Prints no secrets.
import { createPool, loadRootEnv, runMigrations, type SslMode } from '../src/index';

loadRootEnv();
const url = process.env.DATABASE_URL_MIGRATOR;
if (!url) {
  process.stderr.write('DATABASE_URL_MIGRATOR is not set. See ENV_SETUP.local.md.\n');
  process.exit(2);
}
const pool = createPool({ url, sslMode: (process.env.DATABASE_SSL_MODE as SslMode | undefined) ?? 'verify-full', caPath: process.env.DATABASE_SSL_CA_PATH, max: 1, applicationName: 'equip-migrator', statementTimeoutMs: 120_000 });
try {
  await runMigrations(pool, { allowProduction: process.env.ALLOW_PRODUCTION_MIGRATIONS === 'true' });
  process.stdout.write('Migrations applied.\n');
} catch (e) {
  process.stderr.write(`Migration failed: ${e instanceof Error ? e.message : 'unknown error'}\n`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
