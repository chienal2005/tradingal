import { FakeClock, type EventEnvelope, type MarketSnapshot, type RunMode } from '../domain/index.js';
import { MarketStateStore } from '../features/index.js';

export interface ReplayTraceEntry {
  readonly snapshot: MarketSnapshot;
  readonly event: EventEnvelope;
}

export interface ReplayOptions {
  readonly symbol: string;
  readonly mode?: RunMode;
  readonly dedupByEventId?: boolean;
}

/**
 * Deterministic Market Replay Engine (Chapter 33 / A02 / B12):
 * Processes events strictly in causal `receivedTs` order with `VirtualClock` (`FakeClock`),
 * deduplicates by `eventId`, and guarantees prefix invariance.
 */
export class MarketReplayEngine {
  private readonly clock: FakeClock;
  private readonly stateStore: MarketStateStore;
  private readonly dedupByEventId: boolean;
  private readonly seenIds = new Set<string>();

  constructor(initialTsMs: number, options: ReplayOptions) {
    this.clock = new FakeClock(initialTsMs);
    this.stateStore = new MarketStateStore({
      mode: options.mode ?? 'REPLAY',
      primarySymbol: options.symbol,
    });
    this.dedupByEventId = options.dedupByEventId ?? true;
  }

  getClock(): FakeClock {
    return this.clock;
  }

  run(events: readonly EventEnvelope[]): ReplayTraceEntry[] {
    const sorted = [...events].sort((a, b) => a.receivedTs - b.receivedTs);
    const trace: ReplayTraceEntry[] = [];

    for (const ev of sorted) {
      if (this.dedupByEventId && this.seenIds.has(ev.eventId)) {
        continue;
      }
      this.seenIds.add(ev.eventId);

      if (ev.receivedTs > this.clock.nowMs()) {
        this.clock.setMs(ev.receivedTs);
      }

      const snapshot = this.stateStore.apply(ev);
      trace.push({ snapshot, event: ev });
    }

    return trace;
  }
}
