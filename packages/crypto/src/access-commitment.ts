/**
 * Access-key commitment (ARCHITECTURE.md §14.7, PROPOSED interface OQ-14/OQ-58):
 * accessKeyCommitment = keccak256(sshPublicKeyBlob ‖ optional x25519PublicKey). It binds an order
 * and its permit to the buyer's access keys without publishing them on-chain.
 */
import { concatHex, keccak256, toHex, type Hex } from 'viem';

export function accessKeyCommitment(sshKeyBlob: Uint8Array, x25519PublicKey?: Uint8Array): Hex {
  if (sshKeyBlob.length === 0) throw new Error('SSH key blob is required');
  if (x25519PublicKey !== undefined && x25519PublicKey.length !== 32) throw new Error('X25519 public key must be 32 bytes');
  const parts: Hex[] = [toHex(sshKeyBlob)];
  if (x25519PublicKey) parts.push(toHex(x25519PublicKey));
  return keccak256(concatHex(parts));
}
