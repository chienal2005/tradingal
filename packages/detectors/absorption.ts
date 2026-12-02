import type { Detector, Evidence, MarketSnapshot } from '../domain/index.js';

export interface AbsorptionConfig {
  readonly minDeltaContracts?: number;
  readonly maxPriceProgressTicks?: number;
}

/**
 * Absorption & Exhaustion Detector (A14).
 * Flags when high directional executed delta fails to produce proportional price progress
 * while book/quote remains valid.
 */
export class AbsorptionDetector implements Detector {
  readonly id = 'detector-absorption';
  readonly version = '1.0.0';
  private readonly minDeltaContracts: number;
  private readonly maxPriceProgressTicks: number;

  constructor(cfg: AbsorptionConfig = {}) {
    this.minDeltaContracts = cfg.minDeltaContracts ?? 25;
    this.maxPriceProgressTicks = cfg.maxPriceProgressTicks ?? 2;
  }

  evaluate(snapshot: MarketSnapshot): Evidence[] {
    if (snapshot.lastPriceTicks === null) return [];
    const delta = snapshot.features.tape_delta_60s?.value;
    const imbalance = snapshot.features.tape_imbalance_60s?.value;
    const flipRate = snapshot.features.tape_flip_rate_60s?.value;

    if (delta === null || delta === undefined || imbalance === null || imbalance === undefined) {
      return [];
    }

    const bar = snapshot.currentBar1m;
    const rangeTicks = bar ? bar.highTicks - bar.lowTicks : 0;

    if (Math.abs(delta) >= this.minDeltaContracts && Math.abs(imbalance) >= 0.3 && rangeTicks <= this.maxPriceProgressTicks) {
      const side = delta > 0 ? 'SHORT' : 'LONG';
      return [
        {
          id: `ev-${this.id}-${snapshot.asOf}`,
          detectorId: this.id,
          detectorVersion: this.version,
          asOf: snapshot.asOf,
          state: 'ABSORPTION_CANDIDATE',
          side,
          evidenceIds: [snapshot.snapshotId],
          counterEvidenceIds: [],
          missingFields: [],
          invalidation: ['price_breakout_with_expansion'],
          expiresAt: snapshot.asOf + 60_000,
          rawScore: Math.min(1, Math.abs(delta) / (this.minDeltaContracts * 2)),
          calibratedProbability: null,
          metadata: {
            delta,
            imbalance,
            flipRate,
            rangeTicks,
          },
        },
      ];
    }

    return [];
  }
}
