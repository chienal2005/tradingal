/**
 * Money, tick, and PnL utilities for VN30 index futures (VN30F1M/F2M).
 * HNX specification: tick size = 0.1 index point, multiplier = 100,000 VND/point
 * (1 tick = 10,000 VND per contract before fees/taxes).
 */

export const TICK_SIZE = 0.1;
export const TICKS_PER_POINT = 10;
export const CONTRACT_MULTIPLIER_VND = 100_000;
export const VND_PER_TICK = 10_000;

export interface FeeSchedule {
  /** Version tag for auditability (e.g. "2026-vn30f-default"). */
  readonly version: string;
  /** Effective ISO date. */
  readonly effectiveFrom: string;
  /** Exchange + broker fee per contract per side (VND). */
  readonly feePerContractSideVnd: number;
  /** Tax per contract per side (VND), if applicable. */
  readonly taxPerContractSideVnd: number;
}

export const DEFAULT_RESEARCH_FEE_SCHEDULE: FeeSchedule = {
  version: '2026-research-baseline',
  effectiveFrom: '2026-01-01',
  // Research fixture placeholder; confirm actual broker/VSDC schedule before live.
  feePerContractSideVnd: 4_700,
  taxPerContractSideVnd: 0,
};

/**
 * Convert a floating-point index price (e.g. 1752.3) into integer ticks (17523).
 * Throws if price is non-finite or negative.
 */
export function priceToTicks(price: number): number {
  if (!Number.isFinite(price) || price < 0) {
    throw new RangeError(`Invalid price for tick conversion: ${String(price)}`);
  }
  return Math.round(price * TICKS_PER_POINT);
}

/**
 * Convert integer ticks (e.g. 17523) back to index points (1752.3).
 */
export function ticksToPrice(ticks: number): number {
  if (!Number.isSafeInteger(ticks) || ticks < 0) {
    throw new RangeError(`Invalid ticks integer: ${String(ticks)}`);
  }
  return Number((ticks / TICKS_PER_POINT).toFixed(1));
}

/**
 * Floor an arbitrary real price (e.g. Fibonacci 1751.96) outward to lower tick (17519).
 */
export function floorPriceToTicks(price: number): number {
  if (!Number.isFinite(price) || price < 0) {
    throw new RangeError(`Invalid price for floor tick: ${String(price)}`);
  }
  return Math.floor(price * TICKS_PER_POINT + 1e-9);
}

/**
 * Ceil an arbitrary real price (e.g. Fibonacci 1752.76) outward to upper tick (17528).
 */
export function ceilPriceToTicks(price: number): number {
  if (!Number.isFinite(price) || price < 0) {
    throw new RangeError(`Invalid price for ceil tick: ${String(price)}`);
  }
  return Math.ceil(price * TICKS_PER_POINT - 1e-9);
}

export function roundToTick(price: number): number {
  return ticksToPrice(priceToTicks(price));
}

/**
 * Gross PnL in VND given signed position delta or side, entry/exit in integer ticks.
 * Long: (exitTicks - entryTicks) * qty * 10_000 VND.
 * Short: (entryTicks - exitTicks) * qty * 10_000 VND.
 */
export function computeGrossPnlVnd(
  side: 'LONG' | 'SHORT',
  entryTicks: number,
  exitTicks: number,
  qty: number,
): number {
  if (!Number.isInteger(qty) || qty < 0) {
    throw new RangeError(`Invalid quantity: ${qty}`);
  }
  const diffTicks = side === 'LONG' ? exitTicks - entryTicks : entryTicks - exitTicks;
  return diffTicks * qty * VND_PER_TICK;
}

export function computeSideCostVnd(qty: number, schedule: FeeSchedule): number {
  if (!Number.isInteger(qty) || qty < 0) {
    throw new RangeError(`Invalid quantity: ${qty}`);
  }
  return Math.round(qty * (schedule.feePerContractSideVnd + schedule.taxPerContractSideVnd));
}

export function computeNetPnlVnd(
  side: 'LONG' | 'SHORT',
  entryTicks: number,
  exitTicks: number,
  qty: number,
  schedule: FeeSchedule = DEFAULT_RESEARCH_FEE_SCHEDULE,
): number {
  const gross = computeGrossPnlVnd(side, entryTicks, exitTicks, qty);
  const roundTripCost = computeSideCostVnd(qty, schedule) * 2;
  return gross - roundTripCost;
}
