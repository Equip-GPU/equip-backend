/**
 * Fastify application factory (subphase 2.1/2.16). Stateless HTTP handlers; all long-running work is
 * delegated to the worker through the PostgreSQL queue. Security headers, strict CORS, per-route rate
 * limits (in-process; no Redis), correlation IDs, RFC 9457 errors and request timeouts.
 */
import { randomUUID } from 'node:crypto';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import { AppError, problemBody, type ServiceContext } from '@equip-gpu/server';
import type { GpiDeps } from './modules/gpi';
import { clientIp, registerAuth } from './plugins/auth';
import { registerRoutes } from './routes';

/**
 * Verifies a SIWE signature for `address`. With an RPC client this is viem's public-client verifyMessage,
 * which supports EOAs, ERC-1271 contract wallets (for example a Safe) and ERC-6492 counterfactual wallets.
 * Without one (simulated chain) only EOAs can be verified locally.
 */
export type SiweSignatureVerifier = (args: { address: `0x${string}`; message: string; signature: `0x${string}` }) => Promise<boolean>;

export interface AppOptions { ctx: ServiceContext; gpi: GpiDeps; version?: string; verifySignature?: SiweSignatureVerifier }

const CORRELATION_RE = /^[A-Za-z0-9._-]{8,64}$/;

export async function buildApp(opts: AppOptions): Promise<FastifyInstance> {
  const { ctx } = opts;
  const env = ctx.env;
  const app = Fastify({
    loggerInstance: ctx.logger as unknown as FastifyBaseLogger,
    bodyLimit: env.API_BODY_LIMIT_BYTES,
    requestTimeout: env.API_REQUEST_TIMEOUT_MS,
    connectionTimeout: env.API_REQUEST_TIMEOUT_MS,
    trustProxy: env.TRUST_PROXY,
    genReqId: (req) => {
      const h = req.headers['x-correlation-id'];
      return typeof h === 'string' && CORRELATION_RE.test(h) ? h : randomUUID();
    },
  });
  app.decorate('openApiEntries', []);

  await app.register(helmet, { contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } }, crossOriginResourcePolicy: { policy: 'same-site' }, hsts: env.APP_ENV === 'production' ? { maxAge: 31_536_000, includeSubDomains: true } : false });
  await app.register(cors, { origin: (origin, cb) => cb(null, origin === undefined || env.CORS_ORIGINS.includes(origin)), credentials: true, methods: ['GET', 'POST', 'PUT', 'DELETE'], allowedHeaders: ['content-type', 'x-csrf-token', 'idempotency-key', 'x-correlation-id'], exposedHeaders: ['x-correlation-id'], maxAge: 600 });
  await app.register(cookie);
  await app.register(rateLimit, {
    global: false,
    keyGenerator: (req) => (req.session?.userId ? `u:${req.session.userId}` : `ip:${clientIp(env, req.headers, Date.now(), req.ip)}`),
    errorResponseBuilder: () => new AppError('RATE_LIMITED'),
  });

  app.addHook('onRequest', async (req, reply) => { reply.header('x-correlation-id', req.id); });
  app.addHook('onSend', async (_req, reply, payload) => {
    if (reply.statusCode >= 400 && typeof payload === 'string' && payload.includes('"correlationId"')) reply.header('content-type', 'application/problem+json; charset=utf-8');
    return payload;
  });

  app.setErrorHandler((err, req, reply) => {
    let appErr: AppError;
    if (err instanceof AppError) appErr = err;
    else if ((err as { statusCode?: number }).statusCode === 429) appErr = new AppError('RATE_LIMITED');
    else if ((err as { code?: string }).code === 'FST_ERR_CTP_BODY_TOO_LARGE') appErr = new AppError('VALIDATION_FAILED', 'Request body too large');
    else if ((err as { code?: string }).code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE' || (err as { code?: string }).code === 'FST_ERR_CTP_INVALID_JSON_BODY' || err instanceof SyntaxError) appErr = new AppError('VALIDATION_FAILED', 'Malformed request body');
    else {
      req.log.error({ err: { message: err instanceof Error ? err.message : String(err), code: (err as { code?: string }).code } }, 'unhandled error');
      appErr = new AppError('INTERNAL');
    }
    if (appErr.status >= 500 && appErr.code !== 'INTERNAL') req.log.warn({ code: appErr.code }, 'upstream or availability error');
    void reply.status(appErr.status).header('cache-control', 'no-store').send(problemBody(appErr, req.id));
  });
  app.setNotFoundHandler((req, reply) => { void reply.status(404).send(problemBody(new AppError('NOT_FOUND'), req.id)); });

  registerAuth(app, { env, pool: ctx.pool, now: () => ctx.clock.now() });
  await registerRoutes(app, opts);
  return app;
}
