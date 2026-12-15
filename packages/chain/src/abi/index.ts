/**
 * Contract ABIs and enums for interface candidate-v1 (ARCHITECTURE.md §9, ADR-64).
 *
 * ABIs are generated from the Solidity sources (`generated.ts`, `pnpm chain:abi`). Candidate-v1 is
 * the developer-instructed baseline for local Anvil and Robinhood testnet 46630 work (2026-12-02).
 * The production interface remains PROVISIONAL until the Head Developer approves it (OQ-58) and an
 * independent audit is complete. It supersedes the Phase 2 handwritten `provisional-phase2-1` ABI.
 */
export * from './generated';

/** Escrow status enum, same order as `IGpuEscrowTypes.Status`. */
export const ESCROW_STATUS = ['None', 'Pending', 'Active', 'Stopped', 'Completed', 'Cancelled', 'Disputed', 'Resolved'] as const;
/** Stop reason enum, same order as `IGpuEscrowTypes.StopReason`. */
export const STOP_REASON = ['User', 'ProviderFailure', 'Expiry'] as const;
/** Order source enum, same order as `IGpuEscrowTypes.Source`. */
export const ORDER_SOURCE = ['Direct', 'Router', 'Credit'] as const;
/** OrderPermit `paymentPath` values; must equal the entry point's source. */
export const PAYMENT_PATH = { direct: 0, router: 1, credit: 2 } as const;

/** Escrow events consumed by the indexer. */
export const ESCROW_EVENT_NAMES = [
  'OrderCreated', 'OrderStarted', 'Released', 'OrderStopped', 'OrderCompleted', 'OrderCancelled', 'DisputeOpened', 'DisputeResolved',
  'CompensationShortfall', 'PaymentDeferred', 'OwedWithdrawn',
] as const;
export type EscrowEventName = (typeof ESCROW_EVENT_NAMES)[number];

/** Router events consumed by the indexer. */
export const ROUTER_EVENT_NAMES = ['PaidWithToken'] as const;
/** Registry events consumed by the indexer. */
export const REGISTRY_EVENT_NAMES = ['ProviderRegistered', 'PayoutChanged', 'ProviderDeactivated', 'ProviderActivated', 'SkuSet'] as const;
