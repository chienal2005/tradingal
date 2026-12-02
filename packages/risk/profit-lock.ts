import { ticksToPrice } from '../domain/index.js';

export interface ProfitLockConfig {
  readonly maxInitialSlTicks: number; // e.g., 15 ticks (1.5 pt)
  readonly feeBreakevenBufferTicks: number; // e.g., 6 ticks (0.6 pt round-trip fees)
  readonly steps: ReadonlyArray<{
    readonly triggerProfitTicks: number;
    readonly lockProfitTicks: number;
  }>;
  readonly trailingStartTicks: number; // e.g., 40 ticks (4.0 pt)
  readonly trailingDistanceTicks: number; // e.g., 12 ticks (1.2 pt)
}

export const DEFAULT_PROFIT_LOCK_CONFIG: ProfitLockConfig = {
  maxInitialSlTicks: 15,
  feeBreakevenBufferTicks: 6,
  steps: [
    { triggerProfitTicks: 10, lockProfitTicks: 6 },
    { triggerProfitTicks: 15, lockProfitTicks: 10 },
    { triggerProfitTicks: 20, lockProfitTicks: 14 },
    { triggerProfitTicks: 30, lockProfitTicks: 22 },
  ],
  trailingStartTicks: 40,
  trailingDistanceTicks: 12,
};

export interface TrackedPosition {
  readonly id: string;
  readonly side: 'LONG' | 'SHORT';
  readonly entryTicks: number;
  readonly quantity: number;
  currentSlTicks: number;
  maxProfitTicks: number;
  isLocked: boolean;
}

export interface ProfitLockEvaluation {
  readonly action: 'HOLD' | 'UPDATE_SL' | 'STOP_OUT';
  readonly currentProfitTicks: number;
  readonly currentSlTicks: number;
  readonly netPointsAfterFee?: number;
  readonly reason: string;
}

/**
 * Integer-Tick Profit Lock Guard (upgraded from D:\2026\c ProfitLockGuard):
 * Monotonically ratchets stop-loss upward (for LONG) / downward (for SHORT) once
 * unrealized profit crosses configured step triggers, protecting round-trip fees.
 */
export class ProfitLockGuard {
  private readonly pos: TrackedPosition;
  private readonly cfg: ProfitLockConfig;

  constructor(
    params: {
      id: string;
      side: 'LONG' | 'SHORT';
      entryTicks: number;
      quantity: number;
      initialSlTicks?: number;
    },
    cfg: ProfitLockConfig = DEFAULT_PROFIT_LOCK_CONFIG,
  ) {
    this.cfg = cfg;
    const defaultSl =
      params.side === 'LONG'
        ? params.entryTicks - cfg.maxInitialSlTicks
        : params.entryTicks + cfg.maxInitialSlTicks;

    this.pos = {
      id: params.id,
      side: params.side,
      entryTicks: params.entryTicks,
      quantity: params.quantity,
      currentSlTicks: params.initialSlTicks ?? defaultSl,
      maxProfitTicks: 0,
      isLocked: false,
    };
  }

  getPosition(): Readonly<TrackedPosition> {
    return { ...this.pos };
  }

  evaluateTick(currentPriceTicks: number): ProfitLockEvaluation {
    const isLong = this.pos.side === 'LONG';
    const rawProfitTicks = isLong
      ? currentPriceTicks - this.pos.entryTicks
      : this.pos.entryTicks - currentPriceTicks;

    if (rawProfitTicks > this.pos.maxProfitTicks) {
      this.pos.maxProfitTicks = rawProfitTicks;
    }

    const stopHit = isLong
      ? currentPriceTicks <= this.pos.currentSlTicks
      : currentPriceTicks >= this.pos.currentSlTicks;

    if (stopHit) {
      const exitGrossTicks = isLong
        ? this.pos.currentSlTicks - this.pos.entryTicks
        : this.pos.entryTicks - this.pos.currentSlTicks;
      const netPoints = (exitGrossTicks - this.cfg.feeBreakevenBufferTicks) / 10;
      return {
        action: 'STOP_OUT',
        currentProfitTicks: rawProfitTicks,
        currentSlTicks: this.pos.currentSlTicks,
        netPointsAfterFee: Number(netPoints.toFixed(2)),
        reason: `SL triggered at ${ticksToPrice(this.pos.currentSlTicks)} (net ~${netPoints.toFixed(1)}pt)`,
      };
    }

    let candidateSlTicks = this.pos.currentSlTicks;
    let reason = 'HOLD';

    if (this.pos.maxProfitTicks >= this.cfg.trailingStartTicks) {
      const trail = isLong
        ? currentPriceTicks - this.cfg.trailingDistanceTicks
        : currentPriceTicks + this.cfg.trailingDistanceTicks;
      if (isLong ? trail > candidateSlTicks : trail < candidateSlTicks) {
        candidateSlTicks = trail;
        reason = `Trailing SL locked at ${ticksToPrice(candidateSlTicks)}`;
      }
    } else {
      // Find highest triggered step
      let bestStep: { triggerProfitTicks: number; lockProfitTicks: number } | null = null;
      for (const s of this.cfg.steps) {
        if (this.pos.maxProfitTicks >= s.triggerProfitTicks) {
          bestStep = s;
        }
      }
      if (bestStep) {
        const lockTicks = isLong
          ? this.pos.entryTicks + bestStep.lockProfitTicks
          : this.pos.entryTicks - bestStep.lockProfitTicks;
        if (isLong ? lockTicks > candidateSlTicks : lockTicks < candidateSlTicks) {
          candidateSlTicks = lockTicks;
          reason = `Profit reached +${(this.pos.maxProfitTicks / 10).toFixed(1)}pt -> SL locked at +${(bestStep.lockProfitTicks / 10).toFixed(1)}pt`;
        }
      }
    }

    if (candidateSlTicks !== this.pos.currentSlTicks) {
      this.pos.currentSlTicks = candidateSlTicks;
      this.pos.isLocked = true;
      return {
        action: 'UPDATE_SL',
        currentProfitTicks: rawProfitTicks,
        currentSlTicks: candidateSlTicks,
        reason,
      };
    }

    return {
      action: 'HOLD',
      currentProfitTicks: rawProfitTicks,
      currentSlTicks: this.pos.currentSlTicks,
      reason: 'HOLD',
    };
  }
}

export interface DayLossGuardConfig {
  readonly maxDailyLossVnd: number;
  readonly maxConsecutiveLosses: number;
  readonly lossStreakCooldownMs: number;
}

/**
 * Session Daily-Loss & Consecutive-Loss Cooldown Guard (upgraded from D:\2026\c AutonomousDayManager).
 */
export class DayLossGuard {
  private readonly cfg: DayLossGuardConfig;
  private realizedDayPnlVnd = 0;
  private consecutiveLosses = 0;
  private cooldownUntilMs = 0;
  private haltedForDay = false;

  constructor(cfg: DayLossGuardConfig) {
    this.cfg = cfg;
  }

  recordClosedEpisode(netPnlVnd: number, tsMs: number): void {
    this.realizedDayPnlVnd += netPnlVnd;
    if (netPnlVnd < 0) {
      this.consecutiveLosses += 1;
      if (this.consecutiveLosses >= this.cfg.maxConsecutiveLosses) {
        this.cooldownUntilMs = tsMs + this.cfg.lossStreakCooldownMs;
      }
    } else if (netPnlVnd > 0) {
      this.consecutiveLosses = 0;
    }

    if (this.realizedDayPnlVnd <= -Math.abs(this.cfg.maxDailyLossVnd)) {
      this.haltedForDay = true;
    }
  }

  canOpenNewPosition(tsMs: number): { allowed: boolean; reason: string } {
    if (this.haltedForDay) {
      return { allowed: false, reason: 'DAILY_LOSS_LIMIT_HALTED' };
    }
    if (tsMs < this.cooldownUntilMs) {
      return { allowed: false, reason: 'CONSECUTIVE_LOSS_COOLDOWN' };
    }
    return { allowed: true, reason: 'OK' };
  }

  getStats(): { realizedDayPnlVnd: number; consecutiveLosses: number; haltedForDay: boolean } {
    return {
      realizedDayPnlVnd: this.realizedDayPnlVnd,
      consecutiveLosses: this.consecutiveLosses,
      haltedForDay: this.haltedForDay,
    };
  }
}
