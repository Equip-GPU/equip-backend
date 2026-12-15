import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { escrowTagOf, managedName, parseManagedName } from './naming';
import { availableUnitsOf, RunPodProvider, type RunPodProviderOptions } from './runpod/adapter';
import { SimulatedProvider } from './simulated/simulated.mock';
import { ProviderDisabledError, ProviderUnavailableError, type ManagedRef } from './types';

const NS = { env: 'test', chainId: 31337, escrowTag: escrowTagOf('0x5100000000000000000000000000000000000e5c') };
const ref = (id: bigint): ManagedRef => ({ ...NS, onchainOrderId: id });
const SSH = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBERERERERERERERERERERERERERERERERERERERERER';

describe('managed naming', () => {
  it('round-trips and rejects foreign names', () => {
    const n = managedName(ref(42n));
    expect(n).toBe('equip-test-31337-51000000-42');
    expect(parseManagedName(n)).toEqual(ref(42n));
    expect(parseManagedName('my-dev-pod')).toBeNull();
    expect(parseManagedName('equip-test-31337-zz000000-1')).toBeNull();
  });
  it('treats names with another prefix as foreign', () => {
    expect(parseManagedName('other-test-31337-51000000-42')).toBeNull();
    expect(parseManagedName('other-test-31337-zz000000-1')).toBeNull();
  });
});

function sim(now = { t: 0 }) {
  return new SimulatedProvider({
    appEnv: 'test', namespace: NS, bootSeconds: 20, now: () => new Date(1_800_000_000_000 + now.t * 1000),
    offerings: [{ offeringRef: 'sim-h100', gpuModel: 'H100', vramGb: 80, vcpu: 16, ramGb: 128, regionCode: 'sim-eu', costPerUnitHourUsd6: 2_000_000n, totalUnits: 2 }],
  });
}

describe('SimulatedProvider', () => {
  it('refuses production', () => {
    expect(() => new SimulatedProvider({ appEnv: 'production', namespace: NS, offerings: [] })).toThrow(/production/);
  });
  it('boots deterministically and exposes access only when running', async () => {
    const clock = { t: 0 };
    const p = sim(clock);
    const r = await p.createInstance({ ref: ref(1n), offeringRef: 'sim-h100', units: 1, sshPublicKey: SSH });
    expect(r.status).toBe('created');
    const id = r.status === 'created' ? r.instance.providerInstanceId : '';
    expect((await p.getInstance(id))?.access).toBeNull();
    clock.t = 25;
    const running = await p.getInstance(id);
    expect(running?.status).toBe('running');
    expect(running?.access?.host).toContain('simulated.invalid');
  });
  it('uncertain create leaves a resource that lookup finds', async () => {
    const p = sim();
    p.inject('create', 'uncertain_create');
    await expect(p.createInstance({ ref: ref(2n), offeringRef: 'sim-h100', units: 1, sshPublicKey: SSH })).rejects.toBeInstanceOf(ProviderUnavailableError);
    expect(await p.findManaged(ref(2n))).toHaveLength(1);
  });
  it('timeout creates nothing; duplicate creates two; capacity is enforced', async () => {
    const p = sim();
    p.inject('create', 'timeout');
    await expect(p.createInstance({ ref: ref(3n), offeringRef: 'sim-h100', units: 1, sshPublicKey: SSH })).rejects.toThrow();
    expect(await p.findManaged(ref(3n))).toHaveLength(0);
    p.inject('create', 'duplicate');
    await p.createInstance({ ref: ref(4n), offeringRef: 'sim-h100', units: 1, sshPublicKey: SSH });
    expect(await p.findManaged(ref(4n))).toHaveLength(2);
    const r = await p.createInstance({ ref: ref(5n), offeringRef: 'sim-h100', units: 1, sshPublicKey: SSH });
    expect(r).toMatchObject({ status: 'rejected', code: 'out_of_stock' });
  });
  it('termination is idempotent and failure-injectable; unmanaged resources are listed separately', async () => {
    const p = sim();
    const r = await p.createInstance({ ref: ref(6n), offeringRef: 'sim-h100', units: 1, sshPublicKey: SSH });
    const id = r.status === 'created' ? r.instance.providerInstanceId : '';
    p.inject('terminate', 'terminate_failure');
    expect(await p.terminateInstance(id)).toMatchObject({ status: 'failed', retryable: true });
    expect(await p.terminateInstance(id)).toEqual({ status: 'terminated' });
    expect(await p.terminateInstance(id)).toEqual({ status: 'already_gone' });
    p.addUnmanaged('someone-else-pod');
    expect(await p.listManagedInstances()).toHaveLength(0);
    expect(await p.listAllInstances()).toHaveLength(1);
  });
});

/** Mock fetch built from documentation-derived fixtures (RunPod OpenAPI 2.0.0); no network access. */
function mockFetch(routes: Array<(url: URL, init: RequestInit) => Response | Promise<Response> | null>) {
  const calls: Array<{ method: string; url: string; auth: string | null; body: unknown }> = [];
  const f = (async (input: URL | string | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const headers = new Headers(init.headers);
    calls.push({ method: init.method ?? 'GET', url: url.toString(), auth: headers.get('authorization'), body: init.body ? JSON.parse(String(init.body)) : null });
    for (const r of routes) {
      const res = await r(url, init);
      if (res) return res;
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  return { f, calls };
}
const json = (status: number, body: unknown) => new Response(body === null ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const pod = (id: string, name: string, status = 'RUNNING') => ({ id, name, status, cost: 2.69, createdAt: '2026-12-01T00:00:00Z', ssh: { direct: { host: '203.0.113.10', port: 22022, username: 'root', command: 'ssh' }, proxy: null } });

function runpod(f: typeof fetch, over: Partial<RunPodProviderOptions> = {}) {
  return new RunPodProvider({
    apiKey: 'test-key-not-real', liveEnabled: true, spendCapUsd: 10, namespace: NS, fetch: f, timeoutMs: 50, getRetries: 1,
    offerings: [{ offeringRef: 'rp-h100', gpuTypeId: 'NVIDIA H100 80GB HBM3', gpuModel: 'H100', vramGb: 80, cloud: 'SECURE', image: 'example/image:tag', diskGb: 40 }],
    ...over,
  });
}

describe('RunPodProvider (mocked HTTP)', () => {
  it('is disabled unless live mode, API key and spend cap are configured', async () => {
    const { f, calls } = mockFetch([]);
    await expect(runpod(f, { liveEnabled: false }).getInstance('abc')).rejects.toBeInstanceOf(ProviderDisabledError);
    await expect(runpod(f, { apiKey: undefined }).getInstance('abc')).rejects.toBeInstanceOf(ProviderDisabledError);
    await expect(runpod(f, { spendCapUsd: undefined }).getInstance('abc')).rejects.toBeInstanceOf(ProviderDisabledError);
    expect(calls).toHaveLength(0);
  });
  it('creates a pod with the managed name and never retries POST', async () => {
    const { f, calls } = mockFetch([(u, i) => (u.pathname === '/v2/pods' && i.method === 'POST' ? json(201, pod('p1', 'equip-test-31337-51000000-9', 'PROVISIONING')) : null)]);
    const r = await runpod(f).createInstance({ ref: ref(9n), offeringRef: 'rp-h100', units: 1, sshPublicKey: SSH });
    expect(r).toMatchObject({ status: 'created', instance: { providerInstanceId: 'p1', status: 'provisioning' } });
    expect(calls[0]).toMatchObject({ method: 'POST', url: 'https://api.runpod.io/v2/pods', auth: 'Bearer test-key-not-real' });
    expect(calls[0]?.body).toMatchObject({ name: 'equip-test-31337-51000000-9', gpu: { id: 'NVIDIA H100 80GB HBM3', count: 1 }, cloud: 'SECURE', startSsh: true, ports: ['22/tcp'], env: { PUBLIC_KEY: SSH } });
  });
  it('maps 202 to queued, timeouts and 5xx to uncertain, 429 to retryable rejection', async () => {
    const queued = mockFetch([() => json(202, { id: 'q1', status: 'QUEUED', podId: null, name: 'x' })]);
    expect(await runpod(queued.f).createInstance({ ref: ref(1n), offeringRef: 'rp-h100', units: 1, sshPublicKey: SSH })).toEqual({ status: 'queued', requestRef: 'q1' });
    const slow = mockFetch([(_u, i) => new Promise((_res, rej) => { i.signal?.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' }))); })]);
    const r = await runpod(slow.f).createInstance({ ref: ref(1n), offeringRef: 'rp-h100', units: 1, sshPublicKey: SSH });
    expect(r.status).toBe('uncertain');
    expect(slow.calls).toHaveLength(1);
    const err = mockFetch([() => json(503, { error: 'unavailable' })]);
    expect((await runpod(err.f).createInstance({ ref: ref(1n), offeringRef: 'rp-h100', units: 1, sshPublicKey: SSH })).status).toBe('uncertain');
    expect(err.calls).toHaveLength(1);
    const limited = mockFetch([() => json(429, {})]);
    expect(await runpod(limited.f).createInstance({ ref: ref(1n), offeringRef: 'rp-h100', units: 1, sshPublicKey: SSH })).toMatchObject({ status: 'rejected', code: 'rate_limited', retryable: true });
  });
  it('maps RunPod create failures per the documented status table and keeps RunPod detail (M-F-23)', async () => {
    const create = (status: number, body: unknown) => runpod(mockFetch([() => json(status, body)]).f).createInstance({ ref: ref(9n), offeringRef: 'rp-h100', units: 1, sshPublicKey: SSH });
    expect(await create(400, { title: 'Bad Request', status: 400, detail: 'there are no instances available\nfor this GPU' }))
      .toEqual({ status: 'rejected', code: 'out_of_stock', retryable: false, detail: 'HTTP 400: there are no instances available for this GPU' });
    expect(await create(402, { title: 'Payment Required', status: 402, detail: 'insufficient balance' })).toMatchObject({ code: 'quota', detail: 'HTTP 402: insufficient balance' });
    expect(await create(409, { title: 'Conflict', status: 409, detail: 'usage tier limit' })).toMatchObject({ code: 'quota' });
    expect(await create(422, null)).toMatchObject({ code: 'invalid_request', detail: 'HTTP 422' });
    const long = await create(400, { detail: 'x'.repeat(500) });
    expect(long.status === 'rejected' ? long.detail.length : 0).toBeLessThanOrEqual(210);
  });
  it('finds managed pods by scanning all pages and filtering by namespace', async () => {
    const { f } = mockFetch([(u) => {
      if (u.pathname !== '/v2/pods') return null;
      if (!u.searchParams.get('cursor')) return json(200, { pods: [pod('a', 'equip-test-31337-51000000-9'), pod('b', 'personal-notebook')], pagination: { nextCursor: 'c2', hasNextPage: true } });
      return json(200, { pods: [pod('c', 'equip-test-31337-51000000-9'), pod('d', 'other-prod-4663-51000000-9'), pod('e', 'equip-test-31337-51000000-10', 'TERMINATED')], pagination: { nextCursor: null, hasNextPage: false } });
    }]);
    const p = runpod(f);
    expect((await p.findManaged(ref(9n))).map((i) => i.providerInstanceId)).toEqual(['a', 'c']);
    expect((await p.listManagedInstances()).map((i) => i.providerInstanceId)).toEqual(['a', 'c']);
    expect((await p.listAllInstances()).map((i) => i.providerInstanceId)).toEqual(['a', 'b', 'c', 'd']);
  });
  it('retries GET on 503 once, maps 404 to null, validates responses and IDs', async () => {
    let n = 0;
    const { f } = mockFetch([(u) => {
      if (u.pathname === '/v2/pods/p1') { n += 1; return n === 1 ? json(503, {}) : json(200, pod('p1', 'equip-test-31337-51000000-1')); }
      if (u.pathname === '/v2/pods/bad') return json(200, { unexpected: true });
      return null;
    }]);
    const p = runpod(f);
    expect((await p.getInstance('p1'))?.access).toEqual({ host: '203.0.113.10', port: 22022, username: 'root' });
    expect(await p.getInstance('missing')).toBeNull();
    await expect(p.getInstance('bad')).rejects.toBeInstanceOf(ProviderUnavailableError);
    await expect(p.getInstance('../../v1/secrets')).rejects.toThrow(/Invalid/);
  });
  it('terminate maps 204, 404 and 5xx', async () => {
    const { f } = mockFetch([(u, i) => {
      if (i.method !== 'DELETE') return null;
      if (u.pathname.endsWith('/ok')) return json(204, null);
      if (u.pathname.endsWith('/gone')) return json(404, {});
      return json(500, {});
    }]);
    const p = runpod(f);
    expect(await p.terminateInstance('ok')).toEqual({ status: 'terminated' });
    expect(await p.terminateInstance('gone')).toEqual({ status: 'already_gone' });
    expect(await p.terminateInstance('err')).toMatchObject({ status: 'failed', retryable: true });
  });
  it('trusts a prepaid balance (verified shape) and keeps a postpaid balance untrusted', async () => {
    const pre = mockFetch([(u) => (u.pathname === '/v2/billing/balance' ? json(200, { balanceAmount: 123.45, billingMode: 'PREPAID' }) : null)]);
    expect(await runpod(pre.f).getBalance()).toMatchObject({ supported: true, value: { amountUsd6: 123_450_000n, evidence: 'verified' } });
    const post = mockFetch([(u) => (u.pathname === '/v2/billing/balance' ? json(200, { balanceAmount: 5, billingMode: 'POSTPAID' }) : null)]);
    expect(await runpod(post.f).getBalance()).toMatchObject({ value: { evidence: 'documented' } });
  });
  it('maps catalog availability levels to units (recorded live response shape)', async () => {
    const catalog = JSON.parse(readFileSync(new URL('../test/fixtures/runpod-catalog.json', import.meta.url), 'utf8')) as { results: Array<{ path: string; body: unknown }> };
    const body = catalog.results.find((r) => r.path.startsWith('/v2/catalog/gpus'))!.body;
    const { f, calls } = mockFetch([(u) => (u.pathname === '/v2/catalog/gpus' ? json(200, body) : null)]);
    const p = runpod(f, { offerings: [
      { offeringRef: 'low', gpuTypeId: 'NVIDIA RTX 2000 Ada Generation', gpuModel: 'RTX 2000 Ada', vramGb: 16, cloud: 'SECURE', image: 'x', diskGb: 20, capacityUnits: 2 },
      { offeringRef: 'none', gpuTypeId: 'NVIDIA RTX A4000', gpuModel: 'RTX A4000', vramGb: 16, cloud: 'SECURE', image: 'x', diskGb: 20 },
      { offeringRef: 'wrong-dc', gpuTypeId: 'NVIDIA RTX 2000 Ada Generation', gpuModel: 'RTX 2000 Ada', vramGb: 16, cloud: 'SECURE', image: 'x', diskGb: 20, dataCenterIds: ['US-GA-2'] },
      { offeringRef: 'missing', gpuTypeId: 'NVIDIA Not A GPU', gpuModel: 'x', vramGb: 1, cloud: 'SECURE', image: 'x', diskGb: 20 },
    ] });
    const a = await p.getAvailability(['low', 'none', 'wrong-dc', 'missing', 'unknown-ref']);
    expect(a.map((x) => x.availableUnits)).toEqual([2, 0, 0, null, null]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toContain('include=AVAILABILITY');
    const down = mockFetch([() => json(500, {})]);
    expect((await runpod(down.f).getAvailability(['rp-h100']))[0]?.availableUnits).toBeNull();
  });
  it('caps configured capacity at RunPod maxCount', () => {
    const o = { offeringRef: 'x', gpuTypeId: 'g', gpuModel: 'g', vramGb: 1, cloud: 'SECURE' as const, image: 'x', diskGb: 1, capacityUnits: 50 };
    expect(availableUnitsOf(o, { id: 'g', availability: 'HIGH', maxCount: { secure: 8 } })).toBe(8);
    expect(availableUnitsOf({ ...o, capacityUnits: undefined }, { id: 'g', availability: 'MEDIUM', maxCount: { secure: 8 } })).toBe(1);
    expect(availableUnitsOf(o, { id: 'g', availability: null })).toBe(0);
  });
  it('declares unverified capabilities explicitly', async () => {
    const p = runpod(mockFetch([]).f);
    expect(p.capabilities.idempotentCreate).toBe(false);
    expect(p.capabilities.supportsSshKeyInjection).toBe('unsupported');
    expect((await p.restartInstance()).supported).toBe(false);
    expect((await p.getAvailability(['unknown-ref']))[0]?.availableUnits).toBeNull();
  });
});
