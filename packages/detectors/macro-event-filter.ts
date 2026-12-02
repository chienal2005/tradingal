import { MacroEventSchema, type MacroEvent } from '../domain/index.js';

/**
 * Causal Macro & News Event Store (B10/B11).
 * Enforces append-only revisions and guarantees snapshots at `asOfMs`
 * NEVER see events or revisions whose `receivedAt` is in the future.
 */
export class CausalMacroEventStore {
  private readonly revisions: MacroEvent[] = [];

  ingest(rawEvent: unknown): MacroEvent {
    const parsed = MacroEventSchema.parse(rawEvent) as MacroEvent;
    this.revisions.push(parsed);
    return parsed;
  }

  /**
   * Return the latest known revision per eventId strictly with receivedAt <= asOfMs.
   */
  getKnownAsOf(asOfMs: number): MacroEvent[] {
    const latestById = new Map<string, MacroEvent>();
    for (const ev of this.revisions) {
      const recMs = Date.parse(ev.receivedAt);
      if (recMs > asOfMs) continue;
      const existing = latestById.get(ev.eventId);
      if (!existing || ev.revision > existing.revision) {
        latestById.set(ev.eventId, ev);
      }
    }
    return [...latestById.values()];
  }

  /**
   * Compute causal surprise when actual and consensus are both known.
   */
  static computeSurprise(ev: MacroEvent): number | null {
    if (ev.status === 'SCHEDULED' || ev.actual === null || ev.consensus === null) {
      return null;
    }
    return ev.actual - ev.consensus;
  }
}
