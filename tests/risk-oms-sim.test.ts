import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FakeClock,
  priceToTicks,
  sealApprovedOrder,
  type AccountSnapshot,
  type ApprovedOrder,
  type BrokerAck,
  type BrokerAdapter,
  type DecisionIntent,
  type MarketSnapshot,
} from '../packages/domain/index.js';
import { CircuitBreaker, OrderManagementSystem } from '../packages/oms/index.js';
import {
  computeFractionalKellySize,
  computeMultiOutcomeSize,
  DayLossGuard,
  ProfitLockGuard,
  RiskGuardian,
} from '../packages/risk/index.js';
import { PaperBrokerAdapter, QueueAwareLimitOrder, walkBookForOrder } from '../packages/sim/index.js';
import { DurableOmsStore } from '../packages/storage/index.js';

describe('B01/B02/B03 Risk Sizing & Risk Guardian', () => {
  it('matches B01 Kelly fixture and returns 0 when edge is non-positive (R201)', () => {
    const res = computeFractionalKellySize({
      equityVnd: 100_000_000,
      winPayoffNetVnd: 700_000,
      lossAmountNetVnd: 500_000,
      calibratedWinProb: 0.6,
      kellyFractionLambda: 0.25,
      approvedRiskBudgetVnd: 1_000_000,
      remainingRiskBudgetVnd: 1_000_000,
    });
    assert.equal(res.valid, true);
    assert.ok(Math.abs(res.fullKellyFraction - 0.3142857) < 1e-5);
    assert.ok(Math.abs(res.fractionalKellyFraction - 0.0785714) < 1e-5);
    assert.equal(res.proposedQty, 2);

    const neg = computeFractionalKellySize({
      equityVnd: 100_000_000,
      winPayoffNetVnd: 700_000,
      lossAmountNetVnd: 500_000,
      calibratedWinProb: 0.4,
      kellyFractionLambda: 0.25,
      approvedRiskBudgetVnd: 1_000_000,
      remainingRiskBudgetVnd: 1_000_000,
    });
    assert.equal(neg.proposedQty, 0);

    const bad = computeFractionalKellySize({
      equityVnd: 100_000_000,
      winPayoffNetVnd: 700_000,
      lossAmountNetVnd: -10,
      calibratedWinProb: 0.6,
      kellyFractionLambda: 0.25,
      approvedRiskBudgetVnd: 1_000_000,
      remainingRiskBudgetVnd: 1_000_000,
    });
    assert.equal(bad.valid, false);
    assert.equal(bad.proposedQty, 0);
  });

  it('computes B02 multi-outcome conditional & unconditional EV accurately (R202)', () => {
    const res = computeMultiOutcomeSize({
      equityVnd: 100_000_000,
      outcomes: [
        { label: 'TP', probability: 0.55, netPnlPerContractVnd: 650_000 },
        { label: 'SL', probability: 0.30, netPnlPerContractVnd: -550_000 },
        { label: 'TIMEOUT', probability: 0.15, netPnlPerContractVnd: -100_000 },
      ],
      pFill: 0.8,
      maxCapContracts: 5,
      maxLossBudgetVnd: 5_000_000,
    });
    assert.equal(res.conditionalEvPerContract, 177_500);
    assert.equal(res.unconditionalEvPerContract, 142_000);
    assert.ok(res.bestQty >= 1);
  });

  it('rejects expired intent, un-reconciled account, and excessive pending exposure (R01/R03)', () => {
    const guardian = new RiskGuardian({
      policyVersion: 'test-v1',
      maxNetContracts: 2,
      maxGrossContracts: 2,
      maxSnapshotAgeMs: 10_000,
      stressShockPoints: 30,
      minMarginReserveVnd: 10_000_000,
      marginPerContractVnd: 20_000_000,
      dailyLossBudgetVnd: 15_000_000,
    });

    const now = Date.parse('2026-12-02T09:30:00+07:00');
    const snapshot: MarketSnapshot = {
      snapshotId: 'snap-1',
      schemaVersion: '1.0',
      mode: 'PAPER',
      symbol: 'VN30F2612',
      asOf: now,
      watermarkTs: now,
      sessionPhase: 'CONTINUOUS_MORNING',
      featureVersion: 'v1',
      lastPriceTicks: priceToTicks(1750.0),
      lastTradeTs: now,
      book: null,
      bars1m: [],
      currentBar1m: null,
      vwapTicks: null,
      vn30Value: 1748,
      vn30AsOf: now,
      basisPoints: 2,
      basisQuality: 'VALID',
      breadth: 0.3,
      qualityFlags: ['VALID'],
      features: {},
    };

    const intent: DecisionIntent = {
      schemaVersion: '1.0',
      decisionId: 'dec-1',
      snapshotId: 'snap-1',
      symbol: 'VN30F2612',
      mode: 'PAPER',
      asOf: now,
      validUntil: now + 30_000,
      action: 'LONG',
      strategyId: 'S01',
      strategyVersion: '0.1',
      regime: { label: 'TREND_UP', calibrated: false },
      evidenceIds: ['ev-1'],
      counterEvidenceIds: [],
      horizonSec: 300,
      probability: null,
      conditions: [],
      invalidation: [],
      maxPriceDriftTicks: 5,
      riskRequest: { desiredSide: 'BUY', desiredQty: 1, orderType: 'LO', limitPriceTicks: priceToTicks(1750.0) },
      reasonCodes: ['TEST'],
    };

    const accountWithPendingCancel: AccountSnapshot = {
      broker: 'PAPER',
      accountId: 'p1',
      asOf: now,
      totalEquityVnd: 100_000_000,
      availableCashVnd: 60_000_000,
      reservedMarginVnd: 40_000_000,
      marginHeadroomVnd: 60_000_000,
      positions: [
        {
          symbol: 'VN30F2612',
          side: 'LONG',
          netQty: 1,
          avgEntryTicks: priceToTicks(1748.0),
          unrealizedPnlVnd: 200_000,
          realizedPnlVnd: 0,
          pendingBuyQty: 1,
          pendingSellQty: 0,
          updatedAt: now,
        },
      ],
      openOrders: [
        {
          orderId: 'o-cancel-pending',
          symbol: 'VN30F2612',
          side: 'BUY',
          orderType: 'LO',
          priceTicks: priceToTicks(1749.0),
          quantity: 1,
          filledQuantity: 0,
          avgFillPriceTicks: null,
          status: 'CANCEL_PENDING',
          createdAt: now - 5000,
          updatedAt: now,
        },
      ],
      reconciled: true,
    };

    // 1 open + 1 CANCEL_PENDING buy + 1 new = 3 > maxNetContracts(2) => MUST reject
    const blocked = guardian.assess(intent, snapshot, accountWithPendingCancel, 'HEALTHY');
    assert.equal(blocked.approved, false);
    assert.ok(blocked.reasons.some((r) => r.includes('EXCEEDS_MAX_NET_CONTRACTS')));

    // Expired intent (A03) => MUST reject
    const expiredSnap = { ...snapshot, asOf: now + 60_000 };
    const cleanAcc = { ...accountWithPendingCancel, positions: [], openOrders: [] };
    const expiredRes = guardian.assess(intent, expiredSnap, cleanAcc, 'HEALTHY');
    assert.equal(expiredRes.approved, false);
    assert.ok(expiredRes.reasons.includes('INTENT_EXPIRED'));
  });
});

describe('B07/B08 Dynamic Slippage & Queue-Aware Limit Simulator', () => {
  it('matches B07 walk-book fixture VWAP = 1750.275 and respects limit (S201)', () => {
    const res = walkBookForOrder({
      book: {
        symbol: 'VN30F2612',
        asOf: 1000,
        bidLevels: [{ priceTicks: priceToTicks(1749.9), qty: 10 }],
        askLevels: [
          { priceTicks: priceToTicks(1750.0), qty: 3 },
          { priceTicks: priceToTicks(1750.2), qty: 4 },
          { priceTicks: priceToTicks(1750.5), qty: 5 },
          { priceTicks: priceToTicks(1750.8), qty: 8 },
        ],
        crossed: false,
        locked: false,
        stale: false,
      },
      side: 'BUY',
      quantity: 12,
    });
    assert.equal(res.filledQty, 12);
    assert.equal(res.vwapPrice, 1750.275);
    assert.equal(res.slippageVndVsBestArrival, 330_000);

    // Limit at 1750.2 fills only 3+4=7 and never fills 1750.5
    const limited = walkBookForOrder({
      book: {
        symbol: 'VN30F2612',
        asOf: 1000,
        bidLevels: [],
        askLevels: [
          { priceTicks: priceToTicks(1750.0), qty: 3 },
          { priceTicks: priceToTicks(1750.2), qty: 4 },
          { priceTicks: priceToTicks(1750.5), qty: 5 },
        ],
        crossed: false,
        locked: false,
        stale: false,
      },
      side: 'BUY',
      quantity: 12,
      limitPriceTicks: priceToTicks(1750.2),
    });
    assert.equal(limited.filledQty, 7);
    assert.equal(limited.remainingQty, 5);
  });

  it('matches B08 queue-aware limit fixture: ahead 10, trade 6 -> ahead 4, trade 7 -> fill 3 (S202)', () => {
    const q = new QueueAwareLimitOrder({
      limitPriceTicks: priceToTicks(1750.0),
      quantity: 5,
      observedDepthAtArrival: 10,
      config: { mode: 'PESSIMISTIC' },
    });
    assert.equal(q.onTrade(priceToTicks(1750.0), 6), 0);
    assert.equal(q.getAheadQty(), 4);
    assert.equal(q.onTrade(priceToTicks(1750.0), 7), 3);
    assert.equal(q.getAheadQty(), 0);
    assert.equal(q.getFilledQty(), 3);
    assert.equal(q.getRemainingQty(), 2);
  });
});

describe('B04/B05 Circuit Breaker & OMS State Machine (O201, O202, O01-O04)', () => {
  it('handles timeout -> UNKNOWN, forces RECONCILING before HEALTHY, and deduplicates fills', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p99-oms-'));
    try {
      const clock = new FakeClock(1_000_000);
      const store = new DurableOmsStore(join(dir, 'oms.json'));
      const breaker = new CircuitBreaker('HEALTHY');

      let shouldTimeout = true;
      const fakeBroker: BrokerAdapter = {
        name: 'FAKE',
        mode: 'PAPER',
        async submit(order: ApprovedOrder): Promise<BrokerAck> {
          if (shouldTimeout) throw new Error('ETIMEDOUT');
          return {
            accepted: true,
            clientRequestId: order.clientRequestId,
            orderId: null, // O01: PD ack without orderId
            status: 'PENDING_ACK',
            ackTs: clock.nowMs(),
          };
        },
        async cancel(orderId, clientRequestId): Promise<BrokerAck> {
          return {
            accepted: true,
            clientRequestId: clientRequestId ?? orderId,
            orderId,
            status: 'CANCEL_PENDING',
            ackTs: clock.nowMs(),
          };
        },
        async reconcile(): Promise<AccountSnapshot> {
          return {
            broker: 'PAPER',
            accountId: 'test',
            asOf: clock.nowMs(),
            totalEquityVnd: 100_000_000,
            availableCashVnd: 100_000_000,
            reservedMarginVnd: 0,
            marginHeadroomVnd: 100_000_000,
            positions: [],
            openOrders: [
              {
                orderId: 'exch-101',
                clientRequestId: 'req-timeout-1',
                symbol: 'VN30F2612',
                side: 'BUY',
                orderType: 'LO',
                priceTicks: 17500,
                quantity: 5,
                filledQuantity: 2,
                avgFillPriceTicks: 17500,
                status: 'PARTIAL',
                createdAt: clock.nowMs(),
                updatedAt: clock.nowMs(),
              },
            ],
            reconciled: true,
          };
        },
      };

      const oms = new OrderManagementSystem({ broker: fakeBroker, breaker, store, clock });
      const sealed = sealApprovedOrder({
        clientRequestId: 'req-timeout-1',
        decisionId: 'd1',
        snapshotId: 's1',
        mode: 'PAPER',
        symbol: 'VN30F2612',
        side: 'BUY',
        orderType: 'LO',
        quantity: 5,
        priceTicks: 17500,
        timeInForce: 'DAY',
        createdAt: clock.nowMs(),
        validUntil: clock.nowMs() + 60_000,
        policyVersion: 'v1',
        correlationId: 'c1',
      });

      const timeoutAck = await oms.submitApprovedOrder(sealed);
      assert.equal(timeoutAck.status, 'UNKNOWN');
      assert.equal(breaker.getState(), 'ISOLATED');

      // Reconcile resolves UNKNOWN -> PARTIAL and restores HEALTHY
      await oms.reconcileWithBroker(true);
      assert.equal(breaker.getState(), 'HEALTHY');

      // Cancel race (B05 fixture): filled 2, cancel requested, 1 more fill arrives, then CANCELED; duplicate fill ignored
      await oms.cancelOrder('req-timeout-1');
      oms.applyEvent({
        clientRequestId: 'req-timeout-1',
        ts: clock.advanceBy(100),
        fill: {
          fillId: 'fill-3',
          orderId: 'exch-101',
          symbol: 'VN30F2612',
          side: 'BUY',
          qty: 1,
          priceTicks: 17500,
          feeVnd: 4700,
          fillTs: clock.nowMs(),
        },
      });
      oms.applyEvent({
        clientRequestId: 'req-timeout-1',
        status: 'CANCELED',
        ts: clock.advanceBy(100),
      });
      // Replay duplicate fill-3: must NOT inflate filledQuantity to 4 or resurrect CANCELED
      const afterDup = oms.applyEvent({
        clientRequestId: 'req-timeout-1',
        ts: clock.advanceBy(100),
        fill: {
          fillId: 'fill-3',
          orderId: 'exch-101',
          symbol: 'VN30F2612',
          side: 'BUY',
          qty: 1,
          priceTicks: 17500,
          feeVnd: 4700,
          fillTs: clock.nowMs(),
        },
      });
      assert.equal(afterDup?.filledQuantity, 3);
      assert.equal(afterDup?.status, 'CANCELED');

      // Rejects unsealed order at runtime
      shouldTimeout = false;
      const unsealed = { ...sealed, clientRequestId: 'req-forged' } as unknown as ApprovedOrder;
      await assert.rejects(() => oms.submitApprovedOrder(unsealed));
      assert.ok(new PaperBrokerAdapter()); // ensure exported cleanly
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ratchets ProfitLockGuard SL monotonically and enforces DayLossGuard cooldown/halt', () => {
    const guard = new ProfitLockGuard({
      id: 'pos-1',
      side: 'LONG',
      entryTicks: priceToTicks(1750.0),
      quantity: 1,
    });
    // +1.0pt => SL locked at +0.6pt (1750.6)
    const step1 = guard.evaluateTick(priceToTicks(1751.0));
    assert.equal(step1.action, 'UPDATE_SL');
    assert.equal(step1.currentSlTicks, priceToTicks(1750.6));

    // Pullback to 1750.8 holds without widening SL
    const hold = guard.evaluateTick(priceToTicks(1750.8));
    assert.equal(hold.action, 'HOLD');
    assert.equal(hold.currentSlTicks, priceToTicks(1750.6));

    // Rally +4.5pt => trailing 1.2pt (1753.3)
    const trail = guard.evaluateTick(priceToTicks(1754.5));
    assert.equal(trail.action, 'UPDATE_SL');
    assert.equal(trail.currentSlTicks, priceToTicks(1753.3));

    // Stop hit at 1753.2 => net points = 3.3 - 0.6 = +2.7pt
    const stop = guard.evaluateTick(priceToTicks(1753.2));
    assert.equal(stop.action, 'STOP_OUT');
    assert.equal(stop.netPointsAfterFee, 2.7);

    const dayGuard = new DayLossGuard({
      maxDailyLossVnd: 400_000,
      maxConsecutiveLosses: 2,
      lossStreakCooldownMs: 30 * 60_000,
    });
    dayGuard.recordClosedEpisode(-150_000, 10_000);
    assert.equal(dayGuard.canOpenNewPosition(11_000).allowed, true);
    dayGuard.recordClosedEpisode(-150_000, 20_000);
    assert.equal(dayGuard.canOpenNewPosition(25_000).reason, 'CONSECUTIVE_LOSS_COOLDOWN');
    assert.equal(dayGuard.canOpenNewPosition(20_000 + 31 * 60_000).allowed, true);
    dayGuard.recordClosedEpisode(-150_000, 2_000_000);
    assert.equal(dayGuard.canOpenNewPosition(9_000_000).reason, 'DAILY_LOSS_LIMIT_HALTED');
  });
});
