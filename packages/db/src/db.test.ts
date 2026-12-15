import { describe, expect, it } from 'vitest';
import { assertMarkerTransition, assertMigrationAllowed, assertNoPersistentChainRows, assertTestMarker, assertTestPreconditions, dbIdentity, parseRefList, supabaseProjectRef } from './guard';
import { beginWithRetry, isTransientDbError, poolConfig } from './client';
import { addr, u256 } from './types';
import { getTableConfig } from 'drizzle-orm/pg-core';
import * as schema from './schema';

describe('database guards (static)', () => {
  const ok = { testUrl: 'postgresql://postgres.ref1:x@aws-0-eu.pooler.supabase.com:5432/postgres', devUrl: 'postgresql://postgres.ref2:x@aws-0-eu.pooler.supabase.com:5432/postgres', appEnv: 'test', allowReset: 'true', disposableRefs: 'ref1', protectedRefs: 'ref2,refprod' };
  it('requires TEST_DATABASE_URL, APP_ENV=test and ALLOW_TEST_DB_RESET=true', () => {
    expect(() => assertTestPreconditions({ ...ok, testUrl: undefined })).toThrow(/TEST_DATABASE_URL not configured/);
    expect(() => assertTestPreconditions({ ...ok, appEnv: 'local' })).toThrow(/APP_ENV/);
    expect(() => assertTestPreconditions({ ...ok, allowReset: undefined })).toThrow(/ALLOW_TEST_DB_RESET/);
    expect(assertTestPreconditions(ok)).toEqual({ url: ok.testUrl, projectRef: 'ref1' });
  });
  it('refuses a test URL that points at the development database (same pooler project)', () => {
    expect(() => assertTestPreconditions({ ...ok, devUrl: ok.testUrl.replace(':x@', ':other@') })).toThrow(/different database/);
    expect(dbIdentity(ok.testUrl)).not.toBe(dbIdentity(ok.devUrl));
  });
  it('identifies a Supabase project across direct host, session/transaction pooler and service logins', () => {
    const same = [
      'postgresql://postgres.ref1:a@aws-0-eu.pooler.supabase.com:5432/postgres',
      'postgresql://postgres.ref1:b@aws-0-eu.pooler.supabase.com:6543/postgres',
      'postgresql://equip_api_login.ref1:c@aws-0-eu.pooler.supabase.com:5432/postgres',
      'postgresql://postgres:d@db.ref1.supabase.co:5432/postgres',
    ].map(dbIdentity);
    expect(new Set(same).size).toBe(1);
    expect(dbIdentity('postgresql://postgres.ref2:a@aws-0-eu.pooler.supabase.com:6543/postgres')).not.toBe(same[0]);
    expect(dbIdentity('postgresql://u:p@127.0.0.1:5433/equip')).toBe('loopback:5433/equip');
  });
  it('refuses tests when the runtime API or worker URL reaches the test project (any port or login)', () => {
    const api = ok.testUrl.replace('postgres.ref1', 'equip_api_login.ref1').replace(':5432', ':6543');
    expect(() => assertTestPreconditions({ ...ok, devUrl: api })).toThrow(/DATABASE_URL/);
    expect(() => assertTestPreconditions({ ...ok, devUrl: undefined, workerUrl: ok.testUrl.replace('postgres.ref1', 'equip_worker_login.ref1') })).toThrow(/DATABASE_URL_WORKER/);
    expect(assertTestPreconditions({ ...ok, workerUrl: ok.devUrl }).projectRef).toBe('ref1');
  });
  it('requires an explicit disposable allowlist and refuses protected or unidentifiable projects (ADR-78)', () => {
    expect(() => assertTestPreconditions({ ...ok, disposableRefs: undefined })).toThrow(/DISPOSABLE_DB_PROJECT_REFS is empty/);
    expect(() => assertTestPreconditions({ ...ok, disposableRefs: ' , ' })).toThrow(/DISPOSABLE_DB_PROJECT_REFS is empty/);
    expect(() => assertTestPreconditions({ ...ok, disposableRefs: 'ref9' })).toThrow(/not in DISPOSABLE_DB_PROJECT_REFS/);
    expect(() => assertTestPreconditions({ ...ok, disposableRefs: 'ref1', protectedRefs: 'REF1' })).toThrow(/both/);
    // staging/production refs are never disposable, whatever URL form reaches them
    const staging = 'postgresql://equip_api_login.ref2:x@aws-0-eu.pooler.supabase.com:6543/postgres';
    expect(() => assertTestPreconditions({ ...ok, testUrl: staging, disposableRefs: 'ref1' })).toThrow(/not in DISPOSABLE/);
    // pooler URL without ".<ref>" in the username, non-Supabase hosts and invalid URLs are unidentifiable
    expect(() => assertTestPreconditions({ ...ok, testUrl: 'postgresql://postgres:x@aws-0-eu.pooler.supabase.com:5432/postgres' })).toThrow(/identifiable Supabase/);
    expect(() => assertTestPreconditions({ ...ok, testUrl: 'postgresql://u:p@localhost:5432/equip' })).toThrow(/identifiable Supabase/);
    expect(() => assertTestPreconditions({ ...ok, testUrl: 'not a url' })).toThrow(/not a valid connection URL/);
    expect(() => assertTestPreconditions({ ...ok, devUrl: 'not a url' })).toThrow(/DATABASE_URL is not a valid/);
  });
  it('detects aliases of the test project across ports, logins, direct host, case and URL encoding', () => {
    const aliases = [
      'postgresql://postgres:x@db.ref1.supabase.co:5432/postgres',
      'postgresql://equip_worker_login.ref1:y@aws-0-eu.pooler.supabase.com:6543/postgres',
      'postgresql://equip_api_login%2Eref1:z@AWS-0-EU.POOLER.SUPABASE.COM:5432/postgres',
      'postgresql://postgres.REF1:w@aws-1-ap-southeast-1.pooler.supabase.com:5432/postgres',
    ];
    for (const a of aliases) {
      expect(() => assertTestPreconditions({ ...ok, devUrl: a })).toThrow(/different database than DATABASE_URL/);
      expect(() => assertTestPreconditions({ ...ok, devUrl: undefined, workerUrl: a })).toThrow(/DATABASE_URL_WORKER/);
    }
    expect(supabaseProjectRef(aliases[2]!)).toBe('ref1');
    expect(dbIdentity('postgresql://u:p@localhost/equip')).toBe(dbIdentity('postgresql://u:q@127.0.0.1:5432/equip'));
    expect(parseRefList(' A, b ,,c ')).toEqual(['a', 'b', 'c']);
  });
  it('blocks relabelling staging or production as test/development', () => {
    expect(() => assertMarkerTransition('production', 'test')).toThrow(/production/);
    expect(() => assertMarkerTransition('production', 'staging')).toThrow(/production/);
    expect(() => assertMarkerTransition('staging', 'test')).toThrow(/staging/);
    expect(() => assertMarkerTransition('staging', 'development')).toThrow(/staging/);
    expect(() => assertMarkerTransition('staging', 'test', true)).not.toThrow();
    expect(() => assertMarkerTransition('production', 'test', true)).toThrow(/production/);
    expect(() => assertMarkerTransition(null, 'test')).not.toThrow();
    expect(() => assertMarkerTransition('test', 'staging')).not.toThrow();
  });
  it('checks the marker and its recorded project ref against the target (fake client)', async () => {
    const client = (env: string | null, ref: string | null, metas: string[] = ['equip_meta']) => ({
      query: async (q: string) => {
        if (q.includes('pg_namespace')) return { rows: metas.map((nspname) => ({ nspname })) };
        if (q.includes('select environment')) return { rows: env ? [{ environment: env }] : [] };
        if (q.includes('select project_ref')) return { rows: [{ project_ref: ref }] };
        throw new Error(`unexpected query ${q}`);
      },
    }) as unknown as import('pg').Pool;
    await expect(assertTestMarker(client('staging', 'ref1'), 'ref1')).rejects.toThrow(/marker is staging/);
    await expect(assertTestMarker(client(null, null), 'ref1')).rejects.toThrow(/marker is missing/);
    await expect(assertTestMarker(client('test', null), 'ref1')).rejects.toThrow(/no project ref/);
    await expect(assertTestMarker(client('test', 'ref2'), 'ref1')).rejects.toThrow(/does not match/);
    await expect(assertTestMarker(client('test', 'ref1'), 'REF1')).resolves.toBeUndefined();
    await expect(assertTestMarker(client('test', 'ref1', []), 'ref1')).rejects.toThrow(/marker is missing/);
  });
  it('refuses to migrate a production database unless explicitly allowed', async () => {
    const prod = {
      query: async (q: string) => {
        if (q.includes('pg_namespace')) return { rows: [{ nspname: 'equip_meta' }] };
        if (q.includes('equip_meta.db_environment')) return { rows: [{ environment: 'production' }] };
        throw new Error(`unexpected query ${q}`);
      },
    } as unknown as import('pg').Pool;
    await expect(assertMigrationAllowed(prod, false)).rejects.toThrow(/marked production/);
    await expect(assertMigrationAllowed(prod, true)).resolves.toBe('production');
  });
  it('refuses a reset while non-local chain rows exist unless explicitly discarded (fake client)', async () => {
    const rows = (n: number | 'missing') => ({
      query: async (q: string) => {
        if (n === 'missing' || !q.includes('from equip.orders')) throw Object.assign(new Error('relation does not exist'), { code: '42P01' });
        return { rows: [{ n: String(n) }] };
      },
    }) as unknown as import('pg').Pool;
    await expect(assertNoPersistentChainRows(rows(0), false)).resolves.toBe(0);
    await expect(assertNoPersistentChainRows(rows('missing'), false)).resolves.toBe(0);
    await expect(assertNoPersistentChainRows(rows(6), false)).rejects.toThrow(/6 order row/);
    await expect(assertNoPersistentChainRows(rows(6), true)).resolves.toBe(6);
  });
  it('enables TCP keepalive and connection recycling', () => {
    const c = poolConfig({ url: ok.testUrl, sslMode: 'verify-full', max: 2, applicationName: 't' });
    expect(c).toMatchObject({ keepAlive: true, maxLifetimeSeconds: 300, idleTimeoutMillis: 30_000 });
  });
  it('maps TLS modes explicitly and strips sslmode from the URL', () => {
    const c = poolConfig({ url: `${ok.testUrl}?sslmode=require`, sslMode: 'verify-full', max: 2, applicationName: 't' });
    expect(c.connectionString).not.toContain('sslmode');
    expect(c.ssl).toMatchObject({ rejectUnauthorized: true });
    expect(poolConfig({ url: ok.testUrl, sslMode: 'disable', max: 1, applicationName: 't' }).ssl).toBe(false);
  });
});

describe('transient connection handling', () => {
  type Fake = { query: (s: string) => Promise<unknown>; release: (e?: unknown) => void };
  const fakePool = (script: Array<'connect-fail' | 'begin-fail' | 'begin-fatal' | 'ok'>) => {
    const released: unknown[] = [];
    let i = 0;
    const pool = {
      connect: async (): Promise<Fake> => {
        const step = script[i++] ?? 'ok';
        if (step === 'connect-fail') throw Object.assign(new Error('Connection terminated due to connection timeout'), {});
        return {
          query: async () => {
            if (step === 'begin-fail') throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
            if (step === 'begin-fatal') throw Object.assign(new Error('permission denied'), { code: '42501' });
            return {};
          },
          release: (e?: unknown) => { released.push(e ?? null); },
        };
      },
    };
    return { pool: pool as unknown as import('pg').Pool, released, calls: () => i };
  };
  it('classifies network and pooler failures as transient, SQL errors as not', () => {
    expect(isTransientDbError(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))).toBe(true);
    expect(isTransientDbError(new Error('Connection terminated due to connection timeout'))).toBe(true);
    expect(isTransientDbError(Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01' }))).toBe(true);
    expect(isTransientDbError(Object.assign(new Error('duplicate key'), { code: '23505' }))).toBe(false);
    expect(isTransientDbError(undefined)).toBe(false);
  });
  it('retries connect/BEGIN failures, destroys the broken client and then succeeds', async () => {
    const f = fakePool(['connect-fail', 'begin-fail', 'ok']);
    const c = await beginWithRetry(f.pool, { attempts: 3, baseDelayMs: 1 });
    expect(c).toBeDefined();
    expect(f.calls()).toBe(3);
    expect(f.released[0]).toBeInstanceOf(Error); // client whose BEGIN failed was destroyed, not reused
  });
  it('does not retry non-transient errors and gives up after the attempt budget', async () => {
    await expect(beginWithRetry(fakePool(['begin-fatal']).pool, { attempts: 3, baseDelayMs: 1 })).rejects.toThrow(/permission denied/);
    const f = fakePool(['connect-fail', 'connect-fail', 'connect-fail']);
    await expect(beginWithRetry(f.pool, { attempts: 3, baseDelayMs: 1 })).rejects.toThrow(/connection timeout/);
    expect(f.calls()).toBe(3);
  });
});

describe('column types', () => {
  it('u256 round-trips bigint without Number', () => {
    const big = 2n ** 255n + 7n;
    const col = u256('x') as unknown as { config: { customTypeParams: { toDriver: (v: bigint) => string; fromDriver: (v: string) => bigint } } };
    const p = col.config.customTypeParams;
    expect(p.fromDriver(p.toDriver(big))).toBe(big);
    expect(() => p.toDriver(1 as unknown as bigint)).toThrow();
  });
  it('addr rejects malformed hex', () => {
    const p = (addr('a') as unknown as { config: { customTypeParams: { toDriver: (v: string) => Buffer } } }).config.customTypeParams;
    expect(p.toDriver('0x' + 'ab'.repeat(20)).length).toBe(20);
    expect(() => p.toDriver('0x1234')).toThrow();
  });
});

describe('schema conventions', () => {
  const tables = Object.values(schema).filter((v) => typeof v === 'object' && v !== null && Symbol.for('drizzle:IsDrizzleTable') in (v as object));
  it('places every table in the equip schema', () => {
    expect(tables.length).toBeGreaterThanOrEqual(40);
    for (const t of tables) expect(getTableConfig(t as never).schema).toBe('equip');
  });
  it('stores money columns as numeric(78,0)', () => {
    for (const t of tables) {
      for (const c of getTableConfig(t as never).columns) {
        if (/(amount|price|released_total|refunded_total|billed|balance|gross|fee$|provider_net|exposure_cap|safety_buffer)/.test(c.name) && c.name !== 'fee_bps' && c.name !== 'price_feed' && c.name !== 'price_impact_bps' && c.name !== 'price_usd') {
          expect(c.getSQLType(), `${getTableConfig(t as never).name}.${c.name}`).toBe('numeric(78,0)');
        }
      }
    }
  });
});
