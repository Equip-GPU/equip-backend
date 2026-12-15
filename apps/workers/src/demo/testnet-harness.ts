/**
 * Robinhood Chain testnet 46630 lifecycle harness (Phase 3.10/3.11). API admission services and worker
 * modules run in one process against the dedicated Supabase TEST database and the candidate-v1 stack the
 * developer broadcast to testnet 46630 (CHAIN_MODE=rpc, real transactions, real block time).
 *
 * What is real: the testnet chain, the deployed contracts, every transaction (buyer wallet, provisioner
 * signer manager), the indexer reading real logs with 2 confirmations.
 * What is NOT real: GPU supply (SimulatedProvider), assets (MockUSDG / MockANT from the mock faucet, no
 * value), the swap venue (MockSwapRouter, not 0x). Time is real: nothing is fast-forwarded, so the release
 * delay (1 h) and the dispute window (24 h) are reported as pending, never simulated.
 *
 * Keys come from the ignored root .env (SIGNER_MODE=local-key testnet hot keys and the testnet buyer key)
 * and are never logged. Safety: the chain ID must be 46630 and the registry must carry mock assets.
 */
import { randomUUID } from 'node:crypto';
import { createWalletClient, defineChain, http, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { createRpcClient, mockErc20Abi } from '@equip-gpu/chain';
import { REPO_ROOT } from '@equip-gpu/chain/anvil-testing';
import { seedChainMockAssets, seedDevFixtures } from '@equip-gpu/db';
import type { TestDatabase } from '@equip-gpu/db/testing';
import type { SimulatedProvider } from '@equip-gpu/providers';
import { createSigners, systemClock, type ServiceContext } from '@equip-gpu/server';
import { MockVenueSwapAdapter } from '@equip-gpu/swap';
import pino from 'pino';
import { composeWorker, HANDLERS } from '../compose';
import { WorkerRuntime } from '../runtime/worker';
import { balanceOf, drain, makeBuyerFor, tickIndexer, type BuyerWallet, type ChainBuyer, type ChainCtx, type FundFn } from './chain-harness';
import { harnessEnv } from './harness';

export const TESTNET_CHAIN_ID = 46630;
export const TESTNET_EXPLORER = 'https://explorer.testnet.chain.robinhood.com';
export const txUrl = (hash: string) => `${TESTNET_EXPLORER}/tx/${hash}`;

const robinhoodTestnet = (rpcUrl: string) =>
  defineChain({ id: TESTNET_CHAIN_ID, name: 'Robinhood Chain Testnet', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } });

export interface TestnetHarness extends ChainCtx {
  buyer: ChainBuyer;
  fund: FundFn;
  rpcUrl: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function key(name: string): Hex {
  const v = process.env[name];
  if (!v || !/^0x[0-9a-fA-F]{64}$/.test(v)) throw new Error(`${name} must be set in the root .env (32-byte hex, testnet only); value not shown`);
  return v as Hex;
}

export async function createTestnetHarness(t: TestDatabase, verbose = true): Promise<TestnetHarness> {
  const rpcUrl = process.env.RPC_URL_PRIMARY ?? '';
  if (!rpcUrl.startsWith('https://')) throw new Error('RPC_URL_PRIMARY must be the testnet 46630 HTTPS endpoint');
  const admission = key('ADMISSION_SIGNER_PRIVATE_KEY');
  const provisioner = key('PROVISIONER_PRIVATE_KEY');
  const buyerKey = key('TESTNET_BUYER_PRIVATE_KEY');
  if (new Set([admission.toLowerCase(), provisioner.toLowerCase(), buyerKey.toLowerCase()]).size !== 3) throw new Error('admission, provisioner and buyer keys must be three different wallets');

  const client = createRpcClient({ chainId: TESTNET_CHAIN_ID, rpcUrl, pollingIntervalMs: 1000 });
  const chainId = await client.getChainId();
  if (chainId !== TESTNET_CHAIN_ID) throw new Error(`RPC chain ${chainId} is not Robinhood Chain testnet 46630`);

  // Values mirror the parameters read from the deployed escrow (params(): fee 800, start timeout 1800 s,
  // dispute window 86400 s, release delay 3600 s, minute billing) so projections equal contract state.
  const env = harnessEnv({
    CHAIN_ID: String(TESTNET_CHAIN_ID), CHAIN_MODE: 'rpc', RPC_URL_PRIMARY: rpcUrl,
    CONTRACT_REGISTRY_PATH: `${REPO_ROOT}/packages/chain/deployments/46630.json`, SIGNER_MODE: 'local-key',
    ADMISSION_SIGNER_PRIVATE_KEY: admission, PROVISIONER_PRIVATE_KEY: provisioner, INDEXER_CONFIRMATIONS: '2', INDEXER_OVERLAP_BLOCKS: '20',
    RELEASE_DELAY_SECONDS: '3600', DISPUTE_WINDOW_SECONDS: '86400', START_TIMEOUT_SECONDS: '1800', PROTOCOL_FEE_BPS: '800', BILLING_MODE: 'minute',
    SWAP_MODE: 'mock', MAX_PRICE_IMPACT_BPS: '500', QUOTE_TTL_STOCK_SECONDS: '120', JOB_BACKOFF_BASE_MS: '500', JOB_BACKOFF_CAP_MS: '5000',
  });

  await seedDevFixtures(t.pool, 'test');
  // Permit nonces are unique per escrow contract and the deployed testnet escrow keeps every nonce ever
  // used, while the test database restarts its sequence on reset. Start above any earlier run.
  await t.pool.query(`select setval('equip.permit_nonce_seq', $1)`, [Date.now().toString()]);

  const logger = pino({ level: verbose ? 'info' : 'silent' });
  const signers = createSigners(env);
  // composeWorker (rpc) fails closed unless chain ID, contract code, ABI version and on-chain signer roles match.
  const deps = await composeWorker(env, logger, { clock: systemClock, signers, pool: t.pool, workerId: `testnet-harness-${randomUUID().slice(0, 6)}` });
  if (!deps.registry.mockAssets) throw new Error('testnet harness requires a registry with mock assets');
  const ant = deps.registry.tokens.stock![0]!;
  const venue = deps.registry.mockSwap!.venue;
  const rate = await client.readContract({ address: venue, abi: [{ type: 'function', name: 'quoteOut', stateMutability: 'view', inputs: [{ type: 'address' }, { type: 'address' }, { type: 'uint256' }], outputs: [{ type: 'uint256' }] }] as const, functionName: 'quoteOut', args: [ant.address, deps.registry.tokens.usdg.address, 10n ** 18n] });
  await seedChainMockAssets(t.pool, 'test', TESTNET_CHAIN_ID, [
    { address: deps.registry.tokens.usdg.address, symbol: 'mUSDG', decimals: 6, kind: 'stablecoin', priceUsd6: 1_000_000n },
    { address: ant.address, symbol: 'mANT', decimals: 18, kind: 'stock_token', priceUsd6: rate },
  ]);

  const provider = deps.providers.get('simulated') as SimulatedProvider;
  const swap = new MockVenueSwapAdapter({ appEnv: 'test', client, venue, headroomBps: 200, ttlSeconds: 120, now: () => systemClock.now() });
  const api: ServiceContext = { pool: t.pool, env, clock: systemClock, registry: deps.registry, signers, swap, logger };
  const runtime = new WorkerRuntime(deps, HANDLERS);
  await t.pool.query(`insert into equip.jobs (queue, dedupe_key, payload) values ('float', $1, '{}')`, [`float-boot-${randomUUID()}`]);
  await runtime.runOnce(4);

  const steps: ChainCtx['steps'] = [];
  const log = (step: string, data?: Record<string, unknown>) => {
    steps.push({ step, ...(data ? { data } : {}) });
    if (verbose) process.stdout.write(`- ${step}${data ? ` ${JSON.stringify(data, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))}` : ''}\n`);
  };
  const wallet = createWalletClient({ account: privateKeyToAccount(buyerKey), chain: robinhoodTestnet(rpcUrl), transport: http(rpcUrl) }) as BuyerWallet;
  const gas = await client.getBalance({ address: wallet.account.address });
  if (gas < 200_000_000_000_000n) throw new Error(`testnet buyer ${wallet.account.address} needs at least 0.0002 ETH for gas`);

  const ctx: ChainCtx = { deps, runtime, provider, clock: systemClock, api, client, log, steps };
  const buyer = await makeBuyerFor(ctx, wallet);
  // Mock faucet (1000 mUSDG / 10 mANT per address per day). Only claims when the balance is short.
  const fund: FundFn = async (token, to, amount) => {
    if ((await balanceOf(ctx, token, to)) >= amount) return;
    const hash = await wallet.writeContract({ address: token, abi: mockErc20Abi, functionName: 'faucet' });
    const rc = await client.waitForTransactionReceipt({ hash });
    if (rc.status !== 'success') throw new Error(`mock faucet reverted (daily cooldown?) ${txUrl(hash)}`);
    log('buyer claimed the mock token faucet (testnet, no value)', { token, tx: txUrl(hash) });
    if ((await balanceOf(ctx, token, to)) < amount) throw new Error('mock faucet amount below the order requirement');
  };
  return { ...ctx, buyer, fund, rpcUrl };
}

const TRANSIENT = /ECONNRESET|ETIMEDOUT|EPIPE|ECONNREFUSED|socket hang up|Connection terminated|fetch failed/i;

/**
 * Real-time wait: ticks the indexer and drains jobs until `cond` holds or `timeoutMs` elapses. A remote
 * database or public RPC can drop a connection mid-run (seen once: `read ECONNRESET` from the Supabase
 * pooler); up to 5 consecutive transient network errors are retried and recorded in the evidence steps.
 */
export async function waitFor(h: ChainCtx, label: string, cond: () => Promise<boolean>, timeoutMs = 5 * 60_000, intervalMs = 2_000): Promise<number> {
  const started = Date.now();
  let transient = 0;
  while (Date.now() - started < timeoutMs) {
    try {
      if (await cond()) return Date.now() - started;
      await tickIndexer(h);
      await drain(h, 10);
      transient = 0;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!TRANSIENT.test(msg) || ++transient > 5) throw e;
      h.log('transient network error retried (harness)', { while: label, error: msg.slice(0, 120), attempt: transient });
    }
    await sleep(intervalMs);
  }
  throw new Error(`condition not reached within ${Math.round(timeoutMs / 1000)} s: ${label}`);
}

/** Indexes from the registry deployment block up to the confirmed head before any order is placed. */
export async function catchUpIndexer(h: ChainCtx): Promise<{ cursor: string; head: string; ms: number }> {
  const head = await h.client.getBlockNumber();
  const ms = await waitFor(h, 'indexer caught up with the confirmed head', async () => {
    const r = await h.deps.pool.query<{ b: string }>(`select block_number::text b from equip.indexer_cursors where chain_id = $1`, [TESTNET_CHAIN_ID]);
    return r.rows.length > 0 && r.rows.every((x) => BigInt(x.b) >= head - 2n);
  }, 15 * 60_000, 500);
  const r = await h.deps.pool.query<{ b: string }>(`select min(block_number)::text b from equip.indexer_cursors where chain_id = $1`, [TESTNET_CHAIN_ID]);
  return { cursor: r.rows[0]!.b, head: head.toString(), ms };
}

export { sleep };
