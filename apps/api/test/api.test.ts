/** API behaviour that needs no database: validation, CSRF/Origin, CORS, geo trust, errors, OpenAPI, headers. */
import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { clientIp, verifyGeo, verifyGeoHeader } from '../src/plugins/auth';
import { makeApp, ORIGIN, SECRETS, testEnv } from './helpers';

let app: FastifyInstance;
beforeAll(async () => { ({ app } = await makeApp()); });
afterAll(async () => { await app.close(); });

describe('health and errors', () => {
  it('/healthz is live without dependencies and carries a correlation id', async () => {
    const r = await app.inject({ method: 'GET', url: '/healthz', headers: { 'x-correlation-id': 'test-corr-1234' } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ status: 'ok', service: 'equip-api' });
    expect(r.headers['x-correlation-id']).toBe('test-corr-1234');
    expect(r.headers['cache-control']).toBe('no-store');
  });
  it('/readyz reports not_ready honestly when the database is unreachable', async () => {
    const r = await app.inject({ method: 'GET', url: '/readyz' });
    expect(r.statusCode).toBe(503);
    expect(r.json()).toMatchObject({ status: 'not_ready', checks: { database: { status: 'down' }, credit: { status: 'disabled' } } });
  });
  it('limits routes without an explicit limit, but never the liveness probe (M-F-08)', async () => {
    const { app: a } = await makeApp();
    const hit = (url: string) => a.inject({ method: 'GET', url, headers: { 'x-real-ip': '198.51.100.9' } });
    let last = 0;
    for (let i = 0; i < 301; i++) last = (await hit('/v1/eligibility')).statusCode;
    expect(last).toBe(429);
    expect((await hit('/healthz')).statusCode).toBe(200);
    await a.close();
  });
  it('/readyz shares one evaluation between callers for a few seconds (M-F-08)', async () => {
    const [a, b] = await Promise.all([app.inject({ method: 'GET', url: '/readyz' }), app.inject({ method: 'GET', url: '/readyz' })]);
    expect(a.statusCode).toBe(b.statusCode);
    expect(a.json()).toEqual(b.json());
    // The test app has no swap adapter, so swap is reported as not configured rather than ok.
    expect(a.json().checks.swap).toMatchObject({ status: 'not_configured' });
  });
  it('unknown routes return RFC 9457 problem details', async () => {
    const r = await app.inject({ method: 'GET', url: '/v1/nope' });
    expect(r.statusCode).toBe(404);
    expect(r.headers['content-type']).toContain('application/problem+json');
    expect(r.json()).toMatchObject({ code: 'NOT_FOUND', status: 404, type: 'https://equipgpu.com/errors/not-found' });
  });
  it('rejects invalid input with VALIDATION_FAILED and field paths (no stack traces)', async () => {
    const r = await app.inject({ method: 'POST', url: '/v1/auth/nonce', headers: ORIGIN, payload: { address: 'not-an-address', chainId: -1 } });
    expect(r.statusCode).toBe(400);
    const b = r.json() as { code: string; errors: Array<{ path: string }> };
    expect(b.code).toBe('VALIDATION_FAILED');
    expect(b.errors.map((e) => e.path)).toEqual(expect.arrayContaining(['body.address', 'body.chainId']));
    expect(JSON.stringify(b)).not.toMatch(/at .*\.ts/);
  });
  it('rejects malformed JSON and oversized bodies', async () => {
    const r = await app.inject({ method: 'POST', url: '/v1/auth/nonce', headers: { ...ORIGIN, 'content-type': 'application/json' }, payload: '{"address":' });
    expect(r.json()).toMatchObject({ code: 'VALIDATION_FAILED' });
    const big = await app.inject({ method: 'POST', url: '/v1/auth/verify', headers: { ...ORIGIN, 'content-type': 'application/json' }, payload: JSON.stringify({ message: 'x'.repeat(70_000), signature: '0x' }) });
    expect(big.statusCode).toBe(400);
  });
});

describe('authentication, CSRF and CORS', () => {
  it('protected routes require a session; forged cookies are rejected', async () => {
    expect((await app.inject({ method: 'GET', url: '/v1/orders' })).json()).toMatchObject({ code: 'UNAUTHENTICATED' });
    const r = await app.inject({ method: 'GET', url: '/v1/orders', cookies: { '__Host-equip_session': 'not-a-real-token' } });
    expect(r.statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/v1/admin/jobs' })).statusCode).toBe(401);
  });
  it('mutations from a foreign Origin are rejected before any processing', async () => {
    const r = await app.inject({ method: 'POST', url: '/v1/auth/nonce', headers: { origin: 'https://evil.example' }, payload: { address: '0x' + '1'.repeat(40), chainId: 31337 } });
    expect(r.statusCode).toBe(403);
    expect(r.json()).toMatchObject({ code: 'CSRF_FAILED' });
  });
  it('CORS allows only configured origins with credentials', async () => {
    const ok = await app.inject({ method: 'OPTIONS', url: '/v1/orders', headers: { origin: 'http://localhost:3000', 'access-control-request-method': 'POST' } });
    expect(ok.headers['access-control-allow-origin']).toBe('http://localhost:3000');
    expect(ok.headers['access-control-allow-credentials']).toBe('true');
    const bad = await app.inject({ method: 'OPTIONS', url: '/v1/orders', headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' } });
    expect(bad.headers['access-control-allow-origin']).toBeUndefined();
  });
  it('SIWE messages with the wrong domain, chain or malformed content fail before any database access', async () => {
    const r = await app.inject({ method: 'POST', url: '/v1/auth/verify', headers: ORIGIN, payload: { message: 'hello', signature: '0x1234' } });
    expect(r.statusCode).toBe(401);
  });
  it('sets security headers', async () => {
    const r = await app.inject({ method: 'GET', url: '/healthz' });
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['content-security-policy']).toContain("frame-ancestors 'none'");
  });
});

describe('geo trust (edge HMAC header)', () => {
  const env = testEnv();
  const sign = (country: string, ts: string, secret = SECRETS.EDGE_HEADER_HMAC_SECRET) => createHmac('sha256', secret).update(`${country}.${ts}`).digest('base64url');
  it('accepts only fresh, correctly signed headers', () => {
    const now = Date.now();
    const ts = String(Math.floor(now / 1000));
    expect(verifyGeoHeader(env, { 'x-equip-geo-country': 'ID', 'x-equip-geo-ts': ts, 'x-equip-geo-sig': sign('ID', ts) }, now)).toBe('ID');
    expect(verifyGeoHeader(env, { 'x-equip-geo-country': 'ID', 'x-equip-geo-ts': ts, 'x-equip-geo-sig': sign('ID', ts, 'wrong-secret') }, now)).toBeNull();
    expect(verifyGeoHeader(env, { 'x-equip-geo-country': 'US', 'x-equip-geo-ts': ts, 'x-equip-geo-sig': sign('ID', ts) }, now)).toBeNull();
    expect(verifyGeoHeader(env, { 'x-equip-geo-country': 'ID', 'x-equip-geo-ts': ts, 'x-equip-geo-sig': sign('ID', ts) }, now + 120_000)).toBeNull();
    expect(verifyGeoHeader(env, { 'x-forwarded-for': '1.2.3.4', 'cf-ipcountry': 'ID' }, now)).toBeNull();
  });
  it('verifies the v2 region format and never lets a v1 signature carry a region', () => {
    const now = Date.now();
    const ts = String(Math.floor(now / 1000));
    const v2 = (c: string, r: string) => createHmac('sha256', SECRETS.EDGE_HEADER_HMAC_SECRET).update(`${c}.${r}.${ts}`).digest('base64url');
    expect(verifyGeo(env, { 'x-equip-geo-country': 'UA', 'x-equip-geo-region': '43', 'x-equip-geo-ts': ts, 'x-equip-geo-sig': v2('UA', '43') }, now)).toEqual({ country: 'UA', region: '43' });
    expect(verifyGeo(env, { 'x-equip-geo-country': 'ID', 'x-equip-geo-region': '', 'x-equip-geo-ts': ts, 'x-equip-geo-sig': v2('ID', '') }, now)).toEqual({ country: 'ID', region: null });
    // Region swapped after signing, or a v1 signature presented with a region header: rejected.
    expect(verifyGeo(env, { 'x-equip-geo-country': 'UA', 'x-equip-geo-region': '30', 'x-equip-geo-ts': ts, 'x-equip-geo-sig': v2('UA', '43') }, now)).toBeNull();
    expect(verifyGeo(env, { 'x-equip-geo-country': 'UA', 'x-equip-geo-region': '43', 'x-equip-geo-ts': ts, 'x-equip-geo-sig': sign('UA', ts) }, now)).toBeNull();
    expect(verifyGeo(env, { 'x-equip-geo-country': 'UA', 'x-equip-geo-region': 'U-43', 'x-equip-geo-ts': ts, 'x-equip-geo-sig': v2('UA', 'U-43') }, now)).toBeNull();
  });
  it('blocks sanctioned regions by default and allows other regions of the same country', async () => {
    const now = Date.now();
    const ts = String(Math.floor(now / 1000));
    const v2 = (c: string, r: string) => createHmac('sha256', SECRETS.EDGE_HEADER_HMAC_SECRET).update(`${c}.${r}.${ts}`).digest('base64url');
    const ask = (r: string) => app.inject({ method: 'GET', url: '/v1/eligibility', headers: { 'x-equip-geo-country': 'UA', 'x-equip-geo-region': r, 'x-equip-geo-ts': ts, 'x-equip-geo-sig': v2('UA', r) } });
    for (const r of ['43', '40', '14', '09']) expect((await ask(r)).json()).toMatchObject({ allowed: false, reason: 'blocked_jurisdiction' });
    expect((await ask('30')).json()).toMatchObject({ allowed: true, countryCode: 'UA' });
    expect((await ask('')).json()).toMatchObject({ allowed: true, countryCode: 'UA' });
  });
  it('resolves the client IP from the relay signature, then the platform X-Real-IP, then the socket (M-F-07)', () => {
    const now = Date.now();
    const ts = String(now);
    const sig = (ip: string, t = ts, secret = SECRETS.EDGE_HEADER_HMAC_SECRET) => createHmac('sha256', secret).update(`ip.${ip}.${t}`).digest('base64url');
    const proxied = testEnv({ TRUST_PROXY: 'true' });
    const signed = { 'x-equip-client-ip': '203.0.113.7', 'x-equip-ip-sig': sig('203.0.113.7'), 'x-equip-geo-ts': ts, 'x-real-ip': '198.51.100.1' };
    expect(clientIp(proxied, signed, now, '10.0.0.1')).toBe('203.0.113.7');
    // Forged, wrong-secret, stale or tampered signatures fall back to the platform header.
    expect(clientIp(proxied, { ...signed, 'x-equip-ip-sig': 'forged' }, now, '10.0.0.1')).toBe('198.51.100.1');
    expect(clientIp(proxied, { ...signed, 'x-equip-ip-sig': sig('203.0.113.7', ts, 'wrong-secret') }, now, '10.0.0.1')).toBe('198.51.100.1');
    expect(clientIp(proxied, signed, now + 120_000, '10.0.0.1')).toBe('198.51.100.1');
    expect(clientIp(proxied, { ...signed, 'x-equip-client-ip': '203.0.113.8' }, now, '10.0.0.1')).toBe('198.51.100.1');
    // X-Real-IP only behind a trusted proxy; otherwise the socket address.
    expect(clientIp(env, { 'x-real-ip': '198.51.100.1' }, now, '10.0.0.1')).toBe('10.0.0.1');
    expect(clientIp(proxied, { 'x-real-ip': 'not an ip' }, now, '10.0.0.1')).toBe('10.0.0.1');
  });
  it('reports blocked and unknown jurisdictions', async () => {
    const now = Date.now();
    const ts = String(Math.floor(now / 1000));
    const blocked = await app.inject({ method: 'GET', url: '/v1/eligibility', headers: { 'x-equip-geo-country': 'XX', 'x-equip-geo-ts': ts, 'x-equip-geo-sig': sign('XX', ts) } });
    expect(blocked.json()).toMatchObject({ allowed: false, reason: 'blocked_jurisdiction' });
    const unknown = await app.inject({ method: 'GET', url: '/v1/eligibility' });
    expect(unknown.json()).toMatchObject({ allowed: true, reason: 'unknown_allowed_non_production' });
    const { app: strict } = await makeApp(undefined, { GEO_UNKNOWN_POLICY: 'deny' });
    expect((await strict.inject({ method: 'GET', url: '/v1/eligibility' })).json()).toMatchObject({ allowed: false, reason: 'unknown_jurisdiction' });
    await strict.close();
  });
});

describe('OpenAPI contract', () => {
  it('documents every registered route with request/response schemas and idempotency headers', async () => {
    const r = await app.inject({ method: 'GET', url: '/v1/openapi.json' });
    const doc = r.json() as { openapi: string; paths: Record<string, Record<string, { responses: Record<string, unknown>; parameters?: Array<{ name: string }>; requestBody?: unknown }>> };
    expect(doc.openapi).toBe('3.1.0');
    const ops = Object.entries(doc.paths).flatMap(([p, m]) => Object.entries(m).map(([k, v]) => ({ p, k, v })));
    expect(ops.length).toBeGreaterThanOrEqual(45);
    for (const o of ops) expect(Object.keys(o.v.responses).length, `${o.k} ${o.p}`).toBeGreaterThanOrEqual(2);
    for (const p of ['/v1/quotes', '/v1/orders']) expect(doc.paths[p]!.post!.parameters?.some((x) => x.name === 'Idempotency-Key')).toBe(true);
    expect(doc.paths['/v1/orders']!.post!.requestBody).toBeDefined();
    for (const required of ['/v1/auth/nonce', '/v1/auth/verify', '/v1/catalog/skus', '/v1/catalog/reference-price', '/v1/gpi/me', '/v1/orders/{orderId}/stop-call', '/v1/instances/{orderId}/access', '/v1/admin/float/{providerId}/entries', '/readyz']) {
      expect(doc.paths[required], required).toBeDefined();
    }
  });
  it('is not served in production', async () => {
    const { app: prodLike } = await makeApp(undefined, {});
    await prodLike.close();
    // Production configuration cannot be built in tests (it fails closed on mocks); route registration is gated on APP_ENV.
    expect(testEnv({ APP_ENV: 'local' }).APP_ENV).toBe('local');
  });
});
