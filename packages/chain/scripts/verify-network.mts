/**
 * READ-ONLY network verification for Phase 3.1 / 3.15 (OQ-60, OQ-61, DEP-02/03/04/21). Uses only
 * eth_chainId, eth_getBlockByNumber, eth_gasPrice, eth_getCode and eth_call. No transaction is signed or
 * sent. Writes docs/evidence/phase-3/chain-verification.json. RPC URLs are not written to the evidence.
 *
 * Usage: pnpm chain:verify-network [-- --testnet-rpc <url> --mainnet-rpc <url>]
 * Defaults: the public Robinhood Chain RPCs listed in ARCHITECTURE.md §10.1 (rate-limited, read-only use).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, http, parseAbi, type PublicClient } from 'viem';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const NETWORKS = [
  { name: 'robinhood-testnet', expectedChainId: 46630, rpc: arg('testnet-rpc') ?? 'https://rpc.testnet.chain.robinhood.com' },
  { name: 'robinhood-mainnet', expectedChainId: 4663, rpc: arg('mainnet-rpc') ?? 'https://rpc.mainnet.chain.robinhood.com' },
];

// Creation code: TSTORE 0x2a at slot 0, TLOAD it, MSTORE, MCOPY 32 bytes to 0x20, RETURN 0x20..0x40 (uses PUSH0).
const CANCUN_PROBE = '0x602a5f5d5f5c5f5260205f60205e60206020f3';
const erc20 = parseAbi([
  'function name() view returns (string)', 'function symbol() view returns (string)', 'function decimals() view returns (uint8)',
  'function totalSupply() view returns (uint256)', 'function paused() view returns (bool)',
]);

/** Addresses from documentation or third-party sources; each is checked on-chain, never trusted blindly. */
const MAINNET_ADDRESSES = [
  { id: 'DEP-02', label: 'USDG (Paxos), documented address', address: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168', token: true },
  { id: 'DEP-03', label: 'ANT stock token (address from developer brief, third-party sourced)', address: '0xbbB6c29bCc3a1028A2B54310DF73F4F7A3bcB373', token: true },
  { id: 'DEP-04', label: '0x AllowanceHolder (documented for Cancun chains; 4663 not named by 0x)', address: '0x0000000000001fF3684f28c67538d4D072C22734', token: false },
  { id: 'DEP-21', label: 'Safe v1.4.1 SafeL2 singleton (canonical address per safe-deployments)', address: '0x29fcB43b46531BcA003ddC8FCB67FFE91900C762', token: false },
  { id: 'DEP-21', label: 'Safe v1.4.1 SafeProxyFactory (canonical address per safe-deployments)', address: '0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67', token: false },
] as const;
const TESTNET_ADDRESSES = MAINNET_ADDRESSES.filter((a) => a.id === 'DEP-21');

async function safe<T>(f: () => Promise<T>): Promise<T | { error: string }> {
  try { return await f(); } catch (e) { return { error: (e instanceof Error ? e.message : String(e)).split('\n')[0]!.slice(0, 160) }; }
}

async function checkAddress(c: PublicClient, a: (typeof MAINNET_ADDRESSES)[number]) {
  const code = await safe(() => c.getCode({ address: a.address }));
  const hasCode = typeof code === 'string' && code !== '0x';
  const out: Record<string, unknown> = { id: a.id, label: a.label, address: a.address, hasCode, codeBytes: typeof code === 'string' ? (code.length - 2) / 2 : null };
  if (a.token && hasCode) {
    for (const fn of ['name', 'symbol', 'decimals', 'totalSupply', 'paused'] as const) {
      const v = await safe(() => c.readContract({ address: a.address, abi: erc20, functionName: fn }));
      out[fn] = typeof v === 'bigint' ? v.toString() : v;
    }
  }
  return out;
}

const report: Record<string, unknown> = { generatedAt: new Date().toISOString(), method: 'read-only JSON-RPC (no signing, no transactions)', networks: [] as unknown[] };
for (const n of NETWORKS) {
  const c = createPublicClient({ transport: http(n.rpc, { timeout: 20_000, retryCount: 1 }) }) as PublicClient;
  const chainId = await safe(() => c.getChainId());
  const tags: Record<string, unknown> = {};
  for (const tag of ['latest', 'safe', 'finalized'] as const) {
    const b = await safe(() => c.getBlock({ blockTag: tag }));
    tags[tag] = 'error' in (b as object) ? b : { number: (b as { number: bigint }).number.toString(), timestamp: (b as { timestamp: bigint }).timestamp.toString() };
  }
  const gasPrice = await safe(() => c.getGasPrice());
  const probe = await safe(() => c.call({ data: CANCUN_PROBE }));
  const cancun = typeof probe === 'object' && probe && 'data' in probe ? probe.data === `0x${'2a'.padStart(64, '0')}` : false;
  const addresses = [];
  for (const a of n.expectedChainId === 4663 ? MAINNET_ADDRESSES : TESTNET_ADDRESSES) addresses.push(await checkAddress(c, a));
  (report.networks as unknown[]).push({
    name: n.name, expectedChainId: n.expectedChainId, chainId, chainIdMatches: chainId === n.expectedChainId, blockTags: tags,
    gasPriceWei: typeof gasPrice === 'bigint' ? gasPrice.toString() : gasPrice, cancunOpcodes: { push0_tstore_tload_mcopy: cancun }, addresses,
  });
}
mkdirSync(resolve(root, 'docs/evidence/phase-3'), { recursive: true });
writeFileSync(resolve(root, 'docs/evidence/phase-3/chain-verification.json'), `${JSON.stringify(report, null, 2)}\n`);
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
