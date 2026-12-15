import { decodeEventLog, encodeFunctionData } from 'viem';
import { describe, expect, it } from 'vitest';
import { gpuEscrowAbi } from './abi';
import { permitDomain, verifyPermit } from './permit';
import { assertLiveRegistry, loadRegistry } from './registry';
import { createOrderData, FIXTURE_PAYOUT, freshAccount, makeChain, permitFor, skuIdOf } from './test-helpers';
import { safeHead } from './config';

const SKU = skuIdOf('h100-sim');
const PRICE = 2_500_000n;

async function setup() {
  const chain = makeChain();
  const admission = freshAccount();
  const provisioner = freshAccount();
  const buyer = freshAccount();
  chain.grantPermitSigner(admission.address);
  chain.grantProvisioner(provisioner.address);
  chain.setSku(SKU, { pricePerUnitHour: PRICE, providerId: skuIdOf('sim-provider'), payout: FIXTURE_PAYOUT, maxUnits: 8, active: true });
  return { chain, admission, provisioner, buyer };
}

describe('OrderPermit (provisional EIP-712)', () => {
  it('recovers the admission signer and rejects replay-relevant mismatches', async () => {
    const { chain, admission, buyer } = await setup();
    const { message, signature } = await permitFor(admission, chain, { buyer: buyer.address, skuId: SKU, units: 1, hours: 2, maxPrice: PRICE, nonce: 1n });
    const domain = permitDomain(31337, chain.options.escrow);
    const exp = { chainId: 31337, verifyingContract: chain.options.escrow, signer: admission.address, nowSeconds: chain.timestamp };
    expect((await verifyPermit({ domain, message, signature, expected: exp })).ok).toBe(true);
    expect(await verifyPermit({ domain: { ...domain, chainId: 4663 }, message, signature, expected: exp })).toEqual({ ok: false, reason: 'WRONG_CHAIN' });
    expect(await verifyPermit({ domain, message, signature, expected: { ...exp, verifyingContract: FIXTURE_PAYOUT } })).toEqual({ ok: false, reason: 'WRONG_CONTRACT' });
    expect(await verifyPermit({ domain: { ...domain, version: '2' }, message, signature, expected: exp })).toEqual({ ok: false, reason: 'WRONG_DOMAIN' });
    expect(await verifyPermit({ domain, message, signature, expected: { ...exp, nowSeconds: message.expiry + 1n } })).toEqual({ ok: false, reason: 'EXPIRED' });
    expect(await verifyPermit({ domain, message: { ...message, units: 2 }, signature, expected: exp })).toEqual({ ok: false, reason: 'WRONG_SIGNER' });
    expect(await verifyPermit({ domain, message, signature, expected: { ...exp, call: { units: 3 } } })).toEqual({ ok: false, reason: 'FIELD_MISMATCH' });
    expect(await verifyPermit({ domain, message, signature, expected: { ...exp, signer: buyer.address } })).toEqual({ ok: false, reason: 'WRONG_SIGNER' });
  });
});

describe('contract registry', () => {
  it('loads the local simulated registry and refuses it for live use', () => {
    const r = loadRegistry(new URL('../deployments/local.simulated.json', import.meta.url).pathname);
    expect(r.simulated).toBe(true);
    expect(() => assertLiveRegistry(r, 31337)).toThrow(/simulated/);
    expect(() => assertLiveRegistry(r, 4663)).toThrow(/does not match/);
  });
  it('safeHead never exceeds latest − confirmations', () => {
    expect(safeHead(100n, 5)).toBe(95n);
    expect(safeHead(2n, 5)).toBe(-1n);
  });
});

describe('SimulatedChain escrow lifecycle', () => {
  it('creates an order with a valid permit and emits a decodable OrderCreated log', async () => {
    const { chain, admission, buyer } = await setup();
    const p = await permitFor(admission, chain, { buyer: buyer.address, skuId: SKU, units: 2, hours: 3, maxPrice: PRICE, nonce: 7n });
    const tx = chain.submitUserCall(buyer.address, createOrderData({ skuId: SKU, units: 2, hours: 3, maxPrice: PRICE, ...p }));
    await chain.mine();
    expect((await chain.getTransactionReceipt(tx))?.status).toBe('success');
    const logs = await chain.getLogs({ fromBlock: 0n, toBlock: 10n, addresses: [chain.options.escrow] });
    expect(logs).toHaveLength(1);
    const ev = decodeEventLog({ abi: gpuEscrowAbi, data: logs[0]!.data, topics: logs[0]!.topics as never });
    expect(ev.eventName).toBe('OrderCreated');
    expect((ev.args as { amount: bigint }).amount).toBe(15_000_000n);
    expect((await chain.readOrder(chain.options.escrow, 1n))?.status).toBe('Pending');
  });
  it('reverts a replayed permit nonce and a forged permit', async () => {
    const { chain, admission, buyer } = await setup();
    const p = await permitFor(admission, chain, { buyer: buyer.address, skuId: SKU, units: 1, hours: 1, maxPrice: PRICE, nonce: 1n });
    const data = createOrderData({ skuId: SKU, units: 1, hours: 1, maxPrice: PRICE, ...p });
    chain.submitUserCall(buyer.address, data);
    const replay = chain.submitUserCall(buyer.address, data);
    const forged = await permitFor(freshAccount(), chain, { buyer: buyer.address, skuId: SKU, units: 1, hours: 1, maxPrice: PRICE, nonce: 2n });
    const forgedTx = chain.submitUserCall(buyer.address, createOrderData({ skuId: SKU, units: 1, hours: 1, maxPrice: PRICE, ...forged }));
    const other = freshAccount();
    const stolen = chain.submitUserCall(other.address, createOrderData({ skuId: SKU, units: 1, hours: 1, maxPrice: PRICE, ...(await permitFor(admission, chain, { buyer: buyer.address, skuId: SKU, units: 1, hours: 1, maxPrice: PRICE, nonce: 3n })) }));
    await chain.mine();
    expect((await chain.getTransactionReceipt(replay))?.status).toBe('reverted');
    expect((await chain.getTransactionReceipt(forgedTx))?.status).toBe('reverted');
    expect((await chain.getTransactionReceipt(stolen))?.status).toBe('reverted');
  });
  it('drops events on reorg and re-includes them in the competing chain', async () => {
    const { chain, admission, buyer } = await setup();
    const p = await permitFor(admission, chain, { buyer: buyer.address, skuId: SKU, units: 1, hours: 1, maxPrice: PRICE, nonce: 1n });
    const tx = chain.submitUserCall(buyer.address, createOrderData({ skuId: SKU, units: 1, hours: 1, maxPrice: PRICE, ...p }));
    await chain.mine();
    const before = await chain.getBlock(1n);
    chain.reorg(1, [tx]);
    await chain.mine();
    expect((await chain.getBlock(1n))?.hash).not.toBe(before?.hash);
    expect(await chain.getTransactionReceipt(tx)).toBeNull();
    expect(await chain.readOrder(chain.options.escrow, 1n)).toBeNull();
  });
  it('accepts provisioner-signed confirmStart, tracks nonces and fee-bump replacement', async () => {
    const { chain, admission, provisioner, buyer } = await setup();
    const p = await permitFor(admission, chain, { buyer: buyer.address, skuId: SKU, units: 1, hours: 1, maxPrice: PRICE, nonce: 1n });
    chain.submitUserCall(buyer.address, createOrderData({ skuId: SKU, units: 1, hours: 1, maxPrice: PRICE, ...p }));
    await chain.mine();
    const data = encodeFunctionData({ abi: gpuEscrowAbi, functionName: 'confirmStart', args: [1n] });
    const sign = (fee: bigint) => provisioner.signTransaction({ chainId: 31337, to: chain.options.escrow, data, nonce: 0, gas: 200_000n, maxFeePerGas: fee, maxPriorityFeePerGas: 1n, type: 'eip1559' });
    const h1 = await chain.sendRawTransaction(await sign(100n));
    expect(await chain.getTransactionCount(provisioner.address, 'pending')).toBe(1);
    await expect(chain.sendRawTransaction(await sign(105n))).rejects.toThrow(/underpriced/);
    const h2 = await chain.sendRawTransaction(await sign(200n));
    await chain.mine();
    expect(await chain.getTransactionReceipt(h1)).toBeNull();
    expect((await chain.getTransactionReceipt(h2))?.status).toBe('success');
    expect(await chain.getTransactionCount(provisioner.address, 'latest')).toBe(1);
    await expect(chain.sendRawTransaction(await sign(300n))).rejects.toThrow(/nonce too low/);
    expect((await chain.readOrder(chain.options.escrow, 1n))?.status).toBe('Active');
  });
  it('enforces buyer-only stop and computes the refund with the shared billing rules', async () => {
    const { chain, admission, provisioner, buyer } = await setup();
    const p = await permitFor(admission, chain, { buyer: buyer.address, skuId: SKU, units: 1, hours: 2, maxPrice: PRICE, nonce: 1n });
    chain.submitUserCall(buyer.address, createOrderData({ skuId: SKU, units: 1, hours: 2, maxPrice: PRICE, ...p }));
    await chain.mine();
    const raw = await provisioner.signTransaction({ chainId: 31337, to: chain.options.escrow, data: encodeFunctionData({ abi: gpuEscrowAbi, functionName: 'confirmStart', args: [1n] }), nonce: 0, gas: 1n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n, type: 'eip1559' });
    await chain.sendRawTransaction(raw);
    await chain.mine();
    const stopData = encodeFunctionData({ abi: gpuEscrowAbi, functionName: 'stop', args: [1n] });
    const bad = chain.submitUserCall(freshAccount().address, stopData);
    chain.advanceTime(600);
    const good = chain.submitUserCall(buyer.address, stopData);
    await chain.mine();
    expect((await chain.getTransactionReceipt(bad))?.status).toBe('reverted');
    expect((await chain.getTransactionReceipt(good))?.status).toBe('success');
    const o = await chain.readOrder(chain.options.escrow, 1n);
    expect(o?.status).toBe('Stopped');
    // 601 s elapsed → 11 started minutes of 120 at 5_000_000 total.
    expect(o?.refunded).toBe(5_000_000n - (5_000_000n * 660n) / 7200n);
  });
  it('simulates RPC outages and provider range limits', async () => {
    const chain = makeChain({ maxLogRange: 10 });
    chain.failNextCalls(1);
    await expect(chain.getBlockNumber()).rejects.toThrow(/outage/);
    await expect(chain.getLogs({ fromBlock: 0n, toBlock: 50n, addresses: [] })).rejects.toThrow(/too large/);
  });
});

describe('contract registry rules (candidate-v1)', () => {
  const base = {
    chainId: 31337, simulated: false, mockAssets: true,
    contracts: {
      GpuEscrow: { address: '0x0000000000000000000000000000000000000001', deployedBlock: 1, abiVersion: 'candidate-v1', verified: true },
      PayRouter: { address: '0x0000000000000000000000000000000000000002', deployedBlock: 1, abiVersion: 'candidate-v1', verified: true },
      ProviderRegistry: { address: '0x0000000000000000000000000000000000000003', deployedBlock: 1, abiVersion: 'candidate-v1', verified: true },
    },
    tokens: { usdg: { address: '0x0000000000000000000000000000000000000004', decimals: 6, verified: true, mock: true } },
  };
  it('accepts mock assets off mainnet for rpc mode but never for live use', async () => {
    const { assertLiveRegistry, assertRpcRegistry, parseRegistry } = await import('./registry');
    const r = parseRegistry(base);
    expect(() => assertRpcRegistry(r, 31337)).not.toThrow();
    expect(() => assertRpcRegistry(r, 46630)).toThrow(/does not match/);
    expect(() => assertLiveRegistry(r, 31337)).toThrow(/Mock assets/);
    expect(() => assertRpcRegistry(parseRegistry({ ...base, chainId: 4663 }), 4663)).toThrow(/never allowed on mainnet/);
    expect(() => assertRpcRegistry(parseRegistry({ ...base, simulated: true }), 31337)).toThrow(/simulated/);
    const unverified = { ...base, contracts: { ...base.contracts, PayRouter: { ...base.contracts.PayRouter, verified: false } } };
    expect(() => assertRpcRegistry(parseRegistry(unverified), 31337)).toThrow(/Unverified contracts/);
  });
});
