import { ticksToPrice, type Bar } from '../domain/index.js';

/**
 * Compute Simple Moving Average of the last `period` numbers; returns null during warmup.
 */
export function computeSma(values: readonly number[], period: number): number | null {
  if (period <= 0 || values.length < period) return null;
  let sum = 0;
  for (let i = values.length - period; i < values.length; i++) {
    sum += values[i];
  }
  return sum / period;
}

/**
 * Compute Exponential Moving Average series seeded by SMA(period), matching TA-Lib convention.
 * Returns null for indices < period - 1.
 */
export function computeEmaSeries(values: readonly number[], period: number): Array<number | null> {
  const out: Array<number | null> = new Array(values.length).fill(null);
  if (period <= 0 || values.length < period) return out;
  const alpha = 2 / (period + 1);
  let sum = 0;
  for (let i = 0; i < period; i++) sum += values[i];
  let ema = sum / period;
  out[period - 1] = ema;
  for (let i = period; i < values.length; i++) {
    ema = alpha * values[i] + (1 - alpha) * ema;
    out[i] = ema;
  }
  return out;
}

export function computeLatestEma(values: readonly number[], period: number): number | null {
  const s = computeEmaSeries(values, period);
  return s.length > 0 ? s[s.length - 1] : null;
}

export interface MacdResult {
  readonly macd: number;
  readonly signal: number;
  readonly histogram: number;
}

export function computeMacd(
  closes: readonly number[],
  fast: number = 12,
  slow: number = 26,
  signalPeriod: number = 9,
): MacdResult | null {
  const emaFast = computeEmaSeries(closes, fast);
  const emaSlow = computeEmaSeries(closes, slow);
  const macdLine: number[] = [];
  for (let i = 0; i < closes.length; i++) {
    const f = emaFast[i];
    const s = emaSlow[i];
    if (f !== null && s !== null) {
      macdLine.push(f - s);
    }
  }
  if (macdLine.length < signalPeriod) return null;
  const sigSeries = computeEmaSeries(macdLine, signalPeriod);
  const lastSignal = sigSeries[sigSeries.length - 1];
  const lastMacd = macdLine[macdLine.length - 1];
  if (lastSignal === null) return null;
  return {
    macd: lastMacd,
    signal: lastSignal,
    histogram: lastMacd - lastSignal,
  };
}

/**
 * Wilder RSI (alpha = 1/period). Handles flat/zero-loss series safely without NaN.
 */
export function computeWilderRsi(closes: readonly number[], period: number = 14): number | null {
  if (period <= 0 || closes.length < period + 1) return null;

  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) avgGain += diff;
    else avgLoss += -diff;
  }
  avgGain /= period;
  avgLoss /= period;

  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
  }

  if (avgGain === 0 && avgLoss === 0) return 50;
  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

/**
 * Wilder True Range and ATR in index points computed strictly on closed bars.
 */
export function computeWilderAtr(bars: readonly Bar[], period: number = 14): number | null {
  if (period <= 0 || bars.length < period + 1) return null;
  const trs: number[] = [];
  for (let i = 1; i < bars.length; i++) {
    const h = ticksToPrice(bars[i].highTicks);
    const l = ticksToPrice(bars[i].lowTicks);
    const prevC = ticksToPrice(bars[i - 1].closeTicks);
    const tr = Math.max(h - l, Math.abs(h - prevC), Math.abs(l - prevC));
    trs.push(tr);
  }
  if (trs.length < period) return null;
  let atr = 0;
  for (let i = 0; i < period; i++) atr += trs[i];
  atr /= period;
  for (let i = period; i < trs.length; i++) {
    atr = (atr * (period - 1) + trs[i]) / period;
  }
  return atr;
}

export interface BollingerResult {
  readonly mid: number;
  readonly upper: number;
  readonly lower: number;
  readonly width: number;
  readonly percentB: number | null;
}

export function computeBollingerBands(
  closes: readonly number[],
  period: number = 20,
  k: number = 2,
): BollingerResult | null {
  if (period <= 0 || closes.length < period) return null;
  const slice = closes.slice(-period);
  const mid = slice.reduce((a, b) => a + b, 0) / period;
  const variance = slice.reduce((acc, v) => acc + (v - mid) ** 2, 0) / period;
  const std = Math.sqrt(variance);
  const upper = mid + k * std;
  const lower = mid - k * std;
  const width = mid > 0 ? (upper - lower) / mid : 0;
  const last = slice[slice.length - 1];
  const percentB = upper > lower ? (last - lower) / (upper - lower) : null;
  return { mid, upper, lower, width, percentB };
}

export function computeEfficiencyRatio(closes: readonly number[], lookback: number = 10): number | null {
  if (lookback <= 0 || closes.length < lookback + 1) return null;
  const start = closes.length - 1 - lookback;
  const netMove = Math.abs(closes[closes.length - 1] - closes[start]);
  let pathSum = 0;
  for (let i = start + 1; i < closes.length; i++) {
    pathSum += Math.abs(closes[i] - closes[i - 1]);
  }
  if (pathSum === 0) return 0;
  return netMove / pathSum;
}

export function computeBollingerSqueeze(
  closes: readonly number[],
  bars: readonly Bar[],
  period: number = 20,
  bbK: number = 2,
  kcK: number = 1.5,
): { squeeze: boolean; bb: BollingerResult; kcUpper: number; kcLower: number } | null {
  const bb = computeBollingerBands(closes, period, bbK);
  const ema = computeLatestEma(closes, period);
  const atr = computeWilderAtr(bars, period);
  if (!bb || ema === null || atr === null) return null;
  const kcUpper = ema + kcK * atr;
  const kcLower = ema - kcK * atr;
  return {
    squeeze: bb.upper < kcUpper && bb.lower > kcLower,
    bb,
    kcUpper,
    kcLower,
  };
}
