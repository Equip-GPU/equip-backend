/**
 * Build-versus-chain bytecode comparison (Phase 4 gap G6, P4-07, ADR-81).
 *
 * Runtime bytecode on chain equals the Foundry artifact `deployedBytecode` except at immutable
 * references, which the constructor fills in (for UUPS implementations: `__self`, the implementation's
 * own address). The comparison masks exactly those ranges and, when an expected value per immutable is
 * supplied, also checks the on-chain value (so `__self` must equal the implementation address).
 * Compiler metadata is part of the comparison: the build uses `bytecode_hash = "none"` with CBOR metadata
 * that only encodes the solc version, so identical sources and settings give identical runtime code.
 * Never compare a proxy against an implementation artifact; each address is compared with its own
 * artifact (ERC1967Proxy for proxies).
 */
import { keccak256, type Hex } from 'viem';

export interface ImmutableRef { start: number; length: number }
export interface RuntimeArtifact { object: Hex; immutableReferences?: Record<string, ImmutableRef[]> | null; linkReferences?: Record<string, unknown> | null }

export interface BytecodeComparison {
  match: boolean;
  reason?: string;
  onchainBytes: number;
  buildBytes: number;
  maskedRanges: number;
  /** keccak256 of the masked build and on-chain code (equal when match is true). */
  maskedBuildHash: Hex;
  maskedOnchainHash: Hex;
  immutableValues: Record<string, Hex[]>;
}

const strip = (h: string): string => (h.startsWith('0x') ? h.slice(2) : h).toLowerCase();

export function compareRuntime(onchain: Hex, artifact: RuntimeArtifact, expectedImmutables: Record<string, Hex> = {}): BytecodeComparison {
  if (artifact.linkReferences && Object.keys(artifact.linkReferences).length > 0) {
    throw new Error('Linked libraries are not supported by this verifier (none are expected in the EQUIP core)');
  }
  const chain = strip(onchain);
  const build = strip(artifact.object);
  const result = (match: boolean, reason: string | undefined, a: string, b: string, ranges: number, values: Record<string, Hex[]>): BytecodeComparison => ({
    match, reason, onchainBytes: chain.length / 2, buildBytes: build.length / 2, maskedRanges: ranges,
    maskedBuildHash: keccak256(`0x${b}`), maskedOnchainHash: keccak256(`0x${a}`), immutableValues: values,
  });
  if (chain.length === 0) return result(false, 'no code at address', chain, build, 0, {});
  if (chain.length !== build.length) return result(false, `length differs (chain ${chain.length / 2} vs build ${build.length / 2} bytes)`, chain, build, 0, {});
  let a = chain;
  let b = build;
  let ranges = 0;
  const values: Record<string, Hex[]> = {};
  for (const [id, refs] of Object.entries(artifact.immutableReferences ?? {})) {
    values[id] = [];
    for (const r of refs) {
      const s = r.start * 2;
      const e = s + r.length * 2;
      if (e > a.length) return result(false, `immutable reference ${id} out of range`, a, b, ranges, values);
      values[id]!.push(`0x${a.slice(s, e)}`);
      a = a.slice(0, s) + '0'.repeat(e - s) + a.slice(e);
      b = b.slice(0, s) + '0'.repeat(e - s) + b.slice(e);
      ranges++;
    }
    const want = expectedImmutables[id];
    if (want !== undefined) {
      const w = strip(want).padStart(64, '0');
      if (values[id]!.some((v) => strip(v) !== w)) return result(false, `immutable ${id} value differs from the expected value`, a, b, ranges, values);
    }
    if (new Set(values[id]!.map((v) => v.toLowerCase())).size > 1) return result(false, `immutable ${id} has inconsistent values`, a, b, ranges, values);
  }
  if (a !== b) return result(false, 'runtime bytecode differs from the build outside immutable references', a, b, ranges, values);
  return result(true, undefined, a, b, ranges, values);
}
