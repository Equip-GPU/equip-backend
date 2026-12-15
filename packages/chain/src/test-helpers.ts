/**
 * Test-only helpers for building a SimulatedChain with explicit fixture parameters. Keys are generated
 * per run with viem's generatePrivateKey and never persisted.
 */
import { encodeFunctionData, keccak256, toHex, type Hex, type LocalAccount } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { gpuEscrowAbi, PAYMENT_PATH } from './abi';
import { permitDomain, signPermit, type OrderPermitMessage } from './permit';
import { SimulatedChain } from './simulated-chain';

export const FIXTURE_ESCROW = '0x5100000000000000000000000000000000000e5c' as const;
export const FIXTURE_TREASURY = '0x5100000000000000000000000000000000000f01' as const;
export const FIXTURE_PAYOUT = '0x5100000000000000000000000000000000000f02' as const;
export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000' as const;

export function freshAccount(): LocalAccount {
  return privateKeyToAccount(generatePrivateKey());
}

export function makeChain(overrides: Partial<ConstructorParameters<typeof SimulatedChain>[0]> = {}) {
  return new SimulatedChain({
    chainId: 31337, escrow: FIXTURE_ESCROW, treasury: FIXTURE_TREASURY,
    feeBps: 800, billingMode: 'minute', startTimeoutSeconds: 1800n, disputeWindowSeconds: 86_400n, releaseDelaySeconds: 3600n,
    genesisTimestamp: 1_800_000_000n, ...overrides,
  });
}

export const skuIdOf = (name: string): Hex => keccak256(toHex(name));

export async function permitFor(signer: LocalAccount, chain: SimulatedChain, p: { buyer: `0x${string}`; skuId: Hex; units: number; hours: number; maxPrice: bigint; nonce: bigint; expiry?: bigint }) {
  const message: OrderPermitMessage = {
    buyer: p.buyer, skuId: p.skuId, units: p.units, durationSeconds: p.hours * 3600, maxPrice: p.maxPrice,
    reservationId: keccak256(toHex(`res-${p.nonce}`)), nonce: p.nonce, accessKeyCommitment: keccak256(toHex('ssh')),
    paymentPath: PAYMENT_PATH.direct, tokenIn: ZERO_ADDRESS, expiry: p.expiry ?? chain.timestamp + 600n,
  };
  const signature = await signPermit(signer, permitDomain(chain.options.chainId, chain.options.escrow), message);
  return { message, signature };
}

export function createOrderData(p: { skuId: Hex; units: number; hours: number; maxPrice: bigint; message: OrderPermitMessage; signature: Hex }): Hex {
  return encodeFunctionData({ abi: gpuEscrowAbi, functionName: 'createOrder', args: [p.skuId, p.units, p.hours, p.maxPrice, p.message, p.signature] });
}
