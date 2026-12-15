/**
 * Safe + TimelockController operator CLI (Phase 4 gap G7, P4-08, ADR-81). Read-only and offline steps
 * only: it never holds a key and never sends a transaction.
 *
 * 1. propose: build the Safe transaction for a timelock schedule/execute/cancel (or a direct Safe call)
 *    and write a proposal JSON with the human-readable decoding and the timelock operation id.
 *      governance.mts propose --kind schedule --safe 0x.. --timelock 0x.. --target 0x.. --data 0x.. \
 *        --delay 172800 --salt <bytes32> [--predecessor <bytes32>] --out proposal.json
 *      governance.mts propose --kind execute|cancel ... | --kind direct --to 0x.. --data 0x..
 *      governance.mts propose --kind schedule-batch|execute-batch|cancel-batch --calls calls.json ... (calls: [{target, data}])
 * 2. hash: read the Safe nonce, owners and threshold from chain, compute safeTxHash locally and
 *    cross-check it with the Safe's own getTransactionHash.
 *      governance.mts hash --rpc <url> --proposal proposal.json
 *    Each owner then signs on their own device: cast wallet sign --no-hash <safeTxHash> --account <owner>
 * 3. verify: check the collected signatures (owners only, unique, recover, threshold) and pack them.
 *      governance.mts verify --rpc <url> --proposal proposal.json --sigs sigs.json   (sigs: [{signer, signature}])
 * 4. simulate: eth_call execTransaction from the executor; prints the exact cast send command for the
 *    human executor. Timelock execute calls are also checked for readiness (delay elapsed).
 *      governance.mts simulate --rpc <url> --proposal proposal.json --sigs sigs.json --from 0x..
 * RPC URLs and signatures are never printed in full beyond what the operator needs.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { createPublicClient, getAddress, http, parseAbi, type Address, type Hex } from 'viem';
import { timelockControllerAbi } from '../src/abi/index.ts';
import {
  describeCall, encodeTimelockCancel, encodeTimelockExecute, encodeTimelockExecuteBatch, encodeTimelockSchedule,
  encodeTimelockScheduleBatch, packSafeSignatures, safeTx, safeTxHash, timelockBatchOperationId, timelockOperationId, ZERO_BYTES32,
  type OwnerSignature, type SafeTx,
} from '../src/governance.ts';

const safeAbi = parseAbi([
  'function nonce() view returns (uint256)',
  'function getOwners() view returns (address[])',
  'function getThreshold() view returns (uint256)',
  'function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 _nonce) view returns (bytes32)',
  'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool)',
]);

const cmd = process.argv[2];
const arg = (n: string) => {
  const i = process.argv.indexOf(`--${n}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const need = (n: string): string => {
  const v = arg(n);
  if (!v) throw new Error(`--${n} is required`);
  return v;
};
const bytes32 = (v: string | undefined, d: Hex = ZERO_BYTES32): Hex => {
  const x = (v ?? d) as Hex;
  if (!/^0x[0-9a-fA-F]{64}$/.test(x)) throw new Error('expected a bytes32 value');
  return x;
};
const json = (v: unknown) => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? x.toString() : x), 2);

interface Proposal {
  chainId: number; safe: Address; kind: string; to: Address; data: Hex; value: string;
  timelock?: { target?: Address; data?: Hex; targets?: Address[]; payloads?: Hex[]; predecessor: Hex; salt: Hex; delay?: string; operationId: Hex };
  decoded: unknown;
}

function propose(): void {
  const kind = need('kind');
  const safe = getAddress(need('safe'));
  const chainId = Number(need('chain'));
  let to: Address;
  let data: Hex;
  let timelock: Proposal['timelock'];
  if (kind === 'direct') {
    to = getAddress(need('to'));
    data = need('data') as Hex;
  } else if (kind.endsWith('-batch')) {
    to = getAddress(need('timelock'));
    const calls = JSON.parse(readFileSync(need('calls'), 'utf8')) as { target: string; data: string }[];
    if (!Array.isArray(calls) || calls.length === 0) throw new Error('--calls must be a non-empty JSON array');
    for (const c of calls) if (!/^0x[0-9a-fA-F]{8,}$/.test(c.data)) throw new Error('each call needs hex data with a selector');
    const batch = { targets: calls.map((c) => getAddress(c.target)), values: calls.map(() => 0n), payloads: calls.map((c) => c.data as Hex), predecessor: bytes32(arg('predecessor')), salt: bytes32(arg('salt')) };
    const operationId = timelockBatchOperationId(batch);
    if (kind === 'schedule-batch') {
      const delay = BigInt(need('delay'));
      data = encodeTimelockScheduleBatch(batch, delay);
      timelock = { targets: batch.targets, payloads: batch.payloads, predecessor: batch.predecessor, salt: batch.salt, delay: delay.toString(), operationId };
    } else if (kind === 'execute-batch') {
      data = encodeTimelockExecuteBatch(batch);
      timelock = { targets: batch.targets, payloads: batch.payloads, predecessor: batch.predecessor, salt: batch.salt, operationId };
    } else if (kind === 'cancel-batch') {
      data = encodeTimelockCancel(operationId);
      timelock = { targets: batch.targets, payloads: batch.payloads, predecessor: batch.predecessor, salt: batch.salt, operationId };
    } else {
      throw new Error('--kind must be schedule-batch, execute-batch or cancel-batch');
    }
  } else {
    to = getAddress(need('timelock'));
    const call = { target: getAddress(need('target')), value: 0n, data: need('data') as Hex, predecessor: bytes32(arg('predecessor')), salt: bytes32(arg('salt')) };
    const operationId = timelockOperationId(call);
    if (kind === 'schedule') {
      const delay = BigInt(need('delay'));
      data = encodeTimelockSchedule(call, delay);
      timelock = { ...call, delay: delay.toString(), operationId };
    } else if (kind === 'execute') {
      data = encodeTimelockExecute(call);
      timelock = { ...call, operationId };
    } else if (kind === 'cancel') {
      data = encodeTimelockCancel(operationId);
      timelock = { ...call, operationId };
    } else {
      throw new Error('--kind must be schedule, execute, cancel or direct');
    }
  }
  const p: Proposal = { chainId, safe, kind, to, data, value: '0', timelock, decoded: describeCall(data) };
  writeFileSync(need('out'), `${json(p)}\n`);
  process.stdout.write(`${json(p)}\n`);
}

const load = (): Proposal => JSON.parse(readFileSync(need('proposal'), 'utf8')) as Proposal;

async function context(p: Proposal) {
  const client = createPublicClient({ transport: http(need('rpc'), { timeout: 20_000 }) });
  const chainId = await client.getChainId();
  if (chainId !== p.chainId) throw new Error(`RPC chain ${chainId} differs from the proposal chain ${p.chainId}`);
  const nonce = await client.readContract({ address: p.safe, abi: safeAbi, functionName: 'nonce' });
  const owners = (await client.readContract({ address: p.safe, abi: safeAbi, functionName: 'getOwners' })).map((o) => getAddress(o));
  const threshold = Number(await client.readContract({ address: p.safe, abi: safeAbi, functionName: 'getThreshold' }));
  const tx: SafeTx = safeTx(p.to, p.data, BigInt(arg('nonce') ?? nonce.toString()));
  const local = safeTxHash(chainId, p.safe, tx);
  const onchain = await client.readContract({ address: p.safe, abi: safeAbi, functionName: 'getTransactionHash', args: [tx.to, tx.value, tx.data, tx.operation, tx.safeTxGas, tx.baseGas, tx.gasPrice, tx.gasToken, tx.refundReceiver, tx.nonce] });
  if (onchain !== local) throw new Error('local safeTxHash differs from the Safe getTransactionHash: refuse to sign');
  return { client, chainId, nonce, owners, threshold, tx, hash: local };
}

async function main(): Promise<void> {
  if (cmd === 'propose') return propose();
  const p = load();
  const c = await context(p);
  if (cmd === 'hash') {
    process.stdout.write(`${json({ safe: p.safe, chainId: c.chainId, safeNonce: c.tx.nonce, threshold: c.threshold, owners: c.owners, safeTxHash: c.hash, decoded: p.decoded })}\n`);
    process.stdout.write(`\nEach owner reviews "decoded" above, then signs on their own device:\n  cast wallet sign --no-hash ${c.hash} --account <owner-keystore>\n`);
    return;
  }
  const sigs = JSON.parse(readFileSync(need('sigs'), 'utf8')) as OwnerSignature[];
  const packed = await packSafeSignatures(c.hash, sigs, c.owners, c.threshold);
  if (cmd === 'verify') {
    process.stdout.write(`OK: ${sigs.length} valid owner signature(s), threshold ${c.threshold}. Packed signatures:\n${packed}\n`);
    return;
  }
  if (cmd === 'simulate') {
    const from = getAddress(need('from'));
    if (p.timelock && (p.kind === 'execute' || p.kind === 'execute-batch')) {
      const ready = await c.client.readContract({ address: p.to, abi: timelockControllerAbi, functionName: 'isOperationReady', args: [p.timelock.operationId] });
      if (!ready) throw new Error('timelock operation is not ready (not scheduled or delay not elapsed)');
    }
    await c.client.simulateContract({ account: from, address: p.safe, abi: safeAbi, functionName: 'execTransaction', args: [c.tx.to, c.tx.value, c.tx.data, c.tx.operation, c.tx.safeTxGas, c.tx.baseGas, c.tx.gasPrice, c.tx.gasToken, c.tx.refundReceiver, packed] });
    process.stdout.write(`SIMULATION OK (eth_call, nothing sent). Human executor command:\n`);
    process.stdout.write(`  cast send ${p.safe} "execTransaction(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,bytes)" ${c.tx.to} 0 ${c.tx.data} 0 0 0 0 0x0000000000000000000000000000000000000000 0x0000000000000000000000000000000000000000 ${packed} --account <executor-keystore> --rpc-url <rpc>\n`);
    return;
  }
  throw new Error('command must be propose, hash, verify or simulate');
}

main().catch((e: unknown) => {
  process.stderr.write(`governance: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
