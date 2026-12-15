/**
 * Deterministic EQUIP resource names: `equip-{env}-{chainId}-{escrowTag}-{orderId}`.
 * Any other prefix is foreign: reconciliation never treats such a resource as managed and never
 * terminates it.
 * Names are lookup aids only, not proof of idempotency or ownership (FR-PRV-09). The namespace
 * includes environment, chain and escrow so deployments never collide.
 */
import type { ManagedRef } from './types';

const NAME_RE = /^equip-([a-z0-9]{1,12})-([0-9]{1,10})-([0-9a-f]{8})-([0-9]{1,78})$/;

export function escrowTagOf(escrow: string): string {
  if (!/^0x[0-9a-fA-F]{40}$/.test(escrow)) throw new Error('Invalid escrow address');
  return escrow.slice(2, 10).toLowerCase();
}

export function managedName(ref: ManagedRef): string {
  if (!/^[a-z0-9]{1,12}$/.test(ref.env)) throw new Error('Invalid environment tag');
  return `equip-${ref.env}-${ref.chainId}-${ref.escrowTag}-${ref.onchainOrderId.toString()}`;
}

export function parseManagedName(name: string): ManagedRef | null {
  const m = NAME_RE.exec(name);
  if (!m) return null;
  return { env: m[1] as string, chainId: Number(m[2]), escrowTag: m[3] as string, onchainOrderId: BigInt(m[4] as string) };
}

export const sameNamespace = (a: ManagedRef, b: Pick<ManagedRef, 'env' | 'chainId' | 'escrowTag'>): boolean =>
  a.env === b.env && a.chainId === b.chainId && a.escrowTag === b.escrowTag;

export const sameRef = (a: ManagedRef, b: ManagedRef): boolean => sameNamespace(a, b) && a.onchainOrderId === b.onchainOrderId;
