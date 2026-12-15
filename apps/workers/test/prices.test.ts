/** Price job (M-F-06) against a recording fake pool: no database, no RPC. */
import { describe, expect, it } from 'vitest';
import { parseFeedRegistry, type FeedRound, type PriceFeedReader } from '@equip-gpu/chain';
import type { ClaimedJob } from '@equip-gpu/server';
import type pg from 'pg';
import { priceHandler } from '../src/modules/prices';
import type { WorkerDeps } from '../src/deps';

const ANT = '0xbbb6c29bcc3a1028a2b54310df73f4f7a3bcb373';
const ANT_FEED = '0x2ce18e8d24018b6d25fd8d920fb4a9915f3a233f';
const NVDA = '0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec';
const NVDA_FEED = '0x321a36e441dfbada01aa6f9884f14a344e133d1f';
const NOW = new Date('2026-12-06T08:00:00Z');
const nowSec = BigInt(NOW.getTime() / 1000);
const registry = parseFeedRegistry({
  chainId: 4663, source: 'test', feeds: [
    { pair: 'ANT / USD', proxy: ANT_FEED, decimals: 8, heartbeatSeconds: 86_400, token: ANT, description: 'ANT / USD' },
    { pair: 'NVDA', proxy: NVDA_FEED, decimals: 8, heartbeatSeconds: 86_400, token: NVDA, description: 'Robinhood NVDA (24/7)' },
  ],
});
const job = { id: 1n, queue: 'price', dedupeKey: 'p', payload: {}, attempts: 1, maxAttempts: 5, fencingToken: 7n, lockedBy: 'w', orderId: null, leaseUntil: NOW } as ClaimedJob;

function fakePool(tokens: Array<{ id: string; symbol: string; address: string; feed: string }>) {
  const writes: Array<{ sql: string; params: unknown[] }> = [];
  const client = {
    async query(sql: string, params: unknown[] = []) {
      if (/from equip\.tokens/.test(sql)) return { rows: tokens, rowCount: tokens.length };
      if (/from equip\.jobs/.test(sql)) return { rows: [{}], rowCount: 1 };
      if (/^\s*insert/i.test(sql)) writes.push({ sql, params });
      return { rows: [], rowCount: 0 };
    },
    release() {},
  };
  return { pool: { connect: async () => client } as unknown as pg.Pool, writes };
}

function deps(pool: pg.Pool, reader: PriceFeedReader): WorkerDeps {
  const logger = { warn() {}, info() {}, error() {}, debug() {} };
  return { pool, env: { CHAIN_ID: 4663 }, clock: { now: () => NOW }, logger, feeds: { reader, registry } } as unknown as WorkerDeps;
}

const round = (over: Partial<FeedRound> = {}): FeedRound => ({ roundId: 5n, answer: 12_491_999_999n, startedAt: nowSec - 60n, updatedAt: nowSec - 60n, answeredInRound: 5n, decimals: 8, description: 'ANT / USD', ...over });

describe('price job (M-F-06)', () => {
  it('stores a validated chainlink price with the feed timestamp', async () => {
    const { pool, writes } = fakePool([{ id: 't-ant', symbol: 'ANT', address: ANT, feed: ANT_FEED }]);
    const reads: string[] = [];
    const r = await priceHandler(job, deps(pool, { latestRound: async (p) => { reads.push(p); return round(); } }));
    expect(r).toEqual({ kind: 'done' });
    expect(reads).toEqual([registry.feeds[0]!.proxy]);
    expect(writes).toHaveLength(1);
    expect(writes[0]!.sql).toMatch(/insert into equip\.token_prices[\s\S]*'chainlink'[\s\S]*on conflict \(token_id, observed_at\) do nothing/);
    expect(writes[0]!.params).toEqual(['t-ant', '124.91999999', '5', new Date((Number(nowSec) - 60) * 1000)]);
  });
  it('never reads or stores a feed that the registry does not pin for the token', async () => {
    const { pool, writes } = fakePool([{ id: 't-ant', symbol: 'ANT', address: ANT, feed: NVDA_FEED }]);
    let reads = 0;
    await priceHandler(job, deps(pool, { latestRound: async () => { reads++; return round(); } }));
    expect(reads).toBe(0);
    expect(writes.map((w) => w.params[0])).toEqual(['price_feed_unpinned']);
  });
  it('skips invalid rounds with an alert, skips read failures, and keeps pricing the other tokens', async () => {
    const { pool, writes } = fakePool([
      { id: 't-ant', symbol: 'ANT', address: ANT, feed: ANT_FEED },
      { id: 't-nvda', symbol: 'NVDA', address: NVDA, feed: NVDA_FEED },
    ]);
    await priceHandler(job, deps(pool, { latestRound: async (p) => (p.toLowerCase() === ANT_FEED ? round({ answer: 0n }) : round({ description: 'Robinhood NVDA (24/7)' })) }));
    expect(writes.filter((w) => /token_prices/.test(w.sql)).map((w) => w.params[0])).toEqual(['t-nvda']);
    expect(writes.filter((w) => /alerts/.test(w.sql)).map((w) => w.params[0])).toEqual(['price_feed_invalid']);

    const second = fakePool([{ id: 't-ant', symbol: 'ANT', address: ANT, feed: ANT_FEED }]);
    await priceHandler(job, deps(second.pool, { latestRound: async () => { throw new Error('rpc down'); } }));
    expect(second.writes).toHaveLength(0);
  });
  it('stores a stale round but raises an alert after heartbeat plus grace', async () => {
    const { pool, writes } = fakePool([{ id: 't-ant', symbol: 'ANT', address: ANT, feed: ANT_FEED }]);
    await priceHandler(job, deps(pool, { latestRound: async () => round({ updatedAt: nowSec - 86_400n - 3_601n }) }));
    expect(writes.map((w) => (/token_prices/.test(w.sql) ? 'price' : w.params[0]))).toEqual(['price', 'price_feed_stale']);
  });
  it('does nothing without verified feeds (simulated mode or PRICE_FEED_MODE=mock)', async () => {
    const { pool, writes } = fakePool([{ id: 't-ant', symbol: 'ANT', address: ANT, feed: ANT_FEED }]);
    const d = { ...deps(pool, { latestRound: async () => round() }), feeds: null };
    expect(await priceHandler(job, d)).toEqual({ kind: 'done' });
    expect(writes).toHaveLength(0);
  });
});
