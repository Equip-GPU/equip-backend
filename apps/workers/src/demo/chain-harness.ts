/**
 * Real-EVM lifecycle harness (Phase 3.10-3.12): API admission services and worker modules in one
 * process against the dedicated test database, a private Anvil node with the Foundry-deployed
 * candidate-v1 stack (CHAIN_MODE=rpc, viem transport, real transactions) and the SimulatedProvider.
 * GPU supply is SIMULATED; assets are MOCK tokens; keys are public Anvil development keys (31337 only).
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createWalletClient, http, type Account, type Chain, type Hex, type PublicClient, type Transport, type WalletClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { createRpcClient, mockErc20Abi } from '@equip-gpu/chain';
import { ANVIL_KEYS, type AnvilHarness } from '@equip-gpu/chain/anvil-testing';
import { inTx, seedChainMockAssets, seedDevFixtures } from '@equip-gpu/db';
import type { TestDatabase } from '@equip-gpu/db/testing';
import type { SimulatedProvider } from '@equip-gpu/providers';
import { admitOrder, createQuote, createSigners, ManualClock, type Clock, type ServiceContext } from '@equip-gpu/server';
import { MockVenueSwapAdapter } from '@equip-gpu/swap';
import pino from 'pino';
import { composeWorker, HANDLERS } from '../compose';
import type { WorkerDeps } from '../deps';
import { WorkerRuntime } from '../runtime/worker';
import { harnessEnv, sshLine } from './harness';

/** Chain-agnostic context shared by the Anvil harness and the testnet 46630 harness. */
export interface ChainCtx {
  deps: WorkerDeps;
  runtime: WorkerRuntime;
  provider: SimulatedProvider;
  clock: Clock;
  api: ServiceContext;
  client: PublicClient;
  log: (step: string, data?: Record<string, unknown>) => void;
  steps: Array<{ step: string; data?: Record<string, unknown> }>;
}

export interface ChainHarness extends ChainCtx {
  clock: ManualClock;
  anvil: AnvilHarness;
}

/** Funds `to` with exactly `amount` of a mock token before an approval (mint on Anvil, faucet on testnet). */
export type FundFn = (token: `0x${string}`, to: `0x${string}`, amount: bigint) => Promise<void>;

export async function createChainHarness(t: TestDatabase, anvil: AnvilHarness, verbose = false): Promise<ChainHarness> {
  const dir = mkdtempSync(join(tmpdir(), 'equip-anvil-'));
  const registryPath = join(dir, 'registry.json');
  writeFileSync(registryPath, JSON.stringify(anvil.registry));
  // Values mirror the on-chain fixture parameters deployed by DeployLocal (fee 800, timeout 1800 s,
  // dispute window 1 day, release delay 1 h, minute billing) so projections equal contract state.
  const env = harnessEnv({
    CHAIN_MODE: 'rpc', RPC_URL_PRIMARY: anvil.rpcUrl, CONTRACT_REGISTRY_PATH: registryPath, SIGNER_MODE: 'local-key',
    ADMISSION_SIGNER_PRIVATE_KEY: ANVIL_KEYS.admission, PROVISIONER_PRIVATE_KEY: ANVIL_KEYS.provisioner, INDEXER_CONFIRMATIONS: '1',
    RELEASE_DELAY_SECONDS: '3600', DISPUTE_WINDOW_SECONDS: '86400', START_TIMEOUT_SECONDS: '1800', PROTOCOL_FEE_BPS: '800', BILLING_MODE: 'minute',
    SWAP_MODE: 'mock', MAX_PRICE_IMPACT_BPS: '500', QUOTE_TTL_STOCK_SECONDS: '120',
  });
  await seedDevFixtures(t.pool, 'test');
  const client = createRpcClient({ chainId: 31337, rpcUrl: anvil.rpcUrl, pollingIntervalMs: 100 });
  const ant = anvil.registry.tokens.stock![0]!;
  const rate = await client.readContract({ address: anvil.registry.mockSwap!.venue, abi: [{ type: 'function', name: 'quoteOut', stateMutability: 'view', inputs: [{ type: 'address' }, { type: 'address' }, { type: 'uint256' }], outputs: [{ type: 'uint256' }] }] as const, functionName: 'quoteOut', args: [ant.address, anvil.registry.tokens.usdg.address, 10n ** 18n] });
  await seedChainMockAssets(t.pool, 'test', 31337, [
    { address: anvil.registry.tokens.usdg.address, symbol: 'mUSDG', decimals: 6, kind: 'stablecoin', priceUsd6: 1_000_000n },
    { address: ant.address, symbol: 'mANT', decimals: 18, kind: 'stock_token', priceUsd6: rate },
  ]);
  const latest = await client.getBlock({ blockTag: 'latest' });
  const clock = new ManualClock(Number(latest.timestamp) * 1000);
  const logger = pino({ level: verbose ? 'info' : 'silent' });
  const signers = createSigners(env);
  const deps = await composeWorker(env, logger, { clock, signers, pool: t.pool, workerId: `chain-harness-${randomUUID().slice(0, 6)}` });
  const provider = deps.providers.get('simulated') as SimulatedProvider;
  const swap = new MockVenueSwapAdapter({ appEnv: 'test', client, venue: anvil.registry.mockSwap!.venue, headroomBps: 200, ttlSeconds: 120, now: () => clock.now() });
  const api: ServiceContext = { pool: t.pool, env, clock, registry: deps.registry, signers, swap, logger };
  const runtime = new WorkerRuntime(deps, HANDLERS);
  // Reseller admission requires a trusted provider balance snapshot: run the float monitor once (the
  // SimulatedProvider reports a mocked balance, trusted only outside production for mock providers).
  await t.pool.query(`insert into equip.jobs (queue, dedupe_key, payload) values ('float', $1, '{}')`, [`float-boot-${randomUUID()}`]);
  await runtime.runOnce(4);
  const steps: ChainHarness['steps'] = [];
  const log = (step: string, data?: Record<string, unknown>) => {
    steps.push({ step, ...(data ? { data } : {}) });
    if (verbose) process.stdout.write(`- ${step}${data ? ` ${JSON.stringify(data, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))}` : ''}\n`);
  };
  return { deps, runtime, provider, clock, api, anvil, client, log, steps };
}

export const walletFor = (h: ChainHarness, key: keyof typeof ANVIL_KEYS) =>
  createWalletClient({ account: privateKeyToAccount(ANVIL_KEYS[key]), chain: foundry, transport: http(h.anvil.rpcUrl) });

/** Advances wall clock and chain time together, mining `blocks` blocks. */
export async function advance(h: ChainHarness, seconds: number, blocks = 1): Promise<void> {
  h.clock.advance(seconds * 1000);
  await h.anvil.rpc('evm_increaseTime', [seconds]);
  for (let i = 0; i < blocks; i++) await h.anvil.rpc('evm_mine', []);
}

export async function drain(h: ChainCtx, rounds = 20): Promise<number> {
  let total = 0;
  for (let i = 0; i < rounds; i++) {
    await h.deps.pool.query(`update equip.jobs set run_at = now() where status = 'pending' and run_at > now()`);
    const n = await h.runtime.runOnce(8);
    total += n;
    if (n === 0) break;
  }
  return total;
}

export async function tickIndexer(h: ChainCtx): Promise<void> {
  await inTx(h.deps.pool, 'app_worker', {}, (c) => c.query(`insert into equip.jobs (queue, dedupe_key, payload) values ('indexer', $1, '{}') on conflict do nothing`, [`tick:indexer:${randomUUID()}`]));
}

export async function until(h: ChainHarness, label: string, cond: () => Promise<boolean>, maxRounds = 40, stepSeconds = 5): Promise<void> {
  for (let i = 0; i < maxRounds; i++) {
    if (await cond()) return;
    await tickIndexer(h);
    await drain(h, 10);
    await advance(h, stepSeconds, 1);
  }
  throw new Error(`condition not reached: ${label}`);
}

export interface ChainBuyer {
  userId: string;
  wallet: `0x${string}`;
  sshKeyId: string;
  countryCode: null;
  client: BuyerWallet;
}

/** Wallet client with a local account and a fixed chain (Anvil dev key or the testnet buyer key). */
export type BuyerWallet = WalletClient<Transport, Chain, Account>;

/** DB user bound to a real Anvil account, with eligibility attestation and an ed25519 SSH key. */
export async function makeChainBuyer(h: ChainHarness, key: 'buyer' | 'buyer2'): Promise<ChainBuyer> {
  return makeBuyerFor(h, walletFor(h, key) as BuyerWallet);
}

/** DB user bound to any wallet client (Anvil dev key or the testnet buyer key). */
export async function makeBuyerFor(h: ChainCtx, wallet: BuyerWallet): Promise<ChainBuyer> {
  const address = wallet.account.address.toLowerCase() as `0x${string}`;
  const id = randomUUID();
  const p = h.deps.pool;
  await p.query(`insert into equip.users (id, wallet_address) values ($1, decode($2,'hex')) on conflict do nothing`, [id, address.slice(2)]);
  const u = await p.query<{ id: string }>(`select id from equip.users where wallet_address = decode($1,'hex')`, [address.slice(2)]);
  const userId = u.rows[0]!.id;
  await p.query(`insert into equip.eligibility_attestations (user_id, statement_version) values ($1, 'v1')`, [userId]);
  const k = await p.query<{ id: string }>(`insert into equip.user_ssh_keys (user_id, name, algorithm, public_key, fingerprint) values ($1,'laptop','ssh-ed25519',$2,$3) returning id`, [userId, sshLine(), `fp-${randomUUID()}`]);
  return { userId, wallet: address, sshKeyId: k.rows[0]!.id, countryCode: null, client: wallet };
}

export async function mint(h: ChainHarness, token: `0x${string}`, to: `0x${string}`, amount: bigint): Promise<void> {
  const gov = walletFor(h, 'governance');
  await h.client.waitForTransactionReceipt({ hash: await gov.writeContract({ address: token, abi: mockErc20Abi, functionName: 'mint', args: [to, amount] }) });
}

export const balanceOf = (h: ChainCtx, token: `0x${string}`, who: `0x${string}`) =>
  h.client.readContract({ address: token, abi: mockErc20Abi, functionName: 'balanceOf', args: [who] });

/**
 * Full client path: quote -> admission/permit -> exact approval(s) -> wallet sends the returned call
 * descriptor ({to, data}) to the real contract. Returns the receipts and admission response.
 */
export async function placeChainOrder(
  h: ChainCtx, buyer: ChainBuyer, skuSlug: string, hours: number, method: 'usdg' | 'stock',
  fund: FundFn = (token, to, amount) => mint(h as ChainHarness, token, to, amount),
) {
  const sku = await h.deps.pool.query<{ id: string }>(`select id from equip.skus where provider_offering_ref = $1`, [`sim-${skuSlug}`]);
  await h.deps.pool.query(`insert into equip.availability_snapshots (sku_id, available_units, total_units, observed_at, source) values ($1, 4, 8, $2, 'mock')`, [sku.rows[0]!.id, h.clock.now()]);
  const tokenIn = method === 'stock' ? h.deps.registry.tokens.stock![0]!.address : undefined;
  const q = await createQuote(h.api, buyer, { skuId: sku.rows[0]!.id, units: 1, hours, method, ...(tokenIn ? { tokenIn, slippageBps: 100 } : {}) } as never);
  if (q.blockers.length) throw new Error(`quote blockers: ${q.blockers.join(',')}`);
  const r = await admitOrder(h.api, buyer, { quoteId: q.quoteId, sshKeyId: buyer.sshKeyId, refundPreference: 'wallet' });
  if (!r.call?.data) throw new Error('admission returned no call descriptor');
  const txs: Hex[] = [];
  for (const a of r.approvals) {
    await fund(a.token, buyer.wallet, BigInt(a.amount));
    const hash = await buyer.client.writeContract({ address: a.token, abi: mockErc20Abi, functionName: 'approve', args: [a.spender, BigInt(a.amount)] });
    await h.client.waitForTransactionReceipt({ hash });
    txs.push(hash);
  }
  const hash = await buyer.client.sendTransaction({ to: r.call.to as `0x${string}`, data: r.call.data as Hex, value: 0n });
  const receipt = await h.client.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error('order transaction reverted');
  txs.push(hash);
  return { quote: q, admission: r, receipt, txs };
}

export async function chainOrderRow(h: ChainCtx, onchainOrderId: bigint) {
  const r = await h.deps.pool.query<{ id: string; status: string; amount: string; released_total: string; refunded_total: string; canonical: boolean; billed: string | null; source: string }>(
    `select id, status, amount, released_total, refunded_total, canonical, billed, source from equip.orders where onchain_order_id = $1 and chain_id = $2`, [onchainOrderId.toString(), h.deps.registry.chainId]);
  return r.rows[0];
}
