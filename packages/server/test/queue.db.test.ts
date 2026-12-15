/** PostgreSQL durable queue under real concurrency (ADR-36): claims, leases, fencing, retries, dead letter. */
import { inTx } from '@equip-gpu/db';
import { beforeEach, describe, expect, it } from 'vitest';
import type { TestDatabase } from '@equip-gpu/db/testing';
import { adminRetryDead, claim, complete, enqueue, fail, FencedError, fenced, queueStats, recoverExpiredLeases, renewLease } from '../src/queue';
import { freshDb } from './helpers';

let t: TestDatabase;
const policy = { baseMs: 10, capMs: 100, random: () => 0.5 };
beforeEach(async () => { t = await freshDb(); });

async function addJobs(n: number, queue: 'provision' | 'health' = 'health') {
  await inTx(t.pool, 'app_worker', {}, async (c) => {
    for (let i = 0; i < n; i++) await enqueue(c, { queue, dedupeKey: `job-${i}`, payload: { i } });
  });
}

describe('claiming', () => {
  it('never hands the same job to two workers (8 workers, 200 jobs)', async () => {
    await addJobs(200);
    const seen = new Map<string, string>();
    await Promise.all(Array.from({ length: 8 }, async (_, w) => {
      for (;;) {
        const jobs = await claim(t.pool, { queues: ['health'], limit: 5, workerId: `w${w}`, leaseSeconds: 30 });
        if (jobs.length === 0) break;
        for (const j of jobs) {
          expect(seen.has(j.id.toString())).toBe(false);
          seen.set(j.id.toString(), `w${w}`);
          await complete(t.pool, j);
        }
      }
    }));
    expect(seen.size).toBe(200);
    const s = await inTx(t.pool, 'app_worker', {}, (c) => queueStats(c));
    expect(s.find((x) => x.queue === 'health')).toMatchObject({ pending: 0, running: 0 });
  });
  it('deduplicates active jobs and allows the key again after completion', async () => {
    const ids = await inTx(t.pool, 'app_worker', {}, async (c) => [await enqueue(c, { queue: 'provision', dedupeKey: 'provision:1:1', payload: {} }), await enqueue(c, { queue: 'provision', dedupeKey: 'provision:1:1', payload: {} })]);
    expect(ids[0]).not.toBeNull();
    expect(ids[1]).toBeNull();
    const [j] = await claim(t.pool, { queues: ['provision'], limit: 1, workerId: 'w', leaseSeconds: 30 });
    await complete(t.pool, j!);
    expect(await inTx(t.pool, 'app_worker', {}, (c) => enqueue(c, { queue: 'provision', dedupeKey: 'provision:1:1', payload: {} }))).not.toBeNull();
  });
  it('transactional enqueue: a rolled-back state change leaves no job', async () => {
    await expect(inTx(t.pool, 'app_worker', {}, async (c) => {
      await enqueue(c, { queue: 'health', dedupeKey: 'rolled-back', payload: {} });
      throw new Error('domain failure');
    })).rejects.toThrow('domain failure');
    expect((await t.pool.query(`select count(*)::int n from equip.jobs where dedupe_key = 'rolled-back'`)).rows[0].n).toBe(0);
  });
});

describe('leases and fencing', () => {
  it('an expired lease is reclaimed; the stale worker cannot complete or write', async () => {
    await addJobs(1);
    const [stale] = await claim(t.pool, { queues: ['health'], limit: 1, workerId: 'old', leaseSeconds: 30 });
    await t.pool.query(`update equip.jobs set lease_until = now() - interval '1 second'`);
    expect(await renewLease(t.pool, stale!, 30)).toBe(false);
    expect(await recoverExpiredLeases(t.pool)).toBe(1);
    const [fresh] = await claim(t.pool, { queues: ['health'], limit: 1, workerId: 'new', leaseSeconds: 30 });
    expect(fresh!.fencingToken).toBe(stale!.fencingToken + 1n);
    await expect(complete(t.pool, stale!)).rejects.toBeInstanceOf(FencedError);
    await expect(fenced(t.pool, stale!, async (c) => { await c.query(`insert into equip.alerts (kind, severity, dedupe_key, details) values ('x','info','stale-write','{}')`); })).rejects.toBeInstanceOf(FencedError);
    expect((await t.pool.query(`select count(*)::int n from equip.alerts where dedupe_key='stale-write'`)).rows[0].n).toBe(0);
    await complete(t.pool, fresh!);
    expect((await t.pool.query(`select status from equip.jobs`)).rows[0].status).toBe('succeeded');
  });
  it('the owner can renew its lease', async () => {
    await addJobs(1);
    const [j] = await claim(t.pool, { queues: ['health'], limit: 1, workerId: 'w', leaseSeconds: 5 });
    const before = j!.leaseUntil.getTime();
    expect(await renewLease(t.pool, j!, 60)).toBe(true);
    expect(j!.leaseUntil.getTime()).toBeGreaterThan(before);
  });
});

describe('retries and dead letter', () => {
  it('backs off, dead-letters after max attempts with an alert, and supports audited replay', async () => {
    await inTx(t.pool, 'app_worker', {}, (c) => enqueue(c, { queue: 'health', dedupeKey: 'flaky', payload: {}, maxAttempts: 2 }));
    let [j] = await claim(t.pool, { queues: ['health'], limit: 1, workerId: 'w', leaseSeconds: 30 });
    expect(await fail(t.pool, j!, { message: 'transient' }, policy)).toBe('retry');
    await t.pool.query(`update equip.jobs set run_at = now()`);
    [j] = await claim(t.pool, { queues: ['health'], limit: 1, workerId: 'w', leaseSeconds: 30 });
    expect(j!.attempts).toBe(2);
    expect(await fail(t.pool, j!, { message: 'transient again' }, policy)).toBe('dead');
    expect((await t.pool.query(`select count(*)::int n from equip.alerts where kind='job_dead_letter'`)).rows[0].n).toBe(1);
    expect(await claim(t.pool, { queues: ['health'], limit: 1, workerId: 'w', leaseSeconds: 30 })).toHaveLength(0);
    expect(await inTx(t.pool, 'app_admin', {}, (c) => adminRetryDead(c, j!.id))).toBe(true);
    expect(await claim(t.pool, { queues: ['health'], limit: 1, workerId: 'w', leaseSeconds: 30 })).toHaveLength(1);
    const attempts = await t.pool.query(`select outcome from equip.job_attempts order by id`);
    expect(attempts.rows.map((r) => r.outcome)).toEqual(['retry', 'dead', null]);
  });
  it('permanent errors dead-letter immediately', async () => {
    await addJobs(1);
    const [j] = await claim(t.pool, { queues: ['health'], limit: 1, workerId: 'w', leaseSeconds: 30 });
    expect(await fail(t.pool, j!, { message: 'bad payload', permanent: true }, policy)).toBe('dead');
  });
});

describe('provider rate limiting', () => {
  it('skips provider-bound queues when the bucket is empty', async () => {
    await addJobs(3, 'provision');
    const bucket = { key: 'provider:simulated', capacity: 1, refillPerMinute: 1 };
    expect(await claim(t.pool, { queues: ['provision'], limit: 1, workerId: 'w', leaseSeconds: 30, providerBucket: bucket })).toHaveLength(1);
    expect(await claim(t.pool, { queues: ['provision'], limit: 1, workerId: 'w', leaseSeconds: 30, providerBucket: bucket })).toHaveLength(0);
  });
});
