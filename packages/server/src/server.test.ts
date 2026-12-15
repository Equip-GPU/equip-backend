import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, safetyProblems, EnvSchema } from './env';
import { backoffMs, enqueue } from './queue';
import { checkFloat, type FloatPosition } from './float';
import { createLogger } from './logger';
import { createSigners } from './signers';
import { AppError, problemBody } from './errors';
import { projectOrder } from './settlement';
import { usdgUnits } from './context';
import { isBuyerAllowlisted } from './admission';

const SECRET_A = 'a'.repeat(20) + 'Kx9!fixtureonlyvalue';
const SECRET_B = 'b'.repeat(20) + 'Qz7!fixtureonlyvalue';
const base = { APP_ENV: 'test', NODE_ENV: 'test', DATABASE_URL: 'postgresql://u:p@db.example.invalid:5432/postgres', DATABASE_URL_WORKER: 'postgresql://u:p@db.example.invalid:5432/postgres', SESSION_SECRET: SECRET_A, CSRF_SECRET: SECRET_B, CORS_ORIGINS: 'http://localhost:3000' };

describe('environment validation (fail closed)', () => {
  it('accepts a local simulated configuration', () => {
    const e = loadConfig('api', base);
    expect(e.CHAIN_MODE).toBe('simulated');
    expect(e.PROVIDER_ADAPTERS).toEqual(['simulated']);
  });
  it('rejects missing secrets and placeholder values without echoing them', () => {
    try {
      loadConfig('api', { ...base, SESSION_SECRET: 'changeme-changeme-changeme-changeme', CSRF_SECRET: undefined });
      expect.fail('should throw');
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      const msg = (e as Error).message;
      expect(msg).toContain('SESSION_SECRET looks like a placeholder');
      expect(msg).toContain('CSRF_SECRET is required');
      expect(msg).not.toContain('changeme-changeme');
    }
  });
  it('production refuses every mock or simulated integration', () => {
    const p = safetyProblems(EnvSchema.parse({ ...base, APP_ENV: 'production', NODE_ENV: 'production' }), 'api');
    for (const expected of ['CHAIN_MODE=simulated', 'SIGNER_MODE=ephemeral', 'SWAP_MODE=mock', 'PRICE_FEED_MODE=mock', 'simulated provider', 'GEO_BLOCKED_COUNTRIES', 'CHAIN_ID=4663', 'EDGE_HEADER_HMAC_SECRET']) {
      expect(p.some((x) => x.includes(expected)), expected).toBe(true);
    }
  });
  it('rejects unsafe flag combinations', () => {
    const p = (o: Record<string, string>) => safetyProblems(EnvSchema.parse({ ...base, ...o }), 'api');
    expect(p({ PROVIDER_LIVE_ENABLED: 'true' }).join()).toMatch(/must be false in tests/);
    expect(p({ APP_ENV: 'local', PROVIDER_LIVE_ENABLED: 'true' }).join()).toMatch(/PROVIDER_RUNPOD_API_KEY/);
    expect(p({ SWAP_MODE: 'zerox' }).join()).toMatch(/ZEROX_API_KEY/);
    expect(p({ CHAIN_MODE: 'rpc' }).join()).toMatch(/RPC_URL_PRIMARY/);
    expect(p({ CHAIN_ID: '4663' }).join()).toMatch(/CHAIN_ID=31337/);
    // kms (ADR-80): fail closed without key IDs, region and pinned distinct addresses.
    expect(p({ SIGNER_MODE: 'kms' }).join()).toMatch(/ADMISSION_SIGNER_KMS_KEY_ID and PROVISIONER_KMS_KEY_ID/);
    const kmsOk = { SIGNER_MODE: 'kms', ADMISSION_SIGNER_KMS_KEY_ID: 'alias/equip-admission', PROVISIONER_KMS_KEY_ID: 'alias/equip-provisioner', KMS_REGION: 'ap-southeast-1', ADMISSION_SIGNER_ADDRESS: `0x${'aa'.repeat(20)}`, PROVISIONER_ADDRESS: `0x${'bb'.repeat(20)}` };
    expect(p(kmsOk)).toEqual([]);
    expect(p({ ...kmsOk, PROVISIONER_KMS_KEY_ID: kmsOk.ADMISSION_SIGNER_KMS_KEY_ID }).join()).toMatch(/must be different keys/);
    expect(p({ ...kmsOk, PROVISIONER_ADDRESS: kmsOk.ADMISSION_SIGNER_ADDRESS }).join()).toMatch(/must differ/);
    expect(p({ ...kmsOk, KMS_REGION: 'nowhere' }).join()).toMatch(/KMS_REGION/);
    expect(p({ ...kmsOk, PROVISIONER_ADDRESS: '0x123' }).join()).toMatch(/PROVISIONER_ADDRESS/);
    // Regression: an empty PROVIDER_SPEND_CAP_USD (template default) parses as unset, not as 0.
    expect(EnvSchema.parse({ ...base, PROVIDER_SPEND_CAP_USD: '' }).PROVIDER_SPEND_CAP_USD).toBeUndefined();
    // local-key: Anvil/testnet only, both keys, distinct, never staging/production, never with ephemeral rpc.
    const k1 = `0x${'11'.repeat(32)}`;
    const k2 = `0x${'22'.repeat(32)}`;
    expect(p({ SIGNER_MODE: 'local-key' }).join()).toMatch(/ADMISSION_SIGNER_PRIVATE_KEY must be/);
    expect(p({ SIGNER_MODE: 'local-key', ADMISSION_SIGNER_PRIVATE_KEY: k1, PROVISIONER_PRIVATE_KEY: k1 }).join()).toMatch(/must be different keys/);
    expect(p({ SIGNER_MODE: 'local-key', ADMISSION_SIGNER_PRIVATE_KEY: k1, PROVISIONER_PRIVATE_KEY: k2 })).toEqual([]);
    expect(p({ SIGNER_MODE: 'local-key', ADMISSION_SIGNER_PRIVATE_KEY: k1, PROVISIONER_PRIVATE_KEY: k2, APP_ENV: 'staging' }).join()).toMatch(/only allowed in local\/test/);
    expect(p({ ADMISSION_SIGNER_PRIVATE_KEY: k1 }).join()).toMatch(/SIGNER_MODE is not local-key/);
    expect(p({ CHAIN_MODE: 'rpc', RPC_URL_PRIMARY: 'http://127.0.0.1:8545' }).join()).toMatch(/ephemeral cannot sign for a real chain/);
    expect(p({ CHAIN_MODE: 'rpc', RPC_URL_PRIMARY: 'http://127.0.0.1:8545', CHAIN_ID: '4663', SIGNER_MODE: 'disabled' }).join()).toMatch(/release-gated/);
    expect(p({ CHAIN_MODE: 'rpc', RPC_URL_PRIMARY: 'http://127.0.0.1:8545', CHAIN_ID: '1', SIGNER_MODE: 'disabled' }).join()).toMatch(/supports CHAIN_ID/);
    expect(p({ CREDIT_ENABLED: 'true' }).join()).toMatch(/CREDIT_ENABLED=true requires CREDIT_READ_ENABLED=true/);
    expect(p({ CREDIT_READ_ENABLED: 'true' }).join()).toMatch(/CREDIT_READ_ENABLED=true requires CHAIN_MODE=rpc/);
    expect(p({ CREDIT_READ_ENABLED: 'true' }).join()).toMatch(/requires CREDIT_MARKETS_PATH/);
    expect(p({ CREDIT_READ_ENABLED: 'true', CREDIT_MARKETS_PATH: 'packages/credit/markets/4663.json', CHAIN_MODE: 'rpc', RPC_URL_PRIMARY: 'http://127.0.0.1:8545', CHAIN_ID: '31337' }).join()).not.toMatch(/CREDIT_/);
    expect(p({ CREDIT_ENABLED: 'true', CREDIT_READ_ENABLED: 'true', CREDIT_MARKETS_PATH: 'packages/credit/markets/4663.json', CHAIN_MODE: 'rpc', RPC_URL_PRIMARY: 'http://127.0.0.1:8545', CHAIN_ID: '31337' }).join()).not.toMatch(/CREDIT_/);
    expect(p({ CORS_ORIGINS: '*' }).join()).toMatch(/must not contain/);
    expect(p({ DATABASE_SSL_MODE: 'disable' }).join()).toMatch(/localhost/);
    expect(p({ CSRF_SECRET: SECRET_A }).join()).toMatch(/must differ/);
    expect(p({ APP_ENV: 'local', ALLOW_TEST_DB_RESET: 'true' }).join()).toMatch(/only allowed with APP_ENV=test/);
  });
  it('worker requires its own database URL; API secrets are not required for the worker', () => {
    expect(() => loadConfig('worker', { APP_ENV: 'test', NODE_ENV: 'test' })).toThrow(/DATABASE_URL_WORKER/);
    expect(loadConfig('worker', { APP_ENV: 'test', NODE_ENV: 'test', DATABASE_URL_WORKER: base.DATABASE_URL_WORKER }).APP_ENV).toBe('test');
  });
});

describe('admission buyer allowlist', () => {
  const dev = '0x98bC000000000000000000000000000000008991';
  it('parses, lowercases and validates ADMISSION_BUYER_ALLOWLIST', () => {
    expect(loadConfig('api', base).ADMISSION_BUYER_ALLOWLIST).toEqual([]);
    expect(loadConfig('api', { ...base, ADMISSION_BUYER_ALLOWLIST: ` ${dev} ,` }).ADMISSION_BUYER_ALLOWLIST).toEqual([dev.toLowerCase()]);
    expect(() => loadConfig('api', { ...base, ADMISSION_BUYER_ALLOWLIST: 'alice.eth' })).toThrow(ConfigError);
  });
  it('admits every buyer when empty and only listed wallets otherwise', () => {
    expect(isBuyerAllowlisted([], dev)).toBe(true);
    expect(isBuyerAllowlisted([dev.toLowerCase()], dev)).toBe(true);
    expect(isBuyerAllowlisted([dev.toLowerCase()], '0x0000000000000000000000000000000000000001')).toBe(false);
  });
});

describe('queue helpers', () => {
  it('backoff is exponential, capped and jittered within ±20 %', () => {
    const p = { baseMs: 1000, capMs: 30_000, random: () => 0.5 };
    expect([1, 2, 3, 4, 10].map((a) => backoffMs(a, p))).toEqual([1000, 2000, 4000, 8000, 30_000]);
    expect(backoffMs(3, { ...p, random: () => 0 })).toBe(3200);
    expect(backoffMs(3, { ...p, random: () => 1 })).toBe(4800);
  });
  it('refuses payload keys that look sensitive', async () => {
    const fake = { query: async () => ({ rows: [], rowCount: 0 }) } as never;
    await expect(enqueue(fake, { queue: 'provision', dedupeKey: 'x', payload: { apiKey: 'x' } })).rejects.toThrow(/sensitive/);
  });
});

describe('float admission check', () => {
  const pos: FloatPosition = { providerId: 'p', status: 'active', exposureCap: 1_000_000_000n, safetyBuffer: 50_000_000n, lowBalanceThreshold: 0n, reserved: 100_000_000n, committed: 200_000_000n, trustedBalance: 500_000_000n, balanceObservedAt: new Date(), balanceState: 'trusted', available: 150_000_000n, revenue: 0n, providerCost: 0n };
  it('fails closed on unknown cost, missing/untrusted/stale balance', () => {
    expect(checkFloat(null, 1n).ok).toBe(false);
    expect(checkFloat(pos, null)).toMatchObject({ ok: false, reason: 'float_insufficient' });
    for (const s of ['untrusted', 'stale', 'missing'] as const) expect(checkFloat({ ...pos, balanceState: s }, 1n)).toMatchObject({ ok: false, reason: 'float_insufficient' });
  });
  it('enforces the exposure cap before available balance and allows exact fits', () => {
    expect(checkFloat(pos, 150_000_000n)).toEqual({ ok: true });
    expect(checkFloat(pos, 150_000_001n)).toMatchObject({ ok: false, reason: 'float_insufficient' });
    expect(checkFloat({ ...pos, exposureCap: 400_000_000n }, 100_000_001n)).toMatchObject({ ok: false, reason: 'exposure_cap' });
  });
  it('parses USDG configuration values exactly', () => {
    expect(usdgUnits('1000')).toBe(1_000_000_000n);
    expect(usdgUnits('0.000001')).toBe(1n);
  });
});

describe('logging and errors', () => {
  it('redacts secrets, cookies, signatures and SSH keys', async () => {
    const lines: string[] = [];
    const dest = new Writable({ write(chunk, _e, cb) { lines.push(String(chunk)); cb(); } });
    const log = createLogger({ level: 'info', service: 'test', destination: dest });
    log.info({ req: { headers: { authorization: 'Bearer abc', cookie: '__Host-equip_session=tok' } }, signature: '0xsig', sshPublicKey: 'ssh-ed25519 AAAA', nested: { apiKey: 'k', rawTx: '0xraw' } }, 'x');
    const out = lines.join('');
    for (const leaked of ['Bearer abc', 'tok', '0xsig', 'ssh-ed25519', '"k"', '0xraw']) expect(out).not.toContain(leaked);
    expect(out).toContain('[redacted]');
  });
  it('problem details carry a stable code and no internals', () => {
    const b = problemBody(new AppError('ADMISSION_REJECTED', 'Insufficient capacity', { reason: 'sold_out' }), 'cid-1');
    expect(b).toMatchObject({ status: 409, code: 'ADMISSION_REJECTED', reason: 'sold_out', correlationId: 'cid-1', type: 'https://equipgpu.com/errors/admission-rejected' });
  });
});

describe('signers', () => {
  it('ephemeral admission and provisioner keys are distinct; not allowed outside local/test', () => {
    const s = createSigners({ SIGNER_MODE: 'ephemeral', APP_ENV: 'test' });
    expect(s.admission?.address).not.toBe(s.provisioner?.address);
    expect(() => createSigners({ SIGNER_MODE: 'ephemeral', APP_ENV: 'staging' })).toThrow();
    expect(() => createSigners({ SIGNER_MODE: 'kms', APP_ENV: 'test' })).toThrow(/createSignersAsync/);
    expect(createSigners({ SIGNER_MODE: 'disabled', APP_ENV: 'test' }).admission).toBeNull();
    const lk = createSigners({ SIGNER_MODE: 'local-key', APP_ENV: 'test', CHAIN_ID: 31337, ADMISSION_SIGNER_PRIVATE_KEY: `0x${'11'.repeat(32)}`, PROVISIONER_PRIVATE_KEY: `0x${'22'.repeat(32)}` });
    expect(lk.mode).toBe('local-key');
    expect(lk.admission?.address).not.toBe(lk.provisioner?.address);
    expect(() => createSigners({ SIGNER_MODE: 'local-key', APP_ENV: 'staging', CHAIN_ID: 46630, ADMISSION_SIGNER_PRIVATE_KEY: `0x${'11'.repeat(32)}`, PROVISIONER_PRIVATE_KEY: `0x${'22'.repeat(32)}` })).toThrow();
    expect(() => createSigners({ SIGNER_MODE: 'local-key', APP_ENV: 'test', CHAIN_ID: 4663, ADMISSION_SIGNER_PRIVATE_KEY: `0x${'11'.repeat(32)}`, PROVISIONER_PRIVATE_KEY: `0x${'22'.repeat(32)}` })).toThrow();
  });
});

describe('settlement projection from DB rows', () => {
  it('projects an active order and flags snapshot mismatches', () => {
    const started = new Date('2026-12-01T00:00:00Z');
    const p = projectOrder({ status: 'Active', price_per_unit_hour: '2500000', units: 1, hours: 2, fee_bps: 800, amount: '5000000', started_at: started, ended_at: null, billed: null, released_total: '0', refunded_total: '0' }, 'minute', new Date(started.getTime() + 90 * 60_000), { releaseDelaySeconds: 3600n, disputeWindowSeconds: 86_400n });
    expect(p.accrued).toBe(3_750_000n);
    expect(p.releasable).toBe(1_250_000n);
    const bad = projectOrder({ status: 'Pending', price_per_unit_hour: '2500000', units: 1, hours: 2, fee_bps: 800, amount: '4000000', started_at: null, ended_at: null, billed: null, released_total: '0', refunded_total: '0' }, 'minute', started, { releaseDelaySeconds: 0n, disputeWindowSeconds: 0n });
    expect(bad.violations).toContain('AMOUNT_SNAPSHOT_MISMATCH');
  });
});
