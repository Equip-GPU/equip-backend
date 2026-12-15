/**
 * Real-EVM scenarios (Phase 3.10-3.12, 3.16): candidate-v1 contracts on Anvil, real transactions from the
 * buyer wallet and the provisioner signer manager, the indexer reading real logs, the SimulatedProvider
 * for GPU supply and the Supabase test database. Assertions throw, so the same code backs the test suite
 * and `pnpm demo:chain-lifecycle`. GPU access is simulated; tokens are mocks.
 */
import { strict as assert } from 'node:assert';
import { encodeFunctionData, keccak256, toHex, type Hex } from 'viem';
import { gpuEscrowAbi, permitDomain, signPermit, viemOrderStateReader } from '@equip-gpu/chain';
import { privateKeyToAccount } from 'viem/accounts';
import { ANVIL_KEYS } from '@equip-gpu/chain/anvil-testing';
import { advance, balanceOf, chainOrderRow, drain, makeChainBuyer, placeChainOrder, tickIndexer, until, walletFor, type ChainBuyer, type ChainCtx, type ChainHarness } from './chain-harness';

export const escrowOf = (h: ChainCtx) => h.deps.registry.contracts.GpuEscrow.address;
export const usdgOf = (h: ChainCtx) => h.deps.registry.tokens.usdg.address;

export async function onchainOrderIdOf(h: ChainCtx, txHash: Hex): Promise<bigint> {
  const r = await h.client.getTransactionReceipt({ hash: txHash });
  for (const l of r.logs) {
    if (l.address.toLowerCase() !== escrowOf(h)) continue;
    try {
      const { decodeEventLog } = await import('viem');
      const ev = decodeEventLog({ abi: gpuEscrowAbi, data: l.data, topics: l.topics });
      if (ev.eventName === 'OrderCreated') return ev.args.orderId;
    } catch {
      // other events
    }
  }
  throw new Error('OrderCreated not found');
}

export async function buyerEscrowCall(h: ChainCtx, buyer: ChainBuyer, functionName: 'stop' | 'cancelUnstarted' | 'openDispute', orderId: bigint) {
  const data = encodeFunctionData({ abi: gpuEscrowAbi, functionName, args: [orderId] });
  const hash = await buyer.client.sendTransaction({ to: escrowOf(h), data, value: 0n });
  const rc = await h.client.waitForTransactionReceipt({ hash });
  assert.equal(rc.status, 'success', `${functionName} reverted`);
  return hash;
}

export async function signerTxHashes(h: ChainCtx, orderDbId: string) {
  const r = await h.deps.pool.query<{ purpose: string; status: string; tx: Buffer | null }>(
    `select purpose, status, final_tx_hash tx from equip.signer_intents where order_id = $1 order by created_at`, [orderDbId]);
  return r.rows.map((x) => ({ purpose: x.purpose, status: x.status, txHash: x.tx ? `0x${x.tx.toString('hex')}` : null }));
}

/** Direct USDG checkout through settlement, with on-chain vs database reconciliation. */
export async function usdgLifecycle(h: ChainHarness) {
  const buyer = await makeChainBuyer(h, 'buyer');
  const before = { buyer: await balanceOf(h, usdgOf(h), buyer.wallet) };
  const placed = await placeChainOrder(h, buyer, 'h100-eun', 3, 'usdg');
  const orderId = await onchainOrderIdOf(h, placed.receipt.transactionHash);
  h.log('USDG order created on Anvil by the buyer wallet (permit verified on-chain)', { onchainOrderId: orderId, txs: placed.txs });

  await advance(h, 2, 2);
  await until(h, 'indexed, provisioned and confirmStart mined', async () => (await chainOrderRow(h, orderId))?.status === 'Active', 60);
  const o = (await chainOrderRow(h, orderId))!;
  const chainState = await viemOrderStateReader(h.client).readOrder(escrowOf(h), orderId);
  assert.equal(chainState?.status, 'Active');
  const inst = await h.deps.pool.query<{ status: string }>(`select status from equip.instances where order_id = $1`, [o.id]);
  assert.equal(inst.rows[0]?.status, 'Running');
  h.log('order Active: provisioner confirmStart mined through the signer manager; simulated instance Running', { signer: await signerTxHashes(h, o.id) });

  await advance(h, 70 * 60, 2);
  await h.deps.pool.query(`insert into equip.jobs (queue, dedupe_key, payload) values ('settlement', $1, '{}')`, [`settle-${Date.now()}`]);
  await until(h, 'first release mined and indexed', async () => BigInt((await chainOrderRow(h, orderId))!.released_total) > 0n, 30);
  const mid = (await viemOrderStateReader(h.client).readOrder(escrowOf(h), orderId))!;
  assert.equal(BigInt((await chainOrderRow(h, orderId))!.released_total), mid.released);
  h.log('keeper releaseMany mined; DB released_total equals contract released', { released: mid.released });

  await buyerEscrowCall(h, buyer, 'stop', orderId);
  await advance(h, 2, 2);
  await until(h, 'stop indexed and instance terminated', async () => {
    const r = await h.deps.pool.query<{ status: string }>(`select status from equip.instances where order_id = $1`, [o.id]);
    return (await chainOrderRow(h, orderId))?.status === 'Stopped' && r.rows[0]?.status === 'Terminated';
  }, 40);
  const stopped = (await viemOrderStateReader(h.client).readOrder(escrowOf(h), orderId))!;
  assert.equal(stopped.billed! + stopped.refunded, stopped.amount);
  h.log('buyer stop mined; refund paid in mUSDG; provider termination verified', { billed: stopped.billed, refunded: stopped.refunded });

  await advance(h, 86_400 + 60, 2);
  await h.deps.pool.query(`insert into equip.jobs (queue, dedupe_key, payload) values ('settlement', $1, '{}')`, [`settle-final-${Date.now()}`]);
  await until(h, 'final release', async () => {
    const c = await viemOrderStateReader(h.client).readOrder(escrowOf(h), orderId);
    return !!c && c.released + c.refunded === c.amount && BigInt((await chainOrderRow(h, orderId))!.released_total) === c.released;
  }, 30);
  const fin = (await viemOrderStateReader(h.client).readOrder(escrowOf(h), orderId))!;
  const row = (await chainOrderRow(h, orderId))!;
  assert.equal(BigInt(row.released_total), fin.released);
  assert.equal(BigInt(row.refunded_total), fin.refunded);
  const after = { buyer: await balanceOf(h, usdgOf(h), buyer.wallet) };
  assert.equal(before.buyer + fin.refunded, after.buyer); // approval was minted exactly for the order
  const treasury = await balanceOf(h, usdgOf(h), h.deps.registry.treasury!);
  const fees = await h.deps.pool.query<{ fee: string; net: string }>(`select coalesce(sum(fee),0)::text fee, coalesce(sum(provider_net),0)::text net from equip.escrow_releases where order_id = $1 and canonical`, [o.id]);
  assert.equal(BigInt(fees.rows[0]!.fee) + BigInt(fees.rows[0]!.net), fin.released);
  assert.equal(BigInt(fees.rows[0]!.fee), (fin.released * 800n) / 10_000n);
  const inv = await h.deps.pool.query<{ n: number }>(`select count(*)::int n from equip.reconciliation_findings where kind = 'SETTLEMENT_INVARIANT' and order_id = $1`, [o.id]);
  assert.equal(inv.rows[0]!.n, 0);
  h.log('settled: released + refunded == amount on-chain and in DB; fee == floor(released x 8%)', { amount: fin.amount, released: fin.released, refunded: fin.refunded, fee: fees.rows[0]!.fee, treasuryBalance: treasury });
  return { orderId, signer: await signerTxHashes(h, o.id) };
}

/** Mock stock-token checkout: MockANT swapped into mUSDG by PayRouter, order created atomically. */
export async function stockLifecycle(h: ChainHarness) {
  const buyer = await makeChainBuyer(h, 'buyer2');
  const ant = h.deps.registry.tokens.stock![0]!.address;
  const usdgBefore = await balanceOf(h, usdgOf(h), buyer.wallet);
  const placed = await placeChainOrder(h, buyer, 'a100-euw', 2, 'stock');
  const orderId = await onchainOrderIdOf(h, placed.receipt.transactionHash);
  assert.equal(await balanceOf(h, ant, buyer.wallet), 0n);
  const usdgRefund = (await balanceOf(h, usdgOf(h), buyer.wallet)) - usdgBefore;
  assert.ok(usdgRefund >= 0n);
  assert.equal(await balanceOf(h, ant, h.deps.registry.contracts.PayRouter.address), 0n);
  h.log('mANT swapped to mUSDG via PayRouter + MockSwapRouter (mock venue, not 0x); excess mUSDG refunded', { onchainOrderId: orderId, usdgRefund, txs: placed.txs });
  await advance(h, 2, 2);
  await until(h, 'stock order indexed as router source', async () => (await chainOrderRow(h, orderId))?.source === 'router', 30);
  const audit = await h.deps.pool.query<{ n: number }>(`select count(*)::int n from equip.audit_log where action = 'router.paid_with_token'`);
  assert.ok(audit.rows[0]!.n >= 1);
  h.log('indexer recorded OrderCreated (source router) and the PaidWithToken audit entry');
  return { orderId };
}

/** Provider failure before readiness: provisioner cancels on-chain and the buyer is refunded in full. */
export async function provisioningFailure(h: ChainHarness) {
  const buyer = await makeChainBuyer(h, 'buyer');
  h.provider.inject('create', 'out_of_stock');
  const placed = await placeChainOrder(h, buyer, 'h100-eun', 1, 'usdg');
  const orderId = await onchainOrderIdOf(h, placed.receipt.transactionHash);
  await advance(h, 2, 2);
  await until(h, 'cancelled by provisioner', async () => (await chainOrderRow(h, orderId))?.status === 'Cancelled', 40);
  const c = (await viemOrderStateReader(h.client).readOrder(escrowOf(h), orderId))!;
  assert.equal(c.status, 'Cancelled');
  assert.equal(c.refunded, c.amount);
  h.log('provider rejected create; cancelByProvisioner mined; full refund on-chain', { onchainOrderId: orderId, refunded: c.refunded });
  return { orderId };
}

/** Start timeout: the worker is down, the buyer cancels after START_TIMEOUT for a full refund. */
export async function startTimeout(h: ChainHarness) {
  const buyer = await makeChainBuyer(h, 'buyer2');
  const placed = await placeChainOrder(h, buyer, 'l40s-apn', 1, 'usdg');
  const orderId = await onchainOrderIdOf(h, placed.receipt.transactionHash);
  await advance(h, 1801, 1);
  await buyerEscrowCall(h, buyer, 'cancelUnstarted', orderId);
  const c = (await viemOrderStateReader(h.client).readOrder(escrowOf(h), orderId))!;
  assert.equal(c.status, 'Cancelled');
  assert.equal(c.refunded, c.amount);
  await advance(h, 2, 2);
  await until(h, 'cancellation indexed', async () => (await chainOrderRow(h, orderId))?.status === 'Cancelled', 30);
  const inst = await h.deps.pool.query<{ n: number }>(`select count(*)::int n from equip.instances i join equip.orders o on o.id = i.order_id where o.onchain_order_id = $1 and i.status not in ('Terminated','Failed')`, [orderId.toString()]);
  assert.equal(inst.rows[0]!.n, 0);
  h.log('start timeout: buyer cancelUnstarted mined, full refund, no live instance', { onchainOrderId: orderId });
  return { orderId };
}

/** Real Anvil reorg after indexing: event invalidated, cursor rewound, re-inclusion restores it once. */
export async function chainReorg(h: ChainHarness) {
  const buyer = await makeChainBuyer(h, 'buyer');
  const placed = await placeChainOrder(h, buyer, 'b200-eun', 1, 'usdg');
  const orderId = await onchainOrderIdOf(h, placed.receipt.transactionHash);
  const raw = await h.anvil.rpc<Hex>('eth_getRawTransactionByHash', [placed.receipt.transactionHash]);
  await h.anvil.rpc('evm_mine', []);
  await tickIndexer(h);
  await h.runtime.runOnce(1);
  const idx = await chainOrderRow(h, orderId);
  assert.ok(idx?.canonical, 'order indexed before the reorg');
  const latest = await h.client.getBlockNumber();
  const depth = Number(latest - placed.receipt.blockNumber) + 1;
  await h.anvil.rpc('anvil_reorg', [depth, []]);
  await h.anvil.rpc('evm_mine', []);
  await tickIndexer(h);
  await h.runtime.runOnce(1);
  const afterReorg = await chainOrderRow(h, orderId);
  assert.equal(afterReorg?.canonical, false, 'order marked non-canonical after reorg');
  const resv = await h.deps.pool.query<{ status: string }>(`select status from equip.admission_reservations where order_id = $1`, [afterReorg!.id]);
  h.log('real Anvil reorg removed OrderCreated: order non-canonical, reservation quarantined', { depth, reservation: resv.rows[0]?.status });
  // Re-include the same signed transaction (same hash), then index again.
  const { viemSignerTransport } = await import('@equip-gpu/chain');
  const hash = await viemSignerTransport(h.client).sendRawTransaction(raw);
  assert.equal(hash, placed.receipt.transactionHash);
  await h.client.waitForTransactionReceipt({ hash });
  await h.anvil.rpc('evm_mine', []);
  await until(h, 're-included order canonical again', async () => (await chainOrderRow(h, orderId))?.canonical === true, 20);
  const dup = await h.deps.pool.query<{ n: number }>(`select count(*)::int n from equip.orders where chain_id = 31337 and onchain_order_id = $1`, [orderId.toString()]);
  const ev = await h.deps.pool.query<{ n: number }>(`select count(*)::int n from equip.chain_events where chain_id = 31337 and tx_hash = decode($1,'hex') and event_name = 'OrderCreated'`, [hash.slice(2)]);
  assert.equal(dup.rows[0]!.n, 1);
  assert.equal(ev.rows[0]!.n, 1);
  h.log('re-inclusion: same tx hash re-mined, event canonical again, one order row and one event row (no duplication)');
  return { orderId };
}

/** Direct contract call with a forged permit reverts on-chain; nothing is indexed. */
export async function directBypass(h: ChainHarness) {
  const buyer = walletFor(h, 'buyer2');
  const sku = keccak256(toHex('equip-fixture:sku:h100-eun'));
  const now = (await h.client.getBlock({ blockTag: 'latest' })).timestamp;
  const message = {
    buyer: buyer.account.address, skuId: sku, units: 1, durationSeconds: 3600, maxPrice: 2_500_000n, reservationId: keccak256(toHex('forged')),
    nonce: 999_999n, accessKeyCommitment: keccak256(toHex('k')), paymentPath: 0, tokenIn: '0x0000000000000000000000000000000000000000' as const, expiry: now + 600n,
  };
  const signature = await signPermit(privateKeyToAccount(ANVIL_KEYS.buyer2), permitDomain(31337, escrowOf(h)), message);
  let reverted = false;
  try {
    await h.client.simulateContract({ account: buyer.account, address: escrowOf(h), abi: gpuEscrowAbi, functionName: 'createOrder', args: [sku, 1, 1, 2_500_000n, message, signature] });
  } catch {
    reverted = true;
  }
  assert.ok(reverted, 'forged permit must revert');
  h.log('direct contract call with a self-signed permit reverted on-chain (admission cannot be bypassed)');
  await drain(h, 2);
}
