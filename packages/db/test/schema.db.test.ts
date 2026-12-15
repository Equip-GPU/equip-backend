/**
 * Real PostgreSQL integration tests (dedicated Supabase test project). Covers fresh migration apply,
 * re-apply idempotency, RLS and grants under the actual application roles, constraints and rollback.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../src/migrate';
import { seedDevFixtures } from '../src/seed';
import { openTestDatabase, resetAndMigrate, type TestDatabase } from '../src/testing';

let t: TestDatabase;
const U1 = '00000000-0000-4000-8000-0000000000a1';
const U2 = '00000000-0000-4000-8000-0000000000a2';
const W1 = 'a1'.repeat(20);
const W2 = 'a2'.repeat(20);

async function asRole<T>(role: string, settings: Record<string, string>, fn: (q: (text: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>) => Promise<T>): Promise<T> {
  const c = await t.pool.connect();
  try {
    await c.query('begin');
    await c.query(`set local role ${role}`);
    for (const [k, v] of Object.entries(settings)) await c.query('select set_config($1, $2, true)', [k, v]);
    // Each statement runs in its own savepoint so an expected rejection does not abort the transaction.
    let n = 0;
    const r = await fn(async (text, values) => {
      const sp = `sp${n++}`;
      await c.query(`savepoint ${sp}`);
      try {
        const res = await c.query(text, values as unknown[]);
        await c.query(`release savepoint ${sp}`);
        return res;
      } catch (e) {
        await c.query(`rollback to savepoint ${sp}`);
        throw e;
      }
    });
    await c.query('rollback');
    return r;
  } catch (e) {
    await c.query('rollback').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

beforeAll(async () => {
  t = await openTestDatabase();
  await resetAndMigrate(t);
  await seedDevFixtures(t.pool, 'test');
  await t.pool.query(`insert into equip.users (id, wallet_address) values ($1, decode($2,'hex')), ($3, decode($4,'hex'))`, [U1, W1, U2, W2]);
  const sku = await t.pool.query<{ id: string; onchain_sku_id: Buffer; provider_id: string }>("select id, onchain_sku_id, provider_id from equip.skus limit 1");
  const s = sku.rows[0]!;
  await t.pool.query(`insert into equip.orders (chain_id, escrow_address, onchain_order_id, buyer_address, user_id, sku_id, onchain_sku_id, provider_id, units, hours,
    price_per_unit_hour, amount, fee_bps, payout_address, treasury_address, source, status, created_block, created_block_hash, created_tx, created_at_chain)
    values (31337, decode($1,'hex'), 1, decode($2,'hex'), $3, $4, $5, $6, 1, 1, 1000000, 1000000, 800, decode($1,'hex'), decode($1,'hex'), 'direct', 'Pending', 1, decode($7,'hex'), decode($7,'hex'), now())`,
    ['51'.repeat(20), W1, U1, s.id, s.onchain_sku_id, s.provider_id, 'ab'.repeat(32)]);
});

afterAll(async () => { /* pool shared across files; closed by process exit */ });

describe('migrations', () => {
  it('apply from an empty schema and re-apply as a no-op', async () => {
    await runMigrations(t.pool);
    const r = await t.pool.query<{ total: string; rls: string }>("select count(*)::text total, count(*) filter (where rowsecurity)::text rls from pg_tables where schemaname='equip'");
    expect(Number(r.rows[0]!.total)).toBeGreaterThanOrEqual(44);
    expect(r.rows[0]!.rls).toBe(r.rows[0]!.total);
  });
  it('reports the server version (Supabase default major is 17)', async () => {
    const r = await t.pool.query<{ v: string }>("select current_setting('server_version_num') v");
    expect(Number(r.rows[0]!.v)).toBeGreaterThanOrEqual(150000);
  });
});

describe('RLS and grants under application roles', () => {
  it('app_public reads the catalog but no private table', async () => {
    await asRole('app_public', {}, async (q) => {
      expect((await q('select count(*)::int n from equip.skus')).rows[0]!.n).toBe(9);
      await expect(q('select * from equip.jobs')).rejects.toThrow(/permission denied/);
      await expect(q('select * from equip.orders')).rejects.toThrow(/permission denied/);
      await expect(q('select * from equip.signer_attempts')).rejects.toThrow(/permission denied/);
    });
  });
  it('app_api only sees the requesting user\'s orders (broken object-level authorization guard)', async () => {
    expect(await asRole('app_api', { 'app.user_id': U1, 'app.wallet': W1 }, async (q) => (await q('select count(*)::int n from equip.orders')).rows[0]!.n)).toBe(1);
    expect(await asRole('app_api', { 'app.user_id': U2, 'app.wallet': W2 }, async (q) => (await q('select count(*)::int n from equip.orders')).rows[0]!.n)).toBe(0);
    expect(await asRole('app_api', {}, async (q) => (await q('select count(*)::int n from equip.orders')).rows[0]!.n)).toBe(0);
  });
  it('app_api cannot write chain-authoritative tables or insert rows for another user', async () => {
    await asRole('app_api', { 'app.user_id': U2 }, async (q) => {
      await expect(q("update equip.orders set status='Active'")).rejects.toThrow(/permission denied/);
      await expect(q('insert into equip.user_ssh_keys (user_id, name, algorithm, public_key, fingerprint) values ($1, $2, $3, $4, $5)', [U1, 'x', 'ssh-ed25519', 'k', 'f'])).rejects.toThrow(/row-level security/);
      await expect(q('select * from equip.signer_intents')).rejects.toThrow(/permission denied/);
    });
  });
  it('app_worker cannot write escrow mirrors; app_indexer can', async () => {
    await asRole('app_worker', {}, async (q) => {
      await expect(q("update equip.orders set status='Active'")).rejects.toThrow(/permission denied/);
      expect((await q('select count(*)::int n from equip.orders')).rows[0]!.n).toBe(1);
    });
    await asRole('app_indexer', {}, async (q) => {
      expect((await q("update equip.orders set finality='safe'")).rowCount).toBe(1);
    });
  });
  it('app_admin cannot post a float top-up without a second approver (dual control) nor write orders', async () => {
    await asRole('app_admin', {}, async (q) => {
      await expect(q("update equip.orders set status='Resolved'")).rejects.toThrow(/permission denied/);
      const p = await q('select provider_id from equip.float_accounts limit 1');
      await expect(q("insert into equip.float_ledger_entries (provider_id, kind, amount, sign, created_by, status) values ($1,'top_up',1,1,'a','posted')", [p.rows[0]!.provider_id])).rejects.toThrow(/row-level security|check constraint/);
    });
  });
});

describe('constraints', () => {
  it('rejects released + refunded above the order amount', async () => {
    await expect(t.pool.query('update equip.orders set released_total = 600000, refunded_total = 500000')).rejects.toThrow(/orders_released_refunded_bound/);
  });
  it('rejects a quote whose amount is not price × units × hours', async () => {
    const s = await t.pool.query<{ id: string }>('select id from equip.skus limit 1');
    await expect(t.pool.query(`insert into equip.quotes (user_id, sku_id, units, hours, method, price_per_unit_hour, amount, fee_bps, billing_mode, expires_at)
      values ($1, $2, 1, 2, 'usdg', 1000000, 1999999, 800, 'minute', now())`, [U1, s.rows[0]!.id])).rejects.toThrow(/quotes_amount_exact/);
  });
  it('rolls back a failed transaction completely', async () => {
    const c = await t.pool.connect();
    try {
      await c.query('begin');
      await c.query("insert into equip.feature_flags (key, value, updated_by) values ('test.rollback', 'true', 't')");
      await expect(c.query("insert into equip.feature_flags (key, value, updated_by) values ('test.rollback', 'true', 't')")).rejects.toThrow();
      await c.query('rollback');
    } finally { c.release(); }
    expect((await t.pool.query("select count(*)::int n from equip.feature_flags where key='test.rollback'")).rows[0]!.n).toBe(0);
  });
  it('a simulated provider can never be marked live', async () => {
    await expect(t.pool.query("update equip.providers set mode='live' where adapter='simulated'")).rejects.toThrow(/providers_simulated_is_mock/);
  });
});
