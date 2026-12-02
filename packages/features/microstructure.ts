import type { AggressorSide, BookLevel, BookState } from '../domain/index.js';

/**
 * Quote-rule + tick-rule aggressor classification (A12).
 * Never guesses aggressor when quote is missing/stale/crossed or during auction.
 */
export function classifyAggressor(params: {
  explicitSide: AggressorSide;
  priceTicks: number;
  book: BookState | null;
  prevTradeTicks: number | null;
  isContinuous: boolean;
  bookMaxAgeMs: number;
  nowMs: number;
}): { aggressor: AggressorSide; inferred: boolean } {
  const { explicitSide, priceTicks, book, prevTradeTicks, isContinuous, bookMaxAgeMs, nowMs } = params;
  if (explicitSide === 'BUY' || explicitSide === 'SELL') {
    return { aggressor: explicitSide, inferred: false };
  }
  if (!isContinuous) {
    return { aggressor: 'UNKNOWN', inferred: false };
  }
  if (book && !book.stale && !book.crossed && nowMs - book.asOf <= bookMaxAgeMs) {
    const bestBid = book.bidLevels[0]?.priceTicks;
    const bestAsk = book.askLevels[0]?.priceTicks;
    if (bestAsk !== undefined && priceTicks >= bestAsk) {
      return { aggressor: 'BUY', inferred: true };
    }
    if (bestBid !== undefined && priceTicks <= bestBid) {
      return { aggressor: 'SELL', inferred: true };
    }
  }
  if (prevTradeTicks !== null) {
    if (priceTicks > prevTradeTicks) return { aggressor: 'BUY', inferred: true };
    if (priceTicks < prevTradeTicks) return { aggressor: 'SELL', inferred: true };
  }
  return { aggressor: 'UNKNOWN', inferred: false };
}

export interface BookMetrics {
  readonly valid: boolean;
  readonly spreadTicks: number | null;
  readonly midTicks: number | null;
  readonly micropriceTicks: number | null;
  readonly queueImbalance: number | null;
  readonly ofiWindow: number;
}

/**
 * Order book tracker with Cont-Kukanov-Stoikov OFI (A13).
 * Resets OFI cleanly on gap/crossed/empty book.
 */
export class OrderBookTracker {
  private prevBestBid: BookLevel | null = null;
  private prevBestAsk: BookLevel | null = null;
  private readonly ofiHistory: Array<{ ts: number; value: number }> = [];
  private readonly windowMs: number;

  constructor(windowMs: number = 60_000) {
    this.windowMs = windowMs;
  }

  reset(): void {
    this.prevBestBid = null;
    this.prevBestAsk = null;
    this.ofiHistory.length = 0;
  }

  onBook(book: BookState, hasGap: boolean = false): BookMetrics {
    if (hasGap || book.crossed || book.stale || book.bidLevels.length === 0 || book.askLevels.length === 0) {
      this.reset();
      return {
        valid: false,
        spreadTicks: null,
        midTicks: null,
        micropriceTicks: null,
        queueImbalance: null,
        ofiWindow: 0,
      };
    }

    const bestBid = book.bidLevels[0];
    const bestAsk = book.askLevels[0];
    const qb = bestBid.qty;
    const qa = bestAsk.qty;
    const spreadTicks = bestAsk.priceTicks - bestBid.priceTicks;
    const midTicks = (bestAsk.priceTicks + bestBid.priceTicks) / 2;
    const denom = qb + qa;
    const queueImbalance = denom > 0 ? (qb - qa) / denom : null;
    const micropriceTicks = denom > 0 ? (bestAsk.priceTicks * qb + bestBid.priceTicks * qa) / denom : null;

    if (this.prevBestBid && this.prevBestAsk) {
      const b = bestBid.priceTicks;
      const pb = this.prevBestBid.priceTicks;
      const pqb = this.prevBestBid.qty;
      const a = bestAsk.priceTicks;
      const pa = this.prevBestAsk.priceTicks;
      const pqa = this.prevBestAsk.qty;

      const bidTerm = (b >= pb ? qb : 0) - (b <= pb ? pqb : 0);
      const askTerm = (a <= pa ? qa : 0) - (a >= pa ? pqa : 0);
      const e = bidTerm - askTerm;
      this.ofiHistory.push({ ts: book.asOf, value: e });
    }

    this.prevBestBid = bestBid;
    this.prevBestAsk = bestAsk;

    const cutoff = book.asOf - this.windowMs;
    while (this.ofiHistory.length > 0 && this.ofiHistory[0].ts < cutoff) {
      this.ofiHistory.shift();
    }
    const ofiWindow = this.ofiHistory.reduce((s, x) => s + x.value, 0);

    return {
      valid: true,
      spreadTicks,
      midTicks,
      micropriceTicks,
      queueImbalance,
      ofiWindow,
    };
  }
}

export type TapePhase = 'IDLE' | 'IMPULSE' | 'STALL' | 'REVERSE' | 'RESUME';

export interface TapeSnapshot {
  readonly asOf: number;
  readonly windowSec: number;
  readonly buyVol: number;
  readonly sellVol: number;
  readonly unknownVol: number;
  readonly delta: number;
  readonly imbalance: number;
  readonly tradeCount: number;
  readonly flipRate: number;
  readonly priceMoveTicks: number;
  readonly phase: TapePhase;
}

interface TapeTradeEntry {
  ts: number;
  priceTicks: number;
  qty: number;
  side: AggressorSide;
}

/**
 * 1-minute micro-tape tracker (A12): reads intra-minute order flow velocity,
 * imbalance, alternation flip rate, and price impact.
 */
export class MicroTapeTracker {
  private readonly entries: TapeTradeEntry[] = [];
  private readonly windowMs: number;
  private phase: TapePhase = 'IDLE';

  constructor(windowMs: number = 60_000) {
    this.windowMs = windowMs;
  }

  onTrade(ts: number, priceTicks: number, qty: number, side: AggressorSide): TapeSnapshot {
    this.entries.push({ ts, priceTicks, qty, side });
    const cutoff = ts - this.windowMs;
    while (this.entries.length > 0 && this.entries[0].ts < cutoff) {
      this.entries.shift();
    }

    let buyVol = 0;
    let sellVol = 0;
    let unknownVol = 0;
    let knownPairs = 0;
    let flips = 0;
    let prevKnown: 'BUY' | 'SELL' | null = null;

    for (const e of this.entries) {
      if (e.side === 'BUY') buyVol += e.qty;
      else if (e.side === 'SELL') sellVol += e.qty;
      else unknownVol += e.qty;

      if (e.side === 'BUY' || e.side === 'SELL') {
        if (prevKnown !== null) {
          knownPairs += 1;
          if (prevKnown !== e.side) flips += 1;
        }
        prevKnown = e.side;
      }
    }

    const delta = buyVol - sellVol;
    const knownTotal = buyVol + sellVol;
    const imbalance = knownTotal > 0 ? delta / knownTotal : 0;
    const flipRate = knownPairs > 0 ? flips / knownPairs : 0;
    const firstPrice = this.entries[0]?.priceTicks ?? priceTicks;
    const priceMoveTicks = priceTicks - firstPrice;

    if (this.entries.length < 3) {
      this.phase = 'IDLE';
    } else if (Math.abs(imbalance) >= 0.35 && Math.abs(priceMoveTicks) >= 3) {
      this.phase = this.phase === 'STALL' ? 'RESUME' : 'IMPULSE';
    } else if (knownTotal >= 20 && Math.abs(imbalance) >= 0.3 && Math.abs(priceMoveTicks) <= 1) {
      this.phase = 'STALL';
    } else if (this.phase === 'STALL' && Math.sign(priceMoveTicks) !== 0 && Math.sign(delta) !== Math.sign(priceMoveTicks)) {
      this.phase = 'REVERSE';
    }

    return {
      asOf: ts,
      windowSec: Math.round(this.windowMs / 1000),
      buyVol,
      sellVol,
      unknownVol,
      delta,
      imbalance,
      tradeCount: this.entries.length,
      flipRate,
      priceMoveTicks,
      phase: this.phase,
    };
  }
}
