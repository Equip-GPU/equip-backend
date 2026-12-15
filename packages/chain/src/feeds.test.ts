import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { checkRound, feedForToken, formatFixed, loadFeedRegistry, parseFeedRegistry, type FeedEntry, type FeedRound } from './feeds';

const TOKEN = '0xbbB6c29bCc3a1028A2B54310DF73F4F7A3bcB373';
const PROXY = '0x2CE18e8D24018b6d25FD8d920FB4A9915f3a233f';
const entry: FeedEntry = { pair: 'ANT / USD', proxy: PROXY, decimals: 8, heartbeatSeconds: 86_400, token: TOKEN, description: 'ANT / USD' };
const NOW = new Date('2026-12-06T08:00:00Z');
const nowSec = BigInt(NOW.getTime() / 1000);
const round: FeedRound = { roundId: 10n, answer: 12_491_999_999n, startedAt: nowSec - 100n, updatedAt: nowSec - 90n, answeredInRound: 10n, decimals: 8, description: 'ANT / USD' };

describe('price feed registry (M-F-06)', () => {
  it('loads the verified 4663 registry with one pinned feed per enabled stock token', () => {
    const reg = loadFeedRegistry(fileURLToPath(new URL('../feeds/4663.json', import.meta.url)));
    expect(reg.chainId).toBe(4663);
    const stock = reg.feeds.filter((f) => f.token);
    expect(stock).toHaveLength(8);
    for (const f of stock) {
      expect(f.decimals).toBe(8);
      expect(f.description).toBeTruthy();
    }
    expect(feedForToken(reg, TOKEN.toLowerCase(), PROXY.toLowerCase())?.pair).toBe('ANT / USD');
  });
  it('rejects duplicate proxies or two feeds for one token', () => {
    const base = { chainId: 4663, source: 's', feeds: [entry] };
    expect(() => parseFeedRegistry({ ...base, feeds: [entry, { ...entry, token: '0x0000000000000000000000000000000000000001' }] })).toThrow(/Duplicate feed proxy/);
    expect(() => parseFeedRegistry({ ...base, feeds: [entry, { ...entry, proxy: '0x0000000000000000000000000000000000000002' }] })).toThrow(/More than one feed/);
    expect(() => parseFeedRegistry({ ...base, feeds: [{ ...entry, proxy: '0x123' }] })).toThrow();
  });
  it('uses a feed only when the database pin equals the registry proxy', () => {
    const reg = parseFeedRegistry({ chainId: 4663, source: 's', feeds: [entry] });
    expect(feedForToken(reg, TOKEN, PROXY)).not.toBeNull();
    expect(feedForToken(reg, TOKEN, '0x0000000000000000000000000000000000000003')).toBeNull();
    expect(feedForToken(reg, '0x0000000000000000000000000000000000000004', PROXY)).toBeNull();
  });
});

describe('feed round validation', () => {
  it('accepts a valid round and keeps the feed timestamp', () => {
    expect(checkRound(round, entry, NOW)).toEqual({ ok: true, priceUsd: '124.91999999', observedAt: new Date((NOW.getTime() / 1000 - 90) * 1000) });
  });
  it('rejects wrong decimals, wrong description, bad answers, incomplete or carried rounds and future timestamps', () => {
    const bad: Array<[Partial<FeedRound>, RegExp]> = [
      [{ decimals: 18 }, /decimals/], [{ description: 'ANT / EUR' }, /description/], [{ answer: 0n }, /non-positive/], [{ answer: -1n }, /non-positive/],
      [{ updatedAt: 0n }, /not complete/], [{ answeredInRound: 9n }, /earlier round/], [{ updatedAt: nowSec + 61n }, /future/],
      [{ answer: 10n ** 30n }, /out of range/],
    ];
    for (const [patch, re] of bad) {
      const r = checkRound({ ...round, ...patch }, entry, NOW);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toMatch(re);
    }
  });
  it('does not decide staleness (quote admission applies PRICE_STALE_SECONDS)', () => {
    expect(checkRound({ ...round, updatedAt: nowSec - 200_000n }, entry, NOW).ok).toBe(true);
  });
  it('formats exact decimals without floating point', () => {
    expect(formatFixed(12_491_999_999n, 8)).toBe('124.91999999');
    expect(formatFixed(100_000_000n, 8)).toBe('1');
    expect(formatFixed(5n, 8)).toBe('0.00000005');
    expect(formatFixed(123n, 0)).toBe('123');
    expect(formatFixed(1n, 20)).toBe('0');
  });
});
