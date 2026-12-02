import { randomUUID } from 'node:crypto';
import {
  isContinuousSession,
  ticksToPrice,
  toVnDateParts,
  type Candidate,
  type DecisionIntent,
  type Evidence,
  type MarketSnapshot,
  type PositionState,
  type RunMode,
  type Strategy,
} from '../domain/index.js';
import {
  AbsorptionDetector,
  CusumRegimeDetector,
  DoubleSweepDetector,
  EffortResultDetector,
} from '../detectors/index.js';

export interface PurePsStrategyConfig {
  readonly mode: RunMode;
  readonly defaultQuantity?: number;
  readonly minEntryCooldownMs?: number;
  readonly minStopLossPoints?: number;
  readonly maxStopLossPoints?: number;
  readonly rewardRiskRatio?: number;
  readonly noNewEntryAfterMinutes?: number; // e.g., 14*60 + 20 = 14:20
}

/**
 * Pure-Code Quantitative Strategy for VN30F1M (zero LLM dependency):
 * Synthesizes EMA 9/20/26 trend structure, Wilder RSI14, Wilder ATR14,
 * CUSUM regime, Effort-vs-Result, and Absorption signals into explicit
 * DecisionIntents with mandatory Stop Loss and Take Profit distances.
 */
export class PureCodePsStrategy implements Strategy {
  readonly id = 'pure-code-ps-v1';
  readonly version = '1.0.0';
  readonly applicableRegimes = ['TREND_UP', 'TREND_DOWN', 'RANGE', 'TRANSITION'] as const;

  private readonly cfg: Required<PurePsStrategyConfig>;
  private readonly regimeDetector = new CusumRegimeDetector();
  private readonly effortDetector = new EffortResultDetector();
  private readonly absorptionDetector = new AbsorptionDetector();
  private sweepDetector: DoubleSweepDetector | null = null;
  private lastEntryMs = 0;

  constructor(cfg: PurePsStrategyConfig) {
    this.cfg = {
      mode: cfg.mode,
      defaultQuantity: cfg.defaultQuantity ?? 1,
      minEntryCooldownMs: cfg.minEntryCooldownMs ?? 120_000,
      minStopLossPoints: cfg.minStopLossPoints ?? 0.8,
      maxStopLossPoints: cfg.maxStopLossPoints ?? 1.5,
      rewardRiskRatio: cfg.rewardRiskRatio ?? 2.0,
      noNewEntryAfterMinutes: cfg.noNewEntryAfterMinutes ?? 14 * 60 + 20,
    };
  }

  propose(snapshot: MarketSnapshot, position: PositionState): Candidate[] {
    const intent = this.evaluateIntent(snapshot, position);
    if (intent.action === 'WAIT' || intent.action === 'HOLD') {
      return [];
    }
    return [
      {
        candidateId: `cand-${intent.decisionId}`,
        strategyId: this.id,
        strategyVersion: this.version,
        action: intent.action,
        symbol: intent.symbol,
        asOf: intent.asOf,
        expiresAt: intent.validUntil,
        targetTicks: intent.riskRequest?.targetTicks,
        stopTicks: intent.riskRequest?.stopTicks,
        evidenceIds: intent.evidenceIds,
        counterEvidenceIds: intent.counterEvidenceIds,
        invalidation: intent.invalidation,
        reasonCodes: intent.reasonCodes,
      },
    ];
  }

  evaluateIntent(snapshot: MarketSnapshot, position: PositionState): DecisionIntent {
    const now = snapshot.asOf;
    const regimeEv = this.regimeDetector.evaluate(snapshot);
    const regimeLabel = this.regimeDetector.getRegime();

    const makeWait = (reasonCodes: string[], evIds: string[] = [snapshot.snapshotId]): DecisionIntent => ({
      schemaVersion: '1.0',
      decisionId: randomUUID(),
      snapshotId: snapshot.snapshotId,
      symbol: snapshot.symbol,
      mode: this.cfg.mode,
      asOf: now,
      validUntil: now + 30_000,
      action: position.side === 'FLAT' ? 'WAIT' : 'HOLD',
      strategyId: this.id,
      strategyVersion: this.version,
      regime: { label: regimeLabel, calibrated: false },
      evidenceIds: evIds,
      counterEvidenceIds: [],
      horizonSec: 300,
      probability: null,
      conditions: [],
      invalidation: [],
      maxPriceDriftTicks: 5,
      riskRequest: null,
      reasonCodes,
    });

    if (snapshot.lastPriceTicks === null || !isContinuousSession(snapshot.sessionPhase)) {
      return makeWait(['NON_CONTINUOUS_OR_MISSING_PRICE']);
    }

    if (snapshot.qualityFlags.includes('STALE') || snapshot.qualityFlags.includes('GAP')) {
      return makeWait(['DATA_QUALITY_DEGRADED']);
    }

    const vn = toVnDateParts(now);
    const isFlat = position.side === 'FLAT' || position.netQty === 0;

    // Mandatory EOD exit check at 14:28+
    if (!isFlat && vn.minutesOfDay >= 14 * 60 + 28) {
      return {
        schemaVersion: '1.0',
        decisionId: randomUUID(),
        snapshotId: snapshot.snapshotId,
        symbol: snapshot.symbol,
        mode: this.cfg.mode,
        asOf: now,
        validUntil: now + 30_000,
        action: 'EXIT',
        strategyId: this.id,
        strategyVersion: this.version,
        regime: { label: regimeLabel, calibrated: false },
        evidenceIds: [snapshot.snapshotId],
        counterEvidenceIds: [],
        horizonSec: 60,
        probability: null,
        conditions: ['eod_close_before_atc'],
        invalidation: [],
        maxPriceDriftTicks: 10,
        riskRequest: {
          desiredSide: position.side === 'LONG' ? 'SELL' : 'BUY',
          desiredQty: position.netQty,
          orderType: 'MTL',
          limitPriceTicks: snapshot.lastPriceTicks,
        },
        reasonCodes: ['EOD_MANDATORY_EXIT_1428'],
      };
    }

    const ema9 = snapshot.features.ema9_1m?.value ?? null;
    const ema20 = snapshot.features.ema20_1m?.value ?? null;
    const ema26 = snapshot.features.ema26_1m?.value ?? null;
    const rsi14 = snapshot.features.rsi14_1m?.value ?? null;
    const atr14 = snapshot.features.atr14_1m?.value ?? null;
    const macdHist = snapshot.features.macd_hist_1m?.value ?? null;

    if (ema9 === null || ema20 === null || rsi14 === null) {
      return makeWait(['WARMUP_INDICATORS']);
    }

    // Initialize range sweep detector once enough bars exist
    if (!this.sweepDetector && snapshot.bars1m.length >= 15) {
      const recent = snapshot.bars1m.slice(-15);
      const hi = Math.max(...recent.map((b) => b.highTicks));
      const lo = Math.min(...recent.map((b) => b.lowTicks));
      if (hi - lo >= 15) {
        this.sweepDetector = new DoubleSweepDetector({ rangeHighTicks: hi, rangeLowTicks: lo });
      }
    }

    const evidences: Evidence[] = [
      ...regimeEv,
      ...this.effortDetector.evaluate(snapshot),
      ...this.absorptionDetector.evaluate(snapshot),
      ...(this.sweepDetector ? this.sweepDetector.evaluate(snapshot) : []),
    ];

    const price = ticksToPrice(snapshot.lastPriceTicks);
    const vwap = snapshot.vwapTicks ? ticksToPrice(snapshot.vwapTicks) : price;
    const slPoints = Number(
      Math.min(
        this.cfg.maxStopLossPoints,
        Math.max(this.cfg.minStopLossPoints, (atr14 ?? 1.0) * 1.1),
      ).toFixed(1),
    );
    const tpPoints = Number((slPoints * this.cfg.rewardRiskRatio).toFixed(1));
    const slTicks = Math.round(slPoints * 10);
    const tpTicks = Math.round(tpPoints * 10);

    // If holding position, check structural reversal exit (ProfitLockGuard handles trailing/SL separately)
    if (!isFlat) {
      if (position.side === 'LONG' && ema9 < ema20 && price < vwap && (macdHist ?? 0) < 0 && rsi14 < 45) {
        return {
          schemaVersion: '1.0',
          decisionId: randomUUID(),
          snapshotId: snapshot.snapshotId,
          symbol: snapshot.symbol,
          mode: this.cfg.mode,
          asOf: now,
          validUntil: now + 30_000,
          action: 'EXIT',
          strategyId: this.id,
          strategyVersion: this.version,
          regime: { label: regimeLabel, calibrated: false },
          evidenceIds: [snapshot.snapshotId, ...evidences.map((e) => e.id)],
          counterEvidenceIds: [],
          horizonSec: 120,
          probability: null,
          conditions: ['ema9_below_ema20_and_vwap'],
          invalidation: [],
          maxPriceDriftTicks: 5,
          riskRequest: {
            desiredSide: 'SELL',
            desiredQty: position.netQty,
            orderType: 'MTL',
            limitPriceTicks: snapshot.lastPriceTicks,
          },
          reasonCodes: ['PURE_CODE_TREND_REVERSAL_EXIT'],
        };
      }
      if (position.side === 'SHORT' && ema9 > ema20 && price > vwap && (macdHist ?? 0) > 0 && rsi14 > 55) {
        return {
          schemaVersion: '1.0',
          decisionId: randomUUID(),
          snapshotId: snapshot.snapshotId,
          symbol: snapshot.symbol,
          mode: this.cfg.mode,
          asOf: now,
          validUntil: now + 30_000,
          action: 'EXIT',
          strategyId: this.id,
          strategyVersion: this.version,
          regime: { label: regimeLabel, calibrated: false },
          evidenceIds: [snapshot.snapshotId, ...evidences.map((e) => e.id)],
          counterEvidenceIds: [],
          horizonSec: 120,
          probability: null,
          conditions: ['ema9_above_ema20_and_vwap'],
          invalidation: [],
          maxPriceDriftTicks: 5,
          riskRequest: {
            desiredSide: 'BUY',
            desiredQty: position.netQty,
            orderType: 'MTL',
            limitPriceTicks: snapshot.lastPriceTicks,
          },
          reasonCodes: ['PURE_CODE_TREND_REVERSAL_EXIT'],
        };
      }
      return makeWait(['HOLDING_WITH_PROFIT_LOCK'], [snapshot.snapshotId, ...evidences.map((e) => e.id)]);
    }

    // Entry gates for FLAT position
    if (vn.minutesOfDay >= this.cfg.noNewEntryAfterMinutes) {
      return makeWait(['NEAR_CLOSE_NO_NEW_ENTRY']);
    }
    if (now - this.lastEntryMs < this.cfg.minEntryCooldownMs) {
      return makeWait(['ENTRY_COOLDOWN']);
    }

    const longEv = evidences.filter((e) => e.side === 'LONG');
    const shortEv = evidences.filter((e) => e.side === 'SHORT');

    const bullStructure = ema9 > ema20 && (ema26 === null || ema20 >= ema26) && price >= vwap;
    const bearStructure = ema9 < ema20 && (ema26 === null || ema20 <= ema26) && price <= vwap;

    const bullMomentum = rsi14 >= 52 && rsi14 <= 75 && (macdHist === null || macdHist > 0);
    const bearMomentum = rsi14 <= 48 && rsi14 >= 25 && (macdHist === null || macdHist < 0);

    const bullTrigger = bullStructure && bullMomentum && (longEv.length > 0 || regimeLabel === 'TREND_UP');
    const bearTrigger = bearStructure && bearMomentum && (shortEv.length > 0 || regimeLabel === 'TREND_DOWN');

    if (bullTrigger && !bearTrigger) {
      this.lastEntryMs = now;
      return {
        schemaVersion: '1.0',
        decisionId: randomUUID(),
        snapshotId: snapshot.snapshotId,
        symbol: snapshot.symbol,
        mode: this.cfg.mode,
        asOf: now,
        validUntil: now + 30_000,
        action: 'LONG',
        strategyId: this.id,
        strategyVersion: this.version,
        regime: { label: regimeLabel, calibrated: false },
        evidenceIds: [snapshot.snapshotId, ...longEv.map((e) => e.id)],
        counterEvidenceIds: shortEv.map((e) => e.id),
        horizonSec: 600,
        probability: null,
        conditions: [`ema9>${ema20.toFixed(1)}`, `vwap=${vwap.toFixed(1)}`, `rsi14=${rsi14.toFixed(1)}`],
        invalidation: [`price_below_${ticksToPrice(snapshot.lastPriceTicks - slTicks)}`],
        maxPriceDriftTicks: 5,
        riskRequest: {
          desiredSide: 'BUY',
          desiredQty: this.cfg.defaultQuantity,
          orderType: 'MTL',
          limitPriceTicks: snapshot.lastPriceTicks,
          stopTicks: snapshot.lastPriceTicks - slTicks,
          targetTicks: snapshot.lastPriceTicks + tpTicks,
        },
        reasonCodes: ['PURE_CODE_LONG_TREND_CONFLUENCE', ...longEv.map((e) => e.state)],
      };
    }

    if (bearTrigger && !bullTrigger) {
      this.lastEntryMs = now;
      return {
        schemaVersion: '1.0',
        decisionId: randomUUID(),
        snapshotId: snapshot.snapshotId,
        symbol: snapshot.symbol,
        mode: this.cfg.mode,
        asOf: now,
        validUntil: now + 30_000,
        action: 'SHORT',
        strategyId: this.id,
        strategyVersion: this.version,
        regime: { label: regimeLabel, calibrated: false },
        evidenceIds: [snapshot.snapshotId, ...shortEv.map((e) => e.id)],
        counterEvidenceIds: longEv.map((e) => e.id),
        horizonSec: 600,
        probability: null,
        conditions: [`ema9<${ema20.toFixed(1)}`, `vwap=${vwap.toFixed(1)}`, `rsi14=${rsi14.toFixed(1)}`],
        invalidation: [`price_above_${ticksToPrice(snapshot.lastPriceTicks + slTicks)}`],
        maxPriceDriftTicks: 5,
        riskRequest: {
          desiredSide: 'SELL',
          desiredQty: this.cfg.defaultQuantity,
          orderType: 'MTL',
          limitPriceTicks: snapshot.lastPriceTicks,
          stopTicks: snapshot.lastPriceTicks + slTicks,
          targetTicks: snapshot.lastPriceTicks - tpTicks,
        },
        reasonCodes: ['PURE_CODE_SHORT_TREND_CONFLUENCE', ...shortEv.map((e) => e.state)],
      };
    }

    return makeWait(['NO_CONFLUENCE_WAIT'], [snapshot.snapshotId, ...evidences.map((e) => e.id)]);
  }
}
