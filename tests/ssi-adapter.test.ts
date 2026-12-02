import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DataType, type IndexTickMessage, type MarketFlagMessage, type QuoteMessage, type TradeMessage } from '@ssi.developer/ssi-sdk';
import { priceToTicks } from '../packages/domain/index.js';
import { mapSsiOrderStatus, parseSsiTimestampMs, SsiNormalizer } from '../packages/ssi-adapter/index.js';

describe('SSI FastConnect v3 Normalizer & Status Mapping', () => {
  it('normalizes SSI Trade, Quote, IndexTick, and MarketFlag into integer-tick EventEnvelopes', () => {
    const norm = new SsiNormalizer();
    const rxMs = Date.parse('2026-12-02T09:20:05+07:00');

    const tradeMsg: TradeMessage = {
      type: DataType.TRADE,
      tradingTime: '09:20:04',
      symbol: 'VN30F2612',
      price: 1752.4,
      quantity: 5,
      side: 'U',
      totalVolume: 1200,
    };
    const evTrade = norm.normalizeTrade(tradeMsg, rxMs, rxMs + 1, 10);
    assert.equal(evTrade.payload.kind, 'TRADE');
    assert.equal(evTrade.payload.priceTicks, priceToTicks(1752.4));
    assert.equal(evTrade.payload.aggressor, 'UNKNOWN');
    assert.ok(evTrade.quality.includes('UNKNOWN'));
    assert.equal(evTrade.exchangeTs, Date.parse('2026-12-02T09:20:04+07:00'));

    const quoteMsg: QuoteMessage = {
      type: DataType.QUOTE,
      tradingTime: '09:20:05',
      symbol: 'VN30F2612',
      bidPrices: [1752.3, 1752.2],
      bidVolumes: [12, 25],
      askPrices: [1752.5, 1752.6],
      askVolumes: [8, 19],
    };
    const evQuote = norm.normalizeQuote(quoteMsg, rxMs, rxMs + 1, 11);
    assert.equal(evQuote.payload.kind, 'QUOTE');
    assert.equal(evQuote.payload.bidLevels[0].priceTicks, 17523);
    assert.equal(evQuote.payload.askLevels[0].qty, 8);

    const idxMsg: IndexTickMessage = {
      type: DataType.TRADE,
      symbol: 'VN30',
      board: 'HOSE',
      status: 'O',
      tradingTime: '09:20:05',
      value: 1749.85,
      advances: 20,
      declines: 7,
      noChange: 3,
      raw: {},
    };
    const evIdx = norm.normalizeIndexTick(idxMsg, rxMs, rxMs + 1);
    assert.ok(evIdx && evIdx.payload.kind === 'INDEX');
    assert.equal(evIdx.payload.value, 1749.85);

    const flagMsg: MarketFlagMessage = {
      board: 'DER',
      tradingTime: '09:00:00',
      flag: 'LO',
    };
    const evFlag = norm.normalizeMarketFlag(flagMsg, rxMs);
    assert.equal(evFlag.payload.kind, 'STATUS');
    assert.equal(evFlag.payload.flag, 'LO');
  });

  it('maps SSI order statuses including PD ack without orderId', () => {
    assert.equal(mapSsiOrderStatus('PD'), 'PENDING_ACK');
    assert.equal(mapSsiOrderStatus('WA'), 'WORKING');
    assert.equal(mapSsiOrderStatus('PF'), 'PARTIAL');
    assert.equal(mapSsiOrderStatus('FF'), 'FILLED');
    assert.equal(mapSsiOrderStatus('CL'), 'CANCELED');
    assert.equal(mapSsiOrderStatus('RJ'), 'REJECTED');
    assert.equal(parseSsiTimestampMs('', 1000), null);
  });
});
