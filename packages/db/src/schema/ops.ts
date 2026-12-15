/**
 * Operational tables: durable job queue (ADR-36), indexer (ADR-37), signer manager (ADR-44), float
 * ledger (ADR-40), alerts, reconciliation, audit, feature flags, worker heartbeats, rate-limit buckets.
 * These tables are private: never granted to the public catalog role.
 */
import { sql } from 'drizzle-orm';
import { bigint, bigserial, boolean, check, index, integer, jsonb, primaryKey, smallint, text, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { FINDING_KINDS, JOB_STATES, SIGNERTX_STATES } from '@equip-gpu/shared/state';
import { addr, bytes, hash32, u256 } from '../types';
import { createdAt, inList, equip, ts, updatedAt } from './common';
import { providers } from './catalog';
import { admissionReservations, instances, orders } from './orders';
import { adminUsers } from './identity';

export const jobs = equip.table('jobs', {
  id: bigserial('id', { mode: 'bigint' }).primaryKey(),
  queue: text('queue').notNull(),
  dedupeKey: text('dedupe_key').notNull(),
  payload: jsonb('payload').notNull(),
  status: text('status').notNull().default('pending'),
  priority: smallint('priority').notNull().default(100),
  runAt: ts('run_at').notNull().defaultNow(),
  attempts: integer('attempts').notNull().default(0),
  maxAttempts: integer('max_attempts').notNull().default(8),
  lockedBy: text('locked_by'),
  leaseUntil: ts('lease_until'),
  fencingToken: bigint('fencing_token', { mode: 'bigint' }).notNull().default(sql`0`),
  lastError: jsonb('last_error'),
  orderId: uuid('order_id'),
  completedAt: ts('completed_at'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  uniqueIndex('jobs_dedupe_active_key').on(t.queue, t.dedupeKey).where(sql`status in ('pending','running')`),
  index('jobs_claim_idx').on(t.queue, t.priority, t.runAt).where(sql`status = 'pending'`),
  index('jobs_lease_idx').on(t.leaseUntil).where(sql`status = 'running'`),
  index('jobs_order_idx').on(t.orderId),
  check('jobs_status_check', inList('status', JOB_STATES)),
  check('jobs_attempts_nonnegative', sql`attempts >= 0 and max_attempts >= 1`),
  check('jobs_running_has_lease', sql`status <> 'running' or (locked_by is not null and lease_until is not null)`),
]);

export const jobAttempts = equip.table('job_attempts', {
  id: bigserial('id', { mode: 'bigint' }).primaryKey(),
  jobId: bigint('job_id', { mode: 'bigint' }).notNull().references(() => jobs.id, { onDelete: 'restrict' }),
  attempt: integer('attempt').notNull(),
  fencingToken: bigint('fencing_token', { mode: 'bigint' }).notNull(),
  workerId: text('worker_id').notNull(),
  startedAt: ts('started_at').notNull(),
  finishedAt: ts('finished_at'),
  outcome: text('outcome'),
  error: jsonb('error'),
}, (t) => [
  index('job_attempts_job_idx').on(t.jobId),
  check('job_attempts_outcome_check', sql`outcome is null or outcome in ('succeeded','retry','dead','fenced','lease_lost','cancelled')`),
]);

export const workerHeartbeats = equip.table('worker_heartbeats', {
  workerId: text('worker_id').primaryKey(),
  startedAt: ts('started_at').notNull(),
  lastSeenAt: ts('last_seen_at').notNull(),
  version: text('version').notNull(),
  status: text('status').notNull(),
  details: jsonb('details'),
}, () => [check('worker_heartbeats_status_check', inList('status', ['running', 'draining', 'stopped']))]);

export const rateLimitBuckets = equip.table('rate_limit_buckets', {
  key: text('key').primaryKey(),
  tokens: integer('tokens').notNull(),
  capacity: integer('capacity').notNull(),
  refillPerMinute: integer('refill_per_minute').notNull(),
  refilledAt: ts('refilled_at').notNull().defaultNow(),
}, () => [check('rate_limit_buckets_bounds', sql`tokens >= 0 and tokens <= capacity`)]);

export const chainBlocks = equip.table('chain_blocks', {
  chainId: integer('chain_id').notNull(),
  blockNumber: bigint('block_number', { mode: 'bigint' }).notNull(),
  blockHash: hash32('block_hash').notNull(),
  parentHash: hash32('parent_hash').notNull(),
  blockTime: ts('block_time').notNull(),
  observedAt: ts('observed_at').notNull().defaultNow(),
  canonical: boolean('canonical').notNull().default(true),
}, (t) => [
  primaryKey({ columns: [t.chainId, t.blockNumber, t.blockHash] }),
  uniqueIndex('chain_blocks_one_canonical').on(t.chainId, t.blockNumber).where(sql`canonical`),
]);

export const chainEvents = equip.table('chain_events', {
  id: bigserial('id', { mode: 'bigint' }).primaryKey(),
  chainId: integer('chain_id').notNull(),
  blockNumber: bigint('block_number', { mode: 'bigint' }).notNull(),
  blockHash: hash32('block_hash').notNull(),
  txHash: hash32('tx_hash').notNull(),
  logIndex: integer('log_index').notNull(),
  address: addr('address').notNull(),
  eventName: text('event_name').notNull(),
  args: jsonb('args').notNull(),
  canonical: boolean('canonical').notNull().default(true),
  invalidatedAt: ts('invalidated_at'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  uniqueIndex('chain_events_identity_key').on(t.chainId, t.txHash, t.logIndex),
  index('chain_events_block_idx').on(t.chainId, t.blockNumber),
]);

export const indexerCursors = equip.table('indexer_cursors', {
  chainId: integer('chain_id').notNull(),
  stream: text('stream').notNull(),
  blockNumber: bigint('block_number', { mode: 'bigint' }).notNull(),
  blockHash: hash32('block_hash'),
  paused: boolean('paused').notNull().default(false),
  pausedReason: text('paused_reason'),
  updatedAt: updatedAt(),
}, (t) => [primaryKey({ columns: [t.chainId, t.stream] })]);

export const signerNonces = equip.table('signer_nonces', {
  chainId: integer('chain_id').notNull(),
  signer: addr('signer').notNull(),
  nextNonce: bigint('next_nonce', { mode: 'bigint' }).notNull(),
  updatedAt: updatedAt(),
}, (t) => [primaryKey({ columns: [t.chainId, t.signer] }), check('signer_nonces_nonnegative', sql`next_nonce >= 0`)]);

export const signerIntents = equip.table('signer_intents', {
  id: uuid('id').primaryKey().defaultRandom(),
  chainId: integer('chain_id').notNull(),
  signer: addr('signer').notNull(),
  purpose: text('purpose').notNull(),
  orderId: uuid('order_id').references(() => orders.id, { onDelete: 'restrict' }),
  idempotencyKey: text('idempotency_key').notNull(),
  to: addr('to').notNull(),
  calldata: bytes('calldata').notNull(),
  nonce: bigint('nonce', { mode: 'bigint' }),
  status: text('status').notNull().default('Intent'),
  finalTxHash: hash32('final_tx_hash'),
  lastError: text('last_error'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  uniqueIndex('signer_intents_idempotency_key').on(t.idempotencyKey),
  uniqueIndex('signer_intents_nonce_key').on(t.chainId, t.signer, t.nonce),
  index('signer_intents_signer_status_idx').on(t.signer, t.status),
  check('signer_intents_status_check', inList('status', SIGNERTX_STATES)),
  check('signer_intents_purpose_check', inList('purpose', ['confirmStart', 'cancelByProvisioner', 'stopByProvisioner', 'finalize', 'releaseMany'])),
]);

export const signerAttempts = equip.table('signer_attempts', {
  id: bigserial('id', { mode: 'bigint' }).primaryKey(),
  intentId: uuid('intent_id').notNull().references(() => signerIntents.id, { onDelete: 'restrict' }),
  txHash: hash32('tx_hash').notNull(),
  nonce: bigint('nonce', { mode: 'bigint' }).notNull(),
  rawTx: bytes('raw_tx'),
  maxFeePerGas: u256('max_fee_per_gas').notNull(),
  broadcastAt: ts('broadcast_at'),
  outcome: text('outcome').notNull().default('signed'),
  createdAt: createdAt(),
}, (t) => [
  uniqueIndex('signer_attempts_tx_key').on(t.txHash),
  index('signer_attempts_intent_idx').on(t.intentId),
  check('signer_attempts_outcome_check', inList('outcome', ['signed', 'broadcast', 'mined', 'reverted', 'replaced', 'dropped', 'rejected'])),
]);

export const floatAccounts = equip.table('float_accounts', {
  providerId: uuid('provider_id').primaryKey().references(() => providers.id, { onDelete: 'restrict' }),
  currency: text('currency').notNull().default('USD'),
  exposureCap: u256('exposure_cap').notNull(),
  safetyBuffer: u256('safety_buffer').notNull(),
  lowBalanceThreshold: u256('low_balance_threshold').notNull().default(sql`0`),
  owner: text('owner').notNull(),
  status: text('status').notNull().default('disabled'),
  /** Configuration values are proposals until PRD.md §18 records approval (OQ-55). */
  approvalRef: text('approval_ref'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, () => [check('float_accounts_status_check', inList('status', ['active', 'disabled', 'paused']))]);

export const floatLedgerEntries = equip.table('float_ledger_entries', {
  id: bigserial('id', { mode: 'bigint' }).primaryKey(),
  providerId: uuid('provider_id').notNull().references(() => providers.id, { onDelete: 'restrict' }),
  kind: text('kind').notNull(),
  amount: u256('amount').notNull(),
  sign: smallint('sign').notNull(),
  orderId: uuid('order_id').references(() => orders.id, { onDelete: 'restrict' }),
  reservationId: uuid('reservation_id').references(() => admissionReservations.id, { onDelete: 'restrict' }),
  evidenceRef: text('evidence_ref'),
  reason: text('reason'),
  status: text('status').notNull().default('posted'),
  createdBy: text('created_by').notNull(),
  approvedBy: text('approved_by'),
  at: ts('at').notNull().defaultNow(),
}, (t) => [
  index('float_ledger_provider_idx').on(t.providerId, t.at),
  uniqueIndex('float_ledger_reserve_once').on(t.reservationId, t.kind).where(sql`reservation_id is not null and kind in ('reserve','release_reserve','commit')`),
  check('float_ledger_kind_check', inList('kind', ['top_up', 'reserve', 'release_reserve', 'commit', 'release_commit', 'provider_cost', 'escrow_revenue', 'refund_exposure', 'adjustment'])),
  check('float_ledger_sign_check', sql`sign in (-1, 1)`),
  check('float_ledger_amount_nonnegative', sql`amount >= 0`),
  check('float_ledger_status_check', inList('status', ['posted', 'pending_approval', 'rejected'])),
  check('float_ledger_dual_control', sql`kind not in ('top_up','adjustment') or status <> 'posted' or (approved_by is not null and approved_by <> created_by)`),
]);

export const providerBalanceSnapshots = equip.table('provider_balance_snapshots', {
  id: bigserial('id', { mode: 'bigint' }).primaryKey(),
  providerId: uuid('provider_id').notNull().references(() => providers.id, { onDelete: 'restrict' }),
  balance: u256('balance').notNull(),
  currency: text('currency').notNull().default('USD'),
  source: text('source').notNull(),
  trusted: boolean('trusted').notNull(),
  evidenceRef: text('evidence_ref'),
  observedAt: ts('observed_at').notNull(),
  expiresAt: ts('expires_at').notNull(),
  createdBy: text('created_by'),
  approvedBy: text('approved_by'),
  createdAt: createdAt(),
}, (t) => [
  index('provider_balance_latest_idx').on(t.providerId, t.observedAt.desc()),
  check('provider_balance_source_check', inList('source', ['api', 'manual'])),
  check('provider_balance_manual_dual_control', sql`source <> 'manual' or trusted = false or (approved_by is not null and approved_by <> created_by)`),
]);

export const alerts = equip.table('alerts', {
  id: bigserial('id', { mode: 'bigint' }).primaryKey(),
  kind: text('kind').notNull(),
  severity: text('severity').notNull(),
  dedupeKey: text('dedupe_key').notNull(),
  details: jsonb('details').notNull(),
  occurrences: integer('occurrences').notNull().default(1),
  openedAt: ts('opened_at').notNull().defaultNow(),
  lastSeenAt: ts('last_seen_at').notNull().defaultNow(),
  acknowledgedBy: uuid('acknowledged_by').references(() => adminUsers.id, { onDelete: 'restrict' }),
  resolvedAt: ts('resolved_at'),
}, (t) => [
  uniqueIndex('alerts_dedupe_open_key').on(t.dedupeKey).where(sql`resolved_at is null`),
  check('alerts_severity_check', inList('severity', ['info', 'warning', 'critical'])),
]);

export const reconciliationRuns = equip.table('reconciliation_runs', {
  id: bigserial('id', { mode: 'bigint' }).primaryKey(),
  startedAt: ts('started_at').notNull().defaultNow(),
  finishedAt: ts('finished_at'),
  stats: jsonb('stats'),
});

export const reconciliationFindings = equip.table('reconciliation_findings', {
  id: bigserial('id', { mode: 'bigint' }).primaryKey(),
  runId: bigint('run_id', { mode: 'bigint' }).references(() => reconciliationRuns.id, { onDelete: 'restrict' }),
  kind: text('kind').notNull(),
  severity: text('severity').notNull(),
  dedupeKey: text('dedupe_key').notNull(),
  orderId: uuid('order_id').references(() => orders.id, { onDelete: 'restrict' }),
  instanceId: uuid('instance_id').references(() => instances.id, { onDelete: 'restrict' }),
  details: jsonb('details').notNull(),
  status: text('status').notNull().default('open'),
  autoAction: text('auto_action'),
  resolvedBy: uuid('resolved_by').references(() => adminUsers.id, { onDelete: 'restrict' }),
  resolvedAt: ts('resolved_at'),
  createdAt: createdAt(),
}, (t) => [
  uniqueIndex('reconciliation_findings_open_key').on(t.dedupeKey).where(sql`status = 'open'`),
  check('reconciliation_findings_kind_check', inList('kind', FINDING_KINDS)),
  check('reconciliation_findings_status_check', inList('status', ['open', 'auto_resolved', 'resolved', 'ignored'])),
  check('reconciliation_findings_severity_check', inList('severity', ['info', 'warning', 'critical'])),
]);

export const auditLog = equip.table('audit_log', {
  id: bigserial('id', { mode: 'bigint' }).primaryKey(),
  actorType: text('actor_type').notNull(),
  actorId: text('actor_id').notNull(),
  action: text('action').notNull(),
  targetType: text('target_type').notNull(),
  targetId: text('target_id').notNull(),
  before: jsonb('before'),
  after: jsonb('after'),
  reason: text('reason'),
  correlationId: text('correlation_id'),
  at: ts('at').notNull().defaultNow(),
}, (t) => [
  index('audit_log_target_idx').on(t.targetType, t.targetId, t.at),
  check('audit_log_actor_type_check', inList('actor_type', ['user', 'admin', 'worker', 'system'])),
]);

export const featureFlags = equip.table('feature_flags', {
  key: text('key').primaryKey(),
  value: jsonb('value').notNull(),
  updatedBy: text('updated_by').notNull(),
  updatedAt: updatedAt(),
});
