import type { Detector, Evidence, MarketSnapshot } from '../domain/index.js';

export interface DoubleSweepConfig {
  readonly rangeHighTicks: number;
  readonly rangeLowTicks: number;
  readonly probeBufferTicks?: number;
  readonly reclaimWindowMs?: number;
  readonly doubleSweepWindowMs?: number;
  readonly acceptanceDwellMs?: number;
}

type SweepMachineState =
  | 'RANGE_READY'
  | 'UPPER_PROBE'
  | 'LOWER_PROBE'
  | 'UPPER_RECLAIMED'
  | 'LOWER_RECLAIMED'
  | 'DOUBLE_SWEEP'
  | 'ACCEPTED_OUTSIDE';

/**
 * Double Sweep / Two-Sided Trap Detector (A16).
 * Tracks upper/lower probes outside confirmed range edges and reclaims back inside within window T.
 * Never infers MM intent; reports observable price/flow trace only.
 */
export class DoubleSweepDetector implements Detector {
  readonly id = 'detector-double-sweep';
  readonly version = '1.0.0';

  private readonly cfg: Required<DoubleSweepConfig>;
  private state: SweepMachineState = 'RANGE_READY';
  private probeTs: number | null = null;
  private probeSide: 'UPPER' | 'LOWER' | null = null;
  private lastReclaimSide: 'UPPER' | 'LOWER' | null = null;
  private lastReclaimTs: number | null = null;
  private outsideSinceTs: number | null = null;

  constructor(cfg: DoubleSweepConfig) {
    this.cfg = {
      rangeHighTicks: cfg.rangeHighTicks,
      rangeLowTicks: cfg.rangeLowTicks,
      probeBufferTicks: cfg.probeBufferTicks ?? 2,
      reclaimWindowMs: cfg.reclaimWindowMs ?? 120_000,
      doubleSweepWindowMs: cfg.doubleSweepWindowMs ?? 300_000,
      acceptanceDwellMs: cfg.acceptanceDwellMs ?? 90_000,
    };
  }

  getState(): SweepMachineState {
    return this.state;
  }

  evaluate(snapshot: MarketSnapshot): Evidence[] {
    const p = snapshot.lastPriceTicks;
    if (p === null) return [];

    const now = snapshot.asOf;
    const upperTrigger = this.cfg.rangeHighTicks + this.cfg.probeBufferTicks;
    const lowerTrigger = this.cfg.rangeLowTicks - this.cfg.probeBufferTicks;
    const inRange = p <= this.cfg.rangeHighTicks && p >= this.cfg.rangeLowTicks;
    const outAbove = p >= upperTrigger;
    const outBelow = p <= lowerTrigger;

    const evidences: Evidence[] = [];

    if (outAbove || outBelow) {
      if (this.outsideSinceTs === null) {
        this.outsideSinceTs = now;
      } else if (now - this.outsideSinceTs >= this.cfg.acceptanceDwellMs) {
        this.state = 'ACCEPTED_OUTSIDE';
        return [];
      }

      const side = outAbove ? 'UPPER' : 'LOWER';
      if (this.probeSide !== side) {
        this.probeSide = side;
        this.probeTs = now;
        this.state = side === 'UPPER' ? 'UPPER_PROBE' : 'LOWER_PROBE';
      }
      return [];
    }

    this.outsideSinceTs = null;

    if (inRange && this.probeSide && this.probeTs !== null) {
      if (now - this.probeTs <= this.cfg.reclaimWindowMs) {
        const reclaimedSide = this.probeSide;
        const isDouble =
          this.lastReclaimSide !== null &&
          this.lastReclaimSide !== reclaimedSide &&
          this.lastReclaimTs !== null &&
          now - this.lastReclaimTs <= this.cfg.doubleSweepWindowMs;

        this.state = isDouble
          ? 'DOUBLE_SWEEP'
          : reclaimedSide === 'UPPER'
            ? 'UPPER_RECLAIMED'
            : 'LOWER_RECLAIMED';

        evidences.push({
          id: `ev-${this.id}-${now}`,
          detectorId: this.id,
          detectorVersion: this.version,
          asOf: now,
          state: this.state,
          side: reclaimedSide === 'UPPER' ? 'SHORT' : 'LONG',
          evidenceIds: [snapshot.snapshotId],
          counterEvidenceIds: [],
          missingFields: [],
          invalidation: [
            reclaimedSide === 'UPPER'
              ? `price_reclaim_above_${upperTrigger}`
              : `price_reclaim_below_${lowerTrigger}`,
          ],
          expiresAt: now + 180_000,
          rawScore: isDouble ? 0.85 : 0.65,
          calibratedProbability: null,
          metadata: {
            reclaimedSide,
            isDoubleSweep: isDouble,
            rangeHighTicks: this.cfg.rangeHighTicks,
            rangeLowTicks: this.cfg.rangeLowTicks,
          },
        });

        this.lastReclaimSide = reclaimedSide;
        this.lastReclaimTs = now;
      }
      this.probeSide = null;
      this.probeTs = null;
    }

    return evidences;
  }
}
