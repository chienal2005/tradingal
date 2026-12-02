import { randomUUID } from 'node:crypto';
import {
  CONTRACT_MULTIPLIER_VND,
  DecisionIntentSchema,
  isContinuousSession,
  sealApprovedOrder,
  type AccountSnapshot,
  type CircuitBreakerState,
  type DecisionIntent,
  type MarketSnapshot,
  type RiskGate,
  type RiskResult,
} from '../domain/index.js';

export interface RiskPolicyConfig {
  readonly policyVersion: string;
  readonly maxNetContracts: number;
  readonly maxGrossContracts: number;
  readonly maxSnapshotAgeMs: number;
  readonly stressShockPoints: number;
  readonly minMarginReserveVnd: number;
  readonly marginPerContractVnd: number;
  readonly dailyLossBudgetVnd: number;
  readonly allowAtAuction?: boolean;
}

export const DEFAULT_PAPER_RISK_POLICY: RiskPolicyConfig = {
  policyVersion: 'risk-policy-paper-v1.0',
  maxNetContracts: 5,
  maxGrossContracts: 5,
  maxSnapshotAgeMs: 15_000,
  stressShockPoints: 30,
  minMarginReserveVnd: 10_000_000,
  marginPerContractVnd: 20_000_000,
  dailyLossBudgetVnd: 15_000_000,
  allowAtAuction: false,
};

/**
 * Independent Risk Guardian (Chapter 32 / B03):
 * Evaluates data quality, circuit breaker, reconciliation, intent expiry/drift,
 * total episode + pending/cancel-race exposure, stress loss, and margin headroom.
 * Never allows LLM to modify risk limits.
 */
export class RiskGuardian implements RiskGate {
  private readonly policy: RiskPolicyConfig;

  constructor(policy: RiskPolicyConfig = DEFAULT_PAPER_RISK_POLICY) {
    this.policy = policy;
  }

  getPolicy(): RiskPolicyConfig {
    return this.policy;
  }

  assess(
    intent: DecisionIntent,
    snapshot: MarketSnapshot,
    account: AccountSnapshot,
    circuitState: CircuitBreakerState,
  ): RiskResult {
    const reasons: string[] = [];

    const parsed = DecisionIntentSchema.safeParse(intent);
    if (!parsed.success) {
      reasons.push(`INVALID_INTENT_SCHEMA:${parsed.error.issues[0]?.message ?? 'unknown'}`);
    }

    if (circuitState !== 'HEALTHY') {
      reasons.push(`CIRCUIT_BREAKER_${circuitState}`);
    }

    if (!account.reconciled) {
      reasons.push('ACCOUNT_NOT_RECONCILED');
    }

    if (intent.mode !== snapshot.mode) {
      reasons.push('MODE_MISMATCH');
    }

    if (snapshot.qualityFlags.includes('STALE') || snapshot.qualityFlags.includes('GAP')) {
      reasons.push('MARKET_DATA_DEGRADED');
    }

    if (snapshot.asOf > intent.validUntil) {
      reasons.push('INTENT_EXPIRED');
    }

    if (Math.abs(snapshot.asOf - intent.asOf) > this.policy.maxSnapshotAgeMs) {
      reasons.push('SNAPSHOT_TOO_OLD_FOR_INTENT');
    }

    if (!this.policy.allowAtAuction && !isContinuousSession(snapshot.sessionPhase)) {
      reasons.push(`SESSION_BLOCKED:${snapshot.sessionPhase}`);
    }

    if (intent.action === 'WAIT' || intent.action === 'HOLD' || !intent.riskRequest) {
      return {
        approved: false,
        snapshotId: snapshot.snapshotId,
        policyVersion: this.policy.policyVersion,
        approvedQty: 0,
        reasons: reasons.length > 0 ? reasons : ['NO_EXECUTION_REQUEST'],
        stressWorstLossVnd: 0,
        marginHeadroomAfterVnd: account.marginHeadroomVnd,
      };
    }

    const req = intent.riskRequest;
    const side = req.desiredSide ?? (intent.action === 'LONG' ? 'BUY' : 'SELL');
    const qty = req.desiredQty ?? 1;

    // Price drift guard
    if (
      req.limitPriceTicks !== undefined &&
      snapshot.lastPriceTicks !== null &&
      Math.abs(snapshot.lastPriceTicks - req.limitPriceTicks) > intent.maxPriceDriftTicks
    ) {
      reasons.push('PRICE_DRIFT_EXCEEDED');
    }

    // Current position & pending orders (including CANCEL_PENDING which can still fill per B03!)
    const pos = account.positions.find((p) => p.symbol === intent.symbol);
    const currentSigned =
      !pos || pos.side === 'FLAT' ? 0 : pos.side === 'LONG' ? pos.netQty : -pos.netQty;

    const pendingBuy = account.openOrders
      .filter(
        (o) =>
          o.symbol === intent.symbol &&
          o.side === 'BUY' &&
          (o.status === 'PENDING_ACK' ||
            o.status === 'WORKING' ||
            o.status === 'PARTIAL' ||
            o.status === 'CANCEL_PENDING'),
      )
      .reduce((s, o) => s + Math.max(0, o.quantity - o.filledQuantity), 0);

    const pendingSell = account.openOrders
      .filter(
        (o) =>
          o.symbol === intent.symbol &&
          o.side === 'SELL' &&
          (o.status === 'PENDING_ACK' ||
            o.status === 'WORKING' ||
            o.status === 'PARTIAL' ||
            o.status === 'CANCEL_PENDING'),
      )
      .reduce((s, o) => s + Math.max(0, o.quantity - o.filledQuantity), 0);

    // Prevent EXIT/REDUCE from reversing position due to pending fills
    if (intent.action === 'EXIT' || intent.action === 'REDUCE') {
      if (currentSigned === 0) {
        reasons.push('EXIT_ON_FLAT_POSITION');
      } else if (currentSigned > 0 && side !== 'SELL') {
        reasons.push('INVALID_EXIT_SIDE_FOR_LONG');
      } else if (currentSigned < 0 && side !== 'BUY') {
        reasons.push('INVALID_EXIT_SIDE_FOR_SHORT');
      } else if (qty > Math.abs(currentSigned)) {
        reasons.push('EXIT_EXCEEDS_NET_POSITION');
      }
    }

    // Worst-case projected net exposure across pending fill/cancel races (B03)
    const orderSignedDelta = side === 'BUY' ? qty : -qty;
    const worstLong = currentSigned + pendingBuy + (orderSignedDelta > 0 ? orderSignedDelta : 0);
    const worstShort = currentSigned - pendingSell + (orderSignedDelta < 0 ? orderSignedDelta : 0);
    const worstAbsExposure = Math.max(
      Math.abs(worstLong),
      Math.abs(worstShort),
      Math.abs(currentSigned + orderSignedDelta),
    );

    const isExposureIncreasing = Math.abs(currentSigned + orderSignedDelta) > Math.abs(currentSigned);
    if (isExposureIncreasing) {
      if (worstAbsExposure > this.policy.maxNetContracts) {
        reasons.push(`EXCEEDS_MAX_NET_CONTRACTS:${worstAbsExposure}>${this.policy.maxNetContracts}`);
      }
      if (worstAbsExposure > this.policy.maxGrossContracts) {
        reasons.push(`EXCEEDS_MAX_GROSS_CONTRACTS:${worstAbsExposure}>${this.policy.maxGrossContracts}`);
      }
    }

    // Stress gap scenario: N adverse points on total worst-case exposure
    const stressWorstLossVnd =
      worstAbsExposure * this.policy.stressShockPoints * CONTRACT_MULTIPLIER_VND;
    const requiredMarginAfter = worstAbsExposure * this.policy.marginPerContractVnd;
    const marginHeadroomAfterVnd = account.totalEquityVnd - requiredMarginAfter - stressWorstLossVnd;

    if (isExposureIncreasing && marginHeadroomAfterVnd < this.policy.minMarginReserveVnd) {
      reasons.push('STRESS_MARGIN_RESERVE_BREACHED');
    }

    if (reasons.length > 0) {
      return {
        approved: false,
        snapshotId: snapshot.snapshotId,
        policyVersion: this.policy.policyVersion,
        approvedQty: 0,
        reasons,
        stressWorstLossVnd,
        marginHeadroomAfterVnd,
      };
    }

    const approvedOrder = sealApprovedOrder({
      clientRequestId: `p99-${randomUUID().replace(/-/g, '').slice(0, 16)}`,
      decisionId: intent.decisionId,
      snapshotId: snapshot.snapshotId,
      mode: intent.mode,
      symbol: intent.symbol,
      side,
      orderType: req.orderType,
      quantity: qty,
      priceTicks: req.limitPriceTicks ?? snapshot.lastPriceTicks ?? null,
      timeInForce: 'DAY',
      createdAt: snapshot.asOf,
      validUntil: intent.validUntil,
      policyVersion: this.policy.policyVersion,
      correlationId: `corr-${intent.decisionId}`,
    });

    return {
      approved: true,
      snapshotId: snapshot.snapshotId,
      policyVersion: this.policy.policyVersion,
      approvedQty: qty,
      reasons: ['APPROVED'],
      stressWorstLossVnd,
      marginHeadroomAfterVnd,
      approvedOrder,
    };
  }
}
