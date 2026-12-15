/**
 * Coordinated state machines from USER_FLOWS.md §7. State names are the approved names; the
 * database stores exactly these strings. Transitions are enforced in services with
 * compare-and-set updates; these tables are the single source used by services and tests.
 */

export class InvalidTransitionError extends Error {
  constructor(readonly machine: string, readonly from: string, readonly to: string) {
    super(`${machine}: transition ${from} -> ${to} is not allowed`);
    this.name = 'InvalidTransitionError';
  }
}

export interface StateMachine<S extends string> {
  readonly name: string;
  readonly states: readonly S[];
  readonly initial: readonly S[];
  readonly terminal: readonly S[];
  canTransition(from: S, to: S): boolean;
  assertTransition(from: S, to: S): void;
  next(from: S): readonly S[];
  isTerminal(s: S): boolean;
  isState(v: string): v is S;
}

function defineMachine<const S extends string>(
  name: string,
  states: readonly S[],
  initial: readonly S[],
  terminal: readonly S[],
  edges: ReadonlyArray<readonly [S, S]>,
): StateMachine<S> {
  const map = new Map<S, Set<S>>();
  for (const s of states) map.set(s, new Set());
  for (const [from, to] of edges) {
    const set = map.get(from);
    if (!set || !map.has(to)) throw new Error(`${name}: unknown state in edge ${from} -> ${to}`);
    set.add(to);
  }
  const stateSet = new Set<string>(states);
  return {
    name, states, initial, terminal,
    canTransition: (from, to) => map.get(from)?.has(to) ?? false,
    assertTransition(from, to) {
      if (!(map.get(from)?.has(to) ?? false)) throw new InvalidTransitionError(name, from, to);
    },
    next: (from) => [...(map.get(from) ?? [])],
    isTerminal: (s) => terminal.includes(s),
    isState: (v): v is S => stateSet.has(v),
  };
}

/** SM-ORDER: backend order aggregate (USER_FLOWS.md §7). */
export const ORDER_STATES = ['Quoted', 'Expired', 'AwaitingSignature', 'Abandoned', 'Submitted', 'Failed', 'Escrowed',
  'Provisioning', 'Active', 'Cancelled', 'Disputed', 'Stopped', 'Completed', 'Resolved'] as const;
export type OrderState = (typeof ORDER_STATES)[number];
export const SM_ORDER = defineMachine('SM-ORDER', ORDER_STATES, ['Quoted'],
  ['Cancelled', 'Stopped', 'Completed', 'Resolved', 'Failed', 'Expired', 'Abandoned'], [
    ['Quoted', 'Expired'], ['Quoted', 'AwaitingSignature'], ['AwaitingSignature', 'Submitted'],
    ['AwaitingSignature', 'Abandoned'], ['Submitted', 'Failed'], ['Submitted', 'Escrowed'],
    ['Escrowed', 'Provisioning'], ['Escrowed', 'Failed'], ['Provisioning', 'Active'], ['Provisioning', 'Cancelled'],
    // Reorg removing OrderCreated before confirmStart (coordination table, USER_FLOWS.md §7).
    ['Provisioning', 'Failed'],
    ['Active', 'Disputed'], ['Active', 'Stopped'], ['Active', 'Completed'],
    ['Stopped', 'Disputed'], ['Completed', 'Disputed'], ['Disputed', 'Resolved'],
  ]);

/** SM-PAY: payment transaction tracking. */
export const PAY_STATES = ['AwaitingApproval', 'ApprovalSubmitted', 'AwaitingSignature', 'Submitted', 'Rejected', 'Confirming',
  'Replaced', 'Dropped', 'Confirmed', 'Reverted', 'Finalized', 'Reorged', 'Failed'] as const;
export type PayState = (typeof PAY_STATES)[number];
export const SM_PAY = defineMachine('SM-PAY', PAY_STATES, ['AwaitingApproval', 'AwaitingSignature'],
  ['Rejected', 'Reverted', 'Finalized', 'Failed', 'Dropped'], [
    ['AwaitingApproval', 'ApprovalSubmitted'], ['ApprovalSubmitted', 'AwaitingSignature'], ['ApprovalSubmitted', 'Failed'],
    ['AwaitingSignature', 'Submitted'], ['AwaitingSignature', 'Rejected'],
    ['Submitted', 'Confirming'], ['Submitted', 'Replaced'], ['Submitted', 'Dropped'],
    ['Confirming', 'Confirmed'], ['Confirming', 'Reverted'],
    ['Confirmed', 'Finalized'], ['Confirmed', 'Reorged'], ['Reorged', 'Submitted'], ['Reorged', 'Dropped'],
    ['Replaced', 'Confirming'], ['Replaced', 'Failed'],
  ]);

/** SM-ESCROW: on-chain GpuEscrow.Status mirror (written only by the indexer). */
export const ESCROW_STATES = ['Pending', 'Active', 'Cancelled', 'Stopped', 'Completed', 'Disputed', 'Resolved'] as const;
export type EscrowState = (typeof ESCROW_STATES)[number];
export const SM_ESCROW = defineMachine('SM-ESCROW', ESCROW_STATES, ['Pending'], ['Cancelled', 'Resolved'], [
  ['Pending', 'Active'], ['Pending', 'Cancelled'], ['Active', 'Stopped'], ['Active', 'Completed'],
  ['Active', 'Disputed'], ['Stopped', 'Disputed'], ['Completed', 'Disputed'], ['Disputed', 'Resolved'],
]);

/** SM-INSTANCE: provider resource. */
export const INSTANCE_STATES = ['Requested', 'Creating', 'CreateUncertain', 'CreateFailed', 'Booting', 'Running', 'BootTimeout',
  'Unhealthy', 'Terminating', 'Terminated', 'TerminateFailed', 'OrphanCandidate', 'Unmanaged'] as const;
export type InstanceState = (typeof INSTANCE_STATES)[number];
export const SM_INSTANCE = defineMachine('SM-INSTANCE', INSTANCE_STATES, ['Requested', 'OrphanCandidate', 'Unmanaged'],
  ['Terminated', 'CreateFailed', 'Unmanaged'], [
    ['Requested', 'Creating'], ['Requested', 'CreateUncertain'], ['Requested', 'CreateFailed'],
    ['CreateUncertain', 'Creating'], ['CreateUncertain', 'Requested'],
    ['Creating', 'Booting'], ['Booting', 'Running'], ['Booting', 'BootTimeout'],
    ['Running', 'Unhealthy'], ['Unhealthy', 'Running'], ['Unhealthy', 'Terminating'],
    ['Running', 'Terminating'], ['BootTimeout', 'Terminating'],
    // Cleanup of a created instance before readiness (cancel, reorg, compensation).
    ['Creating', 'Terminating'], ['Booting', 'Terminating'],
    ['Terminating', 'Terminated'], ['Terminating', 'TerminateFailed'], ['TerminateFailed', 'Terminating'],
    ['OrphanCandidate', 'Terminating'], ['OrphanCandidate', 'Running'],
  ]);

/** SM-PROVJOB: provisioning steps. */
export const PROVJOB_STATES = ['Queued', 'Verifying', 'Compensating', 'IntentPersisted', 'LookingUp', 'AwaitingProvider', 'Creating',
  'CreateUncertain', 'ProviderReady', 'ConfirmingOnChain', 'Done', 'RetryScheduled', 'Compensated', 'DeadLetter'] as const;
export type ProvJobState = (typeof PROVJOB_STATES)[number];
export const SM_PROVJOB = defineMachine('SM-PROVJOB', PROVJOB_STATES, ['Queued'], ['Done', 'Compensated', 'DeadLetter'], [
  ['Queued', 'Verifying'], ['Verifying', 'Compensating'], ['Verifying', 'IntentPersisted'], ['Verifying', 'RetryScheduled'],
  ['IntentPersisted', 'LookingUp'], ['LookingUp', 'AwaitingProvider'], ['LookingUp', 'Creating'],
  ['Creating', 'AwaitingProvider'], ['Creating', 'CreateUncertain'], ['CreateUncertain', 'LookingUp'],
  ['AwaitingProvider', 'ProviderReady'], ['AwaitingProvider', 'Compensating'], ['AwaitingProvider', 'RetryScheduled'],
  ['ProviderReady', 'ConfirmingOnChain'], ['ConfirmingOnChain', 'Done'], ['ConfirmingOnChain', 'Compensating'],
  ['ConfirmingOnChain', 'RetryScheduled'], ['RetryScheduled', 'Verifying'], ['RetryScheduled', 'Compensating'],
  ['Compensating', 'Compensated'], ['Compensating', 'DeadLetter'],
  // Duplicate/at-least-once delivery may resume any persisted step from Verifying again.
  ['LookingUp', 'RetryScheduled'], ['Creating', 'RetryScheduled'], ['ProviderReady', 'RetryScheduled'],
]);

/** SM-JOB: durable queue job (column values of `jobs.status`). */
export const JOB_STATES = ['pending', 'running', 'succeeded', 'dead', 'cancelled'] as const;
export type JobState = (typeof JOB_STATES)[number];
export const SM_JOB = defineMachine('SM-JOB', JOB_STATES, ['pending'], ['succeeded', 'cancelled'], [
  ['pending', 'running'], ['running', 'running'], ['running', 'succeeded'], ['running', 'pending'],
  ['running', 'dead'], ['dead', 'pending'], ['pending', 'cancelled'],
]);

/** SM-RESERVATION: admission reservation (proposed, USER_FLOWS.md UF-32). */
export const RESERVATION_STATES = ['reserved', 'permit_issued', 'order_detected', 'consumed', 'provisioning', 'expired',
  'released', 'cancelled', 'reconciliation_required'] as const;
export type ReservationState = (typeof RESERVATION_STATES)[number];
/** Reservation states that still hold capacity and float. */
export const ACTIVE_RESERVATION_STATES: readonly ReservationState[] = ['reserved', 'permit_issued', 'order_detected', 'consumed', 'expired', 'cancelled', 'reconciliation_required'];
export const SM_RESERVATION = defineMachine('SM-RESERVATION', RESERVATION_STATES, ['reserved'], ['released', 'provisioning'], [
  ['reserved', 'permit_issued'], ['reserved', 'released'],
  ['permit_issued', 'order_detected'], ['permit_issued', 'expired'], ['permit_issued', 'cancelled'],
  ['order_detected', 'consumed'], ['consumed', 'provisioning'],
  ['expired', 'released'], ['expired', 'order_detected'],
  ['order_detected', 'reconciliation_required'], ['consumed', 'reconciliation_required'],
  ['reconciliation_required', 'consumed'], ['reconciliation_required', 'released'],
  ['cancelled', 'released'],
  // The order ended (stopped, completed or cancelled): its capacity is free again (M-F-22).
  ['consumed', 'released'],
]);

/** SM-SIGNERTX: backend-signed transaction. */
export const SIGNERTX_STATES = ['Intent', 'NonceAssigned', 'Signed', 'Broadcast', 'Mined', 'Reverted', 'Replacing', 'Uncertain', 'Final'] as const;
export type SignerTxState = (typeof SIGNERTX_STATES)[number];
export const SM_SIGNERTX = defineMachine('SM-SIGNERTX', SIGNERTX_STATES, ['Intent'], ['Reverted', 'Final'], [
  ['Intent', 'NonceAssigned'], ['NonceAssigned', 'Signed'], ['Signed', 'Broadcast'],
  ['Broadcast', 'Mined'], ['Broadcast', 'Reverted'], ['Broadcast', 'Replacing'], ['Broadcast', 'Uncertain'],
  ['Replacing', 'Broadcast'], ['Uncertain', 'Mined'], ['Uncertain', 'Broadcast'], ['Mined', 'Final'],
  // A crash after signing and before broadcast is reconciled like an uncertain broadcast.
  ['Signed', 'Uncertain'],
]);

/** SM-SETTLEMENT. */
export const SETTLEMENT_STATES = ['NotStarted', 'Accruing', 'Frozen', 'Settling', 'Settled'] as const;
export type SettlementState = (typeof SETTLEMENT_STATES)[number];
export const SM_SETTLEMENT = defineMachine('SM-SETTLEMENT', SETTLEMENT_STATES, ['NotStarted'], ['Settled'], [
  ['NotStarted', 'Accruing'], ['Accruing', 'Accruing'], ['Accruing', 'Frozen'], ['Frozen', 'Settling'],
  ['Accruing', 'Settling'], ['Settling', 'Settled'], ['NotStarted', 'Settled'], ['Settling', 'Frozen'],
]);

/** SM-REFUND. */
export const REFUND_STATES = ['Triggered', 'TxSubmitted', 'Confirmed', 'Failed', 'Finalized'] as const;
export type RefundState = (typeof REFUND_STATES)[number];
export const SM_REFUND = defineMachine('SM-REFUND', REFUND_STATES, ['Triggered'], ['Finalized'], [
  ['Triggered', 'TxSubmitted'], ['TxSubmitted', 'Confirmed'], ['TxSubmitted', 'Failed'], ['Failed', 'TxSubmitted'], ['Confirmed', 'Finalized'],
]);

/** SM-DISPUTE. */
export const DISPUTE_STATES = ['Opened', 'UnderReview', 'ProposalPending', 'ResolvedBuyer', 'ResolvedProvider', 'ResolvedSplit'] as const;
export type DisputeState = (typeof DISPUTE_STATES)[number];
export const SM_DISPUTE = defineMachine('SM-DISPUTE', DISPUTE_STATES, ['Opened'], ['ResolvedBuyer', 'ResolvedProvider', 'ResolvedSplit'], [
  ['Opened', 'UnderReview'], ['UnderReview', 'ProposalPending'],
  ['ProposalPending', 'ResolvedBuyer'], ['ProposalPending', 'ResolvedProvider'], ['ProposalPending', 'ResolvedSplit'],
]);

export const ALL_MACHINES = [SM_ORDER, SM_PAY, SM_ESCROW, SM_INSTANCE, SM_PROVJOB, SM_JOB, SM_RESERVATION, SM_SIGNERTX,
  SM_SETTLEMENT, SM_REFUND, SM_DISPUTE] as const;

/** Health check classification (UF-17). Only `instance_failure` counts toward the failure threshold. */
export const HEALTH_CLASSES = ['healthy', 'instance_failure', 'provider_api_outage', 'rpc_or_network_outage', 'ambiguous'] as const;
export type HealthClass = (typeof HEALTH_CLASSES)[number];

/** Reconciliation finding kinds (UF-30). */
export const FINDING_KINDS = ['ORPHAN_INSTANCE', 'DUPLICATE_INSTANCE', 'MISSING_INSTANCE', 'RELEASE_LAG', 'EVENT_GAP', 'REORGED_ORDER',
  'BALANCE_MISMATCH', 'RESERVATION_STUCK', 'SIGNER_NONCE_GAP', 'FLOAT_MISMATCH', 'UNMANAGED_RESOURCE', 'COMPENSATION_REQUIRED',
  'SETTLEMENT_INVARIANT'] as const;
export type FindingKind = (typeof FINDING_KINDS)[number];
