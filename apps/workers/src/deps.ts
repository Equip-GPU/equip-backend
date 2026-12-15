/** Worker dependencies and handler result types. */
import type { ChainReader, ContractRegistry, FeedRegistry, OrderStateReader, PriceFeedReader } from '@equip-gpu/chain';
import type { GpuProviderAdapter } from '@equip-gpu/providers';
import type { ClaimedJob, Clock, Env, Logger } from '@equip-gpu/server';
import type pg from 'pg';
import type { Indexer } from './modules/indexer';
import type { SignerManager } from './modules/signer';

export interface WorkerDeps {
  pool: pg.Pool;
  env: Env;
  clock: Clock;
  logger: Logger;
  registry: ContractRegistry;
  reader: ChainReader;
  orders: OrderStateReader;
  /** Adapter per DB provider adapter id ('simulated', 'runpod'). */
  providers: Map<string, GpuProviderAdapter>;
  signer: SignerManager | null;
  indexer: Indexer | null;
  workerId: string;
  /** Verified price feeds (PRICE_FEED_MODE=chainlink with CHAIN_MODE=rpc); absent otherwise (M-F-06). */
  feeds?: { reader: PriceFeedReader; registry: FeedRegistry } | null;
  /** Native (ETH) balance reader in rpc mode, for the provisioner balance monitor (M-F-09). */
  nativeBalance?: ((address: `0x${string}`) => Promise<bigint>) | null;
}

export type HandlerResult =
  | { kind: 'done' }
  | { kind: 'reschedule'; delayMs: number; note: string }
  | { kind: 'retry'; message: string; code?: string }
  | { kind: 'dead'; message: string };

export type Handler = (job: ClaimedJob, deps: WorkerDeps) => Promise<HandlerResult>;

export const done = (): HandlerResult => ({ kind: 'done' });
export const later = (delayMs: number, note: string): HandlerResult => ({ kind: 'reschedule', delayMs, note });
