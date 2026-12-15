/**
 * Typed contract-call descriptors returned to the wallet (the API never signs user transactions,
 * ARCHITECTURE.md §6.6). `provisional` stays true while the production interface is not approved
 * (OQ-58); `abiVersion` identifies the generated candidate ABI the calldata was encoded with.
 */
import { encodeFunctionData, type Hex } from 'viem';
import { ABI_VERSION, gpuEscrowAbi, payRouterAbi } from './abi';
import type { OrderPermitMessage } from './permit';

export interface CallDescriptor {
  chainId: number;
  to: `0x${string}`;
  functionName: string;
  args: unknown[];
  value: bigint;
  data: Hex;
  provisional: boolean;
  abiVersion: string;
}

export function escrowCall(chainId: number, escrow: `0x${string}`, functionName: string, args: unknown[]): CallDescriptor {
  const data = encodeFunctionData({ abi: gpuEscrowAbi, functionName, args } as never);
  return { chainId, to: escrow, functionName, args, value: 0n, data, provisional: true, abiVersion: ABI_VERSION };
}

/** PayRouter call descriptor (stock-token payment, swap into USDG, then escrow order). */
export function routerCall(chainId: number, router: `0x${string}`, functionName: string, args: unknown[]): CallDescriptor {
  const data = encodeFunctionData({ abi: payRouterAbi, functionName, args } as never);
  return { chainId, to: router, functionName, args, value: 0n, data, provisional: true, abiVersion: ABI_VERSION };
}

export const createOrderCall = (chainId: number, escrow: `0x${string}`, p: { skuId: Hex; units: number; hours: number; maxPricePerUnitHour: bigint; permit: OrderPermitMessage; signature: Hex }) =>
  escrowCall(chainId, escrow, 'createOrder', [p.skuId, p.units, p.hours, p.maxPricePerUnitHour, p.permit, p.signature]);
