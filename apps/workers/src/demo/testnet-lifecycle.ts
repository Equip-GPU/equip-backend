/**
 * `pnpm demo:testnet-lifecycle` (Phase 3.10/3.11): runs the lifecycle scenarios once against the candidate-v1
 * stack deployed on Robinhood Chain testnet 46630, the isolated Supabase TEST database and the
 * SimulatedProvider, then writes docs/evidence/phase-3/testnet-lifecycle.json with explorer links.
 *
 * Real testnet transactions (testnet ETH for gas, MOCK tokens with no value), SIMULATED GPU supply, mock
 * swap venue. No mainnet, no paid resources. Requires the testnet hot keys and TESTNET_BUYER_PRIVATE_KEY in
 * the ignored root .env and RPC_URL_PRIMARY pointing at testnet 46630.
 *
 * DATA WARNING (Phase 3 incident, OQ-62, ADR-78): this demo writes testnet 46630 rows into the disposable
 * test database. Since Phase 4 every reset refuses while such rows exist, so the next `test:db` or
 * `demo:*` run fails closed until the rows are exported or explicitly discarded with
 * ALLOW_DISCARD_TESTNET_ROWS=true. Persistent testnet runtime data belongs in the staging Supabase project, never here.
 */
import { strict as assert } from 'node:assert';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { keccak256, toHex } from 'viem';
import { gpuEscrowAbi, permitDomain, viemOrderStateReader } from '@equip-gpu/chain';
import { REPO_ROOT } from '@equip-gpu/chain/anvil-testing';
import { openTestDatabase, resetAndMigrate } from '@equip-gpu/db/testing';
import { balanceOf, chainOrderRow, placeChainOrder } from './chain-harness';
import { buyerEscrowCall, escrowOf, onchainOrderIdOf, signerTxHashes, usdgOf } from './chain-scenarios';
import { catchUpIndexer, createTestnetHarness, sleep, txUrl, waitFor, type TestnetHarness } from './testnet-harness';

const ACTIVE_TIMEOUT_MS = 8 * 60_000;

async function instanceStatus(h: TestnetHarness, orderDbId: string) {
  const r = await h.deps.pool.query<{ status: string }>(`select status from equip.instances where order_id = $1`, [orderDbId]);
  return r.rows[0]?.status;
}

async function signerLinks(h: TestnetHarness, orderDbId: string) {
  return (await signerTxHashes(h, orderDbId)).map((s) => ({ ...s, url: s.txHash ? txUrl(s.txHash) : null }));
}

/** Waits for Active, keeps the simulated instance running past one billing minute, stops and reconciles. */
async function runAndStop(h: TestnetHarness, orderId: bigint, label: string) {
  const ms = await waitFor(h, `${label}: indexed, provisioned and confirmStart mined`, async () => (await chainOrderRow(h, orderId))?.status === 'Active', ACTIVE_TIMEOUT_MS);
  const row = (await chainOrderRow(h, orderId))!;
  const active = await viemOrderStateReader(h.client).readOrder(escrowOf(h), orderId);
  assert.equal(active?.status, 'Active');
  assert.equal(await instanceStatus(h, row.id), 'Running');
  h.log(`${label}: order Active on-chain (provisioner confirmStart via signer manager); simulated instance Running`, { secondsToActive: Math.round(ms / 1000), signer: await signerLinks(h, row.id) });

  await sleep(75_000); // real time: more than one billing minute
  const usdg = usdgOf(h);
  const beforeStop = await balanceOf(h, usdg, h.buyer.wallet);
  const stopTx = await buyerEscrowCall(h, h.buyer, 'stop', orderId);
  await waitFor(h, `${label}: stop indexed and instance terminated`, async () =>
    (await chainOrderRow(h, orderId))?.status === 'Stopped' && (await instanceStatus(h, row.id)) === 'Terminated', 5 * 60_000);
  const stopped = (await viemOrderStateReader(h.client).readOrder(escrowOf(h), orderId))!;
  assert.equal(stopped.billed! + stopped.refunded, stopped.amount, 'billed + refunded == amount');
  assert.ok(stopped.billed! > 0n, 'at least one billing minute charged');
  assert.equal((await balanceOf(h, usdg, h.buyer.wallet)) - beforeStop, stopped.refunded, 'buyer received exactly the on-chain refund');
  const dbRow = (await chainOrderRow(h, orderId))!;
  assert.equal(BigInt(dbRow.refunded_total), stopped.refunded, 'DB refunded_total equals contract');
  const inv = await h.deps.pool.query<{ n: number }>(`select count(*)::int n from equip.reconciliation_findings where kind = 'SETTLEMENT_INVARIANT' and order_id = $1`, [row.id]);
  assert.equal(inv.rows[0]!.n, 0);
  const releasable = await h.client.readContract({ address: escrowOf(h), abi: gpuEscrowAbi, functionName: 'releasableOf', args: [orderId] });
  h.log(`${label}: buyer stop mined; mUSDG refund paid; simulated instance terminated; DB equals contract`, {
    stopTx: txUrl(stopTx), amount: stopped.amount, billed: stopped.billed, refunded: stopped.refunded, releasableNow: releasable,
    pendingSettlement: 'provider/fee release follows the on-chain release delay (1 h) and dispute window (24 h); real time is not fast-forwarded on testnet',
  });
  return { stopTx, billed: stopped.billed, refunded: stopped.refunded, amount: stopped.amount };
}

async function usdgLifecycle(h: TestnetHarness) {
  const placed = await placeChainOrder(h, h.buyer, 'h100-eun', 1, 'usdg', h.fund);
  const orderId = await onchainOrderIdOf(h, placed.receipt.transactionHash);
  h.log('USDG path: quote, admission permit, exact approval and createOrder sent by the buyer wallet on testnet', { onchainOrderId: orderId, txs: placed.txs.map(txUrl) });
  return { orderId, ...(await runAndStop(h, orderId, 'USDG')) };
}

async function stockLifecycle(h: TestnetHarness) {
  const ant = h.deps.registry.tokens.stock![0]!.address;
  const placed = await placeChainOrder(h, h.buyer, 'a100-euw', 1, 'stock', h.fund);
  const orderId = await onchainOrderIdOf(h, placed.receipt.transactionHash);
  assert.equal(await balanceOf(h, ant, h.deps.registry.contracts.PayRouter.address), 0n, 'router holds no mANT');
  h.log('mock-stock path: mANT swapped to mUSDG by PayRouter through MockSwapRouter (mock venue, not 0x), order created atomically', { onchainOrderId: orderId, txs: placed.txs.map(txUrl) });
  await waitFor(h, 'stock order indexed with router source', async () => (await chainOrderRow(h, orderId))?.source === 'router', ACTIVE_TIMEOUT_MS);
  const audit = await h.deps.pool.query<{ n: number }>(`select count(*)::int n from equip.audit_log where action = 'router.paid_with_token'`);
  assert.ok(audit.rows[0]!.n >= 1);
  h.log('indexer recorded OrderCreated (source router) and the PaidWithToken audit entry');
  return { orderId, ...(await runAndStop(h, orderId, 'mock-stock')) };
}

async function provisioningFailure(h: TestnetHarness) {
  h.provider.inject('create', 'out_of_stock');
  const usdg = usdgOf(h);
  const placed = await placeChainOrder(h, h.buyer, 'h100-eun', 1, 'usdg', h.fund);
  const afterCreate = await balanceOf(h, usdg, h.buyer.wallet);
  const orderId = await onchainOrderIdOf(h, placed.receipt.transactionHash);
  h.log('provisioning failure: order created, SimulatedProvider rejects create (injected out_of_stock)', { onchainOrderId: orderId, txs: placed.txs.map(txUrl) });
  await waitFor(h, 'cancelled by provisioner', async () => (await chainOrderRow(h, orderId))?.status === 'Cancelled', ACTIVE_TIMEOUT_MS);
  const c = (await viemOrderStateReader(h.client).readOrder(escrowOf(h), orderId))!;
  assert.equal(c.status, 'Cancelled');
  assert.equal(c.refunded, c.amount);
  assert.equal((await balanceOf(h, usdg, h.buyer.wallet)) - afterCreate, c.amount, 'full refund received');
  const row = (await chainOrderRow(h, orderId))!;
  h.log('cancelByProvisioner mined on testnet; full mUSDG refund to the buyer', { refunded: c.refunded, signer: await signerLinks(h, row.id) });
  return { orderId, refunded: c.refunded };
}

async function directBypass(h: TestnetHarness) {
  const { signPermit } = await import('@equip-gpu/chain');
  const { privateKeyToAccount } = await import('viem/accounts');
  const sku = keccak256(toHex('equip-fixture:sku:h100-eun'));
  const now = (await h.client.getBlock({ blockTag: 'latest' })).timestamp;
  const message = {
    buyer: h.buyer.wallet, skuId: sku, units: 1, durationSeconds: 3600, maxPrice: 2_500_000n, reservationId: keccak256(toHex(`forged-${now}`)),
    nonce: 1n, accessKeyCommitment: keccak256(toHex('k')), paymentPath: 0, tokenIn: '0x0000000000000000000000000000000000000000' as const, expiry: now + 600n,
  };
  // The buyer signs its own permit: the escrow only accepts the on-chain PERMIT_SIGNER (admission key).
  const signature = await signPermit(privateKeyToAccount(process.env.TESTNET_BUYER_PRIVATE_KEY as `0x${string}`), permitDomain(46630, escrowOf(h)), message);
  let reverted = false;
  try {
    await h.client.simulateContract({ account: h.buyer.wallet, address: escrowOf(h), abi: gpuEscrowAbi, functionName: 'createOrder', args: [sku, 1, 1, 2_500_000n, message, signature] });
  } catch {
    reverted = true;
  }
  assert.ok(reverted, 'self-signed permit must revert');
  h.log('direct createOrder with a self-signed permit reverts on testnet (eth_call simulation; no transaction sent)');
  return { reverted };
}

const scenarios = { usdgLifecycle, stockLifecycle, provisioningFailure, directBypass } as const;
const onlyIdx = process.argv.indexOf('--only');
const only = onlyIdx >= 0 ? process.argv[onlyIdx + 1]?.split(',') : undefined;
const results: Array<{ scenario: string; ok: boolean; durationMs: number; steps: unknown[]; result?: unknown; error?: string }> = [];

const t = await openTestDatabase();
await resetAndMigrate(t);
const h = await createTestnetHarness(t);
const startedAt = new Date().toISOString();
process.stdout.write(`\n== indexer catch-up from the deployment block\n`);
h.log('indexer caught up from the registry deployment block (2 confirmations)', await catchUpIndexer(h));
const setupSteps = h.steps.splice(0);
for (const [name, fn] of Object.entries(scenarios)) {
  if (only && !only.includes(name)) continue;
  const started = Date.now();
  process.stdout.write(`\n== ${name}\n`);
  try {
    const result = await fn(h);
    results.push({ scenario: name, ok: true, durationMs: Date.now() - started, steps: h.steps.splice(0), result });
  } catch (e) {
    results.push({ scenario: name, ok: false, durationMs: Date.now() - started, steps: h.steps.splice(0), error: e instanceof Error ? e.message : String(e) });
  }
}
await t.pool.end();

// LIFECYCLE_EVIDENCE_OUT keeps earlier phase evidence intact (for example a separate directory per release).
const out = only ? `/tmp/equip-testnet-lifecycle-${only.join('-')}.json` : process.env.LIFECYCLE_EVIDENCE_OUT ?? `${REPO_ROOT}/docs/evidence/phase-3/testnet-lifecycle.json`;
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, `${JSON.stringify({
  generatedAt: new Date().toISOString(), startedAt,
  environment: 'Robinhood Chain testnet 46630 (developer-broadcast candidate-v1 stack) + Supabase test DB + SimulatedProvider (simulated GPU) + mock tokens + mock swap venue',
  chainId: 46630, explorer: 'https://explorer.testnet.chain.robinhood.com', buyer: h.buyer.wallet,
  contracts: { GpuEscrow: escrowOf(h), PayRouter: h.deps.registry.contracts.PayRouter.address, ProviderRegistry: h.deps.registry.contracts.ProviderRegistry.address },
  notRealGpu: true, mockAssets: true, mainnet: false,
  notCovered: ['provider/fee release after the 1 h release delay and final settlement after the 24 h dispute window (real time; covered on Anvil)', 'start timeout cancel (30 min real wait; covered on Anvil)', 'chain reorg (cannot be induced on a public testnet; covered on Anvil)'],
  setup: setupSteps, results,
}, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v), 2)}\n`);
process.stdout.write(`\n${results.filter((r) => r.ok).length}/${results.length} scenarios passed. Evidence: ${out}\n`);
process.exit(results.every((r) => r.ok) ? 0 : 1);
