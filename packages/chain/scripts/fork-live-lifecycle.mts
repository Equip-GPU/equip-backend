/**
 * Order lifecycle against the LIVE 4663 deployment on a local Anvil fork (internal review area 6 and 7).
 * LOCAL ONLY: Anvil forks the public RPC at the latest block and binds to 127.0.0.1; nothing reaches the real chain.
 * Unlike fork-rehearsal.mts (fresh deployment), this exercises the contracts, roles and parameters that are live:
 * GpuEscrow/ProviderRegistry addresses, timelock admin, governance/pauser/operations Safes, provisioner, fee and caps.
 *
 * Fork-only shortcuts (never possible on the real chain): the Safes, the timelock and the provisioner are impersonated
 * (Safe signing was rehearsed separately), a disposable key receives PERMIT_SIGNER_ROLE from the impersonated timelock,
 * and the buyer is funded by impersonating an existing USDG holder.
 *
 * Scenarios: hourly stop and release (fee and payout deltas), cancel after start timeout, dispute resolved by the
 * governance Safe, provider-failure stop, per-order cap, permit replay, emergency pause drill (pauser Safe pauses,
 * creation and start blocked, buyer exits while paused, governance Safe unpauses), liabilities back to the start.
 *
 * Usage: node --import tsx packages/chain/scripts/fork-live-lifecycle.mts
 * Evidence: docs/evidence/phase-4/internal-review/fork-live-lifecycle.json
 */
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createPublicClient, createTestClient, createWalletClient, encodeFunctionData, getAddress, http, keccak256, parseAbi, parseAbiItem, toHex,
  type Address, type Hex,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { gpuEscrowAbi, providerRegistryAbi } from '../src/abi/index.ts';
import { permitDomain, permitTypedData } from '../src/permit.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const REMOTE = process.env.MAINNET_VERIFY_RPC_URL ?? 'https://rpc.mainnet.chain.robinhood.com';
const PORT = Number(process.env.FORK_LIVE_PORT ?? 8548);
const LOCAL = `http://127.0.0.1:${PORT}`;
const PATH = `${process.env.HOME}/.foundry/bin:${process.env.PATH}`;
const evidence = resolve(root, 'docs/evidence/phase-4/internal-review/fork-live-lifecycle.json');
const m = JSON.parse(readFileSync(resolve(root, 'contracts/deployments/4663.json'), 'utf8')) as Record<string, string>;
const ESCROW = getAddress(m.GpuEscrow!);
const REGISTRY = getAddress(m.ProviderRegistry!);
const USDG = getAddress(m.USDG!);
const TIMELOCK = getAddress(m.timelock!);
const GOV = getAddress(m.governance!);
const PAUSER = getAddress(m.pauser!);
const OPS = getAddress(m.catalog!);
const PROVISIONER = getAddress(m.provisioner!);

const steps: Array<{ step: string; ok: boolean; detail?: unknown }> = [];
const json = (v: unknown) => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? x.toString() : x), 2);
const check = (step: string, ok: boolean, detail?: unknown) => {
  steps.push({ step, ok, ...(detail !== undefined ? { detail } : {}) });
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${step}${detail !== undefined ? ` ${json(detail).replace(/\s+/g, ' ').slice(0, 260)}` : ''}\n`);
};
const erc20 = parseAbi(['function balanceOf(address) view returns (uint256)', 'function approve(address,uint256) returns (bool)', 'function transfer(address,uint256) returns (bool)']);
const roleAbi = parseAbi(['function grantRole(bytes32,address)', 'function PERMIT_SIGNER_ROLE() view returns (bytes32)', 'function paused() view returns (bool)']);

async function main(): Promise<void> {
  mkdirSync(dirname(evidence), { recursive: true });
  const remote = createPublicClient({ transport: http(REMOTE, { timeout: 20_000 }) });
  if ((await remote.getChainId()) !== 4663) throw new Error('remote is not chain 4663');
  const pinned = await remote.getBlockNumber();
  const anvil = spawn('anvil', ['--fork-url', REMOTE, '--fork-block-number', pinned.toString(), '--host', '127.0.0.1', '--port', String(PORT), '--silent', '--no-rate-limit'], { env: { ...process.env, PATH }, stdio: 'ignore' });
  const stopAnvil = () => { try { anvil.kill('SIGTERM'); } catch { /* stopped */ } };
  process.on('exit', stopAnvil);
  try {
    const pub = createPublicClient({ transport: http(LOCAL, { timeout: 60_000 }) });
    for (let i = 0; i < 60; i++) { try { await pub.getChainId(); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
    check('anvil fork of 4663 on loopback', (await pub.getChainId()) === 4663, { pinnedBlock: pinned });
    const test = createTestClient({ mode: 'anvil', transport: http(LOCAL, { timeout: 60_000 }) });
    const wait = async (hash: Hex) => {
      const rc = await pub.waitForTransactionReceipt({ hash });
      if (rc.status !== 'success') throw new Error(`reverted ${hash}`);
      return rc;
    };
    // Impersonated contract/EOA call (fork only).
    const as = async (from: Address, to: Address, data: Hex) => {
      await test.impersonateAccount({ address: from });
      await test.setBalance({ address: from, value: 10n ** 18n });
      try {
        return await wait(await createWalletClient({ account: from, transport: http(LOCAL) }).sendTransaction({ to, data, chain: null }));
      } finally { await test.stopImpersonatingAccount({ address: from }); }
    };
    const fresh = async () => {
      const a = privateKeyToAccount(generatePrivateKey());
      await test.setBalance({ address: a.address, value: 10n ** 18n });
      return a;
    };
    const send = async (a: PrivateKeyAccount, to: Address, data: Hex) => wait(await createWalletClient({ account: a, transport: http(LOCAL) }).sendTransaction({ to, data, chain: null }));
    const reverts = async (fn: () => Promise<unknown>) => { try { await fn(); return false; } catch { return true; } };
    const bal = (a: Address) => pub.readContract({ address: USDG, abi: erc20, functionName: 'balanceOf', args: [a] });
    const order = (id: bigint) => pub.readContract({ address: ESCROW, abi: gpuEscrowAbi, functionName: 'getOrder', args: [id] });
    const advance = async (s: number) => { await test.increaseTime({ seconds: s }); await test.mine({ blocks: 1 }); };
    const esc = (fn: string, args: unknown[] = []) => encodeFunctionData({ abi: gpuEscrowAbi, functionName: fn as never, args: args as never });

    const params = await pub.readContract({ address: ESCROW, abi: gpuEscrowAbi, functionName: 'params' });
    const liabilities0 = await pub.readContract({ address: ESCROW, abi: gpuEscrowAbi, functionName: 'outstandingLiabilities' });
    const orders0 = await pub.readContract({ address: ESCROW, abi: gpuEscrowAbi, functionName: 'orderCount' });
    check('live parameters read from the deployed escrow', params.treasury.toLowerCase() === m.treasury!.toLowerCase(), { params, liabilities0, orders0, paused: await pub.readContract({ address: ESCROW, abi: roleAbi, functionName: 'paused' }) });

    // Fork-only setup: catalog through the impersonated operations Safe, permit signer granted by the impersonated timelock.
    const payout = (await fresh()).address;
    const providerId = keccak256(toHex('fork-live-provider'));
    const skuId = keccak256(toHex('fork-live-sku'));
    const PRICE = 5_000_000n;
    await as(OPS, REGISTRY, encodeFunctionData({ abi: providerRegistryAbi, functionName: 'registerProvider', args: [providerId, payout, 0, 'fork-live'] }));
    await as(OPS, REGISTRY, encodeFunctionData({ abi: providerRegistryAbi, functionName: 'setSku', args: [skuId, { providerId, pricePerUnitHour: PRICE, maxUnitsPerOrder: 8, active: true, gpuType: 'fork fixture' }] }));
    const admission = await fresh();
    const permitRole = await pub.readContract({ address: ESCROW, abi: roleAbi, functionName: 'PERMIT_SIGNER_ROLE' });
    await as(TIMELOCK, ESCROW, encodeFunctionData({ abi: roleAbi, functionName: 'grantRole', args: [permitRole, admission.address] }));
    check('fork setup: operations Safe registered provider and SKU (5 USDG/unit-hour); timelock granted a fork permit signer', true, { payout });

    // Buyer funded by an impersonated USDG holder.
    const buyer = await fresh();
    const transferEvent = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)');
    let holder: Address | null = null;
    const seen = new Set<string>();
    for (let w = 0n; w < 40n && !holder; w++) {
      const toBlock = pinned - w * 5_000n;
      const logs = await remote.getLogs({ address: USDG, event: transferEvent, fromBlock: toBlock - 4_999n, toBlock }).catch(() => []);
      for (const l of logs.reverse()) {
        const to = l.args.to as Address | undefined;
        if (!to || seen.has(to.toLowerCase())) continue;
        seen.add(to.toLowerCase());
        const code = await pub.getCode({ address: to });
        if (code && code !== '0x') continue;
        if ((await bal(to)) >= 200_000_000n) { holder = to; break; }
      }
    }
    if (!holder) throw new Error('no USDG holder found to fund the buyer on the fork');
    await as(holder, USDG, encodeFunctionData({ abi: erc20, functionName: 'transfer', args: [buyer.address, 200_000_000n] }));
    check('buyer funded with 200 USDG on the fork', (await bal(buyer.address)) === 200_000_000n);

    const domain = permitDomain(4663, ESCROW);
    let nonce = BigInt(Date.now()) * 1000n;
    const create = async (hours: number, units = 1, reuseNonce?: bigint) => {
      const n = reuseNonce ?? ++nonce;
      const now = (await pub.getBlock()).timestamp;
      const p = { buyer: buyer.address, skuId, units, durationSeconds: hours * 3600, maxPrice: PRICE, reservationId: keccak256(toHex(`r-${n}`)), nonce: n, accessKeyCommitment: keccak256(toHex(`k-${n}`)), paymentPath: 0, tokenIn: '0x0000000000000000000000000000000000000000' as Address, expiry: now + 3_600n };
      const sig = await admission.signTypedData(permitTypedData(domain, p));
      const amount = PRICE * BigInt(units * hours);
      await send(buyer, USDG, encodeFunctionData({ abi: erc20, functionName: 'approve', args: [ESCROW, amount] }));
      await send(buyer, ESCROW, esc('createOrder', [skuId, units, hours, PRICE, p, sig]));
      return { id: await pub.readContract({ address: ESCROW, abi: gpuEscrowAbi, functionName: 'orderCount' }), amount, nonce: n };
    };
    const unit = BigInt(params.billingUnitSeconds);

    // S1: hourly stop and release.
    const b0 = await bal(buyer.address);
    const o1 = await create(3);
    await as(PROVISIONER, ESCROW, esc('confirmStart', [o1.id]));
    await advance(70 * 60);
    await send(buyer, ESCROW, esc('stop', [o1.id]));
    const s1 = await order(o1.id);
    const unitsBilled = (70n * 60n + unit - 1n) / unit < BigInt(params.minBillUnits) ? BigInt(params.minBillUnits) : (70n * 60n + unit - 1n) / unit;
    const expectBilled = (o1.amount * (unitsBilled * unit < 3n * 3600n ? unitsBilled * unit : 3n * 3600n)) / (3n * 3600n);
    check('S1 stop after 70 min bills whole billing units and refunds the rest at once', s1.billed === expectBilled && b0 - (await bal(buyer.address)) === expectBilled, { amount: o1.amount, billed: s1.billed, billingUnitSeconds: unit });
    const t0 = await bal(params.treasury);
    const p0 = await bal(payout);
    check('S1 release before the dispute window is refused or releases nothing', (await reverts(() => send(buyer, ESCROW, esc('release', [o1.id])))) || (await order(o1.id)).released === 0n);
    await advance(Number(params.disputeWindow) + 1);
    await send(buyer, ESCROW, esc('release', [o1.id]));
    const s1b = await order(o1.id);
    const fee = (s1b.released * BigInt(params.feeBps)) / 10_000n;
    check('S1 release after the dispute window: fee to treasury, rest to the snapshotted payout, released + refunded = amount',
      s1b.released === expectBilled && (await bal(params.treasury)) - t0 === fee && (await bal(payout)) - p0 === s1b.released - fee && s1b.released + s1b.refunded === o1.amount,
      { released: s1b.released, fee, feeBps: params.feeBps });

    // S2: cancel after the start timeout (buyer exit).
    const o2 = await create(1);
    check('S2 buyer cannot cancel before the start timeout', await reverts(() => send(buyer, ESCROW, esc('cancelUnstarted', [o2.id]))));
    await advance(Number(params.startTimeout) + 1);
    check('S2 provisioner cannot start after the start timeout', await reverts(() => as(PROVISIONER, ESCROW, esc('confirmStart', [o2.id]))));
    const b2 = await bal(buyer.address);
    await send(buyer, ESCROW, esc('cancelUnstarted', [o2.id]));
    check('S2 cancel after the start timeout refunds in full', (await bal(buyer.address)) - b2 === o2.amount);

    // S3: dispute resolved by the governance Safe (DISPUTE_RESOLVER_ROLE).
    const o3 = await create(2);
    await as(PROVISIONER, ESCROW, esc('confirmStart', [o3.id]));
    await advance(30 * 60);
    await send(buyer, ESCROW, esc('openDispute', [o3.id]));
    check('S3 releases are frozen while disputed', await reverts(() => send(buyer, ESCROW, esc('release', [o3.id]))) || (await order(o3.id)).released === 0n);
    check('S3 only the dispute resolver can resolve', await reverts(() => send(buyer, ESCROW, esc('resolveDispute', [o3.id, 0n]))));
    const half = o3.amount / 2n;
    const b3 = await bal(buyer.address);
    const p3 = await bal(payout);
    await as(GOV, ESCROW, esc('resolveDispute', [o3.id, half]));
    const s3 = await order(o3.id);
    const fee3 = ((o3.amount - half) * BigInt(params.feeBps)) / 10_000n;
    check('S3 governance Safe resolved: buyer refund and provider payout split the unreleased balance', (await bal(buyer.address)) - b3 === half && (await bal(payout)) - p3 === o3.amount - half - fee3 && s3.status === 7, { refund: half, toProvider: o3.amount - half });

    // S4: provider failure stop by the provisioner (bounded effective end).
    const o4 = await create(2);
    await as(PROVISIONER, ESCROW, esc('confirmStart', [o4.id]));
    await advance(45 * 60);
    const now4 = (await pub.getBlock()).timestamp;
    check('S4 effective end in the future is refused', await reverts(() => as(PROVISIONER, ESCROW, esc('stopByProvisioner', [o4.id, 1, now4 + 600n]))));
    const b4 = await bal(buyer.address);
    await as(PROVISIONER, ESCROW, esc('stopByProvisioner', [o4.id, 1, now4]));
    const s4 = await order(o4.id);
    check('S4 provider failure bills only accrued time and refunds the rest', s4.billed + ((await bal(buyer.address)) - b4) === o4.amount && s4.billed < o4.amount, { billed: s4.billed });

    // S5: caps and replay.
    const overHours = Number(params.maxOrderAmount / PRICE) + 1;
    check('S5 order above the per-order cap is refused on-chain', await reverts(() => create(overHours)), { maxOrderAmount: params.maxOrderAmount });
    check('S5 a used permit nonce cannot be replayed', await reverts(() => create(1, 1, o1.nonce)));

    // S6: emergency pause drill.
    const o6 = await create(1);
    await as(PAUSER, ESCROW, esc('pause'));
    check('S6 pauser Safe paused the escrow', await pub.readContract({ address: ESCROW, abi: roleAbi, functionName: 'paused' }));
    check('S6 order creation and start are blocked while paused', (await reverts(() => create(1))) && (await reverts(() => as(PROVISIONER, ESCROW, esc('confirmStart', [o6.id])))));
    check('S6 the pauser cannot unpause', await reverts(() => as(PAUSER, ESCROW, esc('unpause'))));
    await advance(Number(params.startTimeout) + 1);
    const b6 = await bal(buyer.address);
    await send(buyer, ESCROW, esc('cancelUnstarted', [o6.id]));
    check('S6 buyer exit works while paused (cancelUnstarted full refund)', (await bal(buyer.address)) - b6 === o6.amount);
    await as(GOV, ESCROW, esc('unpause'));
    check('S6 governance Safe unpaused the escrow', !(await pub.readContract({ address: ESCROW, abi: roleAbi, functionName: 'paused' })));

    // Settle S4 and check liabilities.
    await advance(Number(params.disputeWindow) + 1);
    await send(buyer, ESCROW, esc('releaseMany', [[o4.id]]));
    const liabilities1 = await pub.readContract({ address: ESCROW, abi: gpuEscrowAbi, functionName: 'outstandingLiabilities' });
    check('escrow liabilities return to the pre-test value after all scenarios settle', liabilities1 === liabilities0, { before: liabilities0, after: liabilities1 });

    const failed = steps.filter((s) => !s.ok).length;
    writeFileSync(evidence, `${json({
      generatedAt: new Date().toISOString(), scope: 'LOCAL ANVIL FORK of Robinhood Chain mainnet 4663 against the live deployment. No transaction reached the real chain.',
      pinnedBlock: pinned, contracts: { escrow: ESCROW, registry: REGISTRY, timelock: TIMELOCK, governance: GOV, pauser: PAUSER, operations: OPS, provisioner: PROVISIONER },
      forkOnly: 'Safes, timelock and provisioner impersonated; fork permit signer; SKU 5 USDG/unit-hour fixture; buyer funded by an impersonated USDG holder',
      result: failed ? `${failed} FAILED` : 'ALL PASSED', steps,
    })}\n`);
    process.stdout.write(`\n${failed ? `FAILED: ${failed}` : 'ALL PASSED'} (${steps.length} checks). Evidence: ${evidence.replace(`${root}/`, '')}\n`);
    if (failed) process.exitCode = 1;
  } finally {
    stopAnvil();
  }
}

main().catch((e: unknown) => {
  writeFileSync(evidence, `${json({ generatedAt: new Date().toISOString(), scope: 'LOCAL ANVIL FORK (failed run)', error: e instanceof Error ? e.message : String(e), steps })}\n`);
  process.stderr.write(`fork live lifecycle failed: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
