/**
 * Lightweight blockchain indexer (ADR-37, ARCHITECTURE.md §10.8, UF-33). viem getLogs semantics through
 * the injected ChainReader. Guarantees:
 * - chain ID is checked at start of every poll; logs are accepted only from registered contracts and
 *   known event signatures, each decoded only with the generated ABI of the contract at that address
 *   (GpuEscrow, PayRouter, ProviderRegistry; interface candidate-v1);
 * - never indexes beyond safeHead = latest − INDEXER_CONFIRMATIONS; pages shrink on provider range errors;
 * - each poll rescans an overlap window and verifies stored block hashes; on mismatch it walks back to
 *   the last matching ancestor, marks later events non-canonical, rewinds and rescans (re-inclusion flips
 *   events back to canonical); reorgs deeper than REORG_ESCALATION_DEPTH pause the stream and alert;
 * - blocks, events, derived rows, reservation transitions, jobs and the cursor commit in ONE transaction,
 *   so a crash never advances the cursor past unapplied events;
 * - events are triggers only: handlers re-read contract state before side effects.
 * Sequencer soft confirmations are not treated as finality.
 */
import { decodeEventLog, type Hex } from 'viem';
import {
  ESCROW_EVENT_NAMES, ESCROW_STATUS, gpuEscrowAbi, payRouterAbi, providerRegistryAbi, RangeTooLargeError, REGISTRY_EVENT_NAMES, ROUTER_EVENT_NAMES, safeHead,
  type BlockHeader, type ChainReader, type RawLog,
} from '@equip-gpu/chain';
import { inTx, type Sql } from '@equip-gpu/db';
import { audit, commitReservationFloat, enqueue, raiseAlert, recordFinding, releaseOrderCommit } from '@equip-gpu/server';
import type pg from 'pg';

export interface IndexerConfig {
  chainId: number;
  stream: string;
  addresses: `0x${string}`[];
  escrow: `0x${string}`;
  /** Optional PayRouter and ProviderRegistry addresses (indexed for audit and catalog drift checks). */
  router?: `0x${string}`;
  providerRegistry?: `0x${string}`;
  deployedBlock: bigint;
  confirmations: number;
  maxRange: number;
  overlap: number;
  escalationDepth: number;
  /** Extra blocks after an OrderCreated before provisioning starts (CONF_PROVISION, ARCHITECTURE.md §10.4). */
  provisionConfirmations: number;
  /**
   * Historical replay boundary (Phase 4, 4.2/4.11, ADR-78). Events at or below this block are projected
   * into the database (orders, refunds, releases, findings) but never dispatch side-effect jobs
   * (provision, terminate, expiry, health), and orders created at or below it are never promoted to
   * provisioning. Used for backfill and recovery after data loss; replay must not create GPU instances,
   * terminate resources or submit signer transactions. Unset = live behaviour for every block.
   */
  replayUntilBlock?: bigint;
}

/** Side-effect queues that a historical replay must never dispatch. */
const SIDE_EFFECT_QUEUES = new Set(['provision', 'terminate', 'expiry', 'health']);

export type PollResult =
  | { status: 'advanced'; from: bigint; to: bigint; events: number }
  | { status: 'idle' }
  | { status: 'reorg'; rewoundTo: bigint; depth: number }
  | { status: 'paused'; reason: string };

const hex = (b: Buffer | null) => (b ? (`0x${b.toString('hex')}` as Hex) : null);
const buf = (h: string) => Buffer.from(h.slice(2), 'hex');

type EventName = (typeof ESCROW_EVENT_NAMES)[number] | (typeof ROUTER_EVENT_NAMES)[number] | (typeof REGISTRY_EVENT_NAMES)[number];
interface Decoded { log: RawLog; name: EventName; args: Record<string, unknown> }

function decode(logs: RawLog[], cfg: IndexerConfig): Decoded[] {
  const allowed = new Set(cfg.addresses.map((a) => a.toLowerCase()));
  const sources: Array<{ address: string | undefined; abi: readonly unknown[]; names: readonly string[] }> = [
    { address: cfg.escrow.toLowerCase(), abi: gpuEscrowAbi, names: ESCROW_EVENT_NAMES },
    { address: cfg.router?.toLowerCase(), abi: payRouterAbi, names: ROUTER_EVENT_NAMES },
    { address: cfg.providerRegistry?.toLowerCase(), abi: providerRegistryAbi, names: REGISTRY_EVENT_NAMES },
  ];
  const out: Decoded[] = [];
  for (const log of logs) {
    const address = log.address.toLowerCase();
    if (!allowed.has(address)) continue;
    const src = sources.find((x) => x.address === address);
    if (!src) continue;
    try {
      const ev = decodeEventLog({ abi: src.abi as typeof gpuEscrowAbi, data: log.data, topics: log.topics as [Hex, ...Hex[]] });
      if (!src.names.includes(ev.eventName)) continue;
      out.push({ log, name: ev.eventName as EventName, args: ev.args as unknown as Record<string, unknown> });
    } catch {
      // Unknown signature or malformed data: ignored (never trusted).
    }
  }
  return out.sort((a, b) => (a.log.blockNumber === b.log.blockNumber ? a.log.logIndex - b.log.logIndex : a.log.blockNumber < b.log.blockNumber ? -1 : 1));
}

const jsonArgs = (args: Record<string, unknown>) => JSON.stringify(args, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));

/** Blocks kept behind this stream's cursor; far above the overlap window and the reorg escalation depth. */
export const BLOCK_RETENTION = 100_000n;
const BLOCK_PRUNE_EVERY_MS = 10 * 60_000;
const BLOCK_PRUNE_BATCH = 50_000;

export class Indexer {
  private lastPruneAt = 0;
  constructor(private readonly pool: pg.Pool, private readonly reader: ChainReader, private readonly cfg: IndexerConfig) {}

  /**
   * Deletes stored block headers far behind this stream's own cursor (at most one batch per run, at most every
   * 10 minutes). Headers are only read inside the overlap window and for reorg rewinds; without pruning the
   * table grows by about a million rows a day on 4663. The cursor of a retired stream is deliberately ignored.
   */
  async pruneBlocks(now = Date.now()): Promise<number> {
    if (now - this.lastPruneAt < BLOCK_PRUNE_EVERY_MS) return 0;
    this.lastPruneAt = now;
    const cur = await this.cursor();
    const below = cur.blockNumber - BLOCK_RETENTION;
    if (below <= 0n) return 0;
    const r = await inTx(this.pool, 'app_indexer', {}, (c) => c.query(
      `delete from equip.chain_blocks where (chain_id, block_number, block_hash) in (
         select chain_id, block_number, block_hash from equip.chain_blocks where chain_id = $1 and block_number < $2 limit $3)`,
      [this.cfg.chainId, below.toString(), BLOCK_PRUNE_BATCH]));
    return r.rowCount ?? 0;
  }

  /** Cursor = last fully applied block (number + hash). */
  async cursor(): Promise<{ blockNumber: bigint; blockHash: Hex | null; paused: boolean; pausedReason: string | null }> {
    return inTx(this.pool, 'app_indexer', {}, async (c) => {
      await c.query(`insert into equip.indexer_cursors (chain_id, stream, block_number) values ($1,$2,$3) on conflict do nothing`, [this.cfg.chainId, this.cfg.stream, (this.cfg.deployedBlock - 1n).toString()]);
      const r = await c.query<{ block_number: string; block_hash: Buffer | null; paused: boolean; paused_reason: string | null }>(
        `select block_number, block_hash, paused, paused_reason from equip.indexer_cursors where chain_id = $1 and stream = $2`, [this.cfg.chainId, this.cfg.stream]);
      const row = r.rows[0]!;
      return { blockNumber: BigInt(row.block_number), blockHash: hex(row.block_hash), paused: row.paused, pausedReason: row.paused_reason };
    });
  }

  /** Confirmed block time of the cursor (used by reservation reconciliation). */
  async confirmedBlockTime(): Promise<Date | null> {
    const r = await inTx(this.pool, 'app_indexer', {}, (c) => c.query<{ block_time: Date }>(
      `select b.block_time from equip.indexer_cursors k join equip.chain_blocks b on b.chain_id = k.chain_id and b.block_number = k.block_number and b.block_hash = k.block_hash
       where k.chain_id = $1 and k.stream = $2`, [this.cfg.chainId, this.cfg.stream]));
    return r.rows[0]?.block_time ?? null;
  }

  async poll(): Promise<PollResult> {
    const chainId = await this.reader.getChainId();
    if (chainId !== this.cfg.chainId) {
      await inTx(this.pool, 'app_indexer', {}, (c) => raiseAlert(c, { kind: 'indexer_chain_mismatch', severity: 'critical', dedupeKey: `indexer-chain:${this.cfg.stream}`, details: { expected: this.cfg.chainId, actual: chainId } }));
      return { status: 'paused', reason: 'chain id mismatch' };
    }
    const cur = await this.cursor();
    if (cur.paused) return { status: 'paused', reason: cur.pausedReason ?? 'paused' };

    // 1) Canonical check of the stored overlap window.
    const reorg = await this.checkCanonical(cur.blockNumber);
    if (reorg) return reorg;

    const head = safeHead(await this.reader.getBlockNumber(), this.cfg.confirmations);
    const from = cur.blockNumber + 1n;
    if (head < from) return { status: 'idle' };
    let to = from + BigInt(this.cfg.maxRange) - 1n;
    if (to > head) to = head;
    let logs: RawLog[] | null = null;
    while (logs === null) {
      try {
        logs = await this.reader.getLogs({ fromBlock: from, toBlock: to, addresses: this.cfg.addresses });
      } catch (e) {
        if (e instanceof RangeTooLargeError && to > from) { to = from + (to - from) / 2n; continue; }
        throw e;
      }
    }
    const events = decode(logs, this.cfg);
    // Headers are fetched only where they are needed (fast chains produce ~10 blocks/s): the first block
    // of the page (parent continuity with the cursor), every block with an event (hash check and block
    // time) and the trailing overlap window (canonical re-check on the next poll, including the cursor).
    const needed = new Set<bigint>([from, to]);
    for (const e of events) needed.add(e.log.blockNumber);
    const tailStart = to - BigInt(this.cfg.overlap) + 1n > from ? to - BigInt(this.cfg.overlap) + 1n : from;
    for (let n = tailStart; n <= to; n++) needed.add(n);
    const numbers = [...needed].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const byNumber = new Map<bigint, BlockHeader>();
    const CONCURRENCY = 8;
    for (let i = 0; i < numbers.length; i += CONCURRENCY) {
      const batch = await Promise.all(numbers.slice(i, i + CONCURRENCY).map((n) => this.reader.getBlock(n)));
      batch.forEach((h, j) => {
        const n = numbers[i + j]!;
        if (!h) throw new Error(`Block ${n} unavailable`);
        byNumber.set(n, h);
      });
    }
    const headers = numbers.map((n) => byNumber.get(n)!);
    for (const e of events) {
      const h = byNumber.get(e.log.blockNumber);
      if (!h || h.hash !== e.log.blockHash) throw new Error('Log block hash does not match the fetched header (head moved); retrying next poll');
    }
    // Contiguous tail: each header's parent must be the previous one (detects a reorg during the fetch).
    for (let k = 1; k < headers.length; k++) {
      const prev = headers[k - 1]!;
      const cur = headers[k]!;
      if (cur.number === prev.number + 1n && cur.parentHash !== prev.hash) throw new Error('Header chain discontinuity within the page (head moved); retrying next poll');
    }
    const applied = await inTx(this.pool, 'app_indexer', {}, async (c) => {
      // Serialize concurrent indexer jobs: lock the cursor row and apply only if it has not moved since this
      // poll read it (compare-and-set). A concurrent job that lost the race backs off without writing.
      const locked = await c.query<{ block_number: string }>(`select block_number from equip.indexer_cursors where chain_id = $1 and stream = $2 for update`, [this.cfg.chainId, this.cfg.stream]);
      if (!locked.rows[0] || BigInt(locked.rows[0].block_number) !== cur.blockNumber) return false;
      // Parent continuity with the cursor block.
      if (cur.blockHash && headers[0] && headers[0].parentHash !== cur.blockHash) throw new Error('Parent hash mismatch at page start; reorg check will rewind');
      // Batched header persistence: two statements per page regardless of the number of headers.
      const nums = headers.map((h) => h.number.toString());
      const hashes = headers.map((h) => buf(h.hash));
      await c.query(`update equip.chain_blocks b set canonical = false from unnest($2::bigint[], $3::bytea[]) as x(n, h)
                     where b.chain_id = $1 and b.block_number = x.n and b.block_hash <> x.h and b.canonical`, [this.cfg.chainId, nums, hashes]);
      await c.query(`insert into equip.chain_blocks (chain_id, block_number, block_hash, parent_hash, block_time, canonical)
                     select $1, x.n, x.h, x.p, to_timestamp(x.t), true from unnest($2::bigint[], $3::bytea[], $4::bytea[], $5::float8[]) as x(n, h, p, t)
                     on conflict (chain_id, block_number, block_hash) do update set canonical = true`,
        [this.cfg.chainId, nums, hashes, headers.map((h) => buf(h.parentHash)), headers.map((h) => Number(h.timestamp))]);
      const times = new Map(headers.map((h) => [h.number, new Date(Number(h.timestamp) * 1000)]));
      for (const e of events) await this.applyEvent(c, e, times.get(e.log.blockNumber)!);
      await this.promotePendingProvisioning(c, to);
      const last = headers[headers.length - 1]!;
      await c.query(`update equip.indexer_cursors set block_number = $3, block_hash = $4, updated_at = now() where chain_id = $1 and stream = $2`, [this.cfg.chainId, this.cfg.stream, last.number.toString(), buf(last.hash)]);
      return true;
    });
    if (!applied) return { status: 'idle' };
    return { status: 'advanced', from, to, events: events.length };
  }

  /** Verifies stored hashes in the overlap window; rewinds on mismatch. */
  private async checkCanonical(cursorBlock: bigint): Promise<PollResult | null> {
    if (cursorBlock < this.cfg.deployedBlock) return null;
    const low = cursorBlock - BigInt(this.cfg.overlap) > this.cfg.deployedBlock ? cursorBlock - BigInt(this.cfg.overlap) : this.cfg.deployedBlock;
    const stored = await inTx(this.pool, 'app_indexer', {}, (c) => c.query<{ block_number: string; block_hash: Buffer }>(
      `select block_number, block_hash from equip.chain_blocks where chain_id = $1 and canonical and block_number between $2 and $3 order by block_number desc`,
      [this.cfg.chainId, low.toString(), cursorBlock.toString()]));
    let firstBad: bigint | null = null;
    for (const row of stored.rows) {
      const n = BigInt(row.block_number);
      const live = await this.liveMatch(n, hex(row.block_hash)!);
      // M-F-20: an RPC that fails or lags is not a reorg. Skip this poll; the next one re-checks.
      if (live === 'unavailable') return { status: 'idle' };
      if (live === 'mismatch') firstBad = n; else break;
    }
    if (firstBad === null) return null;
    const ancestor = firstBad - 1n;
    const depth = Number(cursorBlock - ancestor);
    if (stored.rows.length > 0 && firstBad === BigInt(stored.rows[stored.rows.length - 1]!.block_number) && depth >= this.cfg.overlap) {
      // Mismatch reaches the bottom of the overlap window: the true ancestor may be deeper than we can verify.
      return this.pause(`reorg reaches the overlap window bottom (${depth} blocks)`, depth);
    }
    if (depth > this.cfg.escalationDepth) return this.pause(`reorg depth ${depth} exceeds REORG_ESCALATION_DEPTH`, depth);
    await inTx(this.pool, 'app_indexer', {}, async (c) => {
      await c.query(`update equip.chain_blocks set canonical = false where chain_id = $1 and block_number > $2 and canonical`, [this.cfg.chainId, ancestor.toString()]);
      const orphaned = await c.query<{ tx_hash: Buffer; event_name: string; args: Record<string, string> }>(
        `update equip.chain_events set canonical = false, invalidated_at = now(), updated_at = now() where chain_id = $1 and block_number > $2 and canonical returning tx_hash, event_name, args`,
        [this.cfg.chainId, ancestor.toString()]);
      for (const ev of orphaned.rows) await this.invalidate(c, ev.event_name, ev.args, ev.tx_hash);
      const anc = await c.query<{ block_hash: Buffer }>(`select block_hash from equip.chain_blocks where chain_id = $1 and block_number = $2 and canonical`, [this.cfg.chainId, ancestor.toString()]);
      await c.query(`update equip.indexer_cursors set block_number = $3, block_hash = $4, updated_at = now() where chain_id = $1 and stream = $2`,
        [this.cfg.chainId, this.cfg.stream, ancestor.toString(), anc.rows[0]?.block_hash ?? null]);
      await raiseAlert(c, { kind: 'indexer_reorg', severity: depth > 3 ? 'warning' : 'info', dedupeKey: `reorg:${this.cfg.stream}:${ancestor}`, details: { depth, rewoundTo: ancestor.toString(), orphanedEvents: orphaned.rowCount } });
    });
    return { status: 'reorg', rewoundTo: ancestor, depth };
  }

  /**
   * Compares a stored block hash with the chain (M-F-20). `reader.getBlock` returns null on any RPC error, and a
   * load-balanced RPC can briefly answer from a lagging node, so a missing or different block is read a second time
   * before it counts. A block that is still missing while the head is at or past it means the RPC is unavailable,
   * not a reorg. Only a confirmed different hash, or a chain head below the block, is a mismatch.
   */
  private async liveMatch(n: bigint, stored: Hex): Promise<'match' | 'mismatch' | 'unavailable'> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const live = await this.reader.getBlock(n);
      if (live?.hash === stored) return 'match';
      if (live && attempt === 1) return 'mismatch';
    }
    const head = await this.reader.getBlockNumber().catch(() => null);
    return head !== null && head < n ? 'mismatch' : 'unavailable';
  }

  private async pause(reason: string, depth: number): Promise<PollResult> {
    await inTx(this.pool, 'app_indexer', {}, async (c) => {
      await c.query(`update equip.indexer_cursors set paused = true, paused_reason = $3, updated_at = now() where chain_id = $1 and stream = $2`, [this.cfg.chainId, this.cfg.stream, reason]);
      await raiseAlert(c, { kind: 'indexer_deep_reorg', severity: 'critical', dedupeKey: `deep-reorg:${this.cfg.stream}`, details: { reason, depth } });
    });
    return { status: 'paused', reason };
  }

  /**
   * Frees the SKU capacity held by an ended order (M-F-22). `consumed` reservations count toward
   * equip.sku_reserved_units, so without this step a stopped, completed or cancelled order kept its units
   * reserved forever and a one-unit SKU showed 0 available after its first order. Float is settled separately
   * by releaseOrderCommit; this only changes the reservation status.
   */
  private async releaseCapacity(c: Sql, orderId: string): Promise<void> {
    await c.query(`update equip.admission_reservations set status = 'released', status_reason = 'order_ended', updated_at = now()
                   where status = 'consumed' and (order_id = $1 or id = (select reservation_id from equip.orders where id = $1))`, [orderId]);
  }

  /** Reverts derived state for an event removed by a reorg (re-derived if the event is re-included). */
  private async invalidate(c: Sql, name: string, args: Record<string, string>, txHash: Buffer): Promise<void> {
    const orderId = args.orderId;
    if (!orderId) return;
    const o = await c.query<{ id: string; reservation_id: string | null; status: string }>(
      `select id, reservation_id, status from equip.orders where chain_id = $1 and escrow_address = $2 and onchain_order_id = $3`, [this.cfg.chainId, buf(this.cfg.escrow), orderId]);
    const order = o.rows[0];
    if (!order) return;
    if (name === 'OrderCreated') {
      await c.query(`update equip.orders set canonical = false, updated_at = now() where id = $1`, [order.id]);
      if (order.reservation_id) {
        await c.query(`update equip.admission_reservations set status = 'reconciliation_required', status_reason = 'reorg_removed_order', updated_at = now()
                       where id = $1 and status in ('order_detected','consumed','provisioning')`, [order.reservation_id]);
      }
      await enqueue(c, { queue: 'reconcile', dedupeKey: `reorg-order:${order.id}`, payload: { orderId: order.id, reason: 'order_created_reorged' }, orderId: order.id, priority: 10 });
      await recordFinding(c, { kind: 'REORGED_ORDER', severity: 'warning', dedupeKey: `reorged-order:${order.id}`, orderId: order.id, details: { onchainOrderId: orderId } });
    } else {
      await c.query(`update equip.escrow_releases set canonical = false where tx_hash = $1`, [txHash]);
      await c.query(`update equip.refunds set canonical = false where tx_hash = $1`, [txHash]);
      // Status-changing events are re-derived from contract state by the reconcile job.
      await enqueue(c, { queue: 'reconcile', dedupeKey: `reorg-event:${order.id}:${txHash.toString('hex')}`, payload: { orderId: order.id, reason: `${name}_reorged` }, orderId: order.id, priority: 10 });
    }
  }

  private async applyEvent(c: Sql, e: Decoded, blockTime: Date): Promise<void> {
    const ins = await c.query<{ id: string; was_canonical: boolean }>(
      `insert into equip.chain_events (chain_id, block_number, block_hash, tx_hash, log_index, address, event_name, args, canonical)
       values ($1,$2,$3,$4,$5,$6,$7,$8,true)
       on conflict (chain_id, tx_hash, log_index) do update set block_number = excluded.block_number, block_hash = excluded.block_hash,
         canonical = true, invalidated_at = null, updated_at = now()
       returning id, (xmax = 0) as was_canonical`,
      [this.cfg.chainId, e.log.blockNumber.toString(), buf(e.log.blockHash), buf(e.log.transactionHash), e.log.logIndex, buf(e.log.address), e.name, jsonArgs(e.args)]);
    void ins;
    const a = e.args;
    if (await this.applyAuxEvent(c, e)) return;
    if (typeof a.orderId !== 'bigint') return;
    const orderKey = [this.cfg.chainId, buf(this.cfg.escrow), a.orderId.toString()];
    switch (e.name) {
      case 'OrderCreated': {
        const buyer = (a.buyer as string).toLowerCase();
        const nonce = (a.permitNonce as bigint).toString();
        const resv = await c.query<{ reservation_id: string; user_id: string; intent_id: string | null; sku_id: string; provider_id: string; supply_model: string }>(
          `select r.id reservation_id, r.user_id, i.id intent_id, r.sku_id, s.provider_id, p.supply_model from equip.order_permits op
           join equip.admission_reservations r on r.id = op.reservation_id join equip.skus s on s.id = r.sku_id join equip.providers p on p.id = s.provider_id
           left join equip.order_intents i on i.reservation_id = r.id
           where op.chain_id = $1 and op.verifying_contract = $2 and op.nonce = $3`, [this.cfg.chainId, buf(this.cfg.escrow), nonce]);
        const rv = resv.rows[0];
        const sku = rv ? null : await c.query<{ id: string; provider_id: string; supply_model: string }>(`select s.id, s.provider_id, p.supply_model from equip.skus s join equip.providers p on p.id = s.provider_id where s.onchain_sku_id = $1`, [buf(a.skuId as string)]);
        const user = await c.query<{ id: string }>(`select id from equip.users where wallet_address = $1`, [buf(buyer)]);
        const o = await c.query<{ id: string }>(
          `insert into equip.orders (chain_id, escrow_address, onchain_order_id, intent_id, reservation_id, buyer_address, user_id, sku_id, onchain_sku_id, provider_id,
             units, hours, price_per_unit_hour, amount, fee_bps, payout_address, treasury_address, supply_model, source, permit_nonce, access_key_commitment,
             status, created_block, created_block_hash, created_tx, created_at_chain, canonical)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,'Pending',$22,$23,$24,$25,true)
           on conflict (chain_id, escrow_address, onchain_order_id) do update set canonical = true, created_block = excluded.created_block,
             created_block_hash = excluded.created_block_hash, created_tx = excluded.created_tx, updated_at = now()
           returning id`,
          [...orderKey, rv?.intent_id ?? null, rv?.reservation_id ?? null, buf(buyer), user.rows[0]?.id ?? rv?.user_id ?? null, rv?.sku_id ?? sku?.rows[0]?.id ?? null,
            buf(a.skuId as string), rv?.provider_id ?? sku?.rows[0]?.provider_id ?? null, Number(a.units), Number(a.hours_), (a.pricePerUnitHour as bigint).toString(),
            (a.amount as bigint).toString(), Number(a.feeBps), buf(a.payout as string), buf(a.treasury as string), rv?.supply_model ?? sku?.rows[0]?.supply_model ?? null,
            ['direct', 'router', 'credit'][Number(a.source)] ?? 'direct', nonce, buf(a.accessKeyCommitment as string), e.log.blockNumber.toString(),
            buf(e.log.blockHash), buf(e.log.transactionHash), blockTime]);
        const orderId = o.rows[0]!.id;
        if (rv) {
          await c.query(`update equip.admission_reservations set status = 'order_detected', order_id = $2, status_reason = null, updated_at = now()
                         where id = $1 and status in ('permit_issued','expired','cancelled','reconciliation_required','reserved')`, [rv.reservation_id, orderId]);
          await c.query(`update equip.order_permits set used_block = $2 where reservation_id = $1`, [rv.reservation_id, e.log.blockNumber.toString()]);
          if (rv.intent_id) await c.query(`update equip.order_intents set status = 'Escrowed', updated_at = now() where id = $1`, [rv.intent_id]);
        } else {
          await recordFinding(c, { kind: 'EVENT_GAP', severity: 'warning', dedupeKey: `unmatched-order:${orderKey[2]}`, orderId, details: { reason: 'OrderCreated without a matching permit reservation (direct contract call or unknown nonce)' } });
        }
        return;
      }
      case 'OrderStarted':
        await c.query(`update equip.orders set status = 'Active', started_at = to_timestamp($4), updated_at = now() where chain_id = $1 and escrow_address = $2 and onchain_order_id = $3 and status = 'Pending'`, [...orderKey, Number(a.startedAt)]);
        await this.withOrder(c, orderKey, async (o) => {
          await this.dispatch(c, e, { queue: 'expiry', dedupeKey: `expiry:${o.id}`, payload: { orderId: o.id }, orderId: o.id, runAt: new Date((Number(a.startedAt) + o.hours * 3600) * 1000) });
          await this.dispatch(c, e, { queue: 'health', dedupeKey: `health:${o.id}`, payload: { orderId: o.id }, orderId: o.id });
        });
        return;
      case 'OrderStopped':
        // candidate-v1: effectiveEnd is the billing end; the dispute window runs from the stop block time.
        await c.query(`update equip.orders set status = 'Stopped', effective_end = to_timestamp($4), ended_at = $7, billed = $5,
                         refunded_total = refunded_total + $6, updated_at = now() where chain_id = $1 and escrow_address = $2 and onchain_order_id = $3 and status = 'Active'`,
          [...orderKey, Number(a.effectiveEnd), (a.billed as bigint).toString(), (a.refund as bigint).toString(), blockTime]);
        await this.withOrder(c, orderKey, async (o) => {
          if ((a.refund as bigint) > 0n) await this.insertRefund(c, o.id, a.refund as bigint, Number(a.reason) === 1 ? 'provider_failure' : Number(a.reason) === 2 ? 'expiry' : 'user_stop', e, blockTime);
          await this.dispatch(c, e, { queue: 'terminate', dedupeKey: `terminate:${o.id}`, payload: { orderId: o.id, reason: 'order_stopped' }, orderId: o.id, priority: 20 });
          await releaseOrderCommit(c, o.id, 'indexer');
          await this.releaseCapacity(c, o.id);
        });
        return;
      case 'OrderCompleted':
        await c.query(`update equip.orders set status = 'Completed', ended_at = started_at + make_interval(hours => hours), billed = amount, updated_at = now()
                       where chain_id = $1 and escrow_address = $2 and onchain_order_id = $3 and status = 'Active'`, orderKey);
        await this.withOrder(c, orderKey, async (o) => {
          await this.dispatch(c, e, { queue: 'terminate', dedupeKey: `terminate:${o.id}`, payload: { orderId: o.id, reason: 'order_completed' }, orderId: o.id, priority: 20 });
          await releaseOrderCommit(c, o.id, 'indexer');
          await this.releaseCapacity(c, o.id);
        });
        return;
      case 'OrderCancelled':
        await c.query(`update equip.orders set status = 'Cancelled', refunded_total = refunded_total + $4, ended_at = now(), updated_at = now()
                       where chain_id = $1 and escrow_address = $2 and onchain_order_id = $3 and status = 'Pending'`, [...orderKey, (a.refund as bigint).toString()]);
        await this.withOrder(c, orderKey, async (o) => {
          await this.insertRefund(c, o.id, a.refund as bigint, a.byProvisioner ? 'provisioning_failure' : 'start_timeout', e, blockTime);
          await this.dispatch(c, e, { queue: 'terminate', dedupeKey: `terminate:${o.id}`, payload: { orderId: o.id, reason: 'order_cancelled' }, orderId: o.id, priority: 20 });
          await releaseOrderCommit(c, o.id, 'indexer');
          await this.releaseCapacity(c, o.id);
        });
        return;
      case 'Released':
        await this.withOrder(c, orderKey, async (o) => {
          const r = await c.query(`insert into equip.escrow_releases (order_id, gross, provider_net, fee, periods, tx_hash, log_index, block_time) values ($1,$2,$3,$4,$5,$6,$7,$8)
                                   on conflict (tx_hash, log_index) do update set canonical = true returning (xmax = 0) inserted`,
            [o.id, (a.gross as bigint).toString(), (a.providerNet as bigint).toString(), (a.fee as bigint).toString(), Number(a.periodsPaid), buf(e.log.transactionHash), e.log.logIndex, blockTime]);
          if ((r.rows[0] as { inserted: boolean } | undefined)?.inserted) {
            await c.query(`update equip.orders set released_total = released_total + $2, updated_at = now() where id = $1`, [o.id, (a.gross as bigint).toString()]);
            if (o.supply_model === 'reseller' && o.provider_id) {
              await c.query(`insert into equip.float_ledger_entries (provider_id, kind, amount, sign, order_id, created_by) values ($1,'escrow_revenue',$2,1,$3,'indexer')`, [o.provider_id, (a.providerNet as bigint).toString(), o.id]);
            }
          }
        });
        return;
      case 'DisputeOpened':
        await c.query(`update equip.orders set status = 'Disputed', updated_at = now() where chain_id = $1 and escrow_address = $2 and onchain_order_id = $3 and status in ('Active','Stopped','Completed')`, orderKey);
        return;
      case 'DisputeResolved':
        await c.query(`update equip.orders set status = 'Resolved', refunded_total = refunded_total + $4, ended_at = coalesce(ended_at, $5), updated_at = now() where chain_id = $1 and escrow_address = $2 and onchain_order_id = $3 and status = 'Disputed'`, [...orderKey, (a.refundToBuyer as bigint).toString(), blockTime]);
        await this.withOrder(c, orderKey, async (o) => {
          if ((a.refundToBuyer as bigint) > 0n) await this.insertRefund(c, o.id, a.refundToBuyer as bigint, 'dispute', e, blockTime);
          await this.dispatch(c, e, { queue: 'terminate', dedupeKey: `terminate:${o.id}`, payload: { orderId: o.id, reason: 'dispute_resolved' }, orderId: o.id, priority: 20 });
        });
        return;
      case 'CompensationShortfall':
        await this.withOrder(c, orderKey, async (o) => {
          await recordFinding(c, { kind: 'COMPENSATION_REQUIRED', severity: 'critical', dedupeKey: `shortfall:${o.id}`, orderId: o.id, details: { shortfall: (a.shortfall as bigint).toString(), note: 'Released funds exceeded accrual at effectiveEnd; resolve by dispute or manual compensation (BR-33)' } });
          await raiseAlert(c, { kind: 'compensation_shortfall', severity: 'critical', dedupeKey: `shortfall:${o.id}`, details: { orderId: o.id } });
        });
        return;
    }
  }

  /** Events without an order id (payments, router, registry). Returns true when handled. */
  private async applyAuxEvent(c: Sql, e: Decoded): Promise<boolean> {
    const a = e.args;
    switch (e.name) {
      case 'PaymentDeferred':
        await raiseAlert(c, { kind: 'escrow_payment_deferred', severity: 'warning', dedupeKey: `deferred:${e.log.transactionHash}:${e.log.logIndex}`, details: { to: String(a.to), amount: String(a.amount), txHash: e.log.transactionHash } });
        return true;
      case 'OwedWithdrawn':
        await audit(c, { actorType: 'worker', actorId: 'indexer', action: 'escrow.owed_withdrawn', targetType: 'address', targetId: String(a.to).toLowerCase(), after: { amount: String(a.amount), txHash: e.log.transactionHash } });
        return true;
      case 'PaidWithToken':
        // Router audit trail only; the order itself is created from the escrow's OrderCreated event.
        await audit(c, { actorType: 'worker', actorId: 'indexer', action: 'router.paid_with_token', targetType: 'onchain_order', targetId: String(a.orderId),
          after: { buyer: String(a.buyer).toLowerCase(), tokenIn: String(a.tokenIn).toLowerCase(), amountIn: String(a.amountIn), usdgOut: String(a.usdgOut), tokenRefund: String(a.tokenRefund), usdgRefund: String(a.usdgRefund), txHash: e.log.transactionHash } });
        return true;
      case 'SkuSet': {
        const db = await c.query<{ id: string; price: string }>(`select id, price_per_unit_hour::text price from equip.skus where onchain_sku_id = $1`, [buf(String(a.skuId))]);
        const row = db.rows[0];
        if (!row || BigInt(row.price) !== (a.price as bigint)) {
          await raiseAlert(c, { kind: 'catalog_drift', severity: 'warning', dedupeKey: `sku-drift:${String(a.skuId)}`, details: { skuId: String(a.skuId), onchainPrice: String(a.price), dbPrice: row?.price ?? null } });
        }
        return true;
      }
      case 'ProviderRegistered': case 'PayoutChanged': case 'ProviderDeactivated': case 'ProviderActivated':
        await audit(c, { actorType: 'worker', actorId: 'indexer', action: `registry.${e.name}`, targetType: 'onchain_provider', targetId: String(a.id), after: { args: jsonArgs(a), txHash: e.log.transactionHash } });
        return true;
      default:
        return false;
    }
  }

  /**
   * Enqueues a job caused by an indexed event unless the event belongs to a historical replay
   * (`replayUntilBlock`), in which case the suppression is audited instead.
   */
  private async dispatch(c: Sql, e: Decoded, job: Parameters<typeof enqueue>[1]): Promise<void> {
    if (this.cfg.replayUntilBlock !== undefined && e.log.blockNumber <= this.cfg.replayUntilBlock && SIDE_EFFECT_QUEUES.has(job.queue)) {
      await audit(c, { actorType: 'worker', actorId: 'indexer', action: 'indexer.replay_side_effect_suppressed', targetType: 'order', targetId: job.orderId ?? 'unknown',
        after: { queue: job.queue, dedupeKey: job.dedupeKey, event: e.name, block: e.log.blockNumber.toString(), txHash: e.log.transactionHash } });
      return;
    }
    await enqueue(c, job);
  }

  private async insertRefund(c: Sql, orderId: string, amount: bigint, reason: string, e: Decoded, blockTime: Date): Promise<void> {
    await c.query(`insert into equip.refunds (order_id, amount, reason, tx_hash, log_index, block_time) values ($1,$2,$3,$4,$5,$6) on conflict (tx_hash, log_index) do update set canonical = true`,
      [orderId, amount.toString(), reason, buf(e.log.transactionHash), e.log.logIndex, blockTime]);
  }

  private async withOrder(c: Sql, key: unknown[], fn: (o: { id: string; hours: number; supply_model: string | null; provider_id: string | null }) => Promise<void>): Promise<void> {
    const r = await c.query<{ id: string; hours: number; supply_model: string | null; provider_id: string | null }>(
      `select id, hours, supply_model, provider_id from equip.orders where chain_id = $1 and escrow_address = $2 and onchain_order_id = $3`, key);
    if (r.rows[0]) await fn(r.rows[0]);
  }

  /**
   * Moves detected orders to provisioning once their creation block is `provisionConfirmations` deep
   * (CONF_PROVISION). Reservation → consumed and the provision job are written in the same transaction.
   */
  private async promotePendingProvisioning(c: Sql, appliedTo: bigint): Promise<void> {
    const r = await c.query<{ id: string; reservation_id: string | null; supply_model: string | null }>(
      `select o.id, o.reservation_id, o.supply_model from equip.orders o
       where o.chain_id = $1 and o.escrow_address = $4 and o.status = 'Pending' and o.canonical and o.created_block <= $2
         and ($3::numeric is null or o.created_block > $3::numeric)
         and not exists (select 1 from equip.jobs j where j.queue = 'provision' and j.dedupe_key = 'provision:' || o.id::text)`,
      [this.cfg.chainId, (appliedTo - BigInt(this.cfg.provisionConfirmations)).toString(), this.cfg.replayUntilBlock?.toString() ?? null, buf(this.cfg.escrow)]);
    for (const o of r.rows) {
      if (o.reservation_id) {
        await c.query(`update equip.admission_reservations set status = 'consumed', updated_at = now() where id = $1 and status = 'order_detected'`, [o.reservation_id]);
        if (o.supply_model === 'reseller') await commitReservationFloat(c, o.reservation_id, o.id, 'indexer');
      }
      await enqueue(c, { queue: 'provision', dedupeKey: `provision:${o.id}`, payload: { orderId: o.id }, orderId: o.id, priority: 10 });
      await audit(c, { actorType: 'worker', actorId: 'indexer', action: 'provision.enqueue', targetType: 'order', targetId: o.id });
    }
  }
}

export const escrowStatusName = (n: number) => ESCROW_STATUS[n] ?? 'None';
