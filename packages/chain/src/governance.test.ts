import { describe, expect, it } from 'vitest';
import { encodeFunctionData, keccak256, toHex, type Hex } from 'viem';
import { privateKeyToAccount, sign } from 'viem/accounts';
import { gpuEscrowAbi, payRouterAbi } from './abi';
import {
  describeCall, encodeTimelockSchedule, encodeTimelockScheduleBatch, packSafeSignatures, safeTx, safeTxHash, timelockBatchOperationId,
  timelockOperationId, ZERO_BYTES32,
} from './governance';

const keys = [1, 2, 3, 4, 5].map((i) => `0x${keccak256(toHex(`owner-${i}`)).slice(2)}` as Hex);
const accounts = keys.map((k) => privateKeyToAccount(k));
const owners = accounts.map((a) => a.address);
const safe = '0x00000000000000000000000000000000000005af' as const;
const timelock = '0x0000000000000000000000000000000000007100' as const;
const escrow = '0x00000000000000000000000000000000000000e5' as const;

const sigOf = async (i: number, hash: Hex) => {
  const s = await sign({ hash, privateKey: keys[i]! });
  return { signer: owners[i]!, signature: `0x${s.r.slice(2)}${s.s.slice(2)}${s.yParity ? '1c' : '1b'}` as Hex };
};

describe('governance tooling (G7)', () => {
  const inner = encodeFunctionData({ abi: gpuEscrowAbi, functionName: 'setRegistry', args: ['0x00000000000000000000000000000000000000AA'] });
  const call = { target: escrow, value: 0n, data: inner, predecessor: ZERO_BYTES32, salt: keccak256(toHex('salt-1')) } as const;

  it('binds the Safe hash to chain, Safe address and nonce', () => {
    const tx = safeTx(timelock, encodeTimelockSchedule(call, 172_800n), 0n);
    const h = safeTxHash(4663, safe, tx);
    expect(safeTxHash(46630, safe, tx)).not.toBe(h);
    expect(safeTxHash(4663, '0x00000000000000000000000000000000000005aF', { ...tx, nonce: 1n })).not.toBe(h);
    expect(safeTxHash(4663, safe, { ...tx, data: '0x' })).not.toBe(h);
    expect(() => safeTxHash(4663, safe, { ...tx, operation: 1 as 0 })).toThrow(/DELEGATECALL/);
  });

  it('timelock operation id changes with salt and predecessor', () => {
    const id = timelockOperationId(call);
    expect(timelockOperationId({ ...call, salt: ZERO_BYTES32 })).not.toBe(id);
    expect(timelockOperationId({ ...call, predecessor: id })).not.toBe(id);
  });

  it('packs owner signatures in ascending signer order and enforces the threshold', async () => {
    const h = safeTxHash(4663, safe, safeTx(timelock, '0x', 3n));
    const sigs = [await sigOf(4, h), await sigOf(0, h), await sigOf(2, h)];
    const packed = await packSafeSignatures(h, sigs, owners, 3);
    const order = [...sigs].sort((a, b) => (BigInt(a.signer) < BigInt(b.signer) ? -1 : 1));
    expect(packed).toBe(`0x${order.map((s) => s.signature.slice(2)).join('')}`);
    await expect(packSafeSignatures(h, sigs.slice(0, 2), owners, 3)).rejects.toThrow(/need 3/);
    await expect(packSafeSignatures(h, [sigs[0]!, sigs[0]!, sigs[1]!], owners, 3)).rejects.toThrow(/duplicate/);
    const stranger = privateKeyToAccount(`0x${'77'.repeat(32)}`);
    await expect(packSafeSignatures(h, [...sigs, { signer: stranger.address, signature: sigs[0]!.signature }], owners, 3)).rejects.toThrow(/not an owner/);
    await expect(packSafeSignatures(h, [{ signer: owners[1]!, signature: sigs[0]!.signature }, sigs[1]!, sigs[2]!], owners, 3)).rejects.toThrow(/does not recover/);
    const v0 = { ...sigs[0]!, signature: `${sigs[0]!.signature.slice(0, 130)}00` as Hex };
    await expect(packSafeSignatures(h, [v0, sigs[1]!, sigs[2]!], owners, 3)).rejects.toThrow(/v 27\/28/);
  });

  it('decodes a timelock schedule into the inner escrow call for signer review', () => {
    const d = describeCall(encodeTimelockSchedule(call, 172_800n));
    expect(d).toMatchObject({ contract: 'TimelockController', function: 'schedule' });
    expect(d.inner).toMatchObject({ contract: 'GpuEscrow', function: 'setRegistry' });
  });

  it('batch operation id binds every call, order, salt and predecessor; batch payloads decode per call', () => {
    const router = '0x00000000000000000000000000000000000000b2' as const;
    const p1 = encodeFunctionData({ abi: payRouterAbi, functionName: 'setSwapTarget', args: ['0x0000000000001fF3684f28c67538d4D072C22734', '0x0000000000001fF3684f28c67538d4D072C22734', '0x2213bc0b'] });
    const p2 = encodeFunctionData({ abi: payRouterAbi, functionName: 'setAllowedToken', args: ['0x00000000000000000000000000000000000000c3', true] });
    const b = { targets: [router, router], values: [0n, 0n], payloads: [p1, p2], predecessor: ZERO_BYTES32, salt: keccak256(toHex('batch-1')) };
    const id = timelockBatchOperationId(b);
    expect(timelockBatchOperationId({ ...b, payloads: [p2, p1] })).not.toBe(id);
    expect(timelockBatchOperationId({ ...b, salt: keccak256(toHex('batch-2')) })).not.toBe(id);
    expect(timelockBatchOperationId({ ...b, predecessor: id })).not.toBe(id);
    expect(() => timelockBatchOperationId({ ...b, values: [0n] })).toThrow();
    const d = describeCall(encodeTimelockScheduleBatch(b, 172_800n)) as { function: string; inner: { function: string; target: string }[] };
    expect(d.function).toBe('scheduleBatch');
    expect(d.inner.map((x) => x.function)).toEqual(['setSwapTarget', 'setAllowedToken']);
  });
});
