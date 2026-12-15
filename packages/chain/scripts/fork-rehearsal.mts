/**
 * Mainnet fork rehearsal (Phase 4 gap G8, P4-09, ADR-81). LOCAL ONLY: everything runs against an Anvil
 * fork of Robinhood Chain mainnet 4663 bound to 127.0.0.1. Nothing is sent to the real chain; the remote
 * RPC is used read-only by Anvil to fetch state at the pinned block.
 *
 * Steps (each recorded in docs/evidence/phase-4/fork-rehearsal/summary.json):
 *   1. pin the latest block, start Anvil on loopback, plant the fork marker (DeployMainnet refuses a
 *      rehearsal without it), generate fresh disposable keys (never the public Anvil accounts);
 *   2. create governance 3-of-5, pauser 2-of-3 and operations 2-of-3 Safes through the canonical
 *      v1.4.1 factory on the fork;
 *   3. failure rehearsals: wrong MANIFEST_HASH, stale deployer nonce, rehearsal flag against the remote
 *      RPC (simulation only) - all must fail without sending anything;
 *   4. DeployMainnet broadcast to the fork from an encrypted scratch keystore (no --private-key);
 *   5. verify-deployment (G6) and sync-registry --sandbox (G9);
 *   6. operations Safe registers a provider and SKU; governance Safe schedules, waits 48 h and
 *      executes a timelocked setParams, and cancels a second operation; tool hashes are cross-checked
 *      with the Safe and the timelock on-chain;
 *   7. USDG checkout with the real USDG proxy (funded by impersonating an existing holder on the fork),
 *      confirmStart, buyer stop, release after the dispute window with fee/payout/refund deltas;
 *   8. pause by the pauser Safe, creation blocked, buyer exit while paused, unpause by governance.
 *
 * Usage: node --import tsx packages/chain/scripts/fork-rehearsal.mts
 * Requires Foundry (anvil, forge, cast) and a reachable public 4663 RPC (not archive: run promptly).
 */
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createPublicClient, createTestClient, createWalletClient, encodeFunctionData, getAddress, http, keccak256, parseAbi, parseAbiItem, toHex,
  type Address, type Hex,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount, sign, type PrivateKeyAccount } from 'viem/accounts';
import { gpuEscrowAbi, providerRegistryAbi, timelockControllerAbi } from '../src/abi/index.ts';
import { permitDomain, permitTypedData } from '../src/permit.ts';
import { packSafeSignatures, safeTx, safeTxHash, timelockOperationId, encodeTimelockSchedule, encodeTimelockExecute, encodeTimelockCancel, ZERO_BYTES32 } from '../src/governance.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const REMOTE = process.env.MAINNET_VERIFY_RPC_URL ?? 'https://rpc.mainnet.chain.robinhood.com';
const PORT = Number(process.env.FORK_REHEARSAL_PORT ?? 8547);
const LOCAL = `http://127.0.0.1:${PORT}`;
const scratch = resolve(root, '.fork-rehearsal');
const evidenceDir = resolve(root, 'docs/evidence/phase-4/fork-rehearsal');
const USDG = getAddress('0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168');
const SAFE_L2 = getAddress('0x29fcB43b46531BcA003ddC8FCB67FFE91900C762');
const SAFE_FACTORY = getAddress('0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67');
const SAFE_FALLBACK = getAddress('0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99');
const FORK_MARKER = getAddress(`0x${keccak256(toHex('equip.fork-rehearsal.marker')).slice(-40)}`);
const PATH = `${process.env.HOME}/.foundry/bin:${process.env.PATH}`;

const steps: Array<{ step: string; ok: boolean; detail?: unknown }> = [];
const json = (v: unknown) => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? x.toString() : x), 2);
const log = (step: string, ok: boolean, detail?: unknown) => {
  steps.push({ step, ok, ...(detail !== undefined ? { detail } : {}) });
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${step}${detail !== undefined ? ` ${json(detail).slice(0, 300)}` : ''}\n`);
  if (!ok) throw new Error(`rehearsal step failed: ${step}`);
};

const safeAbi = parseAbi([
  'function setup(address[] _owners, uint256 _threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)',
  'function nonce() view returns (uint256)',
  'function getOwners() view returns (address[])',
  'function getThreshold() view returns (uint256)',
  'function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 _nonce) view returns (bytes32)',
  'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool)',
]);
const factoryAbi = parseAbi(['function createProxyWithNonce(address _singleton, bytes initializer, uint256 saltNonce) returns (address proxy)']);
const erc20 = parseAbi(['function balanceOf(address) view returns (uint256)', 'function approve(address,uint256) returns (bool)', 'function transfer(address,uint256) returns (bool)']);

async function main(): Promise<void> {
  rmSync(scratch, { recursive: true, force: true });
  mkdirSync(resolve(scratch, 'keystore'), { recursive: true });
  mkdirSync(evidenceDir, { recursive: true });

  const remote = createPublicClient({ transport: http(REMOTE, { timeout: 20_000 }) });
  const remoteChain = await remote.getChainId();
  if (remoteChain !== 4663) throw new Error(`remote chain is ${remoteChain}, expected 4663`);
  const pinned = await remote.getBlockNumber();

  const anvil = spawn('anvil', ['--fork-url', REMOTE, '--fork-block-number', pinned.toString(), '--host', '127.0.0.1', '--port', String(PORT), '--silent', '--no-rate-limit'], { env: { ...process.env, PATH }, stdio: 'ignore' });
  const stop = () => { try { anvil.kill('SIGTERM'); } catch { /* already stopped */ } };
  process.on('exit', stop);
  try {
    const pub = createPublicClient({ transport: http(LOCAL, { timeout: 60_000 }) });
    for (let i = 0; i < 60; i++) {
      try { await pub.getChainId(); break; } catch { await new Promise((r) => setTimeout(r, 500)); }
    }
    const chainId = await pub.getChainId();
    log('anvil fork on loopback', chainId === 4663 && new URL(LOCAL).hostname === '127.0.0.1', { chainId, pinnedBlock: pinned, rpc: '127.0.0.1 (fork of public 4663 RPC)' });
    const test = createTestClient({ mode: 'anvil', transport: http(LOCAL, { timeout: 60_000 }) });
    const token = `0x${randomBytes(32).toString('hex')}` as Hex;
    await test.setCode({ address: FORK_MARKER, bytecode: token });

    // Fresh disposable keys (never the public Anvil accounts, which may carry EIP-7702 code on 4663).
    const keys = new Map<Address, Hex>();
    const k = () => {
      const pk = generatePrivateKey();
      const a = privateKeyToAccount(pk);
      keys.set(a.address, pk);
      return a;
    };
    const deployerKey = generatePrivateKey();
    const deployer = privateKeyToAccount(deployerKey);
    const govOwners = [k(), k(), k(), k(), k()];
    const pauseOwners = [k(), k(), k()];
    const opsOwners = [k(), k(), k()];
    const provisioner = k();
    const admission = k();
    const buyer = k();
    const treasury = k().address;
    const payout = k().address;
    for (const a of [deployer, ...govOwners, ...pauseOwners, ...opsOwners, provisioner, admission, buyer]) {
      const code = await pub.getCode({ address: a.address });
      if (code && code !== '0x') throw new Error('fresh key unexpectedly has code on the fork');
      await test.setBalance({ address: a.address, value: 10n ** 19n });
    }
    log('fresh disposable keys funded on the fork only', true, { keys: 18 });

    const wallet = (a: PrivateKeyAccount) => createWalletClient({ account: a, transport: http(LOCAL, { timeout: 60_000 }) });
    const send = async (a: PrivateKeyAccount, to: Address, data: Hex) => {
      const hash = await wallet(a).sendTransaction({ to, data, chain: null });
      const rc = await pub.waitForTransactionReceipt({ hash });
      if (rc.status !== 'success') throw new Error(`transaction reverted: ${hash}`);
      return rc;
    };

    // 2. Safes through the canonical factory.
    const createSafe = async (owners: PrivateKeyAccount[], threshold: number, salt: bigint): Promise<Address> => {
      const init = encodeFunctionData({ abi: safeAbi, functionName: 'setup', args: [owners.map((o) => o.address), BigInt(threshold), '0x0000000000000000000000000000000000000000', '0x', SAFE_FALLBACK, '0x0000000000000000000000000000000000000000', 0n, '0x0000000000000000000000000000000000000000'] });
      const { result } = await pub.simulateContract({ account: owners[0]!, address: SAFE_FACTORY, abi: factoryAbi, functionName: 'createProxyWithNonce', args: [SAFE_L2, init, salt] });
      await send(owners[0]!, SAFE_FACTORY, encodeFunctionData({ abi: factoryAbi, functionName: 'createProxyWithNonce', args: [SAFE_L2, init, salt] }));
      return getAddress(result);
    };
    const salt = BigInt(`0x${randomBytes(8).toString('hex')}`);
    const gov = await createSafe(govOwners, 3, salt);
    const pauser = await createSafe(pauseOwners, 2, salt + 1n);
    const ops = await createSafe(opsOwners, 2, salt + 2n);
    log('Safes created by the canonical v1.4.1 factory (gov 3-of-5, pauser 2-of-3, ops 2-of-3)', true, { gov, pauser, ops });

    // Deployment environment (pins read from the fork: USDG implementation and Safe owners).
    const usdgImpl = getAddress(`0x${((await pub.getStorageAt({ address: USDG, slot: '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc' })) ?? '0x').slice(-40)}`);
    const usdgImplHash = keccak256((await pub.getCode({ address: usdgImpl })) ?? '0x');
    const password = randomBytes(16).toString('hex');
    execFileSync('cast', ['wallet', 'import', 'rehearsal-deployer', '--private-key', deployerKey, '--keystore-dir', resolve(scratch, 'keystore'), '--unsafe-password', password], { env: { ...process.env, PATH }, stdio: 'ignore' });
    const keystore = resolve(scratch, 'keystore/rehearsal-deployer');
    const baseEnv: Record<string, string> = {
      ...process.env as Record<string, string>, PATH,
      FOUNDRY_BROADCAST: resolve(scratch, 'broadcast'),
      MAINNET_DEPLOYER_ADDRESS: deployer.address, SAFE_GOVERNANCE_ADDRESS: gov, SAFE_PAUSER_ADDRESS: pauser, SAFE_OPERATIONS_ADDRESS: ops,
      PROVISIONER_ADDRESS: provisioner.address, ADMISSION_SIGNER_ADDRESS: admission.address, TREASURY_ADDRESS: treasury, PROVIDER_PAYOUT_ADDRESS: payout,
      USDG_ADDRESS: USDG, MAINNET_TIMELOCK_DELAY_SECONDS: '172800', EXPECTED_CHAIN_ID: '4663',
      EXPECTED_USDG_IMPLEMENTATION: usdgImpl, EXPECTED_USDG_IMPL_CODEHASH: usdgImplHash,
      EXPECTED_GOVERNANCE_OWNERS: govOwners.map((o) => o.address).join(','), EXPECTED_GOVERNANCE_THRESHOLD: '3',
      EXPECTED_PAUSER_OWNERS: pauseOwners.map((o) => o.address).join(','), EXPECTED_PAUSER_THRESHOLD: '2',
      EXPECTED_OPERATIONS_OWNERS: opsOwners.map((o) => o.address).join(','), EXPECTED_OPERATIONS_THRESHOLD: '2',
      FORK_REHEARSAL: 'true', FORK_REHEARSAL_TOKEN: token, ALLOW_MAINNET_BROADCAST: '',
      DEPLOYER_PRIVATE_KEY: '', PRIVATE_KEY: '', ETH_PRIVATE_KEY: '', MAINNET_PRIVATE_KEY: '',
    };
    const forge = (args: string[], env: Record<string, string>): { ok: boolean; out: string } => {
      try {
        return { ok: true, out: execFileSync('forge', ['script', 'script/DeployMainnet.s.sol', ...args], { cwd: resolve(root, 'contracts'), env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }) };
      } catch (e) {
        const x = e as { stdout?: string; stderr?: string };
        return { ok: false, out: `${x.stdout ?? ''}${x.stderr ?? ''}` };
      }
    };

    // 3. Simulation to obtain the manifest hash, then failure rehearsals.
    const sim = forge(['--rpc-url', LOCAL, '--sender', deployer.address], baseEnv);
    const manifestHash = /MANIFEST_HASH\s*\n\s*(0x[0-9a-fA-F]{64})/.exec(sim.out)?.[1] as Hex | undefined;
    log('simulation prints MANIFEST_HASH and predicted (not reserved) addresses', sim.ok && !!manifestHash && sim.out.includes('PREDICTED'), { manifestHash });
    const nonce0 = await pub.getTransactionCount({ address: deployer.address });
    const bc = ['--rpc-url', LOCAL, '--keystore', keystore, '--password', password, '--sender', deployer.address, '--broadcast', '--slow'];
    const badHash = forge(bc, { ...baseEnv, MANIFEST_HASH: `0x${'11'.repeat(32)}`, EXPECTED_DEPLOYER_NONCE: String(nonce0) });
    log('failure rehearsal: wrong MANIFEST_HASH refuses before any transaction', !badHash.ok && badHash.out.includes('MANIFEST_HASH does not match') && (await pub.getTransactionCount({ address: deployer.address })) === nonce0);
    const badNonce = forge(bc, { ...baseEnv, MANIFEST_HASH: manifestHash!, EXPECTED_DEPLOYER_NONCE: String(nonce0 + 1) });
    log('failure rehearsal: stale nonce refuses before any transaction', !badNonce.ok && badNonce.out.includes('deployer nonce differs') && (await pub.getTransactionCount({ address: deployer.address })) === nonce0);
    const remoteSim = forge(['--rpc-url', REMOTE, '--sender', deployer.address], baseEnv);
    log('failure rehearsal: FORK_REHEARSAL against the remote 4663 RPC refuses (simulation only, nothing sent)', !remoteSim.ok && remoteSim.out.includes('no local fork marker'));

    // 4. Broadcast to the local fork.
    const dep = forge(bc, { ...baseEnv, MANIFEST_HASH: manifestHash!, EXPECTED_DEPLOYER_NONCE: String(nonce0) });
    const manifestFile = resolve(root, 'contracts/deployments/4663.fork-rehearsal.json');
    log('DeployMainnet broadcast to the local fork from an encrypted keystore', dep.ok && existsSync(manifestFile), { mode: dep.out.includes('FORK REHEARSAL BROADCAST') ? 'FORK REHEARSAL BROADCAST' : 'unknown' });
    const m = JSON.parse(readFileSync(manifestFile, 'utf8')) as Record<string, string>;
    const runLatest = resolve(scratch, 'broadcast/DeployMainnet.s.sol/4663/run-latest.json');
    const run = JSON.parse(readFileSync(runLatest, 'utf8')) as { receipts: Array<{ gasUsed: Hex; status: Hex }> };
    const gas = run.receipts.reduce((s, r) => s + BigInt(r.gasUsed), 0n);
    log('all deployment receipts succeeded', run.receipts.every((r) => BigInt(r.status) === 1n), { transactions: run.receipts.length, totalGas: gas });

    // 5. G6 verifier and G9 sandbox registry.
    const node = (script: string, args: string[]) => execFileSync(process.execPath, ['--import', 'tsx', resolve(root, script), ...args], { cwd: root, env: { ...process.env, PATH }, encoding: 'utf8' });
    const ver = node('packages/chain/scripts/verify-deployment.mts', ['--manifest', 'contracts/deployments/4663.fork-rehearsal.json', '--rpc', LOCAL, '--deployer', deployer.address, '--out', 'docs/evidence/phase-4/fork-rehearsal/verify-deployment.json']);
    log('verify-deployment (G6) on the fork', ver.includes('VERIFIED'), { result: ver.trim().split('\n').pop() });
    const reg = node('packages/chain/scripts/sync-registry.mts', ['--chain', '4663', '--sandbox', '--rpc', LOCAL, '--script', 'DeployMainnet', '--manifest', 'contracts/deployments/4663.fork-rehearsal.json', '--broadcast-file', runLatest]);
    log('sync-registry --sandbox (G9) writes only 4663.sandbox.json', reg.startsWith('OK') && !existsSync(resolve(root, 'packages/chain/deployments/4663.json')), { result: reg.trim() });

    const escrow = getAddress(m.GpuEscrow!);
    const registry = getAddress(m.ProviderRegistry!);
    const timelock = getAddress(m.timelock!);

    // Safe execution with tool-computed hashes cross-checked against the Safe.
    const execSafe = async (safe: Address, owners: PrivateKeyAccount[], to: Address, data: Hex) => {
      const nonce = await pub.readContract({ address: safe, abi: safeAbi, functionName: 'nonce' });
      const tx = safeTx(to, data, nonce);
      const local = safeTxHash(4663, safe, tx);
      const onchain = await pub.readContract({ address: safe, abi: safeAbi, functionName: 'getTransactionHash', args: [tx.to, tx.value, tx.data, tx.operation, tx.safeTxGas, tx.baseGas, tx.gasPrice, tx.gasToken, tx.refundReceiver, tx.nonce] });
      if (local !== onchain) throw new Error('safeTxHash mismatch with the Safe');
      const sigs = await Promise.all(owners.map(async (o) => {
        const s = await sign({ hash: local, privateKey: keys.get(o.address)! });
        return { signer: o.address, signature: `0x${s.r.slice(2)}${s.s.slice(2)}${s.yParity ? '1c' : '1b'}` as Hex };
      }));
      const packed = await packSafeSignatures(local, sigs, owners.map((o) => o.address), owners.length);
      return send(owners[0]!, safe, encodeFunctionData({ abi: safeAbi, functionName: 'execTransaction', args: [tx.to, tx.value, tx.data, tx.operation, tx.safeTxGas, tx.baseGas, tx.gasPrice, tx.gasToken, tx.refundReceiver, packed] }));
    };

    // 6. Catalog through the operations Safe (2-of-3).
    const providerId = keccak256(toHex('rehearsal-provider'));
    const skuId = keccak256(toHex('rehearsal-sku-h100'));
    await execSafe(ops, opsOwners.slice(0, 2), registry, encodeFunctionData({ abi: providerRegistryAbi, functionName: 'registerProvider', args: [providerId, payout, 0, 'fork-rehearsal'] }));
    await execSafe(ops, opsOwners.slice(0, 2), registry, encodeFunctionData({ abi: providerRegistryAbi, functionName: 'setSku', args: [skuId, { providerId, pricePerUnitHour: 2_500_000n, maxUnitsPerOrder: 8, active: true, gpuType: 'H100 (rehearsal fixture)' }] }));
    log('operations Safe registered a provider and SKU (fixture values, not approved catalog)', true);

    // Timelock: schedule, refuse early execution, wait 48 h, execute; cancel a second operation.
    const params = await pub.readContract({ address: escrow, abi: gpuEscrowAbi, functionName: 'params' });
    const newParams = { ...params, maxOrderAmount: 500_000_000n };
    const call = { target: escrow, value: 0n, data: encodeFunctionData({ abi: gpuEscrowAbi, functionName: 'setParams', args: [newParams] }), predecessor: ZERO_BYTES32, salt: keccak256(toHex('rehearsal-setParams')) };
    const opId = timelockOperationId(call);
    const onchainOp = await pub.readContract({ address: timelock, abi: timelockControllerAbi, functionName: 'hashOperation', args: [call.target, call.value, call.data, call.predecessor, call.salt] });
    log('timelock operation id matches hashOperation on-chain', opId === onchainOp, { opId });
    await execSafe(gov, govOwners.slice(0, 3), timelock, encodeTimelockSchedule(call, 172_800n));
    let early = false;
    try { await execSafe(gov, govOwners.slice(0, 3), timelock, encodeTimelockExecute(call)); early = true; } catch { early = false; }
    log('timelocked execute before 48 h is refused', !early);
    await test.increaseTime({ seconds: 172_801 });
    await test.mine({ blocks: 1 });
    await execSafe(gov, govOwners.slice(0, 3), timelock, encodeTimelockExecute(call));
    const after = await pub.readContract({ address: escrow, abi: gpuEscrowAbi, functionName: 'params' });
    log('timelocked setParams executed by governance Safe after 48 h', after.maxOrderAmount === 500_000_000n);
    const call2 = { ...call, salt: keccak256(toHex('rehearsal-cancel')) };
    await execSafe(gov, govOwners.slice(0, 3), timelock, encodeTimelockSchedule(call2, 172_800n));
    await execSafe(gov, govOwners.slice(0, 3), timelock, encodeTimelockCancel(timelockOperationId(call2)));
    log('governance Safe cancelled a scheduled operation', !(await pub.readContract({ address: timelock, abi: timelockControllerAbi, functionName: 'isOperation', args: [timelockOperationId(call2)] })));

    // 7. USDG checkout with the real USDG proxy. Fund the buyer by impersonating an existing holder.
    // Search backwards in 5,000-block windows (up to 200,000 blocks): on a fast chain a single recent
    // window can contain no transfer to an EOA that still holds enough USDG.
    const transferEvent = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)');
    let holder: Address | null = null;
    const checked = new Set<string>();
    for (let w = 0n; w < 40n && !holder; w++) {
      const toBlock = pinned - w * 5_000n;
      const logs = await remote.getLogs({ address: USDG, event: transferEvent, fromBlock: toBlock - 4_999n, toBlock }).catch(() => []);
      for (const l of logs.reverse()) {
        const to = l.args.to as Address | undefined;
        if (!to || checked.has(to.toLowerCase())) continue;
        checked.add(to.toLowerCase());
        const code = await pub.getCode({ address: to });
        if (code && code !== '0x') continue;
        if ((await pub.readContract({ address: USDG, abi: erc20, functionName: 'balanceOf', args: [to] })) >= 20_000_000n) { holder = to; break; }
      }
    }
    if (!holder) { log('USDG holder found for impersonation on the fork', false); return; }
    await test.impersonateAccount({ address: holder });
    await test.setBalance({ address: holder, value: 10n ** 18n });
    const hc = createWalletClient({ account: holder, transport: http(LOCAL) });
    const fundTx = await hc.writeContract({ address: USDG, abi: erc20, functionName: 'transfer', args: [buyer.address, 20_000_000n], chain: null });
    await pub.waitForTransactionReceipt({ hash: fundTx });
    await test.stopImpersonatingAccount({ address: holder });
    log('buyer funded with real USDG on the fork (impersonated holder, fork-local transfer)', (await pub.readContract({ address: USDG, abi: erc20, functionName: 'balanceOf', args: [buyer.address] })) === 20_000_000n);

    const domain = permitDomain(4663, escrow);
    const permit = (nonce: bigint, now: bigint) => ({ buyer: buyer.address, skuId, units: 1, durationSeconds: 3600, maxPrice: 2_500_000n, reservationId: keccak256(toHex(`resv-${nonce}`)), nonce, accessKeyCommitment: keccak256(toHex(`ssh-${nonce}`)), paymentPath: 0, tokenIn: '0x0000000000000000000000000000000000000000' as Address, expiry: now + 3_600n });
    const createOrder = async (nonce: bigint) => {
      const p = permit(nonce, (await pub.getBlock()).timestamp);
      const sig = await admission.signTypedData(permitTypedData(domain, p));
      await send(buyer, USDG, encodeFunctionData({ abi: erc20, functionName: 'approve', args: [escrow, 2_500_000n] }));
      return send(buyer, escrow, encodeFunctionData({ abi: gpuEscrowAbi, functionName: 'createOrder', args: [skuId, 1, 1, 2_500_000n, p, sig] }));
    };
    const bal = (a: Address) => pub.readContract({ address: USDG, abi: erc20, functionName: 'balanceOf', args: [a] });
    const b0 = await bal(buyer.address);
    await createOrder(1n);
    await send(provisioner, escrow, encodeFunctionData({ abi: gpuEscrowAbi, functionName: 'confirmStart', args: [1n] }));
    await test.increaseTime({ seconds: 600 });
    await test.mine({ blocks: 1 });
    await send(buyer, escrow, encodeFunctionData({ abi: gpuEscrowAbi, functionName: 'stop', args: [1n] }));
    const o1 = await pub.readContract({ address: escrow, abi: gpuEscrowAbi, functionName: 'getOrder', args: [1n] });
    const t0 = await bal(treasury);
    const p0 = await bal(payout);
    await test.increaseTime({ seconds: 86_401 });
    await test.mine({ blocks: 1 });
    await send(provisioner, escrow, encodeFunctionData({ abi: gpuEscrowAbi, functionName: 'releaseMany', args: [[1n]] }));
    const o1b = await pub.readContract({ address: escrow, abi: gpuEscrowAbi, functionName: 'getOrder', args: [1n] });
    const fee = (o1b.released * 800n) / 10_000n;
    const okSettle = o1b.released + o1b.refunded === o1b.amount && (await bal(treasury)) - t0 === fee && (await bal(payout)) - p0 === o1b.released - fee && b0 - (await bal(buyer.address)) === o1b.released;
    log('USDG order: confirmStart, buyer stop, release after dispute window; released + refunded = amount; fee and payout deltas exact', okSettle, { amount: o1.amount, billed: o1.billed, refunded: o1b.refunded, released: o1b.released, fee });

    // 8. Pause by the pauser Safe; creation blocked; buyer exit while paused; unpause by governance.
    await createOrder(2n);
    await execSafe(pauser, pauseOwners.slice(0, 2), escrow, encodeFunctionData({ abi: gpuEscrowAbi, functionName: 'pause' }));
    let created = false;
    try { await createOrder(3n); created = true; } catch { created = false; }
    log('pauser Safe paused the escrow; order creation is blocked', !created);
    await test.increaseTime({ seconds: 1_801 });
    await test.mine({ blocks: 1 });
    const before2 = await bal(buyer.address);
    await send(buyer, escrow, encodeFunctionData({ abi: gpuEscrowAbi, functionName: 'cancelUnstarted', args: [2n] }));
    log('buyer exit while paused: cancelUnstarted refunds in full', (await bal(buyer.address)) - before2 === 2_500_000n);
    await execSafe(gov, govOwners.slice(0, 3), escrow, encodeFunctionData({ abi: gpuEscrowAbi, functionName: 'unpause' }));
    log('governance Safe unpaused the escrow', !(await pub.readContract({ address: escrow, abi: parseAbi(['function paused() view returns (bool)']), functionName: 'paused' })));
    const liabilities = await pub.readContract({ address: escrow, abi: gpuEscrowAbi, functionName: 'outstandingLiabilities' });
    log('escrow liabilities settle to zero after the rehearsal', liabilities === 0n);

    writeFileSync(resolve(evidenceDir, 'summary.json'), `${json({
      generatedAt: new Date().toISOString(), scope: 'LOCAL ANVIL FORK of Robinhood Chain mainnet 4663. Not a mainnet deployment; no transaction reached the real chain.',
      pinnedBlock: pinned, forkRpc: '127.0.0.1', remote: new URL(REMOTE).host, manifestHash, deploymentGas: gas, deploymentTransactions: run.receipts.length,
      addresses: { escrow, registry, timelock, router: m.PayRouter, gov, pauser, ops }, fixtures: 'SKU price 2.5 USDG/unit-hour, fee 800 bps, dispute window 24 h, start timeout 30 min: testnet fixtures, not approved business parameters',
      steps,
    })}\n`);
    process.stdout.write(`\nFORK REHEARSAL PASSED (${steps.length} steps). Evidence: docs/evidence/phase-4/fork-rehearsal/summary.json\n`);
  } finally {
    stop();
    // The scratch keystore holds disposable fork-only keys; remove it after every run.
    rmSync(resolve(scratch, 'keystore'), { recursive: true, force: true });
  }
}

main().catch((e: unknown) => {
  writeFileSync(resolve(evidenceDir, 'summary.json'), `${json({ generatedAt: new Date().toISOString(), scope: 'LOCAL ANVIL FORK (failed run)', error: e instanceof Error ? e.message : String(e), steps })}\n`);
  process.stderr.write(`fork rehearsal failed: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
