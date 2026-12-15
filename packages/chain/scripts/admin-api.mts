/**
 * Admin API client for operators without a browser wallet (first internal order, runbook step 10).
 *
 * Signs in with SIWE using a Foundry keystore through `cast wallet sign` (the private key never reaches this process:
 * cast prompts for the keystore password on the terminal), calls one admin endpoint, then logs out. The session cookie
 * and CSRF token live only in memory.
 *
 *   node --import tsx packages/chain/scripts/admin-api.mts --account <finance-admin-account> float
 *   ... float-topup --provider <uuid> --amount 50000000 --evidence "RunPod receipt <id>" --reason "Initial prepaid top-up"
 *   ... float-approve --provider <uuid> --entry <id>              (a DIFFERENT finance account)
 *   ... balance --provider <uuid> --amount 50000000 --evidence "RunPod dashboard <date>"
 *   ... balance-approve --provider <uuid> --snapshot <id>         (a DIFFERENT finance account)
 *   ... alerts | jobs | flags
 *
 * Options: --api <base URL> (default https://api.equipgpu.com), --chain <id> (default 4663),
 * --address <0x..> (skips the extra `cast wallet address` password prompt).
 * Amounts are USD base units with 6 decimals (50 USD = 50000000).
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { getAddress } from 'viem';
import { createSiweMessage } from 'viem/siwe';

const argv = process.argv.slice(2);
const opt = (n: string) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const need = (n: string) => {
  const v = opt(n);
  if (!v) throw new Error(`--${n} is required`);
  return v;
};
const out = (s: string) => process.stdout.write(`${s}\n`);
const command = argv.find((a, i) => !a.startsWith('--') && !argv[i - 1]?.startsWith('--'));
const api = (opt('api') ?? 'https://api.equipgpu.com').replace(/\/$/, '');
const chainId = Number(opt('chain') ?? 4663);
const account = need('account');
if (!/^[A-Za-z0-9._-]+$/.test(account)) throw new Error('Invalid --account name');
if (!command) throw new Error('Missing command (float, float-topup, float-approve, balance, balance-approve, alerts, jobs, flags)');

const cast = (args: string[]) => execFileSync('cast', args, { encoding: 'utf8', stdio: ['inherit', 'pipe', 'inherit'] }).trim();
const address = getAddress(opt('address') ?? cast(['wallet', 'address', '--account', account]));

let cookie = '';
let csrf = '';
async function call(method: string, path: string, body?: unknown, idempotent = false): Promise<unknown> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (cookie) headers.cookie = cookie;
  if (csrf && method !== 'GET') headers['x-csrf-token'] = csrf;
  if (idempotent) headers['idempotency-key'] = randomUUID();
  const r = await fetch(`${api}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
  const text = await r.text();
  let parsed: unknown = text;
  try { parsed = JSON.parse(text); } catch { /* keep text */ }
  if (!r.ok) throw new Error(`${method} ${path} -> HTTP ${r.status}: ${typeof parsed === 'string' ? parsed.slice(0, 300) : JSON.stringify(parsed)}`);
  const set = r.headers.getSetCookie?.() ?? [];
  const session = set.find((c) => c.startsWith('__Host-equip_session='));
  if (session) cookie = session.split(';')[0]!;
  return parsed;
}

async function login(): Promise<void> {
  const n = await call('POST', '/v1/auth/nonce', { address, chainId }) as { nonce: string; issuedAt: string; expiresAt: string; domain: string; uri: string; statement: string; chainId: number };
  const message = createSiweMessage({ address, chainId: n.chainId, domain: n.domain, uri: n.uri, nonce: n.nonce, version: '1', statement: n.statement, issuedAt: new Date(n.issuedAt), expirationTime: new Date(n.expiresAt) });
  out(`Signing SIWE for ${address} on ${n.domain} (chain ${n.chainId}). Statement: "${n.statement}"`);
  const signature = cast(['wallet', 'sign', '--account', account, message]);
  const s = await call('POST', '/v1/auth/verify', { message, signature }) as { csrfToken: string; adminRole: string | null };
  if (!cookie) throw new Error('No session cookie returned');
  if (!s.adminRole) throw new Error(`${address} signed in but is not an admin`);
  csrf = s.csrfToken;
  out(`Signed in as ${s.adminRole}`);
}

const uuid = (v: string) => {
  if (!/^[0-9a-f-]{36}$/i.test(v)) throw new Error('--provider must be the provider UUID (see the float command)');
  return v;
};
const digits = (n: string) => {
  const v = need(n);
  if (!/^[0-9]+$/.test(v)) throw new Error(`--${n} must be an integer`);
  return v;
};

await login();
try {
  let result: unknown;
  switch (command) {
    case 'float': result = await call('GET', '/v1/admin/float'); break;
    case 'alerts': result = await call('GET', '/v1/admin/alerts'); break;
    case 'jobs': result = await call('GET', '/v1/admin/jobs'); break;
    case 'flags': result = await call('GET', '/v1/admin/flags'); break;
    case 'float-topup':
      result = await call('POST', `/v1/admin/float/${uuid(need('provider'))}/entries`, { kind: 'top_up', amount: digits('amount'), sign: 1, evidenceRef: need('evidence'), reason: need('reason') }, true);
      break;
    case 'float-approve':
      result = await call('POST', `/v1/admin/float/${uuid(need('provider'))}/entries/approve`, { entryId: digits('entry') });
      break;
    case 'balance':
      result = await call('POST', `/v1/admin/float/${uuid(need('provider'))}/balance`, { balance: digits('amount'), currency: 'USD', evidenceRef: need('evidence'), observedAt: new Date().toISOString() }, true);
      break;
    case 'balance-approve':
      result = await call('POST', `/v1/admin/float/${uuid(need('provider'))}/balance/${digits('snapshot')}/approve`);
      break;
    default: throw new Error(`Unknown command ${command}`);
  }
  out(JSON.stringify(result, null, 2));
} finally {
  await call('POST', '/v1/auth/logout').catch(() => undefined);
}
