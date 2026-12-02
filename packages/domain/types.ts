import type { SessionPhase } from './calendar.js';

export type RunMode = 'REPLAY' | 'PAPER' | 'SHADOW' | 'ENTRADE_PAPER' | 'UAT' | 'LIVE';

export type DataQualityFlag =
  | 'VALID'
  | 'STALE'
  | 'GAP'
  | 'OUT_OF_ORDER'
  | 'INFERRED'
  | 'UNKNOWN'
  | 'APPROXIMATE';

export type AggressorSide = 'BUY' | 'SELL' | 'UNKNOWN';

export type ActionType = 'LONG' | 'SHORT' | 'HOLD' | 'EXIT' | 'REDUCE' | 'CANCEL' | 'WAIT';

export type OrderSide = 'BUY' | 'SELL';

export type BrokerOrderType = 'LO' | 'MTL' | 'ATO' | 'ATC' | 'MAK' | 'MOK';

export type TimeInForce = 'DAY' | 'IOC' | 'FOK' | 'GTC';

export type CircuitBreakerState =
  | 'HEALTHY'
  | 'DEGRADED'
  | 'ISOLATED'
  | 'RECONCILING'
  | 'HALTED';

export type InternalOrderState =
  | 'CREATED'
  | 'APPROVED'
  | 'PENDING_ACK'
  | 'WORKING'
  | 'PARTIAL'
  | 'CANCEL_PENDING'
  | 'FILLED'
  | 'CANCELED'
  | 'REJECTED'
  | 'EXPIRED'
  | 'UNKNOWN';

export interface Clock {
  nowMs(): number;
}

export class SystemClock implements Clock {
  nowMs(): number {
    return Date.now();
  }
}

export class FakeClock implements Clock {
  private currentMs: number;

  constructor(initialMs: number) {
    if (!Number.isFinite(initialMs)) {
      throw new RangeError(`FakeClock requires finite initialMs, got ${initialMs}`);
    }
    this.currentMs = initialMs;
  }

  nowMs(): number {
    return this.currentMs;
  }

  setMs(nextMs: number): void {
    if (!Number.isFinite(nextMs) || nextMs < this.currentMs) {
      throw new RangeError(`FakeClock cannot move backward from ${this.currentMs} to ${nextMs}`);
    }
    this.currentMs = nextMs;
  }

  advanceBy(deltaMs: number): number {
    if (!Number.isFinite(deltaMs) || deltaMs < 0) {
      throw new RangeError(`FakeClock deltaMs must be >= 0, got ${deltaMs}`);
    }
    this.currentMs += deltaMs;
    return this.currentMs;
  }
}

export interface BookLevel {
  readonly priceTicks: number;
  readonly qty: number;
}

export interface TickPayload {
  readonly kind: 'TRADE';
  readonly priceTicks: number;
  readonly qty: number;
  readonly aggressor: AggressorSide;
  readonly aggressorInferred: boolean;
  readonly totalVolume?: number;
}

export interface QuotePayload {
  readonly kind: 'QUOTE';
  readonly bidLevels: readonly BookLevel[];
  readonly askLevels: readonly BookLevel[];
  readonly isSnapshot: boolean;
}

export interface IndexPayload {
  readonly kind: 'INDEX';
  readonly value: number;
  readonly change?: number;
  readonly advances?: number;
  readonly declines?: number;
  readonly noChange?: number;
  readonly totalVolume?: number;
  readonly totalValue?: number;
}

export interface StatusPayload {
  readonly kind: 'STATUS';
  readonly board: string;
  readonly flag: string;
  readonly sessionPhase?: SessionPhase;
}

export type MarketPayload = TickPayload | QuotePayload | IndexPayload | StatusPayload;

export interface EventEnvelope<T extends MarketPayload = MarketPayload> {
  readonly schemaVersion: '1.0';
  readonly eventId: string;
  readonly correlationId: string;
  readonly source: 'SSI_WS' | 'SSI_REST' | 'ENTRADE' | 'REPLAY' | 'FIXTURE';
  readonly symbol: string;
  readonly exchangeTs: number | null;
  readonly receivedTs: number;
  readonly processTs: number;
  readonly monoNs?: string;
  readonly sequence: number | null;
  readonly quality: readonly DataQualityFlag[];
  readonly payload: T;
  readonly rawRef?: string;
}

export interface MarketSource {
  readonly name: string;
  start(onEvent: (event: EventEnvelope) => void): Promise<void>;
  stop(): Promise<void>;
}

export interface Bar {
  readonly symbol: string;
  readonly timeframe: '1s' | '5s' | '15s' | '30s' | '1m' | '3m' | '5m' | '15m' | '30m' | '1H' | 'D';
  readonly openTs: number;
  readonly closeTs: number;
  readonly openTicks: number;
  readonly highTicks: number;
  readonly lowTicks: number;
  readonly closeTicks: number;
  readonly volume: number;
  readonly tradeCount: number;
  readonly buyVolume: number;
  readonly sellVolume: number;
  readonly unknownVolume: number;
  readonly partial: boolean;
  readonly version: number;
}

export interface BookState {
  readonly symbol: string;
  readonly asOf: number;
  readonly bidLevels: readonly BookLevel[];
  readonly askLevels: readonly BookLevel[];
  readonly crossed: boolean;
  readonly locked: boolean;
  readonly stale: boolean;
}

export interface FeatureValue<T = number | null> {
  readonly value: T;
  readonly asOf: number;
  readonly window: string;
  readonly validity: 'VALID' | 'WARMUP' | 'STALE' | 'MISSING';
  readonly source: string;
  readonly version: string;
  readonly warmupCount: number;
  readonly unit: string;
}

export interface MarketSnapshot {
  readonly snapshotId: string;
  readonly schemaVersion: '1.0';
  readonly mode: RunMode;
  readonly symbol: string;
  readonly asOf: number;
  readonly watermarkTs: number;
  readonly sessionPhase: SessionPhase;
  readonly featureVersion: string;
  readonly lastPriceTicks: number | null;
  readonly lastTradeTs: number | null;
  readonly book: BookState | null;
  readonly bars1m: readonly Bar[];
  readonly currentBar1m: Bar | null;
  readonly vwapTicks: number | null;
  readonly vn30Value: number | null;
  readonly vn30AsOf: number | null;
  readonly basisPoints: number | null;
  readonly basisQuality: DataQualityFlag;
  readonly breadth: number | null;
  readonly qualityFlags: readonly DataQualityFlag[];
  readonly features: Readonly<Record<string, FeatureValue>>;
}

export interface Swing {
  readonly id: string;
  readonly side: 'HIGH' | 'LOW';
  readonly priceTicks: number;
  readonly pivotTs: number;
  readonly confirmTs: number;
  readonly parentId: string | null;
  readonly sizeAtr: number | null;
  readonly provisional: boolean;
  readonly source: string;
  readonly version: number;
}

export type ZoneStateLabel =
  | 'FAR'
  | 'APPROACH'
  | 'ARMED'
  | 'TOUCH_LAST'
  | 'TOUCH_QUOTE'
  | 'GAP_CROSS'
  | 'REACTION'
  | 'ACCEPTANCE'
  | 'INVALID';

export interface Zone {
  readonly id: string;
  readonly lowTicks: number;
  readonly highTicks: number;
  readonly mathLowPrice: number;
  readonly mathHighPrice: number;
  readonly originFamily: string;
  readonly sources: readonly string[];
  readonly anchorVersion: number;
  readonly createdAt: number;
  readonly confirmedAt: number;
  readonly touches: number;
  readonly strength: number;
  readonly state: ZoneStateLabel;
  readonly expiresAt: number | null;
  readonly invalidatedAt: number | null;
}

export interface Evidence {
  readonly id: string;
  readonly detectorId: string;
  readonly detectorVersion: string;
  readonly asOf: number;
  readonly state: string;
  readonly side: 'LONG' | 'SHORT' | 'NEUTRAL';
  readonly evidenceIds: readonly string[];
  readonly counterEvidenceIds: readonly string[];
  readonly missingFields: readonly string[];
  readonly invalidation: readonly string[];
  readonly expiresAt: number;
  readonly rawScore: number;
  readonly calibratedProbability: number | null;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface Detector {
  readonly id: string;
  readonly version: string;
  evaluate(snapshot: MarketSnapshot): Evidence[];
}

export interface Candidate {
  readonly candidateId: string;
  readonly strategyId: string;
  readonly strategyVersion: string;
  readonly action: ActionType;
  readonly symbol: string;
  readonly asOf: number;
  readonly expiresAt: number;
  readonly targetTicks?: number;
  readonly stopTicks?: number;
  readonly expectedValueVnd?: number;
  readonly evidenceIds: readonly string[];
  readonly counterEvidenceIds: readonly string[];
  readonly invalidation: readonly string[];
  readonly reasonCodes: readonly string[];
}

export interface DecisionIntent {
  readonly schemaVersion: '1.0';
  readonly decisionId: string;
  readonly snapshotId: string;
  readonly symbol: string;
  readonly mode: RunMode;
  readonly asOf: number;
  readonly validUntil: number;
  readonly action: ActionType;
  readonly strategyId: string;
  readonly strategyVersion: string;
  readonly regime: {
    readonly label: string;
    readonly calibrated: boolean;
  };
  readonly evidenceIds: readonly string[];
  readonly counterEvidenceIds: readonly string[];
  readonly horizonSec: number;
  readonly probability: number | null;
  readonly conditions: readonly string[];
  readonly invalidation: readonly string[];
  readonly maxPriceDriftTicks: number;
  readonly riskRequest: {
    readonly desiredSide?: OrderSide;
    readonly desiredQty?: number;
    readonly orderType: BrokerOrderType;
    readonly limitPriceTicks?: number;
    readonly targetTicks?: number;
    readonly stopTicks?: number;
  } | null;
  readonly reasonCodes: readonly string[];
}

export interface PositionState {
  readonly symbol: string;
  readonly side: 'LONG' | 'SHORT' | 'FLAT';
  readonly netQty: number;
  readonly avgEntryTicks: number | null;
  readonly unrealizedPnlVnd: number;
  readonly realizedPnlVnd: number;
  readonly pendingBuyQty: number;
  readonly pendingSellQty: number;
  readonly updatedAt: number;
}

export interface AccountSnapshot {
  readonly broker: 'PAPER' | 'ENTRADE_PAPER' | 'SSI_UAT' | 'SSI_LIVE' | 'MOCK';
  readonly accountId: string;
  readonly asOf: number;
  readonly totalEquityVnd: number;
  readonly availableCashVnd: number;
  readonly reservedMarginVnd: number;
  readonly marginHeadroomVnd: number;
  readonly positions: readonly PositionState[];
  readonly openOrders: readonly BrokerOrderSnapshot[];
  readonly reconciled: boolean;
}

export interface BrokerOrderSnapshot {
  readonly orderId: string;
  readonly clientRequestId?: string;
  readonly symbol: string;
  readonly side: OrderSide;
  readonly orderType: BrokerOrderType;
  readonly priceTicks: number | null;
  readonly quantity: number;
  readonly filledQuantity: number;
  readonly avgFillPriceTicks: number | null;
  readonly status: InternalOrderState;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly rawStatus?: string;
}

export interface SizeProposal {
  readonly valid: boolean;
  readonly proposedQty: number;
  readonly fullKellyFraction: number;
  readonly fractionalKellyFraction: number;
  readonly riskBudgetVnd: number;
  readonly reason: string;
}

export interface RiskResult {
  readonly approved: boolean;
  readonly snapshotId: string;
  readonly policyVersion: string;
  readonly approvedQty: number;
  readonly reasons: readonly string[];
  readonly stressWorstLossVnd: number;
  readonly marginHeadroomAfterVnd: number;
  readonly approvedOrder?: ApprovedOrder;
}

const SEALED_ORDERS = new WeakSet<object>();

export interface ApprovedOrderPayload {
  readonly clientRequestId: string;
  readonly decisionId: string;
  readonly snapshotId: string;
  readonly mode: RunMode;
  readonly symbol: string;
  readonly side: OrderSide;
  readonly orderType: BrokerOrderType;
  readonly quantity: number;
  readonly priceTicks: number | null;
  readonly timeInForce: TimeInForce;
  readonly createdAt: number;
  readonly validUntil: number;
  readonly policyVersion: string;
  readonly correlationId: string;
}

export interface ApprovedOrder extends ApprovedOrderPayload {
  readonly __sealedApprovedOrderBrand?: never;
}

export function sealApprovedOrder(payload: ApprovedOrderPayload): ApprovedOrder {
  const frozen = Object.freeze({ ...payload }) as ApprovedOrder;
  SEALED_ORDERS.add(frozen);
  return frozen;
}

export function isSealedApprovedOrder(order: unknown): order is ApprovedOrder {
  return typeof order === 'object' && order !== null && SEALED_ORDERS.has(order);
}

export interface BrokerAck {
  readonly accepted: boolean;
  readonly clientRequestId: string;
  readonly orderId: string | null; // SSI WS can return PD ack before orderId exists
  readonly status: InternalOrderState;
  readonly ackTs: number;
  readonly rawStatus?: string;
  readonly message?: string;
}

export interface FillEvent {
  readonly fillId: string;
  readonly orderId: string;
  readonly clientRequestId?: string;
  readonly symbol: string;
  readonly side: OrderSide;
  readonly qty: number;
  readonly priceTicks: number;
  readonly feeVnd: number;
  readonly fillTs: number;
}

export interface BrokerAdapter {
  readonly name: string;
  readonly mode: RunMode;
  submit(order: ApprovedOrder): Promise<BrokerAck>;
  cancel(orderId: string, clientRequestId?: string): Promise<BrokerAck>;
  reconcile(): Promise<AccountSnapshot>;
  getOpenOrders?(): Promise<readonly BrokerOrderSnapshot[]>;
}

export interface RiskGate {
  assess(
    intent: DecisionIntent,
    snapshot: MarketSnapshot,
    account: AccountSnapshot,
    circuitState: CircuitBreakerState,
  ): RiskResult;
}

export interface Strategy {
  readonly id: string;
  readonly version: string;
  readonly applicableRegimes: readonly string[];
  propose(snapshot: MarketSnapshot, position: PositionState): Candidate[];
}

export interface MacroEvent {
  readonly schemaVersion: '1.0';
  readonly eventId: string;
  readonly revision: number;
  readonly type: 'MACRO_RELEASE' | 'EXPIRY' | 'ETF_REBALANCE' | 'POLICY' | 'CORPORATE' | 'NEWS';
  readonly scheduledAt: string; // ISO-8601 with offset
  readonly publishedAt: string | null;
  readonly receivedAt: string;
  readonly effectiveAt: string | null;
  readonly status: 'SCHEDULED' | 'PUBLISHED' | 'REVISED' | 'CANCELED';
  readonly sourceUrl: string | null;
  readonly sourceTrust: 'OFFICIAL' | 'VERIFIED_WIRE' | 'FIXTURE' | 'UNVERIFIED';
  readonly impactLevel: 'LOW' | 'MEDIUM' | 'HIGH';
  readonly affectedSectors: readonly string[];
  readonly expectedVolatilityMultiplier: number | null;
  readonly consensus: number | null;
  readonly actual: number | null;
  readonly unit: string | null;
  readonly confidence: number | null;
  readonly supersedes: string | null;
  readonly evidenceIds: readonly string[];
}
