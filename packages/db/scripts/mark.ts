// CLI: mark the database behind DATABASE_URL_MIGRATOR as development|test|staging|production.
// Usage: pnpm db:mark -- --env test [--project-ref <ref>] --confirm
// The Supabase project ref is derived from the URL and recorded in the marker, so destructive test
// helpers can verify that the marker belongs to the project they are about to reset (ADR-78).
// Relabelling a staging database as test/development additionally needs --allow-downgrade-from-staging.
import { createPool, DB_ENVIRONMENTS, loadRootEnv, supabaseProjectRef, writeMarker, type DbEnvironment, type SslMode } from '../src/index';

loadRootEnv();
const args = process.argv.slice(2);
const valueOf = (flag: string): string | undefined => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};
const env = valueOf('--env') as DbEnvironment | undefined;
if (!env || !DB_ENVIRONMENTS.includes(env) || !args.includes('--confirm')) {
  process.stderr.write('Usage: pnpm db:mark -- --env <development|test|staging|production> [--project-ref <ref>] --confirm\n');
  process.exit(2);
}
const url = process.env.DATABASE_URL_MIGRATOR;
if (!url) { process.stderr.write('DATABASE_URL_MIGRATOR is not set.\n'); process.exit(2); }
const derived = supabaseProjectRef(url);
const given = valueOf('--project-ref')?.toLowerCase();
if (given && derived && given !== derived) {
  process.stderr.write('--project-ref does not match the project reached by DATABASE_URL_MIGRATOR. Nothing was changed.\n');
  process.exit(2);
}
const projectRef = derived ?? given ?? null;
if (env === 'test' && !projectRef) {
  process.stderr.write('A test marker needs an identifiable Supabase project ref. Nothing was changed.\n');
  process.exit(2);
}
const pool = createPool({ url, sslMode: (process.env.DATABASE_SSL_MODE as SslMode | undefined) ?? 'verify-full', caPath: process.env.DATABASE_SSL_CA_PATH, max: 1, applicationName: 'equip-mark' });
try {
  await writeMarker(pool, env, 'db:mark CLI', { projectRef, allowStagingDowngrade: args.includes('--allow-downgrade-from-staging') });
  const host = new URL(url).hostname;
  process.stdout.write(`Database on ${host} marked as "${env}"${projectRef ? ' (project ref recorded)' : ''}.\n`);
} catch (e) {
  process.stderr.write(`Marking failed: ${e instanceof Error ? e.message : 'unknown error'}\n`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
