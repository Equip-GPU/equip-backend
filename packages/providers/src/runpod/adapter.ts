/**
 * RunPodProvider (prepared, not live). Primary real-provider candidate (ADR-41); NOT a confirmed
 * partnership. Commercial resale requires RunPod's written permission (OQ-03). Every network call is
 * blocked unless live mode is explicitly enabled with an API key and a spend cap; Phase 2 exercises this
 * adapter only against mocked HTTP responses.
 *
 * Verified against the official OpenAPI document (2.0.0, 2026-12-01):
 * - POST /v2/pods: `name` required, exactly one of gpu/cpu, `image` unless templateId; 201 pod or 202 queued.
 *   No idempotency key or client token → create is never retried blindly (uncertain → reconcile).
 * - GET /v2/pods: cursor pagination, filters by tags only (no name filter) → name lookup scans pages.
 * - GET/DELETE /v2/pods/{id}: DELETE returns 204, 404 when unknown (mapped to already_gone).
 * - POST /v2/pods/{id}/action {action: start|stop|restart|terminate}.
 * - GET /v2/billing/balance {balanceAmount (number), billingMode} and GET /v2/billing/pods.
 * - VERIFIED live (read-only, 2026-12-05, docs/evidence/phase-4/internal-review/runpod-readonly.json): billing balance,
 *   GET /v2/pods list shape, GET /v2/catalog/gpus?include=AVAILABILITY (qualitative HIGH/MEDIUM/LOW/NONE levels).
 * - SSH: account-wide keys via PUT /v2/account/ssh-keys replace the WHOLE key set and would expose every
 *   pod to every buyer's key, so EQUIP never uses them. Per-pod injection through the `PUBLIC_KEY`
 *   container environment variable depends on the image honouring it and is UNVERIFIED.
 */
import { parseUnits } from '@equip-gpu/shared';
import { managedName, parseManagedName, sameNamespace } from '../naming';
import {
  ProviderDisabledError, ProviderRequestError, ProviderUnavailableError, type Availability, type CreateInstanceRequest, type CreateResult,
  type GpuProviderAdapter, type ManagedRef, type Offering, type ProviderBalance, type ProviderCapabilities, type ProviderInstance,
  type ProviderInstanceStatus, type Supported, type TerminateResult, type UsageRecord,
} from '../types';
import type { z } from 'zod';
import { RunPodBalance, RunPodCatalog, RunPodPod, RunPodPodList, RunPodQueuedPod, type RunPodCatalogGpu, type RunPodPodT } from './schemas';

type RunPodCatalogGpuT = z.infer<typeof RunPodCatalogGpu>;

/**
 * Units EQUIP may admit for an offering: 0 when RunPod reports NONE (for the pinned data centers when configured),
 * otherwise the configured capacity bounded by RunPod's per-pod maximum for the cloud type.
 */
export function availableUnitsOf(o: RunPodOfferingConfig, gpu: RunPodCatalogGpuT): number {
  const levels = o.dataCenterIds?.length
    ? (gpu.dataCenters ?? []).filter((d) => o.dataCenterIds!.includes(d.id)).map((d) => d.availability)
    : [gpu.availability ?? 'NONE'];
  if (!levels.some((l) => l !== 'NONE')) return 0;
  const max = (o.cloud === 'SECURE' ? gpu.maxCount?.secure : gpu.maxCount?.community) ?? 0;
  return Math.max(0, Math.min(o.capacityUnits ?? 1, max));
}

/** `HTTP 400: <RunPod detail>` (problem+json `detail` or `title`), single line, at most 240 characters. */
function rejectionDetail(r: { status: number; body: unknown }): string {
  const b = (r.body ?? {}) as { detail?: unknown; title?: unknown };
  const text = typeof b.detail === 'string' ? b.detail : typeof b.title === 'string' ? b.title : '';
  const clean = text.replace(/\s+/g, ' ').trim().slice(0, 200);
  return clean ? `HTTP ${r.status}: ${clean}` : `HTTP ${r.status}`;
}

/** Only this origin may be called (SSRF guard: never a user-supplied URL). */
export const RUNPOD_API_ORIGIN = 'https://api.runpod.io';

export interface RunPodOfferingConfig {
  offeringRef: string;
  gpuTypeId: string;
  gpuModel: string;
  vramGb: number;
  cloud: 'SECURE' | 'COMMUNITY';
  image: string;
  diskGb: number;
  dataCenterIds?: string[];
  /**
   * Maximum concurrent GPU units EQUIP sells for this offering (default 1). RunPod reports availability only as a
   * level (HIGH/MEDIUM/LOW/NONE), so any level other than NONE maps to this cap, bounded by RunPod's `maxCount`.
   */
  capacityUnits?: number;
}

export interface RunPodProviderOptions {
  apiKey: string | undefined;
  liveEnabled: boolean;
  spendCapUsd: number | undefined;
  namespace: Pick<ManagedRef, 'env' | 'chainId' | 'escrowTag'>;
  offerings: RunPodOfferingConfig[];
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Retries for idempotent GET requests only. */
  getRetries?: number;
  now?: () => Date;
}

type HttpResult = { status: number; body: unknown };

const STATUS_MAP: Record<string, ProviderInstanceStatus> = {
  PROVISIONING: 'provisioning', STARTING: 'starting', RUNNING: 'running', EXITED: 'exited', ERROR: 'error', TERMINATED: 'terminated',
};

export class RunPodProvider implements GpuProviderAdapter {
  readonly id = 'runpod';
  readonly mode = 'live' as const;
  readonly capabilities: ProviderCapabilities = {
    billingGranularitySeconds: 1,
    idempotentCreate: false,
    supportsTags: 'documented',
    supportsNameLookup: 'documented',
    supportsSshKeyInjection: 'unsupported',
    supportsRestart: 'documented',
    supportsBalance: 'verified',
    supportsUsage: 'documented',
    maxRequestsPerMinute: 60,
  };
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly getRetries: number;
  private readonly now: () => Date;

  constructor(private readonly opts: RunPodProviderOptions) {
    this.fetchImpl = opts.fetch ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.getRetries = opts.getRetries ?? 2;
    this.now = opts.now ?? (() => new Date());
  }

  private assertEnabled(): string {
    if (!this.opts.liveEnabled) throw new ProviderDisabledError('RunPod live calls are disabled (PROVIDER_LIVE_ENABLED=false)');
    if (!this.opts.apiKey) throw new ProviderDisabledError('PROVIDER_RUNPOD_API_KEY is not configured');
    if (!this.opts.spendCapUsd || this.opts.spendCapUsd <= 0) throw new ProviderDisabledError('PROVIDER_SPEND_CAP_USD must be set before any live provider call');
    return this.opts.apiKey;
  }

  private async request(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<HttpResult> {
    const key = this.assertEnabled();
    if (!path.startsWith('/v2/')) throw new Error('Invalid RunPod path');
    const url = new URL(path, RUNPOD_API_ORIGIN);
    if (url.origin !== RUNPOD_API_ORIGIN) throw new Error('Refusing to call a non-RunPod origin');
    const attempts = method === 'GET' ? this.getRetries + 1 : 1;
    let lastError: unknown;
    for (let i = 0; i < attempts; i++) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
      try {
        const res = await this.fetchImpl(url, {
          method, signal: ctrl.signal,
          headers: { authorization: `Bearer ${key}`, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
        const text = await res.text();
        let parsed: unknown = null;
        if (text) {
          try { parsed = JSON.parse(text) as unknown; } catch { parsed = null; }
        }
        if ((res.status >= 500 || res.status === 429) && i < attempts - 1) { lastError = new ProviderUnavailableError(`RunPod HTTP ${res.status}`); continue; }
        return { status: res.status, body: parsed };
      } catch (e) {
        const kind = e instanceof Error && e.name === 'AbortError' ? 'timeout' : 'network';
        lastError = new ProviderUnavailableError(`RunPod request failed (${kind})`, kind);
        if (i === attempts - 1) throw lastError;
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastError instanceof Error ? lastError : new ProviderUnavailableError('RunPod request failed');
  }

  private toInstance(p: RunPodPodT): ProviderInstance {
    const direct = p.ssh?.direct ?? null;
    const costUsd6 = p.cost !== undefined ? parseUnits(String(p.cost), 6) : null;
    return {
      providerInstanceId: p.id, name: p.name, status: STATUS_MAP[p.status] ?? 'unknown', managedRef: parseManagedName(p.name),
      createdAt: p.createdAt ? new Date(p.createdAt) : null, costPerHourUsd6: costUsd6,
      access: direct ? { host: direct.host, port: direct.port, username: direct.username } : null,
    };
  }

  private unexpected(r: HttpResult, op: string): never {
    if (r.status === 429 || r.status >= 500) throw new ProviderUnavailableError(`RunPod ${op} HTTP ${r.status}`, r.status === 429 ? 'rate_limited' : 'server');
    throw new ProviderRequestError(`RunPod ${op} failed with HTTP ${r.status}`, r.status);
  }

  async listOfferings(): Promise<Offering[]> {
    // Offerings come from approved configuration mapped to documented GPU type IDs; prices are set by admins.
    return this.opts.offerings.map((o) => ({ offeringRef: o.offeringRef, gpuModel: o.gpuModel, vramGb: o.vramGb, vcpu: null, ramGb: null, regionCode: o.dataCenterIds?.[0] ?? null, costPerUnitHourUsd6: null }));
  }

  async getAvailability(offeringRefs: string[]): Promise<Availability[]> {
    const observedAt = this.now();
    const unknown = (offeringRef: string): Availability => ({ offeringRef, availableUnits: null, observedAt, source: 'provider_api' });
    const offerings = offeringRefs.map((ref) => this.opts.offerings.find((o) => o.offeringRef === ref) ?? null);
    const clouds = [...new Set(offerings.flatMap((o) => (o ? [o.cloud] : [])))];
    const catalogs = new Map<string, Map<string, RunPodCatalogGpuT>>();
    for (const cloud of clouds) {
      // One call per cloud type; a failed or unparseable call leaves availability unknown (admission fails closed).
      try {
        const q = new URLSearchParams({ include: 'AVAILABILITY', product: 'POD', cloud, count: '1' });
        const r = await this.request('GET', `/v2/catalog/gpus?${q}`);
        const parsed = r.status === 200 ? RunPodCatalog.safeParse(r.body) : null;
        if (parsed?.success) catalogs.set(cloud, new Map(parsed.data.gpus.map((g) => [g.id, g])));
      } catch (e) {
        if (e instanceof ProviderDisabledError) throw e;
      }
    }
    return offeringRefs.map((ref, i) => {
      const o = offerings[i];
      const gpu = o ? catalogs.get(o.cloud)?.get(o.gpuTypeId) : undefined;
      if (!o || !gpu) return unknown(ref);
      return { offeringRef: ref, availableUnits: availableUnitsOf(o, gpu), totalUnits: o.capacityUnits ?? 1, observedAt, source: 'provider_api' };
    });
  }

  async createInstance(req: CreateInstanceRequest): Promise<CreateResult> {
    if (!sameNamespace(req.ref, this.opts.namespace)) return { status: 'rejected', code: 'invalid_request', retryable: false, detail: 'namespace mismatch' };
    const off = this.opts.offerings.find((o) => o.offeringRef === req.offeringRef);
    if (!off) return { status: 'rejected', code: 'invalid_request', retryable: false, detail: 'unknown offering' };
    const body = {
      name: managedName(req.ref), image: off.image, cloud: off.cloud, disk: off.diskGb,
      gpu: { id: off.gpuTypeId, count: req.units },
      // The buyer's key goes in PUBLIC_KEY, which RunPod official images read to start sshd; an explicit PUBLIC_KEY
      // keeps startSsh from injecting the account-wide keys. `22/tcp` is required for `ssh.direct` (OpenAPI
      // CreatePodRequest.startSsh, 2026-12-09); without it the pod only gets the proxy endpoint and never reports
      // direct access, so it could not become Running (first live order, finding M-F-21).
      env: { PUBLIC_KEY: req.sshPublicKey }, startSsh: true, ports: ['22/tcp'],
      ...(off.dataCenterIds ? { dataCenterIds: off.dataCenterIds } : {}),
    };
    let r: HttpResult;
    try {
      r = await this.request('POST', '/v2/pods', body);
    } catch (e) {
      if (e instanceof ProviderDisabledError) throw e;
      return { status: 'uncertain', reason: e instanceof Error ? e.message : 'request failed' };
    }
    if (r.status === 201 || r.status === 200) {
      const pod = RunPodPod.safeParse(r.body);
      return pod.success ? { status: 'created', instance: this.toInstance(pod.data) } : { status: 'uncertain', reason: 'Unparseable create response' };
    }
    if (r.status === 202) {
      const q = RunPodQueuedPod.safeParse(r.body);
      return q.success ? { status: 'queued', requestRef: q.data.id } : { status: 'uncertain', reason: 'Unparseable queued response' };
    }
    if (r.status >= 500) return { status: 'uncertain', reason: `HTTP ${r.status}` };
    // Mapping per the OpenAPI description of POST /v2/pods (checked 2026-12-09, finding M-F-23). RunPod's own `detail`
    // text is kept (bounded) so the reason reaches last_error and the alert instead of a bare status code.
    const detail = rejectionDetail(r);
    if (r.status === 429) return { status: 'rejected', code: 'rate_limited', retryable: true, detail };
    if (r.status === 401 || r.status === 403) return { status: 'rejected', code: 'unauthorized', retryable: false, detail };
    // 400: "this GPU and data center combination could not be placed" (no capacity carries no machine code of its own).
    if (r.status === 400) return { status: 'rejected', code: 'out_of_stock', retryable: false, detail };
    // 402: insufficient prepaid balance; 409: account usage-tier limit on concurrent GPUs. Neither is a stock problem.
    if (r.status === 402 || r.status === 409) return { status: 'rejected', code: 'quota', retryable: false, detail };
    return { status: 'rejected', code: 'invalid_request', retryable: false, detail };
  }

  private async listAllPods(): Promise<RunPodPodT[]> {
    const out: RunPodPodT[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 50; page++) {
      const qs: string = cursor ? `?limit=1000&cursor=${encodeURIComponent(cursor)}` : '?limit=1000';
      const r = await this.request('GET', `/v2/pods${qs}`);
      if (r.status !== 200) this.unexpected(r, 'listPods');
      const parsed = RunPodPodList.safeParse(r.body);
      if (!parsed.success) throw new ProviderUnavailableError('Unparseable listPods response');
      out.push(...parsed.data.pods);
      if (!parsed.data.pagination.hasNextPage || !parsed.data.pagination.nextCursor) return out;
      cursor = parsed.data.pagination.nextCursor;
    }
    throw new ProviderUnavailableError('listPods pagination exceeded the safety bound');
  }

  async findManaged(ref: ManagedRef): Promise<ProviderInstance[]> {
    const name = managedName(ref);
    return (await this.listAllPods()).filter((p) => p.name === name && p.status !== 'TERMINATED').map((p) => this.toInstance(p));
  }

  async getInstance(providerInstanceId: string): Promise<ProviderInstance | null> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(providerInstanceId)) throw new Error('Invalid provider instance id');
    const r = await this.request('GET', `/v2/pods/${providerInstanceId}`);
    if (r.status === 404) return null;
    if (r.status !== 200) this.unexpected(r, 'getPod');
    const p = RunPodPod.safeParse(r.body);
    if (!p.success) throw new ProviderUnavailableError('Unparseable getPod response');
    return p.data.status === 'TERMINATED' ? null : this.toInstance(p.data);
  }

  async terminateInstance(providerInstanceId: string): Promise<TerminateResult> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(providerInstanceId)) throw new Error('Invalid provider instance id');
    let r: HttpResult;
    try {
      r = await this.request('DELETE', `/v2/pods/${providerInstanceId}`);
    } catch (e) {
      if (e instanceof ProviderDisabledError) throw e;
      return { status: 'failed', retryable: true, reason: e instanceof Error ? e.message : 'request failed' };
    }
    if (r.status === 204 || r.status === 200) return { status: 'terminated' };
    if (r.status === 404) return { status: 'already_gone' };
    return { status: 'failed', retryable: r.status === 429 || r.status >= 500 || r.status === 409, reason: `HTTP ${r.status}` };
  }

  async restartInstance(): Promise<Supported<void>> {
    return { supported: false, reason: 'Restart is documented (POST /v2/pods/{id}/action) but not enabled until verified with an approved test' };
  }

  async listManagedInstances(): Promise<ProviderInstance[]> {
    return (await this.listAllPods()).filter((p) => p.status !== 'TERMINATED').map((p) => this.toInstance(p))
      .filter((i) => i.managedRef !== null && sameNamespace(i.managedRef, this.opts.namespace));
  }

  async listAllInstances(): Promise<ProviderInstance[]> {
    return (await this.listAllPods()).filter((p) => p.status !== 'TERMINATED').map((p) => this.toInstance(p));
  }

  async getBalance(): Promise<Supported<ProviderBalance>> {
    const r = await this.request('GET', '/v2/billing/balance');
    if (r.status !== 200) this.unexpected(r, 'getBalance');
    const b = RunPodBalance.safeParse(r.body);
    if (!b.success) throw new ProviderUnavailableError('Unparseable balance response');
    const amount = parseUnits(String(b.data.balanceAmount), 6);
    if (amount === null) throw new ProviderUnavailableError('Balance amount is not a plain decimal');
    // VERIFIED shape: recorded live response {balanceAmount: 0, billingMode: 'PREPAID'} matched the new account's dashboard
    // balance (docs/evidence/phase-4/internal-review/runpod-readonly.json, 2026-12-05). Only prepaid accounts are trusted:
    // a postpaid balance is not a spending limit.
    const evidence = b.data.billingMode === 'PREPAID' ? 'verified' : 'documented';
    return { supported: true, value: { amountUsd6: amount, currency: 'USD', observedAt: this.now(), evidence } };
  }

  async getUsage(): Promise<Supported<UsageRecord[]>> {
    return { supported: false, reason: 'GET /v2/billing/pods is documented; parsing is deferred until a recorded response exists' };
  }
}
