/**
 * Local lifecycle harness shared by the worker integration tests and `pnpm demo:lifecycle` (2.19).
 * Runs the API-side admission services and the worker modules in one process against the dedicated
 * test database, the deterministic SimulatedChain and the SimulatedProvider. Simulation only: no
 * network transactions, no paid resources, no real keys (ephemeral in-memory signers).
 */
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { encodeFunctionData, keccak256, toHex } from 'viem';
import { gpuEscrowAbi, type SimulatedChain } from '@equip-gpu/chain';
import { createOrderData } from '@equip-gpu/chain/testing';
import { inTx, seedDevFixtures } from '@equip-gpu/db';
import type { TestDatabase } from '@equip-gpu/db/testing';
import type { SimulatedProvider } from '@equip-gpu/providers';
import { admitOrder, createQuote, createSigners, EnvSchema, ManualClock, type Env, type ServiceContext } from '@equip-gpu/server';
import pino from 'pino';
import { composeWorker, HANDLERS } from '../compose';
import type { WorkerDeps } from '../deps';
import { WorkerRuntime } from '../runtime/worker';

export function harnessEnv(overrides: Record<string, string> = {}): Env {
  return EnvSchema.parse({
    APP_ENV: 'test', NODE_ENV: 'test', CHAIN_ID: '31337', CHAIN_MODE: 'simulated', INDEXER_CONFIRMATIONS: '1', INDEXER_OVERLAP_BLOCKS: '8',
    HEALTH_FAIL_THRESHOLD: '2', RECOVERY_WINDOW_SECONDS: '60', ORPHAN_GRACE_SECONDS: '300', BOOT_TIMEOUT_SECONDS: '600', JOB_LEASE_SECONDS: '30',
    JOB_BACKOFF_BASE_MS: '10', JOB_BACKOFF_CAP_MS: '100', RELEASE_DELAY_SECONDS: '0', DISPUTE_WINDOW_SECONDS: '600', EXPIRY_GRACE_SECONDS: '0', ...overrides,
  });
}

export interface Harness {
  deps: WorkerDeps;
  runtime: WorkerRuntime;
  chain: SimulatedChain;
  provider: SimulatedProvider;
  clock: ManualClock;
  api: ServiceContext;
  log: (step: string, data?: Record<string, unknown>) => void;
  steps: Array<{ step: string; data?: Record<string, unknown> }>;
}

export async function createHarness(t: TestDatabase, env = harnessEnv(), verbose = false): Promise<Harness> {
  await seedDevFixtures(t.pool, 'test');
  const clock = new ManualClock(Date.now());
  const logger = pino({ level: verbose ? 'info' : 'silent' });
  const signers = createSigners(env);
  const deps = await composeWorker(env, logger, { clock, signers, pool: t.pool, workerId: `harness-${randomUUID().slice(0, 6)}` });
  const chain = deps.chainBundle.simulated!;
  const provider = deps.providers.get('simulated') as SimulatedProvider;
  // Register fixture SKUs on the simulated registry (prices mirror the DB fixtures).
  const skus = await t.pool.query<{ onchain_sku_id: Buffer; price_per_unit_hour: string; onchain_provider_id: Buffer; payout_address: Buffer; max_units_per_order: number }>(
    `select s.onchain_sku_id, s.price_per_unit_hour, p.onchain_provider_id, p.payout_address, s.max_units_per_order from equip.skus s join equip.providers p on p.id = s.provider_id`);
  for (const s of skus.rows) {
    chain.setSku(`0x${s.onchain_sku_id.toString('hex')}`, { pricePerUnitHour: BigInt(s.price_per_unit_hour), providerId: `0x${s.onchain_provider_id.toString('hex')}`, payout: `0x${s.payout_address.toString('hex')}`, maxUnits: s.max_units_per_order, active: true });
  }
  const api: ServiceContext = { pool: t.pool, env, clock, registry: deps.registry, signers, swap: null, logger };
  const runtime = new WorkerRuntime(deps, HANDLERS);
  const steps: Harness['steps'] = [];
  const log = (step: string, data?: Record<string, unknown>) => { steps.push({ step, ...(data ? { data } : {}) }); if (verbose) process.stdout.write(`- ${step}${data ? ` ${JSON.stringify(data, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))}` : ''}\n`); };
  return { deps, runtime, chain, provider, clock, api, log, steps };
}

export function sshLine(): string {
  const { publicKey } = generateKeyPairSync('ed25519');
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x as string, 'base64url');
  const str = (b: Buffer) => { const l = Buffer.alloc(4); l.writeUInt32BE(b.length); return Buffer.concat([l, b]); };
  return `ssh-ed25519 ${Buffer.concat([str(Buffer.from('ssh-ed25519')), str(raw)]).toString('base64')}`;
}

export async function makeBuyer(h: Harness, n: number) {
  const id = randomUUID();
  const wallet = `0x${keccak256(toHex(`buyer-${n}-${id}`)).slice(26)}` as `0x${string}`;
  const p = h.deps.pool;
  await p.query(`insert into equip.users (id, wallet_address) values ($1, decode($2,'hex'))`, [id, wallet.slice(2)]);
  await p.query(`insert into equip.eligibility_attestations (user_id, statement_version) values ($1, 'v1')`, [id]);
  const k = await p.query<{ id: string }>(`insert into equip.user_ssh_keys (user_id, name, algorithm, public_key, fingerprint) values ($1,'laptop','ssh-ed25519',$2,$3) returning id`, [id, sshLine(), `fp-${id}`]);
  return { userId: id, wallet, sshKeyId: k.rows[0]!.id, countryCode: null };
}

/** Marks all due-later pending jobs as due now (test database only) and runs the worker until idle. */
export async function drain(h: Harness, rounds = 30, opts: { fastForward?: boolean } = { fastForward: true }): Promise<number> {
  let total = 0;
  for (let i = 0; i < rounds; i++) {
    if (opts.fastForward !== false) await h.deps.pool.query(`update equip.jobs set run_at = now() where status = 'pending' and run_at > now()`);
    const n = await h.runtime.runOnce(8);
    total += n;
    if (n === 0) break;
  }
  return total;
}

export async function tickIndexer(h: Harness): Promise<void> {
  await inTx(h.deps.pool, 'app_worker', {}, (c) => c.query(`insert into equip.jobs (queue, dedupe_key, payload) values ('indexer', $1, '{}') on conflict do nothing`, [`tick:indexer:${randomUUID()}`]));
}

/** Quote → admission/permit → buyer createOrder on the SimulatedChain. Returns ids. */
export async function placeOrder(h: Harness, buyer: Awaited<ReturnType<typeof makeBuyer>>, skuSlug: string, hours = 2) {
  const sku = await h.deps.pool.query<{ id: string }>(`select id from equip.skus where provider_offering_ref = $1`, [`sim-${skuSlug}`]);
  await h.deps.pool.query(`insert into equip.availability_snapshots (sku_id, available_units, total_units, observed_at, source) values ($1, 4, 8, now(), 'mock')`, [sku.rows[0]!.id]);
  const q = await createQuote(h.api, buyer, { skuId: sku.rows[0]!.id, units: 1, hours, method: 'usdg' });
  const r = await admitOrder(h.api, buyer, { quoteId: q.quoteId, sshKeyId: buyer.sshKeyId, refundPreference: 'wallet' });
  const m = r.permit.typedData.message;
  const message = { ...m, maxPrice: BigInt(m.maxPrice), nonce: BigInt(m.nonce), expiry: BigInt(m.expiry) } as never;
  const tx = h.chain.submitUserCall(buyer.wallet, createOrderData({ skuId: m.skuId as `0x${string}`, units: m.units, hours, maxPrice: BigInt(m.maxPrice), message, signature: r.permit.signature as `0x${string}` }));
  return { quote: q, admission: r, tx };
}

export async function buyerCall(h: Harness, wallet: `0x${string}`, functionName: 'stop' | 'cancelUnstarted' | 'openDispute', onchainOrderId: bigint) {
  const args = [onchainOrderId];
  return h.chain.submitUserCall(wallet, encodeFunctionData({ abi: gpuEscrowAbi, functionName, args } as never));
}

export async function orderRow(h: Harness, onchainOrderId = 1n) {
  const r = await h.deps.pool.query<{ id: string; status: string; amount: string; released_total: string; refunded_total: string; canonical: boolean; billed: string | null }>(
    `select id, status, amount, released_total, refunded_total, canonical, billed from equip.orders where onchain_order_id = $1`, [onchainOrderId.toString()]);
  return r.rows[0];
}
