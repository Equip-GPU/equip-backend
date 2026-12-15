/**
 * PostgreSQL connection and transaction helpers (Supabase-hosted PostgreSQL, ADR-38).
 * Every application transaction runs under `SET LOCAL ROLE <app role>` with transaction-local
 * `app.user_id` / `app.wallet` settings, so it works with session and transaction poolers alike and
 * RLS applies (ARCHITECTURE.md §7.5). Never hold a transaction open across an external call.
 */
import { readFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { resolveFromRepoRoot } from './env-file';
import * as schema from './schema';

export type AppRole = 'app_auth' | 'app_api' | 'app_public' | 'app_worker' | 'app_indexer' | 'app_admin';
const APP_ROLES: readonly AppRole[] = ['app_auth', 'app_api', 'app_public', 'app_worker', 'app_indexer', 'app_admin'];

export type SslMode = 'verify-full' | 'require' | 'disable';

export interface DbConfig {
  url: string;
  sslMode: SslMode;
  caPath?: string | undefined;
  max: number;
  applicationName: string;
  statementTimeoutMs?: number;
  connectionTimeoutMs?: number;
  /** Recycle pooled connections after this many seconds (default 300). */
  maxLifetimeSeconds?: number;
}

export type Db = NodePgDatabase<typeof schema>;
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

/** Strips libpq `sslmode` (node-postgres maps it inconsistently) and builds an explicit TLS config. */
export function poolConfig(cfg: DbConfig): pg.PoolConfig {
  const u = new URL(cfg.url);
  u.searchParams.delete('sslmode');
  u.searchParams.delete('sslrootcert');
  let ssl: pg.PoolConfig['ssl'];
  if (cfg.sslMode === 'disable') ssl = false;
  else if (cfg.sslMode === 'require') ssl = { rejectUnauthorized: false };
  else ssl = { rejectUnauthorized: true, ...(cfg.caPath ? { ca: readFileSync(resolveFromRepoRoot(cfg.caPath), 'utf8') } : {}) };
  return {
    connectionString: u.toString(), ssl, max: cfg.max, application_name: cfg.applicationName,
    connectionTimeoutMillis: cfg.connectionTimeoutMs ?? 10_000, idleTimeoutMillis: 30_000,
    statement_timeout: cfg.statementTimeoutMs ?? 15_000,
    // Supabase pooler hops (laptop or host -> Supavisor -> Postgres) can drop idle TCP sessions silently
    // (observed: `read ECONNRESET`, `Connection terminated due to connection timeout`). TCP keepalive
    // detects dead sockets early and a bounded lifetime recycles long-lived clients.
    keepAlive: true, keepAliveInitialDelayMillis: 10_000, maxLifetimeSeconds: cfg.maxLifetimeSeconds ?? 300,
  };
}

/**
 * Creates a pool. Idle-client errors (a pooled socket reset while unused) must never crash the
 * process: the pool discards that client and `onError` lets the service log it (no credentials).
 */
export function createPool(cfg: DbConfig, onError?: (err: Error) => void): pg.Pool {
  const pool = new pg.Pool(poolConfig(cfg));
  pool.on('error', (err) => onError?.(err));
  return pool;
}

const TRANSIENT_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ECONNREFUSED', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH',
  // SQLSTATE: connection exceptions and server shutdown / not accepting connections.
  '08000', '08001', '08003', '08004', '08006', '57P01', '57P02', '57P03']);
const TRANSIENT_MESSAGES = /Connection terminated|connection timeout|timeout exceeded when trying to connect|Client has encountered a connection error|Max client connections reached|socket hang up/i;

/** True for network/pooler failures where retrying a NOT-yet-started statement is safe. */
export function isTransientDbError(e: unknown): boolean {
  if (!e || typeof e !== 'object') return false;
  const code = (e as { code?: unknown }).code;
  if (typeof code === 'string' && TRANSIENT_CODES.has(code)) return true;
  const message = (e as { message?: unknown }).message;
  return typeof message === 'string' && TRANSIENT_MESSAGES.test(message);
}

export interface RetryPolicy { attempts: number; baseDelayMs: number }
const DEFAULT_RETRY: RetryPolicy = { attempts: 3, baseDelayMs: 250 };

/**
 * Acquires a client and opens a transaction, retrying only transient failures that happen BEFORE any
 * application statement ran (pool connect or `BEGIN`). A failed client is destroyed, never reused.
 * Errors after `BEGIN` are never retried here: the caller's transaction rolls back and durable jobs are
 * retried by the queue (at-least-once, idempotent handlers), so an uncertain commit is never replayed.
 */
export async function beginWithRetry(pool: pg.Pool, policy: RetryPolicy = DEFAULT_RETRY): Promise<pg.PoolClient> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= policy.attempts; attempt++) {
    let client: pg.PoolClient | undefined;
    try {
      client = await pool.connect();
      await client.query('begin');
      return client;
    } catch (e) {
      lastError = e;
      client?.release(e instanceof Error ? e : true);
      if (!isTransientDbError(e) || attempt === policy.attempts) throw e;
      await new Promise((r) => setTimeout(r, policy.baseDelayMs * 2 ** (attempt - 1)));
    }
  }
  throw lastError;
}

export function createDb(pool: pg.Pool): Db {
  return drizzle(pool, { schema });
}

export interface RoleContext {
  userId?: string | null;
  /** Lowercase 0x-address of the session wallet. */
  wallet?: string | null;
}

/**
 * Runs `fn` in one transaction as the given application role. The role name comes from a fixed
 * allowlist; user and wallet values are passed as bound parameters to set_config.
 */
export async function withRole<T>(db: Db, role: AppRole, ctx: RoleContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
  if (!APP_ROLES.includes(role)) throw new Error('Unknown application role');
  return db.transaction(async (tx) => {
    await tx.execute(sql.raw(`SET LOCAL ROLE ${role}`));
    if (ctx.userId) await tx.execute(sql`select set_config('app.user_id', ${ctx.userId}, true)`);
    if (ctx.wallet) await tx.execute(sql`select set_config('app.wallet', ${ctx.wallet.toLowerCase().replace(/^0x/, '')}, true)`);
    return fn(tx);
  });
}

export { schema };

/** Minimal query surface shared by pool clients inside a transaction. */
export interface Sql {
  query<R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values?: unknown[]): Promise<pg.QueryResult<R>>;
}

/**
 * Parameterized-SQL transaction as an application role (used for locking, queue and compare-and-set
 * paths where explicit SQL is clearer than the query builder; ADR-51). Commits on success, rolls back
 * on any error. Never call external services inside `fn`.
 */
export async function inTx<T>(pool: pg.Pool, role: AppRole, ctx: RoleContext, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  if (!APP_ROLES.includes(role)) throw new Error('Unknown application role');
  const c = await beginWithRetry(pool);
  let broken: Error | undefined;
  try {
    await c.query(`set local role ${role}`);
    if (ctx.userId) await c.query("select set_config('app.user_id', $1, true)", [ctx.userId]);
    if (ctx.wallet) await c.query("select set_config('app.wallet', $1, true)", [ctx.wallet.toLowerCase().replace(/^0x/, '')]);
    const r = await fn(c);
    await c.query('commit');
    return r;
  } catch (e) {
    // A transient error here means the connection itself failed: destroy it instead of returning it.
    if (isTransientDbError(e)) broken = e instanceof Error ? e : new Error('database connection error');
    else await c.query('rollback').catch((err: unknown) => { broken = err instanceof Error ? err : new Error('rollback failed'); });
    throw e;
  } finally {
    c.release(broken);
  }
}

/** numeric/int8 text → bigint (null-safe). */
export const toBig = (v: string | number | bigint | null | undefined): bigint | null => (v === null || v === undefined ? null : BigInt(v));
