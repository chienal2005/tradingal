import { isContinuousSession, ticksToPrice, type Detector, type Evidence, type MarketSnapshot } from '../domain/index.js';

export type MarketRegimeLabel =
  | 'TREND_UP'
  | 'TREND_DOWN'
  | 'RANGE'
  | 'COMPRESSION'
  | 'EXPANSION'
  | 'TRANSITION'
  | 'THIN_NOISY'
  | 'AUCTION'
  | 'UNKNOWN';

export interface CusumRegimeConfig {
  readonly cusumK?: number;
  readonly cusumH?: number;
  readonly minSigmaPoints?: number;
}

/**
 * Online Regime & CUSUM Change-Point Detector (A17).
 * Strictly causal: uses past return mean/std and Efficiency Ratio without future smoothing.
 */
export class CusumRegimeDetector implements Detector {
  readonly id = 'detector-regime-cusum';
  readonly version = '1.0.0';

  private readonly k: number;
  private readonly h: number;
  private readonly minSigma: number;
  private lastCloseCount = 0;
  private readonly returnsHistory: number[] = [];
  private gPos = 0;
  private gNeg = 0;
  private currentRegime: MarketRegimeLabel = 'UNKNOWN';

  constructor(cfg: CusumRegimeConfig = {}) {
    this.k = cfg.cusumK ?? 0.5;
    this.h = cfg.cusumH ?? 3.5;
    this.minSigma = cfg.minSigmaPoints ?? 0.2;
  }

  getRegime(): MarketRegimeLabel {
    return this.currentRegime;
  }

  evaluate(snapshot: MarketSnapshot): Evidence[] {
    if (!isContinuousSession(snapshot.sessionPhase)) {
      this.currentRegime = 'AUCTION';
      return [this.buildEvidence(snapshot, 'AUCTION', 'NEUTRAL', 1, false)];
    }

    if (snapshot.qualityFlags.includes('STALE') || snapshot.qualityFlags.includes('GAP')) {
      this.currentRegime = 'UNKNOWN';
      return [this.buildEvidence(snapshot, 'UNKNOWN', 'NEUTRAL', 0, false)];
    }

    const bars = snapshot.bars1m;
    let shiftTriggered = false;

    if (bars.length > this.lastCloseCount && bars.length >= 2) {
      for (let i = Math.max(1, this.lastCloseCount); i < bars.length; i++) {
        const prev = ticksToPrice(bars[i - 1].closeTicks);
        const curr = ticksToPrice(bars[i].closeTicks);
        const ret = curr - prev;

        if (this.returnsHistory.length >= 10) {
          const mean =
            this.returnsHistory.reduce((a, b) => a + b, 0) / this.returnsHistory.length;
          const variance =
            this.returnsHistory.reduce((acc, r) => acc + (r - mean) ** 2, 0) /
            this.returnsHistory.length;
          const sigma = Math.max(this.minSigma, Math.sqrt(variance));
          const z = (ret - mean) / sigma;
          this.gPos = Math.max(0, this.gPos + z - this.k);
          this.gNeg = Math.max(0, this.gNeg - z - this.k);
          if (Math.max(this.gPos, this.gNeg) > this.h) {
            shiftTriggered = true;
            this.gPos = 0;
            this.gNeg = 0;
          }
        }
        this.returnsHistory.push(ret);
        if (this.returnsHistory.length > 60) {
          this.returnsHistory.shift();
        }
      }
      this.lastCloseCount = bars.length;
    }

    const er = snapshot.features.efficiency_10_1m?.value ?? null;
    const squeeze = snapshot.features.bb_squeeze_1m?.value ?? null;
    const ema9 = snapshot.features.ema9_1m?.value ?? null;
    const ema26 = snapshot.features.ema26_1m?.value ?? null;
    const spreadTicks = snapshot.features.book_spread_ticks?.value ?? null;

    if (spreadTicks !== null && spreadTicks >= 6) {
      this.currentRegime = 'THIN_NOISY';
    } else if (shiftTriggered) {
      this.currentRegime = 'TRANSITION';
    } else if (squeeze === 1) {
      this.currentRegime = 'COMPRESSION';
    } else if (er !== null && er >= 0.55 && ema9 !== null && ema26 !== null) {
      this.currentRegime = ema9 >= ema26 ? 'TREND_UP' : 'TREND_DOWN';
    } else if (er !== null && er < 0.3) {
      this.currentRegime = 'RANGE';
    } else if (this.currentRegime === 'UNKNOWN' && bars.length >= 5) {
      this.currentRegime = 'RANGE';
    }

    const side: Evidence['side'] =
      this.currentRegime === 'TREND_UP'
        ? 'LONG'
        : this.currentRegime === 'TREND_DOWN'
          ? 'SHORT'
          : 'NEUTRAL';

    return [this.buildEvidence(snapshot, this.currentRegime, side, er ?? 0.5, shiftTriggered)];
  }

  private buildEvidence(
    snapshot: MarketSnapshot,
    regime: MarketRegimeLabel,
    side: Evidence['side'],
    rawScore: number,
    shiftTriggered: boolean,
  ): Evidence {
    return {
      id: `ev-${this.id}-${snapshot.asOf}`,
      detectorId: this.id,
      detectorVersion: this.version,
      asOf: snapshot.asOf,
      state: regime,
      side,
      evidenceIds: [snapshot.snapshotId],
      counterEvidenceIds: [],
      missingFields: [],
      invalidation: ['cusum_regime_shift'],
      expiresAt: snapshot.asOf + 60_000,
      rawScore,
      calibratedProbability: null,
      metadata: {
        regime,
        shiftTriggered,
      },
    };
  }
}
