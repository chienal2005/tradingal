import {
  priceToTicks,
  resolveActiveContracts,
  type AggressorSide,
  type BookLevel,
  type EventEnvelope,
} from '../domain/index.js';

/**
 * Deterministic PRNG (Mulberry32) for reproducible synthetic research fixtures.
 */
export function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Generate a deterministic synthetic VN30F1M + VN30 session segment for offline replay & CI.
 */
export function generateSyntheticSessionEvents(options?: {
  seed?: number;
  startIso?: string;
  steps?: number;
}): { symbol: string; events: EventEnvelope[] } {
  const seed = options?.seed ?? 99;
  const startMs = Date.parse(options?.startIso ?? '2026-12-02T09:15:00+07:00');
  const steps = options?.steps ?? 180;
  const rng = createSeededRng(seed);
  const symbol = resolveActiveContracts(startMs).f1.symbol;

  const events: EventEnvelope[] = [];
  let priceTicks = priceToTicks(1745.0);
  let totalVol = 0;

  for (let i = 0; i < steps; i++) {
    const ts = startMs + i * 5_000;
    const stepDelta = rng() < 0.55 ? 1 : -1;
    priceTicks = Math.max(1000, priceTicks + (rng() < 0.7 ? stepDelta : 0));

    const bestBid = priceTicks - 1;
    const bestAsk = priceTicks + 1;
    const bidLevels: BookLevel[] = [
      { priceTicks: bestBid, qty: 10 + Math.floor(rng() * 30) },
      { priceTicks: bestBid - 1, qty: 20 + Math.floor(rng() * 40) },
      { priceTicks: bestBid - 2, qty: 30 + Math.floor(rng() * 50) },
    ];
    const askLevels: BookLevel[] = [
      { priceTicks: bestAsk, qty: 10 + Math.floor(rng() * 30) },
      { priceTicks: bestAsk + 1, qty: 20 + Math.floor(rng() * 40) },
      { priceTicks: bestAsk + 2, qty: 30 + Math.floor(rng() * 50) },
    ];

    events.push({
      schemaVersion: '1.0',
      eventId: `syn-q-${i}`,
      correlationId: `syn-${seed}`,
      source: 'FIXTURE',
      symbol,
      exchangeTs: ts - 15,
      receivedTs: ts,
      processTs: ts + 1,
      sequence: i * 2 + 1,
      quality: ['VALID'],
      payload: {
        kind: 'QUOTE',
        bidLevels,
        askLevels,
        isSnapshot: true,
      },
    });

    const qty = 1 + Math.floor(rng() * 8);
    totalVol += qty;
    const aggressor: AggressorSide = stepDelta > 0 ? 'BUY' : 'SELL';
    events.push({
      schemaVersion: '1.0',
      eventId: `syn-t-${i}`,
      correlationId: `syn-${seed}`,
      source: 'FIXTURE',
      symbol,
      exchangeTs: ts + 480,
      receivedTs: ts + 500,
      processTs: ts + 501,
      sequence: i * 2 + 2,
      quality: ['VALID'],
      payload: {
        kind: 'TRADE',
        priceTicks,
        qty,
        aggressor,
        aggressorInferred: false,
        totalVolume: totalVol,
      },
    });

    if (i % 3 === 0) {
      events.push({
        schemaVersion: '1.0',
        eventId: `syn-idx-${i}`,
        correlationId: `syn-${seed}`,
        source: 'FIXTURE',
        symbol: 'VN30',
        exchangeTs: ts + 800,
        receivedTs: ts + 900,
        processTs: ts + 901,
        sequence: null,
        quality: ['VALID'],
        payload: {
          kind: 'INDEX',
          value: Number(((priceTicks / 10) - 1.2).toFixed(2)),
          advances: 18,
          declines: 9,
          noChange: 3,
        },
      });
    }
  }

  return { symbol, events };
}
