import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  priceToTicks,
  resolveActiveContracts,
  resolveLiveContracts,
  sealApprovedOrder,
  ticksToPrice,
  type DecisionIntent,
  type EventEnvelope,
  type Zone,
} from '../packages/domain/index.js';
import { AbsorptionDetector, CusumRegimeDetector, DoubleSweepDetector } from '../packages/detectors/index.js';
import {
  EntradePaperBroker,
  hasEntradeCredentials,
  loadEntradeConfigFromEnv,
  summarizeEntradeConfigSafe,
} from '../packages/entrade-adapter/index.js';
import { CircuitBreaker, OrderManagementSystem } from '../packages/oms/index.js';
import { generateSyntheticSessionEvents, MarketReplayEngine } from '../packages/replay/index.js';
import { DEFAULT_PAPER_RISK_POLICY, RiskGuardian } from '../packages/risk/index.js';
import { PaperBrokerAdapter, walkBookForOrder } from '../packages/sim/index.js';
import {
  hasSsiDataCredentials,
  loadSsiConfigFromEnv,
  runSsiCapabilityProbe,
  SsiMarketSource,
} from '../packages/ssi-adapter/index.js';
import { RawEventJournal } from '../packages/storage/index.js';
import {
  fetchSsiAndVpsSnapshot,
  formatPsFlowTelegramReport,
  PsFlowDeltaTracker,
} from '../packages/features/index.js';
import { TelegramNotifier } from '../packages/observability/index.js';
import { buildFibonacciRetracementZones, mergeConfluenceZones, updateZoneState } from '../packages/zones/index.js';

async function cmdReplay(): Promise<void> {
  const { symbol, events } = generateSyntheticSessionEvents({ seed: 99, steps: 120 });
  const startMs = events[0].receivedTs;

  const engine = new MarketReplayEngine(startMs, { symbol, mode: 'REPLAY' });
  const trace = engine.run(events);
  const last = trace[trace.length - 1];

  const regimeDetector = new CusumRegimeDetector();
  const absorptionDetector = new AbsorptionDetector();
  const sweepDetector = new DoubleSweepDetector({
    rangeHighTicks: priceToTicks(1748.0),
    rangeLowTicks: priceToTicks(1742.0),
  });

  let regimeEvCount = 0;
  let absorptionCount = 0;
  let sweepCount = 0;
  for (const step of trace) {
    regimeEvCount += regimeDetector.evaluate(step.snapshot).length;
    absorptionCount += absorptionDetector.evaluate(step.snapshot).length;
    sweepCount += sweepDetector.evaluate(step.snapshot).length;
  }

  // Exercise Fibonacci + Zone Fusion + Paper OMS + Risk Guardian
  const fiboZones = buildFibonacciRetracementZones({
    anchorA: 1740.0,
    anchorB: 1760.0,
    anchorVersion: 1,
    confirmedAt: startMs,
    atr1m: 1.6,
  });
  const merged = mergeConfluenceZones(fiboZones);
  const z382 = fiboZones.find((z: Zone) => z.id.endsWith('-0.382'))!;
  const touchCheck = updateZoneState({
    zone: z382,
    prevPriceTicks: priceToTicks(1753.0),
    lastPriceTicks: priceToTicks(1752.4),
    bestBidTicks: priceToTicks(1752.3),
    bestAskTicks: priceToTicks(1752.5),
  });

  const broker = new PaperBrokerAdapter({ mode: 'REPLAY', clock: engine.getClock() });
  broker.onMarketUpdate(last.snapshot.book, last.snapshot.lastPriceTicks);
  const account = await broker.reconcile();
  const guardian = new RiskGuardian(DEFAULT_PAPER_RISK_POLICY);
  const breaker = new CircuitBreaker('HEALTHY');
  const oms = new OrderManagementSystem({ broker, breaker, clock: engine.getClock() });

  const intent: DecisionIntent = {
    schemaVersion: '1.0',
    decisionId: 'dec-replay-01',
    snapshotId: last.snapshot.snapshotId,
    symbol,
    mode: 'REPLAY',
    asOf: last.snapshot.asOf,
    validUntil: last.snapshot.asOf + 60_000,
    action: 'LONG',
    strategyId: 'S02',
    strategyVersion: '0.1.0',
    regime: { label: regimeDetector.getRegime(), calibrated: false },
    evidenceIds: [last.snapshot.snapshotId],
    counterEvidenceIds: [],
    horizonSec: 300,
    probability: null,
    conditions: ['replay_smoke_check'],
    invalidation: ['price_below_zone'],
    maxPriceDriftTicks: 5,
    riskRequest: {
      desiredSide: 'BUY',
      desiredQty: 1,
      orderType: 'MTL',
    },
    reasonCodes: ['REPLAY_SMOKE'],
  };

  const riskResult = guardian.assess(intent, last.snapshot, account, breaker.getState());
  let ackStatus = 'NOT_SENT';
  if (riskResult.approved && riskResult.approvedOrder) {
    const ack = await oms.submitApprovedOrder(riskResult.approvedOrder);
    ackStatus = ack.status;
  }

  const walkCheck = walkBookForOrder({
    book: {
      symbol,
      asOf: last.snapshot.asOf,
      bidLevels: [{ priceTicks: priceToTicks(1749.8), qty: 10 }],
      askLevels: [
        { priceTicks: priceToTicks(1750.0), qty: 3 },
        { priceTicks: priceToTicks(1750.2), qty: 4 },
        { priceTicks: priceToTicks(1750.5), qty: 5 },
      ],
      crossed: false,
      locked: false,
      stale: false,
    },
    side: 'BUY',
    quantity: 12,
  });

  console.log(
    JSON.stringify(
      {
        command: 'replay',
        symbol,
        eventsProcessed: trace.length,
        lastPrice: last.snapshot.lastPriceTicks ? ticksToPrice(last.snapshot.lastPriceTicks) : null,
        basisPoints: last.snapshot.basisPoints,
        regime: regimeDetector.getRegime(),
        detectors: { regimeEvCount, absorptionCount, sweepCount },
        fibo382Zone: [ticksToPrice(z382.lowTicks), ticksToPrice(z382.highTicks)],
        mergedZonesCount: merged.length,
        zoneTouchEvent: touchCheck.event,
        riskApproved: riskResult.approved,
        omsAckStatus: ackStatus,
        b07WalkBookVwap: walkCheck.vwapPrice,
      },
      null,
      2,
    ),
  );
}

async function cmdSsiProbe(): Promise<void> {
  const cfg = loadSsiConfigFromEnv();
  if (!hasSsiDataCredentials(cfg)) {
    console.error('Missing SSI_API_KEY / SSI_API_SECRET in .env');
    process.exitCode = 1;
    return;
  }
  const matrix = await runSsiCapabilityProbe({ config: cfg, streamCaptureMs: 3000 });
  mkdirSync('var/probes', { recursive: true });
  const outPath = join('var/probes', `ssi-probe-${Date.now()}.json`);
  writeFileSync(outPath, JSON.stringify(matrix, null, 2), 'utf8');
  console.log(JSON.stringify(matrix, null, 2));
  console.log(`Saved redacted probe report to ${outPath}`);
}

async function cmdSsiCapture(args: string[]): Promise<void> {
  const cfg = loadSsiConfigFromEnv();
  if (!hasSsiDataCredentials(cfg)) {
    console.error('Missing SSI_API_KEY / SSI_API_SECRET in .env');
    process.exitCode = 1;
    return;
  }
  const secIdx = args.indexOf('--seconds');
  const durationSec = secIdx >= 0 ? Number(args[secIdx + 1] ?? 30) : 30;
  const journal = new RawEventJournal('var/journal/ssi');
  const source = new SsiMarketSource({ config: cfg, journal });

  let count = 0;
  await source.start((ev: EventEnvelope) => {
    count += 1;
    if (count % 20 === 0) {
      console.log(`[ssi:capture] captured ${count} events (latest ${ev.symbol} ${ev.payload.kind})`);
    }
  });
  await new Promise((r) => setTimeout(r, Math.max(1, durationSec) * 1000));
  await source.stop();
  console.log(`[ssi:capture] finished. Total events written: ${count}`);
}

async function cmdEntradeStatus(): Promise<void> {
  const cfg = loadEntradeConfigFromEnv();
  if (!hasEntradeCredentials(cfg)) {
    console.log(JSON.stringify({ status: 'CREDENTIALS_MISSING', config: summarizeEntradeConfigSafe(cfg) }, null, 2));
    process.exitCode = 1;
    return;
  }
  const broker = new EntradePaperBroker({ config: cfg });
  const client = broker.getClient();
  const { claims, investorId } = await client.login();
  const portfolios = await client.getDerivativeMarginPortfolios(investorId);
  const account = await broker.reconcile();

  console.log(
    JSON.stringify(
      {
        mode: 'ENTRADE_PAPER',
        investorId,
        accountStatus: claims.status ?? 'UNKNOWN',
        portfoliosCount: portfolios.length,
        defaultPortfolioId: portfolios[0]?.id ?? null,
        totalEquityVnd: account.totalEquityVnd,
        availableCashVnd: account.availableCashVnd,
        reservedMarginVnd: account.reservedMarginVnd,
        openPositions: account.positions,
        openOrdersCount: account.openOrders.length,
        recentOrders: account.openOrders.slice(0, 10),
      },
      null,
      2,
    ),
  );
}

async function cmdEntradeSmoke(args: string[]): Promise<void> {
  const cfg = loadEntradeConfigFromEnv();
  if (!hasEntradeCredentials(cfg)) {
    console.error('Missing ENTRADE_USERNAME / ENTRADE_PASSWORD in .env');
    process.exitCode = 1;
    return;
  }

  const broker = new EntradePaperBroker({ config: cfg });
  const account = await broker.reconcile();
  console.log('[entrade:smoke] reconciled demo equity:', account.totalEquityVnd, 'VND');

  if (args.includes('--place-cancel-test')) {
    const resolved = await resolveLiveContracts({ utcMs: Date.now() });
    const f1 = resolved.f1.symbol;
    const priceIdx = args.indexOf('--price');
    // Caller should pass --price near floor/far-OTM so a test LO does not fill accidentally.
    const testPrice = priceIdx >= 0 ? Number(args[priceIdx + 1]) : 1000.0;
    const order = sealApprovedOrder({
      clientRequestId: `smoke-${Date.now()}`,
      decisionId: 'smoke-test',
      snapshotId: 'smoke-snap',
      mode: 'ENTRADE_PAPER',
      symbol: f1,
      side: 'BUY',
      orderType: 'LO',
      quantity: 1,
      priceTicks: priceToTicks(testPrice),
      timeInForce: 'DAY',
      createdAt: Date.now(),
      validUntil: Date.now() + 60_000,
      policyVersion: 'smoke-test',
      correlationId: 'smoke-corr',
    });

    const opened = await broker.openPositionWithStopLoss({
      order,
      stopLossPoints: 1.5,
      takeProfitPoints: 3.0,
      referenceEntryTicks: priceToTicks(testPrice),
    });
    console.log('[entrade:smoke] submit ack:', opened.ack, 'serverSL:', opened.serverPnlConfigAttached);
    if (opened.ack.orderId) {
      const cancelAck = await broker.cancel(opened.ack.orderId, order.clientRequestId);
      console.log('[entrade:smoke] cancel ack:', cancelAck);
    }
  }
}

async function cmdPsSnapshot(args: string[]): Promise<void> {
  const resolved = await resolveLiveContracts({ utcMs: Date.now() });
  const snap = await fetchSsiAndVpsSnapshot(resolved.f1.symbol);
  if (!snap) {
    console.error('Could not fetch SSI/VPS snapshot');
    process.exitCode = 1;
    return;
  }
  const tracker = new PsFlowDeltaTracker();
  const analysis = tracker.update(snap);
  const formatted = formatPsFlowTelegramReport(analysis, 'PS SNAPSHOT LIVE');
  console.log(JSON.stringify(snap, null, 2));
  console.log('\n--- TELEGRAM FORMAT PREVIEW ---\n' + formatted.replace(/<[^>]+>/g, ''));
  if (args.includes('--send-telegram')) {
    const tg = new TelegramNotifier();
    const res = await tg.sendPs(formatted);
    console.log('\nTelegram sendPs:', res);
  }
}

async function main(): Promise<void> {
  const [cmd = 'replay', ...rest] = process.argv.slice(2);
  switch (cmd) {
    case 'replay':
      await cmdReplay();
      break;
    case 'ssi:probe':
      await cmdSsiProbe();
      break;
    case 'ssi:capture':
      await cmdSsiCapture(rest);
      break;
    case 'entrade:status':
      await cmdEntradeStatus();
      break;
    case 'entrade:smoke':
      await cmdEntradeSmoke(rest);
      break;
    case 'ps:snapshot':
      await cmdPsSnapshot(rest);
      break;
    default:
      console.error(`Unknown command: ${cmd}`);
      console.error('Available commands: replay | ssi:probe | ssi:capture [--seconds 30] | entrade:status | entrade:smoke | ps:snapshot [--send-telegram]');
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('CLI error:', err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
