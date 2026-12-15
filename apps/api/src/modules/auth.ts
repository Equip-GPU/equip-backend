/**
 * SIWE authentication (EIP-4361, UF-04, ADR-10). Single-use server nonces bound to address, chain and
 * domain (5-minute TTL, atomic consumption), exact domain/URI/chain/time checks, EOA signature
 * verification locally; contract wallets (ERC-1271/6492) only through an RPC client in Phase 3 (not
 * claimed as supported now). Session cookie per ARCHITECTURE.md §6.1. Roles are never taken from input.
 */
import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { getAddress, verifyMessage } from 'viem';
import { parseSiweMessage, validateSiweMessage } from 'viem/siwe';
import { z } from 'zod';
import { inTx } from '@equip-gpu/db';
import { AttestationRequest, EligibilityResponse, NonceRequest, NonceResponse, SessionResponse, VerifyRequest } from '@equip-gpu/shared/api';
import { AppError, audit } from '@equip-gpu/server';
import { route } from '../http';
import { clientIp, csrfTokenFor, hmac, newToken, SESSION_ABSOLUTE_MS, SESSION_COOKIE, SESSION_IDLE_MS } from '../plugins/auth';
import type { AppOptions } from '../app';

export const SIWE_STATEMENT = 'Sign in to EQUIP. This does not move funds.';
const NONCE_TTL_MS = 5 * 60_000;

export function registerAuthRoutes(app: FastifyInstance, opts: AppOptions): void {
  const { ctx } = opts;
  const env = ctx.env;
  const cookieOpts = (expires: Date) => ({ path: '/', httpOnly: true, secure: true, sameSite: 'lax' as const, expires });

  route(app, {
    method: 'POST', url: '/v1/auth/nonce', summary: 'Issue a single-use SIWE nonce', tags: ['auth'], auth: 'none', body: NonceRequest, response: NonceResponse,
    rateLimit: { max: 10, timeWindow: '1 minute' },
    handler: async ({ body, req }) => {
      if (body.chainId !== env.CHAIN_ID) throw new AppError('VALIDATION_FAILED', 'Unsupported chain', { errors: [{ path: 'body.chainId', message: `expected ${env.CHAIN_ID}` }] });
      const nonce = randomBytes(16).toString('hex'); // 128-bit, alphanumeric as EIP-4361 requires
      const now = ctx.clock.now();
      const expiresAt = new Date(now.getTime() + NONCE_TTL_MS);
      await inTx(ctx.pool, 'app_auth', {}, async (c) => {
        const recent = await c.query<{ n: number }>(`select count(*)::int n from equip.auth_nonces where wallet_address = decode($1,'hex') and issued_at > $2`, [body.address.slice(2), new Date(now.getTime() - 60_000)]);
        if ((recent.rows[0]?.n ?? 0) >= 5) throw new AppError('RATE_LIMITED', 'Too many nonces for this address');
        await c.query(`insert into equip.auth_nonces (nonce, wallet_address, chain_id, domain, issued_at, expires_at, ip_hash) values ($1, decode($2,'hex'), $3, $4, $5, $6, $7)`,
          [nonce, body.address.slice(2), body.chainId, env.SIWE_DOMAIN, now, expiresAt, hmac(env.SESSION_SECRET!, `ip:${clientIp(env, req.headers, now.getTime(), req.ip)}`)]);
      });
      return { nonce, issuedAt: now.toISOString(), expiresAt: expiresAt.toISOString(), domain: env.SIWE_DOMAIN, uri: env.SIWE_URI, statement: SIWE_STATEMENT, chainId: env.CHAIN_ID, version: '1' as const };
    },
  });

  route(app, {
    method: 'POST', url: '/v1/auth/verify', summary: 'Verify a SIWE message and start a session', tags: ['auth'], auth: 'none', body: VerifyRequest, response: SessionResponse,
    rateLimit: { max: 10, timeWindow: '1 minute' },
    handler: async ({ body, reply, req }) => {
      const now = ctx.clock.now();
      let fields;
      try { fields = parseSiweMessage(body.message); } catch { throw new AppError('UNAUTHENTICATED', 'Malformed SIWE message'); }
      if (!fields.address || !fields.nonce || !fields.chainId || !fields.domain || !fields.uri || !fields.issuedAt || !fields.expirationTime) throw new AppError('UNAUTHENTICATED', 'SIWE message is missing required fields');
      if (fields.domain !== env.SIWE_DOMAIN || fields.uri !== env.SIWE_URI || fields.chainId !== env.CHAIN_ID || fields.version !== '1' || fields.statement !== SIWE_STATEMENT) {
        req.log.warn({ reason: 'siwe_binding_mismatch' }, 'SIWE rejected');
        throw new AppError('UNAUTHENTICATED', 'SIWE domain, URI, chain or statement mismatch');
      }
      if (fields.expirationTime.getTime() - fields.issuedAt.getTime() > NONCE_TTL_MS + 60_000) throw new AppError('UNAUTHENTICATED', 'SIWE expiration window too long');
      if (fields.issuedAt.getTime() > now.getTime() + 60_000) throw new AppError('UNAUTHENTICATED', 'SIWE issuedAt is in the future');
      if (!validateSiweMessage({ message: fields, domain: env.SIWE_DOMAIN, nonce: fields.nonce, time: now })) throw new AppError('UNAUTHENTICATED', 'SIWE message expired or not yet valid');
      const address = getAddress(fields.address);
      // Phase 4 (4.4, CLAUDE.md §9): with an RPC client, EOA, ERC-1271 and ERC-6492 signatures are verified on
      // the configured chain (chain binding is enforced above); without one, EOA only.
      const sig = body.signature as `0x${string}`;
      const valid = opts.verifySignature
        ? await opts.verifySignature({ address, message: body.message, signature: sig }).catch(() => false)
        : await verifyMessage({ address, message: body.message, signature: sig }).catch(() => false);
      if (!valid) throw new AppError('UNAUTHENTICATED', 'Invalid signature');
      const token = newToken();
      const expiresAt = new Date(now.getTime() + SESSION_ABSOLUTE_MS);
      const s = await inTx(ctx.pool, 'app_auth', {}, async (c) => {
        // Atomic single-use consumption bound to address + chain + domain + time.
        const n = await c.query(`update equip.auth_nonces set used_at = $5 where nonce = $1 and wallet_address = decode($2,'hex') and chain_id = $3 and domain = $4 and used_at is null and expires_at > $5 returning nonce`,
          [fields.nonce, address.slice(2).toLowerCase(), fields.chainId, env.SIWE_DOMAIN, now]);
        if ((n.rowCount ?? 0) !== 1) throw new AppError('UNAUTHENTICATED', 'Nonce unknown, expired, already used or bound to another address');
        const u = await c.query<{ id: string; status: string }>(`insert into equip.users (wallet_address, last_login_at) values (decode($1,'hex'), $2)
          on conflict (wallet_address) do update set last_login_at = excluded.last_login_at, updated_at = now() returning id, status`, [address.slice(2).toLowerCase(), now]);
        const user = u.rows[0]!;
        if (user.status !== 'active') throw new AppError('FORBIDDEN', 'Account blocked');
        const ins = await c.query<{ id: string }>(`insert into equip.sessions (user_id, token_hash, chain_id, expires_at, idle_expires_at, ua_hash, ip_hash) values ($1,$2,$3,$4,$5,$6,$7) returning id`,
          [user.id, hmac(env.SESSION_SECRET!, token), env.CHAIN_ID, expiresAt, new Date(now.getTime() + SESSION_IDLE_MS), hmac(env.SESSION_SECRET!, `ua:${req.headers['user-agent'] ?? ''}`), hmac(env.SESSION_SECRET!, `ip:${clientIp(env, req.headers, now.getTime(), req.ip)}`)]);
        const a = await c.query<{ role: string }>(`select role from equip.admin_users where wallet_address = decode($1,'hex') and disabled_at is null`, [address.slice(2).toLowerCase()]);
        return { sessionId: ins.rows[0]!.id, userId: user.id, role: (a.rows[0]?.role ?? null) as 'viewer' | 'operator' | 'finance' | null };
      });
      reply.setCookie(SESSION_COOKIE, token, cookieOpts(expiresAt));
      return { address: address.toLowerCase(), chainId: env.CHAIN_ID, expiresAt: expiresAt.toISOString(), csrfToken: csrfTokenFor(env, s.sessionId), adminRole: s.role };
    },
  });

  route(app, {
    method: 'GET', url: '/v1/auth/session', summary: 'Current session', tags: ['auth'], auth: 'session', response: SessionResponse,
    handler: async ({ session }) => {
      const a = await inTx(ctx.pool, 'app_api', { userId: session!.userId, wallet: session!.wallet }, (c) => c.query(`select 1 from equip.eligibility_attestations where user_id = $1 limit 1`, [session!.userId]));
      return { address: session!.wallet, chainId: session!.chainId, expiresAt: session!.expiresAt.toISOString(), csrfToken: csrfTokenFor(env, session!.sessionId), adminRole: session!.adminRole, attested: (a.rowCount ?? 0) > 0 };
    },
  });

  route(app, {
    method: 'POST', url: '/v1/auth/logout', summary: 'Revoke the current session', tags: ['auth'], auth: 'session', response: z.object({ ok: z.literal(true) }),
    handler: async ({ session, reply }) => {
      await inTx(ctx.pool, 'app_auth', {}, (c) => c.query(`update equip.sessions set revoked_at = now() where id = $1 and revoked_at is null`, [session!.sessionId]));
      reply.clearCookie(SESSION_COOKIE, { path: '/', secure: true, httpOnly: true, sameSite: 'lax' });
      return { ok: true as const };
    },
  });

  route(app, {
    method: 'GET', url: '/v1/eligibility', summary: 'Jurisdiction eligibility from trusted edge signals', tags: ['auth'], auth: 'none', response: EligibilityResponse,
    handler: async ({ req }) => { const d = app.geoDecision(req); return { allowed: d.allowed, countryCode: d.countryCode, reason: d.reason }; },
  });

  route(app, {
    method: 'POST', url: '/v1/eligibility/attestation', summary: 'Record the eligibility attestation', tags: ['auth'], auth: 'session', geo: true, body: AttestationRequest, response: z.object({ ok: z.literal(true) }),
    handler: async ({ body, session, req }) => {
      const d = app.geoDecision(req);
      await inTx(ctx.pool, 'app_api', { userId: session!.userId }, async (c) => {
        await c.query(`insert into equip.eligibility_attestations (user_id, statement_version, country_code) values ($1,$2,$3)`, [session!.userId, body.statementVersion, d.countryCode]);
        await audit(c, { actorType: 'user', actorId: session!.userId, action: 'eligibility.attest', targetType: 'user', targetId: session!.userId, after: { statementVersion: body.statementVersion }, correlationId: req.id });
      });
      return { ok: true as const };
    },
  });
}
