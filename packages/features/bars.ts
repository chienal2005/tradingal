import { getSessionPhase, toVnDateParts, type AggressorSide, type Bar } from '../domain/index.js';

export type BarTimeframe = Bar['timeframe'];

const TIMEFRAME_MS: Record<Exclude<BarTimeframe, 'D'>, number> = {
  '1s': 1_000,
  '5s': 5_000,
  '15s': 15_000,
  '30s': 30_000,
  '1m': 60_000,
  '3m': 180_000,
  '5m': 300_000,
  '15m': 900_000,
  '30m': 1_800_000,
  '1H': 3_600_000,
};

function bucketOpenTs(tsMs: number, tf: BarTimeframe): { openTs: number; closeTs: number } {
  if (tf === 'D') {
    const p = toVnDateParts(tsMs);
    const openTs = Date.parse(`${p.dateStr}T08:45:00+07:00`);
    const closeTs = Date.parse(`${p.dateStr}T14:45:00+07:00`);
    return { openTs, closeTs };
  }
  const width = TIMEFRAME_MS[tf];
  const openTs = Math.floor(tsMs / width) * width;
  return { openTs, closeTs: openTs + width };
}

interface MutableBar {
  symbol: string;
  timeframe: BarTimeframe;
  openTs: number;
  closeTs: number;
  openTicks: number;
  highTicks: number;
  lowTicks: number;
  closeTicks: number;
  volume: number;
  tradeCount: number;
  buyVolume: number;
  sellVolume: number;
  unknownVolume: number;
  partial: boolean;
  version: number;
  sessionGroup: string;
}

function sessionGroupKey(tsMs: number): string {
  const p = toVnDateParts(tsMs);
  const phase = getSessionPhase(tsMs);
  if (phase === 'CONTINUOUS_MORNING' || phase === 'ATO') return `${p.dateStr}-AM`;
  if (phase === 'CONTINUOUS_AFTERNOON' || phase === 'ATC') return `${p.dateStr}-PM`;
  return `${p.dateStr}-${phase}`;
}

/**
 * Causal bar aggregator that never merges across lunch break or trading days,
 * marks open bars as `partial: true`, and supports late-event revision versioning.
 */
export class BarAggregator {
  private readonly tf: BarTimeframe;
  private readonly closedBars: Bar[] = [];
  private current: MutableBar | null = null;
  private readonly maxClosedHistory: number;

  constructor(timeframe: BarTimeframe, maxClosedHistory: number = 2000) {
    this.tf = timeframe;
    this.maxClosedHistory = maxClosedHistory;
  }

  onTrade(
    symbol: string,
    tsMs: number,
    priceTicks: number,
    qty: number,
    aggressor: AggressorSide,
  ): { closed: Bar | null; current: Bar } {
    const { openTs, closeTs } = bucketOpenTs(tsMs, this.tf);
    const sGroup = sessionGroupKey(tsMs);
    let closed: Bar | null = null;

    if (
      this.current &&
      (this.current.symbol !== symbol ||
        this.current.openTs !== openTs ||
        (this.tf !== 'D' && this.current.sessionGroup !== sGroup))
    ) {
      closed = Object.freeze({
        symbol: this.current.symbol,
        timeframe: this.current.timeframe,
        openTs: this.current.openTs,
        closeTs: this.current.closeTs,
        openTicks: this.current.openTicks,
        highTicks: this.current.highTicks,
        lowTicks: this.current.lowTicks,
        closeTicks: this.current.closeTicks,
        volume: this.current.volume,
        tradeCount: this.current.tradeCount,
        buyVolume: this.current.buyVolume,
        sellVolume: this.current.sellVolume,
        unknownVolume: this.current.unknownVolume,
        partial: false,
        version: this.current.version,
      });
      this.closedBars.push(closed);
      if (this.closedBars.length > this.maxClosedHistory) {
        this.closedBars.shift();
      }
      this.current = null;
    }

    if (!this.current) {
      this.current = {
        symbol,
        timeframe: this.tf,
        openTs,
        closeTs,
        openTicks: priceTicks,
        highTicks: priceTicks,
        lowTicks: priceTicks,
        closeTicks: priceTicks,
        volume: qty,
        tradeCount: 1,
        buyVolume: aggressor === 'BUY' ? qty : 0,
        sellVolume: aggressor === 'SELL' ? qty : 0,
        unknownVolume: aggressor === 'UNKNOWN' ? qty : 0,
        partial: true,
        version: 1,
        sessionGroup: sGroup,
      };
    } else {
      this.current.highTicks = Math.max(this.current.highTicks, priceTicks);
      this.current.lowTicks = Math.min(this.current.lowTicks, priceTicks);
      this.current.closeTicks = priceTicks;
      this.current.volume += qty;
      this.current.tradeCount += 1;
      if (aggressor === 'BUY') this.current.buyVolume += qty;
      else if (aggressor === 'SELL') this.current.sellVolume += qty;
      else this.current.unknownVolume += qty;
      this.current.version += 1;
    }

    const currentSnapshot: Bar = Object.freeze({
      symbol: this.current.symbol,
      timeframe: this.current.timeframe,
      openTs: this.current.openTs,
      closeTs: this.current.closeTs,
      openTicks: this.current.openTicks,
      highTicks: this.current.highTicks,
      lowTicks: this.current.lowTicks,
      closeTicks: this.current.closeTicks,
      volume: this.current.volume,
      tradeCount: this.current.tradeCount,
      buyVolume: this.current.buyVolume,
      sellVolume: this.current.sellVolume,
      unknownVolume: this.current.unknownVolume,
      partial: true,
      version: this.current.version,
    });

    return { closed, current: currentSnapshot };
  }

  getClosedBars(): readonly Bar[] {
    return this.closedBars;
  }

  getCurrentBar(): Bar | null {
    if (!this.current) return null;
    return {
      symbol: this.current.symbol,
      timeframe: this.current.timeframe,
      openTs: this.current.openTs,
      closeTs: this.current.closeTs,
      openTicks: this.current.openTicks,
      highTicks: this.current.highTicks,
      lowTicks: this.current.lowTicks,
      closeTicks: this.current.closeTicks,
      volume: this.current.volume,
      tradeCount: this.current.tradeCount,
      buyVolume: this.current.buyVolume,
      sellVolume: this.current.sellVolume,
      unknownVolume: this.current.unknownVolume,
      partial: true,
      version: this.current.version,
    };
  }
}
