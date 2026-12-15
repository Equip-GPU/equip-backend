/**
 * Pure calculators shared by the landing page and the application (port of the prototype's
 * `Calc` object, DESIGN_SYSTEM.md §6.9-§6.10, PRD.md BR-12 to BR-18). All money is exact.
 *
 * Fixed-point conventions used here:
 * - GPU-hours are returned in micro-hours (1e6 = one hour).
 * - Health factors and ratios are returned scaled by 1e6 (1e6 = 1.00 or 100%).
 */
import type {
  AvailabilityKind,
  CreditPosition,
  HistoryEntry,
  HistoryFilter,
  HistorySortKey,
  Instance,
  MarketFilters,
  PaymentMethod,
  ProtocolParams,
  Sku,
  SortDir,
  StockToken,
  WalletBalances,
} from '../domain';
import {
  BPS,
  TOKEN_ONE,
  abs,
  applyBps,
  divCeil,
  divFloor,
  divRound,
  max,
  min,
  mulDiv,
  mulDivUp,
  tokenValueUsd,
  type Token18,
  type Usd6,
} from '../money';

const MICRO = 1_000_000n;

/* ---- GPU Power Index (BR-12, BR-21, BR-22) ------------------------------------------- */

/**
 * GPI = value ÷ reference price per GPU-hour, in micro-hours (floored).
 * Returns `null` when the price is not positive or the value is negative.
 */
export function gpi(valueUsd: Usd6, pricePerHour: Usd6): bigint | null {
  if (pricePerHour <= 0n || valueUsd < 0n) return null;
  return mulDiv(valueUsd, MICRO, pricePerHour);
}

/** USD value of stock-token balances. USDG is never included (BR-21). */
export function portfolioValue(balances: WalletBalances, tokens: readonly StockToken[]): Usd6 {
  let total = 0n;
  for (const t of tokens) total += tokenValueUsd(balances.tokens[t.symbol] ?? 0n, t.priceUsd);
  return total;
}

/** Scale ladder for the GPI lattice legend. */
export const LATTICE_SCALES = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 50000, 100000, 1000000] as const;
export const LATTICE_CELLS = 200;

export interface LatticeFill {
  /** Hours represented by one cell. */
  scale: number;
  walletCells: number;
  creditCells: number;
}

/**
 * Chooses the smallest scale at which both readouts fit in 200 cells and how many cells each
 * readout fills. The combined figure is only used to size the drawing; it is never displayed
 * (BR-22).
 */
export function latticeFill(walletMicroHours: bigint, creditMicroHours: bigint): LatticeFill {
  const cells = BigInt(LATTICE_CELLS);
  const combined = walletMicroHours + creditMicroHours;
  let scale: number = LATTICE_SCALES[LATTICE_SCALES.length - 1] ?? 1;
  for (const s of LATTICE_SCALES) {
    if (combined <= cells * BigInt(s) * MICRO) { scale = s; break; }
  }
  const per = BigInt(scale) * MICRO;
  const w = min(cells, divRound(walletMicroHours, per));
  const c = min(cells - w, divRound(creditMicroHours, per));
  return { scale, walletCells: Number(w), creditCells: Number(c) };
}

/**
 * Equivalence line under a GPI readout, e.g. "About 17.1 days of one H100, running continuously".
 * Empty when the readout is not computable.
 */
export function gpiEquivalence(microHours: bigint | null, gpuName: string): string {
  if (microHours === null) return '';
  const hours24 = 24n * MICRO;
  if (microHours < hours24) {
    const tenths = divFloor(microHours * 10n, MICRO);
    return `About ${tenthsToString(tenths)} hours of one ${gpuName}, running continuously`;
  }
  const dayTenths = divFloor(microHours * 10n, hours24);
  const days = dayTenths >= 1000n ? groupInt(dayTenths / 10n) : tenthsToString(dayTenths);
  return `About ${days} days of one ${gpuName}, running continuously`;
}

const tenthsToString = (t: bigint): string => `${t / 10n}.${t % 10n}`;
const groupInt = (n: bigint): string => n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');

/* ---- Credit (BR-16, BR-18) ------------------------------------------------------------ */

/** Remaining borrowing capacity: max(0, collateral × maxLTV − debt). */
export function borrowCapacity(collateral: Usd6, debt: Usd6, maxLtvBps: bigint): Usd6 {
  return max(0n, applyBps(collateral, maxLtvBps) - debt);
}

/**
 * Health factor = collateral × liquidation threshold ÷ debt, scaled by 1e6 (floored).
 * `null` when there is no debt (infinite health factor).
 */
export function healthFactor(collateral: Usd6, debt: Usd6, liquidationBps: bigint): bigint | null {
  if (debt <= 0n) return null;
  return mulDiv(collateral * liquidationBps, MICRO, debt * BPS);
}

export type RiskTone = 'ok' | 'warn' | 'bad';
export interface RiskLabel { tone: RiskTone; label: string }

/** Liquidation risk label (BR-18 prototype thresholds; presentation only). */
export function liquidationRisk(hf6: bigint | null, debt: Usd6): RiskLabel {
  if (!(debt > 0n) || hf6 === null) return { tone: 'ok', label: 'No debt' };
  if (hf6 < MICRO) return { tone: 'bad', label: 'Liquidatable' };
  if (hf6 < 1_500_000n) return { tone: 'bad', label: 'High liquidation risk' };
  if (hf6 < 2_000_000n) return { tone: 'warn', label: 'Elevated liquidation risk' };
  return { tone: 'ok', label: 'Low liquidation risk' };
}

/**
 * Share by which collateral can still fall before liquidation, `(1 − 1/HF)`, scaled by 1e6.
 * Returns null when there is no debt.
 */
export function collateralHeadroom(collateral: Usd6, debt: Usd6, liquidationBps: bigint): bigint | null {
  if (debt <= 0n) return null;
  const threshold = applyBps(collateral, liquidationBps);
  if (threshold <= 0n) return -MICRO;
  return MICRO - mulDivUp(debt, MICRO, threshold);
}

/** Loan-to-value ratio scaled by 1e6, or null when undefined (debt without collateral). */
export function loanToValue(collateral: Usd6, debt: Usd6): bigint | null {
  if (collateral > 0n) return mulDiv(debt, MICRO, collateral);
  return debt > 0n ? null : 0n;
}

/** Vault preview on the landing page: HF for a borrowed share in whole percent. */
export function vaultPreview(borrowedPct: number, liquidationBps: bigint, maxLtvBps: bigint): { hf6: bigint; tone: RiskTone; label: string } {
  const pct = BigInt(Math.max(1, Math.round(borrowedPct)));
  // HF = liquidation threshold ÷ borrowed share = (liqBps / 100) / pct
  const hf6 = mulDiv(liquidationBps, MICRO, pct * 100n);
  let tone: RiskTone; let label: string;
  if (hf6 < MICRO) { tone = 'bad'; label = 'Liquidatable'; }
  else if (hf6 < 1_250_000n) { tone = 'bad'; label = 'At risk'; }
  else if (pct * 100n > maxLtvBps) { tone = 'warn'; label = 'Above max borrow'; }
  else if (hf6 < 2_000_000n) { tone = 'warn'; label = 'Caution'; }
  else { tone = 'ok'; label = 'Comfortable'; }
  return { hf6, tone, label };
}

/* ---- Marketplace (FR-MKT-01, FR-MKT-02) ----------------------------------------------- */

export interface AvailabilityState { kind: AvailabilityKind; label: string; ratio: number }

/** Availability chip: none → Waitlist; ≤ 25% → Limited; otherwise Available. */
export function availability(sku: Pick<Sku, 'available' | 'total'>): AvailabilityState {
  const ratio = sku.total > 0 ? sku.available / sku.total : 0;
  if (sku.available <= 0) return { kind: 'none', label: 'Waitlist', ratio };
  if (sku.available * 4 <= sku.total) return { kind: 'limited', label: 'Limited', ratio };
  return { kind: 'ok', label: 'Available', ratio };
}

/** Grid size of the SKU glyph by VRAM and which cells are highlighted. */
export function skuGlyph(vramGb: number): { n: number; cells: boolean[] } {
  const n = vramGb >= 140 ? 6 : vramGb >= 80 ? 5 : vramGb >= 40 ? 4 : 3;
  const a = Math.floor((n - 2) / 2);
  const b = a + (n % 2 ? 2 : 1);
  const cells: boolean[] = [];
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) cells.push(x >= a && x <= b && y >= a && y <= b);
  return { n, cells };
}

export const DEFAULT_MAX_PRICE = 6_000_000n;

export function defaultMarketFilters(): MarketFilters {
  return { query: '', types: [], region: '', minVram: 0, maxPrice: DEFAULT_MAX_PRICE, availableOnly: false, sort: 'price-asc' };
}

const norm = (v: string): string => v.toLowerCase().replace(/[^a-z0-9]+/g, '');

/** True when every word of `query` appears in the listing's GPU model, memory, provider or region (case and spacing ignored). */
export function skuMatchesQuery(s: Sku, query: string): boolean {
  const words = query.trim().split(/\s+/).map(norm).filter(Boolean);
  if (!words.length) return true;
  const hay = norm(`${s.gpu} ${s.vramGb}gb ${s.provider} ${s.region}`);
  return words.every((w) => hay.includes(w));
}

/** Filters and sorts listings exactly as the prototype marketplace does. */
export function filterSkus(skus: readonly Sku[], f: MarketFilters): Sku[] {
  const rows = skus.filter((s) =>
    skuMatchesQuery(s, f.query) &&
    (f.types.length === 0 || f.types.includes(s.gpu)) &&
    (f.region === '' || s.region === f.region) &&
    s.vramGb >= f.minVram &&
    s.pricePerHour <= f.maxPrice &&
    (!f.availableOnly || s.available > 0),
  );
  const cmpBig = (a: bigint, b: bigint): number => (a < b ? -1 : a > b ? 1 : 0);
  const cmp: Record<MarketFilters['sort'], (a: Sku, b: Sku) => number> = {
    'price-asc': (a, b) => cmpBig(a.pricePerHour, b.pricePerHour),
    'price-desc': (a, b) => cmpBig(b.pricePerHour, a.pricePerHour),
    'vram-desc': (a, b) => b.vramGb - a.vramGb || cmpBig(a.pricePerHour, b.pricePerHour),
    'avail-desc': (a, b) => b.available - a.available,
  };
  return rows.sort(cmp[f.sort]);
}

/* ---- Checkout quote (FR-CHK-03, FR-STK-02, BR-03, BR-10) ------------------------------ */

export interface QuoteInput {
  sku: Sku;
  units: number;
  hours: number;
  method: PaymentMethod;
  token: StockToken;
  slippageBps: bigint;
  params: ProtocolParams;
  balances: WalletBalances;
  credit: CreditPosition;
}

interface QuoteBase {
  /** Amount escrowed for the order: price × units × hours (BR-06). */
  subtotal: Usd6;
  rate: Usd6;
  units: number;
  hours: number;
  /** Protocol fee, deducted from the provider's share (BR-03), not added to the total. */
  fee: Usd6;
  providerNet: Usd6;
  ok: boolean;
  /** Blocking reason shown before signing (FR-CHK-06). */
  reason: string;
}
export interface StocksQuote extends QuoteBase {
  method: 'stocks';
  token: string;
  tokenPrice: Usd6;
  /** Swap spread in USDG terms, paid in the token on top of the order (BR-10). */
  spread: Usd6;
  /** Estimated tokens swapped including spread (rounded up). */
  tokensIn: Token18;
  /** Maximum tokens pulled at the slippage limit (rounded up). */
  maxTokensIn: Token18;
  balance: Token18;
}
export interface UsdgQuote extends QuoteBase {
  method: 'usdg';
  balance: Usd6;
  balanceAfter: Usd6;
}
export interface CreditQuote extends QuoteBase {
  method: 'credit';
  capacityBefore: Usd6;
  capacityAfter: Usd6;
  debtAfter: Usd6;
  hfBefore: bigint | null;
  hfAfter: bigint | null;
}
export type Quote = StocksQuote | UsdgQuote | CreditQuote;

export function orderSubtotal(pricePerHour: Usd6, units: number, hours: number): Usd6 {
  return pricePerHour * BigInt(units) * BigInt(hours);
}

export function quote(input: QuoteInput): Quote {
  const { sku, units, hours, params } = input;
  const subtotal = orderSubtotal(sku.pricePerHour, units, hours);
  const fee = applyBps(subtotal, params.feeBps);
  const base = { subtotal, rate: sku.pricePerHour, units, hours, fee, providerNet: subtotal - fee, ok: true, reason: '' };

  if (input.method === 'stocks') {
    const t = input.token;
    const gross = subtotal * (BPS + params.swapSpreadBps);
    const tokensIn = divCeil(gross * TOKEN_ONE, BPS * t.priceUsd);
    const maxTokensIn = divCeil(tokensIn * (BPS + input.slippageBps), BPS);
    const balance = input.balances.tokens[t.symbol] ?? 0n;
    const q: StocksQuote = {
      ...base, method: 'stocks', token: t.symbol, tokenPrice: t.priceUsd,
      spread: applyBps(subtotal, params.swapSpreadBps), tokensIn, maxTokensIn, balance,
    };
    if (maxTokensIn > balance) {
      q.ok = false;
      q.reason = `Not enough ${t.symbol} in the demo wallet for this order, including the slippage allowance.`;
    }
    return q;
  }
  if (input.method === 'usdg') {
    const balance = input.balances.usdg;
    const q: UsdgQuote = { ...base, method: 'usdg', balance, balanceAfter: balance - subtotal };
    if (subtotal > balance) { q.ok = false; q.reason = 'Not enough USDG in the demo wallet for this order.'; }
    return q;
  }
  const { collateralUsd, debtUsdg } = input.credit;
  const capacityBefore = borrowCapacity(collateralUsd, debtUsdg, params.maxLtvBps);
  const debtAfter = debtUsdg + subtotal;
  const q: CreditQuote = {
    ...base, method: 'credit', capacityBefore, capacityAfter: capacityBefore - subtotal, debtAfter,
    hfBefore: healthFactor(collateralUsd, debtUsdg, params.liquidationBps),
    hfAfter: healthFactor(collateralUsd, debtAfter, params.liquidationBps),
  };
  if (subtotal > capacityBefore) {
    q.ok = false;
    q.reason = `This order exceeds your remaining borrowing capacity of ${usdgPlain(capacityBefore)}.`;
  }
  return q;
}

const usdgPlain = (v: Usd6): string => {
  const cents = divRound(v, 10_000n);
  const neg = cents < 0n;
  const a = abs(cents);
  return `${neg ? '-' : ''}${groupInt(a / 100n)}.${(a % 100n).toString().padStart(2, '0')} USDG`;
};

/** Custom duration validation (FR-CHK-01). Returns an error message or empty string. */
export function validateHours(raw: string, maxHours: number): { hours: number | null; error: string } {
  const s = raw.trim();
  const v = Number(s);
  if (s === '' || !Number.isFinite(v)) return { hours: null, error: 'Enter a duration in whole hours.' };
  if (v !== Math.floor(v)) return { hours: null, error: 'Use whole hours. Escrow releases per hour.' };
  if (v < 1) return { hours: null, error: 'Minimum rental is 1 hour.' };
  if (v > maxHours) return { hours: null, error: `Maximum rental in this prototype is ${maxHours} hours (${Math.round(maxHours / 24)} days).` };
  return { hours: v, error: '' };
}

/** Maximum selectable GPU units: min(maxUnits, available), at least 1. */
export const maxUnits = (sku: Sku, params: ProtocolParams): number => Math.max(1, Math.min(params.maxUnitsPerOrder, sku.available));

/* ---- Instance usage and refunds (BR-14) ----------------------------------------------- */

export interface Usage {
  /** Elapsed hours (fractional, time-based, not money), capped at the rental length. */
  elapsed: number;
  /** Billed periods: ceil(elapsed), minimum 1, capped at hours. Zero while provisioning. */
  used: number;
  paid: Usd6;
  refund: Usd6;
  done: boolean;
}

/** Usage of an instance at `now`, with `hourMs` real milliseconds per billed hour. */
export function usage(inst: Pick<Instance, 'startedAt' | 'stoppedAt' | 'status' | 'hours' | 'ratePerHour' | 'units' | 'total'>, now: number, hourMs: number): Usage {
  const end = inst.stoppedAt ?? now;
  const elapsed = Math.max(0, (end - inst.startedAt) / hourMs);
  const used = inst.status === 'provisioning' ? 0 : Math.min(inst.hours, Math.max(1, Math.ceil(elapsed - 1e-9)));
  const paid = inst.ratePerHour * BigInt(used) * BigInt(inst.units);
  return { elapsed: Math.min(elapsed, inst.hours), used, paid, refund: inst.total - paid, done: elapsed >= inst.hours };
}

/* ---- Escrow simulator and duration rail (landing) ------------------------------------- */

export function escrowAt(hoursElapsed: number, totalHours: number, pricePerHour: Usd6): { released: Usd6; remaining: Usd6; total: Usd6 } {
  const total = pricePerHour * BigInt(totalHours);
  const released = pricePerHour * BigInt(Math.max(0, Math.min(totalHours, hoursElapsed)));
  return { released, remaining: total - released, total };
}

/** Tokens needed to buy `usdAmount` of USDG through a swap with the given spread. */
export function tokensForUsd(usdAmount: Usd6, priceUsd: Usd6, spreadBps: bigint): Token18 {
  return divCeil(usdAmount * (BPS + spreadBps) * TOKEN_ONE, BPS * priceUsd);
}

/* ---- History (FR-HIS-01) -------------------------------------------------------------- */

export function filterHistory(rows: readonly HistoryEntry[], type: HistoryFilter, key: HistorySortKey, dir: SortDir): HistoryEntry[] {
  const out = rows.filter((h) => type === 'all' || h.type === type);
  out.sort((a, b) => {
    const d = key === 'amount' ? cmp(abs(a.amount), abs(b.amount)) : a.ts - b.ts;
    return dir === 'asc' ? d : -d;
  });
  return out;
}

const cmp = (a: bigint, b: bigint): number => (a < b ? -1 : a > b ? 1 : 0);

/** Ratio as a JS number for visual positioning only (bars, gauges). */
export const ratioForDisplay = (num: bigint, den: bigint): number => (den === 0n ? 0 : Number(mulDiv(num, MICRO, den)) / 1e6);
