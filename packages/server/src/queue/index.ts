/**
 * PostgreSQL durable job queue (ADR-36, ARCHITECTURE.md §5.4). At-least-once delivery with idempotent
 * handlers. Claims run in short transactions with FOR UPDATE SKIP LOCKED and commit before any external
 * call. Every completion, retry or domain write made for a job is fenced by (locked_by, fencing_token);
 * a stale worker's write affects zero rows. Fencing protects database writes only, never external effects.
 */
import { inTx, type Sql } from '@equip-gpu/db';
import type pg from 'pg';
import { raiseAlert } from '../alerts';

export const QUEUES = ['provision', 'terminate', 'health', 'expiry', 'reconcile', 'orphan', 'reservation', 'indexer', 'signer',
  'settlement', 'float', 'tx-watch', 'catalog', 'price', 'alerts', 'retention'] as const;
export type QueueName = (typeof QUEUES)[number];
/** Queues that call a provider API and consume the per-provider token bucket. */
export const PROVIDER_QUEUES: readonly QueueName[] = ['provision', 'terminate', 'health', 'orphan'];

export interface EnqueueInput {
  queue: QueueName;
  dedupeKey: string;
  payload: Record<string, unknown>;
  runAt?: Date;
  priority?: number;
  maxAttempts?: number;
  orderId?: string | null;
}

export interface ClaimedJob {
  id: bigint;
  queue: QueueName;
  dedupeKey: string;
  payload: Record<string, unknown>;
  attempts: number;
  maxAttempts: number;
  fencingToken: bigint;
  lockedBy: string;
  orderId: string | null;
  leaseUntil: Date;
}

export class FencedError extends Error {
  constructor(readonly jobId: bigint) {
    super(`Job ${jobId} lease lost or fencing token is stale; write discarded`);
    this.name = 'FencedError';
  }
}

const PAYLOAD_SECRET_KEYS = /(secret|password|private|token|signature|apikey|api_key|raw)/i;

/**
 * Inserts a job inside the caller's transaction (transactional enqueue: the job exists iff the
 * surrounding state change commits). Duplicate active dedupe keys are ignored. Payloads hold IDs only.
 */
export async function enqueue(c: Sql, j: EnqueueInput): Promise<bigint | null> {
  for (const k of Object.keys(j.payload)) if (PAYLOAD_SECRET_KEYS.test(k)) throw new Error(`Job payload key "${k}" looks sensitive; payloads carry IDs only`);
  const r = await c.query<{ id: string }>(
    `insert into equip.jobs (queue, dedupe_key, payload, run_at, priority, max_attempts, order_id)
     values ($1, $2, $3, coalesce($4, now()), $5, $6, $7)
     on conflict (queue, dedupe_key) where status in ('pending','running') do nothing
     returning id`,
    [j.queue, j.dedupeKey, JSON.stringify(j.payload), j.runAt ?? null, j.priority ?? 100, j.maxAttempts ?? 8, j.orderId ?? null],
  );
  return r.rows[0] ? BigInt(r.rows[0].id) : null;
}

interface JobRow { id: string; queue: QueueName; dedupe_key: string; payload: Record<string, unknown>; attempts: number; max_attempts: number; fencing_token: string; locked_by: string; order_id: string | null; lease_until: Date }
const toJob = (r: JobRow): ClaimedJob => ({
  id: BigInt(r.id), queue: r.queue, dedupeKey: r.dedupe_key, payload: r.payload, attempts: r.attempts, maxAttempts: r.max_attempts,
  fencingToken: BigInt(r.fencing_token), lockedBy: r.locked_by, orderId: r.order_id, leaseUntil: r.lease_until,
});

/** Consumes one token from a per-key bucket (provider rate limits) inside the claim transaction. */
export async function takeToken(c: Sql, key: string, capacity: number, refillPerMinute: number): Promise<boolean> {
  await c.query('insert into equip.rate_limit_buckets (key, tokens, capacity, refill_per_minute) values ($1, $2, $2, $3) on conflict (key) do nothing', [key, capacity, refillPerMinute]);
  const r = await c.query(
    `with b as (select key, least(capacity, tokens + floor(extract(epoch from (now() - refilled_at)) * refill_per_minute / 60)::int) as avail,
                       floor(extract(epoch from (now() - refilled_at)) * refill_per_minute / 60)::int as gained
                from equip.rate_limit_buckets where key = $1 for update)
     update equip.rate_limit_buckets r set tokens = b.avail - 1, refilled_at = case when b.gained > 0 then now() else r.refilled_at end
     from b where r.key = b.key and b.avail >= 1 returning r.tokens`,
    [key],
  );
  return (r.rowCount ?? 0) > 0;
}

/** Claims up to `limit` due jobs atomically (SKIP LOCKED); commits before returning. */
export async function claim(pool: pg.Pool, o: { queues: QueueName[]; limit: number; workerId: string; leaseSeconds: number; providerBucket?: { key: string; capacity: number; refillPerMinute: number } }): Promise<ClaimedJob[]> {
  return inTx(pool, 'app_worker', {}, async (c) => {
    let queues = o.queues;
    if (o.providerBucket && queues.some((q) => PROVIDER_QUEUES.includes(q))) {
      const ok = await takeToken(c, o.providerBucket.key, o.providerBucket.capacity, o.providerBucket.refillPerMinute);
      if (!ok) queues = queues.filter((q) => !PROVIDER_QUEUES.includes(q));
    }
    if (queues.length === 0) return [];
    const r = await c.query<JobRow>(
      `with next as (
         select id from equip.jobs
         where status = 'pending' and run_at <= now() and queue = any($1)
         order by priority, run_at
         for update skip locked
         limit $2)
       update equip.jobs j
       set status = 'running', locked_by = $3, lease_until = now() + make_interval(secs => $4),
           fencing_token = j.fencing_token + 1, attempts = j.attempts + 1, updated_at = now()
       from next where j.id = next.id
       returning j.id, j.queue, j.dedupe_key, j.payload, j.attempts, j.max_attempts, j.fencing_token, j.locked_by, j.order_id, j.lease_until`,
      [queues, o.limit, o.workerId, o.leaseSeconds],
    );
    for (const row of r.rows) {
      await c.query('insert into equip.job_attempts (job_id, attempt, fencing_token, worker_id, started_at) values ($1, $2, $3, $4, now())', [row.id, row.attempts, row.fencing_token, o.workerId]);
    }
    return r.rows.map(toJob);
  });
}

/** Re-claims jobs whose lease expired while running (crash recovery); normal claims do this implicitly. */
export async function recoverExpiredLeases(pool: pg.Pool): Promise<number> {
  return inTx(pool, 'app_worker', {}, async (c) => {
    const r = await c.query(
      `update equip.jobs set status = 'pending', locked_by = null, lease_until = null, updated_at = now(),
         last_error = jsonb_build_object('reason', 'lease_expired', 'at', now())
       where status = 'running' and lease_until < now() returning id`,
    );
    await c.query(
      `update equip.job_attempts a set finished_at = now(), outcome = 'lease_lost'
       where finished_at is null and exists (select 1 from equip.jobs j where j.id = a.job_id and j.status = 'pending' and a.fencing_token = j.fencing_token)`,
    );
    return r.rowCount ?? 0;
  });
}

/** Extends the lease if this worker still owns the job with the same fencing token. */
export async function renewLease(pool: pg.Pool, job: ClaimedJob, leaseSeconds: number): Promise<boolean> {
  return inTx(pool, 'app_worker', {}, async (c) => {
    const r = await c.query<{ lease_until: Date }>(
      `update equip.jobs set lease_until = now() + make_interval(secs => $4), updated_at = now()
       where id = $1 and locked_by = $2 and fencing_token = $3 and status = 'running' and lease_until > now() returning lease_until`,
      [job.id.toString(), job.lockedBy, job.fencingToken.toString(), leaseSeconds],
    );
    if (r.rows[0]) job.leaseUntil = r.rows[0].lease_until;
    return (r.rowCount ?? 0) > 0;
  });
}

/** Locks the job row and verifies ownership; throws FencedError when the lease is lost. */
async function assertOwnership(c: Sql, job: ClaimedJob): Promise<void> {
  const r = await c.query(
    `select 1 from equip.jobs where id = $1 and locked_by = $2 and fencing_token = $3 and status = 'running' for update`,
    [job.id.toString(), job.lockedBy, job.fencingToken.toString()],
  );
  if ((r.rowCount ?? 0) === 0) throw new FencedError(job.id);
}

/**
 * Runs domain writes on behalf of a job in one transaction, fenced by the job's token. If the lease was
 * lost (another worker reclaimed the job) nothing is written and FencedError is thrown.
 */
export async function fenced<T>(pool: pg.Pool, job: ClaimedJob, fn: (c: pg.PoolClient) => Promise<T>, role: 'app_worker' | 'app_indexer' = 'app_worker'): Promise<T> {
  return inTx(pool, role, {}, async (c) => {
    await assertOwnership(c, job);
    return fn(c);
  });
}

async function finishAttempt(c: Sql, job: ClaimedJob, outcome: string, error: unknown = null): Promise<void> {
  await c.query('update equip.job_attempts set finished_at = now(), outcome = $3, error = $4 where job_id = $1 and fencing_token = $2 and finished_at is null',
    [job.id.toString(), job.fencingToken.toString(), outcome, error === null ? null : JSON.stringify(error)]);
}

/** Marks the job succeeded (fenced), optionally with extra domain writes in the same transaction. */
export async function complete(pool: pg.Pool, job: ClaimedJob, extra?: (c: pg.PoolClient) => Promise<void>): Promise<void> {
  await inTx(pool, 'app_worker', {}, async (c) => {
    await assertOwnership(c, job);
    if (extra) await extra(c);
    await c.query(`update equip.jobs set status = 'succeeded', locked_by = null, lease_until = null, completed_at = now(), updated_at = now() where id = $1`, [job.id.toString()]);
    await finishAttempt(c, job, 'succeeded');
  });
}

export interface BackoffPolicy { baseMs: number; capMs: number; random?: () => number }

/** Exponential backoff with ±20 % jitter: min(base × 2^(attempts−1), cap). */
export function backoffMs(attempts: number, p: BackoffPolicy): number {
  const raw = Math.min(p.baseMs * 2 ** Math.max(0, attempts - 1), p.capMs);
  const jitter = (((p.random ?? Math.random)() * 2) - 1) * 0.2 * raw;
  return Math.max(0, Math.round(raw + jitter));
}

export interface JobFailure { message: string; code?: string; permanent?: boolean }

/** Schedules a retry or dead-letters the job (fenced). Dead letters raise an operator alert. */
export async function fail(pool: pg.Pool, job: ClaimedJob, failure: JobFailure, policy: BackoffPolicy): Promise<'retry' | 'dead'> {
  return inTx(pool, 'app_worker', {}, async (c) => {
    await assertOwnership(c, job);
    const err = { message: failure.message.slice(0, 500), code: failure.code ?? null, attempt: job.attempts };
    if (failure.permanent || job.attempts >= job.maxAttempts) {
      await c.query(`update equip.jobs set status = 'dead', locked_by = null, lease_until = null, last_error = $2, updated_at = now() where id = $1`, [job.id.toString(), JSON.stringify(err)]);
      await finishAttempt(c, job, 'dead', err);
      await raiseAlert(c, { kind: 'job_dead_letter', severity: 'critical', dedupeKey: `job-dead:${job.id}`, details: { jobId: job.id.toString(), queue: job.queue, dedupeKey: job.dedupeKey, orderId: job.orderId, error: err } });
      return 'dead';
    }
    const delay = backoffMs(job.attempts, policy);
    await c.query(`update equip.jobs set status = 'pending', locked_by = null, lease_until = null, last_error = $2, run_at = now() + make_interval(secs => $3::double precision / 1000), updated_at = now() where id = $1`,
      [job.id.toString(), JSON.stringify(err), delay]);
    await finishAttempt(c, job, 'retry', err);
    return 'retry';
  });
}

/** Re-schedules a job without counting it as a failure (e.g. waiting for readiness), fenced. */
export async function reschedule(pool: pg.Pool, job: ClaimedJob, delayMs: number, note: string, extra?: (c: pg.PoolClient) => Promise<void>): Promise<void> {
  await inTx(pool, 'app_worker', {}, async (c) => {
    await assertOwnership(c, job);
    if (extra) await extra(c);
    await c.query(`update equip.jobs set status = 'pending', locked_by = null, lease_until = null, attempts = greatest(attempts - 1, 0),
        last_error = jsonb_build_object('note', $2::text), run_at = now() + make_interval(secs => $3::double precision / 1000), updated_at = now() where id = $1`,
      [job.id.toString(), note.slice(0, 200), delayMs]);
    await finishAttempt(c, job, 'retry', { note });
  });
}

/** Cancels pending jobs for a dedupe key (e.g. superseded because the order is terminal). */
export async function cancelPending(c: Sql, queue: QueueName, dedupeKey: string): Promise<number> {
  const r = await c.query(`update equip.jobs set status = 'cancelled', updated_at = now() where queue = $1 and dedupe_key = $2 and status = 'pending'`, [queue, dedupeKey]);
  return r.rowCount ?? 0;
}

/**
 * Audited operator replay of a dead-lettered job with a small fresh attempt budget. Runs as app_admin;
 * the caller records the audit entry in the same transaction.
 */
export async function adminRetryDead(c: Sql, jobId: bigint, extraAttempts = 3): Promise<boolean> {
  const r = await c.query(`update equip.jobs set status = 'pending', run_at = now(), max_attempts = attempts + $2, locked_by = null, lease_until = null,
      last_error = coalesce(last_error, '{}'::jsonb) || jsonb_build_object('replayed_at', now()), updated_at = now()
    where id = $1 and status = 'dead' returning id`, [jobId.toString(), extraAttempts]);
  return (r.rowCount ?? 0) > 0;
}

export interface QueueStats { queue: string; pending: number; running: number; dead: number; oldestPendingSeconds: number | null; expiredLeases: number }

export async function queueStats(c: Sql): Promise<QueueStats[]> {
  const r = await c.query<{ queue: string; pending: string; running: string; dead: string; oldest: string | null; expired: string }>(
    `select queue,
            count(*) filter (where status = 'pending')::text pending,
            count(*) filter (where status = 'running')::text running,
            count(*) filter (where status = 'dead')::text dead,
            extract(epoch from now() - min(run_at) filter (where status = 'pending' and run_at <= now()))::text oldest,
            count(*) filter (where status = 'running' and lease_until < now())::text expired
     from equip.jobs group by queue order by queue`,
  );
  return r.rows.map((x) => ({ queue: x.queue, pending: Number(x.pending), running: Number(x.running), dead: Number(x.dead), oldestPendingSeconds: x.oldest === null ? null : Math.round(Number(x.oldest)), expiredLeases: Number(x.expired) }));
}
