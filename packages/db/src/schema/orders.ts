/**
 * Quotes, admission reservations and permits, intents, payments, the on-chain order mirror,
 * releases, refunds, disputes, instances and provisioning intents (UF-09..UF-22, UF-32).
 * Status values mirror the state machines in @equip-gpu/shared/state.
 */
import { sql } from 'drizzle-orm';
import { bigint, bigserial, boolean, check, index, integer, jsonb, numeric, text, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import {
  DISPUTE_STATES, ESCROW_STATES, INSTANCE_STATES, PAY_STATES, PROVJOB_STATES, RESERVATION_STATES,
} from '@equip-gpu/shared/state';
import { addr, bytes, hash32, u256 } from '../types';
import { createdAt, inList, equip, ts, updatedAt } from './common';
import { users, userSshKeys } from './identity';
import { providers, skus, tokens } from './catalog';

export const quotes = equip.table('quotes', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
  skuId: uuid('sku_id').notNull().references(() => skus.id, { onDelete: 'restrict' }),
  units: integer('units').notNull(),
  hours: integer('hours').notNull(),
  method: text('method').notNull(),
  tokenInId: uuid('token_in_id').references(() => tokens.id, { onDelete: 'restrict' }),
  slippageBps: integer('slippage_bps'),
  pricePerUnitHour: u256('price_per_unit_hour').notNull(),
  amount: u256('amount').notNull(),
  feeBps: integer('fee_bps').notNull(),
  billingMode: text('billing_mode').notNull(),
  tokenAmountEstimate: u256('token_amount_estimate'),
  maxAmountIn: u256('max_amount_in'),
  minUsdgOut: u256('min_usdg_out'),
  swapProvider: text('swap_provider'),
  swapTarget: addr('swap_target'),
  swapCalldata: bytes('swap_calldata'),
  priceImpactBps: integer('price_impact_bps'),
  blockers: jsonb('blockers').notNull().default(sql`'[]'::jsonb`),
  expiresAt: ts('expires_at').notNull(),
  consumedAt: ts('consumed_at'),
  createdAt: createdAt(),
}, (t) => [
  index('quotes_user_idx').on(t.userId, t.createdAt),
  index('quotes_unconsumed_expiry_idx').on(t.expiresAt).where(sql`consumed_at is null`),
  check('quotes_method_check', inList('method', ['usdg', 'stock', 'credit'])),
  check('quotes_billing_mode_check', inList('billing_mode', ['hourly', 'minute'])),
  check('quotes_units_range', sql`units between 1 and 64`),
  check('quotes_hours_range', sql`hours between 1 and 8760`),
  check('quotes_amount_exact', sql`amount = price_per_unit_hour * units * hours`),
  check('quotes_fee_range', sql`fee_bps between 0 and 10000`),
]);

export const admissionReservations = equip.table('admission_reservations', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
  skuId: uuid('sku_id').notNull().references(() => skus.id, { onDelete: 'restrict' }),
  quoteId: uuid('quote_id').notNull().references(() => quotes.id, { onDelete: 'restrict' }),
  units: integer('units').notNull(),
  durationSeconds: integer('duration_seconds').notNull(),
  maxPrice: u256('max_price').notNull(),
  floatReserved: u256('float_reserved'),
  status: text('status').notNull().default('reserved'),
  expiresAt: ts('expires_at').notNull(),
  releaseAfter: ts('release_after').notNull(),
  orderId: uuid('order_id'),
  statusReason: text('status_reason'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  uniqueIndex('admission_reservations_quote_key').on(t.quoteId),
  index('admission_reservations_active_idx').on(t.skuId).where(sql`status in ('reserved','permit_issued','order_detected','consumed','expired','cancelled','reconciliation_required')`),
  index('admission_reservations_user_status_idx').on(t.userId, t.status),
  index('admission_reservations_release_idx').on(t.releaseAfter).where(sql`status in ('permit_issued','expired','cancelled')`),
  check('admission_reservations_status_check', inList('status', RESERVATION_STATES)),
  check('admission_reservations_units_positive', sql`units > 0`),
]);

export const orderPermits = equip.table('order_permits', {
  id: uuid('id').primaryKey().defaultRandom(),
  reservationId: uuid('reservation_id').notNull().references(() => admissionReservations.id, { onDelete: 'restrict' }),
  chainId: integer('chain_id').notNull(),
  verifyingContract: addr('verifying_contract').notNull(),
  schema: text('schema').notNull(),
  nonce: u256('nonce').notNull(),
  signer: addr('signer'),
  typedDataHash: hash32('typed_data_hash'),
  signature: bytes('signature'),
  message: jsonb('message'),
  expiresAt: ts('expires_at').notNull(),
  usedBlock: bigint('used_block', { mode: 'bigint' }),
  createdAt: createdAt(),
}, (t) => [
  uniqueIndex('order_permits_reservation_key').on(t.reservationId),
  uniqueIndex('order_permits_nonce_key').on(t.chainId, t.verifyingContract, t.nonce),
]);

export const orderIntents = equip.table('order_intents', {
  id: uuid('id').primaryKey().defaultRandom(),
  quoteId: uuid('quote_id').notNull().references(() => quotes.id, { onDelete: 'restrict' }),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
  reservationId: uuid('reservation_id').references(() => admissionReservations.id, { onDelete: 'restrict' }),
  permitId: uuid('permit_id').references(() => orderPermits.id, { onDelete: 'restrict' }),
  sshKeyId: uuid('ssh_key_id').notNull().references(() => userSshKeys.id, { onDelete: 'restrict' }),
  accessKeyCommitment: hash32('access_key_commitment').notNull(),
  refundPreference: text('refund_preference').notNull().default('wallet'),
  status: text('status').notNull().default('AwaitingSignature'),
  expiresAt: ts('expires_at').notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  uniqueIndex('order_intents_quote_key').on(t.quoteId),
  index('order_intents_user_idx').on(t.userId, t.createdAt),
  check('order_intents_refund_pref_check', inList('refund_preference', ['wallet', 'repay'])),
  check('order_intents_status_check', inList('status', ['AwaitingSignature', 'Submitted', 'Abandoned', 'Failed', 'Escrowed'])),
]);

export const orders = equip.table('orders', {
  id: uuid('id').primaryKey().defaultRandom(),
  chainId: integer('chain_id').notNull(),
  escrowAddress: addr('escrow_address').notNull(),
  onchainOrderId: u256('onchain_order_id').notNull(),
  intentId: uuid('intent_id').references(() => orderIntents.id, { onDelete: 'restrict' }),
  reservationId: uuid('reservation_id').references(() => admissionReservations.id, { onDelete: 'restrict' }),
  buyerAddress: addr('buyer_address').notNull(),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'restrict' }),
  skuId: uuid('sku_id').references(() => skus.id, { onDelete: 'restrict' }),
  onchainSkuId: hash32('onchain_sku_id').notNull(),
  providerId: uuid('provider_id').references(() => providers.id, { onDelete: 'restrict' }),
  units: integer('units').notNull(),
  hours: integer('hours').notNull(),
  pricePerUnitHour: u256('price_per_unit_hour').notNull(),
  amount: u256('amount').notNull(),
  feeBps: integer('fee_bps').notNull(),
  payoutAddress: addr('payout_address').notNull(),
  treasuryAddress: addr('treasury_address').notNull(),
  supplyModel: text('supply_model'),
  source: text('source').notNull(),
  tokenIn: addr('token_in'),
  permitNonce: u256('permit_nonce'),
  accessKeyCommitment: hash32('access_key_commitment'),
  refundToCredit: boolean('refund_to_credit').notNull().default(false),
  status: text('status').notNull(),
  createdBlock: bigint('created_block', { mode: 'bigint' }).notNull(),
  createdBlockHash: hash32('created_block_hash').notNull(),
  createdTx: hash32('created_tx').notNull(),
  createdAtChain: ts('created_at_chain').notNull(),
  startedAt: ts('started_at'),
  effectiveEnd: ts('effective_end'),
  endedAt: ts('ended_at'),
  billed: u256('billed'),
  releasedTotal: u256('released_total').notNull().default(sql`0`),
  refundedTotal: u256('refunded_total').notNull().default(sql`0`),
  finality: text('finality').notNull().default('soft'),
  canonical: boolean('canonical').notNull().default(true),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  uniqueIndex('orders_chain_escrow_onchain_key').on(t.chainId, t.escrowAddress, t.onchainOrderId),
  index('orders_buyer_created_idx').on(t.buyerAddress, t.createdBlock.desc()),
  index('orders_user_created_idx').on(t.userId, t.createdAt.desc()),
  index('orders_open_status_idx').on(t.status).where(sql`status in ('Pending','Active','Disputed')`),
  check('orders_status_check', inList('status', ESCROW_STATES)),
  check('orders_source_check', inList('source', ['direct', 'router', 'credit'])),
  check('orders_finality_check', inList('finality', ['soft', 'safe', 'final'])),
  check('orders_released_refunded_bound', sql`released_total + refunded_total <= amount`),
  check('orders_totals_nonnegative', sql`released_total >= 0 and refunded_total >= 0`),
  check('orders_billed_bound', sql`billed is null or (billed >= 0 and billed <= amount)`),
]);

export const payments = equip.table('payments', {
  id: uuid('id').primaryKey().defaultRandom(),
  intentId: uuid('intent_id').references(() => orderIntents.id, { onDelete: 'restrict' }),
  orderId: uuid('order_id').references(() => orders.id, { onDelete: 'restrict' }),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'restrict' }),
  kind: text('kind').notNull(),
  chainId: integer('chain_id').notNull(),
  txHash: hash32('tx_hash').notNull(),
  fromAddress: addr('from_address'),
  txNonce: bigint('tx_nonce', { mode: 'bigint' }),
  status: text('status').notNull(),
  blockNumber: bigint('block_number', { mode: 'bigint' }),
  blockHash: hash32('block_hash'),
  confirmations: integer('confirmations').notNull().default(0),
  failureCode: text('failure_code'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  uniqueIndex('payments_chain_tx_key').on(t.chainId, t.txHash),
  index('payments_pending_idx').on(t.status).where(sql`status in ('Submitted','Confirming')`),
  check('payments_kind_check', inList('kind', ['approval', 'order', 'stop', 'cancel', 'dispute', 'repay'])),
  check('payments_status_check', inList('status', PAY_STATES)),
]);

export const escrowReleases = equip.table('escrow_releases', {
  id: bigserial('id', { mode: 'bigint' }).primaryKey(),
  orderId: uuid('order_id').notNull().references(() => orders.id, { onDelete: 'restrict' }),
  gross: u256('gross').notNull(),
  providerNet: u256('provider_net').notNull(),
  fee: u256('fee').notNull(),
  periods: integer('periods').notNull().default(0),
  txHash: hash32('tx_hash').notNull(),
  logIndex: integer('log_index').notNull(),
  blockTime: ts('block_time').notNull(),
  canonical: boolean('canonical').notNull().default(true),
  createdAt: createdAt(),
}, (t) => [
  uniqueIndex('escrow_releases_tx_log_key').on(t.txHash, t.logIndex),
  index('escrow_releases_order_idx').on(t.orderId),
  check('escrow_releases_split', sql`gross = provider_net + fee`),
]);

export const refunds = equip.table('refunds', {
  id: bigserial('id', { mode: 'bigint' }).primaryKey(),
  orderId: uuid('order_id').notNull().references(() => orders.id, { onDelete: 'restrict' }),
  amount: u256('amount').notNull(),
  reason: text('reason').notNull(),
  destination: text('destination').notNull().default('wallet'),
  txHash: hash32('tx_hash').notNull(),
  logIndex: integer('log_index').notNull(),
  blockTime: ts('block_time').notNull(),
  canonical: boolean('canonical').notNull().default(true),
  createdAt: createdAt(),
}, (t) => [
  uniqueIndex('refunds_tx_log_key').on(t.txHash, t.logIndex),
  index('refunds_order_idx').on(t.orderId),
  check('refunds_reason_check', inList('reason', ['user_stop', 'provider_failure', 'start_timeout', 'provisioning_failure', 'dispute', 'expiry'])),
  check('refunds_destination_check', inList('destination', ['wallet', 'repay'])),
]);

export const disputes = equip.table('disputes', {
  id: uuid('id').primaryKey().defaultRandom(),
  orderId: uuid('order_id').notNull().references(() => orders.id, { onDelete: 'restrict' }),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
  openedAt: ts('opened_at').notNull().defaultNow(),
  reason: text('reason').notNull(),
  evidenceHash: hash32('evidence_hash'),
  status: text('status').notNull().default('Opened'),
  proposalRefund: u256('proposal_refund'),
  proposalBy: uuid('proposal_by'),
  resolvedRefund: u256('resolved_refund'),
  resolutionTx: hash32('resolution_tx'),
  resolvedAt: ts('resolved_at'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  // One open dispute per order (duplicate dispute is rejected).
  uniqueIndex('disputes_one_open_per_order').on(t.orderId).where(sql`status in ('Opened','UnderReview','ProposalPending')`),
  check('disputes_status_check', inList('status', DISPUTE_STATES)),
]);

export const instances = equip.table('instances', {
  id: uuid('id').primaryKey().defaultRandom(),
  orderId: uuid('order_id').notNull().references(() => orders.id, { onDelete: 'restrict' }),
  providerId: uuid('provider_id').notNull().references(() => providers.id, { onDelete: 'restrict' }),
  providerInstanceId: text('provider_instance_id'),
  managedName: text('managed_name').notNull(),
  status: text('status').notNull().default('Requested'),
  region: text('region'),
  access: jsonb('access'),
  sshKeyFingerprint: text('ssh_key_fingerprint'),
  runningAt: ts('running_at'),
  terminatedAt: ts('terminated_at'),
  lastHealthyAt: ts('last_healthy_at'),
  consecutiveFailures: integer('consecutive_failures').notNull().default(0),
  version: integer('version').notNull().default(0),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  uniqueIndex('instances_order_key').on(t.orderId),
  uniqueIndex('instances_provider_instance_key').on(t.providerId, t.providerInstanceId),
  index('instances_status_idx').on(t.status),
  check('instances_status_check', inList('status', INSTANCE_STATES)),
]);

export const instanceEvents = equip.table('instance_events', {
  id: bigserial('id', { mode: 'bigint' }).primaryKey(),
  instanceId: uuid('instance_id').references(() => instances.id, { onDelete: 'restrict' }),
  orderId: uuid('order_id').references(() => orders.id, { onDelete: 'restrict' }),
  type: text('type').notNull(),
  payload: jsonb('payload'),
  correlationId: text('correlation_id'),
  occurredAt: ts('occurred_at').notNull().defaultNow(),
}, (t) => [index('instance_events_instance_idx').on(t.instanceId, t.occurredAt), index('instance_events_order_idx').on(t.orderId, t.occurredAt)]);

export const healthChecks = equip.table('health_checks', {
  id: bigserial('id', { mode: 'bigint' }).primaryKey(),
  instanceId: uuid('instance_id').notNull().references(() => instances.id, { onDelete: 'restrict' }),
  checkedAt: ts('checked_at').notNull(),
  classification: text('classification').notNull(),
  providerStatus: text('provider_status'),
  probeOk: boolean('probe_ok'),
  latencyMs: integer('latency_ms'),
}, (t) => [
  index('health_checks_instance_idx').on(t.instanceId, t.checkedAt.desc()),
  check('health_checks_class_check', inList('classification', ['healthy', 'instance_failure', 'provider_api_outage', 'rpc_or_network_outage', 'ambiguous'])),
]);

export const provisioningIntents = equip.table('provisioning_intents', {
  id: uuid('id').primaryKey().defaultRandom(),
  orderId: uuid('order_id').notNull().references(() => orders.id, { onDelete: 'restrict' }),
  step: text('step').notNull(),
  status: text('status').notNull(),
  provjobState: text('provjob_state').notNull().default('Queued'),
  providerId: uuid('provider_id').notNull().references(() => providers.id, { onDelete: 'restrict' }),
  providerRequestRef: text('provider_request_ref'),
  providerInstanceId: text('provider_instance_id'),
  attempts: integer('attempts').notNull().default(0),
  fencingToken: bigint('fencing_token', { mode: 'bigint' }).notNull().default(sql`0`),
  lastError: text('last_error'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  uniqueIndex('provisioning_intents_order_step_key').on(t.orderId, t.step),
  check('provisioning_intents_status_check', inList('status', ['pending', 'in_progress', 'uncertain', 'done', 'failed'])),
  check('provisioning_intents_state_check', inList('provjob_state', PROVJOB_STATES)),
]);

/** Exported for numeric typing in raw queries. */
export const _numeric = numeric;
