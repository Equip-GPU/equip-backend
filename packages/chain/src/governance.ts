/**
 * Safe v1.4.1 and TimelockController transaction tooling (Phase 4 gap G7, P4-08, ADR-81).
 *
 * Pure functions: build timelock schedule/execute/cancel calls, compute the timelock operation id, the
 * Safe transaction hash (EIP-712, bound to chain id, Safe address and Safe nonce), verify owner
 * signatures (sorted, unique, owners only, threshold met) and decode payloads into readable form so
 * every signer can inspect exactly what they sign. Signing itself happens on each owner's own device
 * (`cast wallet sign --no-hash <safeTxHash> --account <owner>` or a hardware wallet); no key ever
 * passes through this code. Executing is a separate human action.
 */
import {
  concat,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  hashTypedData,
  keccak256,
  recoverAddress,
  type Address,
  type Hex,
} from 'viem';
import { gpuEscrowAbi, payRouterAbi, providerRegistryAbi, timelockControllerAbi } from './abi';

export const ZERO_BYTES32 = `0x${'00'.repeat(32)}` as Hex;

export interface TimelockCall { target: Address; value: bigint; data: Hex; predecessor: Hex; salt: Hex }

/** OpenZeppelin TimelockController.hashOperation. */
export function timelockOperationId(c: TimelockCall): Hex {
  return keccak256(encodeAbiParameters(
    [{ type: 'address' }, { type: 'uint256' }, { type: 'bytes' }, { type: 'bytes32' }, { type: 'bytes32' }],
    [getAddress(c.target), c.value, c.data, c.predecessor, c.salt],
  ));
}

export const encodeTimelockSchedule = (c: TimelockCall, delay: bigint): Hex =>
  encodeFunctionData({ abi: timelockControllerAbi, functionName: 'schedule', args: [getAddress(c.target), c.value, c.data, c.predecessor, c.salt, delay] });
export const encodeTimelockExecute = (c: TimelockCall): Hex =>
  encodeFunctionData({ abi: timelockControllerAbi, functionName: 'execute', args: [getAddress(c.target), c.value, c.data, c.predecessor, c.salt] });
export const encodeTimelockCancel = (id: Hex): Hex => encodeFunctionData({ abi: timelockControllerAbi, functionName: 'cancel', args: [id] });

/** Several calls executed atomically as one timelock operation (scheduleBatch/executeBatch). */
export interface TimelockBatch { targets: Address[]; values: bigint[]; payloads: Hex[]; predecessor: Hex; salt: Hex }

/** OpenZeppelin TimelockController.hashOperationBatch. */
export function timelockBatchOperationId(b: TimelockBatch): Hex {
  if (b.targets.length === 0 || b.targets.length !== b.values.length || b.targets.length !== b.payloads.length) throw new Error('batch length mismatch');
  return keccak256(encodeAbiParameters(
    [{ type: 'address[]' }, { type: 'uint256[]' }, { type: 'bytes[]' }, { type: 'bytes32' }, { type: 'bytes32' }],
    [b.targets.map((t) => getAddress(t)), b.values, b.payloads, b.predecessor, b.salt],
  ));
}
export const encodeTimelockScheduleBatch = (b: TimelockBatch, delay: bigint): Hex =>
  encodeFunctionData({ abi: timelockControllerAbi, functionName: 'scheduleBatch', args: [b.targets.map((t) => getAddress(t)), b.values, b.payloads, b.predecessor, b.salt, delay] });
export const encodeTimelockExecuteBatch = (b: TimelockBatch): Hex =>
  encodeFunctionData({ abi: timelockControllerAbi, functionName: 'executeBatch', args: [b.targets.map((t) => getAddress(t)), b.values, b.payloads, b.predecessor, b.salt] });

/** Safe transaction (operation 0 = CALL; DELEGATECALL is refused by this tooling). */
export interface SafeTx {
  to: Address; value: bigint; data: Hex; operation: 0;
  safeTxGas: bigint; baseGas: bigint; gasPrice: bigint; gasToken: Address; refundReceiver: Address; nonce: bigint;
}

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000' as Address;

export function safeTx(to: Address, data: Hex, nonce: bigint, value = 0n): SafeTx {
  return { to: getAddress(to), value, data, operation: 0, safeTxGas: 0n, baseGas: 0n, gasPrice: 0n, gasToken: ZERO_ADDRESS, refundReceiver: ZERO_ADDRESS, nonce };
}

const SAFE_TX_TYPES = {
  SafeTx: [
    { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'data', type: 'bytes' }, { name: 'operation', type: 'uint8' },
    { name: 'safeTxGas', type: 'uint256' }, { name: 'baseGas', type: 'uint256' }, { name: 'gasPrice', type: 'uint256' },
    { name: 'gasToken', type: 'address' }, { name: 'refundReceiver', type: 'address' }, { name: 'nonce', type: 'uint256' },
  ],
} as const;

/** Safe v1.4.1 getTransactionHash: EIP-712 with domain {chainId, verifyingContract}. */
export function safeTxHash(chainId: number, safe: Address, tx: SafeTx): Hex {
  if (tx.operation !== 0) throw new Error('DELEGATECALL Safe transactions are refused');
  return hashTypedData({ domain: { chainId, verifyingContract: getAddress(safe) }, types: SAFE_TX_TYPES, primaryType: 'SafeTx', message: tx });
}

export interface OwnerSignature { signer: Address; signature: Hex }

/**
 * Verifies ECDSA owner signatures over `hash` (produced with `cast wallet sign --no-hash`, v = 27/28) and
 * returns them packed in ascending signer order as Safe expects. Refuses non-owners, duplicates, a
 * signature that does not recover to its declared signer, and fewer signatures than the threshold.
 */
export async function packSafeSignatures(hash: Hex, sigs: OwnerSignature[], owners: Address[], threshold: number): Promise<Hex> {
  const ownerSet = new Set(owners.map((o) => getAddress(o)));
  const seen = new Set<Address>();
  const verified: Array<{ signer: Address; sig: Hex }> = [];
  for (const s of sigs) {
    const signer = getAddress(s.signer);
    if (!ownerSet.has(signer)) throw new Error(`${signer} is not an owner of this Safe`);
    if (seen.has(signer)) throw new Error(`duplicate signature from ${signer}`);
    if (!/^0x[0-9a-fA-F]{130}$/.test(s.signature)) throw new Error(`signature from ${signer} is not 65 bytes`);
    const v = Number.parseInt(s.signature.slice(130, 132), 16);
    if (v !== 27 && v !== 28) throw new Error(`signature from ${signer} must be a plain ECDSA signature over the hash (v 27/28)`);
    const recovered = await recoverAddress({ hash, signature: s.signature });
    if (recovered !== signer) throw new Error(`signature does not recover to ${signer}`);
    seen.add(signer);
    verified.push({ signer, sig: s.signature });
  }
  if (verified.length < threshold) throw new Error(`need ${threshold} owner signatures, have ${verified.length}`);
  verified.sort((a, b) => (BigInt(a.signer) < BigInt(b.signer) ? -1 : 1));
  return concat(verified.map((x) => x.sig));
}

const KNOWN = [
  { name: 'GpuEscrow', abi: gpuEscrowAbi },
  { name: 'PayRouter', abi: payRouterAbi },
  { name: 'ProviderRegistry', abi: providerRegistryAbi },
  { name: 'TimelockController', abi: timelockControllerAbi },
] as const;

const show = (v: unknown): unknown => (typeof v === 'bigint' ? v.toString() : Array.isArray(v) ? v.map(show) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, show(x)])) : v);

/** Human-readable decoding of a governance call, recursing into timelock schedule/execute payloads. */
export function describeCall(data: Hex, depth = 0): { contract: string; function: string; args: unknown; inner?: unknown } {
  for (const k of KNOWN) {
    try {
      const d = decodeFunctionData({ abi: k.abi as typeof gpuEscrowAbi, data });
      const out: { contract: string; function: string; args: unknown; inner?: unknown } = { contract: k.name, function: d.functionName, args: show(d.args) };
      if (k.name === 'TimelockController' && ((d.functionName as string) === 'schedule' || (d.functionName as string) === 'execute')) {
        const inner = (d.args as unknown as readonly unknown[] | undefined)?.[2] as Hex | undefined;
        if (inner && depth < 2) out.inner = describeCall(inner, depth + 1);
      }
      if (k.name === 'TimelockController' && ((d.functionName as string) === 'scheduleBatch' || (d.functionName as string) === 'executeBatch')) {
        const a = d.args as unknown as readonly unknown[];
        const targets = a[0] as readonly Address[];
        const payloads = a[2] as readonly Hex[];
        if (depth < 2) out.inner = payloads.map((pl, i) => ({ target: targets[i], ...describeCall(pl, depth + 1) }));
      }
      return out;
    } catch {
      // try the next ABI
    }
  }
  return { contract: 'unknown', function: data.slice(0, 10), args: data };
}
