/**
 * Chainlink-style price feeds for stock-token quotes (M-F-06). The worker reads `latestRoundData` from feed proxies
 * pinned in a verified registry file (`PRICE_FEED_REGISTRY_PATH`, for example `packages/chain/feeds/4663.json`) and
 * stores the answer in `equip.token_prices`. Quote admission uses that price only as a price-impact reference; the
 * on-chain `minUsdgOut` in PayRouter stays the binding protection.
 *
 * A feed is used for a token only when the registry entry names that token address AND the database row for the token
 * points at the same proxy (two independent pins). Every round is validated before it is stored.
 */
import { readFileSync } from 'node:fs';
import type { PublicClient } from 'viem';
import { z } from 'zod';

const addr = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform((a) => a as `0x${string}`);

export const FeedEntrySchema = z.object({
  pair: z.string().min(1),
  proxy: addr,
  decimals: z.number().int().min(0).max(36),
  heartbeatSeconds: z.number().int().positive(),
  /** Token priced by this feed; required for stock-token feeds, absent for reference pairs such as USDG/USD. */
  token: addr.optional(),
  /** Exact `description()` returned on-chain; checked on every read when present. */
  description: z.string().min(1).optional(),
  marketHours: z.string().optional(),
});
export type FeedEntry = z.infer<typeof FeedEntrySchema>;

export const FeedRegistrySchema = z.object({
  chainId: z.number().int().positive(),
  source: z.string().min(1),
  note: z.string().optional(),
  feeds: z.array(FeedEntrySchema),
});
export type FeedRegistry = z.infer<typeof FeedRegistrySchema>;

export function parseFeedRegistry(json: unknown): FeedRegistry {
  const r = FeedRegistrySchema.parse(json);
  const proxies = new Set<string>();
  const tokens = new Set<string>();
  for (const f of r.feeds) {
    const p = f.proxy.toLowerCase();
    if (proxies.has(p)) throw new Error(`Duplicate feed proxy ${f.proxy} in the feed registry`);
    proxies.add(p);
    if (f.token) {
      const t = f.token.toLowerCase();
      if (tokens.has(t)) throw new Error(`More than one feed for token ${f.token} in the feed registry`);
      tokens.add(t);
    }
  }
  return r;
}

export function loadFeedRegistry(path: string): FeedRegistry {
  return parseFeedRegistry(JSON.parse(readFileSync(path, 'utf8')));
}

/** Registry entry for a token, only when the DB-pinned proxy matches the registry proxy. */
export function feedForToken(reg: FeedRegistry, token: string, dbProxy: string): FeedEntry | null {
  const e = reg.feeds.find((f) => f.token?.toLowerCase() === token.toLowerCase());
  if (!e || e.proxy.toLowerCase() !== dbProxy.toLowerCase()) return null;
  return e;
}

export interface FeedRound {
  roundId: bigint;
  answer: bigint;
  startedAt: bigint;
  updatedAt: bigint;
  answeredInRound: bigint;
  decimals: number;
  description: string;
}

export interface PriceFeedReader {
  latestRound(proxy: `0x${string}`): Promise<FeedRound>;
}

export const aggregatorV3Abi = [
  { type: 'function', name: 'decimals', stateMutability: 'view', inputs: [], outputs: [{ name: '', type: 'uint8' }] },
  { type: 'function', name: 'description', stateMutability: 'view', inputs: [], outputs: [{ name: '', type: 'string' }] },
  {
    type: 'function', name: 'latestRoundData', stateMutability: 'view', inputs: [],
    outputs: [
      { name: 'roundId', type: 'uint80' }, { name: 'answer', type: 'int256' }, { name: 'startedAt', type: 'uint256' },
      { name: 'updatedAt', type: 'uint256' }, { name: 'answeredInRound', type: 'uint80' },
    ],
  },
] as const;

export function viemPriceFeedReader(client: PublicClient): PriceFeedReader {
  return {
    async latestRound(proxy) {
      const [decimals, description, round] = await Promise.all([
        client.readContract({ address: proxy, abi: aggregatorV3Abi, functionName: 'decimals' }),
        client.readContract({ address: proxy, abi: aggregatorV3Abi, functionName: 'description' }),
        client.readContract({ address: proxy, abi: aggregatorV3Abi, functionName: 'latestRoundData' }),
      ]);
      const [roundId, answer, startedAt, updatedAt, answeredInRound] = round;
      return { roundId, answer, startedAt, updatedAt, answeredInRound, decimals, description };
    },
  };
}

export type RoundCheck = { ok: true; priceUsd: string; observedAt: Date } | { ok: false; reason: string };

/** Allowed clock skew between the feed timestamp and the worker clock. */
const FUTURE_SKEW_SECONDS = 60n;

/**
 * Validates a round against its registry entry. Staleness is not decided here: the stored `observed_at` is the feed's
 * own `updatedAt`, and quote admission applies `PRICE_STALE_SECONDS` to it.
 */
export function checkRound(round: FeedRound, entry: FeedEntry, now: Date): RoundCheck {
  if (round.decimals !== entry.decimals) return { ok: false, reason: `decimals ${round.decimals} differ from registry ${entry.decimals}` };
  if (entry.description !== undefined && round.description !== entry.description) return { ok: false, reason: 'description differs from registry' };
  if (round.answer <= 0n) return { ok: false, reason: 'non-positive answer' };
  if (round.updatedAt === 0n) return { ok: false, reason: 'round not complete' };
  if (round.answeredInRound < round.roundId) return { ok: false, reason: 'answer carried from an earlier round' };
  const nowSec = BigInt(Math.floor(now.getTime() / 1000));
  if (round.updatedAt > nowSec + FUTURE_SKEW_SECONDS) return { ok: false, reason: 'updatedAt is in the future' };
  const priceUsd = formatFixed(round.answer, round.decimals);
  // equip.token_prices.price_usd is numeric(38,18): at most 20 integer digits.
  if (priceUsd.split('.')[0]!.length > 20) return { ok: false, reason: 'answer out of range' };
  return { ok: true, priceUsd, observedAt: new Date(Number(round.updatedAt) * 1000) };
}

/** Exact decimal string of `value / 10^decimals` (value > 0), truncated to 18 fractional digits. */
export function formatFixed(value: bigint, decimals: number): string {
  const s = value.toString().padStart(decimals + 1, '0');
  const int = s.slice(0, s.length - decimals);
  const frac = s.slice(s.length - decimals).slice(0, 18).replace(/0+$/, '');
  return frac ? `${int}.${frac}` : int;
}
