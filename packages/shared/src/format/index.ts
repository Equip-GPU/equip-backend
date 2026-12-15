/**
 * UI-edge formatters (DESIGN_SYSTEM.md §3.4). Every formatter reads exact base units and
 * produces the same strings as the approved prototype's formatter.
 */
import {
  TOKEN_DECIMALS,
  USD_DECIMALS,
  abs,
  divFloor,
  pow10,
  toFixedUnits,
  toFixedUnitsFloor,
  type Token18,
  type Usd6,
} from '../money';

/** Unicode minus sign used for negative amounts in the UI. */
export const MINUS = '−';

/** Adds en-US thousands separators to the integer part of a plain decimal string. */
export function groupDigits(plain: string): string {
  const neg = plain.startsWith('-');
  const body = neg ? plain.slice(1) : plain;
  const [whole = '0', frac] = body.split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return (neg ? '-' : '') + grouped + (frac !== undefined ? '.' + frac : '');
}

/** `$5,000.00` */
export const formatUsd = (v: Usd6): string => '$' + groupDigits(toFixedUnits(v, USD_DECIMALS, 2));

/** `5,000.00` (2 decimals, grouped, no unit) */
export const formatAmount2 = (v: Usd6): string => groupDigits(toFixedUnits(v, USD_DECIMALS, 2));

/** `250.00 USDG` */
export const formatUsdg = (v: Usd6): string => formatAmount2(v) + ' USDG';

/** `0.4095` (token amount with 4 decimals) */
export const formatToken = (v: Token18): string => groupDigits(toFixedUnits(v, TOKEN_DECIMALS, 4));

/** `$2.50` style price without grouping beyond thousands. */
export const formatPrice = (v: Usd6): string => '$' + groupDigits(toFixedUnits(v, USD_DECIMALS, 2));

/**
 * GPU-hours, from a value scaled by 1e6 (micro-hours). `null` means "not computable".
 * Rules from the prototype: ≥ 999,999.5 → `x.xxM` (one decimal from 10M); ≥ 100 → integer
 * (floor, grouped); ≥ 10 → 1 decimal (floor); else 2 decimals (floor). Invalid → `n/a`.
 */
export function formatHours(microHours: bigint | null): string {
  if (microHours === null || microHours < 0n) return 'n/a';
  const SCALE = pow10(6);
  if (microHours * 2n >= 1_999_999n * SCALE) {
    // Millions, rounded half away from zero like Number.prototype.toFixed for these magnitudes.
    const digits = microHours >= 10_000_000n * SCALE ? 1 : 2;
    return toFixedUnits(microHours, 12, digits) + 'M';
  }
  if (microHours >= 100n * SCALE) return groupDigits(divFloor(microHours, SCALE).toString());
  if (microHours >= 10n * SCALE) return toFixedUnitsFloor(microHours, 6, 1);
  return toFixedUnitsFloor(microHours, 6, 2);
}

/**
 * Health factor, scaled by 1e6. `null` means no debt (infinite health factor).
 * `> 99.99` renders as `99.99+`; otherwise 2 decimals.
 */
export function formatHealthFactor(hf6: bigint | null): string {
  if (hf6 === null) return '∞';
  if (hf6 > 99_990_000n) return '99.99+';
  return toFixedUnits(hf6, 6, 2);
}

/** Percentage from a value scaled by 1e6 where 1e6 = 100%. */
export function formatPercent(ratio6: bigint, fractionDigits: number): string {
  return toFixedUnits(ratio6 * 100n, 6, fractionDigits) + '%';
}

/** Signed USDG with a unicode minus, used by history rows. */
export function formatSignedUsdg(v: Usd6, plusSign = false): string {
  if (v < 0n) return MINUS + formatUsdg(abs(v));
  return (plusSign ? '+' : '') + formatUsdg(v);
}

/** `DD Mon · HH:MM` in en-GB, as in the prototype. */
export function formatDate(ts: number): string {
  const d = new Date(ts);
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' }) + ' · ' +
    d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
}

/** Integer with en-US grouping. */
export const formatInt = (n: number | bigint): string => groupDigits(BigInt(n).toString());
