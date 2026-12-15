/**
 * Typed environment configuration and feature-mode validation (subphase 2.1). One schema serves the
 * API, the worker and CLI scripts. Startup fails closed on unsafe combinations: live configurations
 * never silently use mock payment, provider, oracle, chain or signer results. Validation errors list
 * variable names and reasons only, never values.
 */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

export const APP_ENVS = ['local', 'test', 'staging', 'production'] as const;
export type AppEnv = (typeof APP_ENVS)[number];

const bool = (def: boolean) => z.enum(['true', 'false']).default(def ? 'true' : 'false').transform((v) => v === 'true');
const int = (def: number, min = 0, max = Number.MAX_SAFE_INTEGER) => z.coerce.number().int().min(min).max(max).default(def);
const optStr = z.string().trim().min(1).optional().or(z.literal('').transform(() => undefined));
const usdg = (def: string) => z.string().regex(/^[0-9]+(\.[0-9]{1,6})?$/).default(def);
const splitList = (v: string) => v.split(',').map((s) => s.trim()).filter(Boolean);
const list = z.string().default('').transform(splitList);

export const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  APP_ENV: z.enum(APP_ENVS).default('local'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  // API
  API_HOST: z.string().default('127.0.0.1'),
  API_PORT: int(4000, 1, 65_535),
  CORS_ORIGINS: list,
  TRUST_PROXY: bool(false),
  API_BODY_LIMIT_BYTES: int(65_536, 1024, 1_048_576),
  API_REQUEST_TIMEOUT_MS: int(15_000, 1000, 120_000),

  // Database (Supabase PostgreSQL)
  DATABASE_URL: optStr,
  DATABASE_URL_WORKER: optStr,
  DATABASE_URL_MIGRATOR: optStr,
  TEST_DATABASE_URL: optStr,
  DATABASE_SSL_MODE: z.enum(['verify-full', 'require', 'disable']).default('verify-full'),
  DATABASE_SSL_CA_PATH: optStr,
  DATABASE_POOL_MAX: int(10, 1, 100),
  ALLOW_TEST_DB_RESET: bool(false),
  ALLOW_PRODUCTION_MIGRATIONS: bool(false),

  // Auth, CSRF, geo
  SESSION_SECRET: optStr,
  CSRF_SECRET: optStr,
  SIWE_DOMAIN: z.string().default('localhost:3000'),
  SIWE_URI: z.string().url().default('http://localhost:3000'),
  EDGE_HEADER_HMAC_SECRET: optStr,
  GEO_BLOCKED_COUNTRIES: list,
  /** `CC-R` codes (ISO 3166-2) blocked at region level; default: Crimea, Sevastopol, Donetsk, Luhansk (sanctioned regions without own country code). */
  GEO_BLOCKED_REGIONS: z.string().default('UA-43,UA-40,UA-14,UA-09').transform(splitList)
    .refine((l) => l.every((c) => /^[A-Z]{2}-[A-Z0-9]{1,3}$/.test(c)), 'GEO_BLOCKED_REGIONS entries must look like UA-43'),
  GEO_UNKNOWN_POLICY: z.enum(['deny', 'allow']).default('deny'),

  // Chain and indexer
  CHAIN_ID: int(31337, 1),
  CHAIN_MODE: z.enum(['simulated', 'rpc']).default('simulated'),
  RPC_URL_PRIMARY: optStr,
  RPC_URL_FALLBACK: optStr,
  CONTRACT_REGISTRY_PATH: z.string().default('packages/chain/deployments/local.simulated.json'),
  INDEXER_CONFIRMATIONS: int(2, 0, 10_000),
  INDEXER_MAX_BLOCK_RANGE: int(2000, 1, 100_000),
  INDEXER_OVERLAP_BLOCKS: int(20, 0, 10_000),
  INDEXER_POLL_INTERVAL_MS: int(2000, 100, 600_000),
  REORG_ESCALATION_DEPTH: int(64, 1, 100_000),
  /** Extra blocks after OrderCreated before provisioning (CONF_PROVISION); was hardcoded to 1 before Phase 4. */
  INDEXER_PROVISION_CONFIRMATIONS: int(1, 0, 10_000),
  /** Historical replay boundary: events at or below this block never dispatch side-effect jobs (ADR-78). */
  INDEXER_REPLAY_UNTIL_BLOCK: z.string().regex(/^[0-9]{1,20}$/).optional().or(z.literal('').transform(() => undefined)),
  CONF_PROVISION_DELAY_MS: int(3000, 0, 600_000),
  HIGH_VALUE_USDG: usdg('1000'),

  // Signers. ephemeral: in-memory keys (simulated chain). local-key: dedicated limited-fund hot keys for
  // local Anvil (31337) or Robinhood testnet (46630) only, never staging/production (ADR-65). kms: AWS KMS secp256k1 keys with pinned addresses (ADR-80).
  SIGNER_MODE: z.enum(['ephemeral', 'local-key', 'kms', 'disabled']).default('ephemeral'),
  ADMISSION_SIGNER_PRIVATE_KEY: optStr,
  PROVISIONER_PRIVATE_KEY: optStr,
  ADMISSION_SIGNER_KMS_KEY_ID: optStr,
  PROVISIONER_KMS_KEY_ID: optStr,
  /** Pinned public addresses of the KMS keys (ADR-80); startup fails if the KMS public key differs. */
  ADMISSION_SIGNER_ADDRESS: optStr,
  PROVISIONER_ADDRESS: optStr,
  KMS_REGION: optStr,
  SIGNER_REPLACE_AFTER_SECONDS: int(120, 10, 86_400),
  SIGNER_MAX_TX_PER_MINUTE: int(30, 1, 10_000),

  // Admission and permits (proposal values, OQ-58)
  ADMISSION_ENABLED: bool(true),
  /** Optional buyer allowlist (comma-separated wallet addresses). Empty = every eligible buyer; set it to run an internal order before public opening. */
  ADMISSION_BUYER_ALLOWLIST: z.string().default('').transform((v) => splitList(v).map((a) => a.toLowerCase()))
    .refine((l) => l.every((a) => /^0x[0-9a-f]{40}$/.test(a)), 'ADMISSION_BUYER_ALLOWLIST entries must be 0x wallet addresses'),
  PERMIT_TTL_SECONDS: int(600, 60, 3600),
  RESERVATION_MAX_PER_BUYER: int(3, 1, 100),
  RESERVATION_RELEASE_GRACE_SECONDS: int(120, 0, 86_400),
  INVENTORY_STALE_SECONDS: int(600, 10, 86_400),

  // Pricing and billing (proposals: OQ-10, OQ-11, OQ-12, OQ-22)
  PROTOCOL_FEE_BPS: int(800, 0, 10_000),
  BILLING_MODE: z.enum(['hourly', 'minute']).default('minute'),
  START_TIMEOUT_SECONDS: int(1800, 60, 86_400),
  DISPUTE_WINDOW_SECONDS: int(86_400, 0, 2_592_000),
  RELEASE_DELAY_SECONDS: int(3600, 0, 604_800),
  MAX_ORDER_HOURS: int(720, 1, 8760),
  MAX_ORDER_AMOUNT_USDG: usdg('1000'),

  // Quotes, swap and prices
  QUOTE_TTL_STOCK_SECONDS: int(30, 5, 600),
  QUOTE_TTL_DEFAULT_SECONDS: int(120, 5, 3600),
  MAX_PRICE_IMPACT_BPS: int(100, 0, 10_000),
  SWAP_MODE: z.enum(['mock', 'zerox', 'disabled']).default('mock'),
  ZEROX_API_KEY: optStr,
  PRICE_FEED_MODE: z.enum(['mock', 'chainlink']).default('mock'),
  PRICE_FEED_REGISTRY_PATH: optStr,
  PRICE_STALE_SECONDS: int(900, 10, 604_800),

  // GPU providers
  PROVIDER_ADAPTERS: z.string().default('simulated').transform(splitList),
  PROVIDER_LIVE_ENABLED: bool(false),
  // An empty value (as written in .env.example) means "not set", never 0.
  PROVIDER_SPEND_CAP_USD: z.preprocess((v) => (v === '' ? undefined : v), z.coerce.number().positive().optional()),
  PROVIDER_RUNPOD_API_KEY: optStr,
  PROVIDER_RUNPOD_OFFERINGS_PATH: optStr,

  // Float (reseller mode; proposals OQ-55)
  FLOAT_EXPOSURE_CAP_USDG: usdg('1000'),
  FLOAT_SAFETY_BUFFER_USDG: usdg('50'),
  FLOAT_BALANCE_STALE_SECONDS: int(3600, 60, 604_800),

  // Worker and queue
  WORKER_ID: optStr,
  WORKER_CONCURRENCY: int(4, 1, 64),
  JOB_LEASE_SECONDS: int(60, 5, 3600),
  JOB_BACKOFF_BASE_MS: int(1000, 10, 3_600_000),
  JOB_BACKOFF_CAP_MS: int(300_000, 100, 86_400_000),
  JOB_POLL_INTERVAL_MS: int(1000, 50, 60_000),
  WORKER_SHUTDOWN_TIMEOUT_MS: int(25_000, 1000, 600_000),

  // Operational thresholds
  HEALTH_INTERVAL_SECONDS: int(60, 5, 3600),
  HEALTH_FAIL_THRESHOLD: int(5, 1, 100),
  RECOVERY_WINDOW_SECONDS: int(600, 0, 86_400),
  BOOT_TIMEOUT_SECONDS: int(900, 30, 7200),
  EXPIRY_GRACE_SECONDS: int(120, 0, 3600),
  ORPHAN_GRACE_SECONDS: int(900, 60, 86_400),
  RECON_INTERVAL_SECONDS: int(300, 30, 86_400),
  TERMINATE_RETRY_LIMIT: int(5, 1, 100),

  // Alert delivery and signer balance (M-F-09). Alerts are always stored in equip.alerts; these only add delivery.
  ALERT_TELEGRAM_BOT_TOKEN: optStr,
  ALERT_TELEGRAM_CHAT_ID: z.string().trim().regex(/^-?[0-9]{1,20}$|^@[A-Za-z0-9_]{5,32}$/, 'ALERT_TELEGRAM_CHAT_ID must be a numeric chat ID or @channel').optional().or(z.literal('').transform(() => undefined)),
  ALERT_WEBHOOK_URL: z.string().trim().url().refine((u) => u.startsWith('https://'), 'ALERT_WEBHOOK_URL must use https').optional().or(z.literal('').transform(() => undefined)),
  /** Provisioner ETH balance (wei) below which a critical alert is raised. Default 0.0002 ETH (about 5 orders at 0.02 gwei). */
  PROVISIONER_MIN_BALANCE_WEI: z.string().trim().regex(/^[0-9]{1,30}$/).default('200000000000000').transform((v) => BigInt(v)),

  // Credit (OQ-57 Morpho direct user borrow; NC-25 approved 2026-12-06)
  /** Borrow step of the credit checkout (POST /v1/credit/borrow-plan). EQUIP never borrows: the user signs every call. */
  CREDIT_ENABLED: bool(false),
  /** Read-only Morpho reads for Credit GPI, /v1/credit/position and /v1/credit/markets (OQ-57). Never borrows. */
  CREDIT_READ_ENABLED: bool(false),
  /** Pinned Morpho market whitelist, for example packages/credit/markets/4663.json. */
  CREDIT_MARKETS_PATH: optStr,
  /** Capacity shown as a fraction of each market's LLTV, in bps (7000 = 70 % of LLTV). */
  CREDIT_TARGET_LTV_BPS: int(7000, 1000, 9000),
});

export type Env = z.infer<typeof EnvSchema>;
export type Service = 'api' | 'worker' | 'script';

export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`Invalid configuration:\n- ${problems.join('\n- ')}`);
    this.name = 'ConfigError';
  }
}

const PLACEHOLDER_RE = /^(change[-_ ]?me|replace[-_ ]?me|todo|xxx+|secret|password|placeholder|example)/i;

function secretProblem(name: string, v: string | undefined): string | null {
  if (!v) return `${name} is required`;
  if (v.length < 32) return `${name} must be at least 32 characters (generate with: openssl rand -base64 48)`;
  if (PLACEHOLDER_RE.test(v)) return `${name} looks like a placeholder`;
  return null;
}

/** Resolves repository-relative paths (registry, feed list) from the monorepo root. */
export const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
export const resolveRepoPath = (p: string) => (p.startsWith('/') ? p : `${REPO_ROOT}${p}`);

/** Cross-field safety rules. Returns problems; empty means safe. */
export function safetyProblems(e: Env, service: Service): string[] {
  const p: string[] = [];
  const live = e.APP_ENV === 'staging' || e.APP_ENV === 'production';
  const prod = e.APP_ENV === 'production';

  if (prod && e.NODE_ENV !== 'production') p.push('NODE_ENV must be production when APP_ENV=production');
  if (e.APP_ENV === 'test' && e.PROVIDER_LIVE_ENABLED) p.push('PROVIDER_LIVE_ENABLED must be false in tests');

  // Database
  if (service === 'api' && !e.DATABASE_URL) p.push('DATABASE_URL is required for the API');
  if (service === 'worker' && !e.DATABASE_URL_WORKER) p.push('DATABASE_URL_WORKER is required for the worker');
  if (live && e.DATABASE_SSL_MODE !== 'verify-full') p.push('DATABASE_SSL_MODE must be verify-full in staging/production');
  if (e.DATABASE_SSL_MODE === 'disable') {
    for (const [k, v] of [['DATABASE_URL', e.DATABASE_URL], ['DATABASE_URL_WORKER', e.DATABASE_URL_WORKER]] as const) {
      if (v && !/@(localhost|127\.0\.0\.1)(:|\/)/.test(v)) p.push(`${k}: DATABASE_SSL_MODE=disable is only allowed for a localhost database`);
    }
  }
  if (e.DATABASE_SSL_CA_PATH && !existsSync(resolveRepoPath(e.DATABASE_SSL_CA_PATH))) p.push('DATABASE_SSL_CA_PATH points to a missing file');
  if (e.ALLOW_PRODUCTION_MIGRATIONS && !prod) p.push('ALLOW_PRODUCTION_MIGRATIONS may only be set in production release steps');
  if (e.ALLOW_TEST_DB_RESET && e.APP_ENV !== 'test') p.push('ALLOW_TEST_DB_RESET is only allowed with APP_ENV=test');

  // Secrets (API only)
  if (service === 'api') {
    for (const [k, v] of [['SESSION_SECRET', e.SESSION_SECRET], ['CSRF_SECRET', e.CSRF_SECRET]] as const) {
      const prob = secretProblem(k, v);
      if (prob) p.push(prob);
    }
    if (e.SESSION_SECRET && e.SESSION_SECRET === e.CSRF_SECRET) p.push('SESSION_SECRET and CSRF_SECRET must differ');
    if (live && e.CORS_ORIGINS.some((o) => !o.startsWith('https://'))) p.push('CORS_ORIGINS must be https origins in staging/production');
    if (e.CORS_ORIGINS.includes('*')) p.push('CORS_ORIGINS must not contain "*" (credentials are used)');
    if (live && !e.SIWE_URI.startsWith('https://')) p.push('SIWE_URI must be https in staging/production');
  }

  // Geo
  if (live && e.GEO_UNKNOWN_POLICY !== 'deny') p.push('GEO_UNKNOWN_POLICY must be deny in staging/production');
  if (live) {
    const prob = secretProblem('EDGE_HEADER_HMAC_SECRET', e.EDGE_HEADER_HMAC_SECRET);
    if (prob) p.push(prob);
  }
  if (prod && e.GEO_BLOCKED_COUNTRIES.length === 0) p.push('GEO_BLOCKED_COUNTRIES must be set in production (legal list pending OQ-05)');

  // Chain
  if (e.CHAIN_MODE === 'simulated' && live) p.push('CHAIN_MODE=simulated is not allowed in staging/production');
  if (e.CHAIN_MODE === 'simulated' && e.CHAIN_ID !== 31337) p.push('CHAIN_MODE=simulated requires CHAIN_ID=31337 (local chain)');
  if (e.CHAIN_MODE === 'rpc') {
    if (!e.RPC_URL_PRIMARY) p.push('RPC_URL_PRIMARY is required when CHAIN_MODE=rpc');
    else if (live && !e.RPC_URL_PRIMARY.startsWith('https://')) p.push('RPC_URL_PRIMARY must be https in staging/production');
  }
  if (prod && e.CHAIN_ID !== 4663) p.push('Production requires CHAIN_ID=4663');
  if (e.CHAIN_MODE === 'rpc' && ![31337, 46630, 4663].includes(e.CHAIN_ID)) p.push('CHAIN_MODE=rpc supports CHAIN_ID 31337 (Anvil), 46630 (testnet) or 4663 (mainnet, release-gated)');
  if (e.CHAIN_MODE === 'rpc' && e.CHAIN_ID === 4663 && !prod) p.push('CHAIN_ID=4663 (mainnet) is release-gated and only allowed with APP_ENV=production');
  if (!existsSync(resolveRepoPath(e.CONTRACT_REGISTRY_PATH))) p.push('CONTRACT_REGISTRY_PATH points to a missing file');
  if (live && e.INDEXER_CONFIRMATIONS < 1) p.push('INDEXER_CONFIRMATIONS must be at least 1 in staging/production');
  if (live && e.INDEXER_PROVISION_CONFIRMATIONS < 1) p.push('INDEXER_PROVISION_CONFIRMATIONS must be at least 1 in staging/production');

  // Signers
  if (e.SIGNER_MODE === 'ephemeral' && live) p.push('SIGNER_MODE=ephemeral is only allowed in local/test');
  if (e.SIGNER_MODE === 'ephemeral' && e.CHAIN_MODE === 'rpc') p.push('SIGNER_MODE=ephemeral cannot sign for a real chain (keys would not hold on-chain roles); use local-key on Anvil/testnet');
  if (e.SIGNER_MODE === 'local-key') {
    if (live) p.push('SIGNER_MODE=local-key is only allowed in local/test (testnet hot keys never go to staging/production env)');
    if (![31337, 46630].includes(e.CHAIN_ID)) p.push('SIGNER_MODE=local-key requires CHAIN_ID 31337 (Anvil) or 46630 (testnet)');
    const hex32 = /^0x[0-9a-fA-F]{64}$/;
    if (!e.ADMISSION_SIGNER_PRIVATE_KEY || !hex32.test(e.ADMISSION_SIGNER_PRIVATE_KEY)) p.push('ADMISSION_SIGNER_PRIVATE_KEY must be a 32-byte hex key when SIGNER_MODE=local-key');
    if (!e.PROVISIONER_PRIVATE_KEY || !hex32.test(e.PROVISIONER_PRIVATE_KEY)) p.push('PROVISIONER_PRIVATE_KEY must be a 32-byte hex key when SIGNER_MODE=local-key');
    if (e.ADMISSION_SIGNER_PRIVATE_KEY && e.ADMISSION_SIGNER_PRIVATE_KEY.toLowerCase() === e.PROVISIONER_PRIVATE_KEY?.toLowerCase()) p.push('ADMISSION_SIGNER_PRIVATE_KEY and PROVISIONER_PRIVATE_KEY must be different keys');
  }
  if (e.SIGNER_MODE !== 'local-key' && (e.ADMISSION_SIGNER_PRIVATE_KEY || e.PROVISIONER_PRIVATE_KEY)) p.push('Signer private key variables are set but SIGNER_MODE is not local-key; remove them');
  if (e.SIGNER_MODE === 'kms') {
    const addr = /^0x[0-9a-fA-F]{40}$/;
    if (!e.ADMISSION_SIGNER_KMS_KEY_ID || !e.PROVISIONER_KMS_KEY_ID) p.push('SIGNER_MODE=kms requires ADMISSION_SIGNER_KMS_KEY_ID and PROVISIONER_KMS_KEY_ID');
    else if (e.ADMISSION_SIGNER_KMS_KEY_ID === e.PROVISIONER_KMS_KEY_ID) p.push('ADMISSION_SIGNER_KMS_KEY_ID and PROVISIONER_KMS_KEY_ID must be different keys');
    if (!e.KMS_REGION || !/^[a-z]{2}(-[a-z]+)+-\d$/.test(e.KMS_REGION)) p.push('SIGNER_MODE=kms requires a valid KMS_REGION (for example ap-southeast-1)');
    if (!e.ADMISSION_SIGNER_ADDRESS || !addr.test(e.ADMISSION_SIGNER_ADDRESS)) p.push('SIGNER_MODE=kms requires ADMISSION_SIGNER_ADDRESS (pinned 0x address of the admission key)');
    if (!e.PROVISIONER_ADDRESS || !addr.test(e.PROVISIONER_ADDRESS)) p.push('SIGNER_MODE=kms requires PROVISIONER_ADDRESS (pinned 0x address of the provisioner key)');
    if (e.ADMISSION_SIGNER_ADDRESS && e.ADMISSION_SIGNER_ADDRESS.toLowerCase() === e.PROVISIONER_ADDRESS?.toLowerCase()) p.push('ADMISSION_SIGNER_ADDRESS and PROVISIONER_ADDRESS must differ');
  }
  if (prod && e.SIGNER_MODE !== 'kms' && e.SIGNER_MODE !== 'disabled') p.push('Production requires SIGNER_MODE=kms (or disabled); hot keys are never used on mainnet');
  if (e.ADMISSION_ENABLED && e.SIGNER_MODE === 'disabled' && service === 'api') p.push('ADMISSION_ENABLED=true requires a signer (SIGNER_MODE) or set ADMISSION_ENABLED=false');

  // Swap and prices
  if (live && e.SWAP_MODE === 'mock') p.push('SWAP_MODE=mock is not allowed in staging/production (use zerox or disabled)');
  if (e.SWAP_MODE === 'zerox' && !e.ZEROX_API_KEY) p.push('ZEROX_API_KEY is required when SWAP_MODE=zerox');
  if (live && e.PRICE_FEED_MODE === 'mock') p.push('PRICE_FEED_MODE=mock is not allowed in staging/production');
  if (e.PRICE_FEED_MODE === 'chainlink' && !e.PRICE_FEED_REGISTRY_PATH) p.push('PRICE_FEED_REGISTRY_PATH (verified feed list) is required when PRICE_FEED_MODE=chainlink');

  // Alert delivery
  if (Boolean(e.ALERT_TELEGRAM_BOT_TOKEN) !== Boolean(e.ALERT_TELEGRAM_CHAT_ID)) p.push('ALERT_TELEGRAM_BOT_TOKEN and ALERT_TELEGRAM_CHAT_ID must be set together');

  // Providers
  const allowedAdapters = ['simulated', 'runpod'];
  for (const a of e.PROVIDER_ADAPTERS) if (!allowedAdapters.includes(a)) p.push(`PROVIDER_ADAPTERS contains unsupported adapter "${a}"`);
  if (prod && e.PROVIDER_ADAPTERS.includes('simulated')) p.push('The simulated provider is never allowed in production');
  if (e.PROVIDER_LIVE_ENABLED) {
    if (!e.PROVIDER_RUNPOD_API_KEY) p.push('PROVIDER_LIVE_ENABLED=true requires PROVIDER_RUNPOD_API_KEY');
    if (!e.PROVIDER_SPEND_CAP_USD) p.push('PROVIDER_LIVE_ENABLED=true requires PROVIDER_SPEND_CAP_USD (approved budget, OQ-08)');
    if (!e.PROVIDER_ADAPTERS.includes('runpod')) p.push('PROVIDER_LIVE_ENABLED=true requires runpod in PROVIDER_ADAPTERS');
  }
  if (e.PROVIDER_ADAPTERS.includes('runpod') && !e.PROVIDER_RUNPOD_OFFERINGS_PATH) p.push('runpod adapter requires PROVIDER_RUNPOD_OFFERINGS_PATH (approved offering mapping)');

  // Credit
  // CREDIT_ENABLED turns on the borrow step of the credit checkout (NC-25, approved 2026-12-06); it needs the pinned read path.
  if (e.CREDIT_ENABLED && !e.CREDIT_READ_ENABLED) p.push('CREDIT_ENABLED=true requires CREDIT_READ_ENABLED=true (pinned Morpho market reads)');
  if (e.CREDIT_READ_ENABLED && e.CHAIN_MODE !== 'rpc') p.push('CREDIT_READ_ENABLED=true requires CHAIN_MODE=rpc');
  if (e.CREDIT_READ_ENABLED && !e.CREDIT_MARKETS_PATH) p.push('CREDIT_READ_ENABLED=true requires CREDIT_MARKETS_PATH (pinned Morpho market list)');

  // Worker
  if (e.JOB_BACKOFF_CAP_MS < e.JOB_BACKOFF_BASE_MS) p.push('JOB_BACKOFF_CAP_MS must be >= JOB_BACKOFF_BASE_MS');
  return p;
}

/** Parses and validates configuration; throws ConfigError with names and reasons only. */
export function loadConfig(service: Service, source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    throw new ConfigError(parsed.error.issues.map((i) => `${i.path.join('.') || 'env'}: ${i.message}`));
  }
  const problems = safetyProblems(parsed.data, service);
  if (problems.length) throw new ConfigError(problems);
  return parsed.data;
}

/** Non-secret summary for startup logs (modes and flags only). */
export function configSummary(e: Env) {
  return {
    appEnv: e.APP_ENV, chainId: e.CHAIN_ID, chainMode: e.CHAIN_MODE, signerMode: e.SIGNER_MODE, swapMode: e.SWAP_MODE,
    priceFeedMode: e.PRICE_FEED_MODE, providers: e.PROVIDER_ADAPTERS, providerLive: e.PROVIDER_LIVE_ENABLED, billingMode: e.BILLING_MODE,
    admissionEnabled: e.ADMISSION_ENABLED, creditEnabled: e.CREDIT_ENABLED, creditRead: e.CREDIT_READ_ENABLED, dbTls: e.DATABASE_SSL_MODE,
  };
}

/** Loads the repository-root .env without overriding variables already set. */
export function loadRootEnvFile(): boolean {
  const path = `${REPO_ROOT}.env`;
  if (!existsSync(path)) return false;
  process.loadEnvFile(path);
  return true;
}
