/**
 * End-to-end simulated scenarios (subphase 2.19). Each scenario drives admission → simulated on-chain
 * order → indexer → provisioning → confirmStart → health → stop/expiry → termination → settlement →
 * reconciliation, or a failure/recovery variant. Assertions throw, so the same code backs tests and the
 * demo. Everything is simulated (SimulatedChain, SimulatedProvider, ephemeral keys).
 */
import { strict as assert } from 'node:assert';
import { escrowTagOf } from '@equip-gpu/providers';
import { buyerCall, drain, makeBuyer, orderRow, placeOrder, tickIndexer, type Harness } from './harness';

async function advance(h: Harness, seconds: number, blocks = 1) {
  h.clock.advance(seconds * 1000);
  await h.chain.mineBlocks(blocks, Math.max(1, Math.floor(seconds / Math.max(1, blocks))));
}

/** Runs indexer + worker + mining until `cond` holds (bounded). */
async function until(h: Harness, label: string, cond: () => Promise<boolean>, maxRounds = 40, stepSeconds = 5) {
  for (let i = 0; i < maxRounds; i++) {
    if (await cond()) return;
    await tickIndexer(h);
    await drain(h, 10);
    await advance(h, stepSeconds, 1);
  }
  assert.fail(`condition not reached: ${label}`);
}

export async function happyPath(h: Harness) {
  const buyer = await makeBuyer(h, 1);
  const { admission } = await placeOrder(h, buyer, 'h100-aps', 2);
  h.log('admission: reservation and provisional permit issued', { reservationId: admission.reservationId, nonce: admission.permit.typedData.message.nonce });
  await advance(h, 2, 3);
  await until(h, 'order indexed and provisioned', async () => (await orderRow(h))?.status === 'Active');
  const o = (await orderRow(h))!;
  h.log('order Active on simulated chain (confirmStart mined)', { orderId: o.id });
  const inst = await h.deps.pool.query<{ status: string; provider_instance_id: string }>(`select status, provider_instance_id from equip.instances where order_id = $1`, [o.id]);
  assert.equal(inst.rows[0]?.status, 'Running');
  const resv = await h.deps.pool.query<{ status: string }>(`select status from equip.admission_reservations where id = $1`, [admission.reservationId]);
  assert.ok(['consumed', 'provisioning'].includes(resv.rows[0]!.status));
  h.log('instance Running, reservation consumed', { providerInstanceId: inst.rows[0]!.provider_instance_id });

  await advance(h, 30 * 60, 2);
  await drain(h, 10);
  const hc = await h.deps.pool.query<{ classification: string }>(`select classification from equip.health_checks order by id desc limit 1`);
  h.log('health check', { classification: hc.rows[0]?.classification ?? 'none' });

  await buyerCall(h, buyer.wallet, 'stop', 1n);
  await advance(h, 2, 3);
  await until(h, 'stopped and terminated', async () => {
    const r = await h.deps.pool.query<{ status: string }>(`select i.status from equip.instances i join equip.orders o on o.id = i.order_id where o.onchain_order_id = 1`);
    return (await orderRow(h))?.status === 'Stopped' && r.rows[0]?.status === 'Terminated';
  });
  const stopped = (await orderRow(h))!;
  h.log('buyer stop indexed; refund recorded; instance terminated and verified', { billed: stopped.billed, refunded: stopped.refunded_total });
  const capacity = await h.deps.pool.query<{ status: string; held: number }>(
    `select r.status, coalesce((select reserved_units from equip.sku_reserved_units v where v.sku_id = r.sku_id), 0)::int held
     from equip.admission_reservations r where r.id = $1`, [admission.reservationId]);
  assert.equal(capacity.rows[0]!.status, 'released', 'an ended order frees its reservation (M-F-22)');
  assert.equal(capacity.rows[0]!.held, 0, 'no SKU capacity stays reserved after the order ends');

  // Dispute window passes (fixture 600 s) → keeper releases the billed amount.
  await advance(h, 700, 2);
  await h.deps.pool.query(`insert into equip.jobs (queue, dedupe_key, payload) values ('settlement', 'manual-settle', '{}')`);
  await until(h, 'released', async () => BigInt((await orderRow(h))!.released_total) > 0n);
  const final = (await orderRow(h))!;
  assert.equal(BigInt(final.released_total) + BigInt(final.refunded_total), BigInt(final.amount));
  h.log('settlement: releaseMany mined; released + refunded == amount', { released: final.released_total, refunded: final.refunded_total, amount: final.amount });

  await h.deps.pool.query(`insert into equip.jobs (queue, dedupe_key, payload) values ('orphan', 'manual-orphan', '{}')`);
  await drain(h, 5);
  assert.equal(h.provider.liveInstances().length, 0);
  const findings = await h.deps.pool.query<{ n: number }>(`select count(*)::int n from equip.reconciliation_findings where kind in ('ORPHAN_INSTANCE','SETTLEMENT_INVARIANT')`);
  assert.equal(findings.rows[0]!.n, 0);
  h.log('reconciliation clean: no live provider resources, no invariant findings');
  return final;
}

export async function crashBeforePersist(h: Harness) {
  const buyer = await makeBuyer(h, 2);
  await placeOrder(h, buyer, 'h100-aps', 1);
  await advance(h, 2, 3);
  await tickIndexer(h);
  await drain(h, 1, { fastForward: false }); // indexer only: order detected, provision job queued
  const o = (await orderRow(h))!;
  // Simulate a previous worker that created the instance and crashed before persisting the provider ID.
  await h.provider.createInstance({ ref: { env: 'test', chainId: 31337, escrowTag: escrowTagOf(h.deps.registry.contracts.GpuEscrow.address), onchainOrderId: 1n }, offeringRef: 'sim-h100-aps', units: 1, sshPublicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBERERERERERERERERERERERERERERERERERERERERER' });
  h.log('crash injected: provider resource exists, database has no provider ID');
  h.provider.inject('create', 'uncertain_create'); // would create a duplicate if lookup were skipped
  await until(h, 'adopted and active', async () => (await orderRow(h))?.status === 'Active');
  const live = h.provider.liveInstances().filter((i) => i.name.endsWith('-1'));
  assert.equal(live.length, 1, 'no duplicate instance after recovery');
  h.log('recovered by lookup-before-create; exactly one instance', { orderId: o.id });
}

export async function reorgBeforeStart(h: Harness) {
  const buyer = await makeBuyer(h, 3);
  const { tx, admission } = await placeOrder(h, buyer, 'h100-aps', 1);
  await h.chain.mineBlocks(3, 1);
  await tickIndexer(h);
  await drain(h, 1, { fastForward: false });
  assert.equal((await orderRow(h))?.canonical, true);
  h.log('order indexed before reorg');
  h.chain.reorg(3, [tx]);
  await h.chain.mineBlocks(4, 1);
  await tickIndexer(h);
  await drain(h, 15);
  const o = await orderRow(h);
  assert.equal(o?.canonical, false);
  const r = await h.deps.pool.query<{ status: string }>(`select status from equip.admission_reservations where id = $1`, [admission.reservationId]);
  assert.ok(['reconciliation_required', 'expired', 'released'].includes(r.rows[0]!.status));
  const alerts = await h.deps.pool.query<{ n: number }>(`select count(*)::int n from equip.alerts where kind = 'indexer_reorg'`);
  assert.ok(alerts.rows[0]!.n >= 1);
  h.log('reorg detected: cursor rewound, order marked non-canonical, reservation awaiting chain reconciliation', { reservation: r.rows[0]!.status });
}

/** M-F-20: blocks missing from the RPC (errors, lagging node) neither rewind nor pause the indexer. */
export async function rpcGapIsNotReorg(h: Harness) {
  const buyer = await makeBuyer(h, 5);
  await placeOrder(h, buyer, 'h100-aps', 1);
  await h.chain.mineBlocks(30, 1);
  await tickIndexer(h);
  await drain(h, 5, { fastForward: false });
  const before = await h.deps.pool.query<{ block_number: string }>(`select block_number from equip.indexer_cursors`);
  h.chain.missingBlocks(1000);
  await tickIndexer(h);
  await drain(h, 5, { fastForward: false });
  h.chain.missingBlocks(0);
  const mid = await h.deps.pool.query<{ block_number: string; paused: boolean }>(`select block_number, paused from equip.indexer_cursors`);
  assert.equal(mid.rows[0]!.paused, false, 'an RPC gap must not pause the indexer');
  assert.equal(mid.rows[0]!.block_number, before.rows[0]!.block_number, 'an RPC gap must not rewind the cursor');
  h.chain.missingBlocks(1);
  await h.chain.mineBlocks(3, 1);
  await tickIndexer(h);
  await drain(h, 5, { fastForward: false });
  const after = await h.deps.pool.query<{ block_number: string; paused: boolean }>(`select block_number, paused from equip.indexer_cursors`);
  assert.equal(after.rows[0]!.paused, false);
  assert.ok(BigInt(after.rows[0]!.block_number) > BigInt(before.rows[0]!.block_number), 'indexer advances once the RPC answers again');
  const alerts = await h.deps.pool.query<{ n: number }>(`select count(*)::int n from equip.alerts where kind in ('indexer_reorg','indexer_deep_reorg')`);
  assert.equal(alerts.rows[0]!.n, 0, 'no reorg alert for an RPC gap');
  const o = await orderRow(h);
  assert.equal(o?.canonical, true);
  h.log('RPC gap: cursor held, no pause, no reorg alert; indexing resumed');
}

export async function expiryDuringDowntime(h: Harness) {
  const buyer = await makeBuyer(h, 4);
  await placeOrder(h, buyer, 'h100-aps', 1);
  await advance(h, 2, 3);
  await until(h, 'active', async () => (await orderRow(h))?.status === 'Active');
  h.log('order active; worker goes down for longer than the rental');
  await advance(h, 2 * 3600, 3); // worker not running during this period
  await until(h, 'completed and terminated', async () => {
    const i = await h.deps.pool.query<{ status: string }>(`select i.status from equip.instances i join equip.orders o on o.id = i.order_id where o.onchain_order_id = 1`);
    return (await orderRow(h))?.status === 'Completed' && i.rows[0]?.status === 'Terminated';
  });
  const o = (await orderRow(h))!;
  assert.equal(o.billed, o.amount, 'billing capped at purchased duration (no charge for worker delay)');
  h.log('after restart: finalize mined, instance terminated, billed == amount (capped)', { billed: o.billed });
}

export async function orphanSafety(h: Harness) {
  const tag = escrowTagOf(h.deps.registry.contracts.GpuEscrow.address);
  const unmanaged = h.provider.addUnmanaged('someone-elses-notebook');
  await h.provider.createInstance({ ref: { env: 'test', chainId: 31337, escrowTag: tag, onchainOrderId: 999n }, offeringRef: 'sim-h100-aps', units: 1, sshPublicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBERERERERERERERERERERERERERERERERERERERERER' });
  await h.deps.pool.query(`insert into equip.jobs (queue, dedupe_key, payload) values ('orphan', 'orphan-1', '{}')`);
  await drain(h, 3);
  assert.equal(h.provider.liveInstances().length, 2, 'nothing terminated inside the grace period');
  h.clock.advance(10 * 60_000);
  await h.deps.pool.query(`insert into equip.jobs (queue, dedupe_key, payload) values ('orphan', 'orphan-2', '{}')`);
  await drain(h, 3);
  const live = h.provider.liveInstances();
  assert.equal(live.length, 1);
  assert.equal(live[0]!.providerInstanceId, unmanaged, 'unmanaged resource is never terminated');
  h.log('orphan reconciler: verified EQUIP orphan terminated after grace; unmanaged resource reported only');
}

/**
 * Historical replay (Phase 4, 4.2/4.11, ADR-78): with INDEXER_REPLAY_UNTIL_BLOCK above the order's
 * blocks, the indexer projects OrderCreated and OrderCancelled into the database but never dispatches
 * provision or terminate jobs, never promotes the order to provisioning and never touches the provider.
 */
export async function replayNoSideEffects(h: Harness) {
  const buyer = await makeBuyer(h, 7);
  await placeOrder(h, buyer, 'h100-aps', 1);
  await advance(h, 2, 3);
  await tickIndexer(h);
  await drain(h, 5);
  const o = (await orderRow(h))!;
  assert.equal(o.status, 'Pending', 'replayed order is projected but stays Pending');
  // Past the snapshotted start timeout the buyer cancels; the replayed cancellation must not dispatch work.
  await advance(h, 2 * 3600, 2);
  await buyerCall(h, buyer.wallet, 'cancelUnstarted', 1n);
  await advance(h, 2, 3);
  for (let i = 0; i < 3; i++) { await tickIndexer(h); await drain(h, 5); }
  assert.equal((await orderRow(h))!.status, 'Cancelled', 'cancellation projected from chain events');
  const jobs = await h.deps.pool.query<{ n: number }>(`select count(*)::int n from equip.jobs where queue in ('provision','terminate','expiry','health')`);
  assert.equal(jobs.rows[0]!.n, 0, 'no side-effect jobs dispatched during replay');
  const refunds = await h.deps.pool.query<{ n: number }>(`select count(*)::int n from equip.refunds where order_id = $1`, [o.id]);
  assert.equal(refunds.rows[0]!.n, 1, 'refund projected');
  const audits = await h.deps.pool.query<{ n: number }>(`select count(*)::int n from equip.audit_log where action = 'indexer.replay_side_effect_suppressed'`);
  assert.ok(audits.rows[0]!.n >= 1, 'suppressed side effects are audited');
  assert.equal(h.provider.liveInstances().length, 0, 'provider untouched');
  h.log('replay projected order and cancellation without provisioning or termination side effects', { orderId: o.id });
}
