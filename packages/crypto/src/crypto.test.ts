import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { accessKeyCommitment, parseSshPublicKey } from './index';

/** Builds an OpenSSH public key line from a freshly generated test key pair (never stored). */
function opensshFromJwk(kind: 'ed25519' | 'rsa', bits = 3072): string {
  if (kind === 'ed25519') {
    const { publicKey } = generateKeyPairSync('ed25519');
    const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x as string, 'base64url');
    const str = (b: Buffer) => { const l = Buffer.alloc(4); l.writeUInt32BE(b.length); return Buffer.concat([l, b]); };
    return `ssh-ed25519 ${Buffer.concat([str(Buffer.from('ssh-ed25519')), str(raw)]).toString('base64')} test@local`;
  }
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: bits });
  const jwk = publicKey.export({ format: 'jwk' });
  const mpint = (b: Buffer) => ((b[0] as number) & 0x80 ? Buffer.concat([Buffer.from([0]), b]) : b);
  const str = (b: Buffer) => { const l = Buffer.alloc(4); l.writeUInt32BE(b.length); return Buffer.concat([l, b]); };
  const blob = Buffer.concat([str(Buffer.from('ssh-rsa')), str(mpint(Buffer.from(jwk.e as string, 'base64url'))), str(mpint(Buffer.from(jwk.n as string, 'base64url')))]);
  return `ssh-rsa ${blob.toString('base64')}`;
}

describe('SSH public key validation', () => {
  it('accepts ed25519 and computes a stable fingerprint', () => {
    const line = opensshFromJwk('ed25519');
    const k = parseSshPublicKey(line);
    expect(k.algorithm).toBe('ssh-ed25519');
    expect(k.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    expect(parseSshPublicKey(k.openssh).fingerprint).toBe(k.fingerprint);
  });
  it('accepts RSA >= 3072 and rejects 2048', () => {
    expect(parseSshPublicKey(opensshFromJwk('rsa', 3072)).algorithm).toBe('ssh-rsa');
    expect(() => parseSshPublicKey(opensshFromJwk('rsa', 2048))).toThrow(/3072/);
  });
  it('converts a raw 32-byte ed25519 key', () => {
    const k = parseSshPublicKey('0x' + '11'.repeat(32));
    expect(k.openssh.startsWith('ssh-ed25519 ')).toBe(true);
  });
  it('rejects private keys and malformed input', () => {
    expect(() => parseSshPublicKey('-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----')).toThrow(/Private keys/);
    expect(() => parseSshPublicKey('ssh-dss AAAAB3NzaC1kc3MAAACB')).toThrow(/Unsupported/);
    expect(() => parseSshPublicKey('ssh-ed25519 not-base64!!')).toThrow();
    expect(() => parseSshPublicKey('ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA==')).toThrow();
    const line = opensshFromJwk('ed25519');
    expect(() => parseSshPublicKey(line.replace('ssh-ed25519', 'ssh-rsa'))).toThrow(/match/);
    expect(() => parseSshPublicKey(`${line}\n${line}`)).toThrow(/single/);
  });
});

describe('access key commitment', () => {
  it('is deterministic and changes with the X25519 key', () => {
    const blob = parseSshPublicKey('0x' + '22'.repeat(32)).blob;
    const a = accessKeyCommitment(blob);
    expect(a).toMatch(/^0x[0-9a-f]{64}$/);
    expect(accessKeyCommitment(blob)).toBe(a);
    expect(accessKeyCommitment(blob, new Uint8Array(32).fill(1))).not.toBe(a);
    expect(() => accessKeyCommitment(blob, new Uint8Array(31))).toThrow();
  });
});
