// CLI: create or update the per-service database logins (ADR-52). Run as the migrator user.
// Passwords are read from DB_LOGIN_API_PASSWORD and DB_LOGIN_WORKER_PASSWORD (ignored .env; >= 24 chars)
// and are never printed. Then set DATABASE_URL (API) and DATABASE_URL_WORKER (worker) to these logins.
import { createPool, loadRootEnv, provisionServiceLogin, resolveFromRepoRoot, SERVICE_LOGINS, type SslMode } from '../src/index';

loadRootEnv();
const url = process.env.DATABASE_URL_MIGRATOR;
const apiPw = process.env.DB_LOGIN_API_PASSWORD;
const workerPw = process.env.DB_LOGIN_WORKER_PASSWORD;
if (!url || !apiPw || !workerPw) { process.stderr.write('Required: DATABASE_URL_MIGRATOR, DB_LOGIN_API_PASSWORD, DB_LOGIN_WORKER_PASSWORD.\n'); process.exit(2); }
if (process.env.APP_ENV === 'production' && process.env.ALLOW_PRODUCTION_MIGRATIONS !== 'true') { process.stderr.write('Refusing to change production roles without ALLOW_PRODUCTION_MIGRATIONS=true.\n'); process.exit(2); }
const pool = createPool({ url, sslMode: (process.env.DATABASE_SSL_MODE as SslMode | undefined) ?? 'verify-full', caPath: process.env.DATABASE_SSL_CA_PATH ? resolveFromRepoRoot(process.env.DATABASE_SSL_CA_PATH) : undefined, max: 1, applicationName: 'equip-provision-logins' });
try {
  await provisionServiceLogin(pool, SERVICE_LOGINS.api.login, SERVICE_LOGINS.api.roles, apiPw);
  await provisionServiceLogin(pool, SERVICE_LOGINS.worker.login, SERVICE_LOGINS.worker.roles, workerPw);
  process.stdout.write(`Provisioned ${SERVICE_LOGINS.api.login} (${SERVICE_LOGINS.api.roles.join(', ')}) and ${SERVICE_LOGINS.worker.login} (${SERVICE_LOGINS.worker.roles.join(', ')}).\n`);
} catch (e) {
  process.stderr.write(`Provisioning failed: ${e instanceof Error ? e.message : 'unknown error'}\n`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
