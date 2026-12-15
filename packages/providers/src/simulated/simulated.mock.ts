/**
 * SimulatedProvider: the mandatory deterministic provider for local and test environments
 * (FR-SUP-03). It is labelled as simulated everywhere and refuses to run in production.
 * Failure injection covers the scenarios in ARCHITECTURE.md §15.6: timeouts, uncertain creates
 * (resource created but the call fails), duplicates, capacity errors, transient outages, GPU
 * failures and termination failures.
 */
import { randomBytes } from 'node:crypto';
import { managedName, parseManagedName, sameNamespace } from '../naming';
import {
  ProviderUnavailableError, type Availability, type CreateInstanceRequest, type CreateResult, type GpuProviderAdapter, type ManagedRef,
  type Offering, type ProviderBalance, type ProviderCapabilities, type ProviderInstance, type Supported, type TerminateResult, type UsageRecord,
} from '../types';

export type SimulatedFault =
  | 'timeout' | 'uncertain_create' | 'duplicate' | 'out_of_stock' | 'outage' | 'terminate_failure' | 'terminate_timeout' | 'queued';

export interface SimulatedProviderOptions {
  appEnv: string;
  namespace: Pick<ManagedRef, 'env' | 'chainId' | 'escrowTag'>;
  offerings: Array<Offering & { totalUnits: number }>;
  /** Seconds from creation until the instance reports `running`. */
  bootSeconds?: number;
  now?: () => Date;
  /** Fixture balance for reseller float tests (simulated, never real money). */
  balanceUsd6?: bigint;
}

interface SimInstance extends ProviderInstance {
  offeringRef: string;
  units: number;
  createdMs: number;
  failed: boolean;
}

export class SimulatedProvider implements GpuProviderAdapter {
  readonly id = 'simulated';
  readonly mode = 'mock' as const;
  readonly capabilities: ProviderCapabilities = {
    billingGranularitySeconds: 1, idempotentCreate: false, supportsTags: 'mocked', supportsNameLookup: 'mocked',
    supportsSshKeyInjection: 'mocked', supportsRestart: 'mocked', supportsBalance: 'mocked', supportsUsage: 'unsupported', maxRequestsPerMinute: 600,
  };
  private readonly instances = new Map<string, SimInstance>();
  private readonly faults = new Map<string, SimulatedFault[]>();
  private counter = 0;
  private readonly now: () => Date;
  private readonly bootMs: number;
  readonly calls: Array<{ op: string; arg?: string }> = [];
  private balance: bigint | null;

  constructor(private readonly opts: SimulatedProviderOptions) {
    if (opts.appEnv === 'production') throw new Error('SimulatedProvider cannot be used in production');
    this.now = opts.now ?? (() => new Date());
    this.bootMs = (opts.bootSeconds ?? 30) * 1000;
    this.balance = opts.balanceUsd6 ?? null;
  }

  /** Queues a one-shot fault for the next call of `op` (create, get, terminate, list, availability). */
  inject(op: 'create' | 'get' | 'terminate' | 'list' | 'availability' | 'balance', fault: SimulatedFault): void {
    const q = this.faults.get(op) ?? [];
    q.push(fault);
    this.faults.set(op, q);
  }
  /** Marks an instance as failed at the GPU level (verified unhealthy). */
  failGpu(providerInstanceId: string): void {
    const i = this.instances.get(providerInstanceId);
    if (i) { i.failed = true; i.status = 'error'; }
  }
  recoverGpu(providerInstanceId: string): void {
    const i = this.instances.get(providerInstanceId);
    if (i) { i.failed = false; }
  }
  /** Adds a resource that EQUIP does not manage (must never be terminated by reconciliation). */
  addUnmanaged(name: string): string {
    const id = this.nextId();
    this.instances.set(id, this.make(id, name, this.opts.offerings[0]?.offeringRef ?? 'none', 1));
    return id;
  }
  setBalance(v: bigint | null): void { this.balance = v; }
  /** Count of non-terminated resources (used by tests to detect duplicates/orphans). */
  liveInstances(): ProviderInstance[] { return [...this.instances.values()].filter((i) => i.status !== 'terminated').map((i) => this.view(i)); }

  async listOfferings(): Promise<Offering[]> {
    this.calls.push({ op: 'listOfferings' });
    return this.opts.offerings.map(({ totalUnits: _t, ...o }) => o);
  }

  async getAvailability(offeringRefs: string[]): Promise<Availability[]> {
    this.calls.push({ op: 'availability' });
    this.fault('availability');
    return offeringRefs.map((ref) => {
      const o = this.opts.offerings.find((x) => x.offeringRef === ref);
      if (!o) return { offeringRef: ref, availableUnits: null, observedAt: this.now(), source: 'mock' as const };
      const used = [...this.instances.values()].filter((i) => i.offeringRef === ref && i.status !== 'terminated').reduce((s, i) => s + i.units, 0);
      return { offeringRef: ref, availableUnits: Math.max(0, o.totalUnits - used), totalUnits: o.totalUnits, observedAt: this.now(), source: 'mock' as const };
    });
  }

  async createInstance(req: CreateInstanceRequest): Promise<CreateResult> {
    this.calls.push({ op: 'create', arg: managedName(req.ref) });
    if (!sameNamespace(req.ref, this.opts.namespace)) return { status: 'rejected', code: 'invalid_request', retryable: false, detail: 'namespace mismatch' };
    if (!req.sshPublicKey.startsWith('ssh-') && !req.sshPublicKey.startsWith('ecdsa-')) return { status: 'rejected', code: 'invalid_request', retryable: false, detail: 'invalid SSH public key' };
    const fault = this.takeFault('create');
    const name = managedName(req.ref);
    if (fault === 'timeout') throw new ProviderUnavailableError('Simulated create timeout (nothing created)', 'timeout');
    if (fault === 'outage') throw new ProviderUnavailableError('Simulated provider outage', 'server');
    if (fault === 'out_of_stock') return { status: 'rejected', code: 'out_of_stock', retryable: false, detail: 'Simulated capacity error' };
    const [avail] = await this.getAvailability([req.offeringRef]);
    if (!avail || avail.availableUnits === null || avail.availableUnits < req.units) return { status: 'rejected', code: 'out_of_stock', retryable: false, detail: 'No simulated capacity' };
    const id = this.nextId();
    const inst = this.make(id, name, req.offeringRef, req.units);
    this.instances.set(id, inst);
    if (fault === 'duplicate') {
      const id2 = this.nextId();
      this.instances.set(id2, this.make(id2, name, req.offeringRef, req.units));
    }
    if (fault === 'uncertain_create') throw new ProviderUnavailableError('Simulated timeout after the resource was created', 'timeout');
    if (fault === 'queued') return { status: 'queued', requestRef: `simq-${id}` };
    return { status: 'created', instance: this.view(inst) };
  }

  async findManaged(ref: ManagedRef): Promise<ProviderInstance[]> {
    this.calls.push({ op: 'findManaged', arg: managedName(ref) });
    this.fault('list');
    const name = managedName(ref);
    return [...this.instances.values()].filter((i) => i.name === name && i.status !== 'terminated').map((i) => this.view(i));
  }

  async getInstance(providerInstanceId: string): Promise<ProviderInstance | null> {
    this.calls.push({ op: 'get', arg: providerInstanceId });
    this.fault('get');
    const i = this.instances.get(providerInstanceId);
    if (!i || i.status === 'terminated') return null;
    return this.view(i);
  }

  async terminateInstance(providerInstanceId: string): Promise<TerminateResult> {
    this.calls.push({ op: 'terminate', arg: providerInstanceId });
    const fault = this.takeFault('terminate');
    if (fault === 'terminate_failure') return { status: 'failed', retryable: true, reason: 'Simulated termination failure' };
    if (fault === 'terminate_timeout') throw new ProviderUnavailableError('Simulated terminate timeout', 'timeout');
    const i = this.instances.get(providerInstanceId);
    if (!i || i.status === 'terminated') return { status: 'already_gone' };
    i.status = 'terminated';
    return { status: 'terminated' };
  }

  async restartInstance(providerInstanceId: string): Promise<Supported<void>> {
    const i = this.instances.get(providerInstanceId);
    if (i && !i.failed) i.status = 'running';
    return { supported: true, value: undefined };
  }

  async listManagedInstances(): Promise<ProviderInstance[]> {
    this.calls.push({ op: 'listManaged' });
    this.fault('list');
    return [...this.instances.values()].filter((i) => i.status !== 'terminated' && i.managedRef && sameNamespace(i.managedRef, this.opts.namespace)).map((i) => this.view(i));
  }

  async listAllInstances(): Promise<ProviderInstance[]> {
    this.fault('list');
    return [...this.instances.values()].filter((i) => i.status !== 'terminated').map((i) => this.view(i));
  }

  async getBalance(): Promise<Supported<ProviderBalance>> {
    this.fault('balance');
    if (this.balance === null) return { supported: false, reason: 'Simulated provider has no balance fixture configured' };
    return { supported: true, value: { amountUsd6: this.balance, currency: 'USD', observedAt: this.now(), evidence: 'mocked' } };
  }

  async getUsage(): Promise<Supported<UsageRecord[]>> {
    return { supported: false, reason: 'Usage records are not simulated' };
  }

  // -------------------------------------------------------------------------------------------
  /** Per-process prefix: simulated IDs stay unique across worker restarts (the state itself is in memory). */
  private readonly idPrefix = randomBytes(3).toString('hex');
  private nextId(): string { this.counter += 1; return `sim-${this.idPrefix}-${this.counter.toString().padStart(6, '0')}`; }
  private make(id: string, name: string, offeringRef: string, units: number): SimInstance {
    const o = this.opts.offerings.find((x) => x.offeringRef === offeringRef);
    return {
      providerInstanceId: id, name, status: 'provisioning', managedRef: parseManagedName(name), createdAt: this.now(),
      costPerHourUsd6: o?.costPerUnitHourUsd6 != null ? o.costPerUnitHourUsd6 * BigInt(units) : null, access: null,
      offeringRef, units, createdMs: this.now().getTime(), failed: false,
    };
  }
  private view(i: SimInstance): ProviderInstance {
    if (i.status !== 'terminated' && !i.failed) {
      const age = this.now().getTime() - i.createdMs;
      i.status = age >= this.bootMs ? 'running' : age >= this.bootMs / 2 ? 'starting' : 'provisioning';
      if (i.status === 'running' && !i.access) i.access = { host: `${i.providerInstanceId}.simulated.invalid`, port: 22, username: 'root' };
    }
    const { offeringRef: _o, units: _u, createdMs: _c, failed: _f, ...pub } = i;
    return { ...pub };
  }
  private takeFault(op: string): SimulatedFault | undefined {
    const q = this.faults.get(op);
    return q?.shift();
  }
  private fault(op: string): void {
    const f = this.takeFault(op);
    if (f === 'outage' || f === 'timeout') throw new ProviderUnavailableError(`Simulated ${op} ${f}`, f === 'timeout' ? 'timeout' : 'server');
  }
}
