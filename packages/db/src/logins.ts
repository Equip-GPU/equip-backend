/**
 * Separate database LOGIN identities per service (ADR-52, Phase 3.18). Each login is NOINHERIT and is a
 * member of only the application roles its service needs, granted WITH INHERIT FALSE, SET TRUE: the login
 * itself holds no table privileges and can only act through `SET LOCAL ROLE` into its own roles. A
 * compromised API process therefore cannot switch to worker/indexer roles and vice versa.
 *
 * Passwords are sent only as SCRAM-SHA-256 verifiers computed client-side, so plaintext never reaches
 * server statement logs. Passwords come from ignored environment variables and are never printed.
 */
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import type pg from 'pg';

export const SERVICE_LOGINS = {
  api: { login: 'equip_api_login', roles: ['app_auth', 'app_api', 'app_public', 'app_admin'] },
  worker: { login: 'equip_worker_login', roles: ['app_worker', 'app_indexer'] },
} as const;
export type ServiceName = keyof typeof SERVICE_LOGINS;
const APP_ROLES = ['app_auth', 'app_api', 'app_public', 'app_worker', 'app_indexer', 'app_admin'] as const;

/** PostgreSQL SCRAM-SHA-256 verifier (RFC 5802/7677), as stored in pg_authid. */
export function scramVerifier(password: string, iterations = 4096): string {
  if (password.length < 24) throw new Error('Service login passwords must be at least 24 characters');
  const salt = randomBytes(16);
  const salted = pbkdf2Sync(password.normalize('NFKC'), salt, iterations, 32, 'sha256');
  const clientKey = createHmac('sha256', salted).update('Client Key').digest();
  const storedKey = createHash('sha256').update(clientKey).digest();
  const serverKey = createHmac('sha256', salted).update('Server Key').digest();
  return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`;
}

const ident = (s: string) => {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(s)) throw new Error('Invalid role name');
  return `"${s}"`;
};

/** Creates or updates one service login with exactly its role memberships. Run with the migrator user. */
export async function provisionServiceLogin(pool: pg.Pool, login: string, roles: readonly string[], password: string): Promise<void> {
  const verifier = scramVerifier(password);
  const c = await pool.connect();
  try {
    await c.query('begin');
    const exists = await c.query(`select 1 from pg_roles where rolname = $1`, [login]);
    if (!exists.rowCount) await c.query(`create role ${ident(login)} login noinherit nobypassrls nocreatedb nocreaterole noreplication`);
    await c.query(`alter role ${ident(login)} login noinherit nobypassrls nocreatedb nocreaterole noreplication password '${verifier.replace(/'/g, "''")}'`);
    for (const r of APP_ROLES) await c.query(`revoke ${ident(r)} from ${ident(login)}`);
    for (const r of roles) await c.query(`grant ${ident(r)} to ${ident(login)} with inherit false, set true`);
    await c.query('commit');
  } catch (e) {
    await c.query('rollback').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

export async function dropServiceLogin(pool: pg.Pool, login: string): Promise<void> {
  await pool.query(`drop role if exists ${ident(login)}`);
}

/**
 * Builds a connection URL for a login from an existing URL (same host, port, database and TLS options).
 * Supabase poolers address custom roles as `<role>.<project-ref>`; the project suffix is preserved.
 */
export function loginUrl(baseUrl: string, login: string, password: string): string {
  const u = new URL(baseUrl);
  const suffix = u.username.includes('.') ? u.username.slice(u.username.indexOf('.')) : '';
  u.username = `${login}${suffix}`;
  u.password = encodeURIComponent(password);
  return u.toString();
}
