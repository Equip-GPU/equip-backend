/**
 * Settlement of the Robinhood Chain TESTNET 46630 lifecycle orders (Phase 3.10/3.11 follow-up).
 *
 * Default (no flag): READ-ONLY status. Reads every order of the deployed escrow (registry
 * packages/chain/deployments/46630.json) and prints status, amounts, end time, the end of the dispute window
 * and what is releasable now. Nothing is signed or sent.
 *
 * `--execute`: sends ONE `releaseMany(orderIds)` transaction on testnet 46630 from the testnet provisioner hot
 * key (PROVISIONER_PRIVATE_KEY in the ignored root .env; `release*` is permissionless on-chain, the
 * provisioner is EQUIP's keeper). By default only orders whose dispute window has ended are included, so
 * each settles completely. Afterwards it re-reads the contract, checks released + refunded == amount and
 * fee == floor(released x feeBps / 1e4) (cumulative rounding, ADR-67), checks the treasury and payout
 * balance deltas, and writes docs/evidence/phase-3/testnet-settlement.json. Mock tokens only; testnet ETH
 * pays gas. Refuses any chain other than 46630.
 *
 * Usage: pnpm chain:testnet-settle [-- --execute --orders 1,2,4,5] [--rpc <url>]
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, createWalletClient, defineChain, http, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { gpuEscrowAbi, mockErc20Abi } from '../src/abi/index';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const execute = process.argv.includes('--execute');
// Phase 4: --execute settles only the explicitly approved order IDs (approval scope 2026-12-02: 1,2,4,5).
const approved = (arg('orders') ?? '').split(',').map((x) => x.trim()).filter(Boolean).map((x) => BigInt(x));
const CHAIN_ID = 46630;
const EXPLORER = 'https://explorer.testnet.chain.robinhood.com';
const STATUS = ['None', 'Pending', 'Active', 'Stopped', 'Completed', 'Cancelled', 'Disputed', 'Resolved'] as const;

try { process.loadEnvFile(resolve(root, '.env')); } catch { /* optional for read-only mode */ }
const rpc = arg('rpc') ?? 'https://rpc.testnet.chain.robinhood.com';
const chain = defineChain({ id: CHAIN_ID, name: 'Robinhood Chain Testnet', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
const client = createPublicClient({ chain, transport: http(rpc) });
if ((await client.getChainId()) !== CHAIN_ID) throw new Error('RPC is not Robinhood Chain testnet 46630');

const registry = JSON.parse(readFileSync(resolve(root, 'packages/chain/deployments/46630.json'), 'utf8')) as {
  contracts: { GpuEscrow: { address: Hex } }; tokens: { usdg: { address: Hex } }; treasury: Hex; mockAssets: boolean;
};
if (!registry.mockAssets) throw new Error('registry is not the mock-asset testnet deployment');
const escrow = registry.contracts.GpuEscrow.address;
const usdg = registry.tokens.usdg.address;

type Order = Awaited<ReturnType<typeof readOrder>>;
async function readOrder(id: bigint) {
  const o = await client.readContract({ address: escrow, abi: gpuEscrowAbi, functionName: 'getOrder', args: [id] });
  const releasable = o.status === 0 ? 0n : await client.readContract({ address: escrow, abi: gpuEscrowAbi, functionName: 'releasableOf', args: [id] });
  return { id, ...o, releasable };
}
async function readAll(): Promise<Order[]> {
  const out: Order[] = [];
  for (let id = 1n; id <= 500n; id++) {
    const o = await readOrder(id);
    if (o.status === 0) break;
    out.push(o);
  }
  return out;
}
const wib = (s: bigint) => new Date(Number(s) * 1000).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta', dateStyle: 'medium', timeStyle: 'short' });
const finalAt = (o: Order) => (o.endedAt > 0n ? o.endedAt + BigInt(o.disputeWindow) : 0n);
const feeOf = (released: bigint, bps: number) => (released * BigInt(bps)) / 10_000n;

const now = (await client.getBlock({ blockTag: 'latest' })).timestamp;
const before = await readAll();
process.stdout.write(`Escrow ${escrow} (testnet ${CHAIN_ID}), block time ${wib(now)} WIB\n\n`);
for (const o of before) {
  const open = o.amount - o.released - o.refunded;
  process.stdout.write(`#${o.id} ${STATUS[o.status]} amount ${o.amount} released ${o.released} refunded ${o.refunded} billed ${o.billed} open ${open}`
    + (o.endedAt > 0n ? ` | ended ${wib(o.endedAt)} WIB, dispute window ends ${wib(finalAt(o))} WIB` : '')
    + ` | releasable now ${o.releasable}${o.endedAt > 0n && now >= finalAt(o) ? ' (final)' : ''}\n`);
}

const due = before.filter((o) => o.releasable > 0n && o.endedAt > 0n && now >= finalAt(o));
const waiting = before.filter((o) => o.amount - o.released - o.refunded > 0n && !(o.endedAt > 0n && now >= finalAt(o)));
process.stdout.write(`\nReady to settle completely: ${due.map((o) => `#${o.id}`).join(', ') || 'none'}\n`);
if (waiting.length) process.stdout.write(`Still inside the dispute window: ${waiting.map((o) => `#${o.id} until ${wib(finalAt(o))} WIB`).join(', ')}\n`);

if (!execute) {
  process.stdout.write('\nREAD-ONLY: nothing was sent. Run with `-- --execute --orders <approved ids>` after approval to settle the ready orders.\n');
  process.exit(0);
}
if (approved.length === 0) throw new Error('--execute requires --orders <ids> (the approved scope, for example --orders 1,2,4,5)');
const outOfScope = due.filter((o) => !approved.includes(o.id));
if (outOfScope.length) process.stdout.write(`\nNot in the approved scope (left untouched; needs a fresh approval): ${outOfScope.map((o) => `#${o.id}`).join(', ')}\n`);
due.splice(0, due.length, ...due.filter((o) => approved.includes(o.id)));
if (due.length === 0) {
  process.stdout.write('\nNothing to settle: no approved order has finished its dispute window with a releasable balance.\n');
  process.exit(0);
}

const key = process.env.PROVISIONER_PRIVATE_KEY;
if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error('PROVISIONER_PRIVATE_KEY (testnet hot key) must be set in the ignored root .env; value not shown');
const wallet = createWalletClient({ account: privateKeyToAccount(key as Hex), chain, transport: http(rpc) });
const bal = (who: Hex) => client.readContract({ address: usdg, abi: mockErc20Abi, functionName: 'balanceOf', args: [who] });
const payees = [...new Set(due.map((o) => o.payout.toLowerCase() as Hex))];
const treasuryBefore = await bal(registry.treasury);
const payoutBefore = Object.fromEntries(await Promise.all(payees.map(async (p) => [p, await bal(p)] as const)));

const ids = due.map((o) => o.id);
await client.simulateContract({ account: wallet.account, address: escrow, abi: gpuEscrowAbi, functionName: 'releaseMany', args: [ids] });
const hash = await wallet.writeContract({ address: escrow, abi: gpuEscrowAbi, functionName: 'releaseMany', args: [ids] });
const receipt = await client.waitForTransactionReceipt({ hash });
if (receipt.status !== 'success') throw new Error(`releaseMany reverted: ${EXPLORER}/tx/${hash}`);
process.stdout.write(`\nreleaseMany(${ids.join(',')}) mined in block ${receipt.blockNumber}: ${EXPLORER}/tx/${hash}\n`);

const results = [];
let expectedFees = 0n;
const expectedNet: Record<string, bigint> = {};
for (const b of due) {
  const a = await readOrder(b.id);
  const gross = a.released - b.released;
  const fee = feeOf(a.released, a.feeBps) - feeOf(b.released, b.feeBps);
  expectedFees += fee;
  const p = a.payout.toLowerCase();
  expectedNet[p] = (expectedNet[p] ?? 0n) + gross - fee;
  const conserved = a.released + a.refunded === a.amount;
  results.push({ orderId: a.id, status: STATUS[a.status], amount: a.amount, billed: a.billed, refunded: a.refunded, releasedBefore: b.released, releasedAfter: a.released, gross, fee, providerNet: gross - fee, conserved, releasableAfter: a.releasable });
  process.stdout.write(`#${a.id}: released ${b.released} -> ${a.released} (fee ${fee}, provider ${gross - fee}); released + refunded == amount: ${conserved}\n`);
}
const treasuryDelta = (await bal(registry.treasury)) - treasuryBefore;
const payoutDeltas = Object.fromEntries(await Promise.all(payees.map(async (p) => [p, (await bal(p)) - payoutBefore[p]!] as const)));
const checks = {
  allConserved: results.every((r) => r.conserved),
  nothingReleasableAfter: results.every((r) => r.releasableAfter === 0n),
  treasuryDeltaEqualsFees: treasuryDelta === expectedFees,
  payoutDeltasEqualNet: payees.every((p) => payoutDeltas[p] === (expectedNet[p] ?? 0n)),
};
process.stdout.write(`treasury +${treasuryDelta} (expected ${expectedFees}); checks ${JSON.stringify(checks)}\n`);

const out = resolve(root, 'docs/evidence/phase-3/testnet-settlement.json');
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, `${JSON.stringify({
  generatedAt: new Date().toISOString(), chainId: CHAIN_ID, escrow, explorer: EXPLORER,
  environment: 'Robinhood Chain testnet 46630, mock USDG (no value), simulated GPU orders from docs/evidence/phase-3/testnet-lifecycle*.json',
  method: 'releaseMany from the testnet provisioner hot key after the on-chain dispute window ended (permissionless release, EQUIP keeper)',
  tx: { hash, url: `${EXPLORER}/tx/${hash}`, block: receipt.blockNumber, gasUsed: receipt.gasUsed, effectiveGasPrice: receipt.effectiveGasPrice },
  treasury: registry.treasury, treasuryDelta, expectedFees, payoutDeltas, checks, results,
}, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v), 2)}\n`);
process.stdout.write(`Evidence: ${out}\n`);
process.exit(Object.values(checks).every(Boolean) ? 0 : 1);
