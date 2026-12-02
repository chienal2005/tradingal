import {
  getSessionPhase,
  isContinuousSession,
  ticksToPrice,
  toVnDateParts,
  type BookState,
  type DataQualityFlag,
  type EventEnvelope,
  type FeatureValue,
  type MarketSnapshot,
  type RunMode,
} from '../domain/index.js';
import { BarAggregator } from './bars.js';
import {
  computeBollingerSqueeze,
  computeEfficiencyRatio,
  computeLatestEma,
  computeMacd,
  computeSma,
  computeWilderAtr,
  computeWilderRsi,
} from './indicators.js';
import { classifyAggressor, MicroTapeTracker, OrderBookTracker } from './microstructure.js';

export interface StateStoreConfig {
  readonly mode: RunMode;
  readonly primarySymbol: string;
  readonly maxAgeF1Ms?: number;
  readonly maxAgeCashMs?: number;
  readonly featureVersion?: string;
}

/**
 * Causal MarketStateStore (A01/A02):
 * Produces immutable MarketSnapshots from EventEnvelopes with zero look-ahead.
 */
export class MarketStateStore {
  private readonly cfg: Required<StateStoreConfig>;
  private readonly bars1m = new BarAggregator('1m');
  private readonly bars5m = new BarAggregator('5m');
  private readonly bookTracker = new OrderBookTracker(60_000);
  private readonly tapeTracker = new MicroTapeTracker(60_000);

  private snapshotSeq = 0;
  private lastPriceTicks: number | null = null;
  private lastTradeTs: number | null = null;
  private currentBook: BookState | null = null;
  private lastVn30Value: number | null = null;
  private lastVn30Ts: number | null = null;
  private lastBreadth: number | null = null;

  private sessionDayStr: string | null = null;
  private vwapNum = 0;
  private vwapDen = 0;
  private cvd = 0;
  private lastBookMetrics = {
    valid: false,
    spreadTicks: null as number | null,
    midTicks: null as number | null,
    micropriceTicks: null as number | null,
    queueImbalance: null as number | null,
    ofiWindow: 0,
  };
  private lastTape = {
    asOf: 0,
    windowSec: 60,
    buyVol: 0,
    sellVol: 0,
    unknownVol: 0,
    delta: 0,
    imbalance: 0,
    tradeCount: 0,
    flipRate: 0,
    priceMoveTicks: 0,
    phase: 'IDLE' as const,
  };

  constructor(cfg: StateStoreConfig) {
    this.cfg = {
      mode: cfg.mode,
      primarySymbol: cfg.primarySymbol,
      maxAgeF1Ms: cfg.maxAgeF1Ms ?? 15_000,
      maxAgeCashMs: cfg.maxAgeCashMs ?? 10_000,
      featureVersion: cfg.featureVersion ?? 'features-v1.0',
    };
  }

  apply(event: EventEnvelope): MarketSnapshot {
    const asOf = event.receivedTs;
    const phase = getSessionPhase(asOf);
    const vnDay = toVnDateParts(asOf).dateStr;

    if (this.sessionDayStr !== vnDay) {
      this.sessionDayStr = vnDay;
      this.vwapNum = 0;
      this.vwapDen = 0;
      this.cvd = 0;
      this.bookTracker.reset();
    }

    const hasGap = event.quality.includes('GAP');

    if (event.payload.kind === 'INDEX' && event.symbol === 'VN30') {
      this.lastVn30Value = event.payload.value;
      this.lastVn30Ts = asOf;
      if (event.payload.advances !== undefined && event.payload.declines !== undefined) {
        const total =
          event.payload.advances + event.payload.declines + (event.payload.noChange ?? 0);
        this.lastBreadth = total > 0 ? (event.payload.advances - event.payload.declines) / total : null;
      }
    } else if (event.symbol === this.cfg.primarySymbol) {
      if (event.payload.kind === 'QUOTE') {
        const bids = event.payload.bidLevels;
        const asks = event.payload.askLevels;
        const bestBid = bids[0]?.priceTicks;
        const bestAsk = asks[0]?.priceTicks;
        const crossed = bestBid !== undefined && bestAsk !== undefined && bestBid > bestAsk;
        const locked = bestBid !== undefined && bestAsk !== undefined && bestBid === bestAsk;
        this.currentBook = {
          symbol: event.symbol,
          asOf,
          bidLevels: bids,
          askLevels: asks,
          crossed,
          locked,
          stale: false,
        };
        this.lastBookMetrics = this.bookTracker.onBook(this.currentBook, hasGap);
      } else if (event.payload.kind === 'TRADE') {
        const { aggressor } = classifyAggressor({
          explicitSide: event.payload.aggressor,
          priceTicks: event.payload.priceTicks,
          book: this.currentBook,
          prevTradeTicks: this.lastPriceTicks,
          isContinuous: isContinuousSession(phase),
          bookMaxAgeMs: this.cfg.maxAgeF1Ms,
          nowMs: asOf,
        });

        this.lastPriceTicks = event.payload.priceTicks;
        this.lastTradeTs = asOf;
        this.vwapNum += event.payload.priceTicks * event.payload.qty;
        this.vwapDen += event.payload.qty;
        if (aggressor === 'BUY') this.cvd += event.payload.qty;
        else if (aggressor === 'SELL') this.cvd -= event.payload.qty;

        this.bars1m.onTrade(event.symbol, asOf, event.payload.priceTicks, event.payload.qty, aggressor);
        this.bars5m.onTrade(event.symbol, asOf, event.payload.priceTicks, event.payload.qty, aggressor);
        this.lastTape = {
          ...this.tapeTracker.onTrade(asOf, event.payload.priceTicks, event.payload.qty, aggressor),
        } as typeof this.lastTape;
      }
    }

    // Causal join F1 & VN30 (A02)
    const qualityFlags = new Set<DataQualityFlag>(event.quality);
    let basisPoints: number | null = null;
    let basisQuality: DataQualityFlag = 'UNKNOWN';

    const f1Fresh = this.lastTradeTs !== null && asOf - this.lastTradeTs <= this.cfg.maxAgeF1Ms;
    const vn30Fresh = this.lastVn30Ts !== null && asOf - this.lastVn30Ts <= this.cfg.maxAgeCashMs;

    if (!f1Fresh && this.lastTradeTs !== null) {
      qualityFlags.add('STALE');
    }
    if (this.lastPriceTicks !== null && this.lastVn30Value !== null) {
      if (f1Fresh && vn30Fresh) {
        basisPoints = Number((ticksToPrice(this.lastPriceTicks) - this.lastVn30Value).toFixed(2));
        basisQuality = 'VALID';
      } else {
        basisQuality = 'STALE';
        qualityFlags.add('STALE');
      }
    }

    const closed1m = this.bars1m.getClosedBars();
    const closes1m = closed1m.map((b) => ticksToPrice(b.closeTicks));
    const vwapTicks = this.vwapDen > 0 ? Math.round(this.vwapNum / this.vwapDen) : null;

    const features = this.buildFeatures(asOf, closed1m, closes1m);
    this.snapshotSeq += 1;

    return Object.freeze({
      snapshotId: `snap-${this.snapshotSeq}-${asOf}`,
      schemaVersion: '1.0',
      mode: this.cfg.mode,
      symbol: this.cfg.primarySymbol,
      asOf,
      watermarkTs: asOf,
      sessionPhase: phase,
      featureVersion: this.cfg.featureVersion,
      lastPriceTicks: this.lastPriceTicks,
      lastTradeTs: this.lastTradeTs,
      book: this.currentBook,
      bars1m: closed1m,
      currentBar1m: this.bars1m.getCurrentBar(),
      vwapTicks,
      vn30Value: this.lastVn30Value,
      vn30AsOf: this.lastVn30Ts,
      basisPoints,
      basisQuality,
      breadth: this.lastBreadth,
      qualityFlags: [...qualityFlags],
      features,
    });
  }

  private buildFeatures(
    asOf: number,
    closed1m: readonly ReturnType<BarAggregator['getClosedBars']>[number][],
    closes1m: readonly number[],
  ): Readonly<Record<string, FeatureValue>> {
    const fv = (
      value: number | null,
      window: string,
      warmupCount: number,
      unit: string,
      source: string,
    ): FeatureValue => ({
      value,
      asOf,
      window,
      validity: value === null ? 'WARMUP' : 'VALID',
      source,
      version: this.cfg.featureVersion,
      warmupCount,
      unit,
    });

    const ema9 = computeLatestEma(closes1m, 9);
    const ema20 = computeLatestEma(closes1m, 20);
    const ema26 = computeLatestEma(closes1m, 26);
    const sma20 = computeSma(closes1m, 20);
    const rsi14 = computeWilderRsi(closes1m, 14);
    const atr14 = computeWilderAtr(closed1m, 14);
    const macd = computeMacd(closes1m, 12, 26, 9);
    const er10 = computeEfficiencyRatio(closes1m, 10);
    const squeeze = computeBollingerSqueeze(closes1m, closed1m, 20, 2, 1.5);

    return Object.freeze({
      ema9_1m: fv(ema9, '1m', 9, 'points', 'bars1m_closed'),
      ema20_1m: fv(ema20, '1m', 20, 'points', 'bars1m_closed'),
      ema26_1m: fv(ema26, '1m', 26, 'points', 'bars1m_closed'),
      sma20_1m: fv(sma20, '1m', 20, 'points', 'bars1m_closed'),
      rsi14_1m: fv(rsi14, '1m', 15, 'index', 'bars1m_closed'),
      atr14_1m: fv(atr14, '1m', 15, 'points', 'bars1m_closed'),
      macd_hist_1m: fv(macd?.histogram ?? null, '1m', 35, 'points', 'bars1m_closed'),
      efficiency_10_1m: fv(er10, '1m', 11, 'ratio', 'bars1m_closed'),
      bb_squeeze_1m: fv(squeeze ? (squeeze.squeeze ? 1 : 0) : null, '1m', 20, 'flag', 'bars1m_closed'),
      tape_delta_60s: fv(this.lastTape.delta, '60s', 1, 'contracts', 'micro_tape'),
      tape_imbalance_60s: fv(this.lastTape.imbalance, '60s', 1, 'ratio', 'micro_tape'),
      tape_flip_rate_60s: fv(this.lastTape.flipRate, '60s', 2, 'ratio', 'micro_tape'),
      cvd_session: fv(this.cvd, 'session', 1, 'contracts', 'order_flow'),
      book_qi: fv(this.lastBookMetrics.queueImbalance, 'L1', 1, 'ratio', 'order_book'),
      book_ofi_60s: fv(this.lastBookMetrics.ofiWindow, '60s', 2, 'contracts', 'order_book'),
      book_spread_ticks: fv(this.lastBookMetrics.spreadTicks, 'L1', 1, 'ticks', 'order_book'),
      book_microprice_ticks: fv(this.lastBookMetrics.micropriceTicks, 'L1', 1, 'ticks', 'order_book'),
    });
  }
}
