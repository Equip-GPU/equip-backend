import { describe, expect, it } from 'vitest';
import { compareRuntime } from './bytecode';

const art = { object: '0x6080aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa6000' as const, immutableReferences: { '7': [{ start: 2, length: 32 }] } };
const self = `0x${'00'.repeat(12)}${'ab'.repeat(20)}`;
const onchain = `0x6080${self.slice(2)}6000` as const;

describe('runtime bytecode comparison (G6)', () => {
  it('matches when only immutable ranges differ and checks their expected value', () => {
    const r = compareRuntime(onchain, art, { '7': `0x${'ab'.repeat(20)}` });
    expect(r.match).toBe(true);
    expect(r.maskedRanges).toBe(1);
    expect(r.maskedBuildHash).toBe(r.maskedOnchainHash);
  });
  it('rejects a wrong immutable value, a code change outside immutables, length changes and empty code', () => {
    expect(compareRuntime(onchain, art, { '7': `0x${'cd'.repeat(20)}` }).reason).toMatch(/immutable 7 value differs/);
    expect(compareRuntime(`0x6081${self.slice(2)}6000`, art).reason).toMatch(/outside immutable/);
    expect(compareRuntime(`0x6080${self.slice(2)}600000`, art).reason).toMatch(/length differs/);
    expect(compareRuntime('0x', art).reason).toMatch(/no code/);
  });
  it('refuses artifacts with linked libraries', () => {
    expect(() => compareRuntime(onchain, { ...art, linkReferences: { 'L.sol': {} } })).toThrow(/Linked libraries/);
  });
});
