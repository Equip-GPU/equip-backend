/**
 * Read-only RunPod smoke test (internal order preparation, docs/runbooks/first-internal-order-4663.md step 3).
 *
 * Records the real response shapes the RunPod adapter has never seen: account balance, the GPU catalog with
 * availability, and the pod list. It only sends GET requests to https://api.runpod.io, so it creates nothing and
 * costs nothing. The API key is read from PROVIDER_RUNPOD_API_KEY and is never printed or written.
 *
 *   PROVIDER_RUNPOD_API_KEY=... node --import tsx packages/providers/scripts/runpod-readonly-smoke.mts \
 *     [--gpu "NVIDIA RTX A4000"] [--out docs/evidence/phase-4/internal-review/runpod-readonly.json]
 *
 * The output keeps response bodies (they carry no secrets) so the availability and balance parsers can be built
 * against recorded evidence; pod environment variables are redacted in case an existing pod holds secrets.
 */
import { writeFileSync } from 'node:fs';

const ORIGIN = 'https://api.runpod.io';
const key = process.env.PROVIDER_RUNPOD_API_KEY;
if (!key) {
  process.stderr.write('PROVIDER_RUNPOD_API_KEY is not set (export it in this shell only; never commit it).\n');
  process.exit(2);
}
const arg = (n: string) => {
  const i = process.argv.indexOf(`--${n}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const gpu = arg('gpu');
const out = arg('out') ?? 'docs/evidence/phase-4/internal-review/runpod-readonly.json';

async function get(path: string): Promise<{ path: string; status: number; body: unknown }> {
  const url = new URL(path, ORIGIN);
  if (url.origin !== ORIGIN) throw new Error('refusing non-RunPod origin');
  const r = await fetch(url, { method: 'GET', headers: { authorization: `Bearer ${key}`, accept: 'application/json' }, signal: AbortSignal.timeout(15_000) });
  const text = await r.text();
  let body: unknown = text;
  try { body = JSON.parse(text); } catch { /* keep raw text */ }
  return { path: url.pathname + url.search, status: r.status, body };
}

/** Removes container env values from pod objects (they may hold another workload's secrets). */
function redact(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(redact);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === 'env' ? '[redacted]' : redact(x)]));
  }
  return v;
}

const catalogQuery = new URLSearchParams({ include: 'AVAILABILITY', product: 'POD', cloud: 'SECURE', count: '1' });
const calls = [
  '/v2/billing/balance',
  `/v2/catalog/gpus?${catalogQuery}`,
  ...(gpu ? [`/v2/catalog/gpus/${encodeURIComponent(gpu)}?${catalogQuery}`] : []),
  '/v2/pods',
];
const results = [];
for (const p of calls) {
  try {
    const r = await get(p);
    results.push({ ...r, body: redact(r.body) });
    process.stdout.write(`${r.status} GET ${r.path}\n`);
  } catch (e) {
    results.push({ path: p, status: 0, error: e instanceof Error ? e.message : String(e) });
    process.stdout.write(`ERR GET ${p}\n`);
  }
}
writeFileSync(out, JSON.stringify({ recordedAt: new Date().toISOString(), origin: ORIGIN, readOnly: true, results }, null, 2) + '\n');
process.stdout.write(`written ${out}\n`);
