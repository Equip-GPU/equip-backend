/** Shared dependencies for server-side services (constructed once per process). */
import type { ContractRegistry } from '@equip-gpu/chain';
import type { SwapAdapter } from '@equip-gpu/swap';
import type pg from 'pg';
import type { Clock } from './clock';
import type { Env } from './env';
import type { Logger } from './logger';
import type { Signers } from './signers';

export interface ServiceContext {
  pool: pg.Pool;
  env: Env;
  clock: Clock;
  registry: ContractRegistry;
  signers: Signers;
  swap: SwapAdapter | null;
  logger: Logger;
}

/** Parses a decimal USDG configuration value into base units (6 decimals). */
export function usdgUnits(v: string): bigint {
  const [w, f = ''] = v.split('.');
  return BigInt(w ?? '0') * 1_000_000n + BigInt((f + '000000').slice(0, 6));
}
