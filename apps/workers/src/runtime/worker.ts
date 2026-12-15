/**
 * Persistent worker runtime (ADR-36, ADR-39): claims jobs from the PostgreSQL queue with bounded
 * concurrency, renews leases while handlers run, enforces per-job timeouts, maps handler results to
 * fenced queue transitions, writes a heartbeat, schedules periodic ticks with per-period dedupe keys,
 * and shuts down gracefully (stop claiming, wait for in-flight jobs up to a timeout).
 */
import { inTx } from '@equip-gpu/db';
import { claim, complete, enqueue, fail, FencedError, recoverExpiredLeases, renewLease, reschedule, type ClaimedJob, type QueueName } from '@equip-gpu/server';
import type { Handler, WorkerDeps } from '../deps';

export interface PeriodicTask { queue: QueueName; everyMs: number; payload?: Record<string, unknown> }

/**
 * Tasks whose period changed since the last successful scheduling. The queue's dedupe index only covers pending and
 * running jobs, so re-enqueueing the same period key after the job finished would run it again; scheduling therefore
 * runs once per period per process (the tick timer fires at the shortest interval, e.g. the indexer's 2 s).
 */
export function duePeriodicTasks(periodic: readonly PeriodicTask[], lastPeriod: ReadonlyMap<QueueName, number>, nowMs: number): Array<{ task: PeriodicTask; period: number }> {
  return periodic
    .map((task) => ({ task, period: Math.floor(nowMs / task.everyMs) }))
    .filter(({ task, period }) => lastPeriod.get(task.queue) !== period);
}

export class WorkerRuntime {
  private running = false;
  private inFlight = new Set<Promise<void>>();
  private timers: NodeJS.Timeout[] = [];
  private readonly lastPeriod = new Map<QueueName, number>();
  readonly stats = { processed: 0, failed: 0, fenced: 0 };

  constructor(private readonly deps: WorkerDeps, private readonly handlers: Partial<Record<QueueName, Handler>>, private readonly periodic: PeriodicTask[] = []) {}

  get queues(): QueueName[] { return Object.keys(this.handlers) as QueueName[]; }

  async heartbeat(status: 'running' | 'draining' | 'stopped'): Promise<void> {
    await inTx(this.deps.pool, 'app_worker', {}, (c) => c.query(
      `insert into equip.worker_heartbeats (worker_id, started_at, last_seen_at, version, status, details) values ($1, now(), now(), $2, $3, $4)
       on conflict (worker_id) do update set last_seen_at = now(), status = excluded.status, details = excluded.details`,
      [this.deps.workerId, '0.1.0', status, JSON.stringify({ inFlight: this.inFlight.size, ...this.stats })]));
  }

  /** Inserts the next tick of every periodic task (dedupe key per period). */
  async scheduleTicks(): Promise<void> {
    const due = duePeriodicTasks(this.periodic, this.lastPeriod, this.deps.clock.now().getTime());
    if (!due.length) return;
    await inTx(this.deps.pool, 'app_worker', {}, async (c) => {
      for (const { task, period } of due) {
        await enqueue(c, { queue: task.queue, dedupeKey: `tick:${task.queue}:${period}`, payload: task.payload ?? {}, priority: 50 });
      }
    });
    for (const { task, period } of due) this.lastPeriod.set(task.queue, period);
  }

  /** Claims and runs one batch; returns the number of jobs processed (used by tests and the demo). */
  async runOnce(limit = this.deps.env.WORKER_CONCURRENCY): Promise<number> {
    const jobs = await claim(this.deps.pool, { queues: this.queues, limit, workerId: this.deps.workerId, leaseSeconds: this.deps.env.JOB_LEASE_SECONDS, providerBucket: { key: 'provider-api', capacity: 120, refillPerMinute: 120 } });
    await Promise.all(jobs.map((j) => this.execute(j)));
    return jobs.length;
  }

  async execute(job: ClaimedJob): Promise<void> {
    const handler = this.handlers[job.queue];
    const log = this.deps.logger.child({ jobId: job.id.toString(), queue: job.queue, dedupeKey: job.dedupeKey, fencingToken: job.fencingToken.toString(), orderId: job.orderId });
    const policy = { baseMs: this.deps.env.JOB_BACKOFF_BASE_MS, capMs: this.deps.env.JOB_BACKOFF_CAP_MS };
    if (!handler) { await fail(this.deps.pool, job, { message: `no handler for ${job.queue}`, permanent: true }, policy); return; }
    const renewEvery = Math.max(1000, (this.deps.env.JOB_LEASE_SECONDS * 1000) / 3);
    let leaseLost = false;
    const renewer = setInterval(() => {
      renewLease(this.deps.pool, job, this.deps.env.JOB_LEASE_SECONDS).then((ok) => { if (!ok) leaseLost = true; }).catch(() => undefined);
    }, renewEvery);
    const timeoutMs = this.deps.env.JOB_LEASE_SECONDS * 1000 * 4;
    try {
      const result = await Promise.race([
        handler(job, this.deps),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`job timed out after ${timeoutMs} ms`)), timeoutMs).unref()),
      ]);
      if (leaseLost) throw new FencedError(job.id);
      if (result.kind === 'done') await complete(this.deps.pool, job);
      else if (result.kind === 'reschedule') await reschedule(this.deps.pool, job, result.delayMs, result.note);
      else if (result.kind === 'retry') await fail(this.deps.pool, job, { message: result.message, ...(result.code ? { code: result.code } : {}) }, policy);
      else await fail(this.deps.pool, job, { message: result.message, permanent: true }, policy);
      this.stats.processed += 1;
    } catch (e) {
      if (e instanceof FencedError) { this.stats.fenced += 1; log.warn('lease lost; result discarded (fenced)'); return; }
      this.stats.failed += 1;
      log.error({ err: e instanceof Error ? e.message : String(e) }, 'job handler failed');
      await fail(this.deps.pool, job, { message: e instanceof Error ? e.message : 'handler error' }, policy).catch((err: unknown) => {
        if (!(err instanceof FencedError)) log.error({ err: err instanceof Error ? err.message : String(err) }, 'could not record job failure');
      });
    } finally {
      clearInterval(renewer);
    }
  }

  async start(): Promise<void> {
    this.running = true;
    await recoverExpiredLeases(this.deps.pool);
    if (this.deps.signer) await this.deps.signer.recoverOnBoot();
    await this.heartbeat('running');
    this.timers.push(setInterval(() => { this.heartbeat(this.running ? 'running' : 'draining').catch(() => undefined); }, 10_000));
    if (this.periodic.length) {
      await this.scheduleTicks();
      this.timers.push(setInterval(() => { this.scheduleTicks().catch((e: unknown) => this.deps.logger.error({ err: String(e) }, 'tick scheduling failed')); }, Math.min(...this.periodic.map((p) => p.everyMs))));
    }
    void this.loop();
  }

  private async loop(): Promise<void> {
    while (this.running) {
      const capacity = this.deps.env.WORKER_CONCURRENCY - this.inFlight.size;
      let claimed: ClaimedJob[] = [];
      if (capacity > 0) {
        try {
          claimed = await claim(this.deps.pool, { queues: this.queues, limit: capacity, workerId: this.deps.workerId, leaseSeconds: this.deps.env.JOB_LEASE_SECONDS, providerBucket: { key: 'provider-api', capacity: 120, refillPerMinute: 120 } });
        } catch (e) {
          this.deps.logger.error({ err: e instanceof Error ? e.message : String(e) }, 'claim failed');
        }
      }
      for (const j of claimed) {
        const p = this.execute(j).finally(() => this.inFlight.delete(p));
        this.inFlight.add(p);
      }
      if (claimed.length === 0) await new Promise((r) => setTimeout(r, this.deps.env.JOB_POLL_INTERVAL_MS));
    }
  }

  /** Graceful shutdown: stop claiming, wait for in-flight jobs (bounded), mark the heartbeat stopped. */
  async stop(): Promise<void> {
    this.running = false;
    for (const t of this.timers) clearInterval(t);
    await this.heartbeat('draining').catch(() => undefined);
    await Promise.race([Promise.allSettled([...this.inFlight]), new Promise((r) => setTimeout(r, this.deps.env.WORKER_SHUTDOWN_TIMEOUT_MS))]);
    await this.heartbeat('stopped').catch(() => undefined);
  }
}
