/** Worker integration on real PostgreSQL with SimulatedChain/SimulatedProvider (subphases 2.10, 2.11, 2.14, 2.19). */
import { openTestDatabase, resetAndMigrate, type TestDatabase } from '@equip-gpu/db/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import { claim, enqueue } from '@equip-gpu/server';
import { inTx } from '@equip-gpu/db';
import { indexerStreamOf } from '../src/compose';
import { BLOCK_RETENTION } from '../src/modules/indexer';
import { retentionHandler } from '../src/modules/operations';
import { createHarness, harnessEnv, type Harness } from '../src/demo/harness';
import { crashBeforePersist, expiryDuringDowntime, happyPath, orphanSafety, reorgBeforeStart, replayNoSideEffects, rpcGapIsNotReorg } from '../src/demo/scenarios';

let t: TestDatabase;
let h: Harness;
beforeEach(async () => { t = await openTestDatabase(); await resetAndMigrate(t); h = await createHarness(t); });

describe('simulated lifecycle', () => {
  it('happy path: admission → order → provisioning → confirmStart → health → stop → terminate → settlement → reconciliation', async () => { await happyPath(h); });
  it('crash after provider create before persistence is reconciled without duplicates', async () => { await crashBeforePersist(h); });
  it('reorg removing OrderCreated rewinds the cursor and quarantines the reservation', async () => { await reorgBeforeStart(h); });
  it('RPC gap (missing blocks) neither rewinds nor pauses the indexer (M-F-20)', async () => { await rpcGapIsNotReorg(h); });
  it('expiry during worker downtime is enforced on restart without overbilling', async () => { await expiryDuringDowntime(h); });
  it('orphan reconciler respects grace and never terminates unmanaged resources', async () => { await orphanSafety(h); });
  it('historical replay projects events without provisioning or termination side effects (ADR-78)', async () => {
    const replay = await createHarness(t, harnessEnv({ INDEXER_REPLAY_UNTIL_BLOCK: '1000000' }));
    await replayNoSideEffects(replay);
  });
  it('retention prunes finished jobs and block headers far behind the cursor, nothing else (ADR-89 follow-up)', async () => {
    const pool = h.deps.pool;
    await pool.query(`insert into equip.jobs (queue, dedupe_key, payload, status, completed_at, updated_at) values
      ('health', 'old-done', '{}', 'succeeded', now() - interval '3 days', now() - interval '3 days'),
      ('health', 'new-done', '{}', 'succeeded', now(), now()),
      ('health', 'old-dead', '{}', 'dead', now() - interval '20 days', now() - interval '20 days'),
      ('health', 'recent-dead', '{}', 'dead', now() - interval '3 days', now() - interval '3 days'),
      ('health', 'waiting', '{}', 'pending', null, now() - interval '3 days')`);
    await pool.query(`insert into equip.job_attempts (job_id, attempt, fencing_token, worker_id, started_at, finished_at, outcome)
      select id, 1, 1, 'w', now() - interval '3 days', now() - interval '3 days', 'succeeded' from equip.jobs where dedupe_key = 'old-done'`);
    await inTx(pool, 'app_worker', {}, (c) => enqueue(c, { queue: 'retention', dedupeKey: 'retention:test', payload: {} }));
    const [job] = await claim(pool, { queues: ['retention'], limit: 1, workerId: 'retention-test', leaseSeconds: 60 });
    await retentionHandler(job!, h.deps);
    const left = (await pool.query<{ dedupe_key: string }>(`select dedupe_key from equip.jobs where queue = 'health' order by dedupe_key`)).rows.map((r) => r.dedupe_key);
    expect(left).toEqual(['new-done', 'recent-dead', 'waiting']);
    expect((await pool.query(`select 1 from equip.job_attempts a join equip.jobs j on j.id = a.job_id where j.dedupe_key = 'old-done'`)).rowCount).toBe(0);

    const chainId = h.deps.env.CHAIN_ID;
    const stream = indexerStreamOf(h.deps.registry.contracts.GpuEscrow.address);
    const head = BLOCK_RETENTION + 5_000n;
    const hash = (n: number) => Buffer.from(n.toString(16).padStart(64, '0'), 'hex');
    await pool.query(`insert into equip.indexer_cursors (chain_id, stream, block_number) values ($1, $2, $3)
      on conflict (chain_id, stream) do update set block_number = excluded.block_number`, [chainId, stream, head.toString()]);
    await pool.query(`insert into equip.chain_blocks (chain_id, block_number, block_hash, parent_hash, block_time) values
      ($1, 100, $2, $2, now()), ($1, $3, $4, $4, now())`, [chainId, hash(100), (head - 10n).toString(), hash(Number(head - 10n))]);
    expect(await h.deps.indexer!.pruneBlocks(Date.now())).toBeGreaterThanOrEqual(1);
    const blocks = (await pool.query<{ block_number: string }>(`select block_number::text from equip.chain_blocks where chain_id = $1 and block_number in (100, $2)`, [chainId, (head - 10n).toString()])).rows.map((r) => r.block_number);
    expect(blocks).toEqual([(head - 10n).toString()]);
    expect(await h.deps.indexer!.pruneBlocks(Date.now())).toBe(0);
  });
});
