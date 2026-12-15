/**
 * Stock-token reference prices (M-F-06). Every minute the worker reads the verified Chainlink feed of each enabled
 * stock token (payment or collateral) and appends the round to `equip.token_prices` (source 'chainlink',
 * observed_at = the feed's own updatedAt). The wallet GPI estimate values balances with it, and quote admission
 * compares the 0x quote against it (MAX_PRICE_IMPACT_BPS) and blocks when it is missing or older than
 * PRICE_STALE_SECONDS. Feed reads happen outside any database transaction; only the inserts and alerts are fenced.
 * A token is skipped (and stays unpriced, so its quotes stay blocked) when its DB feed does not match the registry
 * pin or a round fails validation.
 */
import { checkRound, feedForToken } from '@equip-gpu/chain';
import { inTx } from '@equip-gpu/db';
import { fenced, raiseAlert, type AlertInput, type ClaimedJob } from '@equip-gpu/server';
import { done, type HandlerResult, type WorkerDeps } from '../deps';

/** Grace on top of the feed heartbeat before an operator alert (the price is still stored). */
const STALE_ALERT_GRACE_SECONDS = 3_600;

export async function priceHandler(job: ClaimedJob, deps: WorkerDeps): Promise<HandlerResult> {
  if (!deps.feeds) return done();
  const { reader, registry } = deps.feeds;
  const tokens = await inTx(deps.pool, 'app_worker', {}, (c) => c.query<{ id: string; symbol: string; address: string; feed: string }>(
    `select id, symbol, '0x' || encode(address, 'hex') address, '0x' || encode(price_feed, 'hex') feed from equip.tokens
     where chain_id = $1 and kind = 'stock_token' and status = 'enabled' and (payment_enabled or collateral_enabled) and price_feed is not null`, [deps.env.CHAIN_ID]));
  const now = deps.clock.now();
  const rows: Array<{ tokenId: string; priceUsd: string; roundId: string; observedAt: Date }> = [];
  const alerts: AlertInput[] = [];
  for (const t of tokens.rows) {
    const entry = feedForToken(registry, t.address, t.feed);
    if (!entry) {
      alerts.push({ kind: 'price_feed_unpinned', severity: 'warning', dedupeKey: `price-feed-unpinned:${t.id}`, details: { tokenId: t.id, symbol: t.symbol, feed: t.feed } });
      continue;
    }
    let round;
    try {
      round = await reader.latestRound(entry.proxy);
    } catch (err) {
      deps.logger.warn({ tokenId: t.id, symbol: t.symbol, err: (err as Error).message }, 'price feed read failed');
      continue;
    }
    const chk = checkRound(round, entry, now);
    if (!chk.ok) {
      alerts.push({ kind: 'price_feed_invalid', severity: 'warning', dedupeKey: `price-feed-invalid:${t.id}`, details: { tokenId: t.id, symbol: t.symbol, reason: chk.reason } });
      continue;
    }
    if (now.getTime() - chk.observedAt.getTime() > (entry.heartbeatSeconds + STALE_ALERT_GRACE_SECONDS) * 1000) {
      alerts.push({ kind: 'price_feed_stale', severity: 'warning', dedupeKey: `price-feed-stale:${t.id}`, details: { tokenId: t.id, symbol: t.symbol, updatedAt: chk.observedAt.toISOString() } });
    }
    rows.push({ tokenId: t.id, priceUsd: chk.priceUsd, roundId: round.roundId.toString(), observedAt: chk.observedAt });
  }
  if (rows.length || alerts.length) {
    await fenced(deps.pool, job, async (c) => {
      for (const r of rows) {
        await c.query(`insert into equip.token_prices (token_id, price_usd, source, round_id, observed_at) values ($1, $2, 'chainlink', $3, $4)
                       on conflict (token_id, observed_at) do nothing`, [r.tokenId, r.priceUsd, r.roundId, r.observedAt]);
      }
      for (const a of alerts) await raiseAlert(c, a);
    });
  }
  return done();
}
