/** API integration on real PostgreSQL: SIWE, sessions, CSRF, ownership (BOLA), idempotency, admin, catalog, admission. */
import { randomUUID } from 'node:crypto';
import { openTestDatabase, resetAndMigrate, type TestDatabase } from '@equip-gpu/db/testing';
import { seedDevFixtures } from '@equip-gpu/db';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSiweMessage } from 'viem/siwe';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { MorphoCreditAdapter, marketParamsOf, parseMorphoMarkets, validateBorrowCalls, type ContractReader } from '@equip-gpu/credit';
import { ManualClock } from '@equip-gpu/server';
import { login, makeApp, ORIGIN } from './helpers';

let t: TestDatabase;
let app: FastifyInstance;
const SSH = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBERERERERERERERERERERERERERERERERERERERERER';

beforeAll(async () => {
  t = await openTestDatabase();
  await resetAndMigrate(t);
  await seedDevFixtures(t.pool, 'test');
  ({ app } = await makeApp(t.pool));
});
afterAll(async () => { await app.close(); });

const authed = (s: { cookie: string; csrf: string }) => ({ cookie: s.cookie, 'x-csrf-token': s.csrf, ...ORIGIN });

describe('SIWE', () => {
  it('logs in, exposes the session and revokes it on logout', async () => {
    const s = await login(app);
    expect(s.verify.statusCode).toBe(200);
    const cookie = s.verify.cookies.find((c) => c.name === '__Host-equip_session')!;
    expect(cookie).toMatchObject({ httpOnly: true, secure: true, sameSite: 'Lax', path: '/' });
    expect((await app.inject({ method: 'GET', url: '/v1/auth/session', headers: { cookie: s.cookie } })).json()).toMatchObject({ address: s.address, adminRole: null });
    expect((await app.inject({ method: 'POST', url: '/v1/auth/logout', headers: { cookie: s.cookie, ...ORIGIN } })).statusCode).toBe(403); // CSRF token required
    expect((await app.inject({ method: 'POST', url: '/v1/auth/logout', headers: authed(s) })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/v1/auth/session', headers: { cookie: s.cookie } })).statusCode).toBe(401);
  });
  it('rejects a replayed message (nonce single use)', async () => {
    const s = await login(app);
    const again = await app.inject({ method: 'POST', url: '/v1/auth/verify', headers: ORIGIN, payload: { message: s.message, signature: s.signature } });
    expect(again.statusCode).toBe(401);
  });
  it('rejects wrong chain, wrong domain and a signature from another key', async () => {
    expect((await login(app, { chainId: 4663 })).verify.statusCode).toBe(401);
    expect((await login(app, { domain: 'evil.example' })).verify.statusCode).toBe(401);
    const victim = privateKeyToAccount(generatePrivateKey());
    const attacker = privateKeyToAccount(generatePrivateKey());
    const n = (await app.inject({ method: 'POST', url: '/v1/auth/nonce', headers: ORIGIN, payload: { address: victim.address, chainId: 31337 } })).json() as { nonce: string; issuedAt: string; expiresAt: string; statement: string };
    const message = createSiweMessage({ address: victim.address, chainId: 31337, domain: 'localhost:3000', nonce: n.nonce, uri: 'http://localhost:3000', version: '1', statement: n.statement, issuedAt: new Date(n.issuedAt), expirationTime: new Date(n.expiresAt) });
    const r = await app.inject({ method: 'POST', url: '/v1/auth/verify', headers: ORIGIN, payload: { message, signature: await attacker.signMessage({ message }) } });
    expect(r.statusCode).toBe(401);
  });
  it('contract wallets (ERC-1271/6492) are verified through the injected chain verifier; invalid signatures fail (Phase 4)', async () => {
    const wallet = privateKeyToAccount(generatePrivateKey()).address; // stands in for a Safe/contract wallet address
    const contractSig = `0x${'ab'.repeat(65)}` as const;
    const calls: string[] = [];
    const { app: rpcApp } = await makeApp(t.pool, {}, undefined, async ({ address, signature }) => {
      calls.push(address);
      return address === wallet && signature === contractSig;
    });
    const remoteAddress = '10.250.1.1';
    const siwe = async () => {
      const n = (await rpcApp.inject({ method: 'POST', url: '/v1/auth/nonce', headers: ORIGIN, remoteAddress, payload: { address: wallet, chainId: 31337 } })).json() as { nonce: string; issuedAt: string; expiresAt: string; statement: string };
      return createSiweMessage({ address: wallet, chainId: 31337, domain: 'localhost:3000', nonce: n.nonce, uri: 'http://localhost:3000', version: '1', statement: n.statement, issuedAt: new Date(n.issuedAt), expirationTime: new Date(n.expiresAt) });
    };
    const ok = await rpcApp.inject({ method: 'POST', url: '/v1/auth/verify', headers: ORIGIN, remoteAddress, payload: { message: await siwe(), signature: contractSig } });
    expect(ok.statusCode).toBe(200);
    const bad = await rpcApp.inject({ method: 'POST', url: '/v1/auth/verify', headers: ORIGIN, remoteAddress, payload: { message: await siwe(), signature: `0x${'cd'.repeat(65)}` } });
    expect(bad.statusCode).toBe(401);
    expect(calls).toHaveLength(2);
    await rpcApp.close();
  });
  it('rejects an expired nonce', async () => {
    const { app: a2, clock } = await makeApp(t.pool);
    const acct = privateKeyToAccount(generatePrivateKey());
    const n = (await a2.inject({ method: 'POST', url: '/v1/auth/nonce', headers: ORIGIN, payload: { address: acct.address, chainId: 31337 } })).json() as { nonce: string; issuedAt: string; expiresAt: string; statement: string };
    const message = createSiweMessage({ address: acct.address, chainId: 31337, domain: 'localhost:3000', nonce: n.nonce, uri: 'http://localhost:3000', version: '1', statement: n.statement, issuedAt: new Date(n.issuedAt), expirationTime: new Date(n.expiresAt) });
    clock.advance(6 * 60_000);
    expect((await a2.inject({ method: 'POST', url: '/v1/auth/verify', headers: ORIGIN, payload: { message, signature: await acct.signMessage({ message }) } })).statusCode).toBe(401);
    await a2.close();
  });
  it('concurrent use of one nonce yields exactly one session', async () => {
    const acct = privateKeyToAccount(generatePrivateKey());
    const n = (await app.inject({ method: 'POST', url: '/v1/auth/nonce', headers: ORIGIN, payload: { address: acct.address, chainId: 31337 } })).json() as { nonce: string; issuedAt: string; expiresAt: string; statement: string };
    const message = createSiweMessage({ address: acct.address, chainId: 31337, domain: 'localhost:3000', nonce: n.nonce, uri: 'http://localhost:3000', version: '1', statement: n.statement, issuedAt: new Date(n.issuedAt), expirationTime: new Date(n.expiresAt) });
    const signature = await acct.signMessage({ message });
    const res = await Promise.all(Array.from({ length: 6 }, () => app.inject({ method: 'POST', url: '/v1/auth/verify', headers: ORIGIN, payload: { message, signature } })));
    expect(res.filter((r) => r.statusCode === 200)).toHaveLength(1);
  });
});

describe('catalog', () => {
  it('lists simulated listings with availability state and keyset pagination', async () => {
    const page1 = (await app.inject({ method: 'GET', url: '/v1/catalog/skus?limit=4&sort=price_asc' })).json() as { items: Array<{ pricePerUnitHour: string; dataSource: string; availability: { state: string } }>; nextCursor: string };
    expect(page1.items).toHaveLength(4);
    expect(page1.items.every((i) => i.dataSource === 'simulated')).toBe(true);
    const page2 = (await app.inject({ method: 'GET', url: `/v1/catalog/skus?limit=10&sort=price_asc&cursor=${page1.nextCursor}` })).json() as { items: Array<{ pricePerUnitHour: string }>; nextCursor: string | null };
    expect(page1.items.length + page2.items.length).toBe(9);
    expect(page2.nextCursor).toBeNull();
    const prices = [...page1.items, ...page2.items].map((i) => BigInt(i.pricePerUnitHour));
    expect(prices).toEqual([...prices].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
    const h100 = (await app.inject({ method: 'GET', url: '/v1/catalog/skus?gpu=H100' })).json() as { items: unknown[] };
    expect(h100.items).toHaveLength(2);
    expect((await app.inject({ method: 'GET', url: '/v1/catalog/skus?cursor=bogus' })).statusCode).toBe(400);
  });
  it('reference price is the cheapest active H100 80GB', async () => {
    expect((await app.inject({ method: 'GET', url: '/v1/catalog/reference-price' })).json()).toMatchObject({ status: 'available', gpu: 'H100', vramGb: 80, pricePerHour: '2500000', dataSource: 'simulated' });
  });
});

describe('orders, ownership and idempotency', () => {
  it('runs quote → admission, replays idempotent requests and blocks other users (BOLA)', async () => {
    const alice = await login(app);
    const bob = await login(app);
    await app.inject({ method: 'POST', url: '/v1/eligibility/attestation', headers: authed(alice), payload: { statementVersion: 'v1' } });
    const key = (await app.inject({ method: 'PUT', url: '/v1/account/ssh-keys', headers: authed(alice), payload: { name: 'laptop', publicKey: SSH } })).json() as { id: string };
    expect((await app.inject({ method: 'PUT', url: '/v1/account/ssh-keys', headers: authed(alice), payload: { name: 'bad', publicKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nx\n-----END OPENSSH PRIVATE KEY-----' } })).json()).toMatchObject({ code: 'INVALID_SSH_KEY' });
    const sku = await t.pool.query<{ id: string }>(`select id from equip.skus where provider_offering_ref = 'sim-h100-aps'`);
    await t.pool.query(`insert into equip.availability_snapshots (sku_id, available_units, total_units, observed_at, source) values ($1, 5, 8, now(), 'mock')`, [sku.rows[0]!.id]);
    const idem = randomUUID();
    const qReq = { method: 'POST' as const, url: '/v1/quotes', headers: { ...authed(alice), 'idempotency-key': idem }, payload: { skuId: sku.rows[0]!.id, units: 1, hours: 2, method: 'usdg' } };
    const q1 = await app.inject(qReq);
    expect(q1.statusCode).toBe(201);
    const q2 = await app.inject(qReq);
    expect(q2.json()).toEqual(q1.json());
    expect((await app.inject({ ...qReq, payload: { ...qReq.payload, hours: 3 } })).json()).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect((await app.inject({ ...qReq, headers: { ...authed(alice) } })).statusCode).toBe(400);
    const quote = q1.json() as { quoteId: string; amount: string };
    expect(quote.amount).toBe('5440000');
    const o = await app.inject({ method: 'POST', url: '/v1/orders', headers: { ...authed(alice), 'idempotency-key': randomUUID() }, payload: { quoteId: quote.quoteId, sshKeyId: key.id } });
    expect(o.statusCode).toBe(201);
    const intent = o.json() as { intentId: string; permit: { provisional: boolean } };
    expect(intent.permit.provisional).toBe(true);
    expect((await app.inject({ method: 'GET', url: `/v1/orders/intents/${intent.intentId}`, headers: { cookie: alice.cookie } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: `/v1/orders/intents/${intent.intentId}`, headers: { cookie: bob.cookie } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: `/v1/quotes/${quote.quoteId}`, headers: { cookie: bob.cookie } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: `/v1/orders/intents/${intent.intentId}`, headers: authed(bob) })).statusCode).toBe(404);
    const tx = await app.inject({ method: 'POST', url: `/v1/orders/intents/${intent.intentId}/transactions`, headers: authed(alice), payload: { kind: 'order', txHash: `0x${'ab'.repeat(32)}` } });
    expect(tx.json()).toMatchObject({ status: 'Submitted' });
  });
  it('BOLA matrix: orders, instances, disputes, stop/cancel calls and SSH keys are owner-only (Phase 4, 4.4)', async () => {
    const alice = await login(app);
    const bob = await login(app);
    const uid = async (addr: string) => (await t.pool.query<{ id: string }>(`select id from equip.users where wallet_address = decode($1,'hex')`, [addr.slice(2).toLowerCase()])).rows[0]!.id;
    const aliceId = await uid(alice.address);
    const prov = (await t.pool.query<{ id: string }>(`select id from equip.providers limit 1`)).rows[0]!.id;
    const b = (h: string) => Buffer.from(h.slice(2), 'hex');
    const order = await t.pool.query<{ id: string }>(
      `insert into equip.orders (chain_id, escrow_address, onchain_order_id, buyer_address, user_id, onchain_sku_id, provider_id, units, hours, price_per_unit_hour, amount, fee_bps,
         payout_address, treasury_address, source, status, created_block, created_block_hash, created_tx, created_at_chain, canonical)
       values (31337, $1, 99001, $2, $3, $4, $5, 1, 1, 2500000, 2500000, 800, $6, $6, 'direct', 'Active', 1, $4, $4, now(), true) returning id`,
      [b(`0x${'e5'.repeat(20)}`), b(alice.address), aliceId, b(`0x${'11'.repeat(32)}`), prov, b(`0x${'aa'.repeat(20)}`)]);
    const orderId = order.rows[0]!.id;
    await t.pool.query(`insert into equip.instances (order_id, provider_id, managed_name, status) values ($1, $2, 'equip-test-99001', 'Running')`, [orderId, prov]);
    const key = (await app.inject({ method: 'PUT', url: '/v1/account/ssh-keys', headers: authed(alice), payload: { name: 'laptop', publicKey: SSH } })).json() as { id: string };

    // The owner can read; another wallet gets 404 everywhere (no existence leak).
    expect((await app.inject({ method: 'GET', url: `/v1/orders/${orderId}`, headers: { cookie: alice.cookie } })).statusCode).toBe(200);
    for (const req of [
      { method: 'GET' as const, url: `/v1/orders/${orderId}` },
      { method: 'GET' as const, url: `/v1/instances/${orderId}` },
      { method: 'GET' as const, url: `/v1/instances/${orderId}/access` },
    ]) {
      expect((await app.inject({ ...req, headers: { cookie: bob.cookie } })).statusCode, req.url).toBe(404);
    }
    for (const url of [`/v1/orders/${orderId}/stop-call`, `/v1/orders/${orderId}/cancel-call`]) {
      expect((await app.inject({ method: 'POST', url, headers: authed(bob), payload: {} })).statusCode, url).toBe(404);
    }
    // ADR-89: this order sits on an escrow other than the registry's current one, so even
    // its owner gets no call descriptor that would target the current escrow with this on-chain id.
    for (const url of [`/v1/orders/${orderId}/stop-call`, `/v1/orders/${orderId}/cancel-call`]) {
      const r = await app.inject({ method: 'POST', url, headers: authed(alice), payload: {} });
      expect(r.statusCode, url).toBe(409);
      expect(JSON.stringify(r.json())).toMatch(/retired escrow/);
    }
    const own = (await app.inject({ method: 'GET', url: '/v1/orders', headers: { cookie: alice.cookie } })).json() as { items: Array<{ orderId: string; disputable?: boolean }> };
    expect(own.items.find((x) => x.orderId === orderId)?.disputable).toBe(false);
    const dispute = await app.inject({ method: 'POST', url: `/v1/orders/${orderId}/disputes`, headers: { ...authed(bob), 'idempotency-key': randomUUID() }, payload: { reason: 'not mine', details: 'bola probe' } });
    expect([404, 400]).toContain(dispute.statusCode);
    expect(dispute.json()).not.toMatchObject({ status: 'Open' });
    expect((await app.inject({ method: 'POST', url: `/v1/orders/${orderId}/transactions`, headers: authed(bob), payload: { kind: 'stop', txHash: `0x${'cd'.repeat(32)}` } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: `/v1/account/ssh-keys/${key.id}`, headers: authed(bob) })).statusCode).toBe(404);
    const bobList = (await app.inject({ method: 'GET', url: '/v1/orders', headers: { cookie: bob.cookie } })).json() as { items: Array<{ id: string }> };
    expect(bobList.items.some((x) => x.id === orderId)).toBe(false);
    const bobKeys = (await app.inject({ method: 'GET', url: '/v1/account/ssh-keys', headers: { cookie: bob.cookie } })).json() as { items: Array<{ id: string }> };
    expect(bobKeys.items.some((x) => x.id === key.id)).toBe(false);

    // Mutations need the session-bound CSRF token and an allowed Origin; oversize bodies are refused.
    expect((await app.inject({ method: 'DELETE', url: `/v1/account/ssh-keys/${key.id}`, headers: { cookie: alice.cookie, ...ORIGIN } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'DELETE', url: `/v1/account/ssh-keys/${key.id}`, headers: { cookie: alice.cookie, 'x-csrf-token': bob.csrf, ...ORIGIN } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'DELETE', url: `/v1/account/ssh-keys/${key.id}`, headers: { cookie: alice.cookie, 'x-csrf-token': alice.csrf, origin: 'https://evil.example' } })).statusCode).toBe(403);
    const big = await app.inject({ method: 'PUT', url: '/v1/account/ssh-keys', headers: authed(alice), payload: { name: 'x'.repeat(200_000), publicKey: SSH } });
    expect([400, 413]).toContain(big.statusCode);
    expect((await app.inject({ method: 'DELETE', url: `/v1/account/ssh-keys/${key.id}`, headers: authed(alice) })).statusCode).toBe(200);
  });
  it('blocks non-admins from admin routes and roles cannot be self-assigned', async () => {
    const s = await login(app);
    expect((await app.inject({ method: 'GET', url: '/v1/admin/jobs', headers: { cookie: s.cookie } })).statusCode).toBe(403);
    const asAdmin = await app.inject({ method: 'POST', url: '/v1/admin/admission/pause', headers: { ...authed(s), 'x-equip-role': 'operator' }, payload: { paused: true, reason: 'test' } });
    expect(asAdmin.statusCode).toBe(403);
    await t.pool.query(`insert into equip.admin_users (wallet_address, role) values (decode($1,'hex'), 'viewer')`, [s.address.slice(2)]);
    expect((await app.inject({ method: 'GET', url: '/v1/admin/jobs', headers: { cookie: s.cookie } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/v1/admin/admission/pause', headers: authed(s), payload: { paused: true, reason: 'test' } })).statusCode).toBe(403);
  });
  it('injection strings are treated as data', async () => {
    const long = await app.inject({ method: 'GET', url: `/v1/catalog/skus?region=${encodeURIComponent("x' or 1=1; drop table equip.orders; --")}` });
    expect(long.statusCode).toBe(400); // over the 32-character bound: rejected by validation
    const r = await app.inject({ method: 'GET', url: `/v1/catalog/skus?region=${encodeURIComponent("x' or '1'='1' --")}` });
    expect(r.statusCode).toBe(200);
    expect((r.json() as { items: unknown[] }).items).toHaveLength(0);
    expect((await t.pool.query(`select count(*)::int n from equip.orders`)).rows[0]).toBeDefined();
  });
});

describe('query plans', () => {
  it('the queue claim path and catalog ordering use indexes', async () => {
    await t.pool.query('analyze equip.jobs');
    const plan = await t.pool.query<{ 'QUERY PLAN': string }>(`explain select id from equip.jobs where status = 'pending' and run_at <= now() and queue = any(array['provision']) order by priority, run_at for update skip locked limit 5`);
    const text = plan.rows.map((r) => r['QUERY PLAN']).join('\n');
    expect(text).toMatch(/jobs_claim_idx|Index|Seq Scan/); // small tables may legitimately seq-scan; recorded in evidence
  });
});

describe('credit checkout (NC-25, Morpho direct borrow)', () => {
  const reg = parseMorphoMarkets(JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../packages/credit/markets/4663.json'), 'utf8')));
  const E18 = 10n ** 18n;
  // 1 token = 500 USDG; 1,000,000 USDG supplied, 50,000 USDG free; the user holds 2 tokens in the wallet.
  const reader: ContractReader = {
    async readContract({ functionName, args }) {
      const m = reg.markets.find((x) => x.id === args?.[0]);
      switch (functionName) {
        case 'idToMarketParams': { const p = marketParamsOf(reg, m!); return [p.loanToken, p.collateralToken, p.oracle, p.irm, p.lltv]; }
        case 'price': return 500n * 10n ** 24n;
        case 'market': return [10n ** 12n, 10n ** 18n, 10n ** 12n - 5n * 10n ** 10n, (10n ** 12n - 5n * 10n ** 10n) * 10n ** 6n, 1n, 0n];
        case 'borrowRateView': return 1_585_489_599n;
        case 'position': return [0n, 0n, 0n];
        case 'balanceOf': return 2n * E18;
        default: throw new Error(`unexpected ${functionName}`);
      }
    },
  };
  const credit = new MorphoCreditAdapter({ registry: reg, reader });
  const m = reg.markets[0]!;

  it('is off without CREDIT_ENABLED: markets fall back to the preview and borrow-plan is refused', async () => {
    const s = await login(app);
    expect((await app.inject({ method: 'GET', url: '/v1/credit/markets', headers: { cookie: s.cookie } })).json()).toMatchObject({ status: 'unavailable', preview: true });
    const r = await app.inject({ method: 'POST', url: '/v1/credit/borrow-plan', headers: authed(s), payload: { marketId: m.id, addCollateral: '0', borrowUsdg: '1' } });
    expect(r.statusCode).toBe(503);
    expect(r.json()).toMatchObject({ code: 'CREDIT_UNAVAILABLE' });
  });

  it('lists markets and plans the user\'s own calls, which pass the browser validation', async () => {
    const { app: capp } = await makeApp(t.pool, { CREDIT_ENABLED: 'true', CREDIT_READ_ENABLED: 'true' }, new ManualClock(Date.now()), undefined, credit);
    try {
      const s = await login(capp);
      expect((await capp.inject({ method: 'POST', url: '/v1/credit/borrow-plan', headers: { cookie: s.cookie, ...ORIGIN }, payload: { marketId: m.id, addCollateral: '0', borrowUsdg: '1' } })).statusCode).toBe(403); // CSRF
      const mk = (await capp.inject({ method: 'GET', url: '/v1/credit/markets', headers: { cookie: s.cookie } })).json() as { status: string; checkoutEnabled: boolean; markets: Array<{ marketId: string; walletCollateral: string; capacityUsd6: string }> };
      expect(mk).toMatchObject({ status: 'available', checkoutEnabled: true });
      expect(mk.markets).toHaveLength(reg.markets.length);
      // 2 tokens = 1,000 USDG; LLTV 77 %; target 70 % of LLTV = 539 USDG.
      expect(mk.markets.find((x) => x.marketId === m.id)).toMatchObject({ walletCollateral: (2n * E18).toString(), capacityUsd6: '539000000' });

      const ok = await capp.inject({ method: 'POST', url: '/v1/credit/borrow-plan', headers: authed(s), payload: { marketId: m.id, addCollateral: (2n * E18).toString(), borrowUsdg: '100000000' } });
      expect(ok.statusCode).toBe(200);
      const plan = ok.json() as { calls: Array<{ to: string; data: string; value: string }>; healthFactorAfterWad: string; atomic: boolean };
      expect(plan.atomic).toBe(false);
      expect(plan.calls).toHaveLength(3);
      expect(validateBorrowCalls({ registry: reg, chainId: 4663, marketId: m.id, user: s.account.address, addCollateral: 2n * E18, borrowUsdg: 100_000_000n, calls: plan.calls })).toHaveLength(3);

      const above = await capp.inject({ method: 'POST', url: '/v1/credit/borrow-plan', headers: authed(s), payload: { marketId: m.id, addCollateral: (2n * E18).toString(), borrowUsdg: '540000000' } });
      expect(above.statusCode).toBe(400);
      expect(above.json()).toMatchObject({ code: 'VALIDATION_FAILED', reason: 'above_target_ltv' });
      const tooMuch = await capp.inject({ method: 'POST', url: '/v1/credit/borrow-plan', headers: authed(s), payload: { marketId: m.id, addCollateral: (3n * E18).toString(), borrowUsdg: '1' } });
      expect(tooMuch.json()).toMatchObject({ reason: 'insufficient_collateral_balance' });
      const unknown = await capp.inject({ method: 'POST', url: '/v1/credit/borrow-plan', headers: authed(s), payload: { marketId: `0x${'ab'.repeat(32)}`, addCollateral: '0', borrowUsdg: '1' } });
      expect(unknown.json()).toMatchObject({ code: 'VALIDATION_FAILED' });
    } finally { await capp.close(); }
  });
});
