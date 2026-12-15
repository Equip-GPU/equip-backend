/**
 * Chain configuration (ARCHITECTURE.md §10.1). Chain IDs come from viem's definitions. Read-only
 * verification on 2026-12-02 (docs/evidence/phase-3/chain-verification.json): eth_chainId returned
 * 0x1237 (4663) and 0xb626 (46630) from the public RPCs, `safe` and `finalized` block tags are served
 * on 46630, and Cancun opcodes (PUSH0, TSTORE, TLOAD, MCOPY) execute on both (OQ-60, OQ-61).
 * Real RPC URLs are supplied only through environment variables.
 */
import { robinhood, robinhoodTestnet } from 'viem/chains';

export const ROBINHOOD_MAINNET_ID = robinhood.id; // 4663
export const ROBINHOOD_TESTNET_ID = robinhoodTestnet.id; // 46630
/** Local development chain ID (Anvil default). Used with the SimulatedChain in Phase 2. */
export const LOCAL_CHAIN_ID = 31337;

export interface ChainProfile {
  id: number;
  name: string;
  kind: 'mainnet' | 'testnet' | 'local';
  /** Chain ID and RPC behaviour verified read-only (2026-12-02, OQ-60). */
  verified: boolean;
}

export const CHAIN_PROFILES: Record<number, ChainProfile> = {
  [ROBINHOOD_MAINNET_ID]: { id: ROBINHOOD_MAINNET_ID, name: 'Robinhood Chain', kind: 'mainnet', verified: true },
  [ROBINHOOD_TESTNET_ID]: { id: ROBINHOOD_TESTNET_ID, name: 'Robinhood Chain Testnet', kind: 'testnet', verified: true },
  [LOCAL_CHAIN_ID]: { id: LOCAL_CHAIN_ID, name: 'Local chain (Anvil or simulated)', kind: 'local', verified: true },
};

export function chainProfile(chainId: number): ChainProfile {
  const p = CHAIN_PROFILES[chainId];
  if (!p) throw new Error(`Unsupported chain ID ${chainId}`);
  return p;
}

/** Confirmation policy inputs (ARCHITECTURE.md §10.4). All values come from configuration. */
export interface ConfirmationPolicy {
  indexerConfirmations: number;
  provisionDelayMs: number;
  highValueUsdg: bigint;
}

/** Highest block the indexer may process: latest − confirmations (never beyond). */
export function safeHead(latest: bigint, confirmations: number): bigint {
  const h = latest - BigInt(confirmations);
  return h < 0n ? -1n : h;
}
