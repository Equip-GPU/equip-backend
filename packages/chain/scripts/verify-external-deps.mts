/**
 * Read-only external dependency verification for Robinhood Chain mainnet 4663 (Phase 4, 4.12;
 * gaps G3/G4; DEP-02, DEP-03, DEP-04, DEP-10, DEP-21). Pins one block and records, at that block:
 *   - USDG and ANT: code size/hash, EIP-1967 implementation/admin/beacon slots, implementation codehash,
 *     name/symbol/decimals/paused where exposed;
 *   - 0x AllowanceHolder and the canonical Safe v1.4.1 contracts: code size/hash;
 *   - Chainlink USDG/USD and ETH/USD: decimals, description, latest answer and age;
 * and, when REFERENCE_RPC_URL (default: a public Ethereum mainnet RPC) is reachable, compares the codehash
 * of the chain-independent contracts (Safe, AllowanceHolder) with the reference chain.
 *
 * Usage: node --import tsx packages/chain/scripts/verify-external-deps.mts [--out <path>]
 * eth_call/eth_getCode/eth_getStorageAt only. No signing, no transactions, no API keys.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, http, keccak256, parseAbi, type Address, type Hex, type PublicClient } from 'viem';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const outArg = process.argv.indexOf('--out');
const out = outArg >= 0 ? resolve(process.argv[outArg + 1]!) : resolve(root, 'docs/evidence/phase-4/external-deps-4663.json');
const MAINNET_RPC = process.env.MAINNET_VERIFY_RPC_URL ?? 'https://rpc.mainnet.chain.robinhood.com';
const REFERENCE_RPC = process.env.REFERENCE_RPC_URL ?? 'https://ethereum-rpc.publicnode.com';

const SLOT = {
  implementation: '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc',
  admin: '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103',
  beacon: '0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50',
} as const;

/** Documented addresses (sources recorded per entry). Nothing here is invented: each has a source. */
const TOKENS: Array<{ id: string; label: string; address: Address; source: string }> = [
  { id: 'DEP-02', label: 'USDG', address: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168', source: 'Robinhood Chain docs / Paxos (Phase 3 chain-verification.json); Paxos cross-check pending' },
  { id: 'DEP-03', label: 'ANT', address: '0xbbB6c29bCc3a1028A2B54310DF73F4F7A3bcB373', source: 'developer brief (third-party sourced); official Robinhood registry confirmation pending' },
];
const CANONICAL: Array<{ id: string; label: string; address: Address; source: string }> = [
  { id: 'DEP-04', label: '0x AllowanceHolder (Cancun)', address: '0x0000000000001fF3684f28c67538d4D072C22734', source: '0x docs (Cancun chains)' },
  { id: 'DEP-21', label: 'Safe v1.4.1 SafeL2 singleton', address: '0x29fcB43b46531BcA003ddC8FCB67FFE91900C762', source: 'safe-global/safe-deployments v1.4.1 canonical' },
  { id: 'DEP-21', label: 'Safe v1.4.1 Safe (L1) singleton', address: '0x41675C099F32341bf84BFc5382aF534df5C7461a', source: 'safe-global/safe-deployments v1.4.1 canonical' },
  { id: 'DEP-21', label: 'Safe v1.4.1 SafeProxyFactory', address: '0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67', source: 'safe-global/safe-deployments v1.4.1 canonical' },
  { id: 'DEP-21', label: 'Safe v1.4.1 CompatibilityFallbackHandler', address: '0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99', source: 'safe-global/safe-deployments v1.4.1 canonical' },
  { id: 'DEP-21', label: 'Safe v1.4.1 MultiSendCallOnly', address: '0x9641d764fc13c8B624c04430C7356C1C7C8102e2', source: 'safe-global/safe-deployments v1.4.1 canonical' },
];
const FEEDS: Array<{ pair: string; proxy: Address; heartbeatSeconds: number }> = [
  { pair: 'USDG / USD', proxy: '0x61B7e5650328764B076A108EFF5fa7282a1B9aD2', heartbeatSeconds: 86_400 },
  { pair: 'ETH / USD', proxy: '0x78F3556b67E17Df817D51Ef5a990cDaF09E8d3A9', heartbeatSeconds: 86_400 },
];

const erc20 = parseAbi([
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function totalSupply() view returns (uint256)',
  'function paused() view returns (bool)',
]);
const feedAbi = parseAbi([
  'function decimals() view returns (uint8)',
  'function description() view returns (string)',
  'function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)',
]);
const safeAbi = parseAbi(['function VERSION() view returns (string)']);

const slotAddr = (v: Hex | undefined): Address | null => {
  if (!v || BigInt(v) === 0n) return null;
  return `0x${v.slice(-40)}` as Address;
};

async function codeInfo(c: PublicClient, address: Address, blockNumber?: bigint) {
  const code = await c.getCode({ address, blockNumber });
  return code && code !== '0x' ? { codeBytes: (code.length - 2) / 2, codehash: keccak256(code), delegated7702: code.startsWith('0xef0100') } : { codeBytes: 0, codehash: null, delegated7702: false };
}

async function tryRead<T>(fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch {
    return null;
  }
}

const main = async () => {
  const c = createPublicClient({ transport: http(MAINNET_RPC, { timeout: 20_000, retryCount: 2 }) }) as PublicClient;
  const chainId = await c.getChainId();
  if (chainId !== 4663) throw new Error(`Expected chain 4663, got ${chainId}`);
  // The public RPC is not an archive node: state older than a few minutes is pruned ("historical state
  // not available"), so the latest block is pinned and read immediately (recorded in the evidence).
  const block = await c.getBlock({ blockTag: 'latest' });
  const bn = block.number!;

  const tokens = [];
  for (const t of TOKENS) {
    const ci = await codeInfo(c, t.address, bn);
    const slots = {
      implementation: slotAddr(await c.getStorageAt({ address: t.address, slot: SLOT.implementation, blockNumber: bn })),
      admin: slotAddr(await c.getStorageAt({ address: t.address, slot: SLOT.admin, blockNumber: bn })),
      beacon: slotAddr(await c.getStorageAt({ address: t.address, slot: SLOT.beacon, blockNumber: bn })),
    };
    const impl = slots.implementation ? await codeInfo(c, slots.implementation, bn) : null;
    const read = <T,>(functionName: 'name' | 'symbol' | 'decimals' | 'totalSupply' | 'paused') =>
      tryRead(() => c.readContract({ address: t.address, abi: erc20, functionName, blockNumber: bn }) as Promise<T>);
    tokens.push({
      ...t, ...ci, proxySlots: slots, implementationCode: impl,
      name: await read<string>('name'), symbol: await read<string>('symbol'), decimals: await read<number>('decimals'),
      totalSupply: (await read<bigint>('totalSupply'))?.toString() ?? null, paused: await read<boolean>('paused'),
    });
  }

  let ref: PublicClient | null = null;
  let refChainId: number | null = null;
  try {
    ref = createPublicClient({ transport: http(REFERENCE_RPC, { timeout: 15_000, retryCount: 1 }) }) as PublicClient;
    refChainId = await ref.getChainId();
  } catch {
    ref = null;
  }
  const canonical = [];
  for (const x of CANONICAL) {
    const ci = await codeInfo(c, x.address, bn);
    const reference = ref ? await tryRead(() => codeInfo(ref!, x.address)) : null;
    const version = x.label.includes('singleton') ? await tryRead(() => c.readContract({ address: x.address, abi: safeAbi, functionName: 'VERSION', blockNumber: bn })) : null;
    canonical.push({
      ...x, ...ci, version,
      reference: reference ? { chainId: refChainId, codehash: reference.codehash, codeBytes: reference.codeBytes } : null,
      codehashMatchesReference: reference?.codehash ? reference.codehash === ci.codehash : null,
    });
  }

  const feeds = [];
  for (const f of FEEDS) {
    const decimals = await tryRead(() => c.readContract({ address: f.proxy, abi: feedAbi, functionName: 'decimals', blockNumber: bn }));
    const description = await tryRead(() => c.readContract({ address: f.proxy, abi: feedAbi, functionName: 'description', blockNumber: bn }));
    const round = await tryRead(() => c.readContract({ address: f.proxy, abi: feedAbi, functionName: 'latestRoundData', blockNumber: bn }));
    const updatedAt = round ? Number(round[3]) : null;
    const ageSeconds = updatedAt !== null ? Number(block.timestamp) - updatedAt : null;
    feeds.push({
      ...f, decimals, description, answer: round ? round[1].toString() : null, updatedAt, ageSecondsAtBlock: ageSeconds,
      positive: round ? round[1] > 0n : null, freshWithinHeartbeat: ageSeconds !== null ? ageSeconds <= f.heartbeatSeconds : null,
    });
  }

  const result = {
    generatedAt: new Date().toISOString(),
    method: 'read-only JSON-RPC at a pinned latest block (public RPC is not archive) (eth_getCode, eth_getStorageAt, eth_call); no signing, no transactions',
    chainId, rpc: new URL(MAINNET_RPC).host, pinnedBlock: { number: bn.toString(), hash: block.hash, timestamp: block.timestamp.toString() },
    referenceChain: ref ? { chainId: refChainId, rpc: new URL(REFERENCE_RPC).host } : { unavailable: true },
    tokens, canonical, feeds,
    notes: [
      'A proxy token is not rejected for being a proxy; the implementation codehash and admin are recorded so an unexpected upgrade can be detected (G4).',
      'Codehash equality with the reference chain shows identical bytecode, not that the address is the canonical deployment on 4663; safe-deployments lists the canonical addresses.',
      'No ANT price feed and no L2 sequencer uptime feed exist on 4663 (Phase 3 oracle-feeds-4663.json).',
    ],
  };
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
  process.stdout.write(`external deps @ block ${bn}: tokens ${tokens.length}, canonical ${canonical.length} (reference ${ref ? 'ok' : 'unavailable'}), feeds ${feeds.length} -> ${out}\n`);
};

main().catch((e: unknown) => {
  process.stderr.write(`verify-external-deps failed: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
