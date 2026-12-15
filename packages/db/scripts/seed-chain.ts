// CLI: seed token rows for a deployed MOCK asset set (APP_ENV local|test, marker development|test only).
// Usage: pnpm db:seed:chain -- --registry packages/chain/deployments/31337.anvil.json --rpc http://127.0.0.1:8545
import { readFileSync } from 'node:fs';
import { createPublicClient, http, parseAbi } from 'viem';
import { createPool, loadRootEnv, resolveFromRepoRoot, seedChainMockAssets, type ChainMockAsset, type SslMode } from '../src/index';

loadRootEnv();
const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const registryPath = arg('registry') ?? process.env.CONTRACT_REGISTRY_PATH;
const rpc = arg('rpc') ?? process.env.RPC_URL_PRIMARY;
const url = process.env.DATABASE_URL_MIGRATOR;
if (!registryPath || !rpc || !url) { process.stderr.write('Required: --registry, --rpc (or RPC_URL_PRIMARY) and DATABASE_URL_MIGRATOR.\n'); process.exit(2); }
const reg = JSON.parse(readFileSync(resolveFromRepoRoot(registryPath), 'utf8')) as {
  chainId: number; mockAssets?: boolean; mockSwap?: { venue: `0x${string}` };
  tokens: { usdg: { address: `0x${string}`; decimals: number; symbol?: string }; stock?: Array<{ address: `0x${string}`; decimals: number; symbol?: string }> };
};
if (!reg.mockAssets || !reg.mockSwap) { process.stderr.write('Refusing: the registry is not a mock-asset deployment.\n'); process.exit(2); }
const client = createPublicClient({ transport: http(rpc) });
const abi = parseAbi(['function quoteOut(address tokenIn, address tokenOut, uint256 amountIn) view returns (uint256)']);
const assets: ChainMockAsset[] = [{ address: reg.tokens.usdg.address, symbol: reg.tokens.usdg.symbol ?? 'mUSDG', decimals: 6, kind: 'stablecoin', priceUsd6: 1_000_000n }];
for (const t of reg.tokens.stock ?? []) {
  // Mock price = venue output for one whole token (USDG base units == USD 6 decimals for the mock).
  const price = await client.readContract({ address: reg.mockSwap.venue, abi, functionName: 'quoteOut', args: [t.address, reg.tokens.usdg.address, 10n ** BigInt(t.decimals)] });
  assets.push({ address: t.address, symbol: t.symbol ?? 'mTOKEN', decimals: t.decimals, kind: 'stock_token', priceUsd6: price });
}
const pool = createPool({ url, sslMode: (process.env.DATABASE_SSL_MODE as SslMode | undefined) ?? 'verify-full', caPath: process.env.DATABASE_SSL_CA_PATH ? resolveFromRepoRoot(process.env.DATABASE_SSL_CA_PATH) : undefined, max: 1, applicationName: 'equip-seed-chain' });
try {
  const n = await seedChainMockAssets(pool, process.env.APP_ENV ?? '', reg.chainId, assets);
  process.stdout.write(`Seeded ${n} mock assets for chain ${reg.chainId}.\n`);
} catch (e) {
  process.stderr.write(`Seeding failed: ${e instanceof Error ? e.message : 'unknown error'}\n`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
