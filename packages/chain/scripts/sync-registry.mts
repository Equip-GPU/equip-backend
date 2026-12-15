/**
 * Builds the backend contract registry (packages/chain/deployments/<chainId>*.json) from a Foundry
 * deployment manifest and its broadcast receipts, after verifying the deployment on-chain (read-only):
 * chain ID, bytecode presence, EIP-1967 implementation slots, interface version, USDG wiring and decimals,
 * router wiring and EIP-712 domain. Contracts are marked `verified: true` only when every check passes.
 * Explorer source verification is recorded separately (`sourceVerified`, default false).
 *
 * Usage:
 *   pnpm chain:registry -- --chain 31337 --rpc http://127.0.0.1:8545 --script DeployLocal
 *   pnpm chain:registry -- --chain 46630 --rpc "$RPC_URL_PRIMARY" --script DeployTestnet
 *   # Phase 4 (gap G9): mainnet pathway in a sandbox, for a local fork rehearsal. Never touches the live
 *   # registry: writes packages/chain/deployments/4663.sandbox.json and phase-4 evidence only.
 *   pnpm chain:registry -- --chain 4663 --sandbox --rpc http://127.0.0.1:8547 --script DeployMainnet \
 *     --manifest contracts/deployments/4663.fork-rehearsal.json --broadcast-file <run-latest.json>
 * Writing the real 4663 registry (packages/chain/deployments/4663.json) is reserved for after an approved
 * human mainnet deployment (RG-06) and needs --mainnet-release; it refuses simulation/rehearsal manifests.
 * No secrets are read or written. RPC URLs are never printed.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, getAddress, http, toFunctionSelector, type Hex } from 'viem';
import { ABI_VERSION, ABI_ARTIFACT_SHA256, gpuEscrowAbi, mockErc20Abi, payRouterAbi } from '../src/abi/index.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const chainId = Number(arg('chain'));
const rpc = arg('rpc');
const script = arg('script') ?? (chainId === 31337 ? 'DeployLocal' : chainId === 4663 ? 'DeployMainnet' : 'DeployTestnet');
const sandbox = process.argv.includes('--sandbox');
const mainnetRelease = process.argv.includes('--mainnet-release');
if (!chainId || !rpc) {
  process.stderr.write('Usage: --chain <id> --rpc <url> [--script DeployLocal|DeployTestnet|DeployMainnet] [--sandbox] [--manifest <path>] [--broadcast-file <path>]\n');
  process.exit(2);
}
if (chainId === 4663 && sandbox === mainnetRelease) {
  process.stderr.write('Chain 4663 needs exactly one of --sandbox (fork rehearsal) or --mainnet-release (after an approved human deployment).\n');
  process.exit(2);
}
if (sandbox && chainId !== 4663) {
  process.stderr.write('--sandbox is only meaningful for chain 4663.\n');
  process.exit(2);
}

interface Manifest {
  chainId: number; label: string; interfaceVersion: string; mockAssets: boolean; governanceIsContract: boolean; timelock: string; timelockDelay: number;
  governance: string; pauser: string; provisioner: string; admissionSigner: string; treasury: string;
  ProviderRegistry: string; GpuEscrow: string; GpuEscrowImplementation: string; PayRouter: string; PayRouterImplementation: string;
  USDG: string; MockANT: string; MockSwapRouter: string;
}
interface BroadcastTx { hash: Hex; contractAddress: string | null; transactionType: string; contractName: string | null }
interface BroadcastReceipt { transactionHash: Hex; blockNumber: Hex; contractAddress: string | null; status: Hex }

const manifestPath = arg('manifest') ?? `contracts/deployments/${chainId}.json`;
const broadcastPath = arg('broadcast-file') ?? `contracts/broadcast/${script}.s.sol/${chainId}/run-latest.json`;
const manifest = JSON.parse(readFileSync(resolve(root, manifestPath), 'utf8')) as Manifest;
const broadcast = JSON.parse(readFileSync(resolve(root, broadcastPath), 'utf8')) as { transactions: BroadcastTx[]; receipts: BroadcastReceipt[] };
if (manifest.chainId !== chainId) throw new Error('Manifest chain ID mismatch');
if (chainId === 4663) {
  if (manifest.mockAssets) throw new Error('Refusing: a 4663 manifest with mock assets');
  const rehearsalLike = /REHEARSAL|SIMULATION|DRY RUN/i.test(manifest.label);
  if (mainnetRelease && rehearsalLike) throw new Error('Refusing: --mainnet-release with a simulation or rehearsal manifest');
  if (sandbox && !rehearsalLike) throw new Error('Refusing: --sandbox expects a fork-rehearsal manifest');
}

const client = createPublicClient({ transport: http(rpc, { timeout: 20_000, retryCount: 2 }) });
const IMPL_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';

function creation(address: string): { txHash: Hex; block: number } {
  const a = address.toLowerCase();
  const tx = broadcast.transactions.find((t) => t.contractAddress?.toLowerCase() === a && t.transactionType === 'CREATE');
  if (!tx) throw new Error(`No CREATE transaction found for ${address}`);
  const rc = broadcast.receipts.find((r) => r.transactionHash === tx.hash);
  if (!rc || BigInt(rc.status) !== 1n) throw new Error(`Missing or failed receipt for ${address}`);
  return { txHash: tx.hash, block: Number(BigInt(rc.blockNumber)) };
}

const checks: Array<{ check: string; ok: boolean }> = [];
const check = (name: string, ok: boolean) => {
  checks.push({ check: name, ok });
  if (!ok) process.stderr.write(`FAILED: ${name}\n`);
};

const rpcChain = await client.getChainId();
check('rpc chain id matches', rpcChain === chainId);
for (const key of ['ProviderRegistry', 'GpuEscrow', 'GpuEscrowImplementation', 'PayRouter', 'PayRouterImplementation', 'USDG', 'timelock'] as const) {
  const code = await client.getCode({ address: getAddress(manifest[key]) });
  check(`${key} has code`, !!code && code !== '0x');
}
const implOf = async (proxy: string) => getAddress(`0x${((await client.getStorageAt({ address: getAddress(proxy), slot: IMPL_SLOT })) ?? '0x').slice(-40)}`);
check('GpuEscrow implementation slot', (await implOf(manifest.GpuEscrow)) === getAddress(manifest.GpuEscrowImplementation));
check('PayRouter implementation slot', (await implOf(manifest.PayRouter)) === getAddress(manifest.PayRouterImplementation));
const escrow = getAddress(manifest.GpuEscrow);
check('escrow interface version', (await client.readContract({ address: escrow, abi: gpuEscrowAbi, functionName: 'INTERFACE_VERSION' })) === ABI_VERSION);
check('escrow usdg wiring', getAddress(await client.readContract({ address: escrow, abi: gpuEscrowAbi, functionName: 'usdg' })) === getAddress(manifest.USDG));
check('escrow registry wiring', getAddress(await client.readContract({ address: escrow, abi: gpuEscrowAbi, functionName: 'registry' })) === getAddress(manifest.ProviderRegistry));
check('usdg decimals == 6', (await client.readContract({ address: getAddress(manifest.USDG), abi: mockErc20Abi, functionName: 'decimals' })) === 6);
check('router escrow wiring', getAddress(await client.readContract({ address: getAddress(manifest.PayRouter), abi: payRouterAbi, functionName: 'escrow' })) === escrow);
const domain = await client.readContract({ address: escrow, abi: gpuEscrowAbi, functionName: 'eip712Domain' });
check('eip712 domain', domain[1] === 'EQUIP GpuEscrow' && domain[2] === '1' && Number(domain[3]) === chainId && getAddress(domain[4]) === escrow);
const role = (r: 'PROVISIONER_ROLE' | 'PERMIT_SIGNER_ROLE' | 'DEFAULT_ADMIN_ROLE') => client.readContract({ address: escrow, abi: gpuEscrowAbi, functionName: r });
check('provisioner role', await client.readContract({ address: escrow, abi: gpuEscrowAbi, functionName: 'hasRole', args: [await role('PROVISIONER_ROLE'), getAddress(manifest.provisioner)] }));
check('permit signer role', await client.readContract({ address: escrow, abi: gpuEscrowAbi, functionName: 'hasRole', args: [await role('PERMIT_SIGNER_ROLE'), getAddress(manifest.admissionSigner)] }));
check('timelock is escrow admin', await client.readContract({ address: escrow, abi: gpuEscrowAbi, functionName: 'hasRole', args: [await role('DEFAULT_ADMIN_ROLE'), getAddress(manifest.timelock)] }));
let isTestUsdg = false;
try {
  isTestUsdg = await client.readContract({ address: getAddress(manifest.USDG), abi: mockErc20Abi, functionName: 'IS_TEST_TOKEN' });
} catch {
  isTestUsdg = false;
}
check('mock flag consistent with manifest', isTestUsdg === manifest.mockAssets);

// 0x AllowanceHolder (mainnet only): listed as verified only while PayRouter has it enabled on-chain (set through the
// timelock; docs/evidence/phase-4/governance/payrouter-stock-allowlist/). Without it the 0x adapter returns SWAP_UNAVAILABLE.
const ALLOWANCE_HOLDER = getAddress('0x0000000000001fF3684f28c67538d4D072C22734');
// viem returns the SwapTarget struct as an object ({ spender, selector, enabled }), not a tuple; reading index 2 always
// gave undefined and silently dropped the `swap` block.
const swapTargetOf = (r: unknown): boolean => (Array.isArray(r) ? r[2] === true : (r as { enabled?: boolean }).enabled === true);
const swapEnabled = manifest.mockAssets ? false
  : swapTargetOf(await client.readContract({ address: getAddress(manifest.PayRouter), abi: payRouterAbi, functionName: 'swapTarget', args: [ALLOWANCE_HOLDER] }));
// Live stock tokens: the pinned price-feed list for this chain, kept only when the PayRouter allowlists the token
// on-chain. Wallet GPI and token balances read this list (apps/api/src/main.ts).
const feedFile = resolve(root, `packages/chain/feeds/${chainId}.json`);
const liveStock: Array<{ address: string; decimals: number; symbol: string }> = [];
if (!manifest.mockAssets && existsSync(feedFile)) {
  const feeds = (JSON.parse(readFileSync(feedFile, 'utf8')) as { feeds: Array<{ token?: string; pair?: string }> }).feeds;
  for (const f of feeds) {
    if (!f.token || !f.pair) continue;
    const allowed = await client.readContract({ address: getAddress(manifest.PayRouter), abi: payRouterAbi, functionName: 'isTokenAllowed', args: [getAddress(f.token)] });
    if (!allowed) continue;
    const token = getAddress(f.token);
    const [symbol, decimals] = await Promise.all([
      client.readContract({ address: token, abi: mockErc20Abi, functionName: 'symbol' }) as Promise<string>,
      client.readContract({ address: token, abi: mockErc20Abi, functionName: 'decimals' }) as Promise<number>,
    ]);
    liveStock.push({ address: f.token.toLowerCase(), decimals: Number(decimals), symbol });
  }
}

const ok = checks.every((c) => c.ok);
const entry = (address: string, impl?: string) => {
  const created = creation(address);
  return { address: address.toLowerCase(), deployedBlock: created.block, abiVersion: ABI_VERSION, verified: ok, deployTxHash: created.txHash, sourceVerified: false, ...(impl ? { implementation: impl.toLowerCase() } : {}) };
};
const swapSelector = toFunctionSelector('swap(address,address,uint256,uint256,address,uint64)');
const registry = {
  chainId,
  simulated: false,
  note: `${manifest.label}. Generated by packages/chain/scripts/sync-registry.mts from broadcast receipts; on-chain checks ${ok ? 'passed' : 'FAILED'}. ABI sha256 ${ABI_ARTIFACT_SHA256.slice(0, 16)}.`,
  interfaceVersion: manifest.interfaceVersion,
  mockAssets: manifest.mockAssets,
  contracts: {
    GpuEscrow: entry(manifest.GpuEscrow, manifest.GpuEscrowImplementation),
    PayRouter: entry(manifest.PayRouter, manifest.PayRouterImplementation),
    ProviderRegistry: entry(manifest.ProviderRegistry),
  },
  ...(swapEnabled ? { swap: { allowanceHolder: ALLOWANCE_HOLDER, verified: ok } } : {}),
  ...(manifest.mockAssets ? { mockSwap: { venue: manifest.MockSwapRouter.toLowerCase(), selector: swapSelector } } : {}),
  tokens: {
    usdg: { address: manifest.USDG.toLowerCase(), decimals: 6, verified: ok, mock: manifest.mockAssets, symbol: manifest.mockAssets ? 'mUSDG' : 'USDG' },
    ...(manifest.mockAssets ? { stock: [{ address: manifest.MockANT.toLowerCase(), decimals: 18, verified: ok, mock: true, symbol: 'mANT' }] }
      : liveStock.length ? { stock: liveStock.map((t) => ({ ...t, verified: ok })) } : {}),
  },
  treasury: manifest.treasury.toLowerCase(),
  timelock: manifest.timelock.toLowerCase(),
};
const out = chainId === 31337 ? 'packages/chain/deployments/31337.anvil.json' : sandbox ? 'packages/chain/deployments/4663.sandbox.json' : `packages/chain/deployments/${chainId}.json`;
writeFileSync(resolve(root, out), `${JSON.stringify(registry, null, 2)}\n`);
const evidence = {
  generatedAt: new Date().toISOString(), chainId, script, label: manifest.label, interfaceVersion: manifest.interfaceVersion, abiSha256: ABI_ARTIFACT_SHA256,
  governanceIsContract: manifest.governanceIsContract, timelockDelay: manifest.timelockDelay, checks,
  transactions: broadcast.receipts.map((r) => ({ txHash: r.transactionHash, block: Number(BigInt(r.blockNumber)), status: BigInt(r.status) === 1n ? 'success' : 'reverted', contractAddress: r.contractAddress })),
};
// --evidence-dir keeps earlier phase evidence intact (for example a separate directory per release).
const evidenceDir = arg('evidence-dir') ?? (chainId === 4663 ? 'docs/evidence/phase-4' : 'docs/evidence/phase-3');
const evidenceFile = `${evidenceDir}/deployment-${chainId}${sandbox ? '.sandbox' : ''}.json`;
mkdirSync(resolve(root, evidenceDir), { recursive: true });
writeFileSync(resolve(root, evidenceFile), `${JSON.stringify(evidence, null, 2)}\n`);
process.stdout.write(`${ok ? 'OK' : 'FAILED'}: ${checks.filter((c) => c.ok).length}/${checks.length} checks. Registry: ${out}. Evidence: ${evidenceFile}\n`);
process.exit(ok ? 0 : 1);
