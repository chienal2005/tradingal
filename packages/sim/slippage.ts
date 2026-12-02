import {
  CONTRACT_MULTIPLIER_VND,
  TICKS_PER_POINT,
  ticksToPrice,
  type BookLevel,
  type BookState,
  type OrderSide,
} from '../domain/index.js';

export interface WalkBookFillLeg {
  readonly priceTicks: number;
  readonly qty: number;
}

export interface WalkBookResult {
  readonly filledQty: number;
  readonly remainingQty: number;
  readonly vwapPrice: number | null;
  readonly vwapTicks: number | null;
  readonly slippagePointsVsBestArrival: number | null;
  readonly slippageVndVsBestArrival: number;
  readonly legs: readonly WalkBookFillLeg[];
}

/**
 * Dynamic Book-Walking Slippage Model (B07):
 * Walks observable executable levels up to `limitPriceTicks` (if specified),
 * never extrapolating depth beyond the feed.
 */
export function walkBookForOrder(params: {
  book: BookState | null;
  side: OrderSide;
  quantity: number;
  limitPriceTicks?: number | null;
  depthHaircut?: number;
}): WalkBookResult {
  const { book, side, quantity, limitPriceTicks = null, depthHaircut = 1.0 } = params;
  if (!book || book.stale || book.crossed || quantity <= 0) {
    return {
      filledQty: 0,
      remainingQty: quantity,
      vwapPrice: null,
      vwapTicks: null,
      slippagePointsVsBestArrival: null,
      slippageVndVsBestArrival: 0,
      legs: [],
    };
  }

  const levels: readonly BookLevel[] = side === 'BUY' ? book.askLevels : book.bidLevels;
  if (levels.length === 0) {
    return {
      filledQty: 0,
      remainingQty: quantity,
      vwapPrice: null,
      vwapTicks: null,
      slippagePointsVsBestArrival: null,
      slippageVndVsBestArrival: 0,
      legs: [],
    };
  }

  const bestArrivalTicks = levels[0].priceTicks;
  let remaining = quantity;
  const legs: WalkBookFillLeg[] = [];
  let notionalTicksQty = 0;
  let filledQty = 0;

  for (const level of levels) {
    if (remaining === 0) break;
    if (limitPriceTicks !== null) {
      if (side === 'BUY' && level.priceTicks > limitPriceTicks) break;
      if (side === 'SELL' && level.priceTicks < limitPriceTicks) break;
    }

    const effectiveQty = Math.floor(level.qty * depthHaircut);
    if (effectiveQty <= 0) continue;

    const fill = Math.min(remaining, effectiveQty);
    legs.push({ priceTicks: level.priceTicks, qty: fill });
    filledQty += fill;
    notionalTicksQty += level.priceTicks * fill;
    remaining -= fill;
  }

  if (filledQty === 0) {
    return {
      filledQty: 0,
      remainingQty: remaining,
      vwapPrice: null,
      vwapTicks: null,
      slippagePointsVsBestArrival: null,
      slippageVndVsBestArrival: 0,
      legs: [],
    };
  }

  const vwapTicksExact = notionalTicksQty / filledQty;
  const vwapPrice = Number((vwapTicksExact / TICKS_PER_POINT).toFixed(4));
  const bestArrivalPrice = ticksToPrice(bestArrivalTicks);
  const slippagePointsVsBestArrival =
    side === 'BUY'
      ? Number((vwapPrice - bestArrivalPrice).toFixed(4))
      : Number((bestArrivalPrice - vwapPrice).toFixed(4));
  const slippageVndVsBestArrival = Math.round(
    slippagePointsVsBestArrival * filledQty * CONTRACT_MULTIPLIER_VND,
  );

  return {
    filledQty,
    remainingQty: remaining,
    vwapPrice,
    vwapTicks: Math.round(vwapTicksExact),
    slippagePointsVsBestArrival,
    slippageVndVsBestArrival,
    legs,
  };
}
