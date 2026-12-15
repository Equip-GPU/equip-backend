/**
 * Per-service login least privilege (ADR-52, Phase 3.18), verified by AUTHENTICATING as each login against
 * the isolated test project, not by SET ROLE under a privileged connection. Uses temporary role names
 * and random passwords, and drops the roles afterwards.
 */
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dropServiceLogin, loginUrl, provisionServiceLogin, SERVICE_LOGINS } from '../src/logins';
import { openTestDatabase, resetAndMigrate, type TestDatabase } from '../src/testing';
import { createPool, type SslMode } from '../src/client';
import { resolveFromRepoRoot } from '../src/env-file';

let t: TestDatabase;
const suffix = randomBytes(3).toString('hex');
const logins = { api: `equip_api_login_t${suffix}`, worker: `equip_worker_login_t${suffix}` };
const passwords = { api: randomBytes(24).toString('base64url'), worker: randomBytes(24).toString('base64url') };
const pools: pg.Pool[] = [];

function connect(service: 'api' | 'worker') {
  const p = createPool({
    url: loginUrl(process.env.TEST_DATABASE_URL!, logins[service], passwords[service]), sslMode: (process.env.DATABASE_SSL_MODE as SslMode | undefined) ?? 'verify-full',
    caPath: process.env.DATABASE_SSL_CA_PATH ? resolveFromRepoRoot(process.env.DATABASE_SSL_CA_PATH) : undefined, max: 1, applicationName: `equip-login-test-${service}`,
  });
  pools.push(p);
  return p;
}

async function code(p: pg.Pool, sql: string): Promise<string | null> {
  const c = await p.connect();
  try {
    await c.query('begin');
    await c.query(sql);
    await c.query('rollback');
    return null;
  } catch (e) {
    await c.query('rollback').catch(() => undefined);
    return (e as { code?: string }).code ?? 'error';
  } finally {
    c.release();
  }
}

describe('per-service database logins', () => {
  beforeAll(async () => {
    t = await openTestDatabase();
    await resetAndMigrate(t);
    await provisionServiceLogin(t.pool, logins.api, SERVICE_LOGINS.api.roles, passwords.api);
    await provisionServiceLogin(t.pool, logins.worker, SERVICE_LOGINS.worker.roles, passwords.worker);
  });
  afterAll(async () => {
    for (const p of pools) await p.end().catch(() => undefined);
    await dropServiceLogin(t.pool, logins.api);
    await dropServiceLogin(t.pool, logins.worker);
    await t.pool.end();
  });

  it('authenticates as each login with no direct table privileges', async () => {
    for (const s of ['api', 'worker'] as const) {
      const p = connect(s);
      const r = await p.query<{ u: string }>('select current_user u');
      expect(r.rows[0]!.u).toBe(logins[s]);
      expect(await code(p, 'select 1 from equip.orders limit 1')).toBe('42501');
      expect(await code(p, 'create table equip.should_not_exist (id int)')).toBe('42501');
    }
  });

  it('api login can act only as its own roles', async () => {
    const p = connect('api');
    expect(await code(p, 'set local role app_api; select 1 from equip.skus limit 1')).toBeNull();
    expect(await code(p, 'set local role app_public; select 1 from equip.skus limit 1')).toBeNull();
    expect(await code(p, 'set local role app_worker')).toBe('42501');
    expect(await code(p, 'set local role app_indexer')).toBe('42501');
    expect(await code(p, 'set local role postgres')).toBe('42501');
  });

  it('worker login can act only as worker and indexer', async () => {
    const p = connect('worker');
    expect(await code(p, 'set local role app_worker; select 1 from equip.jobs limit 1')).toBeNull();
    expect(await code(p, 'set local role app_indexer; select 1 from equip.chain_events limit 1')).toBeNull();
    expect(await code(p, 'set local role app_api')).toBe('42501');
    expect(await code(p, 'set local role app_admin')).toBe('42501');
    expect(await code(p, 'set local role app_auth')).toBe('42501');
  });

  it('rejects a wrong password', async () => {
    const bad = createPool({ url: loginUrl(process.env.TEST_DATABASE_URL!, logins.api, 'wrong-password-wrong-password'), sslMode: (process.env.DATABASE_SSL_MODE as SslMode | undefined) ?? 'verify-full', caPath: process.env.DATABASE_SSL_CA_PATH ? resolveFromRepoRoot(process.env.DATABASE_SSL_CA_PATH) : undefined, max: 1, applicationName: 'equip-login-test-bad' });
    pools.push(bad);
    await expect(bad.query('select 1')).rejects.toThrow();
  });
});
