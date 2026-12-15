/**
 * KMS-backed production signers (Phase 4, P4-11, DEP-15/DEP-34, ADR-80).
 *
 * The private key never leaves the KMS: the service only asks the KMS to sign a 32-byte digest
 * (`MessageType: DIGEST`, so the digest is not hashed again) and derives the Ethereum address from the
 * DER-encoded SubjectPublicKeyInfo. The KMS returns an ASN.1 DER ECDSA signature without a recovery id;
 * this module parses it strictly, normalizes `s` to the lower half of the curve order (EIP-2) and finds
 * the recovery parity by recovering against the expected address.
 *
 * Role policy (least privilege, CLAUDE.md §9):
 * - the admission key signs only EIP-712 `OrderPermit` typed data for the configured chain;
 * - the provisioner key signs only chain-bound EIP-1559 transactions for the configured chain;
 * - neither key signs arbitrary messages.
 * Initialization fails closed when the KMS public key does not match the expected address, when both
 * roles resolve to the same address, or when a call times out. Timeouts are never retried here (the
 * caller's durable job decides); a timed-out signature is discarded, never broadcast.
 *
 * Status: IMPLEMENTED and tested against a deterministic mocked KMS only. It is not VERIFIED against
 * a real AWS KMS key until an authorized key, IAM policy and evidence exist (RG-03).
 */
import {
  getAddress,
  hashTypedData,
  keccak256,
  recoverAddress,
  serializeTransaction,
  type Hex,
  type LocalAccount,
  type Signature,
  type TransactionSerializable,
  type TypedDataDefinition,
} from 'viem';
import { toAccount } from 'viem/accounts';

/** secp256k1 group order and half order (EIP-2 low-s rule). */
export const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const HALF_N = SECP256K1_N >> 1n;

/** Minimal KMS surface used by EQUIP (implemented by the AWS adapter and by test mocks). */
export interface KmsClientLike {
  /** DER-encoded SubjectPublicKeyInfo of the key. */
  getPublicKey(keyId: string, signal: AbortSignal): Promise<Uint8Array>;
  /** DER-encoded ECDSA signature over the 32-byte digest (no hashing by the KMS). */
  signDigest(keyId: string, digest: Uint8Array, signal: AbortSignal): Promise<Uint8Array>;
}

export class KmsSignerError extends Error {
  constructor(message: string, readonly ambiguous = false) {
    super(message);
    this.name = 'KmsSignerError';
  }
}

// SPKI prefix for an uncompressed secp256k1 key:
// SEQUENCE(86) { SEQUENCE(16) { OID ecPublicKey, OID secp256k1 }, BIT STRING(66) 00 04 || X || Y }
const SPKI_SECP256K1_PREFIX = Uint8Array.from([
  0x30, 0x56, 0x30, 0x10, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x05, 0x2b, 0x81, 0x04, 0x00, 0x0a, 0x03, 0x42,
  0x00, 0x04,
]);

const toHex = (b: Uint8Array): Hex => `0x${Buffer.from(b).toString('hex')}`;

/** Derives the Ethereum address from a DER SubjectPublicKeyInfo holding an uncompressed secp256k1 key. */
export function spkiToAddress(spki: Uint8Array): `0x${string}` {
  if (spki.length !== SPKI_SECP256K1_PREFIX.length + 64) throw new KmsSignerError('KMS public key is not an uncompressed secp256k1 SPKI');
  for (let i = 0; i < SPKI_SECP256K1_PREFIX.length; i++) {
    if (spki[i] !== SPKI_SECP256K1_PREFIX[i]) throw new KmsSignerError('KMS public key is not a secp256k1 (ECC_SECG_P256K1) key');
  }
  const xy = spki.slice(SPKI_SECP256K1_PREFIX.length);
  return getAddress(`0x${keccak256(toHex(xy)).slice(26)}`);
}

function readInteger(der: Uint8Array, at: number): { value: bigint; next: number } {
  if (der[at] !== 0x02) throw new KmsSignerError('Malformed DER signature (expected INTEGER)');
  const len = der[at + 1];
  if (len === undefined || len === 0 || len > 33) throw new KmsSignerError('Malformed DER signature (integer length)');
  const start = at + 2;
  const bytes = der.slice(start, start + len);
  if (bytes.length !== len) throw new KmsSignerError('Malformed DER signature (truncated)');
  if (bytes[0]! & 0x80) throw new KmsSignerError('Malformed DER signature (negative integer)');
  if (len > 1 && bytes[0] === 0 && !(bytes[1]! & 0x80)) throw new KmsSignerError('Malformed DER signature (non-minimal integer)');
  return { value: BigInt(toHex(bytes)), next: start + len };
}

/** Strict DER parser for `SEQUENCE { INTEGER r, INTEGER s }` (short-form lengths only, no trailing bytes). */
export function parseDerSignature(der: Uint8Array): { r: bigint; s: bigint } {
  if (der.length < 8 || der[0] !== 0x30) throw new KmsSignerError('Malformed DER signature (expected SEQUENCE)');
  const seqLen = der[1]!;
  if (seqLen & 0x80 || seqLen + 2 !== der.length) throw new KmsSignerError('Malformed DER signature (sequence length)');
  const r = readInteger(der, 2);
  const s = readInteger(der, r.next);
  if (s.next !== der.length) throw new KmsSignerError('Malformed DER signature (trailing bytes)');
  if (r.value === 0n || s.value === 0n || r.value >= SECP256K1_N || s.value >= SECP256K1_N) throw new KmsSignerError('DER signature values out of range');
  return { r: r.value, s: s.value };
}

/** EIP-2: map s to the lower half of the curve order (the KMS may return either). */
export const normalizeLowS = (s: bigint): bigint => (s > HALF_N ? SECP256K1_N - s : s);

const pad32 = (v: bigint): Hex => `0x${v.toString(16).padStart(64, '0')}`;

/** Recovers the parity for (r, low-s) so the signature recovers to `expected`; throws otherwise. */
export async function toRecoverableSignature(digest: Hex, der: Uint8Array, expected: `0x${string}`): Promise<Signature> {
  const { r, s: rawS } = parseDerSignature(der);
  const s = normalizeLowS(rawS);
  for (const yParity of [0, 1] as const) {
    const sig: Signature = { r: pad32(r), s: pad32(s), yParity };
    const who = await recoverAddress({ hash: digest, signature: sig }).catch(() => null);
    if (who && who.toLowerCase() === expected.toLowerCase()) return sig;
  }
  throw new KmsSignerError('KMS signature does not recover to the expected signer address');
}

export interface KmsAccountOptions {
  client: KmsClientLike;
  keyId: string;
  /** Address configured out of band (pinned); initialization fails if the KMS key differs. */
  expectedAddress: `0x${string}`;
  chainId: number;
  role: 'admission' | 'provisioner';
  timeoutMs?: number;
}

async function withTimeout<T>(ms: number, label: string, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fn(ctrl.signal);
  } catch (e) {
    if (ctrl.signal.aborted) throw new KmsSignerError(`KMS ${label} timed out after ${ms} ms (result unknown; not retried)`, true);
    throw e instanceof KmsSignerError ? e : new KmsSignerError(`KMS ${label} failed: ${e instanceof Error ? e.name : 'unknown error'}`);
  } finally {
    clearTimeout(timer);
  }
}

/** Builds a viem account whose signing operations are delegated to the KMS under the role policy. */
export async function createKmsAccount(o: KmsAccountOptions): Promise<LocalAccount> {
  const timeoutMs = o.timeoutMs ?? 5_000;
  const spki = await withTimeout(timeoutMs, 'GetPublicKey', (signal) => o.client.getPublicKey(o.keyId, signal));
  const address = spkiToAddress(spki);
  if (address.toLowerCase() !== o.expectedAddress.toLowerCase()) {
    throw new KmsSignerError(`KMS ${o.role} key does not match the configured ${o.role} address`);
  }
  const signDigest = async (digest: Hex): Promise<Signature> => {
    const der = await withTimeout(timeoutMs, 'Sign', (signal) => o.client.signDigest(o.keyId, Buffer.from(digest.slice(2), 'hex'), signal));
    return toRecoverableSignature(digest, der, address);
  };
  const account = toAccount({
    address,
    async signMessage() {
      throw new KmsSignerError(`The ${o.role} KMS key does not sign arbitrary messages`);
    },
    async signTransaction(tx, opts) {
      if (o.role !== 'provisioner') throw new KmsSignerError('The admission KMS key never signs transactions');
      const t = tx as TransactionSerializable;
      if (t.type !== 'eip1559') throw new KmsSignerError('Only EIP-1559 transactions are signed');
      if (t.chainId !== o.chainId) throw new KmsSignerError('Transaction chainId does not match the configured chain');
      const serializer = opts?.serializer ?? serializeTransaction;
      const signature = await signDigest(keccak256(await serializer(t)));
      return serializer(t, signature);
    },
    async signTypedData(td) {
      if (o.role !== 'admission') throw new KmsSignerError('The provisioner KMS key never signs typed data');
      const def = td as TypedDataDefinition;
      if (def.primaryType !== 'OrderPermit') throw new KmsSignerError('Only OrderPermit typed data is signed');
      const domainChain = (def.domain as { chainId?: number | bigint } | undefined)?.chainId;
      if (domainChain === undefined || Number(domainChain) !== o.chainId) throw new KmsSignerError('Typed data domain chainId does not match the configured chain');
      const sig = await signDigest(hashTypedData(def));
      return `0x${sig.r.slice(2)}${sig.s.slice(2)}${sig.yParity ? '1c' : '1b'}` as Hex;
    },
  });
  return account as LocalAccount;
}

/** AWS KMS adapter (ECC_SECG_P256K1, SIGN_VERIFY, ECDSA_SHA_256 with MessageType DIGEST). */
export async function createAwsKmsClient(region: string): Promise<KmsClientLike> {
  const { KMSClient, GetPublicKeyCommand, SignCommand } = await import('@aws-sdk/client-kms');
  const client = new KMSClient({ region, maxAttempts: 1 });
  return {
    async getPublicKey(keyId, signal) {
      const out = await client.send(new GetPublicKeyCommand({ KeyId: keyId }), { abortSignal: signal });
      if (out.KeySpec !== 'ECC_SECG_P256K1' || out.KeyUsage !== 'SIGN_VERIFY' || !out.PublicKey) {
        throw new KmsSignerError('KMS key must be ECC_SECG_P256K1 with key usage SIGN_VERIFY');
      }
      return out.PublicKey;
    },
    async signDigest(keyId, digest, signal) {
      if (digest.length !== 32) throw new KmsSignerError('Digest must be 32 bytes');
      const out = await client.send(new SignCommand({ KeyId: keyId, Message: digest, MessageType: 'DIGEST', SigningAlgorithm: 'ECDSA_SHA_256' }), { abortSignal: signal });
      if (!out.Signature) throw new KmsSignerError('KMS returned no signature');
      return out.Signature;
    },
  };
}
