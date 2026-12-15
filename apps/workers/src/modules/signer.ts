/**
 * Signer manager (ADR-44, UF-35, SM-SIGNERTX). Durable intents with idempotent action identity,
 * serialized nonce allocation per signer (row lock on signer_nonces, nonce = max(persisted, pending)),
 * the signed raw transaction and hash persisted BEFORE broadcast, receipt tracking, same-nonce
 * fee-bump replacement, uncertain-broadcast reconciliation and restart recovery. Never retries by
 * issuing a new nonce for the same action. Phase 2 transports: SimulatedChain only (no network broadcast).
 */
import { inTx, type Sql } from '@equip-gpu/db';
import { audit, enqueue, raiseAlert, type Clock } from '@equip-gpu/server';
import { SM_SIGNERTX, type SignerTxState } from '@equip-gpu/shared/state';
import type { ChainReader, SignerTransport } from '@equip-gpu/chain';
import { keccak256, type Hex, type LocalAccount } from 'viem';
import type pg from 'pg';

export type SignerPurpose = 'confirmStart' | 'cancelByProvisioner' | 'stopByProvisioner' | 'finalize' | 'releaseMany';

export interface SignerConfig {
  chainId: number;
  replaceAfterSeconds: number;
  maxPerMinute: number;
  finalConfirmations: number;
  gasLimit: bigint;
}

export type StepResult = { state: SignerTxState; next: 'done' | 'continue' | 'wait'; delayMs?: number };

const buf = (h: string) => Buffer.from(h.slice(2), 'hex');
const hx = (b: Buffer) => `0x${b.toString('hex')}` as Hex;

/** Creates (or returns the existing) intent for an action inside the caller's transaction and schedules processing. */
export async function createSignerIntent(c: Sql, signer: `0x${string}`, chainId: number, i: { purpose: SignerPurpose; orderId: string | null; idempotencyKey: string; to: `0x${string}`; data: Hex }): Promise<string> {
  const r = await c.query<{ id: string }>(
    `insert into equip.signer_intents (chain_id, signer, purpose, order_id, idempotency_key, "to", calldata) values ($1,$2,$3,$4,$5,$6,$7)
     on conflict (idempotency_key) do update set updated_at = equip.signer_intents.updated_at returning id`,
    [chainId, buf(signer), i.purpose, i.orderId, i.idempotencyKey, buf(i.to), buf(i.data)]);
  const id = r.rows[0]!.id;
  await enqueue(c, { queue: 'signer', dedupeKey: `signer:${id}`, payload: { intentId: id }, orderId: i.orderId, priority: 5 });
  return id;
}

interface IntentRow { id: string; status: SignerTxState; signer: Buffer; to: Buffer; calldata: Buffer; nonce: string | null; purpose: string; order_id: string | null; final_tx_hash: Buffer | null }
interface AttemptRow { tx_hash: Buffer; raw_tx: Buffer | null; max_fee_per_gas: string; broadcast_at: Date | null; outcome: string; created_at: Date }

export class SignerManager {
  constructor(
    private readonly pool: pg.Pool,
    private readonly transport: SignerTransport,
    private readonly reader: ChainReader,
    private readonly account: LocalAccount,
    private readonly cfg: SignerConfig,
    private readonly clock: Clock,
  ) {}

  get address(): `0x${string}` { return this.account.address.toLowerCase() as `0x${string}`; }

  private async load(id: string): Promise<{ intent: IntentRow; attempts: AttemptRow[] } | null> {
    return inTx(this.pool, 'app_worker', {}, async (c) => {
      const i = await c.query<IntentRow>(`select id, status, signer, "to", calldata, nonce, purpose, order_id, final_tx_hash from equip.signer_intents where id = $1`, [id]);
      if (!i.rows[0]) return null;
      const a = await c.query<AttemptRow>(`select tx_hash, raw_tx, max_fee_per_gas, broadcast_at, outcome, created_at from equip.signer_attempts where intent_id = $1 order by id`, [id]);
      return { intent: i.rows[0], attempts: a.rows };
    });
  }

  private async setState(c: Sql, id: string, from: SignerTxState, to: SignerTxState, extra: { nonce?: bigint; finalTxHash?: Hex; error?: string } = {}): Promise<boolean> {
    SM_SIGNERTX.assertTransition(from, to);
    const r = await c.query(
      `update equip.signer_intents set status = $3, nonce = coalesce($4, nonce), final_tx_hash = coalesce($5, final_tx_hash), last_error = coalesce($6, last_error), updated_at = now()
       where id = $1 and status = $2`,
      [id, from, to, extra.nonce?.toString() ?? null, extra.finalTxHash ? buf(extra.finalTxHash) : null, extra.error ?? null]);
    return (r.rowCount ?? 0) === 1;
  }

  /** Advances one intent by one step. Safe to call repeatedly and after crashes (idempotent). */
  async step(id: string): Promise<StepResult> {
    const loaded = await this.load(id);
    if (!loaded) return { state: 'Final', next: 'done' };
    const { intent, attempts } = loaded;
    if (hx(intent.signer).toLowerCase() !== this.address) throw new Error('Intent belongs to a different signer');
    switch (intent.status) {
      case 'Intent': return this.assignNonce(intent);
      case 'NonceAssigned': return this.sign(intent, attempts, 1n);
      case 'Signed': return this.broadcast(intent, attempts);
      case 'Broadcast':
      case 'Replacing':
        return this.track(intent, attempts);
      case 'Uncertain': return this.reconcileUncertain(intent, attempts);
      case 'Mined': return this.finalize(intent);
      default: return { state: intent.status, next: 'done' };
    }
  }

  private async assignNonce(intent: IntentRow): Promise<StepResult> {
    // RPC read happens before the transaction (no lock held during external calls).
    const pending = await this.transport.getTransactionCount(this.address, 'pending');
    const ok = await inTx(this.pool, 'app_worker', {}, async (c) => {
      await c.query(`insert into equip.signer_nonces (chain_id, signer, next_nonce) values ($1,$2,$3) on conflict do nothing`, [this.cfg.chainId, buf(this.address), pending]);
      const n = await c.query<{ next_nonce: string }>(`select next_nonce from equip.signer_nonces where chain_id = $1 and signer = $2 for update`, [this.cfg.chainId, buf(this.address)]);
      const persisted = BigInt(n.rows[0]!.next_nonce);
      const nonce = persisted > BigInt(pending) ? persisted : BigInt(pending);
      if (!(await this.setState(c, intent.id, 'Intent', 'NonceAssigned', { nonce }))) return false;
      await c.query(`update equip.signer_nonces set next_nonce = $3, updated_at = now() where chain_id = $1 and signer = $2`, [this.cfg.chainId, buf(this.address), (nonce + 1n).toString()]);
      return true;
    });
    return { state: ok ? 'NonceAssigned' : intent.status, next: 'continue' };
  }

  private async sign(intent: IntentRow, attempts: AttemptRow[], feeMultiplierBps: bigint): Promise<StepResult> {
    const recent = await inTx(this.pool, 'app_worker', {}, (c) => c.query<{ n: string }>(
      `select count(*)::text n from equip.signer_attempts a join equip.signer_intents i on i.id = a.intent_id where i.signer = $1 and a.created_at > now() - interval '1 minute'`, [buf(this.address)]));
    if (Number(recent.rows[0]!.n) >= this.cfg.maxPerMinute) return { state: intent.status, next: 'wait', delayMs: 10_000 };
    const fees = await this.transport.estimateFees();
    const last = attempts[attempts.length - 1];
    const prevFee = last ? BigInt(last.max_fee_per_gas) : 0n;
    let maxFee = fees.maxFeePerGas;
    if (feeMultiplierBps > 1n && prevFee > 0n) {
      const bumped = (prevFee * 125n) / 100n + 1n;
      if (bumped > maxFee) maxFee = bumped;
    }
    // Real RPC: estimate gas (Orbit chains include an L1 data component) with a 30 % buffer; falls back to
    // the configured limit when estimation is unavailable or the call would revert (the receipt records it).
    let gas = this.cfg.gasLimit;
    if (this.transport.estimateGas) {
      try {
        const est = await this.transport.estimateGas({ from: this.address, to: hx(intent.to), data: hx(intent.calldata) });
        gas = (est * 13n) / 10n + 20_000n;
      } catch {
        gas = this.cfg.gasLimit;
      }
    }
    const raw = await this.account.signTransaction({
      chainId: this.cfg.chainId, to: hx(intent.to), data: hx(intent.calldata), nonce: Number(intent.nonce), gas,
      maxFeePerGas: maxFee, maxPriorityFeePerGas: fees.maxPriorityFeePerGas > maxFee ? maxFee : fees.maxPriorityFeePerGas, type: 'eip1559', value: 0n,
    });
    const hash = keccak256(raw);
    const from: SignerTxState = intent.status;
    await inTx(this.pool, 'app_worker', {}, async (c) => {
      await c.query(`insert into equip.signer_attempts (intent_id, tx_hash, nonce, raw_tx, max_fee_per_gas, outcome) values ($1,$2,$3,$4,$5,'signed') on conflict (tx_hash) do nothing`,
        [intent.id, buf(hash), intent.nonce, buf(raw), maxFee.toString()]);
      if (from === 'NonceAssigned') await this.setState(c, intent.id, 'NonceAssigned', 'Signed');
    });
    return { state: from === 'NonceAssigned' ? 'Signed' : from, next: 'continue' };
  }

  private async broadcast(intent: IntentRow, attempts: AttemptRow[]): Promise<StepResult> {
    const att = attempts.filter((a) => a.raw_tx && !a.broadcast_at).pop();
    if (!att?.raw_tx) return this.markUncertain(intent, 'no signed attempt to broadcast');
    try {
      await this.transport.sendRawTransaction(hx(att.raw_tx));
    } catch (e) {
      return this.markUncertain(intent, e instanceof Error ? e.message : 'broadcast failed');
    }
    await inTx(this.pool, 'app_worker', {}, async (c) => {
      await c.query(`update equip.signer_attempts set broadcast_at = now(), outcome = 'broadcast' where tx_hash = $1`, [att.tx_hash]);
      if (intent.status === 'Signed') await this.setState(c, intent.id, 'Signed', 'Broadcast');
      else if (intent.status === 'Replacing') await this.setState(c, intent.id, 'Replacing', 'Broadcast');
      else if (intent.status === 'Uncertain') await this.setState(c, intent.id, 'Uncertain', 'Broadcast');
    });
    return { state: 'Broadcast', next: 'wait', delayMs: 1000 };
  }

  private async markUncertain(intent: IntentRow, reason: string): Promise<StepResult> {
    await inTx(this.pool, 'app_worker', {}, (c) => this.setState(c, intent.id, intent.status, 'Uncertain', { error: reason.slice(0, 300) }));
    return { state: 'Uncertain', next: 'wait', delayMs: 2000 };
  }

  private async track(intent: IntentRow, attempts: AttemptRow[]): Promise<StepResult> {
    if (intent.status === 'Replacing') {
      const unsent = attempts.find((a) => a.raw_tx && !a.broadcast_at);
      if (!unsent) return this.sign(intent, attempts, 125n);
      return this.broadcast(intent, attempts);
    }
    for (const a of attempts) {
      const rc = await this.transport.getTransactionReceipt(hx(a.tx_hash));
      if (!rc) continue;
      await inTx(this.pool, 'app_worker', {}, async (c) => {
        await c.query(`update equip.signer_attempts set outcome = $2 where tx_hash = $1`, [a.tx_hash, rc.status === 'success' ? 'mined' : 'reverted']);
        await c.query(`update equip.signer_attempts set outcome = 'replaced' where intent_id = $1 and tx_hash <> $2 and outcome in ('signed','broadcast')`, [intent.id, a.tx_hash]);
        if (rc.status === 'success') {
          await this.setState(c, intent.id, 'Broadcast', 'Mined', { finalTxHash: hx(a.tx_hash) });
        } else {
          await this.setState(c, intent.id, 'Broadcast', 'Reverted', { finalTxHash: hx(a.tx_hash), error: 'reverted' });
          await raiseAlert(c, { kind: 'signer_tx_reverted', severity: 'critical', dedupeKey: `signer-revert:${intent.id}`, details: { intentId: intent.id, purpose: intent.purpose, orderId: intent.order_id, txHash: hx(a.tx_hash) } });
        }
        await audit(c, { actorType: 'worker', actorId: `signer:${this.address}`, action: `signer.${rc.status}`, targetType: 'signer_intent', targetId: intent.id, after: { purpose: intent.purpose, orderId: intent.order_id, txHash: hx(a.tx_hash) } });
      });
      return { state: rc.status === 'success' ? 'Mined' : 'Reverted', next: rc.status === 'success' ? 'continue' : 'done' };
    }
    const lastBroadcast = attempts.filter((a) => a.broadcast_at).pop();
    const age = lastBroadcast?.broadcast_at ? (this.clock.now().getTime() - lastBroadcast.broadcast_at.getTime()) / 1000 : 0;
    // Confirmed nonce moved past ours without any of our hashes being mined → another tx consumed the nonce.
    const latest = await this.transport.getTransactionCount(this.address, 'latest');
    if (intent.nonce !== null && latest > Number(intent.nonce)) return this.markUncertain(intent, 'nonce consumed without a known receipt');
    if (age >= this.cfg.replaceAfterSeconds) {
      await inTx(this.pool, 'app_worker', {}, (c) => this.setState(c, intent.id, 'Broadcast', 'Replacing'));
      return { state: 'Replacing', next: 'continue' };
    }
    return { state: 'Broadcast', next: 'wait', delayMs: 2000 };
  }

  private async reconcileUncertain(intent: IntentRow, attempts: AttemptRow[]): Promise<StepResult> {
    for (const a of attempts) {
      const rc = await this.transport.getTransactionReceipt(hx(a.tx_hash));
      if (rc) {
        await inTx(this.pool, 'app_worker', {}, async (c) => {
          await c.query(`update equip.signer_attempts set outcome = $2 where tx_hash = $1`, [a.tx_hash, rc.status === 'success' ? 'mined' : 'reverted']);
          await this.setState(c, intent.id, 'Uncertain', rc.status === 'success' ? 'Mined' : 'Broadcast', rc.status === 'success' ? { finalTxHash: hx(a.tx_hash) } : {});
        });
        if (rc.status === 'success') return { state: 'Mined', next: 'continue' };
        return { state: 'Broadcast', next: 'continue' };
      }
    }
    const latest = await this.transport.getTransactionCount(this.address, 'latest');
    if (intent.nonce !== null && latest > Number(intent.nonce)) {
      // Our nonce was used by a transaction we cannot identify: never re-send the action blindly.
      await inTx(this.pool, 'app_worker', {}, async (c) => {
        await raiseAlert(c, { kind: 'signer_nonce_conflict', severity: 'critical', dedupeKey: `signer-nonce:${intent.id}`, details: { intentId: intent.id, nonce: intent.nonce, purpose: intent.purpose } });
      });
      return { state: 'Uncertain', next: 'done' };
    }
    // Not mined and nonce still free: rebroadcast the persisted raw transaction (same hash, same nonce).
    const known = attempts.filter((a) => a.raw_tx).pop();
    if (!known?.raw_tx) {
      // Crash between nonce assignment and signing persisted nothing to broadcast: sign once now.
      if (intent.nonce !== null && attempts.length === 0) {
        await inTx(this.pool, 'app_worker', {}, (c) => c.query(`update equip.signer_intents set status = 'NonceAssigned', updated_at = now() where id = $1 and status = 'Uncertain'`, [intent.id]));
        return { state: 'NonceAssigned', next: 'continue' };
      }
      return { state: 'Uncertain', next: 'wait', delayMs: 5000 };
    }
    try {
      await this.transport.sendRawTransaction(hx(known.raw_tx));
    } catch (e) {
      return { state: 'Uncertain', next: 'wait', delayMs: 5000 + (e instanceof Error && /nonce too low/.test(e.message) ? 0 : 1000) };
    }
    await inTx(this.pool, 'app_worker', {}, async (c) => {
      await c.query(`update equip.signer_attempts set broadcast_at = coalesce(broadcast_at, now()), outcome = 'broadcast' where tx_hash = $1`, [known.tx_hash]);
      await this.setState(c, intent.id, 'Uncertain', 'Broadcast');
    });
    return { state: 'Broadcast', next: 'wait', delayMs: 1000 };
  }

  private async finalize(intent: IntentRow): Promise<StepResult> {
    if (!intent.final_tx_hash) return { state: 'Mined', next: 'wait', delayMs: 2000 };
    const rc = await this.transport.getTransactionReceipt(hx(intent.final_tx_hash));
    if (!rc) {
      // Reorged out after mining: back to tracking (rebroadcast if needed).
      await inTx(this.pool, 'app_worker', {}, (c) => c.query(`update equip.signer_intents set status = 'Uncertain', last_error = 'mined transaction disappeared (reorg)', updated_at = now() where id = $1 and status = 'Mined'`, [intent.id]));
      return { state: 'Uncertain', next: 'continue' };
    }
    const head = await this.reader.getBlockNumber();
    if (head - rc.blockNumber >= BigInt(this.cfg.finalConfirmations)) {
      await inTx(this.pool, 'app_worker', {}, (c) => this.setState(c, intent.id, 'Mined', 'Final'));
      return { state: 'Final', next: 'done' };
    }
    return { state: 'Mined', next: 'wait', delayMs: 2000 };
  }

  /** Restart recovery: re-enqueue every non-terminal intent of this signer before new work. */
  async recoverOnBoot(): Promise<number> {
    return inTx(this.pool, 'app_worker', {}, async (c) => {
      const r = await c.query<{ id: string; order_id: string | null }>(`select id, order_id from equip.signer_intents where signer = $1 and status not in ('Final','Reverted')`, [buf(this.address)]);
      for (const row of r.rows) await enqueue(c, { queue: 'signer', dedupeKey: `signer:${row.id}`, payload: { intentId: row.id }, orderId: row.order_id, priority: 1 });
      return r.rows.length;
    });
  }
}
