/**
 * Transport used by the signer manager. Implementations: SimulatedChain (deterministic tests) and
 * `viemSignerTransport` (CHAIN_MODE=rpc on local Anvil or an authorized testnet, ./viem.ts). The
 * transport only broadcasts transactions that were signed and persisted beforehand.
 */
import type { Hex } from 'viem';

export interface TxReceiptView {
  status: 'success' | 'reverted';
  blockNumber: bigint;
  blockHash: Hex;
}

export interface TxView {
  hash: Hex;
  nonce: number;
  from: `0x${string}`;
  blockNumber: bigint | null;
}

export interface SignerTransport {
  getChainId(): Promise<number>;
  getTransactionCount(address: `0x${string}`, tag: 'pending' | 'latest'): Promise<number>;
  sendRawTransaction(raw: Hex): Promise<Hex>;
  getTransactionReceipt(hash: Hex): Promise<TxReceiptView | null>;
  getTransaction(hash: Hex): Promise<TxView | null>;
  estimateFees(): Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }>;
  /** Optional gas estimation (real RPC). The signer falls back to its configured limit when absent. */
  estimateGas?(tx: { from: `0x${string}`; to: `0x${string}`; data: Hex }): Promise<bigint>;
}
