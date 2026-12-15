/**
 * Database safety guards. The `equip_meta.db_environment` marker identifies what a database is for;
 * destructive test helpers run only against a database explicitly marked `test`, and migrations refuse
 * a database marked `production` unless explicitly allowed (never in Phase 2).
 *
 * Phase 4 (4.2, OQ-62, ADR-78) hardening after the Phase 3 incident in which a reset wiped testnet rows:
 * - destructive helpers require the test database to be a Supabase project whose ref is listed in
 *   DISPOSABLE_DB_PROJECT_REFS (explicit allowlist) and not listed in PROTECTED_DB_PROJECT_REFS;
 * - the marker records the project ref it was written for and must match the URL being reset;
 * - a `staging` marker can no longer be relabelled `test` or `development` by accident;
 * - a reset refuses when the database holds rows from a non-local chain (persistent testnet data).
 */
import type pg from 'pg';

export const DB_ENVIRONMENTS = ['development', 'test', 'staging', 'production'] as const;
export type DbEnvironment = (typeof DB_ENVIRONMENTS)[number];

export class DatabaseGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DatabaseGuardError';
  }
}

/** Schema that holds the marker and the drizzle journal, or null when the database has none yet. */
export async function metaSchemaOf(client: pg.Pool | pg.PoolClient): Promise<'equip_meta' | null> {
  const r = await client.query<{ nspname: string }>("select nspname from pg_namespace where nspname = 'equip_meta'");
  return r.rows.length ? 'equip_meta' : null;
}

export async function readMarker(client: pg.Pool | pg.PoolClient): Promise<DbEnvironment | null> {
  const meta = await metaSchemaOf(client);
  if (!meta) return null;
  try {
    const r = await client.query<{ environment: DbEnvironment }>(`select environment from ${meta}.db_environment where id`);
    return r.rows[0]?.environment ?? null;
  } catch (e) {
    if ((e as { code?: string }).code === '42P01' || (e as { code?: string }).code === '3F000') return null;
    throw e;
  }
}

/** Project ref recorded in the marker (null when the marker predates Phase 4 or has no ref). */
export async function readMarkerProjectRef(client: pg.Pool | pg.PoolClient): Promise<string | null> {
  const meta = await metaSchemaOf(client);
  if (!meta) return null;
  try {
    const r = await client.query<{ project_ref: string | null }>(`select project_ref from ${meta}.db_environment where id`);
    return r.rows[0]?.project_ref ?? null;
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === '42P01' || code === '3F000' || code === '42703') return null;
    throw e;
  }
}

export interface WriteMarkerOptions {
  /** Supabase project ref of the database being marked (recorded and later compared with the URL). */
  projectRef?: string | null;
  /** Explicit, separately confirmed permission to relabel a staging database (never production). */
  allowStagingDowngrade?: boolean;
}

/** Pure rule for marker transitions; exported for unit tests. */
export function assertMarkerTransition(existing: DbEnvironment | null, next: DbEnvironment, allowStagingDowngrade = false): void {
  if (existing === 'production' && next !== 'production') throw new DatabaseGuardError('Refusing to re-mark a production database');
  if (existing === 'staging' && (next === 'test' || next === 'development') && !allowStagingDowngrade) {
    throw new DatabaseGuardError('Refusing to re-mark a staging database as test/development (a test marker allows destructive resets)');
  }
}

export async function writeMarker(client: pg.Pool | pg.PoolClient, env: DbEnvironment, markedBy: string, opts: WriteMarkerOptions = {}): Promise<void> {
  const meta = 'equip_meta';
  await client.query(`create schema if not exists ${meta}`);
  await client.query(`revoke all on schema ${meta} from public`);
  await client.query(`create table if not exists ${meta}.db_environment (
    id boolean primary key default true check (id),
    environment text not null check (environment in ('development','test','staging','production')),
    marked_at timestamptz not null default now(),
    marked_by text not null)`);
  await client.query(`alter table ${meta}.db_environment add column if not exists project_ref text`);
  const existing = await readMarker(client);
  assertMarkerTransition(existing, env, opts.allowStagingDowngrade);
  const ref = opts.projectRef ? opts.projectRef.toLowerCase() : null;
  if (ref !== null && !/^[a-z0-9]{8,40}$/.test(ref)) throw new DatabaseGuardError('Invalid project ref format');
  await client.query(
    `insert into ${meta}.db_environment (id, environment, marked_by, project_ref) values (true, $1, $2, $3)
     on conflict (id) do update set environment = excluded.environment, marked_at = now(), marked_by = excluded.marked_by,
       project_ref = coalesce(excluded.project_ref, ${meta}.db_environment.project_ref)`,
    [env, markedBy, ref],
  );
}

/**
 * Normalizes a connection URL to the database it reaches (credentials ignored). Supabase endpoints are
 * identified by project ref, so the direct host (`db.<ref>.supabase.co`), the session pooler (5432) and
 * the transaction pooler (6543) of one project compare equal, whatever login is used.
 */
export function dbIdentity(url: string): string {
  const u = new URL(url);
  const database = decodeURIComponent(u.pathname.replace(/^\//, '')) || 'postgres';
  const ref = supabaseProjectRef(url);
  if (ref) return `supabase:${ref}/${database}`;
  let host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (host === 'localhost' || host === '::1' || /^127(\.\d{1,3}){3}$/.test(host)) host = 'loopback';
  return `${host}:${u.port || '5432'}/${database}`;
}

/**
 * Supabase project ref reached by a URL (direct host or Supavisor pooler, any port or login), or null
 * when the URL is not a recognizable Supabase endpoint. A pooler URL without `.<ref>` in the username
 * yields null (the pooler would reject it; the guard treats it as unidentifiable).
 */
export function supabaseProjectRef(url: string): string | null {
  const u = new URL(url);
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  const direct = /^db\.([a-z0-9]+)\.supabase\.co$/.exec(host);
  if (direct) return direct[1] ?? null;
  if (host.endsWith('.pooler.supabase.com')) {
    const ref = decodeURIComponent(u.username).split('.').slice(1).join('.').toLowerCase();
    return /^[a-z0-9]+$/.test(ref) ? ref : null;
  }
  return null;
}

/** Parses a comma-separated ref list (empty entries ignored, lower-cased). */
export function parseRefList(value: string | undefined): string[] {
  return (value ?? '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
}

export interface TestGuardInput {
  testUrl: string | undefined;
  devUrl: string | undefined;
  /** DATABASE_URL_WORKER: a runtime worker must never share the database that tests reset. */
  workerUrl?: string | undefined;
  appEnv: string | undefined;
  allowReset: string | undefined;
  /** DISPOSABLE_DB_PROJECT_REFS: explicit allowlist of Supabase projects that tests may reset. */
  disposableRefs?: string | undefined;
  /** PROTECTED_DB_PROJECT_REFS: projects that must never be reset (staging, production). */
  protectedRefs?: string | undefined;
}

export interface TestTarget {
  url: string;
  projectRef: string;
}

/** Static preconditions for destructive test helpers (checked before connecting). */
export function assertTestPreconditions(i: TestGuardInput): TestTarget {
  if (!i.testUrl) throw new DatabaseGuardError('TEST_DATABASE_URL not configured: database integration tests cannot run');
  if (i.appEnv !== 'test') throw new DatabaseGuardError('APP_ENV must be "test" to run database integration tests');
  if (i.allowReset !== 'true') throw new DatabaseGuardError('ALLOW_TEST_DB_RESET must be "true" to allow destructive test setup');
  let ref: string | null;
  let test: string;
  try {
    ref = supabaseProjectRef(i.testUrl);
    test = dbIdentity(i.testUrl);
  } catch {
    throw new DatabaseGuardError('TEST_DATABASE_URL is not a valid connection URL');
  }
  if (!ref) throw new DatabaseGuardError('TEST_DATABASE_URL must reach an identifiable Supabase project (direct host or pooler with "<user>.<ref>")');
  const allow = parseRefList(i.disposableRefs);
  if (allow.length === 0) throw new DatabaseGuardError('DISPOSABLE_DB_PROJECT_REFS is empty: no database is authorized for destructive tests');
  if (!allow.includes(ref)) throw new DatabaseGuardError('TEST_DATABASE_URL project is not in DISPOSABLE_DB_PROJECT_REFS');
  const protectedRefs = parseRefList(i.protectedRefs);
  if (allow.some((r) => protectedRefs.includes(r))) throw new DatabaseGuardError('A project is listed in both DISPOSABLE_DB_PROJECT_REFS and PROTECTED_DB_PROJECT_REFS');
  const compare = (label: string, url: string | undefined): void => {
    if (!url) return;
    let other: string;
    try {
      other = dbIdentity(url);
    } catch {
      throw new DatabaseGuardError(`${label} is not a valid connection URL; refusing destructive tests`);
    }
    if (other === test) throw new DatabaseGuardError(`TEST_DATABASE_URL must point to a different database than ${label}`);
  };
  compare('DATABASE_URL', i.devUrl);
  compare('DATABASE_URL_WORKER', i.workerUrl);
  return { url: i.testUrl, projectRef: ref };
}

/**
 * Runtime precondition: the connected database must carry the `test` marker and, when an expected
 * project ref is given, the marker must have been written for that same project.
 */
export async function assertTestMarker(client: pg.Pool | pg.PoolClient, expectedRef?: string): Promise<void> {
  const marker = await readMarker(client);
  if (marker !== 'test') {
    throw new DatabaseGuardError(`Refusing destructive test setup: database marker is ${marker ?? 'missing'} (run "pnpm db:mark -- --env test --project-ref <ref> --confirm" on a dedicated test project)`);
  }
  if (expectedRef !== undefined) {
    const recorded = await readMarkerProjectRef(client);
    if (!recorded) throw new DatabaseGuardError('Refusing destructive test setup: the test marker has no project ref (re-mark with "pnpm db:mark -- --env test --project-ref <ref> --confirm")');
    if (recorded !== expectedRef.toLowerCase()) throw new DatabaseGuardError('Refusing destructive test setup: the marker project ref does not match TEST_DATABASE_URL');
  }
}

/** Chains whose rows are disposable in a test database (local Anvil / simulated chain). */
export const DISPOSABLE_CHAIN_IDS = [31337] as const;

/**
 * Refuses a reset when the database holds orders from a non-local chain (for example testnet 46630 rows
 * written by a lifecycle run), which a reset would destroy. ALLOW_DISCARD_TESTNET_ROWS=true overrides
 * after a human has confirmed the rows are not needed.
 */
export async function assertNoPersistentChainRows(client: pg.Pool | pg.PoolClient, allowDiscard: boolean): Promise<number> {
  let count = 0;
  try {
    const r = await client.query<{ n: string }>('select count(*)::text as n from equip.orders where chain_id <> all($1::int[])', [[...DISPOSABLE_CHAIN_IDS]]);
    count = Number(r.rows[0]?.n ?? '0');
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code !== '42P01' && code !== '3F000') throw e;
  }
  if (count > 0 && !allowDiscard) {
    throw new DatabaseGuardError(`Refusing reset: the test database holds ${count} order row(s) from a non-local chain (persistent testnet data). Export them or set ALLOW_DISCARD_TESTNET_ROWS=true after confirming they are not needed`);
  }
  return count;
}

export async function assertMigrationAllowed(client: pg.Pool | pg.PoolClient, allowProduction: boolean): Promise<DbEnvironment | null> {
  const marker = await readMarker(client);
  if (marker === 'production' && !allowProduction) throw new DatabaseGuardError('Refusing to migrate a database marked production (ALLOW_PRODUCTION_MIGRATIONS is not set)');
  return marker;
}
