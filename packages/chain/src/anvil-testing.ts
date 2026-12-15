/**
 * TEST ONLY. Starts a private Anvil node on a free local port, deploys the candidate-v1 stack with
 * contracts/script/DeployLocal.s.sol and returns the manifest. Each harness owns and stops its own
 * Anvil process; it never touches other local services. Requires Foundry (`forge`, `anvil`) on PATH or
 * in ~/.foundry/bin; `anvilAvailable()` lets suites skip with a clear reason when it is missing.
 *
 * Anvil development accounts are public, well-known keys with no value; they are used only on 31337.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { toFunctionSelector } from 'viem';
import type { ContractRegistry } from './registry';
import { ABI_VERSION } from './abi';

const run = promisify(execFile);
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const FOUNDRY_BIN = resolve(homedir(), '.foundry/bin');

/** Public Anvil development keys (mnemonic "test test ... junk"); local chain 31337 only. */
export const ANVIL_KEYS = {
  deployer: '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  governance: '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
  provisioner: '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a',
  admission: '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6',
  treasury: '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a',
  payoutReseller: '0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba',
  payoutDirect: '0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e',
  buyer: '0x4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356',
  buyer2: '0xdbda1821b80551c9d65939329250298aa3472ba22feea921c0cf5d620ea67b97',
} as const;

export interface AnvilManifest {
  GpuEscrow: `0x${string}`; GpuEscrowImplementation: `0x${string}`; PayRouter: `0x${string}`; PayRouterImplementation: `0x${string}`;
  ProviderRegistry: `0x${string}`; USDG: `0x${string}`; MockANT: `0x${string}`; MockSwapRouter: `0x${string}`; timelock: `0x${string}`;
  governance: `0x${string}`; provisioner: `0x${string}`; admissionSigner: `0x${string}`; treasury: `0x${string}`;
}

export interface AnvilHarness {
  rpcUrl: string;
  port: number;
  manifest: AnvilManifest;
  registry: ContractRegistry;
  rpc<T = unknown>(method: string, params?: unknown[]): Promise<T>;
  stop(): Promise<void>;
}

function bin(name: 'anvil' | 'forge'): string | null {
  const local = resolve(FOUNDRY_BIN, name);
  if (existsSync(local)) return local;
  const onPath = (process.env.PATH ?? '').split(':').map((p) => resolve(p, name)).find((p) => existsSync(p));
  return onPath ?? null;
}

export function anvilAvailable(): boolean {
  return bin('anvil') !== null && bin('forge') !== null;
}

async function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const s = createServer();
    s.unref();
    s.on('error', fail);
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      s.close(() => ok(port));
    });
  });
}

async function waitForRpc(url: string, timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  for (;;) {
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }) });
      if (r.ok) return;
    } catch {
      // not ready yet
    }
    if (Date.now() - start > timeoutMs) throw new Error('Anvil did not start in time');
    await new Promise((r) => setTimeout(r, 150));
  }
}

/** Starts Anvil (automine by default) and deploys the stack. `blockTime` enables interval mining. */
export async function startAnvilWithDeployment(opts: { blockTime?: number } = {}): Promise<AnvilHarness> {
  const anvil = bin('anvil');
  const forge = bin('forge');
  if (!anvil || !forge) throw new Error('Foundry (anvil/forge) is not installed');
  const port = await freePort();
  const rpcUrl = `http://127.0.0.1:${port}`;
  const args = ['--port', String(port), '--chain-id', '31337', '--silent'];
  if (opts.blockTime) args.push('--block-time', String(opts.blockTime));
  const child: ChildProcess = spawn(anvil, args, { stdio: 'ignore' });
  const stop = async () => {
    if (child.exitCode === null && !child.killed) {
      child.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  try {
    await waitForRpc(rpcUrl);
    await run(forge, ['script', 'script/DeployLocal.s.sol', '--rpc-url', rpcUrl, '--broadcast', '--unlocked', '--sender', '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266', '--slow'], {
      cwd: resolve(REPO_ROOT, 'contracts'), maxBuffer: 32 * 1024 * 1024, env: { ...process.env, PATH: `${FOUNDRY_BIN}:${process.env.PATH ?? ''}` },
    });
  } catch (e) {
    await stop();
    throw e;
  }
  const manifest = JSON.parse(readFileSync(resolve(REPO_ROOT, 'contracts/deployments/31337.json'), 'utf8')) as AnvilManifest;
  const lower = (a: string) => a.toLowerCase() as `0x${string}`;
  const entry = (address: string) => ({ address: lower(address), deployedBlock: 0, abiVersion: ABI_VERSION, verified: true });
  const registry: ContractRegistry = {
    chainId: 31337, simulated: false, interfaceVersion: ABI_VERSION, mockAssets: true,
    contracts: { GpuEscrow: entry(manifest.GpuEscrow), PayRouter: entry(manifest.PayRouter), ProviderRegistry: entry(manifest.ProviderRegistry) },
    mockSwap: { venue: lower(manifest.MockSwapRouter), selector: toFunctionSelector('swap(address,address,uint256,uint256,address,uint64)') },
    tokens: { usdg: { address: lower(manifest.USDG), decimals: 6, verified: true, mock: true, symbol: 'mUSDG' }, stock: [{ address: lower(manifest.MockANT), decimals: 18, verified: true, mock: true, symbol: 'mANT' }] },
    treasury: lower(manifest.treasury), timelock: lower(manifest.timelock),
  };
  let id = 1;
  const rpc = async <T,>(method: string, params: unknown[] = []): Promise<T> => {
    const r = await fetch(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: id++, method, params }) });
    const body = (await r.json()) as { result?: T; error?: { message: string } };
    if (body.error) throw new Error(body.error.message);
    return body.result as T;
  };
  return { rpcUrl, port, manifest, registry, rpc, stop };
}
