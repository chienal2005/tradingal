import { Data, Stream, type DataMessage, type MasterData } from '@ssi.developer/ssi-sdk';
import {
  redactSecrets,
  resolveActiveContracts,
  type Clock,
  SystemClock,
} from '../domain/index.js';
import { createSsiAuth, loadSsiConfigFromEnv, summarizeSsiConfigSafe, type SsiAdapterConfig } from './config.js';

export type CapabilityStatus = 'AVAILABLE' | 'NOT_AVAILABLE' | 'ERROR' | 'SKIPPED';

export interface CapabilityMatrix {
  readonly probedAt: string;
  readonly configSummary: Record<string, unknown>;
  readonly auth: CapabilityStatus;
  readonly restMasterData: CapabilityStatus;
  readonly restIndexSummary: CapabilityStatus;
  readonly restOhlc1m: CapabilityStatus;
  readonly restSecuritiesInfo: CapabilityStatus;
  readonly wsRealtimeTrade: CapabilityStatus;
  readonly wsRealtimeQuote: CapabilityStatus;
  readonly wsIndexVn30: CapabilityStatus;
  readonly wsMarketFlag: CapabilityStatus;
  readonly aggressorSidePresent: CapabilityStatus;
  readonly openInterestPresent: CapabilityStatus;
  readonly activeF1Symbol: string | null;
  readonly activeF2Symbol: string | null;
  readonly notes: readonly string[];
  readonly maskedSamples: Record<string, unknown>;
}

export interface SsiProbeOptions {
  readonly config?: SsiAdapterConfig;
  readonly clock?: Clock;
  readonly streamCaptureMs?: number;
}

/**
 * Read-only SSI FastConnect v3 capability probe (Milestone M0.2).
 * Never sends trading orders and always redacts tokens/secrets before returning samples.
 */
export async function runSsiCapabilityProbe(options: SsiProbeOptions = {}): Promise<CapabilityMatrix> {
  const cfg = options.config ?? loadSsiConfigFromEnv();
  const clock = options.clock ?? new SystemClock();
  const streamCaptureMs = options.streamCaptureMs ?? 3000;
  const notes: string[] = [];
  const maskedSamples: Record<string, unknown> = {};

  const contracts = resolveActiveContracts(clock.nowMs());
  let activeF1Symbol: string | null = contracts.f1.symbol;
  let activeF2Symbol: string | null = contracts.f2.symbol;

  let authStatus: CapabilityStatus = 'SKIPPED';
  let restMasterData: CapabilityStatus = 'SKIPPED';
  let restIndexSummary: CapabilityStatus = 'SKIPPED';
  let restOhlc1m: CapabilityStatus = 'SKIPPED';
  let restSecuritiesInfo: CapabilityStatus = 'SKIPPED';
  let wsRealtimeTrade: CapabilityStatus = 'SKIPPED';
  let wsRealtimeQuote: CapabilityStatus = 'SKIPPED';
  let wsIndexVn30: CapabilityStatus = 'SKIPPED';
  let wsMarketFlag: CapabilityStatus = 'SKIPPED';
  let aggressorSidePresent: CapabilityStatus = 'NOT_AVAILABLE';
  let openInterestPresent: CapabilityStatus = 'NOT_AVAILABLE';

  try {
    const auth = createSsiAuth(cfg);
    await auth.authenticate(cfg.otp);
    authStatus = 'AVAILABLE';

    const data = new Data(auth);

    // 1. Master data
    try {
      const master: MasterData[] = await data.marketData.getMasterData();
      restMasterData = master.length > 0 ? 'AVAILABLE' : 'NOT_AVAILABLE';
      const derMaster = master.filter((m) => String(m.board ?? '').toUpperCase().includes('DER') || m.symbol.startsWith('VN30F'));
      if (derMaster.length > 0) {
        activeF1Symbol = derMaster[0].symbol;
        if (derMaster[1]) activeF2Symbol = derMaster[1].symbol;
      }
      maskedSamples.masterDataSample = redactSecrets(derMaster.slice(0, 2));
    } catch (err) {
      restMasterData = 'ERROR';
      notes.push(`getMasterData error: ${err instanceof Error ? err.message : String(err)}`);
    }

    // 2. VN30 Index summary
    try {
      const summary = await data.marketData.getIndexSummary('VN30');
      restIndexSummary = summary ? 'AVAILABLE' : 'NOT_AVAILABLE';
      if (summary) maskedSamples.vn30Summary = redactSecrets(summary);
    } catch (err) {
      restIndexSummary = 'ERROR';
      notes.push(`getIndexSummary(VN30) error: ${err instanceof Error ? err.message : String(err)}`);
    }

    // 3. 1m OHLC for active F1
    try {
      const bars = await data.marketData.getOhlc1Minute(activeF1Symbol);
      restOhlc1m = bars.length > 0 ? 'AVAILABLE' : 'NOT_AVAILABLE';
      maskedSamples.ohlc1mSample = redactSecrets(bars.slice(-2));
    } catch (err) {
      restOhlc1m = 'ERROR';
      notes.push(`getOhlc1Minute(${activeF1Symbol}) error: ${err instanceof Error ? err.message : String(err)}`);
    }

    // 4. Securities Info & OI check
    try {
      const sec = await data.marketData.getSecuritiesInfo(activeF1Symbol);
      restSecuritiesInfo = sec ? 'AVAILABLE' : 'NOT_AVAILABLE';
      if (sec?.openInterest !== undefined) {
        openInterestPresent = 'AVAILABLE';
      }
      if (sec) maskedSamples.securitiesInfo = redactSecrets(sec);
    } catch (err) {
      restSecuritiesInfo = 'ERROR';
      notes.push(`getSecuritiesInfo(${activeF1Symbol}) error: ${err instanceof Error ? err.message : String(err)}`);
    }

    // 5. Short read-only WebSocket probe
    if (streamCaptureMs > 0) {
      const stream = new Stream(auth);
      wsRealtimeTrade = 'NOT_AVAILABLE';
      wsRealtimeQuote = 'NOT_AVAILABLE';
      wsIndexVn30 = 'NOT_AVAILABLE';
      wsMarketFlag = 'NOT_AVAILABLE';

      const s = stream.streaming;
      s.onData = (msg: DataMessage) => {
        const rec = msg as unknown as Record<string, unknown>;
        if ('price' in rec && 'quantity' in rec && rec.symbol === activeF1Symbol) {
          wsRealtimeTrade = 'AVAILABLE';
          if (rec.side === 'B' || rec.side === 'S') {
            aggressorSidePresent = 'AVAILABLE';
          }
          if (!maskedSamples.wsTrade) maskedSamples.wsTrade = redactSecrets(rec);
        } else if ('bidPrices' in rec && 'askPrices' in rec) {
          wsRealtimeQuote = 'AVAILABLE';
          if (!maskedSamples.wsQuote) maskedSamples.wsQuote = redactSecrets(rec);
        } else if (rec.symbol === 'VN30' && 'value' in rec) {
          wsIndexVn30 = 'AVAILABLE';
          if (!maskedSamples.wsIndexVn30) maskedSamples.wsIndexVn30 = redactSecrets(rec);
        }
      };
      s.onMarketFlag = (flag) => {
        wsMarketFlag = 'AVAILABLE';
        if (!maskedSamples.wsMarketFlag) maskedSamples.wsMarketFlag = redactSecrets(flag);
      };

      try {
        await s.connect();
        await s.subscribeSymbolTrade([activeF1Symbol]);
        await s.subscribeSymbolQuote([activeF1Symbol]);
        await s.subscribeIndexTrade(['VN30']);
        await s.subscribeMarketFlag();
        await new Promise((r) => setTimeout(r, streamCaptureMs));
        await s.unsubscribeAll();
        await s.disconnect();
      } catch (err) {
        notes.push(`WS probe error: ${err instanceof Error ? err.message : String(err)}`);
        try {
          await s.disconnect();
        } catch {
          // ignore disconnect cleanup error
        }
      }
    }
  } catch (err) {
    authStatus = 'ERROR';
    notes.push(`SSI auth failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  return {
    probedAt: new Date(clock.nowMs()).toISOString(),
    configSummary: summarizeSsiConfigSafe(cfg),
    auth: authStatus,
    restMasterData,
    restIndexSummary,
    restOhlc1m,
    restSecuritiesInfo,
    wsRealtimeTrade,
    wsRealtimeQuote,
    wsIndexVn30,
    wsMarketFlag,
    aggressorSidePresent,
    openInterestPresent,
    activeF1Symbol,
    activeF2Symbol,
    notes,
    maskedSamples,
  };
}
