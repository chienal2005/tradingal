import { ticksToPrice, type Detector, type Evidence, type MarketSnapshot } from '../domain/index.js';

export type EffortResultState =
  | 'SELL_ABSORPTION_CANDIDATE'
  | 'BUY_ABSORPTION_CANDIDATE'
  | 'SUPPLY_EXHAUSTION_CANDIDATE'
  | 'DEMAND_EXHAUSTION_CANDIDATE'
  | 'LOW_VOLUME_RALLY'
  | 'LOW_VOLUME_DECLINE'
  | 'UP_EXPANSION'
  | 'DOWN_EXPANSION'
  | 'BALANCED';

/**
 * Effort vs Result Detector (upgraded from D:\2026\c EffortResultEngine):
 * Evaluates closed/current 1m bar volume effort relative to rolling median baseline
 * against net price displacement.
 */
export class EffortResultDetector implements Detector {
  readonly id = 'detector-effort-result';
  readonly version = '1.0.0';

  evaluate(snapshot: MarketSnapshot): Evidence[] {
    const bars = snapshot.bars1m;
    if (bars.length < 6) return [];

    const latest = bars[bars.length - 1];
    const baselineSlice = bars.slice(-21, -1);
    if (baselineSlice.length === 0) return [];

    const sortedVols = baselineSlice.map((b) => b.volume).sort((a, b) => a - b);
    const baselineVol = sortedVols[Math.floor(sortedVols.length / 2)] || 1;
    const volRatio = latest.volume / Math.max(1, baselineVol);

    const priceDelta = ticksToPrice(latest.closeTicks) - ticksToPrice(latest.openTicks);
    const absMove = Math.abs(priceDelta);

    let state: EffortResultState = 'BALANCED';
    let side: Evidence['side'] = 'NEUTRAL';
    let rawScore = 0.5;

    if (volRatio >= 1.5 && absMove < 1.0) {
      if (priceDelta <= 0) {
        state = 'SELL_ABSORPTION_CANDIDATE';
        side = 'LONG';
      } else {
        state = 'BUY_ABSORPTION_CANDIDATE';
        side = 'SHORT';
      }
      rawScore = Math.min(0.9, 0.5 + volRatio * 0.12);
    } else if (volRatio >= 1.5 && absMove >= 2.0) {
      if (priceDelta > 0) {
        state = 'UP_EXPANSION';
        side = 'LONG';
      } else {
        state = 'DOWN_EXPANSION';
        side = 'SHORT';
      }
      rawScore = Math.min(0.95, 0.6 + volRatio * 0.1);
    } else if (volRatio < 0.7 && absMove >= 1.2) {
      state = priceDelta > 0 ? 'LOW_VOLUME_RALLY' : 'LOW_VOLUME_DECLINE';
      side = 'NEUTRAL';
      rawScore = 0.6;
    }

    if (state === 'BALANCED') return [];

    return [
      {
        id: `ev-${this.id}-${snapshot.asOf}`,
        detectorId: this.id,
        detectorVersion: this.version,
        asOf: snapshot.asOf,
        state,
        side,
        evidenceIds: [snapshot.snapshotId],
        counterEvidenceIds: [],
        missingFields: [],
        invalidation: ['volume_reversal_next_bar'],
        expiresAt: snapshot.asOf + 60_000,
        rawScore,
        calibratedProbability: null,
        metadata: {
          volRatio: Number(volRatio.toFixed(2)),
          priceDelta: Number(priceDelta.toFixed(2)),
          baselineVol,
        },
      },
    ];
  }
}
