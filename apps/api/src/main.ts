/** API entry point. Fails closed on invalid configuration; graceful shutdown on SIGTERM/SIGINT. */
import { assertContractsLive, assertRpcRegistry, createRpcClient, gpuEscrowAbi, loadRegistry, mockErc20Abi } from '@equip-gpu/chain';
import { DisabledCreditAdapter, loadMorphoMarkets, MorphoCreditAdapter, type ContractReader, type ICreditAdapter } from '@equip-gpu/credit';
import { createPool, type SslMode } from '@equip-gpu/db';
import { MockSwapAdapter, MockVenueSwapAdapter, ZeroExSwapAdapter } from '@equip-gpu/swap';
import { DEMO_WALLET } from '@equip-gpu/shared/fixtures';
import { ConfigError, configSummary, createLogger, createSignersAsync, loadConfig, loadRootEnvFile, resolveRepoPath, systemClock, type ServiceContext } from '@equip-gpu/server';
import { buildApp } from './app';
import type { BalanceReader } from './modules/gpi';

loadRootEnvFile();
let env;
try {
  env = loadConfig('api');
} catch (e) {
  process.stderr.write(`${e instanceof ConfigError ? e.message : 'Invalid configuration'}\n`);
  process.exit(78);
}
const logger = createLogger({ level: env.LOG_LEVEL, service: 'equip-api' });
const registry = loadRegistry(resolveRepoPath(env.CONTRACT_REGISTRY_PATH));
if (registry.chainId !== env.CHAIN_ID) { logger.fatal('contract registry chain does not match CHAIN_ID'); process.exit(78); }
const pool = createPool({ url: env.DATABASE_URL!, sslMode: env.DATABASE_SSL_MODE as SslMode, caPath: env.DATABASE_SSL_CA_PATH ? resolveRepoPath(env.DATABASE_SSL_CA_PATH) : undefined, max: env.DATABASE_POOL_MAX, applicationName: 'equip-api' });
pool.on('error', (err) => logger.error({ err: err.message }, 'database pool error'));
const signers = await createSignersAsync(env);
// CHAIN_MODE=rpc (Anvil 31337 or testnet 46630): fail closed on registry, chain ID, code, interface and signer role.
const rpc = env.CHAIN_MODE === 'rpc' ? createRpcClient({ chainId: env.CHAIN_ID, rpcUrl: env.RPC_URL_PRIMARY!, fallbackRpcUrl: env.RPC_URL_FALLBACK }) : null;
if (rpc) {
  try {
    assertRpcRegistry(registry, env.CHAIN_ID);
    await assertContractsLive(rpc, registry, env.CHAIN_ID);
    if (signers.admission) {
      const escrow = registry.contracts.GpuEscrow.address;
      const role = await rpc.readContract({ address: escrow, abi: gpuEscrowAbi, functionName: 'PERMIT_SIGNER_ROLE' });
      if (!(await rpc.readContract({ address: escrow, abi: gpuEscrowAbi, functionName: 'hasRole', args: [role, signers.admission.address] }))) throw new Error('admission signer lacks PERMIT_SIGNER_ROLE');
    }
  } catch (e) {
    logger.fatal({ err: e instanceof Error ? e.message : 'unknown' }, 'chain verification failed');
    process.exit(78);
  }
}
const swap = env.SWAP_MODE === 'mock'
  ? rpc && registry.mockSwap
    ? new MockVenueSwapAdapter({ appEnv: env.APP_ENV, client: rpc, venue: registry.mockSwap.venue, headroomBps: 200, ttlSeconds: env.QUOTE_TTL_STOCK_SECONDS })
    : new MockSwapAdapter({ appEnv: env.APP_ENV, pricesUsd6: {}, router: registry.contracts.PayRouter.address, spreadBps: 30 })
  : env.SWAP_MODE === 'zerox'
    ? new ZeroExSwapAdapter({ apiKey: env.ZEROX_API_KEY, payRouter: registry.contracts.PayRouter, allowanceHolder: registry.swap ? { address: registry.swap.allowanceHolder, verified: registry.swap.verified } : null })
    : null;
const ctx: ServiceContext = { pool, env, clock: systemClock, registry, signers, swap, logger };
// Simulated balances (local/test only): the prototype demo wallet balances, labelled as simulated.
// rpc: reads ERC-20 balances of the registry tokens on the configured chain (mock assets on Anvil/testnet).
const registryTokens = rpc ? [{ symbol: registry.tokens.usdg.symbol ?? 'USDG', address: registry.tokens.usdg.address }, ...(registry.tokens.stock ?? []).map((t) => ({ symbol: t.symbol ?? 'TOKEN', address: t.address }))] : [];
const balances: BalanceReader = env.CHAIN_MODE === 'simulated'
  ? { simulated: true, balances: async () => Object.entries(DEMO_WALLET.balances.tokens).map(([symbol, amount]) => ({ symbol, amount })) }
  : rpc
    ? { simulated: false, balances: async (wallet) => Promise.all(registryTokens.map(async (t) => ({ symbol: t.symbol, amount: await rpc.readContract({ address: t.address, abi: mockErc20Abi, functionName: 'balanceOf', args: [wallet] }) }))).catch(() => null) }
    : { simulated: false, balances: async () => null };
// SIWE: EOA, ERC-1271 and ERC-6492 verification on the configured chain when an RPC client exists.
const verifySignature = rpc ? (a: { address: `0x${string}`; message: string; signature: `0x${string}` }) => rpc.verifyMessage(a) : undefined;
// Credit: read-only Morpho adapter (OQ-57 direct user borrow) when CREDIT_READ_ENABLED; fails closed on a registry mismatch.
let credit: ICreditAdapter = new DisabledCreditAdapter();
if (env.CREDIT_READ_ENABLED && rpc) {
  try {
    const markets = loadMorphoMarkets(resolveRepoPath(env.CREDIT_MARKETS_PATH!));
    if (markets.chainId !== env.CHAIN_ID) throw new Error('credit market list chain does not match CHAIN_ID');
    if (markets.loanToken.toLowerCase() !== registry.tokens.usdg.address.toLowerCase()) throw new Error('credit market loan token is not the registry USDG');
    credit = new MorphoCreditAdapter({ registry: markets, reader: rpc as unknown as ContractReader, targetLtvBps: env.CREDIT_TARGET_LTV_BPS });
  } catch (e) {
    logger.fatal({ err: e instanceof Error ? e.message : 'unknown' }, 'credit market list invalid');
    process.exit(78);
  }
}
const app = await buildApp({ ctx, gpi: { balances, credit }, verifySignature });
await app.listen({ host: env.API_HOST, port: env.API_PORT });
logger.info({ config: configSummary(env) }, 'api started');

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  logger.info({ signal }, 'api shutting down');
  await app.close().catch(() => undefined);
  await pool.end().catch(() => undefined);
  process.exit(0);
}
process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
process.on('SIGINT', () => { void shutdown('SIGINT'); });
