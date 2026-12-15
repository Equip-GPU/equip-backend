/**
 * Builds worker dependencies from validated configuration. CHAIN_MODE=simulated wires the in-process
 * SimulatedChain (no RPC, no broadcast to any network). CHAIN_MODE=rpc wires viem clients against
 * local Anvil or an authorized testnet after failing closed on registry, chain ID, contract code,
 * interface version and on-chain signer roles. Provider adapters come from PROVIDER_ADAPTERS
 * (SimulatedProvider by default; RunPod only when explicitly configured and never in tests).
 */
import { readFileSync } from 'node:fs';
import {
  assertContractsLive, assertRpcRegistry, createRpcClient, gpuEscrowAbi, loadFeedRegistry, loadRegistry, SimulatedChain, viemChainReader, viemOrderStateReader, viemPriceFeedReader, viemSignerTransport,
  type ChainReader, type ContractRegistry, type OrderStateReader, type PriceFeedReader, type SignerTransport,
} from '@equip-gpu/chain';
import { createDb, createPool, inTx, type SslMode } from '@equip-gpu/db';
import { escrowTagOf, RunPodProvider, SimulatedProvider, type GpuProviderAdapter, type RunPodOfferingConfig } from '@equip-gpu/providers';
import { createSignersAsync, resolveRepoPath, systemClock, type Clock, type Env, type Logger, type Signers } from '@equip-gpu/server';
import type pg from 'pg';
import type { WorkerDeps, Handler } from './deps';
import { Indexer } from './modules/indexer';
import { healthHandler, indexerHandler, orphanHandler, reconcileHandler, reservationHandler, signerHandler } from './modules/monitors';
import { catalogHandler, floatHandler, retentionHandler, settlementHandler } from './modules/operations';
import { priceHandler } from './modules/prices';
import { createAlertsHandler } from './modules/alerting';
import { expiryHandler, provisionHandler, terminateHandler } from './modules/provisioner';
import { SignerManager } from './modules/signer';
import type { PeriodicTask } from './runtime/worker';
import type { QueueName } from '@equip-gpu/server';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';

/** Indexer cursor key for an escrow deployment, e.g. `escrow-5100000a`. */
export const indexerStreamOf = (escrow: string): string => `escrow-${escrowTagOf(escrow)}`;

export const HANDLERS: Partial<Record<QueueName, Handler>> = {
  provision: provisionHandler, terminate: terminateHandler, expiry: expiryHandler, health: healthHandler, orphan: orphanHandler,
  reconcile: reconcileHandler, reservation: reservationHandler, indexer: indexerHandler, signer: signerHandler,
  settlement: settlementHandler, float: floatHandler, catalog: catalogHandler, price: priceHandler,
  alerts: createAlertsHandler(), retention: retentionHandler,
};

export function periodicTasks(env: Env): PeriodicTask[] {
  return [
    { queue: 'indexer', everyMs: env.INDEXER_POLL_INTERVAL_MS },
    { queue: 'catalog', everyMs: 60_000 },
    { queue: 'price', everyMs: 60_000 },
    { queue: 'alerts', everyMs: 60_000 },
    { queue: 'retention', everyMs: 3_600_000 },
    { queue: 'orphan', everyMs: env.RECON_INTERVAL_SECONDS * 1000 },
    { queue: 'settlement', everyMs: env.RECON_INTERVAL_SECONDS * 1000 },
    { queue: 'float', everyMs: env.RECON_INTERVAL_SECONDS * 1000 },
  ];
}

export interface ChainBundle { reader: ChainReader; orders: OrderStateReader; transport: SignerTransport; simulated: SimulatedChain | null; feeds?: PriceFeedReader; nativeBalance?: (address: `0x${string}`) => Promise<bigint> }

/** Simulated chain parameters are explicit fixtures (proposals OQ-10/11/12), sourced from configuration. */
export function simulatedChain(env: Env, escrow: `0x${string}`, treasury: `0x${string}`, clockStart: Date): SimulatedChain {
  return new SimulatedChain({
    chainId: env.CHAIN_ID, escrow, treasury, feeBps: env.PROTOCOL_FEE_BPS, billingMode: env.BILLING_MODE,
    startTimeoutSeconds: BigInt(env.START_TIMEOUT_SECONDS), disputeWindowSeconds: BigInt(env.DISPUTE_WINDOW_SECONDS),
    releaseDelaySeconds: BigInt(env.RELEASE_DELAY_SECONDS), genesisTimestamp: BigInt(Math.floor(clockStart.getTime() / 1000)), maxLogRange: env.INDEXER_MAX_BLOCK_RANGE,
  });
}

/** Real chain bundle for CHAIN_MODE=rpc (Anvil 31337 or testnet 46630). Fails closed on any mismatch. */
export async function rpcChainBundle(env: Env, registry: ContractRegistry, signers: Signers): Promise<ChainBundle> {
  if (!env.RPC_URL_PRIMARY) throw new Error('RPC_URL_PRIMARY is required for CHAIN_MODE=rpc');
  assertRpcRegistry(registry, env.CHAIN_ID);
  const client = createRpcClient({ chainId: env.CHAIN_ID, rpcUrl: env.RPC_URL_PRIMARY, fallbackRpcUrl: env.RPC_URL_FALLBACK });
  await assertContractsLive(client, registry, env.CHAIN_ID);
  const escrow = registry.contracts.GpuEscrow.address;
  const role = (name: 'PROVISIONER_ROLE' | 'PERMIT_SIGNER_ROLE') => client.readContract({ address: escrow, abi: gpuEscrowAbi, functionName: name });
  if (signers.provisioner) {
    const ok = await client.readContract({ address: escrow, abi: gpuEscrowAbi, functionName: 'hasRole', args: [await role('PROVISIONER_ROLE'), signers.provisioner.address] });
    if (!ok) throw new Error('Configured provisioner key does not hold PROVISIONER_ROLE on the escrow');
  }
  if (signers.admission) {
    const ok = await client.readContract({ address: escrow, abi: gpuEscrowAbi, functionName: 'hasRole', args: [await role('PERMIT_SIGNER_ROLE'), signers.admission.address] });
    if (!ok) throw new Error('Configured admission signer does not hold PERMIT_SIGNER_ROLE on the escrow');
  }
  return { reader: viemChainReader(client), orders: viemOrderStateReader(client), transport: viemSignerTransport(client), simulated: null, feeds: viemPriceFeedReader(client), nativeBalance: (address) => client.getBalance({ address }) };
}

export async function simulatedProviderFromDb(pool: pg.Pool, env: Env, escrow: `0x${string}`, clock: Clock): Promise<SimulatedProvider> {
  const r = await inTx(pool, 'app_worker', {}, (c) => c.query<{ ref: string; gpu_model: string; vram_gb: number; vcpu: number; ram_gb: number; region_code: string; cost: string | null; total: number | null }>(
    `select s.provider_offering_ref ref, s.gpu_model, s.vram_gb, s.vcpu, s.ram_gb, s.region_code, s.provider_cost_per_hour cost,
            (select total_units from equip.availability_snapshots a where a.sku_id = s.id and total_units is not null order by observed_at desc limit 1) total
     from equip.skus s join equip.providers p on p.id = s.provider_id where p.adapter = 'simulated'`));
  return new SimulatedProvider({
    appEnv: env.APP_ENV, namespace: { env: env.APP_ENV, chainId: env.CHAIN_ID, escrowTag: escrowTagOf(escrow) }, bootSeconds: 20, now: () => clock.now(),
    balanceUsd6: 5_000_000_000n,
    offerings: r.rows.map((s) => ({ offeringRef: s.ref, gpuModel: s.gpu_model, vramGb: s.vram_gb, vcpu: s.vcpu, ramGb: s.ram_gb, regionCode: s.region_code, costPerUnitHourUsd6: s.cost === null ? null : BigInt(s.cost), totalUnits: s.total ?? 8 })),
  });
}

export function runpodFromEnv(env: Env, escrow: `0x${string}`): RunPodProvider {
  const path = env.PROVIDER_RUNPOD_OFFERINGS_PATH;
  if (!path) throw new Error('PROVIDER_RUNPOD_OFFERINGS_PATH is required for the runpod adapter');
  const offerings = JSON.parse(readFileSync(resolveRepoPath(path), 'utf8')) as RunPodOfferingConfig[];
  return new RunPodProvider({ apiKey: env.PROVIDER_RUNPOD_API_KEY, liveEnabled: env.PROVIDER_LIVE_ENABLED, spendCapUsd: env.PROVIDER_SPEND_CAP_USD, namespace: { env: env.APP_ENV, chainId: env.CHAIN_ID, escrowTag: escrowTagOf(escrow) }, offerings });
}

export async function composeWorker(env: Env, logger: Logger, opts: { clock?: Clock; signers?: Signers; chain?: ChainBundle; providers?: Map<string, GpuProviderAdapter>; pool?: pg.Pool; workerId?: string } = {}): Promise<WorkerDeps & { chainBundle: ChainBundle; signers: Signers }> {
  const clock = opts.clock ?? systemClock;
  const registry = loadRegistry(resolveRepoPath(env.CONTRACT_REGISTRY_PATH));
  if (registry.chainId !== env.CHAIN_ID) throw new Error('Contract registry chain does not match CHAIN_ID');
  const escrow = registry.contracts.GpuEscrow.address;
  const pool = opts.pool ?? createPool({ url: env.DATABASE_URL_WORKER!, sslMode: env.DATABASE_SSL_MODE as SslMode, caPath: env.DATABASE_SSL_CA_PATH ? resolveRepoPath(env.DATABASE_SSL_CA_PATH) : undefined, max: env.DATABASE_POOL_MAX, applicationName: 'equip-worker' }, (err) => logger.warn({ err: err.message }, 'idle database client error (connection discarded)'));
  void createDb;
  const signers = opts.signers ?? (await createSignersAsync(env));
  let chain = opts.chain;
  if (!chain) {
    if (env.CHAIN_MODE === 'rpc') {
      chain = await rpcChainBundle(env, registry, signers);
    } else {
      const sim = simulatedChain(env, escrow, registry.treasury ?? escrow, clock.now());
      if (signers.provisioner) sim.grantProvisioner(signers.provisioner.address);
      if (signers.admission) sim.grantPermitSigner(signers.admission.address);
      chain = { reader: sim, orders: sim, transport: sim, simulated: sim };
    }
  }
  const providers = opts.providers ?? new Map<string, GpuProviderAdapter>();
  if (!opts.providers) {
    if (env.PROVIDER_ADAPTERS.includes('simulated')) providers.set('simulated', await simulatedProviderFromDb(pool, env, escrow, clock));
    if (env.PROVIDER_ADAPTERS.includes('runpod')) providers.set('runpod', runpodFromEnv(env, escrow));
  }
  const workerId = opts.workerId ?? env.WORKER_ID ?? `${hostname()}-${process.pid}-${randomUUID().slice(0, 8)}`;
  // Stock-token reference prices (M-F-06): only real feeds from the verified registry file, never in simulated mode.
  let feeds: WorkerDeps['feeds'] = null;
  if (env.PRICE_FEED_MODE === 'chainlink' && env.PRICE_FEED_REGISTRY_PATH && chain.feeds) {
    const feedRegistry = loadFeedRegistry(resolveRepoPath(env.PRICE_FEED_REGISTRY_PATH));
    if (feedRegistry.chainId !== env.CHAIN_ID) throw new Error('Feed registry chain does not match CHAIN_ID');
    feeds = { reader: chain.feeds, registry: feedRegistry };
  }
  const base = { pool, env, clock, logger, registry, reader: chain.reader, orders: chain.orders, providers, workerId, feeds, nativeBalance: chain.nativeBalance ?? null };
  const signer = signers.provisioner ? new SignerManager(pool, chain.transport, chain.reader, signers.provisioner, { chainId: env.CHAIN_ID, replaceAfterSeconds: env.SIGNER_REPLACE_AFTER_SECONDS, maxPerMinute: env.SIGNER_MAX_TX_PER_MINUTE, finalConfirmations: env.INDEXER_CONFIRMATIONS, gasLimit: 500_000n }, clock) : null;
  const indexer = new Indexer(pool, chain.reader, {
    // One cursor per escrow deployment (ADR-89): a new escrow starts from its own deployment block
    // instead of inheriting the previous escrow's cursor, so no event between the deployment and the switch is skipped.
    chainId: env.CHAIN_ID, stream: indexerStreamOf(escrow), escrow,
    router: env.CHAIN_MODE === 'rpc' ? registry.contracts.PayRouter.address : undefined,
    providerRegistry: env.CHAIN_MODE === 'rpc' ? registry.contracts.ProviderRegistry.address : undefined,
    addresses: env.CHAIN_MODE === 'rpc' ? [escrow, registry.contracts.PayRouter.address, registry.contracts.ProviderRegistry.address] : [escrow],
    deployedBlock: BigInt(Math.min(registry.contracts.GpuEscrow.deployedBlock, registry.contracts.ProviderRegistry.deployedBlock)),
    confirmations: env.INDEXER_CONFIRMATIONS, maxRange: env.INDEXER_MAX_BLOCK_RANGE, overlap: env.INDEXER_OVERLAP_BLOCKS, escalationDepth: env.REORG_ESCALATION_DEPTH, provisionConfirmations: env.INDEXER_PROVISION_CONFIRMATIONS,
    replayUntilBlock: env.INDEXER_REPLAY_UNTIL_BLOCK !== undefined ? BigInt(env.INDEXER_REPLAY_UNTIL_BLOCK) : undefined,
  });
  return { ...base, signer, indexer, chainBundle: chain, signers };
}
