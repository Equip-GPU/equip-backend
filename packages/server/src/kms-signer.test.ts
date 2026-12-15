/**
 * KMS signer tests (P4-11) against a deterministic mocked KMS: the mock holds a known secp256k1 test key,
 * returns a real DER SubjectPublicKeyInfo and real DER signatures (optionally high-s), so every parsing,
 * normalization, recovery and policy path runs exactly as with AWS KMS. No network, no cloud credentials.
 */
import { describe, expect, it } from 'vitest';
import { parseTransaction, recoverTransactionAddress, recoverTypedDataAddress, type Hex } from 'viem';
import { privateKeyToAccount, sign } from 'viem/accounts';
import { permitDomain, permitTypedData, type OrderPermitMessage } from '@equip-gpu/chain';
import {
  createKmsAccount,
  KmsSignerError,
  normalizeLowS,
  parseDerSignature,
  SECP256K1_N,
  spkiToAddress,
  type KmsClientLike,
} from './kms-signer';
import { createSignersAsync } from './signers';

const ADMISSION_KEY = `0x${'a1'.repeat(32)}` as Hex;
const PROVISIONER_KEY = `0x${'b2'.repeat(32)}` as Hex;
const OTHER_KEY = `0x${'c3'.repeat(32)}` as Hex;
const admissionAddr = privateKeyToAccount(ADMISSION_KEY).address;
const provisionerAddr = privateKeyToAccount(PROVISIONER_KEY).address;
const SPKI_PREFIX = Buffer.from('3056301006072a8648ce3d020106052b8104000a034200', 'hex');

const spkiOf = (pk: Hex): Uint8Array => Buffer.concat([SPKI_PREFIX, Buffer.from(privateKeyToAccount(pk).publicKey.slice(2), 'hex')]);
const derInt = (v: bigint): Buffer => {
  let h = v.toString(16);
  if (h.length % 2) h = `0${h}`;
  let b = Buffer.from(h, 'hex');
  if (b[0]! & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return Buffer.concat([Buffer.from([0x02, b.length]), b]);
};
const der = (r: bigint, s: bigint): Uint8Array => {
  const body = Buffer.concat([derInt(r), derInt(s)]);
  return Buffer.concat([Buffer.from([0x30, body.length]), body]);
};

/** Mock KMS: keyId -> private key. `highS` returns the malleable twin; `signWith` simulates a wrong key. */
function mockKms(keys: Record<string, Hex>, o: { highS?: boolean; signWith?: Hex; hang?: boolean } = {}): KmsClientLike & { signCalls: number } {
  const m = {
    signCalls: 0,
    async getPublicKey(keyId: string) {
      const k = keys[keyId];
      if (!k) throw new Error('NotFoundException');
      return spkiOf(k);
    },
    async signDigest(keyId: string, digest: Uint8Array, signal: AbortSignal) {
      m.signCalls++;
      if (o.hang) await new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
      const sig = await sign({ hash: `0x${Buffer.from(digest).toString('hex')}`, privateKey: o.signWith ?? keys[keyId]! });
      const r = BigInt(sig.r);
      const s = BigInt(sig.s);
      return der(r, o.highS ? SECP256K1_N - s : s);
    },
  };
  return m;
}

const escrow = '0x00000000000000000000000000000000000000e5' as const;
const message: OrderPermitMessage = {
  buyer: '0x0000000000000000000000000000000000000b0b', skuId: `0x${'11'.repeat(32)}`, units: 1, durationSeconds: 3600, maxPrice: 2_500_000n,
  reservationId: `0x${'22'.repeat(32)}`, nonce: 7n, accessKeyCommitment: `0x${'33'.repeat(32)}`, paymentPath: 0, tokenIn: '0x0000000000000000000000000000000000000000', expiry: 1_900_000_000n,
};

describe('KMS key material parsing', () => {
  it('derives the Ethereum address from a secp256k1 SPKI and rejects other keys', () => {
    expect(spkiToAddress(spkiOf(ADMISSION_KEY))).toBe(admissionAddr);
    const p256 = Buffer.from(spkiOf(ADMISSION_KEY));
    p256[17] = 0x03; // corrupt the curve OID
    expect(() => spkiToAddress(p256)).toThrow(/secp256k1/);
    expect(() => spkiToAddress(spkiOf(ADMISSION_KEY).slice(1))).toThrow(/uncompressed/);
  });
  it('parses strict DER and rejects malformed encodings', () => {
    const good = der(5n, 7n);
    expect(parseDerSignature(good)).toEqual({ r: 5n, s: 7n });
    expect(() => parseDerSignature(Buffer.concat([good, Buffer.from([0])]))).toThrow();
    expect(() => parseDerSignature(Buffer.from('3008020200050202000007', 'hex'))).toThrow(/non-minimal|length/);
    expect(() => parseDerSignature(Buffer.from('300602018002010007', 'hex'))).toThrow();
    expect(() => parseDerSignature(der(0n, 7n))).toThrow(/range/);
    expect(() => parseDerSignature(der(SECP256K1_N, 7n))).toThrow(/range/);
    expect(() => parseDerSignature(Buffer.from('3181', 'hex'))).toThrow();
  });
  it('normalizes high-s to the lower half order (EIP-2)', () => {
    expect(normalizeLowS(SECP256K1_N - 1n)).toBe(1n);
    expect(normalizeLowS(1n)).toBe(1n);
  });
});

describe('KMS account policy and signing', () => {
  const kms = mockKms({ adm: ADMISSION_KEY, prov: PROVISIONER_KEY });
  const typed = permitTypedData(permitDomain(46630, escrow), message);

  it('fails closed when the KMS key does not match the pinned address', async () => {
    await expect(createKmsAccount({ client: kms, keyId: 'adm', expectedAddress: provisionerAddr, chainId: 46630, role: 'admission' })).rejects.toThrow(/does not match/);
    await expect(createKmsAccount({ client: kms, keyId: 'missing', expectedAddress: admissionAddr, chainId: 46630, role: 'admission' })).rejects.toThrow(KmsSignerError);
  });

  it('signs OrderPermit typed data identically to the local key (low-s and high-s KMS output)', async () => {
    const local = await privateKeyToAccount(ADMISSION_KEY).signTypedData(typed);
    for (const highS of [false, true]) {
      const acc = await createKmsAccount({ client: mockKms({ adm: ADMISSION_KEY }, { highS }), keyId: 'adm', expectedAddress: admissionAddr, chainId: 46630, role: 'admission' });
      const sig = await acc.signTypedData(typed);
      expect(sig).toBe(local);
      expect(await recoverTypedDataAddress({ ...typed, signature: sig })).toBe(admissionAddr);
    }
  });

  it('signs chain-bound EIP-1559 transactions identically to the local key', async () => {
    const tx = { type: 'eip1559' as const, chainId: 46630, to: escrow, data: '0x1234' as Hex, nonce: 3, gas: 200_000n, maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000n, value: 0n };
    const acc = await createKmsAccount({ client: mockKms({ prov: PROVISIONER_KEY }, { highS: true }), keyId: 'prov', expectedAddress: provisionerAddr, chainId: 46630, role: 'provisioner' });
    const raw = await acc.signTransaction(tx);
    expect(raw).toBe(await privateKeyToAccount(PROVISIONER_KEY).signTransaction(tx));
    expect(await recoverTransactionAddress({ serializedTransaction: raw as `0x02${string}` })).toBe(provisionerAddr);
    expect(parseTransaction(raw).chainId).toBe(46630);
  });

  it('enforces the role policy, chain binding and transaction type', async () => {
    const adm = await createKmsAccount({ client: kms, keyId: 'adm', expectedAddress: admissionAddr, chainId: 46630, role: 'admission' });
    const prov = await createKmsAccount({ client: kms, keyId: 'prov', expectedAddress: provisionerAddr, chainId: 46630, role: 'provisioner' });
    const tx = { type: 'eip1559' as const, chainId: 46630, to: escrow, nonce: 0, gas: 21_000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n };
    await expect(adm.signTransaction(tx)).rejects.toThrow(/never signs transactions/);
    await expect(prov.signTypedData(typed)).rejects.toThrow(/never signs typed data/);
    await expect(adm.signMessage({ message: 'hello' })).rejects.toThrow(/arbitrary messages/);
    await expect(prov.signTransaction({ ...tx, chainId: 4663 })).rejects.toThrow(/chainId/);
    await expect(prov.signTransaction({ type: 'legacy', chainId: 46630, to: escrow, nonce: 0, gas: 21_000n, gasPrice: 1n })).rejects.toThrow(/EIP-1559/);
    await expect(adm.signTypedData(permitTypedData(permitDomain(4663, escrow), message))).rejects.toThrow(/chainId/);
    await expect(adm.signTypedData({ ...typed, primaryType: 'Other', types: { Other: [{ name: 'a', type: 'uint256' }] }, message: { a: 1n } } as never)).rejects.toThrow(/OrderPermit/);
  });

  it('rejects a KMS signature from the wrong key and treats timeouts as ambiguous without retrying', async () => {
    const wrong = await createKmsAccount({ client: mockKms({ adm: ADMISSION_KEY }, { signWith: OTHER_KEY }), keyId: 'adm', expectedAddress: admissionAddr, chainId: 46630, role: 'admission' });
    await expect(wrong.signTypedData(typed)).rejects.toThrow(/does not recover/);
    const hanging = mockKms({ adm: ADMISSION_KEY }, { hang: true });
    const acc = await createKmsAccount({ client: hanging, keyId: 'adm', expectedAddress: admissionAddr, chainId: 46630, role: 'admission', timeoutMs: 50 });
    const err = await acc.signTypedData(typed).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KmsSignerError);
    expect((err as KmsSignerError).ambiguous).toBe(true);
    expect(hanging.signCalls).toBe(1);
  });
});

describe('createSignersAsync (kms mode)', () => {
  const base = { SIGNER_MODE: 'kms' as const, APP_ENV: 'staging' as const, CHAIN_ID: 46630, ADMISSION_SIGNER_KMS_KEY_ID: 'adm', PROVISIONER_KMS_KEY_ID: 'prov', KMS_REGION: 'ap-southeast-1', ADMISSION_SIGNER_ADDRESS: admissionAddr, PROVISIONER_ADDRESS: provisionerAddr };
  const client = mockKms({ adm: ADMISSION_KEY, prov: PROVISIONER_KEY });
  it('builds distinct role-bound signers from pinned addresses', async () => {
    const s = await createSignersAsync(base, { kmsClient: client });
    expect(s.mode).toBe('kms');
    expect(s.admission?.address).toBe(admissionAddr);
    expect(s.provisioner?.address).toBe(provisionerAddr);
  });
  it('fails closed on missing config, shared keys, swapped addresses or leftover private keys', async () => {
    await expect(createSignersAsync({ ...base, PROVISIONER_ADDRESS: undefined }, { kmsClient: client })).rejects.toThrow(/requires/);
    await expect(createSignersAsync({ ...base, PROVISIONER_KMS_KEY_ID: 'adm' }, { kmsClient: client })).rejects.toThrow(/different keys/);
    await expect(createSignersAsync({ ...base, ADMISSION_SIGNER_ADDRESS: provisionerAddr, PROVISIONER_ADDRESS: admissionAddr }, { kmsClient: client })).rejects.toThrow(/does not match/);
    await expect(createSignersAsync({ ...base, PROVISIONER_PRIVATE_KEY: PROVISIONER_KEY }, { kmsClient: client })).rejects.toThrow(/must not be set/);
  });
});
