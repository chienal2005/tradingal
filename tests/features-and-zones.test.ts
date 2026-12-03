import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { priceToTicks, ticksToPrice, type EventEnvelope } from '../packages/domain/index.js';
import {
  BarAggregator,
  computeEfficiencyRatio,
  computeEmaSeries,
  computeSma,
  computeWilderRsi,
  MarketStateStore,
  OrderBookTracker,
  PsFlowDeltaTracker,
  formatPsFlowTelegramReport,
} from '../packages/features/index.js';
import {
  buildFibonacciExtensionZones,
  buildFibonacciRetracementZones,
  DirectionalSwingTracker,
  mergeConfluenceZones,
  updateZoneState,
} from '../packages/zones/index.js';
import { DoubleSweepDetector } from '../packages/detectors/index.js';

describe('Features, Indicators & Order Book OFI', () => {
  it('computes SMA, EMA, Wilder RSI and handles flat/zero-loss series cleanly', () => {
    assert.equal(computeSma([1, 2, 3, 4], 5), null);
    assert.equal(computeSma([10, 20, 30, 40], 4), 25);

    const ema = computeEmaSeries([10, 11, 12, 13, 14], 3);
    assert.equal(ema[0], null);
    assert.equal(ema[1], null);
    assert.equal(ema[2], 11); // SMA seed of [10,11,12]
    assert.equal(ema[3], 12); // 0.5*13 + 0.5*11

    // Flat series RSI = 50 (never NaN)
    const flatRsi = computeWilderRsi(new Array(20).fill(1750), 14);
    assert.equal(flatRsi, 50);

    // Strictly rising series RSI = 100
    const rising = Array.from({ length: 20 }, (_, i) => 1700 + i);
    assert.equal(computeWilderRsi(rising, 14), 100);

    // Efficiency ratio on flat = 0
    assert.equal(computeEfficiencyRatio(new Array(15).fill(1750), 10), 0);
  });

  it('never merges morning and afternoon bars across lunch break (D05)', () => {
    const agg = new BarAggregator('1m');
    const amTs = Date.parse('2026-12-02T11:29:30+07:00');
    const pmTs = Date.parse('2026-12-02T13:00:10+07:00');

    agg.onTrade('VN30F2612', amTs, 17500, 5, 'BUY');
    const res = agg.onTrade('VN30F2612', pmTs, 17510, 3, 'SELL');

    assert.ok(res.closed);
    assert.equal(res.closed.partial, false);
    assert.equal(res.closed.volume, 5);
    assert.equal(res.current.partial, true);
    assert.equal(res.current.volume, 3);
  });

  it('computes A13 L1 QI, microprice and OFI (bid+10 & ask+10 => OFI=0)', () => {
    const tracker = new OrderBookTracker(60_000);
    const t0 = Date.parse('2026-12-02T09:30:00+07:00');

    const m1 = tracker.onBook({
      symbol: 'VN30F2612',
      asOf: t0,
      bidLevels: [{ priceTicks: priceToTicks(1751.9), qty: 65 }],
      askLevels: [{ priceTicks: priceToTicks(1752.0), qty: 30 }],
      crossed: false,
      locked: false,
      stale: false,
    });
    assert.equal(m1.valid, true);
    assert.ok(Math.abs((m1.queueImbalance ?? 0) - 0.368421) < 1e-4);
    assert.ok(Math.abs((m1.micropriceTicks ?? 0) - 17519.6842) < 1e-2);

    // Bid size +10 and Ask size +10 at unchanged prices => OFI change = +10 - 10 = 0
    const m2 = tracker.onBook({
      symbol: 'VN30F2612',
      asOf: t0 + 1000,
      bidLevels: [{ priceTicks: priceToTicks(1751.9), qty: 75 }],
      askLevels: [{ priceTicks: priceToTicks(1752.0), qty: 40 }],
      crossed: false,
      locked: false,
      stale: false,
    });
    assert.equal(m2.ofiWindow, 0);

    // Crossed book resets OFI
    const m3 = tracker.onBook({
      symbol: 'VN30F2612',
      asOf: t0 + 2000,
      bidLevels: [{ priceTicks: priceToTicks(1752.5), qty: 10 }],
      askLevels: [{ priceTicks: priceToTicks(1752.0), qty: 10 }],
      crossed: true,
      locked: false,
      stale: false,
    });
    assert.equal(m3.valid, false);
    assert.equal(m3.ofiWindow, 0);
  });

  it('marks basis STALE when VN30 cash feed lags beyond threshold (D04)', () => {
    const store = new MarketStateStore({
      mode: 'REPLAY',
      primarySymbol: 'VN30F2612',
      maxAgeCashMs: 5_000,
      maxAgeF1Ms: 5_000,
    });

    const t0 = Date.parse('2026-12-02T09:30:00+07:00');
    const vn30Ev: EventEnvelope = {
      schemaVersion: '1.0',
      eventId: 'idx-1',
      correlationId: 'c1',
      source: 'FIXTURE',
      symbol: 'VN30',
      exchangeTs: t0,
      receivedTs: t0,
      processTs: t0,
      sequence: null,
      quality: ['VALID'],
      payload: { kind: 'INDEX', value: 1748.0 },
    };
    store.apply(vn30Ev);

    const f1Fresh: EventEnvelope = {
      schemaVersion: '1.0',
      eventId: 'tr-1',
      correlationId: 'c1',
      source: 'FIXTURE',
      symbol: 'VN30F2612',
      exchangeTs: t0 + 1000,
      receivedTs: t0 + 1000,
      processTs: t0 + 1000,
      sequence: 1,
      quality: ['VALID'],
      payload: { kind: 'TRADE', priceTicks: priceToTicks(1750.0), qty: 2, aggressor: 'BUY', aggressorInferred: false },
    };
    const snap1 = store.apply(f1Fresh);
    assert.equal(snap1.basisQuality, 'VALID');
    assert.equal(snap1.basisPoints, 2.0);

    // 10s later, VN30 has not updated => basis must be marked STALE
    const f1Later: EventEnvelope = {
      ...f1Fresh,
      eventId: 'tr-2',
      receivedTs: t0 + 10_000,
      processTs: t0 + 10_000,
    };
    const snap2 = store.apply(f1Later);
    assert.equal(snap2.basisQuality, 'STALE');
    assert.equal(snap2.basisPoints, null);
  });
});

describe('A03-A07 / A16 / A32 Causal Swings, Fibo Zones, Confluence & Double Sweep', () => {
  it('matches A04/A05/A32 Fibonacci retracement & extension fixtures', () => {
    const zones = buildFibonacciRetracementZones({
      anchorA: 1740,
      anchorB: 1760,
      anchorVersion: 1,
      confirmedAt: 1000,
      atr1m: 1.6, // 0.25 * 1.6 = 0.4 halfWidth
    });
    const z382 = zones.find((z) => z.id.endsWith('-0.382'))!;
    assert.equal(ticksToPrice(z382.lowTicks), 1751.9);
    assert.equal(ticksToPrice(z382.highTicks), 1752.8);

    // Downswing A=1760, B=1740 => R(0.618) = 1752.36
    const downZones = buildFibonacciRetracementZones({
      anchorA: 1760,
      anchorB: 1740,
      anchorVersion: 2,
      confirmedAt: 2000,
      atr1m: 1.6,
    });
    const dz618 = downZones.find((z) => z.id.endsWith('-0.618'))!;
    assert.ok(Math.abs((dz618.mathLowPrice + dz618.mathHighPrice) / 2 - 1752.36) < 1e-4);

    // Extension A=1740, B=1760, C=1750 => 1770, 1775.44, 1782.36
    const ext = buildFibonacciExtensionZones({
      anchorA: 1740,
      anchorB: 1760,
      anchorC: 1750,
      anchorVersion: 1,
      confirmedAt: 3000,
    });
    assert.ok(Math.abs((ext[0].mathLowPrice + ext[0].mathHighPrice) / 2 - 1770.0) < 1e-4);
    assert.ok(Math.abs((ext[1].mathLowPrice + ext[1].mathHighPrice) / 2 - 1775.44) < 1e-4);
    assert.ok(Math.abs((ext[2].mathLowPrice + ext[2].mathHighPrice) / 2 - 1782.36) < 1e-4);
  });

  it('deduplicates same-anchor Fibo levels in zone fusion and detects GAP_CROSS (A06/A07)', () => {
    const fibo = buildFibonacciRetracementZones({
      anchorA: 1740,
      anchorB: 1760,
      anchorVersion: 1,
      confirmedAt: 1000,
      originFamily: 'fibo-anchor-1',
    });
    const merged = mergeConfluenceZones(fibo, { maxGapTicks: 50, maxWidthTicks: 200 });
    // Even if merged, same originFamily counts strength = 1
    assert.equal(merged[0].strength, 1);

    const z382 = fibo.find((z) => z.id.endsWith('-0.382'))!;
    const touch = updateZoneState({
      zone: z382,
      prevPriceTicks: priceToTicks(1753.0),
      lastPriceTicks: priceToTicks(1752.5),
      bestBidTicks: priceToTicks(1752.4),
      bestAskTicks: priceToTicks(1752.6),
    });
    assert.equal(touch.event, 'TOUCH_LAST');

    // Jump 1753.5 -> 1751.0 across zone [1751.9, 1752.8]
    const gap = updateZoneState({
      zone: z382,
      prevPriceTicks: priceToTicks(1753.5),
      lastPriceTicks: priceToTicks(1751.0),
      bestBidTicks: priceToTicks(1750.9),
      bestAskTicks: priceToTicks(1751.1),
    });
    assert.equal(gap.event, 'GAP_CROSS');
  });

  it('confirms directional swings causally without backdating confirmTs (A03) and detects DOUBLE_SWEEP (A16)', () => {
    const tracker = new DirectionalSwingTracker();
    tracker.onPrice(17400, 1000, 30);
    const up = tracker.onPrice(17600, 2000, 30);
    assert.equal(up.newlyConfirmed, null);
    const rev = tracker.onPrice(17560, 3000, 30);
    assert.ok(rev.newlyConfirmed);
    assert.equal(rev.newlyConfirmed.priceTicks, 17600);
    assert.equal(rev.newlyConfirmed.pivotTs, 2000);
    assert.equal(rev.newlyConfirmed.confirmTs, 3000);

    const detector = new DoubleSweepDetector({
      rangeHighTicks: priceToTicks(1760.0),
      rangeLowTicks: priceToTicks(1750.0),
      probeBufferTicks: 2,
    });
    const store = new MarketStateStore({ mode: 'REPLAY', primarySymbol: 'VN30F2612' });
    const baseTs = Date.parse('2026-12-02T09:30:00+07:00');

    const prices = [1755.0, 1760.5, 1758.0, 1749.5, 1752.0];
    let lastEvents: ReturnType<DoubleSweepDetector['evaluate']> = [];
    prices.forEach((p, idx) => {
      const snap = store.apply({
        schemaVersion: '1.0',
        eventId: `sw-${idx}`,
        correlationId: 'sw',
        source: 'FIXTURE',
        symbol: 'VN30F2612',
        exchangeTs: baseTs + idx * 10_000,
        receivedTs: baseTs + idx * 10_000,
        processTs: baseTs + idx * 10_000,
        sequence: idx,
        quality: ['VALID'],
        payload: { kind: 'TRADE', priceTicks: priceToTicks(p), qty: 2, aggressor: 'UNKNOWN', aggressorInferred: false },
      });
      lastEvents = detector.evaluate(snap);
    });
    assert.equal(lastEvents.length, 1);
    assert.equal(lastEvents[0].state, 'DOUBLE_SWEEP');
  });

  it('tracks SSI matched Long/Short and VPS resting Bid/Ask deltas + flow hypothesis', () => {
    const tracker = new PsFlowDeltaTracker();
    const t1 = Date.parse('2026-12-03T09:20:00+07:00');
    const t2 = Date.parse('2026-12-03T09:25:00+07:00');

    const snap1 = {
      symbol: '41I1GC000',
      timestampMs: t1,
      lastPrice: 1756.0,
      refPrice: 1760.0,
      changePoints: -4.0,
      changePct: -0.23,
      openInterest: 32000,
      vn30Value: 1755.0,
      basisPoints: 1.0,
      matchedLong: 10_000,
      matchedShort: 11_000,
      matchedTotal: 21_000,
      matchedLongPct: 47.6,
      matchedShortPct: 52.4,
      restingLong: 4_000,
      restingShort: 8_000,
      restingLongPct: 33.3,
      restingShortPct: 66.7,
      bidLevels: [],
      askLevels: [],
      foreignBuy: 100,
      foreignSell: 100,
      sources: ['SSI_IBOARD', 'VPS_PS_SNAPSHOT'],
    };

    const a1 = tracker.update(snap1);
    assert.equal(a1.deltaMatchedLong, null);

    const a2 = tracker.update({
      ...snap1,
      timestampMs: t2,
      lastPrice: 1756.2,
      matchedLong: 10_300,
      matchedShort: 11_200,
      matchedTotal: 21_500,
      matchedLongPct: 47.9,
      matchedShortPct: 52.1,
      restingLong: 4_500,
      restingShort: 7_800,
      restingLongPct: 36.6,
      restingShortPct: 63.4,
    });

    assert.equal(a2.deltaMatchedLong, 300);
    assert.equal(a2.deltaMatchedShort, 200);
    assert.equal(a2.deltaMatchedNet, 100);
    assert.equal(a2.deltaMatchedLongPct, 60);
    assert.equal(a2.deltaRestingLong, 500);
    assert.equal(a2.deltaRestingShort, -200);
    assert.match(a2.ssiInsight, /CHƯA nên Short đuổi/);
    assert.match(a2.vpsInsight, /kê bồi thêm/);

    const text = formatPsFlowTelegramReport(a2);
    assert.match(text, /KHỚP LỆNH CHỦ ĐỘNG TRONG NGÀY \(SSI\)/);
    assert.match(text, /KHỐI LƯỢNG ĐANG KÊ CHỜ KHỚP \(VPS\)/);
    assert.match(text, /Biến thiên 09:20 ➔ 09:25/);
  });
});
