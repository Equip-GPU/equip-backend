/**
 * HTTP API contract schemas (`@equip-gpu/shared/api`), shared by the Fastify API, the OpenAPI document
 * and the Phase 3 frontend client. JSON-safe: base-unit amounts are decimal strings (`Uint`), never
 * JavaScript numbers. Field semantics follow ARCHITECTURE.md §8.
 */
import { z } from 'zod';
import { BILLING_MODES } from '../billing';
import {
  DISPUTE_STATES, ESCROW_STATES, INSTANCE_STATES, ORDER_STATES, PAY_STATES, RESERVATION_STATES,
} from '../state';

// ---------------------------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------------------------

/** Unsigned integer in base units as a decimal string (max uint256 width). */
export const Uint = z.string().regex(/^(0|[1-9][0-9]{0,77})$/, 'Expected a non-negative integer string');
/** EVM address, normalized to lowercase. */
export const Address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, 'Expected a 20-byte hex address').transform((v) => v.toLowerCase() as `0x${string}`);
export const Hash32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/, 'Expected a 32-byte hex value').transform((v) => v.toLowerCase() as `0x${string}`);
export const Hex = z.string().regex(/^0x([0-9a-fA-F]{2})*$/, 'Expected 0x-prefixed even-length hex');
export const IsoDateTime = z.string().datetime({ offset: false });
export const Uuid = z.string().uuid();
export const Cursor = z.string().max(512).regex(/^[A-Za-z0-9_-]+$/);
export const ChainId = z.number().int().positive();

export const ERROR_CODES = ['UNAUTHENTICATED', 'FORBIDDEN', 'VALIDATION_FAILED', 'RATE_LIMITED', 'GEO_RESTRICTED', 'NOT_FOUND',
  'SKU_UNAVAILABLE', 'QUOTE_EXPIRED', 'QUOTE_CONSUMED', 'PRICE_CHANGED', 'CAP_EXCEEDED', 'INSUFFICIENT_BALANCE',
  'INSUFFICIENT_CAPACITY', 'HF_TOO_LOW', 'TOKEN_DISABLED', 'SWAP_UNAVAILABLE', 'PROTOCOL_PAUSED', 'ORACLE_STALE',
  'IDEMPOTENCY_CONFLICT', 'UPSTREAM_UNAVAILABLE', 'INTERNAL', 'ADMISSION_REJECTED', 'ADMISSION_PAUSED', 'PERMIT_EXPIRED',
  'RESERVATION_NOT_FOUND', 'INVALID_SSH_KEY', 'CREDIT_UNAVAILABLE', 'PRICE_UNAVAILABLE', 'CSRF_FAILED', 'CONFLICT',
  'NOT_IMPLEMENTED', 'DISPUTE_WINDOW_CLOSED'] as const;
export const ErrorCode = z.enum(ERROR_CODES);
export type ErrorCodeValue = (typeof ERROR_CODES)[number];

export const ADMISSION_REJECTION_REASONS = ['sold_out', 'reserved_capacity', 'float_insufficient', 'exposure_cap', 'buyer_limit',
  'inventory_stale', 'sku_inactive', 'provider_inactive', 'jurisdiction', 'not_allowlisted'] as const;

/** RFC 9457 problem details. */
export const Problem = z.object({
  type: z.string(),
  title: z.string(),
  status: z.number().int(),
  code: ErrorCode,
  detail: z.string().optional(),
  correlationId: z.string(),
  reason: z.string().optional(),
  errors: z.array(z.object({ path: z.string(), message: z.string() })).default([]),
});
export type ProblemBody = z.infer<typeof Problem>;

export const PageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: Cursor.optional(),
});
export const page = <T extends z.ZodTypeAny>(item: T) => z.object({ items: z.array(item), nextCursor: z.string().nullable() });

// ---------------------------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------------------------

export const DependencyStatus = z.enum(['ok', 'degraded', 'down', 'disabled', 'not_configured']);
export const Healthz = z.object({ status: z.literal('ok'), service: z.string(), version: z.string() });
export const Readyz = z.object({
  status: z.enum(['ready', 'not_ready']),
  checks: z.record(z.string(), z.object({ status: DependencyStatus, detail: z.string().optional() })),
});

// ---------------------------------------------------------------------------------------------
// Auth and eligibility (UF-04, UF-06)
// ---------------------------------------------------------------------------------------------

export const NonceRequest = z.object({ address: Address, chainId: ChainId });
export const NonceResponse = z.object({
  nonce: z.string(), issuedAt: IsoDateTime, expiresAt: IsoDateTime, domain: z.string(), uri: z.string(),
  statement: z.string(), chainId: ChainId, version: z.literal('1'),
});
export const VerifyRequest = z.object({ message: z.string().min(1).max(4096), signature: Hex.refine((v) => v.length <= 2 + 2 * 4096, 'Signature too long') });
export const SessionResponse = z.object({
  address: Address, chainId: ChainId, expiresAt: IsoDateTime, csrfToken: z.string(),
  adminRole: z.enum(['viewer', 'operator', 'finance']).nullable(),
  /** Whether the user already recorded the current eligibility attestation (GET /v1/auth/session only). */
  attested: z.boolean().optional(),
});
export const EligibilityResponse = z.object({
  allowed: z.boolean(), countryCode: z.string().length(2).nullable(),
  reason: z.enum(['allowed', 'blocked_jurisdiction', 'unknown_jurisdiction', 'unknown_allowed_non_production']),
});
export const AttestationRequest = z.object({ statementVersion: z.string().min(1).max(64) });

// ---------------------------------------------------------------------------------------------
// Catalog and tokens (UF-07, UF-08, UF-10)
// ---------------------------------------------------------------------------------------------

export const CATALOG_SORTS = ['price_asc', 'price_desc', 'vram_desc', 'available_desc'] as const;
export const SkuListQuery = PageQuery.extend({
  gpu: z.union([z.string(), z.array(z.string())]).optional().transform((v) => (v === undefined ? undefined : Array.isArray(v) ? v : v.split(','))),
  region: z.string().max(32).optional(),
  maxPrice: Uint.optional(),
  available: z.enum(['true', 'false']).optional().transform((v) => (v === undefined ? undefined : v === 'true')),
  sort: z.enum(CATALOG_SORTS).default('price_asc'),
});
export const AvailabilityState = z.enum(['observed', 'stale', 'unknown']);
export const SkuListing = z.object({
  skuId: Uuid,
  onchainSkuId: Hash32,
  provider: z.object({ slug: z.string(), displayName: z.string(), supplyModel: z.enum(['reseller', 'direct_usdg']), mode: z.enum(['mock', 'sandbox', 'live']) }),
  gpuModel: z.string(), vramGb: z.number().int(), vcpu: z.number().int(), ramGb: z.number().int(),
  storage: z.string(), network: z.string(), regionCode: z.string(),
  /** Pre-installed software, for example `Ubuntu 22.04 · PyTorch 2.4 · CUDA 12.4` (null = not stated). */
  software: z.string().nullable().optional(),
  pricePerUnitHour: Uint, usdgDecimals: z.literal(6), maxUnitsPerOrder: z.number().int(),
  availability: z.object({ units: z.number().int().nullable(), total: z.number().int().nullable(), reserved: z.number().int(), observedAt: IsoDateTime.nullable(), source: z.string().nullable(), state: AvailabilityState }),
  /** `simulated` marks demo data from the SimulatedProvider; never a real partnership or price. */
  dataSource: z.enum(['simulated', 'live']),
});
export type SkuListingDto = z.infer<typeof SkuListing>;
export const SkuListResponse = page(SkuListing);
export const ReferencePriceResponse = z.discriminatedUnion('status', [
  // Reference GPU: H100 80GB when listed, otherwise the cheapest active listing with the most VRAM (2026-12-09).
  z.object({ status: z.literal('available'), gpu: z.string().min(1), vramGb: z.number().int().positive(), pricePerHour: Uint, skuId: Uuid, observedAt: IsoDateTime, dataSource: z.enum(['simulated', 'live']) }),
  z.object({ status: z.literal('unavailable'), gpu: z.string().min(1), vramGb: z.number().int().positive(), reason: z.string() }),
]);
export const TokenListing = z.object({
  chainId: ChainId, address: Address, symbol: z.string(), name: z.string(), decimals: z.number().int(),
  kind: z.enum(['stablecoin', 'stock_token']), paymentEnabled: z.boolean(), collateralEnabled: z.boolean(),
  status: z.enum(['enabled', 'disabled', 'issuer_paused']), verified: z.boolean(), dataSource: z.enum(['simulated', 'live']),
});

// ---------------------------------------------------------------------------------------------
// GPI (UF-24)
// ---------------------------------------------------------------------------------------------

export const GpiValue = z.discriminatedUnion('status', [
  z.object({ status: z.literal('available'), microHours: Uint, valueUsd6: Uint, observedAt: IsoDateTime.nullable(), stale: z.boolean() }),
  z.object({ status: z.literal('unavailable'), reason: z.string() }),
]);
export const GpiResponse = z.object({
  /** Wallet GPI and Credit GPI are separate figures and are never summed. */
  wallet: GpiValue, credit: GpiValue,
  reference: ReferencePriceResponse,
  kind: z.literal('estimate'),
});

// ---------------------------------------------------------------------------------------------
// Quotes (UF-11)
// ---------------------------------------------------------------------------------------------

export const QUOTE_METHODS = ['usdg', 'stock', 'credit'] as const;
export const QuoteRequest = z.object({
  skuId: Uuid,
  units: z.number().int().min(1).max(64),
  hours: z.number().int().min(1).max(8760),
  method: z.enum(QUOTE_METHODS),
  tokenIn: Address.optional(),
  slippageBps: z.number().int().min(10).max(300).optional(),
  creditMarketId: Hash32.optional(),
}).superRefine((v, ctx) => {
  if (v.method === 'stock' && !v.tokenIn) ctx.addIssue({ code: 'custom', path: ['tokenIn'], message: 'tokenIn is required for stock payments' });
  if (v.method === 'stock' && v.slippageBps === undefined) ctx.addIssue({ code: 'custom', path: ['slippageBps'], message: 'slippageBps is required for stock payments' });
  if (v.method === 'credit' && !v.creditMarketId) ctx.addIssue({ code: 'custom', path: ['creditMarketId'], message: 'creditMarketId is required for credit' });
});
export const QuoteResponse = z.object({
  quoteId: Uuid, expiresAt: IsoDateTime, method: z.enum(QUOTE_METHODS),
  skuId: Uuid, units: z.number().int(), hours: z.number().int(),
  pricePerUnitHour: Uint, amount: Uint, usdgDecimals: z.literal(6), feeBps: z.number().int(),
  billingMode: z.enum(BILLING_MODES),
  stock: z.object({ tokenIn: Address, decimals: z.number().int(), estimateIn: Uint, maxAmountIn: Uint, minUsdgOut: Uint, swapTarget: Address, swapData: Hex, priceImpactBps: z.number().int(), source: z.enum(['mock', '0x']) }).optional(),
  blockers: z.array(ErrorCode),
  consumed: z.boolean(),
  kind: z.literal('firm'),
});

// ---------------------------------------------------------------------------------------------
// Orders, admission and permits (UF-09, UF-13, UF-19, UF-21, UF-22, UF-32)
// ---------------------------------------------------------------------------------------------

export const CreateOrderRequest = z.object({ quoteId: Uuid, sshKeyId: Uuid, refundPreference: z.enum(['wallet', 'repay']).default('wallet') });
export const TypedDataField = z.object({ name: z.string(), type: z.string() });
export const OrderPermitMessage = z.object({
  buyer: Address, skuId: Hash32, units: z.number().int(), durationSeconds: z.number().int(), maxPrice: Uint,
  reservationId: Hash32, nonce: Uint, accessKeyCommitment: Hash32, paymentPath: z.number().int(), tokenIn: Address, expiry: Uint,
});
export const PermitEnvelope = z.object({
  /**
   * Typed data for interface candidate-v1 (local/testnet baseline). `provisional` stays true until the
   * production interface is approved by the Head Developer (OQ-58) and audited.
   */
  schema: z.string(), provisional: z.literal(true),
  typedData: z.object({
    domain: z.object({ name: z.string(), version: z.string(), chainId: ChainId, verifyingContract: Address }),
    types: z.record(z.string(), z.array(TypedDataField)),
    primaryType: z.literal('OrderPermit'),
    message: OrderPermitMessage,
  }),
  signature: Hex, signer: Address, expiresAt: IsoDateTime,
});
export const ContractCall = z.object({
  chainId: ChainId, to: Address, functionName: z.string(), args: z.array(z.unknown()), value: Uint,
  /** True while the production interface is not approved (OQ-58); candidate-v1 calls remain provisional. */
  provisional: z.boolean(),
  /** Generated ABI version the calldata targets (for example `candidate-v1`). */
  abiVersion: z.string().optional(),
  /** ABI-encoded calldata for `to` (wallets may send {to, data, value} directly). */
  data: Hex.optional(),
});
export const OrderIntentResponse = z.object({
  intentId: Uuid, reservationId: Uuid, status: z.string(), expiresAt: IsoDateTime,
  reservationStatus: z.enum(RESERVATION_STATES),
  permit: PermitEnvelope.nullable(),
  call: ContractCall.nullable(),
  approvals: z.array(z.object({ token: Address, spender: Address, amount: Uint })),
});
export const AdmissionRejection = Problem.extend({ code: z.literal('ADMISSION_REJECTED'), reason: z.enum(ADMISSION_REJECTION_REASONS) });
export const ReportTxRequest = z.object({ kind: z.enum(['approval', 'order', 'stop', 'cancel', 'dispute', 'repay']), txHash: Hash32 });
/** Order-level transaction report (buyer stop / cancel / dispute), recorded as Submitted only. */
export const ReportOrderTxRequest = z.object({ kind: z.enum(['stop', 'cancel', 'dispute']), txHash: Hash32 });
export const ReportTxResponse = z.object({ paymentId: Uuid, status: z.enum(PAY_STATES), note: z.string() });
export const OrderSummary = z.object({
  orderId: Uuid, chainId: ChainId, onchainOrderId: Uint, status: z.enum(ESCROW_STATES), aggregateStatus: z.enum(ORDER_STATES),
  skuId: Uuid, units: z.number().int(), hours: z.number().int(), amount: Uint, pricePerUnitHour: Uint, feeBps: z.number().int(),
  createdAt: IsoDateTime, startedAt: IsoDateTime.nullable(), endedAt: IsoDateTime.nullable(),
  releasedTotal: Uint, refundedTotal: Uint, finality: z.enum(['soft', 'safe', 'final']),
  gpuModel: z.string().nullable().optional(), regionCode: z.string().nullable().optional(),
  /** True only when a dispute can still be opened: the order is on the current escrow and inside its dispute window. */
  disputable: z.boolean().optional(),
});
export const OrderDetail = OrderSummary.extend({
  payoutAddress: Address, treasuryAddress: Address, supplyModel: z.enum(['reseller', 'direct_usdg']),
  instance: z.object({ status: z.enum(INSTANCE_STATES), lastHealthyAt: IsoDateTime.nullable() }).nullable(),
  settlement: z.object({ accrued: Uint, releasable: Uint, outstanding: Uint, refundDue: Uint, billingMode: z.enum(BILLING_MODES), kind: z.literal('projection') }),
});
export const OrderListResponse = page(OrderSummary);
export const StopCallResponse = z.object({ call: ContractCall, preview: z.object({ billed: Uint, refund: Uint, billingMode: z.enum(BILLING_MODES), kind: z.literal('projection') }) });
export const CancelCallResponse = z.object({ call: ContractCall, eligibleAt: IsoDateTime, eligible: z.boolean() });
export const DisputeRequest = z.object({ reason: z.string().min(10).max(2000), evidence: z.string().max(10_000).optional() });
export const DisputeResponse = z.object({ disputeId: Uuid, status: z.enum(DISPUTE_STATES), evidenceHash: Hash32.nullable(), call: ContractCall });

// ---------------------------------------------------------------------------------------------
// Instances and SSH keys (UF-16, UF-17)
// ---------------------------------------------------------------------------------------------

export const InstanceSummary = z.object({
  orderId: Uuid, status: z.enum(INSTANCE_STATES), region: z.string().nullable(), runningAt: IsoDateTime.nullable(),
  terminatedAt: IsoDateTime.nullable(), lastHealthyAt: IsoDateTime.nullable(), consecutiveFailures: z.number().int(),
  providerMode: z.enum(['mock', 'sandbox', 'live']),
  gpuModel: z.string().nullable().optional(), units: z.number().int().optional(), hours: z.number().int().optional(),
});
export const InstanceListResponse = page(InstanceSummary);
export const InstanceAccess = z.object({ host: z.string(), port: z.number().int(), username: z.string(), sshKeyFingerprint: z.string() });
export const SshKeyCreate = z.object({ name: z.string().min(1).max(64), publicKey: z.string().min(16).max(16_384) });
export const SshKey = z.object({ id: Uuid, name: z.string(), fingerprint: z.string(), algorithm: z.string(), createdAt: IsoDateTime });
export const SshKeyListResponse = z.object({ items: z.array(SshKey) });

// ---------------------------------------------------------------------------------------------
// History (UF-26)
// ---------------------------------------------------------------------------------------------

export const HistoryQuery = PageQuery.extend({ type: z.enum(['all', 'order', 'release', 'refund']).default('all') });
export const HistoryEntry = z.object({
  id: z.string(), type: z.enum(['order', 'release', 'refund']), orderId: Uuid, amount: Uint, at: IsoDateTime,
  txHash: Hash32.nullable(), status: z.enum(['pending', 'confirmed', 'finalized']),
});
export const HistoryResponse = page(HistoryEntry);

// ---------------------------------------------------------------------------------------------
// Credit (deferred; UF-24, FR-CRD-12)
// ---------------------------------------------------------------------------------------------

export const CreditPositionResponse = z.union([
  z.object({ status: z.literal('unavailable'), reason: z.string(), preview: z.literal(true) }),
  // Read-only Morpho positions (OQ-57 direct user borrow). Amounts are base-unit strings; healthFactor is WAD, null without debt.
  z.object({
    status: z.literal('available'), protocol: z.literal('morpho'), observedAt: IsoDateTime,
    positions: z.array(z.object({
      marketId: z.string().regex(/^0x[0-9a-f]{64}$/), collateralAssets: Uint, debtUsd6: Uint, collateralValueUsd6: Uint,
      healthFactorWad: Uint.nullable(), lltvWad: Uint,
    })),
  }),
]);

// Credit checkout markets (NC-25, OQ-57 direct user borrow). `checkoutEnabled` is CREDIT_ENABLED: reads can be on while
// the borrow step stays off. Amounts are base-unit strings; oraclePrice uses Morpho's 1e36 scale.
export const CreditMarket = z.object({
  marketId: Hash32, symbol: z.string(), collateralToken: Address, collateralDecimals: z.number().int(), lltvWad: Uint, oraclePrice: Uint,
  walletCollateral: Uint, collateral: Uint, debtUsd6: Uint, capacityUsd6: Uint, liquidityUsd6: Uint, borrowAprBps: z.number().int(),
  healthFactorWad: Uint.nullable(),
});
export const CreditMarketsResponse = z.union([
  z.object({ status: z.literal('unavailable'), reason: z.string(), preview: z.literal(true) }),
  z.object({
    status: z.literal('available'), protocol: z.literal('morpho'), chainId: z.number().int(), morpho: Address, loanToken: Address,
    checkoutEnabled: z.boolean(), targetLtvBps: z.number().int(), observedAt: IsoDateTime, markets: z.array(CreditMarket),
  }),
]);
export const BorrowPlanRequest = z.object({ marketId: Hash32, addCollateral: Uint, borrowUsdg: Uint });
/** The user's own Morpho calls (exact collateral approval, supplyCollateral, borrow). The web re-encodes and compares them. */
export const BorrowPlanResponse = z.object({
  marketId: Hash32, calls: z.array(z.object({ to: Address, data: Hex, value: z.literal('0'), label: z.string() })).min(1).max(3),
  healthFactorAfterWad: Uint, debtAfterUsd6: Uint, collateralAfter: Uint, atomic: z.literal(false),
});

// ---------------------------------------------------------------------------------------------
// Admin (UF-28, UF-30, UF-32..35) — never moves funds (FR-ADM-05)
// ---------------------------------------------------------------------------------------------

export const AdmissionPauseRequest = z.object({ paused: z.boolean(), reason: z.string().min(3).max(500) });
export const FloatEntryRequest = z.object({
  kind: z.enum(['top_up', 'adjustment']), amount: Uint, sign: z.union([z.literal(1), z.literal(-1)]),
  evidenceRef: z.string().min(3).max(500), reason: z.string().min(3).max(500),
});
export const FloatEntryApproval = z.object({ entryId: z.string().regex(/^[0-9]+$/) });
export const ManualBalanceRequest = z.object({ balance: Uint, currency: z.literal('USD'), evidenceRef: z.string().min(3).max(500), observedAt: IsoDateTime });
export const JobRetryRequest = z.object({ reason: z.string().min(3).max(500) });
export const DisputeProposalRequest = z.object({ refundToBuyer: Uint, rationale: z.string().min(10).max(5000) });
export const FlagUpdateRequest = z.object({ key: z.string().regex(/^[a-z0-9.:_-]+$/).max(128), value: z.unknown(), reason: z.string().min(3).max(500) });
