import { randomUUID } from 'node:crypto';
import {
  getSessionPhase,
  isContinuousSession,
  priceToTicks,
  resolveLiveContracts,
  SystemClock,
  type AggressorSide,
  type Clock,
  type EventEnvelope,
  type MarketSource,
} from '../domain/index.js';
import { fetchSsiAndVpsSnapshot, type PsExchangeSnapshot } from './ps-flow-tracker.js';

export interface PublicFeedOptions {
  readonly symbol?: string;
  readonly pollIntervalMs?: number;
  readonly clock?: Clock;
  readonly onPollError?: (err: string) => void;
  readonly onExchangeSnapshot?: (snap: PsExchangeSnapshot) => void;
}

interface EntradeOhlcResponse {
  readonly t?: number[];
  readonly o?: number[];
  readonly h?: number[];
  readonly l?: number[];
  readonly c?: number[];
  readonly v?: number[];
}

/**
 * Pure-code public VN30F + VN30 market feed (SSI iBoard + VPS PS Snapshot + Entrade/VPS OHLC).
 * Polls during active HNX market hours and emits standard EventEnvelopes with real 10-level book,
 * active Buy/Sell trade deltas, and VN30 index ticks.
 */
export class PublicVn30fMarketSource implements MarketSource {
  readonly name = 'PUBLIC_SSI_VPS_FEED';
  private readonly pollIntervalMs: number;
  private readonly clock: Clock;
  private readonly onPollError?: (err: string) => void;
  private readonly onExchangeSnapshot?: (snap: PsExchangeSnapshot) => void;
  private explicitSymbol?: string;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private lastCumVol: number | null = null;
  private lastMatchedLong: number | null = null;
  private lastMatchedShort: number | null = null;
  private lastPriceTicks: number | null = null;
  private seq = 0;

  constructor(options: PublicFeedOptions = {}) {
    this.explicitSymbol = options.symbol;
    this.pollIntervalMs = options.pollIntervalMs ?? 3_000;
    this.clock = options.clock ?? new SystemClock();
    this.onPollError = options.onPollError;
    this.onExchangeSnapshot = options.onExchangeSnapshot;
  }

  async resolveSymbol(): Promise<string> {
    if (this.explicitSymbol) return this.explicitSymbol;
    const contracts = await resolveLiveContracts({ utcMs: this.clock.nowMs() });
    this.explicitSymbol = contracts.f1.symbol;
    return this.explicitSymbol;
  }

  async warmupFromOhlc(symbol: string, onEvent: (ev: EventEnvelope) => void): Promise<number> {
    const nowSec = Math.floor(this.clock.nowMs() / 1000);
    const fromSec = nowSec - 2 * 86_400;
    const urls = [
      `https://services.entrade.com.vn/chart-api/v2/ohlcs/derivative?symbol=${encodeURIComponent(symbol)}&resolution=1&from=${fromSec}&to=${nowSec}`,
      `https://histdatafeed.vps.com.vn/tradingview/history?symbol=${encodeURIComponent(symbol)}&resolution=1&from=${fromSec}&to=${nowSec}`,
    ];

    for (const url of urls) {
      try {
        const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' } });
        if (!res.ok) continue;
        const data = (await res.json()) as EntradeOhlcResponse;
        if (!Array.isArray(data.t) || !Array.isArray(data.c) || data.c.length === 0) continue;

        const len = Math.min(data.t.length, data.c.length, 60);
        const startIdx = data.c.length - len;
        let emitted = 0;
        for (let i = startIdx; i < data.c.length; i++) {
          const tsMs = data.t[i] * 1000;
          const close = data.c[i];
          const vol = Math.max(1, Math.round(data.v?.[i] ?? 1));
          if (!Number.isFinite(close) || close <= 0) continue;
          this.seq += 1;
          onEvent({
            schemaVersion: '1.0',
            eventId: `pub-hist-${symbol}-${tsMs}-${i}`,
            correlationId: `warmup-${symbol}`,
            source: 'ENTRADE',
            symbol,
            exchangeTs: tsMs,
            receivedTs: tsMs,
            processTs: this.clock.nowMs(),
            sequence: this.seq,
            quality: ['VALID', 'APPROXIMATE'],
            payload: {
              kind: 'TRADE',
              priceTicks: priceToTicks(close),
              qty: vol,
              aggressor: 'UNKNOWN',
              aggressorInferred: false,
            },
          });
          emitted += 1;
        }
        return emitted;
      } catch {
        // try next source
      }
    }
    return 0;
  }

  async start(onEvent: (event: EventEnvelope) => void): Promise<void> {
    if (this.running) return;
    this.running = true;
    const symbol = await this.resolveSymbol();
    await this.warmupFromOhlc(symbol, onEvent);

    const pollOnce = async () => {
      if (!this.running) return;
      const now = this.clock.nowMs();
      const phase = getSessionPhase(now);
      if (!isContinuousSession(phase) && phase !== 'ATO' && phase !== 'ATC') {
        return;
      }
      try {
        await this.fetchSnapshot(symbol, onEvent);
      } catch (err) {
        this.onPollError?.(err instanceof Error ? err.message : String(err));
      }
    };

    await pollOnce();
    this.timer = setInterval(() => {
      void pollOnce();
    }, this.pollIntervalMs);
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async fetchSnapshot(symbol: string, onEvent: (ev: EventEnvelope) => void): Promise<void> {
    const now = this.clock.nowMs();
    const snap = await fetchSsiAndVpsSnapshot(symbol, now);
    if (!snap) return;

    this.onExchangeSnapshot?.(snap);

    if (snap.bidLevels.length > 0 || snap.askLevels.length > 0) {
      this.seq += 1;
      onEvent({
        schemaVersion: '1.0',
        eventId: `pub-q-${symbol}-${now}-${randomUUID().slice(0, 6)}`,
        correlationId: `pub-${symbol}`,
        source: 'ENTRADE',
        symbol,
        exchangeTs: now,
        receivedTs: now,
        processTs: now,
        sequence: this.seq,
        quality: ['VALID'],
        payload: {
          kind: 'QUOTE',
          bidLevels: snap.bidLevels,
          askLevels: snap.askLevels,
          isSnapshot: true,
        },
      });
    }

    if (snap.vn30Value !== null && snap.vn30Value > 0) {
      this.seq += 1;
      onEvent({
        schemaVersion: '1.0',
        eventId: `pub-idx-VN30-${now}-${randomUUID().slice(0, 6)}`,
        correlationId: `pub-${symbol}`,
        source: 'ENTRADE',
        symbol: 'VN30',
        exchangeTs: now,
        receivedTs: now,
        processTs: now,
        sequence: this.seq,
        quality: ['VALID'],
        payload: {
          kind: 'INDEX',
          value: snap.vn30Value,
        },
      });
    }

    const priceTicks = priceToTicks(snap.lastPrice);
    const cumVol = snap.matchedTotal ?? 0;
    const dLong =
      this.lastMatchedLong !== null && snap.matchedLong !== null && snap.matchedLong >= this.lastMatchedLong
        ? snap.matchedLong - this.lastMatchedLong
        : 0;
    const dShort =
      this.lastMatchedShort !== null && snap.matchedShort !== null && snap.matchedShort >= this.lastMatchedShort
        ? snap.matchedShort - this.lastMatchedShort
        : 0;

    let aggressor: AggressorSide = 'UNKNOWN';
    if (dLong > dShort) aggressor = 'BUY';
    else if (dShort > dLong) aggressor = 'SELL';

    const volDelta =
      this.lastCumVol !== null && cumVol > this.lastCumVol
        ? Math.round(cumVol - this.lastCumVol)
        : this.lastCumVol === null
          ? 1
          : 0;

    if (volDelta > 0 || this.lastPriceTicks !== priceTicks) {
      this.seq += 1;
      onEvent({
        schemaVersion: '1.0',
        eventId: `pub-t-${symbol}-${now}-${randomUUID().slice(0, 6)}`,
        correlationId: `pub-${symbol}`,
        source: 'ENTRADE',
        symbol,
        exchangeTs: now,
        receivedTs: now,
        processTs: now,
        sequence: this.seq,
        quality: ['VALID'],
        payload: {
          kind: 'TRADE',
          priceTicks,
          qty: Math.max(1, volDelta),
          aggressor,
          aggressorInferred: false,
          totalVolume: cumVol > 0 ? cumVol : undefined,
        },
      });
    }

    if (cumVol > 0) this.lastCumVol = cumVol;
    if (snap.matchedLong !== null) this.lastMatchedLong = snap.matchedLong;
    if (snap.matchedShort !== null) this.lastMatchedShort = snap.matchedShort;
    this.lastPriceTicks = priceTicks;
  }
}
