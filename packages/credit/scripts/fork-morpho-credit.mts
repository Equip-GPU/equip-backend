/**
 * Morpho direct user borrow, end to end, on a LOCAL Anvil fork of 4663 (OQ-57). Nothing reaches the real chain.
 * Flow: the user deposits QQQ into the pinned Morpho market and borrows USDG to their own wallet (calls built by
 * planDirectBorrow), pays a GPU order into the LIVE GpuEscrow with that USDG, receives the refund to the wallet, repays
 * the debt in full and withdraws the collateral. Also checks that nobody else (EQUIP included) can borrow against the
 * user's collateral, and that the read-only adapter reports capacity and health factor consistently.
 *
 * Fork-only shortcuts: tokens are moved from impersonated holders; the catalog, permit signer and provisioner are
 * impersonated exactly as in packages/chain/scripts/fork-live-lifecycle.mts.
 *
 * Usage: node --import tsx packages/credit/scripts/fork-morpho-credit.mts
 * Evidence: docs/evidence/phase-4/internal-review/fork-morpho-credit.json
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
import { gpuEscrowAbi, permitDomain, permitTypedData, providerRegistryAbi } from '@equip-gpu/chain';
import { encodeRepay, healthFactor, loadMorphoMarkets, morphoBlueAbi, MorphoCreditAdapter, planDirectBorrow, type ContractReader } from '../src/morpho';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const REMOTE = process.env.MAINNET_VERIFY_RPC_URL ?? 'https://rpc.mainnet.chain.robinhood.com';
const PORT = Number(process.env.FORK_CREDIT_PORT ?? 8549);
const LOCAL = `http://127.0.0.1:${PORT}`;
const PATH = `${process.env.HOME}/.foundry/bin:${process.env.PATH}`;
const evidence = resolve(root, 'docs/evidence/phase-4/internal-review/fork-morpho-credit.json');
const reg = loadMorphoMarkets(resolve(root, 'packages/credit/markets/4663.json'));
const d = JSON.parse(readFileSync(resolve(root, 'contracts/deployments/4663.json'), 'utf8')) as Record<string, string>;
const ESCROW = getAddress(d.GpuEscrow!);
const REGISTRY = getAddress(d.ProviderRegistry!);
const USDG = getAddress(d.USDG!);
const MARKET = reg.markets.find((m) => m.symbol === (process.env.FORK_CREDIT_SYMBOL ?? 'QQQ'))!;

const steps: Array<{ step: string; ok: boolean; detail?: unknown }> = [];
const json = (v: unknown) => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? x.toString() : x), 2);
const check = (step: string, ok: boolean, detail?: unknown) => {
  steps.push({ step, ok, ...(detail !== undefined ? { detail } : {}) });
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${step}${detail !== undefined ? ` ${json(detail).replace(/\s+/g, ' ').slice(0, 240)}` : ''}\n`);
};
const erc20 = parseAbi(['function balanceOf(address) view returns (uint256)', 'function approve(address,uint256) returns (bool)', 'function transfer(address,uint256) returns (bool)', 'function allowance(address,address) view returns (uint256)']);
const roleAbi = parseAbi(['function grantRole(bytes32,address)', 'function PERMIT_SIGNER_ROLE() view returns (bytes32)']);

async function main(): Promise<void> {
  mkdirSync(dirname(evidence), { recursive: true });
  const remote = createPublicClient({ transport: http(REMOTE, { timeout: 20_000 }) });
  if ((await remote.getChainId()) !== reg.chainId) throw new Error('remote chain does not match the market registry');
  const pinned = await remote.getBlockNumber();
  const anvil = spawn('anvil', ['--fork-url', REMOTE, '--fork-block-number', pinned.toString(), '--host', '127.0.0.1', '--port', String(PORT), '--silent', '--no-rate-limit'], { env: { ...process.env, PATH }, stdio: 'ignore' });
  const stopAnvil = () => { try { anvil.kill('SIGTERM'); } catch { /* stopped */ } };
  process.on('exit', stopAnvil);
  try {
    const pub = createPublicClient({ transport: http(LOCAL, { timeout: 60_000 }) });
    for (let i = 0; i < 60; i++) { try { await pub.getChainId(); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
    check('anvil fork of 4663 on loopback', (await pub.getChainId()) === 4663, { pinnedBlock: pinned, market: MARKET.id, symbol: MARKET.symbol });
    const test = createTestClient({ mode: 'anvil', transport: http(LOCAL, { timeout: 60_000 }) });
    const wait = async (hash: Hex) => {
      const rc = await pub.waitForTransactionReceipt({ hash });
      if (rc.status !== 'success') throw new Error(`reverted ${hash}`);
      return rc;
    };
    const as = async (from: Address, to: Address, data: Hex) => {
      await test.impersonateAccount({ address: from });
      await test.setBalance({ address: from, value: 10n ** 18n });
      try { return await wait(await createWalletClient({ account: from, transport: http(LOCAL) }).sendTransaction({ to, data, chain: null })); } finally { await test.stopImpersonatingAccount({ address: from }); }
    };
    const fresh = async () => { const a = privateKeyToAccount(generatePrivateKey()); await test.setBalance({ address: a.address, value: 10n ** 18n }); return a; };
    const send = async (a: PrivateKeyAccount, to: Address, data: Hex) => wait(await createWalletClient({ account: a, transport: http(LOCAL) }).sendTransaction({ to, data, chain: null }));
    const reverts = async (fn: () => Promise<unknown>) => { try { await fn(); return false; } catch { return true; } };
    const bal = (t: Address, a: Address) => pub.readContract({ address: t, abi: erc20, functionName: 'balanceOf', args: [a] });
    const transferEvent = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)');
    const findHolder = async (token: Address, min: bigint): Promise<Address> => {
      const seen = new Set<string>();
      for (let w = 0n; w < 60n; w++) {
        const toBlock = pinned - w * 5_000n;
        const logs = await remote.getLogs({ address: token, event: transferEvent, fromBlock: toBlock - 4_999n, toBlock }).catch(() => []);
        for (const l of logs.reverse()) {
          const to = l.args.to as Address | undefined;
          if (!to || seen.has(to.toLowerCase())) continue;
          seen.add(to.toLowerCase());
          const code = await pub.getCode({ address: to });
          if (code && code !== '0x') continue;
          if ((await bal(token, to)) >= min) return to;
        }
      }
      throw new Error(`no holder of ${token} with enough balance on the fork`);
    };
    const reader = pub as unknown as ContractReader;
    const adapter = new MorphoCreditAdapter({ registry: reg, reader });

    // User receives 0.1 collateral token (fork-only) and 1 USDG for interest dust at repayment.
    const user = await fresh();
    const COLL = 10n ** 17n;
    await as(await findHolder(MARKET.collateralToken, COLL), MARKET.collateralToken, encodeFunctionData({ abi: erc20, functionName: 'transfer', args: [user.address, COLL] }));
    await as(await findHolder(USDG, 1_000_000n), USDG, encodeFunctionData({ abi: erc20, functionName: 'transfer', args: [user.address, 1_000_000n] }));
    check(`user holds 0.1 ${MARKET.symbol} and 1 USDG on the fork`, (await bal(MARKET.collateralToken, user.address)) === COLL);

    const snap = await adapter.snapshot(MARKET);
    if (!snap) throw new Error('pinned market failed on-chain verification or its oracle reverted');
    const cap = await adapter.getBorrowingCapacity(user.address);
    const capHere = cap.ok ? cap.value.find((c) => c.marketId === MARKET.id)?.capacityUsd6 ?? 0n : 0n;
    check('adapter verifies the pinned market and counts wallet collateral as capacity', cap.ok && capHere > 0n, { oraclePrice: snap.oraclePrice, liquidity: snap.liquidity, capacityUsd6: capHere });

    const BORROW = capHere < 10_000_000n ? capHere : 10_000_000n;
    const plan = planDirectBorrow({ registry: reg, snapshot: snap, user: user.address, position: { collateral: 0n, debt: 0n }, walletCollateral: COLL, addCollateral: COLL, borrowUsdg: BORROW });
    if (!plan.ok) throw new Error(plan.reason);
    check('plan: exact approval, supplyCollateral and borrow, user is onBehalf and receiver', plan.calls.length === 3, { labels: plan.calls.map((c) => c.label), healthFactorAfter: plan.healthFactorAfter });

    // A third party (for example EQUIP's provisioner) cannot borrow against the user's collateral.
    await send(user, plan.calls[0]!.to, plan.calls[0]!.data);
    await send(user, plan.calls[1]!.to, plan.calls[1]!.data);
    const outsider = await fresh();
    check('nobody else can borrow on the user\'s behalf (no EQUIP authorization exists)', await reverts(() => send(outsider, reg.morpho, encodeFunctionData({ abi: morphoBlueAbi, functionName: 'borrow', args: [snap.params, 1_000_000n, 0n, user.address, outsider.address] }))));
    const u0 = await bal(USDG, user.address);
    await send(user, plan.calls[2]!.to, plan.calls[2]!.data);
    check('user borrowed USDG to their own wallet; collateral approval back to 0', (await bal(USDG, user.address)) - u0 === BORROW && (await pub.readContract({ address: MARKET.collateralToken, abi: erc20, functionName: 'allowance', args: [user.address, reg.morpho] })) === 0n, { borrowed: BORROW });
    const pos = await adapter.getPositions(user.address);
    const p = pos.ok ? pos.value.find((x) => x.marketId === MARKET.id) : undefined;
    check('adapter position: collateral, debt and health factor match the plan', !!p && p.collateralAssets === COLL && p.debtAssetsUsd6 >= BORROW && p.debtAssetsUsd6 <= BORROW + 10n && p.healthFactor1e18 === healthFactor(COLL, snap.oraclePrice, MARKET.lltv, p.debtAssetsUsd6), { debt: p?.debtAssetsUsd6, hf: p?.healthFactor1e18 });

    // Checkout with the borrowed USDG on the live escrow (fork-only catalog and permit signer).
    const payout = (await fresh()).address;
    const providerId = keccak256(toHex('fork-credit-provider'));
    const skuId = keccak256(toHex('fork-credit-sku'));
    const PRICE = 5_000_000n;
    await as(getAddress(d.catalog!), REGISTRY, encodeFunctionData({ abi: providerRegistryAbi, functionName: 'registerProvider', args: [providerId, payout, 0, 'fork-credit'] }));
    await as(getAddress(d.catalog!), REGISTRY, encodeFunctionData({ abi: providerRegistryAbi, functionName: 'setSku', args: [skuId, { providerId, pricePerUnitHour: PRICE, maxUnitsPerOrder: 8, active: true, gpuType: 'fork fixture' }] }));
    const admission = await fresh();
    const role = await pub.readContract({ address: ESCROW, abi: roleAbi, functionName: 'PERMIT_SIGNER_ROLE' });
    await as(getAddress(d.timelock!), ESCROW, encodeFunctionData({ abi: roleAbi, functionName: 'grantRole', args: [role, admission.address] }));
    const now = (await pub.getBlock()).timestamp;
    const n = BigInt(Date.now());
    const permit = { buyer: user.address, skuId, units: 1, durationSeconds: 7200, maxPrice: PRICE, reservationId: keccak256(toHex(`c-${n}`)), nonce: n, accessKeyCommitment: keccak256(toHex(`k-${n}`)), paymentPath: 0, tokenIn: '0x0000000000000000000000000000000000000000' as Address, expiry: now + 3_600n };
    const sig = await admission.signTypedData(permitTypedData(permitDomain(4663, ESCROW), permit));
    await send(user, USDG, encodeFunctionData({ abi: erc20, functionName: 'approve', args: [ESCROW, 2n * PRICE] }));
    await send(user, ESCROW, encodeFunctionData({ abi: gpuEscrowAbi, functionName: 'createOrder', args: [skuId, 1, 2, PRICE, permit, sig] }));
    const orderId = await pub.readContract({ address: ESCROW, abi: gpuEscrowAbi, functionName: 'orderCount' });
    check('checkout paid the live escrow with the borrowed USDG (normal USDG path)', (await pub.readContract({ address: ESCROW, abi: gpuEscrowAbi, functionName: 'getOrder', args: [orderId] })).amount === 2n * PRICE, { orderId });
    const u1 = await bal(USDG, user.address);
    await as(getAddress(d.provisioner!), ESCROW, encodeFunctionData({ abi: gpuEscrowAbi, functionName: 'cancelByProvisioner', args: [orderId] }));
    check('refund goes to the user wallet, not to the lending market (repayment stays a user action)', (await bal(USDG, user.address)) - u1 === 2n * PRICE);

    // Full repayment by shares, then collateral withdrawal.
    const [, borrowShares] = await pub.readContract({ address: reg.morpho, abi: morphoBlueAbi, functionName: 'position', args: [MARKET.id, user.address] });
    const before = await bal(USDG, user.address);
    await send(user, USDG, encodeFunctionData({ abi: erc20, functionName: 'approve', args: [reg.morpho, BORROW + 1_000_000n] }));
    const repay = encodeRepay(reg, snap, user.address, { shares: borrowShares });
    await send(user, repay.to, repay.data);
    await send(user, USDG, encodeFunctionData({ abi: erc20, functionName: 'approve', args: [reg.morpho, 0n] }));
    await send(user, reg.morpho, encodeFunctionData({ abi: morphoBlueAbi, functionName: 'withdrawCollateral', args: [snap.params, COLL, user.address, user.address] }));
    const [, sharesAfter, collAfter] = await pub.readContract({ address: reg.morpho, abi: morphoBlueAbi, functionName: 'position', args: [MARKET.id, user.address] });
    const paid = before - (await bal(USDG, user.address));
    check('user repaid in full (borrowed amount plus interest) and withdrew all collateral', sharesAfter === 0n && collAfter === 0n && (await bal(MARKET.collateralToken, user.address)) === COLL && paid >= BORROW && paid <= BORROW + 10_000n, { repaid: paid, interest: paid - BORROW });

    const failed = steps.filter((s) => !s.ok).length;
    writeFileSync(evidence, `${json({
      generatedAt: new Date().toISOString(), scope: 'LOCAL ANVIL FORK of Robinhood Chain mainnet 4663. No transaction reached the real chain.',
      pinnedBlock: pinned, morpho: reg.morpho, market: { id: MARKET.id, symbol: MARKET.symbol, lltv: MARKET.lltv, oracle: MARKET.oracle }, escrow: ESCROW,
      forkOnly: 'collateral and 1 USDG moved from impersonated holders; catalog, permit signer and provisioner impersonated',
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
  process.stderr.write(`fork morpho credit failed: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
