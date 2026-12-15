/**
 * Sessions, admin roles, CSRF, geo trust and idempotency (UF-04, UF-06, ARCHITECTURE.md §5.2, §6.1, §6.2).
 *
 * - Session: opaque 256-bit token in `__Host-equip_session` (HttpOnly, Secure, SameSite=Lax). The DB stores
 *   HMAC-SHA256(SESSION_SECRET, token) only. 7-day absolute and 24-hour idle expiry; logout revokes.
 * - Admin: role from `admin_users` by wallet; never from client input.
 * - CSRF: mutations require `X-CSRF-Token` = HMAC(CSRF_SECRET, sessionId) when a session exists, and an
 *   allowlisted `Origin` whenever the header is present.
 * - Geo: only an HMAC-signed, fresh edge header is trusted; arbitrary forwarded headers are ignored.
 * - Client IP: relay-signed IP, else the platform `X-Real-IP`, else the socket address (`clientIp`).
 * - Idempotency: `Idempotency-Key` (UUID) required on creating POSTs; replays return the stored response,
 *   a different payload under the same key is rejected.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { inTx } from '@equip-gpu/db';
import { AppError, type Env } from '@equip-gpu/server';
import type { AuthPolicy } from '../http';

export interface Session {
  sessionId: string;
  userId: string;
  wallet: `0x${string}`;
  chainId: number;
  expiresAt: Date;
  adminRole: 'viewer' | 'operator' | 'finance' | null;
  adminId: string | null;
}

export const SESSION_COOKIE = '__Host-equip_session';
export const SESSION_ABSOLUTE_MS = 7 * 24 * 3600 * 1000;
export const SESSION_IDLE_MS = 24 * 3600 * 1000;

export const hmac = (secret: string, value: string) => createHmac('sha256', secret).update(value).digest();
export const newToken = () => randomBytes(32).toString('base64url');
export const csrfTokenFor = (env: Env, sessionId: string) => hmac(env.CSRF_SECRET!, `csrf:${sessionId}`).toString('base64url');

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

declare module 'fastify' {
  interface FastifyInstance {
    requireAuth(req: FastifyRequest, policy: AuthPolicy): Promise<Session | null>;
    assertCsrf(req: FastifyRequest, session: Session | null): void;
    assertGeo(req: FastifyRequest): Promise<GeoDecision>;
    withIdempotency(req: FastifyRequest, session: Session | null, exec: () => Promise<unknown>, status: number): Promise<{ status: number; body: unknown }>;
    geoDecision(req: FastifyRequest): GeoDecision;
  }
  interface FastifyRequest {
    session?: Session | null;
  }
}

export interface GeoDecision { allowed: boolean; countryCode: string | null; reason: 'allowed' | 'blocked_jurisdiction' | 'unknown_jurisdiction' | 'unknown_allowed_non_production' }

/**
 * Verifies the edge geo headers, ts within 60 s. Two signed formats:
 * - v2 (current edge): `x-equip-geo-region` present (ISO 3166-2 region part, may be empty),
 *   sig = HMAC(secret, `${country}.${region}.${ts}`);
 * - v1 (edge deployments before region support): no region header, sig = HMAC(secret, `${country}.${ts}`).
 * Region-level blocks (GEO_BLOCKED_REGIONS) only apply to v2; once the edge is updated it never produces v1.
 */
export function verifyGeo(env: Env, headers: Record<string, string | string[] | undefined>, nowMs: number): { country: string; region: string | null } | null {
  if (!env.EDGE_HEADER_HMAC_SECRET) return null;
  const country = headers['x-equip-geo-country'];
  const ts = headers['x-equip-geo-ts'];
  const sig = headers['x-equip-geo-sig'];
  const region = headers['x-equip-geo-region'];
  if (typeof country !== 'string' || typeof ts !== 'string' || typeof sig !== 'string') return null;
  if (!/^[A-Z]{2}$/.test(country) || !/^[0-9]{10,13}$/.test(ts)) return null;
  if (region !== undefined && (typeof region !== 'string' || !/^[A-Z0-9]{0,3}$/.test(region))) return null;
  const tsMs = ts.length === 13 ? Number(ts) : Number(ts) * 1000;
  if (Math.abs(nowMs - tsMs) > 60_000) return null;
  const message = region === undefined ? `${country}.${ts}` : `${country}.${region}.${ts}`;
  const expected = hmac(env.EDGE_HEADER_HMAC_SECRET, message).toString('base64url');
  if (!safeEqual(expected, sig)) return null;
  return { country, region: region ? region : null };
}

const IP_RE = /^[0-9a-fA-F:.]{2,45}$/;

/**
 * Client IP for rate limits and audit hashes (M-F-07). Railway's edge overwrites `X-Forwarded-For` and `X-Real-IP`,
 * so behind the Vercel relay every caller would share the relay's egress IP. Order:
 * 1. relay-signed `x-equip-client-ip`, sig = HMAC(secret, `ip.${ip}.${ts}`) with the geo `ts` (60 s window);
 * 2. `x-real-ip` when TRUST_PROXY is set (the platform edge sets it and drops client copies);
 * 3. the socket/proxy address Fastify resolved.
 */
export function clientIp(env: Env, headers: Record<string, string | string[] | undefined>, nowMs: number, fallback: string): string {
  const ip = headers['x-equip-client-ip'];
  const sig = headers['x-equip-ip-sig'];
  const ts = headers['x-equip-geo-ts'];
  if (env.EDGE_HEADER_HMAC_SECRET && typeof ip === 'string' && typeof sig === 'string' && typeof ts === 'string' && IP_RE.test(ip) && /^[0-9]{10,13}$/.test(ts)) {
    const tsMs = ts.length === 13 ? Number(ts) : Number(ts) * 1000;
    if (Math.abs(nowMs - tsMs) <= 60_000 && safeEqual(hmac(env.EDGE_HEADER_HMAC_SECRET, `ip.${ip}.${ts}`).toString('base64url'), sig)) return ip;
  }
  const real = headers['x-real-ip'];
  if (env.TRUST_PROXY && typeof real === 'string' && IP_RE.test(real)) return real;
  return fallback;
}

/** Country-only view of `verifyGeo` (kept for callers and tests that need the country). */
export function verifyGeoHeader(env: Env, headers: Record<string, string | string[] | undefined>, nowMs: number): string | null {
  return verifyGeo(env, headers, nowMs)?.country ?? null;
}

export function registerAuth(app: FastifyInstance, deps: { env: Env; pool: import('pg').Pool; now: () => Date }): void {
  const { env, pool } = deps;

  async function loadSession(req: FastifyRequest): Promise<Session | null> {
    if (req.session !== undefined) return req.session;
    const token = req.cookies?.[SESSION_COOKIE];
    if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) { req.session = null; return null; }
    const hash = hmac(env.SESSION_SECRET!, token);
    const now = deps.now();
    const s = await inTx(pool, 'app_auth', {}, async (c) => {
      const r = await c.query<{ id: string; user_id: string; chain_id: number; expires_at: Date; idle_expires_at: Date; wallet: Buffer; status: string; admin_id: string | null; role: string | null }>(
        `select s.id, s.user_id, s.chain_id, s.expires_at, s.idle_expires_at, u.wallet_address wallet, u.status, a.id admin_id, a.role
         from equip.sessions s join equip.users u on u.id = s.user_id
         left join equip.admin_users a on a.wallet_address = u.wallet_address and a.disabled_at is null
         where s.token_hash = $1 and s.revoked_at is null`, [hash]);
      const row = r.rows[0];
      if (!row || row.status !== 'active' || row.expires_at <= now || row.idle_expires_at <= now) return null;
      if (row.idle_expires_at.getTime() - now.getTime() < SESSION_IDLE_MS - 5 * 60_000) {
        await c.query(`update equip.sessions set idle_expires_at = least($2, expires_at) where id = $1`, [row.id, new Date(now.getTime() + SESSION_IDLE_MS)]);
      }
      return { sessionId: row.id, userId: row.user_id, wallet: `0x${row.wallet.toString('hex')}` as `0x${string}`, chainId: row.chain_id, expiresAt: row.expires_at, adminRole: (row.role as Session['adminRole']) ?? null, adminId: row.admin_id };
    });
    req.session = s;
    return s;
  }

  app.decorate('requireAuth', async (req: FastifyRequest, policy: AuthPolicy) => {
    const s = await loadSession(req);
    if (policy === 'none') return s;
    if (!s) throw new AppError('UNAUTHENTICATED');
    if (policy === 'session') return s;
    if (!s.adminRole) throw new AppError('FORBIDDEN');
    if (policy === 'admin:operator' && s.adminRole !== 'operator') throw new AppError('FORBIDDEN', 'Operator role required');
    if (policy === 'admin:finance' && s.adminRole !== 'finance') throw new AppError('FORBIDDEN', 'Finance role required');
    return s;
  });

  app.decorate('assertCsrf', (req: FastifyRequest, session: Session | null) => {
    const origin = req.headers.origin;
    if (origin !== undefined && !env.CORS_ORIGINS.includes(origin)) throw new AppError('CSRF_FAILED', 'Origin not allowed');
    if (!session) return;
    const header = req.headers['x-csrf-token'];
    if (typeof header !== 'string' || !safeEqual(header, csrfTokenFor(env, session.sessionId))) throw new AppError('CSRF_FAILED');
  });

  app.decorate('geoDecision', (req: FastifyRequest): GeoDecision => {
    const geo = verifyGeo(env, req.headers, deps.now().getTime());
    if (geo) {
      const { country, region } = geo;
      const blocked = env.GEO_BLOCKED_COUNTRIES.includes(country) || (region !== null && env.GEO_BLOCKED_REGIONS.includes(`${country}-${region}`));
      return blocked ? { allowed: false, countryCode: country, reason: 'blocked_jurisdiction' } : { allowed: true, countryCode: country, reason: 'allowed' };
    }
    if (env.GEO_UNKNOWN_POLICY === 'allow' && (env.APP_ENV === 'local' || env.APP_ENV === 'test')) return { allowed: true, countryCode: null, reason: 'unknown_allowed_non_production' };
    return { allowed: false, countryCode: null, reason: 'unknown_jurisdiction' };
  });

  app.decorate('assertGeo', async (req: FastifyRequest) => {
    const d = app.geoDecision(req);
    if (!d.allowed) throw new AppError('GEO_RESTRICTED', d.reason === 'blocked_jurisdiction' ? 'Not available in your jurisdiction' : 'Jurisdiction could not be verified');
    return d;
  });

  app.decorate('withIdempotency', async (req: FastifyRequest, session: Session | null, exec: () => Promise<unknown>, status: number) => {
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(key)) throw new AppError('VALIDATION_FAILED', 'Idempotency-Key header (UUID) is required');
    if (!session) throw new AppError('UNAUTHENTICATED');
    const role = 'app_api' as const;
    const scope = `user:${session.userId}`;
    const requestHash = createHash('sha256').update(`${req.method} ${req.url}\n${JSON.stringify(req.body ?? null)}`).digest();
    const existing = await inTx(pool, role, { userId: session.userId }, async (c) => {
      await c.query(`delete from equip.idempotency_keys where scope = $1 and key = $2 and expires_at < now()`, [scope, key]);
      const r = await c.query<{ request_hash: Buffer; status_code: number | null; response: string | null }>(`select request_hash, status_code, response from equip.idempotency_keys where scope = $1 and key = $2 for update`, [scope, key]);
      const row = r.rows[0];
      if (row) return row;
      await c.query(`insert into equip.idempotency_keys (scope, key, request_hash, expires_at) values ($1,$2,$3, now() + interval '24 hours')`, [scope, key, requestHash]);
      return null;
    });
    if (existing) {
      if (!existing.request_hash.equals(requestHash)) throw new AppError('IDEMPOTENCY_CONFLICT', 'Idempotency-Key reused with a different request');
      if (existing.status_code === null || existing.response === null) throw new AppError('CONFLICT', 'A request with this Idempotency-Key is still in progress');
      return { status: existing.status_code, body: JSON.parse(existing.response) as unknown };
    }
    try {
      const body = await exec();
      await inTx(pool, role, { userId: session.userId }, (c) => c.query(`update equip.idempotency_keys set status_code = $3, response = $4 where scope = $1 and key = $2`, [scope, key, status, JSON.stringify(body)]));
      return { status, body };
    } catch (e) {
      await inTx(pool, role, { userId: session.userId }, (c) => c.query(`delete from equip.idempotency_keys where scope = $1 and key = $2`, [scope, key])).catch(() => undefined);
      throw e;
    }
  });
}
