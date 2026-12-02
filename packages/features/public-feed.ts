import { randomUUID } from 'node:crypto';
import {
  getSessionPhase,
  isContinuousSession,
  priceToTicks,
  resolveLiveContracts,
  SystemClock,
  type BookLevel,
  type Clock,
  type EventEnvelope,
  type MarketSource,
} from '../domain/index.js';

export interface PublicFeedOptions {
  readonly symbol?: string;
  readonly pollIntervalMs?: number;
  readonly clock?: Clock;
  readonly onPollError?: (err: string) => void;
}

interface VpsStockRow {
  readonly sym?: string;
  readonly lastPrice?: number;
  readonly lastVolume?: number;
  readonly lot?: number;
  readonly fB1?: string;
  readonly fB2?: string;
  readonly fB3?: string;
  readonly fS1?: string;
  readonly fS2?: string;
  readonly fS3?: string;
}

interface EntradeOhlcResponse {
  readonly t?: number[];
  readonly o?: number[];
  readonly h?: number[];
  readonly l?: number[];
  readonly c?: number[];
  readonly v?: number[];
}

function parseQuoteLevels(levels: Array<[number | undefined, number | undefined]>): BookLevel[] {
  const out: BookLevel[] = [];
  for (const [p, q] of levels) {
    if (p !== undefined && q !== undefined && Number.isFinite(p) && p > 0 && Number.isFinite(q) && q >= 0) {
      out.push({ priceTicks: priceToTicks(p), qty: Math.round(q) });
    }
  }
  return out;
}

/**
 * Pure-code public VN30F + VN30 market feed fallback (used when SSI FastConnect keys are not configured).
 * Polls VPS/Entrade public endpoints during active sessions and emits standard EventEnvelopes.
 */
export class PublicVn30fMarketSource implements MarketSource {
  readonly name = 'PUBLIC_VN30F_FEED';
  private readonly pollIntervalMs: number;
  private readonly clock: Clock;
  private readonly onPollError?: (err: string) => void;
  private explicitSymbol?: string;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private lastCumVol: number | null = null;
  private lastPriceTicks: number | null = null;
  private seq = 0;

  constructor(options: PublicFeedOptions = {}) {
    this.explicitSymbol = options.symbol;
    this.pollIntervalMs = options.pollIntervalMs ?? 3_000;
    this.clock = options.clock ?? new SystemClock();
    this.onPollError = options.onPollError;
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
    const res = await fetch(
      `https://bgapidatafeed.vps.com.vn/getliststockdata/${encodeURIComponent(symbol)}`,
      { headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' } },
    );
    if (!res.ok) return;

    const rows = (await res.json()) as VpsStockRow[];
    const row = Array.isArray(rows) ? rows[0] : undefined;
    if (!row) return;

    const rec = row as unknown as Record<string, unknown>;
    const bidLevels = parseQuoteLevels([
      [Number(rec.g1), Number(rec.g2)],
      [Number(rec.g3), Number(rec.g4)],
      [Number(rec.g5), Number(rec.g6)],
    ]);
    const askLevels = parseQuoteLevels([
      [Number(rec.g7), Number(rec.g8)],
      [Number(rec.g9), Number(rec.g10)],
      [Number(rec.g11), Number(rec.g12)],
    ]);

    if (bidLevels.length > 0 || askLevels.length > 0) {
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
          bidLevels,
          askLevels,
          isSnapshot: true,
        },
      });
    }

    const lastPrice = Number(row.lastPrice);
    const cumVol = Number(row.lot ?? 0);
    if (Number.isFinite(lastPrice) && lastPrice > 0) {
      const priceTicks = priceToTicks(lastPrice);
      const volDelta =
        this.lastCumVol !== null && cumVol > this.lastCumVol
          ? Math.round(cumVol - this.lastCumVol)
          : this.lastCumVol === null
            ? Math.max(1, Math.round(Number(row.lastVolume ?? 1)))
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
            aggressor: 'UNKNOWN',
            aggressorInferred: false,
            totalVolume: Number.isFinite(cumVol) && cumVol > 0 ? Math.round(cumVol) : undefined,
          },
        });
      }
      if (Number.isFinite(cumVol) && cumVol > 0) {
        this.lastCumVol = cumVol;
      }
      this.lastPriceTicks = priceTicks;
    }
  }
}
