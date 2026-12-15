/**
 * Database integration test helpers. They connect only to TEST_DATABASE_URL, require APP_ENV=test,
 * ALLOW_TEST_DB_RESET=true, a Supabase project listed in DISPOSABLE_DB_PROJECT_REFS (and not in
 * PROTECTED_DB_PROJECT_REFS), a database different from DATABASE_URL and DATABASE_URL_WORKER, and the
 * `test` marker recorded for that same project before any destructive statement. A reset also refuses
 * while non-local chain rows exist (Phase 3 incident, ADR-78). A missing configuration fails loudly; it
 * is never reported as a pass.
 */
import { sql } from 'drizzle-orm';
import type pg from 'pg';
import { createDb, createPool, type Db, type SslMode } from './client';
import { loadRootEnv } from './env-file';
import { assertNoPersistentChainRows, assertTestMarker, assertTestPreconditions, metaSchemaOf } from './guard';
import { runMigrations } from './migrate';

export interface TestDatabase { pool: pg.Pool; db: Db; projectRef: string }

let shared: Promise<TestDatabase> | null = null;

export function openTestDatabase(): Promise<TestDatabase> {
  if (!shared) {
    shared = (async () => {
      loadRootEnv();
      const target = assertTestPreconditions({
        testUrl: process.env.TEST_DATABASE_URL,
        devUrl: process.env.DATABASE_URL,
        workerUrl: process.env.DATABASE_URL_WORKER,
        appEnv: process.env.APP_ENV,
        allowReset: process.env.ALLOW_TEST_DB_RESET,
        disposableRefs: process.env.DISPOSABLE_DB_PROJECT_REFS,
        protectedRefs: process.env.PROTECTED_DB_PROJECT_REFS,
      });
      const pool = createPool({ url: target.url, sslMode: (process.env.DATABASE_SSL_MODE as SslMode | undefined) ?? 'verify-full', caPath: process.env.DATABASE_SSL_CA_PATH, max: 12, applicationName: 'equip-tests' });
      try {
        await assertTestMarker(pool, target.projectRef);
      } catch (e) {
        await pool.end().catch(() => undefined);
        throw e;
      }
      return { pool, db: createDb(pool), projectRef: target.projectRef };
    })();
  }
  return shared;
}

/**
 * Drops the application schema and empties the migration journal, then applies every migration from
 * scratch. The meta schema itself is kept because it holds the environment marker.
 */
export async function resetAndMigrate(t: TestDatabase): Promise<void> {
  await assertTestMarker(t.pool, t.projectRef);
  await assertNoPersistentChainRows(t.pool, process.env.ALLOW_DISCARD_TESTNET_ROWS === 'true');
  await t.pool.query('drop schema if exists equip cascade');
  const meta = await metaSchemaOf(t.pool);
  if (meta) await t.pool.query(`delete from ${meta}.__drizzle_migrations`).catch(() => undefined);
  await runMigrations(t.pool);
}

/** Truncates every EQUIP table (test database only). */
export async function truncateAll(t: TestDatabase): Promise<void> {
  await assertTestMarker(t.pool, t.projectRef);
  await assertNoPersistentChainRows(t.pool, process.env.ALLOW_DISCARD_TESTNET_ROWS === 'true');
  const r = await t.pool.query<{ tablename: string }>("select tablename from pg_tables where schemaname = 'equip'");
  if (r.rows.length === 0) return;
  await t.db.execute(sql.raw(`truncate ${r.rows.map((x) => `equip."${x.tablename}"`).join(', ')} restart identity cascade`));
}
