import { describe, expect, it } from 'vitest';
import {
  applyBps,
  divCeil,
  divFloor,
  divRound,
  parseUnits,
  toFixedUnits,
  toFixedUnitsFloor,
  tokenValueUsd,
  tokens,
  usd,
} from './index';

describe('parseUnits', () => {
  it('parses whole and fractional decimals into base units', () => {
    expect(parseUnits('1', 6)).toBe(1_000_000n);
    expect(parseUnits('2.50', 6)).toBe(2_500_000n);
    expect(parseUnits('.5', 6)).toBe(500_000n);
    expect(parseUnits('10.', 6)).toBe(10_000_000n);
    expect(parseUnits('-1.25', 6)).toBe(-1_250_000n);
  });

  it('truncates digits beyond the precision instead of rounding', () => {
    expect(parseUnits('0.1234567', 6)).toBe(123_456n);
  });

  it('rejects anything that is not a plain decimal', () => {
    for (const bad of ['', ' ', 'abc', '1e3', '1,000', '1.2.3', '--1', '.']) expect(parseUnits(bad, 6)).toBeNull();
  });

  it('never goes through floating point (0.1 + 0.2 stays exact)', () => {
    expect(usd('0.1') + usd('0.2')).toBe(usd('0.3'));
  });

  it('throws from the strict helpers on invalid input', () => {
    expect(() => usd('x')).toThrow();
    expect(() => tokens('')).toThrow();
  });
});

describe('integer division helpers', () => {
  it('floor, ceil and half-away-from-zero rounding', () => {
    expect(divFloor(7n, 2n)).toBe(3n);
    expect(divFloor(-7n, 2n)).toBe(-4n);
    expect(divCeil(7n, 2n)).toBe(4n);
    expect(divCeil(-7n, 2n)).toBe(-3n);
    expect(divRound(5n, 2n)).toBe(3n);
    expect(divRound(-5n, 2n)).toBe(-3n);
    expect(divRound(4n, 3n)).toBe(1n);
  });

  it('rejects division by zero', () => {
    expect(() => divFloor(1n, 0n)).toThrow(RangeError);
    expect(() => divCeil(1n, 0n)).toThrow(RangeError);
    expect(() => divRound(1n, 0n)).toThrow(RangeError);
  });
});

describe('toFixedUnits', () => {
  it('rounds half away from zero to the requested digits', () => {
    expect(toFixedUnits(1_005_000n, 6, 2)).toBe('1.01');
    expect(toFixedUnits(1_004_999n, 6, 2)).toBe('1.00');
    expect(toFixedUnits(-1_005_000n, 6, 2)).toBe('-1.01');
    expect(toFixedUnits(5n, 6, 2)).toBe('0.00');
    expect(toFixedUnits(12n, 0, 2)).toBe('12.00');
  });

  it('floor variant truncates', () => {
    expect(toFixedUnitsFloor(1_009_999n, 6, 2)).toBe('1.00');
  });
});

describe('bps and token value', () => {
  it('applies basis points exactly', () => {
    expect(applyBps(usd('60'), 750n)).toBe(usd('4.5'));
    expect(applyBps(usd('250'), 30n)).toBe(usd('0.75'));
  });

  it('values 18-decimal token amounts at 6-decimal prices', () => {
    expect(tokenValueUsd(tokens('1.2'), usd('612.40'))).toBe(usd('734.88'));
    expect(tokenValueUsd(tokens('4.5'), usd('148.30'))).toBe(usd('667.35'));
  });
});
