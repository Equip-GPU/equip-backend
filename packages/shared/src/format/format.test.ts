import { describe, expect, it } from 'vitest';
import { usd, tokens } from '../money';
import { formatAmount2, formatHealthFactor, formatHours, formatPercent, formatSignedUsdg, formatToken, formatUsd, formatUsdg, groupDigits } from './index';

const hours = (h: string): bigint => usd(h); // micro-hours share the 6-decimal scale

describe('currency formatters (DESIGN_SYSTEM.md §3.4)', () => {
  it('formats USD and USDG with grouping and 2 decimals', () => {
    expect(formatUsd(usd('5000'))).toBe('$5,000.00');
    expect(formatUsdg(usd('250'))).toBe('250.00 USDG');
    expect(formatAmount2(usd('1840'))).toBe('1,840.00');
    expect(formatUsd(usd('1234567.891'))).toBe('$1,234,567.89');
  });

  it('formats token amounts with 4 decimals', () => {
    expect(formatToken(tokens('0.40949'))).toBe('0.4095');
    expect(formatToken(tokens('1.2'))).toBe('1.2000');
  });

  it('uses the unicode minus for signed amounts', () => {
    expect(formatSignedUsdg(-usd('10.32'))).toBe('−10.32 USDG');
    expect(formatSignedUsdg(usd('5'), true)).toBe('+5.00 USDG');
  });

  it('groups digits only in the integer part', () => {
    expect(groupDigits('1234567.1234')).toBe('1,234,567.1234');
    expect(groupDigits('-1000')).toBe('-1,000');
  });
});

describe('formatHours (GPU-hours rules)', () => {
  it('matches the prototype thresholds', () => {
    expect(formatHours(hours('412'))).toBe('412');
    expect(formatHours(hours('17.19'))).toBe('17.1');
    expect(formatHours(hours('7.499'))).toBe('7.49');
    expect(formatHours(hours('1234.9'))).toBe('1,234');
    expect(formatHours(hours('999999.4'))).toBe('999,999');
    expect(formatHours(hours('999999.5'))).toBe('1.00M');
    expect(formatHours(hours('12345678'))).toBe('12.3M');
    expect(formatHours(0n)).toBe('0.00');
  });

  it('returns n/a for invalid values', () => {
    expect(formatHours(null)).toBe('n/a');
    expect(formatHours(-1n)).toBe('n/a');
  });
});

describe('formatHealthFactor', () => {
  it('formats with 2 decimals, caps at 99.99+ and shows infinity without debt', () => {
    expect(formatHealthFactor(3_125_000n)).toBe('3.13');
    expect(formatHealthFactor(99_990_000n)).toBe('99.99');
    expect(formatHealthFactor(99_990_001n)).toBe('99.99+');
    expect(formatHealthFactor(null)).toBe('∞');
  });
});

describe('formatPercent', () => {
  it('formats ratios scaled by 1e6', () => {
    expect(formatPercent(680_000n, 1)).toBe('68.0%');
    expect(formatPercent(3_000n, 2)).toBe('0.30%');
  });
});
