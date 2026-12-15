/**
 * EIP-712 OrderPermit, interface candidate-v1 (ARCHITECTURE.md §6.13, ADR-42, ADR-64). Signed by the
 * dedicated ADMISSION_SIGNER (never the provisioner key) and verified on-chain by GpuEscrow on every
 * order-creation entry point. The struct and domain are unchanged from the Phase 2 provisional
 * schema; candidate-v1 is the developer-instructed baseline for local and testnet use. The production
 * interface remains PROVISIONAL until Head Developer approval (OQ-58) and audit.
 *
 * On-chain rules mirrored here: valid while block.timestamp <= expiry; nonce single use per escrow
 * proxy; buyer, skuId, units, durationSeconds, maxPrice, paymentPath and tokenIn must equal the call
 * (tokenIn is the zero address for the direct path); reservationId and accessKeyCommitment are
 * bound by the signature.
 *
 * Unit semantics: `maxPrice` is the maximum price per unit-hour in USDG base units (6 decimals),
 * matching `maxPricePerUnitHour` in createOrder. `durationSeconds` = hours × 3600. `expiry` is a
 * UNIX timestamp in seconds compared with block.timestamp on-chain.
 */
import { hashTypedData, recoverTypedDataAddress, type Hex, type LocalAccount } from 'viem';

export const PERMIT_SCHEMA = 'EQUIP-OrderPermit-candidate-v1';
export const PERMIT_DOMAIN_NAME = 'EQUIP GpuEscrow';
export const PERMIT_DOMAIN_VERSION = '1';

export const ORDER_PERMIT_TYPES = {
  OrderPermit: [
    { name: 'buyer', type: 'address' },
    { name: 'skuId', type: 'bytes32' },
    { name: 'units', type: 'uint16' },
    { name: 'durationSeconds', type: 'uint32' },
    { name: 'maxPrice', type: 'uint256' },
    { name: 'reservationId', type: 'bytes32' },
    { name: 'nonce', type: 'uint256' },
    { name: 'accessKeyCommitment', type: 'bytes32' },
    { name: 'paymentPath', type: 'uint8' },
    { name: 'tokenIn', type: 'address' },
    { name: 'expiry', type: 'uint64' },
  ],
} as const;

export interface OrderPermitMessage {
  buyer: `0x${string}`;
  skuId: Hex;
  units: number;
  durationSeconds: number;
  maxPrice: bigint;
  reservationId: Hex;
  nonce: bigint;
  accessKeyCommitment: Hex;
  paymentPath: number;
  tokenIn: `0x${string}`;
  expiry: bigint;
}

export interface PermitDomain {
  name: string;
  version: string;
  chainId: number;
  verifyingContract: `0x${string}`;
}

export const permitDomain = (chainId: number, verifyingContract: `0x${string}`): PermitDomain => ({
  name: PERMIT_DOMAIN_NAME, version: PERMIT_DOMAIN_VERSION, chainId, verifyingContract,
});

export function permitTypedData(domain: PermitDomain, message: OrderPermitMessage) {
  return { domain, types: ORDER_PERMIT_TYPES, primaryType: 'OrderPermit' as const, message };
}

export function permitHash(domain: PermitDomain, message: OrderPermitMessage): Hex {
  return hashTypedData(permitTypedData(domain, message));
}

/** Signs a permit with a local account (tests and ephemeral local signer only). */
export async function signPermit(account: LocalAccount, domain: PermitDomain, message: OrderPermitMessage): Promise<Hex> {
  return account.signTypedData(permitTypedData(domain, message));
}

export type PermitVerification =
  | { ok: true; signer: `0x${string}` }
  | { ok: false; reason: 'WRONG_CHAIN' | 'WRONG_CONTRACT' | 'WRONG_DOMAIN' | 'EXPIRED' | 'BAD_SIGNATURE' | 'WRONG_SIGNER' | 'FIELD_MISMATCH' };

/**
 * Off-chain verification mirroring what GpuEscrow candidate-v1 enforces (§9.3.1). On-chain admission
 * is authoritative; this check lets the backend reject bad permits before they reach a wallet.
 */
export async function verifyPermit(args: {
  domain: PermitDomain;
  message: OrderPermitMessage;
  signature: Hex;
  expected: { chainId: number; verifyingContract: `0x${string}`; signer: `0x${string}`; nowSeconds: bigint; call?: Partial<OrderPermitMessage> };
}): Promise<PermitVerification> {
  const { domain, message, signature, expected } = args;
  if (domain.chainId !== expected.chainId) return { ok: false, reason: 'WRONG_CHAIN' };
  if (domain.verifyingContract.toLowerCase() !== expected.verifyingContract.toLowerCase()) return { ok: false, reason: 'WRONG_CONTRACT' };
  if (domain.name !== PERMIT_DOMAIN_NAME || domain.version !== PERMIT_DOMAIN_VERSION) return { ok: false, reason: 'WRONG_DOMAIN' };
  if (message.expiry < expected.nowSeconds) return { ok: false, reason: 'EXPIRED' };
  if (expected.call) {
    for (const [k, v] of Object.entries(expected.call)) {
      const actual = message[k as keyof OrderPermitMessage];
      const norm = (x: unknown) => (typeof x === 'string' ? x.toLowerCase() : x);
      if (norm(actual) !== norm(v)) return { ok: false, reason: 'FIELD_MISMATCH' };
    }
  }
  let signer: `0x${string}`;
  try {
    signer = await recoverTypedDataAddress({ ...permitTypedData(domain, message), signature });
  } catch {
    return { ok: false, reason: 'BAD_SIGNATURE' };
  }
  if (signer.toLowerCase() !== expected.signer.toLowerCase()) return { ok: false, reason: 'WRONG_SIGNER' };
  return { ok: true, signer };
}
