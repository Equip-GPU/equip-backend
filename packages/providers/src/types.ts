/**
 * GPU provider adapter contract (ARCHITECTURE.md §11.2, revised Subphase 2.0). Unsupported or
 * unverified capabilities are explicit values, never silent no-ops. Provider data is
 * provider-authoritative; the database only stores the last observation with a timestamp.
 */

export type Supported<T> = { supported: true; value: T } | { supported: false; reason: string };

/** Evidence level of a capability (CLAUDE.md §13): documented by the vendor, mocked, or verified live. */
export type CapabilityEvidence = 'documented' | 'mocked' | 'verified' | 'unsupported';

export interface ProviderCapabilities {
  billingGranularitySeconds: number;
  /** RunPod: false (no idempotency key documented). */
  idempotentCreate: boolean;
  supportsTags: CapabilityEvidence;
  supportsNameLookup: CapabilityEvidence;
  /** Per-instance buyer SSH key injection. */
  supportsSshKeyInjection: CapabilityEvidence;
  supportsRestart: CapabilityEvidence;
  supportsBalance: CapabilityEvidence;
  supportsUsage: CapabilityEvidence;
  maxRequestsPerMinute: number;
}

export interface Offering {
  offeringRef: string;
  gpuModel: string;
  vramGb: number;
  vcpu: number | null;
  ramGb: number | null;
  regionCode: string | null;
  /** Provider cost per unit-hour in USD base units (6 decimals); null when the provider does not report it. */
  costPerUnitHourUsd6: bigint | null;
}

export interface Availability {
  offeringRef: string;
  /** null = unknown (never treat unknown as available). */
  availableUnits: number | null;
  /** Units EQUIP sells for this offering in total, when known (shown as "x of total"). */
  totalUnits?: number | null;
  observedAt: Date;
  source: 'provider_api' | 'mock';
}

export interface ManagedRef {
  env: string;
  chainId: number;
  /** First 8 hex characters of the escrow address (namespace across deployments). */
  escrowTag: string;
  onchainOrderId: bigint;
}

export interface CreateInstanceRequest {
  ref: ManagedRef;
  offeringRef: string;
  units: number;
  /** Validated OpenSSH public key line (never a private key). */
  sshPublicKey: string;
}

export type ProviderInstanceStatus = 'provisioning' | 'starting' | 'running' | 'exited' | 'error' | 'terminated' | 'unknown';

export interface AccessDetails {
  host: string;
  port: number;
  username: string;
}

export interface ProviderInstance {
  providerInstanceId: string;
  name: string;
  status: ProviderInstanceStatus;
  /** Parsed EQUIP namespace from the name; null for resources EQUIP does not manage. */
  managedRef: ManagedRef | null;
  createdAt: Date | null;
  costPerHourUsd6: bigint | null;
  access: AccessDetails | null;
}

export type CreateResult =
  | { status: 'created'; instance: ProviderInstance }
  /** Accepted into a provider queue; the instance ID is not known yet. */
  | { status: 'queued'; requestRef: string }
  /** The provider may or may not have created the resource (timeout, crash, 5xx). Reconcile before retrying. */
  | { status: 'uncertain'; reason: string; requestRef?: string }
  | { status: 'rejected'; code: 'out_of_stock' | 'invalid_request' | 'rate_limited' | 'quota' | 'unauthorized'; retryable: boolean; detail: string };

export type TerminateResult =
  | { status: 'terminated' }
  | { status: 'already_gone' }
  | { status: 'failed'; retryable: boolean; reason: string };

export interface ProviderBalance {
  amountUsd6: bigint;
  currency: 'USD';
  observedAt: Date;
  evidence: CapabilityEvidence;
}

export interface UsageRecord {
  providerInstanceId: string | null;
  from: Date;
  to: Date;
  amountUsd6: bigint;
}

/** Transient provider/API failure (timeouts, 5xx, network). Never counted as an instance failure. */
export class ProviderUnavailableError extends Error {
  constructor(message: string, readonly kind: 'timeout' | 'network' | 'server' | 'rate_limited' = 'server') {
    super(message);
    this.name = 'ProviderUnavailableError';
  }
}

/** Permanent request failure (validation, auth). */
export class ProviderRequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'ProviderRequestError';
  }
}

/** Live provider calls are disabled by configuration (PROVIDER_LIVE_ENABLED / missing key / spend cap). */
export class ProviderDisabledError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderDisabledError';
  }
}

export interface GpuProviderAdapter {
  readonly id: string;
  readonly mode: 'mock' | 'sandbox' | 'live';
  readonly capabilities: ProviderCapabilities;
  listOfferings(): Promise<Offering[]>;
  getAvailability(offeringRefs: string[]): Promise<Availability[]>;
  createInstance(req: CreateInstanceRequest): Promise<CreateResult>;
  /** Lookup by EQUIP-managed name; may return more than one resource (duplicates). */
  findManaged(ref: ManagedRef): Promise<ProviderInstance[]>;
  /** null when the provider reports the resource does not exist. */
  getInstance(providerInstanceId: string): Promise<ProviderInstance | null>;
  /** Idempotent; 404 maps to `already_gone`. */
  terminateInstance(providerInstanceId: string): Promise<TerminateResult>;
  restartInstance(providerInstanceId: string): Promise<Supported<void>>;
  /** All resources carrying an EQUIP name in this adapter's namespace (env + chain + escrow). */
  listManagedInstances(): Promise<ProviderInstance[]>;
  /** All resources visible in the account (including unmanaged ones, reported only). */
  listAllInstances(): Promise<ProviderInstance[]>;
  getBalance(): Promise<Supported<ProviderBalance>>;
  getUsage(range: { from: Date; to: Date }): Promise<Supported<UsageRecord[]>>;
}
