import {
  ceilPriceToTicks,
  floorPriceToTicks,
  TICK_SIZE,
  ticksToPrice,
  type Zone,
} from '../domain/index.js';

export const DEFAULT_RETRACE_RATIOS = [0.236, 0.382, 0.5, 0.618, 0.786] as const;
export const DEFAULT_EXTENSION_RATIOS = [1.0, 1.272, 1.618, 2.0] as const;

export interface FiboZoneParams {
  readonly anchorA: number; // price in points
  readonly anchorB: number; // price in points
  readonly anchorVersion: number;
  readonly confirmedAt: number;
  readonly atr1m?: number | null;
  readonly medianSpreadPoints?: number | null;
  readonly kAtr?: number;
  readonly kSpread?: number;
  readonly ratios?: readonly number[];
  readonly originFamily?: string;
}

/**
 * Compute zone half-width in index points (A04):
 * HalfWidth = max(2*tick, kA*ATR1m, kS*medianSpread).
 */
export function computeZoneHalfWidthPoints(
  atr1m: number | null | undefined,
  medianSpreadPoints: number | null | undefined,
  kAtr: number = 0.25,
  kSpread: number = 1.5,
): number {
  const minHalf = 2 * TICK_SIZE;
  const atrHalf = atr1m !== null && atr1m !== undefined && Number.isFinite(atr1m) && atr1m > 0
    ? kAtr * atr1m
    : 0;
  const spreadHalf =
    medianSpreadPoints !== null &&
    medianSpreadPoints !== undefined &&
    Number.isFinite(medianSpreadPoints) &&
    medianSpreadPoints > 0
      ? kSpread * medianSpreadPoints
      : 0;
  return Math.max(minHalf, atrHalf, spreadHalf);
}

/**
 * Two-way Fibonacci Retracement (A04):
 * D = B - A (signed); R(r) = B - r * D.
 * Works identically for upswings (A<B) and downswings (A>B).
 * Rounds mathematical zone [level - w, level + w] outward to integer ticks.
 */
export function buildFibonacciRetracementZones(params: FiboZoneParams): Zone[] {
  const {
    anchorA,
    anchorB,
    anchorVersion,
    confirmedAt,
    atr1m,
    medianSpreadPoints,
    kAtr = 0.25,
    kSpread = 1.5,
    ratios = DEFAULT_RETRACE_RATIOS,
    originFamily = `fibo-retrace-v${anchorVersion}`,
  } = params;

  const d = anchorB - anchorA;
  const halfW = computeZoneHalfWidthPoints(atr1m, medianSpreadPoints, kAtr, kSpread);

  return ratios.map((ratio) => {
    const level = Number((anchorB - ratio * d).toFixed(6));
    const mathLow = Number((level - halfW).toFixed(6));
    const mathHigh = Number((level + halfW).toFixed(6));
    const lowTicks = floorPriceToTicks(Math.max(0, mathLow));
    const highTicks = ceilPriceToTicks(Math.max(0, mathHigh));

    return {
      id: `${originFamily}-${ratio}`,
      lowTicks,
      highTicks,
      mathLowPrice: mathLow,
      mathHighPrice: mathHigh,
      originFamily,
      sources: [`fibo_${ratio}`],
      anchorVersion,
      createdAt: confirmedAt,
      confirmedAt,
      touches: 0,
      strength: 1,
      state: 'FAR',
      expiresAt: null,
      invalidatedAt: null,
    };
  });
}

export interface FiboExtensionParams extends FiboZoneParams {
  readonly anchorC: number;
}

/**
 * Two-way Fibonacci Extension (A05):
 * E(r) = C + r * (B - A).
 */
export function buildFibonacciExtensionZones(params: FiboExtensionParams): Zone[] {
  const {
    anchorA,
    anchorB,
    anchorC,
    anchorVersion,
    confirmedAt,
    atr1m,
    medianSpreadPoints,
    kAtr = 0.25,
    kSpread = 1.5,
    ratios = DEFAULT_EXTENSION_RATIOS,
    originFamily = `fibo-ext-v${anchorVersion}`,
  } = params;

  const d = anchorB - anchorA;
  const halfW = computeZoneHalfWidthPoints(atr1m, medianSpreadPoints, kAtr, kSpread);

  return ratios.map((ratio) => {
    const level = Number((anchorC + ratio * d).toFixed(6));
    const mathLow = Number((level - halfW).toFixed(6));
    const mathHigh = Number((level + halfW).toFixed(6));
    return {
      id: `${originFamily}-${ratio}`,
      lowTicks: floorPriceToTicks(Math.max(0, mathLow)),
      highTicks: ceilPriceToTicks(Math.max(0, mathHigh)),
      mathLowPrice: mathLow,
      mathHighPrice: mathHigh,
      originFamily,
      sources: [`fibo_ext_${ratio}`],
      anchorVersion,
      createdAt: confirmedAt,
      confirmedAt,
      touches: 0,
      strength: 1,
      state: 'FAR',
      expiresAt: null,
      invalidatedAt: null,
    };
  });
}

export function formatZoneSummary(z: Zone): string {
  return `${z.id} [${ticksToPrice(z.lowTicks)}, ${ticksToPrice(z.highTicks)}] (${z.state})`;
}
