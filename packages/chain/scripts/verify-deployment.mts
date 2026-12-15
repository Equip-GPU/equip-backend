/**
 * Read-only post-deployment verifier (Phase 4 gap G6, P4-07, ADR-81).
 *
 * Compares every deployed address with the local Foundry build it should come from (implementations with
 * their own artifact and the `__self` immutable equal to their address; proxies with ERC1967Proxy;
 * ProviderRegistry and TimelockController with their artifacts) and checks configuration: chain, EIP-1967
 * implementation and admin slots, disabled initializers on implementations, wiring, USDG decimals,
 * interface version, EIP-712 domain, timelock delay and role topology, every role holder, and that the
 * deployer, governance-only keys and hot keys hold nothing they should not. Fails on any unexplained
 * mismatch.
 *
 * Usage:
 *   node --import tsx packages/chain/scripts/verify-deployment.mts --manifest contracts/deployments/<file>.json \
 *     --rpc <url> --deployer 0x... [--artifacts <foundry out dir>] [--out docs/evidence/phase-4/<file>.json]
 * eth_getCode / eth_getStorageAt / eth_call only. RPC URLs are never printed.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, getAddress, http, parseAbi, type Address, type Hex } from 'viem';
import { ABI_ARTIFACT_SHA256, ABI_VERSION, gpuEscrowAbi, payRouterAbi, providerRegistryAbi, timelockControllerAbi } from '../src/abi/index.ts';
import { compareRuntime, type RuntimeArtifact } from '../src/bytecode.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const arg = (n: string) => {
  const i = process.argv.indexOf(`--${n}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const manifestPath = arg('manifest');
const rpc = arg('rpc');
const deployerArg = arg('deployer');
if (!manifestPath || !rpc || !deployerArg) {
  process.stderr.write('Usage: --manifest <contracts/deployments/*.json> --rpc <url> --deployer <0x...> [--out <path>]\n');
  process.exit(2);
}
const m = JSON.parse(readFileSync(resolve(root, manifestPath), 'utf8')) as Record<string, string | number | boolean>;
const A = (k: string): Address => getAddress(String(m[k]));
const deployer = getAddress(deployerArg);
const client = createPublicClient({ transport: http(rpc, { timeout: 20_000, retryCount: 2 }) });

const SLOT_IMPL = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
const SLOT_ADMIN = '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103';
// OpenZeppelin 5 Initializable (ERC-7201 "openzeppelin.storage.Initializable"): uint64 _initialized in the low bytes.
const SLOT_INITIALIZABLE = '0xf0c57e16840df040f15088dc2f81fe391c3923bec73e23a9662efc9c229c6a00';
const UINT64_MAX = (1n << 64n) - 1n;

// --artifacts <dir>: compare with another build (for example the source of an already deployed version).
const artifactsDir = resolve(root, arg('artifacts') ?? 'contracts/out');
function artifact(file: string, name: string): RuntimeArtifact {
  const a = JSON.parse(readFileSync(resolve(artifactsDir, `${file}/${name}.json`), 'utf8')) as { deployedBytecode: RuntimeArtifact };
  return a.deployedBytecode;
}

const checks: Array<{ check: string; ok: boolean; detail?: string }> = [];
const check = (name: string, ok: boolean, detail?: string) => {
  checks.push({ check: name, ok, ...(detail ? { detail } : {}) });
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` (${detail})` : ''}\n`);
};
const slotAddr = async (a: Address, slot: Hex) => getAddress(`0x${((await client.getStorageAt({ address: a, slot })) ?? '0x').slice(-40).padStart(40, '0')}`);
const zero = '0x0000000000000000000000000000000000000000';

const main = async () => {
  const chainId = await client.getChainId();
  check('rpc chain id matches manifest', chainId === Number(m.chainId), `${chainId}`);
  check('manifest is not a mock deployment on mainnet', !(chainId === 4663 && m.mockAssets === true));

  const code = async (a: Address) => (await client.getCode({ address: a })) ?? '0x';
  const cmp = async (label: string, addr: Address, art: RuntimeArtifact, imm: Record<string, Hex> = {}) => {
    const r = compareRuntime(await code(addr), art, imm);
    check(`${label} runtime equals build`, r.match, r.match ? `masked ${r.maskedRanges} immutable range(s), ${r.onchainBytes} bytes` : r.reason);
    return r;
  };
  const escrowArt = artifact('GpuEscrow.sol', 'GpuEscrow');
  const routerArt = artifact('PayRouter.sol', 'PayRouter');
  const selfId = (art: RuntimeArtifact) => Object.keys(art.immutableReferences ?? {})[0];
  const escrowImpl = A('GpuEscrowImplementation');
  const routerImpl = A('PayRouterImplementation');
  const escrowSelf = selfId(escrowArt);
  const routerSelf = selfId(routerArt);
  const results = {
    escrowImpl: await cmp('GpuEscrow implementation', escrowImpl, escrowArt, escrowSelf ? { [escrowSelf]: escrowImpl } : {}),
    routerImpl: await cmp('PayRouter implementation', routerImpl, routerArt, routerSelf ? { [routerSelf]: routerImpl } : {}),
    escrowProxy: await cmp('GpuEscrow proxy (ERC1967Proxy)', A('GpuEscrow'), artifact('ERC1967Proxy.sol', 'ERC1967Proxy')),
    routerProxy: await cmp('PayRouter proxy (ERC1967Proxy)', A('PayRouter'), artifact('ERC1967Proxy.sol', 'ERC1967Proxy')),
    registry: await cmp('ProviderRegistry', A('ProviderRegistry'), artifact('ProviderRegistry.sol', 'ProviderRegistry')),
    timelock: await cmp('TimelockController', A('timelock'), artifact('TimelockController.sol', 'TimelockController')),
  };

  const escrow = A('GpuEscrow');
  const router = A('PayRouter');
  const registry = A('ProviderRegistry');
  const timelock = A('timelock');
  check('GpuEscrow implementation slot', (await slotAddr(escrow, SLOT_IMPL)) === escrowImpl);
  check('PayRouter implementation slot', (await slotAddr(router, SLOT_IMPL)) === routerImpl);
  check('proxies have no ERC-1967 admin (UUPS)', (await slotAddr(escrow, SLOT_ADMIN)) === zero && (await slotAddr(router, SLOT_ADMIN)) === zero);
  for (const [label, impl] of [['GpuEscrow', escrowImpl], ['PayRouter', routerImpl]] as const) {
    const v = BigInt((await client.getStorageAt({ address: impl, slot: SLOT_INITIALIZABLE })) ?? '0x0') & UINT64_MAX;
    check(`${label} implementation initializers disabled`, v === UINT64_MAX);
  }

  const r = <T,>(address: Address, abi: unknown, functionName: string, args: unknown[] = []) =>
    client.readContract({ address, abi: abi as typeof gpuEscrowAbi, functionName: functionName as 'usdg', args: args as [] }) as Promise<T>;
  check('escrow interface version', (await r<string>(escrow, gpuEscrowAbi, 'INTERFACE_VERSION')) === ABI_VERSION);
  check('escrow usdg wiring', getAddress(await r<string>(escrow, gpuEscrowAbi, 'usdg')) === A('USDG'));
  check('escrow registry wiring', getAddress(await r<string>(escrow, gpuEscrowAbi, 'registry')) === registry);
  check('escrow treasury', getAddress(await r<string>(escrow, gpuEscrowAbi, 'treasury')) === A('treasury'));
  check('router wiring', getAddress(await r<string>(router, payRouterAbi, 'escrow')) === escrow && getAddress(await r<string>(router, payRouterAbi, 'usdg')) === A('USDG'));
  const erc20 = parseAbi(['function decimals() view returns (uint8)']);
  check('USDG decimals == 6', (await client.readContract({ address: A('USDG'), abi: erc20, functionName: 'decimals' })) === 6);
  const domain = await r<readonly [Hex, string, string, bigint, Address]>(escrow, gpuEscrowAbi, 'eip712Domain');
  check('EIP-712 domain', domain[1] === 'EQUIP GpuEscrow' && domain[2] === '1' && Number(domain[3]) === chainId && getAddress(domain[4]) === escrow);
  const params = await r<Record<string, unknown>>(escrow, gpuEscrowAbi, 'params');

  const has = (c: Address, abi: unknown, role: Hex, who: Address) => r<boolean>(c, abi, 'hasRole', [role, who]);
  const roleId = (c: Address, abi: unknown, name: string) => r<Hex>(c, abi, name);
  const ZERO_ROLE = `0x${'00'.repeat(32)}` as Hex;
  const er = {
    admin: ZERO_ROLE,
    pauser: await roleId(escrow, gpuEscrowAbi, 'PAUSER_ROLE'),
    unpauser: await roleId(escrow, gpuEscrowAbi, 'UNPAUSER_ROLE'),
    provisioner: await roleId(escrow, gpuEscrowAbi, 'PROVISIONER_ROLE'),
    permit: await roleId(escrow, gpuEscrowAbi, 'PERMIT_SIGNER_ROLE'),
    payment: await roleId(escrow, gpuEscrowAbi, 'PAYMENT_SOURCE_ROLE'),
    resolver: await roleId(escrow, gpuEscrowAbi, 'DISPUTE_RESOLVER_ROLE'),
  };
  check('escrow admin = timelock', await has(escrow, gpuEscrowAbi, er.admin, timelock));
  check('escrow pauser = pauser Safe', await has(escrow, gpuEscrowAbi, er.pauser, A('pauser')));
  check('escrow unpauser = manifest unpauser', await has(escrow, gpuEscrowAbi, er.unpauser, A('unpauser')));
  check('escrow provisioner', await has(escrow, gpuEscrowAbi, er.provisioner, A('provisioner')));
  check('escrow permit signer', await has(escrow, gpuEscrowAbi, er.permit, A('admissionSigner')));
  check('escrow payment source = router', await has(escrow, gpuEscrowAbi, er.payment, router));
  check('escrow dispute resolver', await has(escrow, gpuEscrowAbi, er.resolver, A('disputeResolver')));
  check('admission signer is not provisioner', !(await has(escrow, gpuEscrowAbi, er.provisioner, A('admissionSigner'))) && !(await has(escrow, gpuEscrowAbi, er.permit, A('provisioner'))));
  for (const [name, role] of Object.entries(er)) check(`deployer has no escrow ${name} role`, !(await has(escrow, gpuEscrowAbi, role, deployer)));
  check('router admin = timelock', await has(router, payRouterAbi, ZERO_ROLE, timelock));
  check('deployer has no router role', !(await has(router, payRouterAbi, ZERO_ROLE, deployer)) && !(await has(router, payRouterAbi, await roleId(router, payRouterAbi, 'PAUSER_ROLE'), deployer)));
  const catalogRole = await roleId(registry, providerRegistryAbi, 'CATALOG_ROLE');
  check('registry admin = timelock', await has(registry, providerRegistryAbi, ZERO_ROLE, timelock));
  check('registry catalog = operations Safe', await has(registry, providerRegistryAbi, catalogRole, A('catalog')));
  check('deployer has no registry role', !(await has(registry, providerRegistryAbi, ZERO_ROLE, deployer)) && !(await has(registry, providerRegistryAbi, catalogRole, deployer)));

  const tl = (n: string) => roleId(timelock, timelockControllerAbi, n);
  const delay = await r<bigint>(timelock, timelockControllerAbi, 'getMinDelay');
  check('timelock delay equals manifest', delay === BigInt(m.timelockDelay as number), `${delay} s`);
  if (chainId === 4663) check('timelock delay >= 48 h on mainnet', delay >= 172_800n);
  const gov = A('governance');
  check('timelock proposer/executor/canceller = governance', (await has(timelock, timelockControllerAbi, await tl('PROPOSER_ROLE'), gov)) && (await has(timelock, timelockControllerAbi, await tl('EXECUTOR_ROLE'), gov)) && (await has(timelock, timelockControllerAbi, await tl('CANCELLER_ROLE'), gov)));
  check('timelock self-administered (no external admin)', (await has(timelock, timelockControllerAbi, ZERO_ROLE, timelock)) && !(await has(timelock, timelockControllerAbi, ZERO_ROLE, deployer)) && !(await has(timelock, timelockControllerAbi, ZERO_ROLE, gov)));
  check('deployer has no timelock role', !(await has(timelock, timelockControllerAbi, await tl('PROPOSER_ROLE'), deployer)) && !(await has(timelock, timelockControllerAbi, await tl('EXECUTOR_ROLE'), deployer)) && !(await has(timelock, timelockControllerAbi, await tl('CANCELLER_ROLE'), deployer)));

  const ok = checks.every((c) => c.ok);
  const out = arg('out');
  if (out) {
    const evidence = {
      generatedAt: new Date().toISOString(), method: 'read-only JSON-RPC; build comparison against contracts/out', chainId, manifest: manifestPath, label: m.label,
      abiVersion: ABI_VERSION, abiSha256: ABI_ARTIFACT_SHA256, deployer, ok, checks,
      bytecode: Object.fromEntries(Object.entries(results).map(([k, v]) => [k, { match: v.match, reason: v.reason ?? null, bytes: v.onchainBytes, maskedHash: v.maskedOnchainHash, maskedRanges: v.maskedRanges }])),
      params: JSON.parse(JSON.stringify(params, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))),
    };
    mkdirSync(dirname(resolve(root, out)), { recursive: true });
    writeFileSync(resolve(root, out), `${JSON.stringify(evidence, null, 2)}\n`);
  }
  process.stdout.write(`\n${ok ? 'VERIFIED' : 'FAILED'}: ${checks.filter((c) => c.ok).length}/${checks.length} checks\n`);
  process.exit(ok ? 0 : 1);
};
main().catch((e: unknown) => {
  process.stderr.write(`verify-deployment failed: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
