/**
 * SimulatedChain: a deterministic in-memory chain used by Phase 2 tests and the local lifecycle demo
 * (no Anvil, no RPC, no broadcast to any network). It implements ChainReader, OrderStateReader and
 * SignerTransport against the generated GpuEscrow candidate-v1 ABI and mirrors its accounting rules
 * (cumulative fees, start timeout, bounded effectiveEnd, dispute window after expiry). Real EVM
 * behaviour is verified separately on Anvil (contracts/ and *.anvil.test.ts).
 *
 * Design: canonical state is a pure fold over the transactions in canonical blocks, so a reorg simply
 * drops blocks and replays. Logs are ABI-encoded exactly like a real node would return them, so the
 * indexer decodes them with the same code it will use against real RPC.
 *
 * Billing and timing parameters are explicit TEST FIXTURES, not approved production values.
 */
import {
  decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodePacked, getAbiItem, keccak256, parseTransaction,
  recoverTransactionAddress, toHex, type AbiEvent, type Hex, type TransactionSerializedEIP1559,
} from 'viem';
import {
  cumulativeFeeSplit, durationSeconds, orderAmount, projectSettlement, providerStopBilled, userStopBilled, type BillingMode, type OrderTerms,
} from '@equip-gpu/shared/billing';
import { ESCROW_STATUS, gpuEscrowAbi, type EscrowEventName } from './abi';
import { verifyPermit, type OrderPermitMessage, type PermitDomain } from './permit';
import { RangeTooLargeError, type BlockHeader, type ChainReader, type EscrowOrderView, type OrderStateReader, type RawLog } from './reader';
import type { SignerTransport, TxReceiptView, TxView } from './signer-transport';

type Status = (typeof ESCROW_STATUS)[number];

export interface SimulatedSku {
  pricePerUnitHour: bigint;
  providerId: Hex;
  payout: `0x${string}`;
  maxUnits: number;
  active: boolean;
}

export interface SimulatedChainOptions {
  chainId: number;
  escrow: `0x${string}`;
  treasury: `0x${string}`;
  /** Fixture values; proposals pending OQ-10/11/12. */
  feeBps: number;
  billingMode: BillingMode;
  startTimeoutSeconds: bigint;
  disputeWindowSeconds: bigint;
  releaseDelaySeconds: bigint;
  genesisTimestamp: bigint;
  /** Max getLogs block span before RangeTooLargeError (simulates provider limits). */
  maxLogRange?: number;
}

interface SimTx {
  hash: Hex;
  from: `0x${string}`;
  nonce: number;
  to: `0x${string}`;
  data: Hex;
  maxFeePerGas: bigint;
  signed: boolean;
}

interface SimBlock {
  number: bigint;
  hash: Hex;
  parentHash: Hex;
  timestamp: bigint;
  txs: SimTx[];
}

interface OrderState {
  orderId: bigint;
  buyer: `0x${string}`;
  skuId: Hex;
  providerId: Hex;
  units: number;
  hours: number;
  pricePerUnitHour: bigint;
  amount: bigint;
  feeBps: number;
  status: Status;
  createdAt: bigint;
  startedAt: bigint;
  endedAt: bigint;
  billed: bigint | null;
  released: bigint;
  refunded: bigint;
  payout: `0x${string}`;
}

interface Replay {
  orders: Map<bigint, OrderState>;
  usedNonces: Set<bigint>;
  accountNonces: Map<string, number>;
  logsByBlock: Map<bigint, RawLog[]>;
  receipts: Map<Hex, TxReceiptView>;
  includedTx: Map<Hex, { blockNumber: bigint; tx: SimTx }>;
}

class Revert extends Error {}

const lower = (a: string) => a.toLowerCase() as `0x${string}`;

export class SimulatedChain implements ChainReader, OrderStateReader, SignerTransport {
  private blocks: SimBlock[] = [];
  private mempool: SimTx[] = [];
  private fork = 0;
  private userTxCounter = 0;
  private replayCache: { head: Hex; replay: Replay } | null = null;
  private skus = new Map<string, SimulatedSku>();
  private permitSigners = new Set<string>();
  private provisioners = new Set<string>();
  private disputeResolvers = new Set<string>();
  private rpcFailures = 0;
  private blockGaps = 0;
  private now: bigint;
  /** Transactions the simulated mempool silently drops (never mined). */
  private dropped = new Set<string>();

  constructor(readonly options: SimulatedChainOptions) {
    this.now = options.genesisTimestamp;
    this.blocks.push({ number: 0n, hash: keccak256(toHex('equip-simulated-genesis')), parentHash: `0x${'00'.repeat(32)}`, timestamp: this.now, txs: [] });
  }

  // ------------------------------------------------------------------ configuration (test setup)
  setSku(skuId: Hex, sku: SimulatedSku): void { this.skus.set(skuId.toLowerCase(), sku); this.replayCache = null; }
  grantPermitSigner(addr: `0x${string}`): void { this.permitSigners.add(lower(addr)); this.replayCache = null; }
  grantProvisioner(addr: `0x${string}`): void { this.provisioners.add(lower(addr)); this.replayCache = null; }
  grantDisputeResolver(addr: `0x${string}`): void { this.disputeResolvers.add(lower(addr)); this.replayCache = null; }
  /** Makes the next `n` RPC-style calls fail (simulated outage). */
  failNextCalls(n: number): void { this.rpcFailures = n; }
  /** The next `n` getBlock calls return null, as the viem reader does on any RPC error or lagging node (M-F-20). */
  missingBlocks(n: number): void { this.blockGaps = n; }
  dropFromMempool(hash: Hex): void { this.dropped.add(hash); this.mempool = this.mempool.filter((t) => t.hash !== hash); }
  advanceTime(seconds: bigint | number): void { this.now += BigInt(seconds); }
  get timestamp(): bigint { return this.now; }
  get head(): BlockHeader { const b = this.tip(); return { number: b.number, hash: b.hash, parentHash: b.parentHash, timestamp: b.timestamp }; }
  pendingTransactions(): readonly SimTx[] { return this.mempool; }

  // ------------------------------------------------------------------ block production
  /** Mines one block with all valid pending transactions (by sender nonce order). */
  async mine(advanceSeconds: bigint | number = 1n): Promise<BlockHeader> {
    this.now += BigInt(advanceSeconds);
    const parent = this.tip();
    const txs = this.mempool.filter((t) => !this.dropped.has(t.hash));
    this.mempool = [];
    const number = parent.number + 1n;
    const hash = keccak256(encodePacked(['bytes32', 'uint256', 'uint256'], [parent.hash, number, BigInt(this.fork)]));
    this.blocks.push({ number, hash, parentHash: parent.hash, timestamp: this.now, txs });
    this.replayCache = null;
    const replay = await this.replay();
    // Transactions with a future nonce stay pending; invalid (stale nonce) ones are discarded.
    for (const t of txs) {
      if (!replay.includedTx.has(t.hash) && t.signed) {
        const next = replay.accountNonces.get(lower(t.from)) ?? 0;
        if (t.nonce > next) this.mempool.push(t);
      }
    }
    return this.head;
  }

  async mineBlocks(n: number, advanceSecondsEach: bigint | number = 1n): Promise<void> {
    for (let i = 0; i < n; i++) await this.mine(advanceSecondsEach);
  }

  /**
   * Reorganizes the last `depth` blocks. Transactions from the orphaned blocks return to the mempool
   * unless listed in `exclude` (simulating a transaction that is not re-included). New blocks are not
   * mined automatically; call `mine()` to produce the competing chain.
   */
  reorg(depth: number, exclude: Hex[] = []): SimTx[] {
    if (depth <= 0 || depth >= this.blocks.length) throw new Error('Invalid reorg depth');
    const removed = this.blocks.splice(this.blocks.length - depth, depth);
    this.fork += 1;
    const txs = removed.flatMap((b) => b.txs).filter((t) => !exclude.includes(t.hash));
    this.mempool = [...txs, ...this.mempool];
    this.replayCache = null;
    return txs;
  }

  // ------------------------------------------------------------------ user transactions (buyer EOA simulation)
  /** Queues a buyer call (the buyer's wallet is simulated; no signature is produced). */
  submitUserCall(from: `0x${string}`, data: Hex): Hex {
    this.userTxCounter += 1;
    const hash = keccak256(encodePacked(['address', 'uint256', 'string'], [from, BigInt(this.userTxCounter), 'user']));
    this.mempool.push({ hash, from: lower(from), nonce: -1, to: this.options.escrow, data, maxFeePerGas: 0n, signed: false });
    return hash;
  }

  // ------------------------------------------------------------------ ChainReader
  async getChainId(): Promise<number> { this.maybeFail(); return this.options.chainId; }
  async getBlockNumber(): Promise<bigint> { this.maybeFail(); return this.tip().number; }
  async getBlock(number: bigint): Promise<BlockHeader | null> {
    this.maybeFail();
    if (this.blockGaps > 0) { this.blockGaps -= 1; return null; }
    const b = this.blocks[Number(number)];
    return b ? { number: b.number, hash: b.hash, parentHash: b.parentHash, timestamp: b.timestamp } : null;
  }
  async getLogs({ fromBlock, toBlock, addresses }: { fromBlock: bigint; toBlock: bigint; addresses: `0x${string}`[] }): Promise<RawLog[]> {
    this.maybeFail();
    if (this.options.maxLogRange !== undefined && toBlock - fromBlock + 1n > BigInt(this.options.maxLogRange)) throw new RangeTooLargeError();
    const r = await this.replay();
    const want = new Set(addresses.map(lower));
    const out: RawLog[] = [];
    for (let n = fromBlock; n <= toBlock && n <= this.tip().number; n++) {
      for (const l of r.logsByBlock.get(n) ?? []) if (want.has(lower(l.address))) out.push(l);
    }
    return out;
  }

  // ------------------------------------------------------------------ OrderStateReader
  async readOrder(escrow: `0x${string}`, orderId: bigint): Promise<EscrowOrderView | null> {
    this.maybeFail();
    if (lower(escrow) !== lower(this.options.escrow)) return null;
    const o = (await this.replay()).orders.get(orderId);
    if (!o) return null;
    return {
      orderId: o.orderId, buyer: o.buyer, skuId: o.skuId, status: o.status, units: o.units, hours: o.hours, amount: o.amount,
      createdAt: o.createdAt, startedAt: o.startedAt, endedAt: o.endedAt, released: o.released, refunded: o.refunded,
    };
  }
  async latestTimestamp(): Promise<bigint> { this.maybeFail(); return this.tip().timestamp; }

  // ------------------------------------------------------------------ SignerTransport
  async getTransactionCount(address: `0x${string}`, tag: 'pending' | 'latest'): Promise<number> {
    this.maybeFail();
    const r = await this.replay();
    let n = r.accountNonces.get(lower(address)) ?? 0;
    if (tag === 'pending') {
      const pendingNonces = new Set(this.mempool.filter((t) => t.signed && lower(t.from) === lower(address)).map((t) => t.nonce));
      while (pendingNonces.has(n)) n++;
    }
    return n;
  }
  async sendRawTransaction(raw: Hex): Promise<Hex> {
    this.maybeFail();
    const parsed = parseTransaction(raw as TransactionSerializedEIP1559);
    if (parsed.chainId !== this.options.chainId) throw new Error('Chain ID mismatch in signed transaction');
    const from = lower(await recoverTransactionAddress({ serializedTransaction: raw as TransactionSerializedEIP1559 }));
    const hash = keccak256(raw);
    const nonce = parsed.nonce ?? 0;
    const confirmed = (await this.replay()).accountNonces.get(from) ?? 0;
    if (nonce < confirmed) throw new Error('nonce too low');
    const existing = this.mempool.find((t) => t.signed && lower(t.from) === from && t.nonce === nonce);
    const maxFee = parsed.maxFeePerGas ?? 0n;
    if (existing) {
      if (existing.hash === hash) return hash;
      if (maxFee * 10n < existing.maxFeePerGas * 11n) throw new Error('replacement transaction underpriced');
      this.mempool = this.mempool.filter((t) => t !== existing);
    }
    this.mempool.push({ hash, from, nonce, to: lower(parsed.to ?? '0x'), data: parsed.data ?? '0x', maxFeePerGas: maxFee, signed: true });
    this.dropped.delete(hash);
    return hash;
  }
  async getTransactionReceipt(hash: Hex): Promise<TxReceiptView | null> {
    this.maybeFail();
    return (await this.replay()).receipts.get(hash) ?? null;
  }
  async getTransaction(hash: Hex): Promise<TxView | null> {
    this.maybeFail();
    const r = await this.replay();
    const inc = r.includedTx.get(hash);
    if (inc) return { hash, nonce: inc.tx.nonce, from: inc.tx.from, blockNumber: inc.blockNumber };
    const p = this.mempool.find((t) => t.hash === hash);
    return p ? { hash, nonce: p.nonce, from: p.from, blockNumber: null } : null;
  }
  async estimateFees() { this.maybeFail(); return { maxFeePerGas: 100_000_000n, maxPriorityFeePerGas: 1_000_000n }; }

  // ------------------------------------------------------------------ internals
  private tip(): SimBlock { return this.blocks[this.blocks.length - 1] as SimBlock; }

  private maybeFail(): void {
    if (this.rpcFailures > 0) {
      this.rpcFailures -= 1;
      throw new Error('Simulated RPC outage');
    }
  }

  private async replay(): Promise<Replay> {
    const head = this.tip().hash;
    if (this.replayCache?.head === head) return this.replayCache.replay;
    const r: Replay = { orders: new Map(), usedNonces: new Set(), accountNonces: new Map(), logsByBlock: new Map(), receipts: new Map(), includedTx: new Map() };
    for (const block of this.blocks) {
      const logs: RawLog[] = [];
      for (const tx of [...block.txs].sort((a, b) => (a.signed && b.signed && a.from === b.from ? a.nonce - b.nonce : 0))) {
        if (tx.signed) {
          const expected = r.accountNonces.get(tx.from) ?? 0;
          if (tx.nonce !== expected) continue; // not includable (gap or stale nonce)
          r.accountNonces.set(tx.from, expected + 1);
        }
        const emitted: RawLog[] = [];
        let status: 'success' | 'reverted' = 'success';
        const snapshot = new Map([...r.orders].map(([k, v]) => [k, { ...v }]));
        const nonceSnapshot = new Set(r.usedNonces);
        try {
          await this.apply(r, block, tx, (name, args) => emitted.push(this.encodeLog(name, args, block, tx, logs.length + emitted.length)));
        } catch (e) {
          if (!(e instanceof Revert)) throw e;
          status = 'reverted';
          r.orders = snapshot;
          r.usedNonces = nonceSnapshot;
          emitted.length = 0;
        }
        logs.push(...emitted);
        r.receipts.set(tx.hash, { status, blockNumber: block.number, blockHash: block.hash });
        r.includedTx.set(tx.hash, { blockNumber: block.number, tx });
      }
      r.logsByBlock.set(block.number, logs);
    }
    this.replayCache = { head, replay: r };
    return r;
  }

  private releaseOne(ord: OrderState, ts: bigint, emit: (name: EscrowEventName, args: Record<string, unknown>) => void): void {
    const o2 = this.options;
    const p = projectSettlement(this.terms(ord), o2.billingMode, {
      status: ord.status as never, startedAt: ord.startedAt || null, endedAt: ord.endedAt || null, billed: ord.billed, released: ord.released, refunded: ord.refunded,
    }, ts, { releaseDelaySeconds: o2.releaseDelaySeconds, disputeWindowSeconds: o2.disputeWindowSeconds });
    if (p.releasable > 0n) this.payRelease(ord, p.releasable, emit);
  }

  private payRelease(ord: OrderState, gross: bigint, emit: (name: EscrowEventName, args: Record<string, unknown>) => void): void {
    const { fee, providerNet } = cumulativeFeeSplit(ord.released, gross, ord.feeBps);
    ord.released += gross;
    const duration = durationSeconds(this.terms(ord));
    const unit = this.options.billingMode === 'hourly' ? 3600n : 60n;
    const periodsPaid = Number((ord.released * duration) / ord.amount / unit);
    emit('Released', { orderId: ord.orderId, gross, providerNet, fee, periodsPaid });
  }

  private encodeLog(name: EscrowEventName, args: Record<string, unknown>, block: SimBlock, tx: SimTx, logIndex: number): RawLog {
    const item = getAbiItem({ abi: gpuEscrowAbi, name }) as AbiEvent;
    const topics = encodeEventTopics({ abi: gpuEscrowAbi, eventName: name, args } as never) as Hex[];
    const nonIndexed = item.inputs.filter((i) => !i.indexed);
    const data = encodeAbiParameters(nonIndexed, nonIndexed.map((i) => args[i.name as string]) as never);
    return { address: this.options.escrow, blockNumber: block.number, blockHash: block.hash, transactionHash: tx.hash, logIndex, topics, data };
  }

  private terms(o: OrderState): OrderTerms {
    return { pricePerUnitHour: o.pricePerUnitHour, units: o.units, hours: o.hours, feeBps: o.feeBps };
  }

  private async apply(r: Replay, block: SimBlock, tx: SimTx, emit: (name: EscrowEventName, args: Record<string, unknown>) => void): Promise<void> {
    if (lower(tx.to) !== lower(this.options.escrow)) throw new Revert('unknown target');
    let call: { functionName: string; args: readonly unknown[] };
    try {
      call = decodeFunctionData({ abi: gpuEscrowAbi, data: tx.data }) as { functionName: string; args: readonly unknown[] };
    } catch {
      throw new Revert('bad calldata');
    }
    const ts = block.timestamp;
    const o = (id: unknown): OrderState => {
      const ord = r.orders.get(id as bigint);
      if (!ord) throw new Revert('unknown order');
      return ord;
    };
    const isProvisioner = this.provisioners.has(tx.from);
    const o2 = this.options;
    switch (call.functionName) {
      case 'createOrder': {
        const [skuId, units, hours, maxPrice, permit, sig] = call.args as [Hex, number, number, bigint, OrderPermitMessage, Hex];
        const sku = this.skus.get(skuId.toLowerCase());
        if (!sku || !sku.active) throw new Revert('sku inactive');
        if (units < 1 || units > sku.maxUnits) throw new Revert('units');
        if (sku.pricePerUnitHour > maxPrice) throw new Revert('price above max');
        if (r.usedNonces.has(permit.nonce)) throw new Revert('permit nonce used');
        const domain: PermitDomain = { name: 'EQUIP GpuEscrow', version: '1', chainId: o2.chainId, verifyingContract: o2.escrow };
        let ok = false;
        for (const signer of this.permitSigners) {
          const v = await verifyPermit({ domain, message: permit, signature: sig, expected: {
            chainId: o2.chainId, verifyingContract: o2.escrow, signer: signer as `0x${string}`, nowSeconds: ts,
            call: { buyer: tx.from, skuId, units, durationSeconds: hours * 3600, maxPrice, paymentPath: 0, tokenIn: '0x0000000000000000000000000000000000000000' },
          } });
          if (v.ok) { ok = true; break; }
        }
        if (!ok) throw new Revert('invalid permit');
        r.usedNonces.add(permit.nonce);
        const orderId = BigInt(r.orders.size + 1);
        const terms: OrderTerms = { pricePerUnitHour: sku.pricePerUnitHour, units, hours, feeBps: o2.feeBps };
        const amount = orderAmount(terms);
        r.orders.set(orderId, { orderId, buyer: tx.from, skuId, providerId: sku.providerId, units, hours, pricePerUnitHour: sku.pricePerUnitHour, amount, feeBps: o2.feeBps, status: 'Pending', createdAt: ts, startedAt: 0n, endedAt: 0n, billed: null, released: 0n, refunded: 0n, payout: sku.payout });
        emit('OrderCreated', { orderId, buyer: tx.from, skuId, providerId: sku.providerId, units, hours_: hours, pricePerUnitHour: sku.pricePerUnitHour, amount, feeBps: o2.feeBps, source: 0, accessKeyCommitment: permit.accessKeyCommitment, permitNonce: permit.nonce, payout: sku.payout, treasury: o2.treasury });
        return;
      }
      case 'confirmStart': {
        const ord = o(call.args[0]);
        if (!isProvisioner) throw new Revert('not provisioner');
        if (ord.status !== 'Pending') throw new Revert('not pending');
        if (ts >= ord.createdAt + o2.startTimeoutSeconds) throw new Revert('start timeout elapsed');
        ord.status = 'Active'; ord.startedAt = ts;
        emit('OrderStarted', { orderId: ord.orderId, startedAt: ts });
        return;
      }
      case 'stop': {
        const ord = o(call.args[0]);
        if (tx.from !== ord.buyer) throw new Revert('not buyer');
        if (ord.status !== 'Active') throw new Revert('not active');
        if (ts >= ord.startedAt + durationSeconds(this.terms(ord))) throw new Revert('order expired');
        const billedRaw = userStopBilled(this.terms(ord), o2.billingMode, ord.startedAt, ts);
        const billed = billedRaw > ord.released ? billedRaw : ord.released;
        const refund = ord.amount - billed;
        const unit = o2.billingMode === 'hourly' ? 3600n : 60n;
        const elapsed = ts - ord.startedAt;
        const units = elapsed === 0n ? 1n : (elapsed + unit - 1n) / unit;
        const billable = units * unit > durationSeconds(this.terms(ord)) ? durationSeconds(this.terms(ord)) : units * unit;
        ord.status = 'Stopped'; ord.endedAt = ts; ord.billed = billed; ord.refunded += refund;
        emit('OrderStopped', { orderId: ord.orderId, reason: 0, effectiveEnd: ord.startedAt + billable, billed, refund, toCredit: false });
        return;
      }
      case 'stopByProvisioner': {
        const [id, reason, effectiveEnd] = call.args as [bigint, number, bigint];
        const ord = o(id);
        if (!isProvisioner) throw new Revert('not provisioner');
        if (ord.status !== 'Active') throw new Revert('not active');
        let billed: bigint;
        try { billed = providerStopBilled(this.terms(ord), o2.billingMode, ord.startedAt, effectiveEnd, ts); } catch { throw new Revert('effectiveEnd bounds'); }
        if (reason !== 1 && reason !== 2) throw new Revert('invalid reason');
        const refund = ord.amount - (billed > ord.released ? billed : ord.released) - ord.refunded;
        ord.status = 'Stopped'; ord.endedAt = ts; ord.billed = billed > ord.released ? billed : ord.released; ord.refunded += refund;
        emit('OrderStopped', { orderId: ord.orderId, reason, effectiveEnd, billed: ord.billed, refund, toCredit: false });
        return;
      }
      case 'finalize': {
        const ord = o(call.args[0]);
        if (ord.status === 'Active') {
          const end = ord.startedAt + BigInt(ord.hours) * 3600n;
          if (ts < end) throw new Revert('not expired');
          ord.status = 'Completed'; ord.endedAt = end; ord.billed = ord.amount;
          emit('OrderCompleted', { orderId: ord.orderId });
        } else if (ord.status !== 'Stopped' && ord.status !== 'Completed') {
          throw new Revert('bad status');
        }
        this.releaseOne(ord, ts, emit);
        return;
      }
      case 'cancelUnstarted': {
        const ord = o(call.args[0]);
        if (tx.from !== ord.buyer) throw new Revert('not buyer');
        if (ord.status !== 'Pending' || ts < ord.createdAt + o2.startTimeoutSeconds) throw new Revert('not cancellable');
        ord.status = 'Cancelled'; ord.refunded = ord.amount;
        emit('OrderCancelled', { orderId: ord.orderId, refund: ord.amount, byProvisioner: false });
        return;
      }
      case 'cancelByProvisioner': {
        const ord = o(call.args[0]);
        if (!isProvisioner) throw new Revert('not provisioner');
        if (ord.status !== 'Pending') throw new Revert('not pending');
        ord.status = 'Cancelled'; ord.refunded = ord.amount;
        emit('OrderCancelled', { orderId: ord.orderId, refund: ord.amount, byProvisioner: true });
        return;
      }
      case 'release':
      case 'releaseMany': {
        const ids = call.functionName === 'release' ? [call.args[0] as bigint] : (call.args[0] as readonly bigint[]);
        for (const id of ids) this.releaseOne(o(id), ts, emit);
        return;
      }
      case 'openDispute': {
        const ord = o(call.args[0]);
        if (tx.from !== ord.buyer) throw new Revert('not buyer');
        let deadline: bigint;
        if (ord.status === 'Active') deadline = ord.startedAt + durationSeconds(this.terms(ord)) + o2.disputeWindowSeconds;
        else if (ord.status === 'Stopped' || ord.status === 'Completed') deadline = ord.endedAt + o2.disputeWindowSeconds;
        else throw new Revert('bad status');
        if (ts >= deadline) throw new Revert('dispute window');
        if (ord.amount - ord.released - ord.refunded === 0n) throw new Revert('nothing owed');
        ord.status = 'Disputed';
        emit('DisputeOpened', { orderId: ord.orderId, openedAt: ts });
        return;
      }
      case 'resolveDispute': {
        const [id, refundToBuyer] = call.args as [bigint, bigint];
        const ord = o(id);
        if (!this.disputeResolvers.has(tx.from)) throw new Revert('not resolver');
        if (ord.status !== 'Disputed') throw new Revert('bad status');
        const unreleased = ord.amount - ord.released - ord.refunded;
        if (refundToBuyer > unreleased) throw new Revert('refund above unreleased');
        const toProvider = unreleased - refundToBuyer;
        ord.status = 'Resolved';
        if (ord.endedAt === 0n) ord.endedAt = ts;
        ord.billed = ord.released + toProvider;
        ord.refunded += refundToBuyer;
        emit('DisputeResolved', { orderId: ord.orderId, refundToBuyer, toProvider });
        if (toProvider > 0n) this.payRelease(ord, toProvider, emit);
        return;
      }
      default:
        throw new Revert('unsupported');
    }
  }
}
