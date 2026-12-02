import {
  Stream,
  type DataMessage,
  type IndexTickMessage,
  type MarketFlagMessage,
  type QuoteMessage,
  type TradeMessage,
} from '@ssi.developer/ssi-sdk';
import {
  resolveActiveContracts,
  SystemClock,
  type Clock,
  type EventEnvelope,
  type MarketSource,
} from '../domain/index.js';
import type { RawEventJournal } from '../storage/index.js';
import { createSsiAuth, loadSsiConfigFromEnv, type SsiAdapterConfig } from './config.js';
import { SsiNormalizer } from './normalizer.js';

export interface SsiMarketSourceOptions {
  readonly config?: SsiAdapterConfig;
  readonly symbols?: readonly string[];
  readonly indices?: readonly string[];
  readonly clock?: Clock;
  readonly journal?: RawEventJournal;
  readonly onConnectionChange?: (state: string, error?: string) => void;
}

/**
 * Live SSI FastConnect v3 streaming source implementing MarketSource.
 */
export class SsiMarketSource implements MarketSource {
  readonly name = 'SSI_FASTCONNECT_V3';
  private readonly cfg: SsiAdapterConfig;
  private readonly clock: Clock;
  private readonly journal?: RawEventJournal;
  private readonly normalizer = new SsiNormalizer();
  private readonly explicitSymbols?: readonly string[];
  private readonly indices: readonly string[];
  private readonly onConnectionChange?: (state: string, error?: string) => void;
  private stream: Stream | null = null;
  private running = false;

  constructor(options: SsiMarketSourceOptions = {}) {
    this.cfg = options.config ?? loadSsiConfigFromEnv();
    this.clock = options.clock ?? new SystemClock();
    this.journal = options.journal;
    this.explicitSymbols = options.symbols;
    this.indices = options.indices ?? ['VN30'];
    this.onConnectionChange = options.onConnectionChange;
  }

  async start(onEvent: (event: EventEnvelope) => void): Promise<void> {
    if (this.running) return;
    const auth = createSsiAuth(this.cfg);
    await auth.authenticate(this.cfg.otp);

    const stream = new Stream(auth);
    this.stream = stream;
    const s = stream.streaming;
    const contracts = resolveActiveContracts(this.clock.nowMs());
    const symbols = this.explicitSymbols ? [...this.explicitSymbols] : [contracts.f1.symbol, contracts.f2.symbol];

    const emit = (env: EventEnvelope | null) => {
      if (!env) return;
      if (this.journal) {
        this.journal.append(env);
      }
      onEvent(env);
    };

    s.onConnection = (ev) => {
      const state = String((ev as unknown as Record<string, unknown>).state ?? 'UNKNOWN');
      const errMsg = (ev as unknown as Record<string, unknown>).error
        ? String((ev as unknown as Record<string, unknown>).error)
        : undefined;
      this.onConnectionChange?.(state, errMsg);
    };

    s.onMarketFlag = (flag: MarketFlagMessage) => {
      emit(this.normalizer.normalizeMarketFlag(flag, this.clock.nowMs()));
    };

    s.onData = (msg: DataMessage) => {
      const now = this.clock.nowMs();
      const rec = msg as unknown as Record<string, unknown>;
      if ('bidPrices' in rec && 'askPrices' in rec) {
        emit(this.normalizer.normalizeQuote(msg as QuoteMessage, now));
      } else if ('price' in rec && 'quantity' in rec) {
        emit(this.normalizer.normalizeTrade(msg as TradeMessage, now));
      } else if ('value' in rec && 'board' in rec) {
        emit(this.normalizer.normalizeIndexTick(msg as IndexTickMessage, now));
      }
    };

    await s.connect();
    await s.subscribeSymbolTrade(symbols);
    await s.subscribeSymbolQuote(symbols);
    await s.subscribeIndexTrade([...this.indices]);
    await s.subscribeMarketFlag();
    this.running = true;
  }

  async stop(): Promise<void> {
    if (!this.running || !this.stream) return;
    this.running = false;
    try {
      await this.stream.streaming.unsubscribeAll();
    } catch {
      // Ignore unsubscribe errors on shutdown.
    }
    await this.stream.streaming.disconnect();
    this.stream = null;
  }
}
