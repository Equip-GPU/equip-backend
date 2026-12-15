// CLI: NON-DESTRUCTIVE verification of the per-service database logins (ADR-52/ADR-72). Authenticates as
// each login and checks least privilege: not superuser, NOINHERIT, no BYPASSRLS, no direct table access,
// SET ROLE only into its own application roles, TLS verified. Every probe runs inside a transaction that is
// rolled back; nothing is written. Never prints passwords or connection strings.
//
// Login URLs: DATABASE_URL (API) and DATABASE_URL_WORKER (worker) when they are set; otherwise they are
// derived from DATABASE_URL_MIGRATOR (same host/port/database) with DB_LOGIN_API_PASSWORD and
// DB_LOGIN_WORKER_PASSWORD, which is how `pnpm db:provision-logins` creates them.
import type pg from 'pg';
import { createPool, loadRootEnv, loginUrl, resolveFromRepoRoot, SERVICE_LOGINS, type ServiceName, type SslMode } from '../src/index';

loadRootEnv();
const ALL_ROLES = ['app_auth', 'app_api', 'app_public', 'app_worker', 'app_indexer', 'app_admin'] as const;
const migrator = process.env.DATABASE_URL_MIGRATOR;
const sslMode = (process.env.DATABASE_SSL_MODE as SslMode | undefined) ?? 'verify-full';
const caPath = process.env.DATABASE_SSL_CA_PATH ? resolveFromRepoRoot(process.env.DATABASE_SSL_CA_PATH) : undefined;

function urlFor(service: ServiceName): { url: string; source: string } | null {
  const explicit = service === 'api' ? process.env.DATABASE_URL : process.env.DATABASE_URL_WORKER;
  if (explicit) return { url: explicit, source: service === 'api' ? 'DATABASE_URL' : 'DATABASE_URL_WORKER' };
  const pw = service === 'api' ? process.env.DB_LOGIN_API_PASSWORD : process.env.DB_LOGIN_WORKER_PASSWORD;
  if (!migrator || !pw) return null;
  return { url: loginUrl(migrator, SERVICE_LOGINS[service].login, pw), source: `DATABASE_URL_MIGRATOR + ${service === 'api' ? 'DB_LOGIN_API_PASSWORD' : 'DB_LOGIN_WORKER_PASSWORD'}` };
}

async function canSetRole(c: pg.PoolClient, role: string): Promise<boolean> {
  await c.query('begin');
  try {
    await c.query(`set local role ${role}`);
    return true;
  } catch {
    return false;
  } finally {
    await c.query('rollback').catch(() => undefined);
  }
}

let failures = 0;
const check = (ok: boolean, label: string) => {
  process.stdout.write(`  ${ok ? 'OK  ' : 'FAIL'} ${label}\n`);
  if (!ok) failures++;
};

for (const service of ['api', 'worker'] as const) {
  const expected = SERVICE_LOGINS[service];
  const target = urlFor(service);
  process.stdout.write(`\n${service} (${expected.login})\n`);
  if (!target) {
    process.stdout.write(`  SKIP no credentials: set ${service === 'api' ? 'DATABASE_URL or DB_LOGIN_API_PASSWORD' : 'DATABASE_URL_WORKER or DB_LOGIN_WORKER_PASSWORD'} (see ENV_SETUP.local.md §6.5)\n`);
    failures++;
    continue;
  }
  process.stdout.write(`  source: ${target.source}\n`);
  const pool = createPool({ url: target.url, sslMode, caPath, max: 1, applicationName: `equip-verify-${service}` });
  try {
    const c = await pool.connect();
    try {
      const tls = (c as unknown as { connection?: { stream?: { encrypted?: boolean; authorized?: boolean } } }).connection?.stream;
      check(Boolean(tls?.encrypted && tls.authorized) || sslMode !== 'verify-full', `TLS ${tls?.encrypted ? 'encrypted' : 'not encrypted'}, certificate ${tls?.authorized ? 'verified' : 'not verified'}`);
      const who = await c.query<{ u: string; sup: boolean; inh: boolean; bypass: boolean; createdb: boolean; createrole: boolean }>(
        `select current_user u, rolsuper sup, rolinherit inh, rolbypassrls bypass, rolcreatedb createdb, rolcreaterole createrole from pg_roles where rolname = current_user`);
      const r = who.rows[0]!;
      check(r.u === expected.login, `authenticated as ${r.u}`);
      check(!r.sup && !r.inh && !r.bypass && !r.createdb && !r.createrole, 'not superuser, NOINHERIT, no BYPASSRLS/CREATEDB/CREATEROLE');
      await c.query('begin');
      let direct = false;
      try {
        await c.query('select 1 from equip.orders limit 1');
        direct = true;
      } catch {
        direct = false;
      } finally {
        await c.query('rollback').catch(() => undefined);
      }
      check(!direct, 'no direct table privilege without SET ROLE');
      for (const role of ALL_ROLES) {
        const own = (expected.roles as readonly string[]).includes(role);
        const can = await canSetRole(c, role);
        check(can === own, `${own ? 'can' : 'cannot'} SET ROLE ${role}`);
      }
      check(!(await canSetRole(c, 'postgres')), 'cannot SET ROLE postgres');
    } finally {
      c.release();
    }
  } catch (e) {
    check(false, `connection failed: ${e instanceof Error ? e.message.replace(/postgres(ql)?:\/\/\S+/g, '<url>') : 'unknown error'}`);
  } finally {
    await pool.end();
  }
}
process.stdout.write(`\n${failures === 0 ? 'OK: per-service logins verified (read-only)' : `${failures} check(s) failed or skipped`}\n`);
process.exitCode = failures === 0 ? 0 : 1;
