import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertModeIsolation,
  ceilPriceToTicks,
  computeGrossPnlVnd,
  computeNetPnlVnd,
  floorPriceToTicks,
  getSessionPhase,
  getThirdThursdayDate,
  priceToTicks,
  redactSecrets,
  resolveActiveContracts,
  ticksToPrice,
} from '../packages/domain/index.js';
import { CausalMacroEventStore } from '../packages/detectors/index.js';
import { generateSyntheticSessionEvents, MarketReplayEngine } from '../packages/replay/index.js';
import { RawEventJournal } from '../packages/storage/index.js';

describe('Domain money, calendar & mode isolation', () => {
  it('converts ticks and computes VN30F1M gross/net PnL accurately', () => {
    assert.equal(priceToTicks(1752.3), 17523);
    assert.equal(ticksToPrice(17523), 1752.3);
    assert.equal(floorPriceToTicks(1751.96), 17519);
    assert.equal(ceilPriceToTicks(1752.76), 17528);

    // 20 contracts Short 1740 + 30 contracts Short 1760 -> weighted entry 1752; at 1780 loss is 140M VND
    const lossA = computeGrossPnlVnd('SHORT', priceToTicks(1740), priceToTicks(1780), 20);
    const lossB = computeGrossPnlVnd('SHORT', priceToTicks(1760), priceToTicks(1780), 30);
    assert.equal(lossA + lossB, -140_000_000);

    const net = computeNetPnlVnd('LONG', priceToTicks(1750), priceToTicks(1752), 1, {
      version: 'test',
      effectiveFrom: '2026-01-01',
      feePerContractSideVnd: 5_000,
      taxPerContractSideVnd: 0,
    });
    assert.equal(net, 200_000 - 10_000);
  });

  it('resolves VN30F1M session phases and 3rd Thursday expiry without hardcoding VN30F1M', () => {
    assert.equal(getSessionPhase(Date.parse('2026-12-02T08:50:00+07:00')), 'ATO');
    assert.equal(getSessionPhase(Date.parse('2026-12-02T09:30:00+07:00')), 'CONTINUOUS_MORNING');
    assert.equal(getSessionPhase(Date.parse('2026-12-02T12:00:00+07:00')), 'LUNCH_BREAK');
    assert.equal(getSessionPhase(Date.parse('2026-12-02T13:30:00+07:00')), 'CONTINUOUS_AFTERNOON');
    assert.equal(getSessionPhase(Date.parse('2026-12-02T14:35:00+07:00')), 'ATC');

    assert.equal(getThirdThursdayDate(2026, 12), '2026-12-17');
    const beforeExpiry = resolveActiveContracts(Date.parse('2026-12-02T09:30:00+07:00'));
    assert.equal(beforeExpiry.f1.symbol, 'VN30F2612');
    assert.equal(beforeExpiry.f2.symbol, 'VN30F2701');
    assert.equal(beforeExpiry.isExpiryDay, false);

    const afterExpiry = resolveActiveContracts(Date.parse('2026-12-18T09:30:00+07:00'));
    assert.equal(afterExpiry.f1.symbol, 'VN30F2701');
    assert.equal(afterExpiry.f2.symbol, 'VN30F2702');
  });

  it('enforces R04 mode isolation and redacts secrets', () => {
    assert.throws(() =>
      assertModeIsolation({ mode: 'PAPER', hasLivePrivateKey: true }),
    );
    assert.throws(() =>
      assertModeIsolation({
        mode: 'ENTRADE_PAPER',
        targetUrl: 'https://services.entrade.com.vn/entrade-api',
      }),
    );
    assert.doesNotThrow(() =>
      assertModeIsolation({
        mode: 'ENTRADE_PAPER',
        targetUrl: 'https://services.entrade.com.vn/papertrade-entrade-api',
      }),
    );

    const safe = redactSecrets({
      username: 'user1',
      password: 'secret-password',
      token: 'eyJhbGciOi.payload.sig',
      nested: { apiSecret: 'xyz' },
    });
    assert.equal(safe.password, '[REDACTED]');
    assert.equal(safe.token, '[REDACTED]');
    assert.equal((safe.nested as { apiSecret: string }).apiSecret, '[REDACTED]');
  });
});

describe('T001 / E211 / D01-D02 Replay determinism, prefix invariance, journal & macro causality', () => {
  it('replays deterministically and preserves prefix invariance (T001)', () => {
    const { symbol, events } = generateSyntheticSessionEvents({ seed: 42, steps: 60 });
    const startMs = events[0].receivedTs;

    const fullEngine = new MarketReplayEngine(startMs, { symbol });
    const fullTrace = fullEngine.run(events);

    const cut = 50;
    const prefixEvents = events.slice(0, cut);
    const prefixEngine = new MarketReplayEngine(startMs, { symbol });
    const prefixTrace = prefixEngine.run(prefixEvents);

    assert.equal(prefixTrace.length, cut);
    for (let i = 0; i < cut; i++) {
      assert.deepEqual(prefixTrace[i].snapshot.features, fullTrace[i].snapshot.features);
      assert.equal(prefixTrace[i].snapshot.lastPriceTicks, fullTrace[i].snapshot.lastPriceTicks);
    }
  });

  it('deduplicates raw events and verifies SHA-256 journal manifest (D01)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'p99-journal-'));
    try {
      const journal = new RawEventJournal(dir);
      const { events } = generateSyntheticSessionEvents({ seed: 7, steps: 5 });
      assert.equal(journal.append(events[0]), true);
      assert.equal(journal.append(events[0]), false); // duplicate eventId rejected
      assert.equal(journal.readAll().length, 1);

      const dayFile = `events-${new Date(events[0].receivedTs + 7 * 3600_000).toISOString().slice(0, 10)}.ndjson`;
      const manifest = journal.writeManifest(dayFile);
      assert.equal(manifest.eventCount, 1);
      assert.equal(journal.verifyManifest(dayFile), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prevents future macro revisions from leaking before receivedAt (E211)', () => {
    const store = new CausalMacroEventStore();
    store.ingest({
      schemaVersion: '1.0',
      eventId: 'cpi-01',
      revision: 1,
      type: 'MACRO_RELEASE',
      scheduledAt: '2026-12-02T08:30:00+07:00',
      publishedAt: null,
      receivedAt: '2026-12-01T19:00:00+07:00',
      effectiveAt: null,
      status: 'SCHEDULED',
      sourceUrl: null,
      sourceTrust: 'FIXTURE',
      impactLevel: 'HIGH',
      affectedSectors: ['BANK'],
      expectedVolatilityMultiplier: null,
      consensus: 3.1,
      actual: null,
      unit: '%',
      confidence: null,
      supersedes: null,
      evidenceIds: [],
    });
    store.ingest({
      schemaVersion: '1.0',
      eventId: 'cpi-01',
      revision: 2,
      type: 'MACRO_RELEASE',
      scheduledAt: '2026-12-02T08:30:00+07:00',
      publishedAt: '2026-12-02T08:30:02+07:00',
      receivedAt: '2026-12-02T08:30:05+07:00',
      effectiveAt: '2026-12-02T08:30:02+07:00',
      status: 'PUBLISHED',
      sourceUrl: null,
      sourceTrust: 'FIXTURE',
      impactLevel: 'HIGH',
      affectedSectors: ['BANK'],
      expectedVolatilityMultiplier: null,
      consensus: 3.1,
      actual: 3.4,
      unit: '%',
      confidence: null,
      supersedes: 'cpi-01-r1',
      evidenceIds: [],
    });

    const beforeRelease = store.getKnownAsOf(Date.parse('2026-12-02T08:30:04+07:00'));
    assert.equal(beforeRelease.length, 1);
    assert.equal(beforeRelease[0].revision, 1);
    assert.equal(beforeRelease[0].actual, null);

    const afterRelease = store.getKnownAsOf(Date.parse('2026-12-02T08:30:05+07:00'));
    assert.equal(afterRelease[0].revision, 2);
    assert.equal(afterRelease[0].actual, 3.4);
  });
});
