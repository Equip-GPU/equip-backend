/**
 * Injected chain interfaces. The worker never talks to RPC directly: it uses these interfaces so
 * tests and the local demo run against the deterministic SimulatedChain, and Phase 3 plugs in viem
 * clients against real RPC.
 */
import type { Hex, PublicClient } from 'viem';

export interface BlockHeader {
  number: bigint;
  hash: Hex;
  parentHash: Hex;
  timestamp: bigint;
}

export interface RawLog {
  address: `0x${string}`;
  blockNumber: bigint;
  blockHash: Hex;
  transactionHash: Hex;
  logIndex: number;
  topics: Hex[];
  data: Hex;
}

export class RangeTooLargeError extends Error {
  constructor() {
    super('Block range too large for the RPC provider');
    this.name = 'RangeTooLargeError';
  }
}

export interface ChainReader {
  getChainId(): Promise<number>;
  getBlockNumber(): Promise<bigint>;
  getBlock(number: bigint): Promise<BlockHeader | null>;
  getLogs(args: { fromBlock: bigint; toBlock: bigint; addresses: `0x${string}`[] }): Promise<RawLog[]>;
}

/** Authoritative escrow order view read from contract state (never from the database). */
export interface EscrowOrderView {
  orderId: bigint;
  buyer: `0x${string}`;
  skuId: Hex;
  status: 'None' | 'Pending' | 'Active' | 'Stopped' | 'Completed' | 'Cancelled' | 'Disputed' | 'Resolved';
  units: number;
  hours: number;
  amount: bigint;
  createdAt: bigint;
  startedAt: bigint;
  endedAt: bigint;
  released: bigint;
  refunded: bigint;
  /** Candidate-v1 snapshot fields (present for real contracts; optional for the simulator). */
  billed?: bigint;
  effectiveEnd?: bigint;
  payout?: `0x${string}`;
  treasury?: `0x${string}`;
  feeBps?: number;
  permitNonce?: bigint;
  accessKeyCommitment?: Hex;
  source?: number;
}

export interface OrderStateReader {
  readOrder(escrow: `0x${string}`, orderId: bigint): Promise<EscrowOrderView | null>;
  /** Latest block timestamp, used for chain-time comparisons (expiry, permit validity). */
  latestTimestamp(): Promise<bigint>;
}

/** viem-backed log and block reader (CHAIN_MODE=rpc). */
export function viemChainReader(client: PublicClient): ChainReader {
  return {
    getChainId: () => client.getChainId(),
    getBlockNumber: () => client.getBlockNumber(),
    async getBlock(number) {
      const b = await client.getBlock({ blockNumber: number }).catch(() => null);
      if (!b || b.hash === null || b.number === null) return null;
      return { number: b.number, hash: b.hash, parentHash: b.parentHash, timestamp: b.timestamp };
    },
    async getLogs({ fromBlock, toBlock, addresses }) {
      try {
        const logs = await client.getLogs({ fromBlock, toBlock, address: addresses });
        return logs.flatMap((l) => (l.blockHash && l.transactionHash && l.blockNumber !== null && l.logIndex !== null
          ? [{ address: l.address, blockNumber: l.blockNumber, blockHash: l.blockHash, transactionHash: l.transactionHash, logIndex: l.logIndex, topics: [...l.topics] as Hex[], data: l.data }]
          : []));
      } catch (e) {
        if (e instanceof Error && /range|too many|limit/i.test(e.message)) throw new RangeTooLargeError();
        throw e;
      }
    },
  };
}
