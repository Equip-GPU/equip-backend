/**
 * viem-backed chain clients for CHAIN_MODE=rpc (Phase 3.9): local Anvil (31337) and Robinhood Chain
 * testnet (46630). Production mainnet use stays behind the release gates (ARCHITECTURE.md §18).
 *
 * - `createRpcClient` builds a public client with an optional fallback transport and bounded retries.
 * - `viemOrderStateReader` reads authoritative order state from GpuEscrow.getOrder (never the DB).
 * - `viemSignerTransport` broadcasts already-signed raw transactions and normalises node errors to the
 *   messages the signer manager relies on ("nonce too low", "already known", "replacement underpriced").
 * - `assertContractsLive` fails closed on wrong chain, missing code or ABI/interface mismatch.
 */
import {
  createPublicClient, defineChain, fallback, http, keccak256, type Chain, type Hex, type PublicClient,
} from 'viem';
import { anvil, robinhood, robinhoodTestnet } from 'viem/chains';
import { ABI_VERSION, ESCROW_STATUS, gpuEscrowAbi, payRouterAbi } from './abi';
import type { ContractRegistry } from './registry';
import type { EscrowOrderView, OrderStateReader } from './reader';
import type { SignerTransport, TxReceiptView, TxView } from './signer-transport';

/** Chains the backend may talk to in rpc mode. Mainnet is listed for read-only verification only. */
export function chainDefinition(chainId: number, rpcUrl?: string): Chain {
  if (chainId === anvil.id) return anvil;
  if (chainId === robinhoodTestnet.id) return robinhoodTestnet;
  if (chainId === robinhood.id) return robinhood;
  return defineChain({ id: chainId, name: `chain-${chainId}`, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: rpcUrl ? [rpcUrl] : [] } } });
}

export function createRpcClient(opts: { chainId: number; rpcUrl: string; fallbackRpcUrl?: string; timeoutMs?: number; pollingIntervalMs?: number }): PublicClient {
  const t = (url: string) => http(url, { timeout: opts.timeoutMs ?? 15_000, retryCount: 2, retryDelay: 250, batch: false });
  const transport = opts.fallbackRpcUrl ? fallback([t(opts.rpcUrl), t(opts.fallbackRpcUrl)], { rank: false }) : t(opts.rpcUrl);
  return createPublicClient({ chain: chainDefinition(opts.chainId, opts.rpcUrl), transport, pollingInterval: opts.pollingIntervalMs ?? 1000 }) as PublicClient;
}

/** Reads GpuEscrow order state and the latest block timestamp. */
export function viemOrderStateReader(client: PublicClient): OrderStateReader {
  return {
    async readOrder(escrow, orderId) {
      const o = await client.readContract({ address: escrow, abi: gpuEscrowAbi, functionName: 'getOrder', args: [orderId] });
      const status = ESCROW_STATUS[o.status] ?? 'None';
      if (status === 'None') return null;
      const view: EscrowOrderView = {
        orderId, buyer: o.buyer.toLowerCase() as `0x${string}`, skuId: o.skuId, status, units: o.units, hours: o.hours_, amount: o.amount,
        createdAt: o.createdAt, startedAt: o.startedAt, endedAt: o.endedAt, released: o.released, refunded: o.refunded,
        billed: o.billed, effectiveEnd: o.effectiveEnd, payout: o.payout.toLowerCase() as `0x${string}`, treasury: o.treasury.toLowerCase() as `0x${string}`,
        feeBps: o.feeBps, permitNonce: o.permitNonce, accessKeyCommitment: o.accessKeyCommitment, source: o.source,
      };
      return view;
    },
    async latestTimestamp() {
      const b = await client.getBlock({ blockTag: 'latest' });
      return b.timestamp;
    },
  };
}

const NONCE_TOO_LOW = /nonce too low|nonce has already been used|NONCE_EXPIRED|invalid nonce/i;
const ALREADY_KNOWN = /already known|known transaction|already imported|ALREADY_EXISTS/i;
const UNDERPRICED = /replacement transaction underpriced|replacement fee too low|underpriced/i;

function errorText(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  const parts = [e.message];
  let cause: unknown = (e as { cause?: unknown }).cause;
  for (let i = 0; i < 5 && cause instanceof Error; i++) {
    parts.push(cause.message);
    cause = (cause as { cause?: unknown }).cause;
  }
  return parts.join(' | ');
}

/** Raw-transaction transport for the signer manager. Never signs; never logs raw transactions. */
export function viemSignerTransport(client: PublicClient): SignerTransport {
  return {
    getChainId: () => client.getChainId(),
    getTransactionCount: (address, tag) => client.getTransactionCount({ address, blockTag: tag }),
    async sendRawTransaction(raw: Hex) {
      try {
        return await client.sendRawTransaction({ serializedTransaction: raw });
      } catch (e) {
        const text = errorText(e);
        // Re-sending an identical transaction is idempotent: report the deterministic hash.
        if (ALREADY_KNOWN.test(text)) return keccak256(raw);
        if (NONCE_TOO_LOW.test(text)) throw new Error('nonce too low');
        if (UNDERPRICED.test(text)) throw new Error('replacement underpriced');
        throw new Error(`broadcast failed: ${text.slice(0, 200)}`);
      }
    },
    async getTransactionReceipt(hash): Promise<TxReceiptView | null> {
      try {
        const r = await client.getTransactionReceipt({ hash });
        return { status: r.status, blockNumber: r.blockNumber, blockHash: r.blockHash };
      } catch (e) {
        if (/could not be found|not found/i.test(errorText(e))) return null;
        throw e;
      }
    },
    async getTransaction(hash): Promise<TxView | null> {
      try {
        const t = await client.getTransaction({ hash });
        return { hash: t.hash, nonce: t.nonce, from: t.from.toLowerCase() as `0x${string}`, blockNumber: t.blockNumber };
      } catch (e) {
        if (/could not be found|not found/i.test(errorText(e))) return null;
        throw e;
      }
    },
    async estimateFees() {
      const f = await client.estimateFeesPerGas();
      return { maxFeePerGas: f.maxFeePerGas, maxPriorityFeePerGas: f.maxPriorityFeePerGas };
    },
    async estimateGas({ from, to, data }) {
      return client.estimateGas({ account: from, to, data });
    },
  };
}

/** Verifies chain ID, deployed code and interface version for every registry contract. Fails closed. */
export async function assertContractsLive(client: PublicClient, registry: ContractRegistry, expectedChainId: number): Promise<void> {
  const chainId = await client.getChainId();
  if (chainId !== expectedChainId) throw new Error(`RPC chain ${chainId} does not match configured chain ${expectedChainId}`);
  if (registry.chainId !== expectedChainId) throw new Error(`Registry chain ${registry.chainId} does not match configured chain ${expectedChainId}`);
  for (const [name, entry] of Object.entries(registry.contracts)) {
    const code = await client.getCode({ address: entry.address });
    if (!code || code === '0x') throw new Error(`No contract code for ${name} at the registry address`);
    if (entry.abiVersion !== ABI_VERSION) throw new Error(`${name} registry ABI ${entry.abiVersion} does not match generated ABI ${ABI_VERSION}`);
  }
  const escrow = registry.contracts.GpuEscrow.address;
  const [version, usdg] = await Promise.all([
    client.readContract({ address: escrow, abi: gpuEscrowAbi, functionName: 'INTERFACE_VERSION' }),
    client.readContract({ address: escrow, abi: gpuEscrowAbi, functionName: 'usdg' }),
  ]);
  if (version !== ABI_VERSION) throw new Error(`GpuEscrow reports interface ${version}, expected ${ABI_VERSION}`);
  if (usdg.toLowerCase() !== registry.tokens.usdg.address) throw new Error('GpuEscrow USDG does not match the registry');
  const routerEscrow = await client.readContract({ address: registry.contracts.PayRouter.address, abi: payRouterAbi, functionName: 'escrow' });
  if (routerEscrow.toLowerCase() !== escrow) throw new Error('PayRouter escrow does not match the registry');
}
