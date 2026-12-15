/**
 * Real local EVM integration (Phase 3.5): Anvil + Foundry deployment of candidate-v1, exercised through
 * the same viem readers/transport the worker uses. Not a SimulatedChain test.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BaseError, ContractFunctionRevertedError, createWalletClient, decodeEventLog, encodeFunctionData, http, keccak256, toFunctionSelector, toHex,
  type Hex, type PublicClient,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { accruedAt, cumulativeFeeSplit, projectSettlement } from '@equip-gpu/shared/billing';
import {
  ABI_VERSION, assertContractsLive, createRpcClient, gpuEscrowAbi, mockErc20Abi, mockSwapRouterAbi, payRouterAbi, permitDomain, permitHash, providerRegistryAbi,
  signPermit, viemChainReader, viemOrderStateReader, viemSignerTransport, type OrderPermitMessage,
} from '../src';
import { anvilAvailable, ANVIL_KEYS, startAnvilWithDeployment, type AnvilHarness } from '../src/anvil-testing';

const ZERO = '0x0000000000000000000000000000000000000000' as const;
const run = anvilAvailable() ? describe : describe.skip;
if (!anvilAvailable()) process.stderr.write('Skipping Anvil integration tests: Foundry (anvil/forge) is not installed.\n');

const acct = (k: keyof typeof ANVIL_KEYS) => privateKeyToAccount(ANVIL_KEYS[k]);
const SKU = keccak256(toHex('equip-fixture:sku:h100-eun'));
const PRICE = 2_500_000n; // fixture price for h100-eun (mUSDG base units per unit-hour)

function revertName(e: unknown): string | undefined {
  if (e instanceof BaseError) {
    const r = e.walk((x) => x instanceof ContractFunctionRevertedError);
    if (r instanceof ContractFunctionRevertedError) return r.data?.errorName;
  }
  return undefined;
}

run('GpuEscrow candidate-v1 on Anvil', () => {
  let h: AnvilHarness;
  let client: PublicClient;
  const nonce = { n: 1000n };

  const wallet = (k: keyof typeof ANVIL_KEYS) => createWalletClient({ account: acct(k), chain: foundry, transport: http(h.rpcUrl) });
  const increase = async (seconds: number) => { await h.rpc('evm_increaseTime', [seconds]); await h.rpc('evm_mine', []); };
  const now = async () => (await client.getBlock({ blockTag: 'latest' })).timestamp;

  async function permitFor(buyer: `0x${string}`, units: number, hours: number, path = 0, tokenIn: `0x${string}` = ZERO, signerKey: keyof typeof ANVIL_KEYS = 'admission') {
    const message: OrderPermitMessage = {
      buyer, skuId: SKU, units, durationSeconds: hours * 3600, maxPrice: PRICE, reservationId: keccak256(toHex(`r-${nonce.n}`)), nonce: nonce.n++,
      accessKeyCommitment: keccak256(toHex('ssh-ed25519 AAAA test')), paymentPath: path, tokenIn, expiry: (await now()) + 600n,
    };
    const signature = await signPermit(acct(signerKey), permitDomain(31337, h.manifest.GpuEscrow), message);
    return { message, signature };
  }

  async function fund(to: `0x${string}`, amount: bigint) {
    const gov = wallet('governance');
    const hash = await gov.writeContract({ address: h.manifest.USDG, abi: mockErc20Abi, functionName: 'mint', args: [to, amount] });
    await client.waitForTransactionReceipt({ hash });
  }

  async function createOrder(buyerKey: 'buyer' | 'buyer2', units: number, hours: number) {
    const buyer = wallet(buyerKey);
    const amount = PRICE * BigInt(units) * BigInt(hours);
    await fund(buyer.account.address, amount);
    await client.waitForTransactionReceipt({ hash: await buyer.writeContract({ address: h.manifest.USDG, abi: mockErc20Abi, functionName: 'approve', args: [h.manifest.GpuEscrow, amount] }) });
    const { message, signature } = await permitFor(buyer.account.address, units, hours);
    const hash = await buyer.writeContract({ address: h.manifest.GpuEscrow, abi: gpuEscrowAbi, functionName: 'createOrder', args: [SKU, units, hours, PRICE, message, signature] });
    const rc = await client.waitForTransactionReceipt({ hash });
    const ev = rc.logs.map((l) => { try { return decodeEventLog({ abi: gpuEscrowAbi, data: l.data, topics: l.topics }); } catch { return null; } }).find((x) => x?.eventName === 'OrderCreated');
    if (!ev || ev.eventName !== 'OrderCreated') throw new Error('OrderCreated missing');
    return { orderId: ev.args.orderId, rc, message };
  }

  /** Sends a provisioner transaction exactly like the worker: locally signed raw tx through the transport. */
  async function provisionerSend(functionName: 'confirmStart' | 'stopByProvisioner' | 'cancelByProvisioner', args: readonly unknown[]) {
    const transport = viemSignerTransport(client);
    const prov = acct('provisioner');
    const data = encodeFunctionData({ abi: gpuEscrowAbi, functionName, args } as never);
    const fees = await transport.estimateFees();
    const gas = await transport.estimateGas!({ from: prov.address, to: h.manifest.GpuEscrow, data });
    const raw = await prov.signTransaction({ chainId: 31337, to: h.manifest.GpuEscrow, data, nonce: await transport.getTransactionCount(prov.address, 'pending'), gas: (gas * 13n) / 10n, maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas, type: 'eip1559' });
    const hash = await transport.sendRawTransaction(raw);
    await client.waitForTransactionReceipt({ hash });
    return { hash, receipt: await transport.getTransactionReceipt(hash) };
  }

  beforeAll(async () => {
    h = await startAnvilWithDeployment();
    client = createRpcClient({ chainId: 31337, rpcUrl: h.rpcUrl, pollingIntervalMs: 100 });
  });
  afterAll(async () => { await h?.stop(); });

  it('passes fail-closed checks and rejects wrong network, ABI mismatch and missing code', async () => {
    await expect(assertContractsLive(client, h.registry, 31337)).resolves.toBeUndefined();
    await expect(assertContractsLive(client, h.registry, 46630)).rejects.toThrow(/does not match configured chain/);
    const wrongAbi = { ...h.registry, contracts: { ...h.registry.contracts, GpuEscrow: { ...h.registry.contracts.GpuEscrow, abiVersion: 'provisional-phase2-1' } } };
    await expect(assertContractsLive(client, wrongAbi, 31337)).rejects.toThrow(/does not match generated ABI/);
    const noCode = { ...h.registry, contracts: { ...h.registry.contracts, PayRouter: { ...h.registry.contracts.PayRouter, address: acct('buyer').address.toLowerCase() as `0x${string}` } } };
    await expect(assertContractsLive(client, noCode, 31337)).rejects.toThrow(/No contract code/);
    expect(await client.readContract({ address: h.manifest.GpuEscrow, abi: gpuEscrowAbi, functionName: 'INTERFACE_VERSION' })).toBe(ABI_VERSION);
  });

  it('computes identical EIP-712 digests in viem and Solidity', async () => {
    const { message } = await permitFor(acct('buyer').address, 2, 3);
    const onchain = await client.readContract({ address: h.manifest.GpuEscrow, abi: gpuEscrowAbi, functionName: 'permitDigest', args: [message] });
    expect(onchain).toBe(permitHash(permitDomain(31337, h.manifest.GpuEscrow), message));
  });

  it('matches the fixture catalog registered on-chain', async () => {
    const q = await client.readContract({ address: h.manifest.ProviderRegistry, abi: providerRegistryAbi, functionName: 'skuQuote', args: [SKU] });
    expect(q[0]).toBe(PRICE);
    expect(q[4]).toBe(true);
  });

  it('rejects direct contract calls without a valid admission permit (bypass, replay, provisioner key)', async () => {
    const buyer = wallet('buyer2');
    await fund(buyer.account.address, PRICE * 4n);
    await client.waitForTransactionReceipt({ hash: await buyer.writeContract({ address: h.manifest.USDG, abi: mockErc20Abi, functionName: 'approve', args: [h.manifest.GpuEscrow, PRICE * 4n] }) });
    const forged = await permitFor(buyer.account.address, 1, 1, 0, ZERO, 'buyer2');
    await expect(client.simulateContract({ account: buyer.account, address: h.manifest.GpuEscrow, abi: gpuEscrowAbi, functionName: 'createOrder', args: [SKU, 1, 1, PRICE, forged.message, forged.signature] }))
      .rejects.toSatisfy((e) => revertName(e) === 'InvalidPermitSigner');
    const byProvisioner = await permitFor(buyer.account.address, 1, 1, 0, ZERO, 'provisioner');
    await expect(client.simulateContract({ account: buyer.account, address: h.manifest.GpuEscrow, abi: gpuEscrowAbi, functionName: 'createOrder', args: [SKU, 1, 1, PRICE, byProvisioner.message, byProvisioner.signature] }))
      .rejects.toSatisfy((e) => revertName(e) === 'InvalidPermitSigner');
    const good = await permitFor(buyer.account.address, 1, 1);
    await client.waitForTransactionReceipt({ hash: await buyer.writeContract({ address: h.manifest.GpuEscrow, abi: gpuEscrowAbi, functionName: 'createOrder', args: [SKU, 1, 1, PRICE, good.message, good.signature] }) });
    await expect(client.simulateContract({ account: buyer.account, address: h.manifest.GpuEscrow, abi: gpuEscrowAbi, functionName: 'createOrder', args: [SKU, 1, 1, PRICE, good.message, good.signature] }))
      .rejects.toSatisfy((e) => revertName(e) === 'PermitNonceUsed');
    // A permit issued to the buyer cannot be used by another account.
    const stolen = await permitFor(buyer.account.address, 1, 1);
    await expect(client.simulateContract({ account: acct('buyer'), address: h.manifest.GpuEscrow, abi: gpuEscrowAbi, functionName: 'createOrder', args: [SKU, 1, 1, PRICE, stolen.message, stolen.signature] }))
      .rejects.toSatisfy((e) => revertName(e) === 'PermitMismatch');
  });

  it('runs the USDG lifecycle with backend-to-contract differential accounting', async () => {
    const terms = { pricePerUnitHour: PRICE, units: 2, hours: 3, feeBps: 800 };
    const { orderId } = await createOrder('buyer', 2, 3);
    const orders = viemOrderStateReader(client);
    const pending = await orders.readOrder(h.manifest.GpuEscrow, orderId);
    expect(pending?.status).toBe('Pending');
    expect(pending?.amount).toBe(PRICE * 6n);

    const start = await provisionerSend('confirmStart', [orderId]);
    expect(start.receipt?.status).toBe('success');
    const active = await orders.readOrder(h.manifest.GpuEscrow, orderId);
    expect(active?.status).toBe('Active');
    const startedAt = active!.startedAt;

    await increase(90 * 60 + 17);
    const t = await now();
    const onAccrued = await client.readContract({ address: h.manifest.GpuEscrow, abi: gpuEscrowAbi, functionName: 'accruedOf', args: [orderId] });
    expect(onAccrued).toBe(accruedAt(terms, 'minute', startedAt, t));
    const onReleasable = await client.readContract({ address: h.manifest.GpuEscrow, abi: gpuEscrowAbi, functionName: 'releasableOf', args: [orderId] });
    const proj = projectSettlement(terms, 'minute', { status: 'Active', startedAt, endedAt: null, billed: null, released: 0n, refunded: 0n }, t, { releaseDelaySeconds: 3600n, disputeWindowSeconds: 86_400n });
    expect(onReleasable).toBe(proj.releasable);

    const treasuryBefore = await client.readContract({ address: h.manifest.USDG, abi: mockErc20Abi, functionName: 'balanceOf', args: [h.manifest.treasury] });
    const releaser = wallet('buyer2');
    const relRc = await client.waitForTransactionReceipt({ hash: await releaser.writeContract({ address: h.manifest.GpuEscrow, abi: gpuEscrowAbi, functionName: 'release', args: [orderId] }) });
    const released = relRc.logs.map((l) => { try { return decodeEventLog({ abi: gpuEscrowAbi, data: l.data, topics: l.topics }); } catch { return null; } }).find((x) => x?.eventName === 'Released');
    expect(released?.eventName).toBe('Released');
    if (released?.eventName !== 'Released') return;
    const gross = released.args.gross;
    expect(released.args.fee).toBe(cumulativeFeeSplit(0n, gross, 800).fee);
    const treasuryAfter = await client.readContract({ address: h.manifest.USDG, abi: mockErc20Abi, functionName: 'balanceOf', args: [h.manifest.treasury] });
    expect(treasuryAfter - treasuryBefore).toBe(released.args.fee);

    const buyer = wallet('buyer');
    const balBefore = await client.readContract({ address: h.manifest.USDG, abi: mockErc20Abi, functionName: 'balanceOf', args: [buyer.account.address] });
    await client.waitForTransactionReceipt({ hash: await buyer.writeContract({ address: h.manifest.GpuEscrow, abi: gpuEscrowAbi, functionName: 'stop', args: [orderId] }) });
    const stopped = await orders.readOrder(h.manifest.GpuEscrow, orderId);
    expect(stopped?.status).toBe('Stopped');
    const balAfter = await client.readContract({ address: h.manifest.USDG, abi: mockErc20Abi, functionName: 'balanceOf', args: [buyer.account.address] });
    expect(balAfter - balBefore).toBe(stopped!.refunded);
    expect(stopped!.billed! + stopped!.refunded).toBe(stopped!.amount);

    await increase(86_400);
    await client.waitForTransactionReceipt({ hash: await releaser.writeContract({ address: h.manifest.GpuEscrow, abi: gpuEscrowAbi, functionName: 'finalize', args: [orderId] }) });
    const settled = await orders.readOrder(h.manifest.GpuEscrow, orderId);
    expect(settled!.released + settled!.refunded).toBe(settled!.amount);
    const liabilities = await client.readContract({ address: h.manifest.GpuEscrow, abi: gpuEscrowAbi, functionName: 'outstandingLiabilities' });
    const escrowBal = await client.readContract({ address: h.manifest.USDG, abi: mockErc20Abi, functionName: 'balanceOf', args: [h.manifest.GpuEscrow] });
    expect(escrowBal).toBeGreaterThanOrEqual(liabilities);
  });

  it('pays with MockANT through PayRouter and MockSwapRouter atomically (mock swap, not 0x)', async () => {
    const buyer = wallet('buyer2');
    const gov = wallet('governance');
    const amount = PRICE * 2n * 4n;
    const exactIn = await client.readContract({ address: h.manifest.MockSwapRouter, abi: mockSwapRouterAbi, functionName: 'quoteIn', args: [h.manifest.MockANT, h.manifest.USDG, amount] });
    const maxIn = (exactIn * 10_200n) / 10_000n;
    await client.waitForTransactionReceipt({ hash: await gov.writeContract({ address: h.manifest.MockANT, abi: mockErc20Abi, functionName: 'mint', args: [buyer.account.address, maxIn] }) });
    await client.waitForTransactionReceipt({ hash: await buyer.writeContract({ address: h.manifest.MockANT, abi: mockErc20Abi, functionName: 'approve', args: [h.manifest.PayRouter, maxIn] }) });
    const deadline = (await now()) + 300n;
    const swapData = encodeFunctionData({ abi: mockSwapRouterAbi, functionName: 'swap', args: [h.manifest.MockANT, h.manifest.USDG, maxIn, amount, h.manifest.PayRouter, deadline] });
    expect(swapData.slice(0, 10)).toBe(toFunctionSelector('swap(address,address,uint256,uint256,address,uint64)'));
    const { message, signature } = await permitFor(buyer.account.address, 2, 4, 1, h.manifest.MockANT);
    const usdgBefore = await client.readContract({ address: h.manifest.USDG, abi: mockErc20Abi, functionName: 'balanceOf', args: [buyer.account.address] });
    const params = { tokenIn: h.manifest.MockANT, maxAmountIn: maxIn, skuId: SKU, units: 2, hours_: 4, maxPricePerUnitHour: PRICE, swapTarget: h.manifest.MockSwapRouter, swapData, minUsdgOut: amount, deadline } as const;
    const rc = await client.waitForTransactionReceipt({ hash: await buyer.writeContract({ address: h.manifest.PayRouter, abi: payRouterAbi, functionName: 'payWithToken', args: [params, message, signature] }) });
    expect(rc.status).toBe('success');
    const paid = rc.logs.map((l) => { try { return decodeEventLog({ abi: payRouterAbi, data: l.data, topics: l.topics }); } catch { return null; } }).find((x) => x?.eventName === 'PaidWithToken');
    expect(paid?.eventName).toBe('PaidWithToken');
    expect(await client.readContract({ address: h.manifest.MockANT, abi: mockErc20Abi, functionName: 'balanceOf', args: [buyer.account.address] })).toBe(0n);
    const usdgAfter = await client.readContract({ address: h.manifest.USDG, abi: mockErc20Abi, functionName: 'balanceOf', args: [buyer.account.address] });
    if (paid?.eventName === 'PaidWithToken') expect(usdgAfter - usdgBefore).toBe(paid.args.usdgRefund);
    expect(await client.readContract({ address: h.manifest.USDG, abi: mockErc20Abi, functionName: 'balanceOf', args: [h.manifest.PayRouter] })).toBe(0n);
    expect(await client.readContract({ address: h.manifest.MockANT, abi: mockErc20Abi, functionName: 'allowance', args: [h.manifest.PayRouter, h.manifest.MockSwapRouter] })).toBe(0n);
    // A direct-path permit cannot be used through the router.
    const direct = await permitFor(buyer.account.address, 2, 4);
    await expect(client.simulateContract({ account: buyer.account, address: h.manifest.PayRouter, abi: payRouterAbi, functionName: 'payWithToken', args: [params, direct.message, direct.signature] }))
      .rejects.toThrow();
  });

  it('maps node errors for the signer manager: already known, replacement underpriced, nonce too low', async () => {
    const transport = viemSignerTransport(client);
    const prov = acct('provisioner');
    await h.rpc('evm_setAutomine', [false]);
    try {
      const n = await transport.getTransactionCount(prov.address, 'pending');
      const fees = await transport.estimateFees();
      const base = { chainId: 31337, to: prov.address, value: 0n, gas: 21_000n, nonce: n, type: 'eip1559' as const };
      const raw1 = await prov.signTransaction({ ...base, maxFeePerGas: fees.maxFeePerGas * 2n, maxPriorityFeePerGas: fees.maxPriorityFeePerGas + 1n });
      const h1 = await transport.sendRawTransaction(raw1);
      expect(await transport.sendRawTransaction(raw1)).toBe(h1); // idempotent re-broadcast
      const cheaper = await prov.signTransaction({ ...base, maxFeePerGas: fees.maxFeePerGas * 2n, maxPriorityFeePerGas: fees.maxPriorityFeePerGas });
      await expect(transport.sendRawTransaction(cheaper)).rejects.toThrow(/replacement underpriced/);
      await h.rpc('evm_mine', []);
      expect((await transport.getTransactionReceipt(h1))?.status).toBe('success');
      await expect(transport.sendRawTransaction(cheaper)).rejects.toThrow(/nonce too low/);
      expect(await transport.getTransactionReceipt(keccak256(cheaper))).toBeNull();
    } finally {
      await h.rpc('evm_setAutomine', [true]);
    }
  });

  it('observes a real reorg: event removed, block hash replaced, then re-included without duplication', async () => {
    const reader = viemChainReader(client);
    const { orderId, rc } = await createOrder('buyer2', 1, 1);
    const raw = await h.rpc<Hex>('eth_getRawTransactionByHash', [rc.transactionHash]);
    const blockBefore = await reader.getBlock(rc.blockNumber);
    const logsBefore = await reader.getLogs({ fromBlock: rc.blockNumber, toBlock: rc.blockNumber, addresses: [h.manifest.GpuEscrow] });
    expect(logsBefore.length).toBeGreaterThan(0);

    // Replace the last block with an empty one (real Anvil reorg).
    await h.rpc('anvil_reorg', [1, []]);
    const blockAfter = await reader.getBlock(rc.blockNumber);
    expect(blockAfter?.hash).not.toBe(blockBefore?.hash);
    const logsGone = await reader.getLogs({ fromBlock: rc.blockNumber, toBlock: rc.blockNumber, addresses: [h.manifest.GpuEscrow] });
    expect(logsGone.filter((l) => l.transactionHash === rc.transactionHash)).toHaveLength(0);
    expect(await viemOrderStateReader(client).readOrder(h.manifest.GpuEscrow, orderId)).toBeNull();

    // Re-include the same signed transaction: same tx hash and order id, new block hash, one event.
    const hash = await viemSignerTransport(client).sendRawTransaction(raw);
    expect(hash).toBe(rc.transactionHash);
    const rc2 = await client.waitForTransactionReceipt({ hash });
    expect(rc2.blockHash).not.toBe(rc.blockHash);
    const reincluded = await reader.getLogs({ fromBlock: rc2.blockNumber, toBlock: rc2.blockNumber, addresses: [h.manifest.GpuEscrow] });
    const created = reincluded.filter((l) => l.transactionHash === hash).map((l) => decodeEventLog({ abi: gpuEscrowAbi, data: l.data, topics: l.topics as [Hex, ...Hex[]] })).filter((e) => e.eventName === 'OrderCreated');
    expect(created).toHaveLength(1);
    expect((await viemOrderStateReader(client).readOrder(h.manifest.GpuEscrow, orderId))?.status).toBe('Pending');
  });

  it('supports snapshot/revert with replacement blocks', async () => {
    const reader = viemChainReader(client);
    const snap = await h.rpc<Hex>('evm_snapshot', []);
    const { orderId, rc } = await createOrder('buyer', 1, 1);
    const original = await reader.getBlock(rc.blockNumber);
    await h.rpc('evm_revert', [snap]);
    await h.rpc('anvil_mine', ['0x3']);
    const replacement = await reader.getBlock(rc.blockNumber);
    expect(replacement?.hash).not.toBe(original?.hash);
    expect(await viemOrderStateReader(client).readOrder(h.manifest.GpuEscrow, orderId)).toBeNull();
  });
});
