/**
 * Exact money arithmetic on bigint base units (ADR-11).
 *
 * Conventions used across EQUIP:
 * - USD values, USDG amounts and USD prices use 6 decimals (USDG base units).
 * - Stock-token amounts use 18 decimals.
 * - Ratios (fees, spreads, LTV, slippage) are expressed in basis points.
 *
 * No function in this module converts through JavaScript floating point.
 */

export const USD_DECIMALS = 6;
export const TOKEN_DECIMALS = 18;
export const BPS = 10_000n;

/** One whole USD/USDG in base units. */
export const USD_ONE = 10n ** BigInt(USD_DECIMALS);
/** One whole stock token in base units. */
export const TOKEN_ONE = 10n ** BigInt(TOKEN_DECIMALS);

/** Amount in USD or USDG base units (6 decimals). */
export type Usd6 = bigint;
/** Amount in stock-token base units (18 decimals). */
export type Token18 = bigint;

export const pow10 = (n: number): bigint => 10n ** BigInt(n);

const DECIMAL_RE = /^([+-])?(\d*)(?:\.(\d*))?$/;

/**
 * Parses a decimal string into base units. Extra fractional digits beyond `decimals` are
 * truncated toward zero, which matches how an input field with a fixed precision behaves.
 * Returns `null` for anything that is not a plain decimal number.
 */
export function parseUnits(input: string, decimals: number): bigint | null {
  const s = input.trim();
  const m = DECIMAL_RE.exec(s);
  if (!m) return null;
  const sign = m[1] === '-' ? -1n : 1n;
  const whole = m[2] ?? '';
  const frac = m[3] ?? '';
  if (whole === '' && frac === '') return null;
  const fracPadded = (frac + '0'.repeat(decimals)).slice(0, decimals);
  const units = BigInt(whole === '' ? '0' : whole) * pow10(decimals) + BigInt(fracPadded === '' ? '0' : fracPadded);
  return sign * units;
}

/** Shorthand for USD/USDG decimal strings. */
export const usd = (input: string): Usd6 => {
  const v = parseUnits(input, USD_DECIMALS);
  if (v === null) throw new Error(`Invalid USD amount: ${input}`);
  return v;
};

/** Shorthand for stock-token decimal strings. */
export const tokens = (input: string): Token18 => {
  const v = parseUnits(input, TOKEN_DECIMALS);
  if (v === null) throw new Error(`Invalid token amount: ${input}`);
  return v;
};

export const abs = (v: bigint): bigint => (v < 0n ? -v : v);
export const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);
export const max = (a: bigint, b: bigint): bigint => (a > b ? a : b);
export const clampBig = (v: bigint, lo: bigint, hi: bigint): bigint => (v < lo ? lo : v > hi ? hi : v);

/** Integer division rounding toward negative infinity. */
export function divFloor(a: bigint, b: bigint): bigint {
  if (b === 0n) throw new RangeError('Division by zero');
  const q = a / b;
  return (a % b !== 0n) && ((a < 0n) !== (b < 0n)) ? q - 1n : q;
}

/** Integer division rounding toward positive infinity. */
export function divCeil(a: bigint, b: bigint): bigint {
  if (b === 0n) throw new RangeError('Division by zero');
  const q = a / b;
  return (a % b !== 0n) && ((a < 0n) === (b < 0n)) ? q + 1n : q;
}

/** Integer division rounding half away from zero (the rounding used by Intl.NumberFormat). */
export function divRound(a: bigint, b: bigint): bigint {
  if (b === 0n) throw new RangeError('Division by zero');
  const neg = (a < 0n) !== (b < 0n);
  const aa = abs(a);
  const bb = abs(b);
  const q = (aa * 2n + bb) / (bb * 2n);
  return neg ? -q : q;
}

/** a * b / d with floor rounding, without intermediate precision loss. */
export const mulDiv = (a: bigint, b: bigint, d: bigint): bigint => divFloor(a * b, d);
/** a * b / d with ceiling rounding. */
export const mulDivUp = (a: bigint, b: bigint, d: bigint): bigint => divCeil(a * b, d);

/** Applies basis points: `amount × bps ÷ 10,000`, floored. */
export const applyBps = (amount: bigint, bps: bigint): bigint => mulDiv(amount, bps, BPS);

/**
 * Converts a token amount (18 decimals) at a USD price per whole token (6 decimals)
 * into a USD amount (6 decimals), floored.
 */
export const tokenValueUsd = (amount: Token18, priceUsd: Usd6): Usd6 => mulDiv(amount, priceUsd, TOKEN_ONE);

/**
 * Renders base units as a plain decimal string with exactly `fractionDigits` digits,
 * rounding half away from zero. No grouping separators.
 */
export function toFixedUnits(value: bigint, decimals: number, fractionDigits: number): string {
  const scaled = fractionDigits >= decimals
    ? value * pow10(fractionDigits - decimals)
    : divRound(value, pow10(decimals - fractionDigits));
  const neg = scaled < 0n;
  const digits = abs(scaled).toString().padStart(fractionDigits + 1, '0');
  const whole = fractionDigits > 0 ? digits.slice(0, -fractionDigits) : digits;
  const frac = fractionDigits > 0 ? digits.slice(-fractionDigits) : '';
  return (neg ? '-' : '') + whole + (frac ? '.' + frac : '');
}

/** Same as {@link toFixedUnits} but truncating (floor for non-negative values). */
export function toFixedUnitsFloor(value: bigint, decimals: number, fractionDigits: number): string {
  const scaled = fractionDigits >= decimals
    ? value * pow10(fractionDigits - decimals)
    : divFloor(value, pow10(decimals - fractionDigits));
  const neg = scaled < 0n;
  const digits = abs(scaled).toString().padStart(fractionDigits + 1, '0');
  const whole = fractionDigits > 0 ? digits.slice(0, -fractionDigits) : digits;
  const frac = fractionDigits > 0 ? digits.slice(-fractionDigits) : '';
  return (neg ? '-' : '') + whole + (frac ? '.' + frac : '');
}

/**
 * Converts base units to a JavaScript number for presentation-only purposes such as
 * animating a readout or positioning a visual marker. Never use the result in a financial
 * computation.
 */
export function toDisplayNumber(value: bigint, decimals: number): number {
  return Number(toFixedUnits(value, decimals, Math.min(decimals, 9)));
}
