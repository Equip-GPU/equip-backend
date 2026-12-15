/**
 * Domain types shared by the web app and, from Phase 2, the API. Plain TypeScript only, so the
 * client bundle stays free of runtime validation code; the matching Zod schemas live in
 * `@equip-gpu/shared/schemas` for boundaries that parse untrusted data (API responses, env, jobs).
 * Money fields are bigint base units (ADR-11); see `money/index.ts` for conventions.
 */

export const PAYMENT_METHODS = ['stocks', 'usdg', 'credit'] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

/** Labels used by instance rows, history and dialogs. */
export const PAYMENT_METHOD_LABEL: Record<PaymentMethod, string> = {
  stocks: 'AI stocks',
  usdg: 'USDG',
  credit: 'Credit',
};

/** Data provenance. Anything other than `live` must be labeled as demo data in the UI. */
export type DataSource = 'demo' | 'live';

export interface Sku {
  id: string;
  gpu: string;
  vramGb: number;
  region: string;
  provider: string;
  /** Price per GPU-hour in USDG base units. */
  pricePerHour: bigint;
  available: number;
  total: number;
  vcpu: number;
  ramGb: number;
  disk: string;
  network: string;
  /** Pre-installed software (live listings; null when the SKU does not state it). */
  software?: string | null;
  /** Units held by EQUIP reservations and running orders (live listings). */
  reserved?: number;
  source: DataSource;
}

export interface StockToken {
  symbol: string;
  decimals: 18;
  /** USD price per whole token, 6 decimals. */
  priceUsd: bigint;
  /** Price timestamp (ms since epoch). */
  priceAt: number;
  source: DataSource;
}

/** Protocol and presentation parameters. Demo values are placeholders (OQ-10). */
export interface ProtocolParams {
  feeBps: bigint;
  swapSpreadBps: bigint;
  maxLtvBps: bigint;
  liquidationBps: bigint;
  /** Annual borrow rate in basis points, display only. */
  borrowAprBps: bigint;
  maxUnitsPerOrder: number;
  maxOrderHours: number;
  slippagePresetsBps: bigint[];
  source: DataSource;
}

export interface ReferenceGpu {
  gpu: string;
  label: string;
  pricePerHour: bigint;
  source: DataSource;
}

export interface WalletBalances {
  /** Stock-token balances in 18-decimal base units, keyed by symbol. */
  tokens: Record<string, bigint>;
  /** USDG balance in 6-decimal base units. */
  usdg: bigint;
}

export interface WalletAccount {
  connected: boolean;
  /** Display address. Demo mode uses a non-hex placeholder that cannot be mistaken for a real address. */
  address: string;
  balances: WalletBalances;
  source: DataSource;
}

export interface CreditPosition {
  collateralUsd: bigint;
  debtUsdg: bigint;
  source: DataSource;
}

export const INSTANCE_STATUSES = ['provisioning', 'active', 'completed', 'stopped'] as const;
export type InstanceStatus = (typeof INSTANCE_STATUSES)[number];

export type RefundDestination = 'repay' | 'wallet';

export interface Instance {
  /** Order identifier. Demo orders use the `EQP-D-` prefix. */
  id: string;
  skuId: string;
  gpu: string;
  vramGb: number;
  region: string;
  provider: string;
  units: number;
  hours: number;
  ratePerHour: bigint;
  total: bigint;
  method: PaymentMethod;
  token: string | null;
  tokensSpent: bigint;
  createdAt: number;
  startedAt: number;
  stoppedAt: number | null;
  status: InstanceStatus;
  /** Dispute state. Disputes cannot be opened in Phase 1 (NC-11 deferred); the field is read-only. */
  dispute: 'none' | 'open' | 'resolved';
  source: DataSource;
}

export type HistoryType = 'order' | 'release' | 'refund';

export interface HistoryEntry {
  id: string;
  ts: number;
  type: HistoryType;
  ref: string;
  description: string;
  method: PaymentMethod;
  token: string | null;
  tokens: bigint;
  /** Signed USDG amount: negative for orders, positive for releases and refunds. */
  amount: bigint;
  /** True while the related release is still accruing on the demo clock. */
  live: boolean;
  refundDestination: RefundDestination | null;
  /** Transaction hash once indexed on-chain. Always null for demo data (no fake hashes). */
  txHash: `0x${string}` | null;
  source: DataSource;
}

export type HistoryFilter = 'all' | HistoryType;
export type HistorySortKey = 'ts' | 'amount';
export type SortDir = 'asc' | 'desc';

export const MARKET_SORTS = ['price-asc', 'price-desc', 'vram-desc', 'avail-desc'] as const;
export type MarketSort = (typeof MARKET_SORTS)[number];

export interface MarketFilters {
  /** Free-text search over GPU model, memory, provider and region ("a40", "48 gb"); empty matches all. */
  query: string;
  types: string[];
  region: string;
  /** Minimum GPU memory in GB; 0 matches all. */
  minVram: number;
  /** Maximum price per GPU-hour, USDG base units. */
  maxPrice: bigint;
  availableOnly: boolean;
  sort: MarketSort;
}

export type AvailabilityKind = 'ok' | 'limited' | 'none';
