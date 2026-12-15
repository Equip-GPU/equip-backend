/**
 * Service interfaces consumed by the UI. Phase 1 provides in-memory mock implementations
 * (`apps/web/src/services/mock/*.mock.ts`); Phase 3 provides API- and chain-backed ones with
 * the same shape, so presentation components do not change.
 */
import type {
  CreditPosition,
  HistoryEntry,
  Instance,
  PaymentMethod,
  ProtocolParams,
  ReferenceGpu,
  RefundDestination,
  Sku,
  StockToken,
  WalletAccount,
} from '../domain';
import type { Quote } from '../calc';

/** Snapshot read by the UI. Implementations must return a new object when anything changes. */
export interface MarketSnapshot {
  skus: readonly Sku[];
  tokens: readonly StockToken[];
  params: ProtocolParams;
  reference: ReferenceGpu;
  referenceOptions: readonly ReferenceGpu[];
  /** Real milliseconds per billed hour (demo clock in mock mode, 3,600,000 in production). */
  hourMs: number;
}

export interface AccountSnapshot {
  wallet: WalletAccount;
  credit: CreditPosition;
  instances: readonly Instance[];
  history: readonly HistoryEntry[];
}

export interface Subscribable<T> {
  getSnapshot(): T;
  subscribe(listener: () => void): () => void;
}

export interface CatalogService extends Subscribable<MarketSnapshot> {
  getSku(id: string): Sku | null;
  /** Snapshot used for server rendering and hydration (the state before any client-side load). */
  getServerSnapshot?: () => MarketSnapshot;
}

export interface CreateOrderInput {
  skuId: string;
  units: number;
  hours: number;
  method: PaymentMethod;
  token: string;
  slippageBps: bigint;
}

export interface OrderResult {
  instance: Instance;
}

export interface StopResult {
  instance: Instance;
  refund: bigint;
  destination: RefundDestination;
}

/** Account, orders and instances. All mutations are simulated in mock mode. */
export interface AccountService extends Subscribable<AccountSnapshot> {
  /** Demo: connects the simulated wallet after the jurisdiction statement. */
  connect(jurisdictionConfirmed: boolean): void;
  disconnect(): void;
  quote(input: CreateOrderInput): Quote | null;
  createOrder(input: CreateOrderInput): OrderResult;
  stopInstance(id: string, destination: RefundDestination): StopResult;
  /** Subscribes to lifecycle notices (instance active, completed) for toasts. */
  onNotice(listener: (notice: ServiceNotice) => void): () => void;
}

export interface ServiceNotice {
  title: string;
  message: string;
  tone: 'info' | 'ok' | 'warn' | 'bad';
}

export interface Services {
  mode: 'mock' | 'live';
  catalog: CatalogService;
  account: AccountService;
}

/* ---- Phase 3 integration ports (interfaces only; no UI in Phase 1) ------------------- */

/** Wallet connection through wagmi connectors (NC-01, ADR-07). */
export interface WalletPort {
  connect(connectorId: string): Promise<{ address: `0x${string}`; chainId: number }>;
  disconnect(): Promise<void>;
  switchChain(chainId: number): Promise<void>;
}

/** Transaction lifecycle tracking (NC-07, SM-PAY). */
export type TxState = 'awaiting-signature' | 'submitted' | 'confirming' | 'confirmed' | 'failed' | 'replaced' | 'dropped';
export interface TxTracker {
  track(hash: `0x${string}`, requiredConfirmations: number, onUpdate: (state: TxState, confirmations: number) => void): () => void;
}

/** Per-order browser key for encrypted credential delivery (ADR-08, NC-09). */
export interface CredentialKeyPort {
  createOrderKey(orderRef: string): Promise<{ publicKey: Uint8Array }>;
  decrypt(orderRef: string, sealed: Uint8Array): Promise<string>;
}
