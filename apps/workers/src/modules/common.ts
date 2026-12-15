/** Shared helpers for worker modules: order context loading, chain reads, managed references. */
import { escrowTagOf, type GpuProviderAdapter, type ManagedRef } from '@equip-gpu/providers';
import { inTx, type Sql } from '@equip-gpu/db';
import type { EscrowOrderView } from '@equip-gpu/chain';
import { createSignerIntent, type SignerPurpose } from './signer';
import { encodeFunctionData, type Hex } from 'viem';
import { gpuEscrowAbi } from '@equip-gpu/chain';
import type { WorkerDeps } from '../deps';

export interface OrderContext {
  id: string;
  /** Escrow that holds the order (lower-case hex); orders on a retired escrow keep their address (ADR-89). */
  escrowAddress: string;
  onchainOrderId: bigint;
  status: string;
  canonical: boolean;
  units: number;
  hours: number;
  amount: bigint;
  startedAt: Date | null;
  createdAtChain: Date;
  supplyModel: string | null;
  providerId: string | null;
  adapterId: string | null;
  offeringRef: string | null;
  providerCostPerHour: bigint | null;
  sshPublicKey: string | null;
  sshFingerprint: string | null;
  instance: { id: string; providerInstanceId: string | null; status: string; lastHealthyAt: Date | null; consecutiveFailures: number; runningAt: Date | null } | null;
}

export async function loadOrder(c: Sql, orderId: string): Promise<OrderContext | null> {
  const r = await c.query<{ id: string; escrow_address: Buffer; onchain_order_id: string; status: string; canonical: boolean; units: number; hours: number; amount: string; started_at: Date | null;
    created_at_chain: Date; supply_model: string | null; provider_id: string | null; adapter: string | null; offering: string | null; cost: string | null;
    public_key: string | null; fingerprint: string | null; inst_id: string | null; inst_pid: string | null; inst_status: string | null; last_healthy_at: Date | null; consecutive_failures: number | null; running_at: Date | null }>(
    `select o.id, o.escrow_address, o.onchain_order_id, o.status, o.canonical, o.units, o.hours, o.amount, o.started_at, o.created_at_chain, o.supply_model, o.provider_id,
            p.adapter, s.provider_offering_ref offering, s.provider_cost_per_hour cost, k.public_key, k.fingerprint,
            i.id inst_id, i.provider_instance_id inst_pid, i.status inst_status, i.last_healthy_at, i.consecutive_failures, i.running_at
     from equip.orders o
     left join equip.providers p on p.id = o.provider_id
     left join equip.skus s on s.id = o.sku_id
     left join equip.order_intents oi on oi.id = o.intent_id
     left join equip.user_ssh_keys k on k.id = oi.ssh_key_id
     left join equip.instances i on i.order_id = o.id
     where o.id = $1`, [orderId]);
  const x = r.rows[0];
  if (!x) return null;
  return {
    id: x.id, escrowAddress: `0x${x.escrow_address.toString('hex')}`, onchainOrderId: BigInt(x.onchain_order_id), status: x.status, canonical: x.canonical, units: x.units, hours: x.hours, amount: BigInt(x.amount),
    startedAt: x.started_at, createdAtChain: x.created_at_chain, supplyModel: x.supply_model, providerId: x.provider_id, adapterId: x.adapter, offeringRef: x.offering,
    providerCostPerHour: x.cost === null ? null : BigInt(x.cost), sshPublicKey: x.public_key, sshFingerprint: x.fingerprint,
    instance: x.inst_id ? { id: x.inst_id, providerInstanceId: x.inst_pid, status: x.inst_status ?? 'Requested', lastHealthyAt: x.last_healthy_at, consecutiveFailures: x.consecutive_failures ?? 0, runningAt: x.running_at } : null,
  };
}

export const readOrder = (deps: WorkerDeps, orderId: string) => inTx(deps.pool, 'app_worker', {}, (c) => loadOrder(c, orderId));

export function managedRefOf(deps: WorkerDeps, onchainOrderId: bigint): ManagedRef {
  return { env: deps.env.APP_ENV, chainId: deps.env.CHAIN_ID, escrowTag: escrowTagOf(deps.registry.contracts.GpuEscrow.address), onchainOrderId };
}

export function adapterFor(deps: WorkerDeps, o: OrderContext): GpuProviderAdapter {
  const a = o.adapterId ? deps.providers.get(o.adapterId) : undefined;
  if (!a) throw new Error(`No provider adapter configured for "${o.adapterId ?? 'unknown'}"`);
  return a;
}

/** Thrown when a job touches an order that lives on a retired escrow (ADR-89). */
export class RetiredEscrowOrderError extends Error {
  constructor(orderId: string, escrow: string) {
    super(`Order ${orderId} belongs to retired escrow ${escrow}; refusing to read or act on it through the current escrow`);
    this.name = 'RetiredEscrowOrderError';
  }
}

const isCurrentEscrow = (deps: WorkerDeps, escrow: string): boolean => escrow.toLowerCase() === deps.registry.contracts.GpuEscrow.address.toLowerCase();

/**
 * Authoritative order state read from the contract (never from the database mirror). The same on-chain id
 * exists on the retired and the current escrow, so an order from the retired escrow is refused instead of
 * being read from the wrong contract.
 */
export async function chainOrder(deps: WorkerDeps, o: OrderContext): Promise<EscrowOrderView | null> {
  if (!isCurrentEscrow(deps, o.escrowAddress)) throw new RetiredEscrowOrderError(o.id, o.escrowAddress);
  return deps.orders.readOrder(deps.registry.contracts.GpuEscrow.address, o.onchainOrderId);
}

/** Queues a provisioner transaction intent (signer manager) inside the caller's transaction. */
export async function queueSignerTx(c: Sql, deps: WorkerDeps, purpose: SignerPurpose, orderId: string | null, idempotencyKey: string, functionName: string, args: unknown[]): Promise<string | null> {
  if (!deps.signer) return null;
  if (orderId) {
    const e = await c.query<{ escrow_address: Buffer }>('select escrow_address from equip.orders where id = $1', [orderId]);
    const own = e.rows[0] ? `0x${e.rows[0].escrow_address.toString('hex')}` : null;
    if (own && !isCurrentEscrow(deps, own)) throw new RetiredEscrowOrderError(orderId, own);
  }
  const data = encodeFunctionData({ abi: gpuEscrowAbi, functionName, args } as never) as Hex;
  return createSignerIntent(c, deps.signer.address, deps.env.CHAIN_ID, { purpose, orderId, idempotencyKey: `${purpose}:${deps.env.CHAIN_ID}:${idempotencyKey}`, to: deps.registry.contracts.GpuEscrow.address, data });
}

export async function instanceEvent(c: Sql, instanceId: string | null, orderId: string, type: string, payload: Record<string, unknown> = {}): Promise<void> {
  await c.query(`insert into equip.instance_events (instance_id, order_id, type, payload) values ($1,$2,$3,$4)`, [instanceId, orderId, type, JSON.stringify(payload)]);
}

/** Compare-and-set instance status (SM-INSTANCE transitions are validated by callers). */
export async function setInstanceStatus(c: Sql, instanceId: string, from: string[], to: string, extra: Record<string, unknown> = {}): Promise<boolean> {
  const sets = ['status = $3', 'updated_at = now()', 'version = version + 1'];
  const vals: unknown[] = [instanceId, from, to];
  for (const [k, v] of Object.entries(extra)) { vals.push(v); sets.push(`${k} = $${vals.length}`); }
  const r = await c.query(`update equip.instances set ${sets.join(', ')} where id = $1 and status = any($2)`, vals);
  return (r.rowCount ?? 0) === 1;
}

export const nowSec = (d: Date) => BigInt(Math.floor(d.getTime() / 1000));
