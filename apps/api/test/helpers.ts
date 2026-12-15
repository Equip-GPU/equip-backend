/** API test helpers: build the app with an injectable pool; SIWE login with a fresh per-run key. */
import { loadRegistry } from '@equip-gpu/chain';
import { DisabledCreditAdapter, type ICreditAdapter } from '@equip-gpu/credit';
import { createPool } from '@equip-gpu/db';
import { createSigners, EnvSchema, ManualClock, resolveRepoPath, type ServiceContext } from '@equip-gpu/server';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import pino from 'pino';
import { createSiweMessage } from 'viem/siwe';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { buildApp, type SiweSignatureVerifier } from '../src/app';

export const SECRETS = { SESSION_SECRET: 'test-session-secret-0123456789-abcdefghijklmnop', CSRF_SECRET: 'test-csrf-secret-0123456789-abcdefghijklmnopqr', EDGE_HEADER_HMAC_SECRET: 'test-edge-secret-0123456789-abcdefghijklmnopq' };

export function testEnv(over: Record<string, string> = {}) {
  return EnvSchema.parse({ APP_ENV: 'test', NODE_ENV: 'test', CORS_ORIGINS: 'http://localhost:3000', GEO_UNKNOWN_POLICY: 'allow', GEO_BLOCKED_COUNTRIES: 'XX', ...SECRETS, ...over });
}

export async function makeApp(pool?: pg.Pool, over: Record<string, string> = {}, clock = new ManualClock(Date.now()), verifySignature?: SiweSignatureVerifier, credit: ICreditAdapter = new DisabledCreditAdapter()): Promise<{ app: FastifyInstance; ctx: ServiceContext; clock: ManualClock }> {
  const env = testEnv(over);
  const p = pool ?? createPool({ url: 'postgresql://nobody:none@127.0.0.1:1/none', sslMode: 'disable', max: 1, applicationName: 'unit' });
  const ctx: ServiceContext = { pool: p, env, clock, registry: loadRegistry(resolveRepoPath(env.CONTRACT_REGISTRY_PATH)), signers: createSigners(env), swap: null, logger: pino({ level: 'silent' }) };
  const app = await buildApp({ ctx, gpi: { balances: { simulated: true, balances: async () => [{ symbol: 'ANT', amount: 10n ** 18n }] }, credit }, verifySignature });
  return { app, ctx, clock };
}

export const ORIGIN = { origin: 'http://localhost:3000' };

export async function login(app: FastifyInstance, opts: { key?: `0x${string}`; chainId?: number; domain?: string } = {}) {
  const account = privateKeyToAccount(opts.key ?? generatePrivateKey());
  // Distinct client IP per simulated user so per-IP auth rate limits (10/min) apply per user as in production.
  const remoteAddress = `10.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}.${1 + Math.floor(Math.random() * 250)}`;
  const n = await app.inject({ method: 'POST', url: '/v1/auth/nonce', headers: ORIGIN, remoteAddress, payload: { address: account.address, chainId: 31337 } });
  const nonce = n.json() as { nonce: string; issuedAt: string; expiresAt: string; statement: string };
  const message = createSiweMessage({ address: account.address, chainId: opts.chainId ?? 31337, domain: opts.domain ?? 'localhost:3000', nonce: nonce.nonce, uri: 'http://localhost:3000', version: '1', statement: nonce.statement, issuedAt: new Date(nonce.issuedAt), expirationTime: new Date(nonce.expiresAt) });
  const signature = await account.signMessage({ message });
  const v = await app.inject({ method: 'POST', url: '/v1/auth/verify', headers: ORIGIN, remoteAddress, payload: { message, signature } });
  const cookie = v.cookies.find((c) => c.name === '__Host-equip_session');
  const body = v.json() as { csrfToken: string; address: string };
  return { account, message, signature, verify: v, cookie: cookie ? `${cookie.name}=${cookie.value}` : '', csrf: body.csrfToken, address: body.address };
}
