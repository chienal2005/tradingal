import { randomUUID } from 'node:crypto';
import type {
  IndexTickMessage,
  MarketFlagMessage,
  QuoteMessage,
  TradeMessage,
} from '@ssi.developer/ssi-sdk';
import {
  getSessionPhase,
  priceToTicks,
  type AggressorSide,
  type BookLevel,
  type DataQualityFlag,
  type EventEnvelope,
  type IndexPayload,
  type QuotePayload,
  type StatusPayload,
  type TickPayload,
} from '../domain/index.js';

/**
 * Parse SSI time text (e.g., "09:15:02", "2026/12/02 09:15:02", or ISO) into epoch ms.
 * Falls back to null if unparseable (never invents an exchange timestamp).
 */
export function parseSsiTimestampMs(timeText: string | undefined, referenceUtcMs: number): number | null {
  if (!timeText || !timeText.trim()) return null;
  const trimmed = timeText.trim();

  // Direct ISO or YYYY/MM/DD HH:mm:ss
  if (/^\d{4}[-/]\d{2}[-/]\d{2}/.test(trimmed)) {
    const normalized = trimmed.replace(/\//g, '-').replace(' ', 'T');
    const withTz = /(?:Z|[+-]\d{2}:\d{2})$/.test(normalized) ? normalized : `${normalized}+07:00`;
    const parsed = Date.parse(withTz);
    return Number.isFinite(parsed) ? parsed : null;
  }

  // HH:mm:ss or HH:mm:ss.SSS relative to VN date of referenceUtcMs
  const hmsMatch = /^(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?$/.exec(trimmed);
  if (hmsMatch) {
    const vnDate = new Date(referenceUtcMs + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const msPart = hmsMatch[4] ? hmsMatch[4].padEnd(3, '0') : '000';
    const iso = `${vnDate}T${hmsMatch[1]}:${hmsMatch[2]}:${hmsMatch[3]}.${msPart}+07:00`;
    const parsed = Date.parse(iso);
    return Number.isFinite(parsed) ? parsed : null;
  }

  return null;
}

export function mapSsiAggressor(side: string | undefined): {
  aggressor: AggressorSide;
  inferred: boolean;
} {
  const s = (side ?? '').trim().toUpperCase();
  if (s === 'B' || s === 'BUY') {
    return { aggressor: 'BUY', inferred: false };
  }
  if (s === 'S' || s === 'SELL') {
    return { aggressor: 'SELL', inferred: false };
  }
  return { aggressor: 'UNKNOWN', inferred: false };
}

export class SsiNormalizer {
  private readonly lastSeqByKey = new Map<string, number>();

  normalizeTrade(
    msg: TradeMessage,
    receivedTs: number,
    processTs: number = Date.now(),
    sequence: number | null = null,
    correlationId: string = randomUUID(),
  ): EventEnvelope<TickPayload> {
    const exchangeTs = parseSsiTimestampMs(msg.tradingTime, receivedTs);
    const { aggressor, inferred } = mapSsiAggressor(msg.side);
    const quality: DataQualityFlag[] = ['VALID'];
    if (aggressor === 'UNKNOWN') {
      quality.push('UNKNOWN');
    }

    return {
      schemaVersion: '1.0',
      eventId: `ssi-trade-${msg.symbol}-${receivedTs}-${msg.totalVolume ?? 0}-${msg.price}-${msg.quantity}-${randomUUID().slice(0, 8)}`,
      correlationId,
      source: 'SSI_WS',
      symbol: msg.symbol,
      exchangeTs,
      receivedTs,
      processTs,
      sequence,
      quality,
      payload: {
        kind: 'TRADE',
        priceTicks: priceToTicks(msg.price),
        qty: Math.max(0, Math.round(msg.quantity)),
        aggressor,
        aggressorInferred: inferred,
        totalVolume: Number.isFinite(msg.totalVolume) ? Math.round(msg.totalVolume) : undefined,
      },
    };
  }

  normalizeQuote(
    msg: QuoteMessage,
    receivedTs: number,
    processTs: number = Date.now(),
    sequence: number | null = null,
    correlationId: string = randomUUID(),
  ): EventEnvelope<QuotePayload> {
    const exchangeTs = parseSsiTimestampMs(msg.tradingTime, receivedTs);
    const bidLevels: BookLevel[] = [];
    const askLevels: BookLevel[] = [];

    for (let i = 0; i < (msg.bidPrices?.length ?? 0); i++) {
      const p = msg.bidPrices[i];
      const q = msg.bidVolumes[i] ?? 0;
      if (Number.isFinite(p) && p > 0 && Number.isFinite(q) && q >= 0) {
        bidLevels.push({ priceTicks: priceToTicks(p), qty: Math.round(q) });
      }
    }
    for (let i = 0; i < (msg.askPrices?.length ?? 0); i++) {
      const p = msg.askPrices[i];
      const q = msg.askVolumes[i] ?? 0;
      if (Number.isFinite(p) && p > 0 && Number.isFinite(q) && q >= 0) {
        askLevels.push({ priceTicks: priceToTicks(p), qty: Math.round(q) });
      }
    }

    const quality: DataQualityFlag[] = ['VALID'];
    if (bidLevels.length === 0 && askLevels.length === 0) {
      quality.push('UNKNOWN');
    }

    return {
      schemaVersion: '1.0',
      eventId: `ssi-quote-${msg.symbol}-${receivedTs}-${randomUUID().slice(0, 8)}`,
      correlationId,
      source: 'SSI_WS',
      symbol: msg.symbol,
      exchangeTs,
      receivedTs,
      processTs,
      sequence,
      quality,
      payload: {
        kind: 'QUOTE',
        bidLevels,
        askLevels,
        isSnapshot: true,
      },
    };
  }

  normalizeIndexTick(
    msg: IndexTickMessage,
    receivedTs: number,
    processTs: number = Date.now(),
    correlationId: string = randomUUID(),
  ): EventEnvelope<IndexPayload> | null {
    if (msg.value === undefined || !Number.isFinite(msg.value) || msg.value <= 0) {
      return null;
    }
    const exchangeTs = parseSsiTimestampMs(msg.tradingTime, receivedTs);
    return {
      schemaVersion: '1.0',
      eventId: `ssi-index-${msg.symbol}-${receivedTs}-${randomUUID().slice(0, 8)}`,
      correlationId,
      source: 'SSI_WS',
      symbol: msg.symbol,
      exchangeTs,
      receivedTs,
      processTs,
      sequence: null,
      quality: ['VALID'],
      payload: {
        kind: 'INDEX',
        value: msg.value,
        change: msg.change,
        advances: msg.advances,
        declines: msg.declines,
        noChange: msg.noChange,
        totalVolume: msg.totalQuantity,
        totalValue: msg.totalValue,
      },
    };
  }

  normalizeMarketFlag(
    msg: MarketFlagMessage,
    receivedTs: number,
    processTs: number = Date.now(),
    correlationId: string = randomUUID(),
  ): EventEnvelope<StatusPayload> {
    const exchangeTs = parseSsiTimestampMs(msg.tradingTime, receivedTs);
    return {
      schemaVersion: '1.0',
      eventId: `ssi-flag-${msg.board}-${receivedTs}-${randomUUID().slice(0, 8)}`,
      correlationId,
      source: 'SSI_WS',
      symbol: msg.board,
      exchangeTs,
      receivedTs,
      processTs,
      sequence: null,
      quality: ['VALID'],
      payload: {
        kind: 'STATUS',
        board: msg.board,
        flag: msg.flag,
        sessionPhase: getSessionPhase(exchangeTs ?? receivedTs),
      },
    };
  }
}
