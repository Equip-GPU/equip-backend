/**
 * SSH public key validation (ARCHITECTURE.md §14.7, ADR-45). EQUIP only ever accepts a buyer's
 * public key; anything that resembles a private key is rejected. Supported algorithms:
 * ssh-ed25519 (preferred), ecdsa-sha2-nistp256/384/521 and ssh-rsa with a modulus of at least
 * 3072 bits. A raw 32-byte ed25519 key (0x-hex) is converted to OpenSSH format.
 */
import { createHash } from 'node:crypto';

export const SSH_ALGORITHMS = ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'ssh-rsa'] as const;
export type SshAlgorithm = (typeof SSH_ALGORITHMS)[number];

export interface ParsedSshKey {
  algorithm: SshAlgorithm;
  /** Canonical OpenSSH line without comment: `<algorithm> <base64>`. */
  openssh: string;
  /** Wire-format key blob. */
  blob: Uint8Array;
  /** OpenSSH-style fingerprint `SHA256:<base64 without padding>`. */
  fingerprint: string;
}

export class SshKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SshKeyError';
  }
}

const PRIVATE_KEY_MARKERS = [/PRIVATE KEY/i, /^-----BEGIN/m, /openssh-key-v1/, /PuTTY-User-Key-File/i, /^b3BlbnNzaC1rZXktdjE/m];
const ECDSA_CURVES: Record<string, { curve: string; pointLength: number }> = {
  'ecdsa-sha2-nistp256': { curve: 'nistp256', pointLength: 65 },
  'ecdsa-sha2-nistp384': { curve: 'nistp384', pointLength: 97 },
  'ecdsa-sha2-nistp521': { curve: 'nistp521', pointLength: 133 },
};
const MIN_RSA_BITS = 3072;

class WireReader {
  private offset = 0;
  constructor(private readonly buf: Buffer) {}
  readString(): Buffer {
    if (this.offset + 4 > this.buf.length) throw new SshKeyError('Truncated key blob');
    const len = this.buf.readUInt32BE(this.offset);
    this.offset += 4;
    if (len > 16_384 || this.offset + len > this.buf.length) throw new SshKeyError('Invalid length in key blob');
    const out = this.buf.subarray(this.offset, this.offset + len);
    this.offset += len;
    return out;
  }
  done(): boolean {
    return this.offset === this.buf.length;
  }
}

function encodeString(data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  return Buffer.concat([len, data]);
}

/** Converts a raw 32-byte ed25519 public key into OpenSSH wire format. */
export function ed25519RawToBlob(raw: Uint8Array): Buffer {
  if (raw.length !== 32) throw new SshKeyError('Raw ed25519 key must be 32 bytes');
  return Buffer.concat([encodeString(Buffer.from('ssh-ed25519')), encodeString(Buffer.from(raw))]);
}

export function fingerprintOf(blob: Uint8Array): string {
  return 'SHA256:' + createHash('sha256').update(blob).digest('base64').replace(/=+$/, '');
}

function rsaModulusBits(n: Buffer): number {
  let i = 0;
  while (i < n.length && n[i] === 0) i++;
  if (i >= n.length) return 0;
  const first = n[i] as number;
  return (n.length - i - 1) * 8 + (32 - Math.clz32(first));
}

/** Parses and validates an SSH public key. Throws `SshKeyError` with a safe message on failure. */
export function parseSshPublicKey(input: string): ParsedSshKey {
  if (typeof input !== 'string') throw new SshKeyError('Key must be a string');
  const text = input.trim();
  if (text.length === 0 || text.length > 16_384) throw new SshKeyError('Key is empty or too long');
  for (const marker of PRIVATE_KEY_MARKERS) {
    if (marker.test(text)) throw new SshKeyError('Private keys are never accepted; provide the public key only');
  }
  if (/^0x[0-9a-fA-F]{64}$/.test(text)) {
    const blob = ed25519RawToBlob(Buffer.from(text.slice(2), 'hex'));
    return { algorithm: 'ssh-ed25519', openssh: `ssh-ed25519 ${blob.toString('base64')}`, blob, fingerprint: fingerprintOf(blob) };
  }
  if (/[\r\n]/.test(text)) throw new SshKeyError('Provide a single public key line');
  const parts = text.split(/\s+/);
  const [algo, b64] = parts;
  if (!algo || !b64) throw new SshKeyError('Expected "<algorithm> <base64> [comment]"');
  if (!(SSH_ALGORITHMS as readonly string[]).includes(algo)) throw new SshKeyError(`Unsupported key algorithm: ${algo.slice(0, 40)}`);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) throw new SshKeyError('Key body is not valid base64');
  const blob = Buffer.from(b64, 'base64');
  const reader = new WireReader(blob);
  const embedded = reader.readString().toString('latin1');
  if (embedded !== algo) throw new SshKeyError('Key algorithm does not match the key body');
  if (algo === 'ssh-ed25519') {
    const key = reader.readString();
    if (key.length !== 32) throw new SshKeyError('Invalid ed25519 key length');
  } else if (algo === 'ssh-rsa') {
    const e = reader.readString();
    const n = reader.readString();
    if (e.length === 0 || e.length > 8) throw new SshKeyError('Invalid RSA exponent');
    if (rsaModulusBits(n) < MIN_RSA_BITS) throw new SshKeyError(`RSA keys must be at least ${MIN_RSA_BITS} bits; ed25519 is preferred`);
  } else {
    const spec = ECDSA_CURVES[algo];
    if (!spec) throw new SshKeyError('Unsupported ECDSA curve');
    const curve = reader.readString().toString('latin1');
    const point = reader.readString();
    if (curve !== spec.curve || point.length !== spec.pointLength || point[0] !== 0x04) throw new SshKeyError('Invalid ECDSA public key');
  }
  if (!reader.done()) throw new SshKeyError('Unexpected trailing data in key blob');
  return { algorithm: algo as SshAlgorithm, openssh: `${algo} ${blob.toString('base64')}`, blob, fingerprint: fingerprintOf(blob) };
}
