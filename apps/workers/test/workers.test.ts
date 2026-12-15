/** Worker wiring checks that need no database: every queue has a handler, payloads are validated. */
import { describe, expect, it } from 'vitest';
import { QUEUES } from '@equip-gpu/server';
import { HANDLERS, indexerStreamOf, periodicTasks } from '../src/compose';
import { harnessEnv } from '../src/demo/harness';
import { OrderPayload, TerminatePayload } from '../src/modules/provisioner';
import { escrowStatusName } from '../src/modules/indexer';
import { duePeriodicTasks } from '../src/runtime/worker';
import { chainOrder, queueSignerTx, RetiredEscrowOrderError } from '../src/modules/common';

describe('worker wiring', () => {
  it('registers a handler for every durable queue (tx-watch is reserved for Phase 3 client-tx tracking)', () => {
    const missing = QUEUES.filter((q) => !(q in HANDLERS));
    expect(missing).toEqual(['tx-watch']);
  });
  it('schedules periodic indexer, catalog, price, alerts, orphan, settlement and float ticks', () => {
    expect(periodicTasks(harnessEnv()).map((t) => t.queue).sort()).toEqual(['alerts', 'catalog', 'float', 'indexer', 'orphan', 'price', 'retention', 'settlement']);
  });
  it('schedules each periodic task once per period, not on every fast tick', () => {
    const tasks = periodicTasks({ ...harnessEnv(), INDEXER_POLL_INTERVAL_MS: 2000, RECON_INTERVAL_SECONDS: 300 });
    const last = new Map<string, number>();
    const run = (ms: number) => {
      const due = duePeriodicTasks(tasks, last as never, ms);
      for (const d of due) last.set(d.task.queue, d.period);
      return due.map((d) => d.task.queue).sort();
    };
    const t0 = 1_800_000_000_000; // a multiple of 300 s: every period starts here
    expect(run(t0)).toEqual(['alerts', 'catalog', 'float', 'indexer', 'orphan', 'price', 'retention', 'settlement']);
    expect(run(t0 + 1000)).toEqual([]);
    expect(run(t0 + 2000)).toEqual(['indexer']);
    expect(run(t0 + 30_000)).toEqual(['indexer']);
    expect(run(t0 + 60_000)).toEqual(['alerts', 'catalog', 'indexer', 'price']);
    expect(run(t0 + 300_000)).toEqual(['alerts', 'catalog', 'float', 'indexer', 'orphan', 'price', 'settlement']);
  });
  it('rejects malformed job payloads (IDs only)', () => {
    expect(() => OrderPayload.parse({ orderId: 'not-a-uuid' })).toThrow();
    expect(() => TerminatePayload.parse({ orderId: '00000000-0000-4000-8000-000000000001', reason: 'x'.repeat(100) })).toThrow();
    expect(OrderPayload.parse({ orderId: '00000000-0000-4000-8000-000000000001' }).orderId).toHaveLength(36);
  });
  it('maps escrow status indices', () => {
    expect([0, 1, 2, 7, 99].map(escrowStatusName)).toEqual(['None', 'Pending', 'Active', 'Resolved', 'None']);
  });
});

describe('retired escrow guard (ADR-89)', () => {
  const current = '0x1111111111111111111111111111111111111111';
  const deps = (reads: string[]) => ({
    registry: { contracts: { GpuEscrow: { address: current } } },
    orders: { readOrder: async (escrow: string) => { reads.push(escrow); return null; } },
  }) as never;
  const order = (escrowAddress: string) => ({ id: 'o1', escrowAddress, onchainOrderId: 1n }) as never;

  it('reads chain state only from the escrow that holds the order', async () => {
    const reads: string[] = [];
    await chainOrder(deps(reads), order(current.toUpperCase().replace('0X', '0x')));
    expect(reads).toEqual([current]);
    await expect(chainOrder(deps(reads), order('0x2222222222222222222222222222222222222222'))).rejects.toBeInstanceOf(RetiredEscrowOrderError);
    expect(reads).toEqual([current]);
  });

  it('refuses to queue a provisioner transaction for an order on a retired escrow', async () => {
    const d = { ...(deps([]) as object), signer: { address: '0x3333333333333333333333333333333333333333' }, env: { CHAIN_ID: 4663 } } as never;
    const c = { query: async () => ({ rows: [{ escrow_address: Buffer.from('2222222222222222222222222222222222222222', 'hex') }] }) } as never;
    await expect(queueSignerTx(c, d, 'confirmStart', 'o1', 'k', 'confirmStart', [1n])).rejects.toBeInstanceOf(RetiredEscrowOrderError);
  });
});

describe('indexer stream per escrow (ADR-89)', () => {
  it('gives every escrow deployment its own cursor', () => {
    expect(indexerStreamOf('0x5100000000000000000000000000000000000e5c')).toBe('escrow-51000000');
    expect(indexerStreamOf('0x2222222222222222222222222222222222222222')).not.toBe(indexerStreamOf('0x1111111111111111111111111111111111111111'));
  });
});
