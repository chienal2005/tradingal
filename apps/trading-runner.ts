import {
  computeGrossPnlVnd,
  computeSideCostVnd,
  DEFAULT_RESEARCH_FEE_SCHEDULE,
  getSessionPhase,
  isContinuousSession,
  resolveLiveContracts,
  sealApprovedOrder,
  SystemClock,
  ticksToPrice,
  type AccountSnapshot,
  type Clock,
  type EventEnvelope,
  type MarketSource,
  type PositionState,
} from '../packages/domain/index.js';
import {
  EntradePaperBroker,
  hasEntradeCredentials,
  loadEntradeConfigFromEnv,
} from '../packages/entrade-adapter/index.js';
import {
  fetchSsiAndVpsSnapshot,
  formatPsFlowTelegramReport,
  MarketStateStore,
  PsFlowDeltaTracker,
  PublicVn30fMarketSource,
  type PsExchangeSnapshot,
  type PsFlowDeltaAnalysis,
} from '../packages/features/index.js';
import { TelegramNotifier } from '../packages/observability/index.js';
import { CircuitBreaker } from '../packages/oms/index.js';
import {
  DayLossGuard,
  DEFAULT_PAPER_RISK_POLICY,
  ProfitLockGuard,
  RiskGuardian,
} from '../packages/risk/index.js';
import {
  hasSsiDataCredentials,
  loadSsiConfigFromEnv,
  SsiMarketSource,
} from '../packages/ssi-adapter/index.js';
import { PureCodePsStrategy } from '../packages/strategies/index.js';

export interface ActiveDemoPosition {
  readonly symbol: string;
  readonly side: 'LONG' | 'SHORT';
  readonly quantity: number;
  readonly entryTicks: number;
  readonly initialSlTicks: number;
  readonly targetTicks: number | null;
  readonly orderId: string | null;
  readonly dealId: number | null;
  readonly apiOpenSuccess: boolean;
  readonly apiOpenMessage: string;
  readonly openedAt: number;
  readonly guard: ProfitLockGuard;
}

export interface RunnerStatusSnapshot {
  readonly startedAt: string;
  readonly mode: 'ENTRADE_PAPER';
  readonly symbol: string;
  readonly feedSource: string;
  readonly entradeConnected: boolean;
  readonly entradeAccountId: string | null;
  readonly entradeEquityVnd: number | null;
  readonly circuitState: string;
  readonly lastEventAt: string | null;
  readonly lastPrice: number | null;
  readonly openPosition: {
    readonly symbol: string;
    readonly side: 'LONG' | 'SHORT';
    readonly entryPrice: number;
    readonly currentSlPrice: number;
    readonly orderId: string | null;
    readonly dealId: number | null;
    readonly apiOpenSuccess: boolean;
  } | null;
  readonly dayStats: {
    readonly realizedDayPnlVnd: number;
    readonly consecutiveLosses: number;
    readonly haltedForDay: boolean;
  };
}

export interface AutonomousPsRunnerOptions {
  readonly broker?: EntradePaperBroker;
  readonly telegram?: TelegramNotifier;
  readonly marketSource?: MarketSource;
  readonly clock?: Clock;
  readonly symbol?: string;
  readonly psReportIntervalMs?: number;
}

export class AutonomousPsRunner {
  private readonly clock: Clock;
  private readonly telegram: TelegramNotifier;
  private readonly breaker = new CircuitBreaker('HEALTHY');
  private readonly guardian = new RiskGuardian(DEFAULT_PAPER_RISK_POLICY);
  private readonly dayGuard = new DayLossGuard({
    maxDailyLossVnd: 4_000_000,
    maxConsecutiveLosses: 2,
    lossStreakCooldownMs: 30 * 60_000,
  });
  private readonly psFlowTracker = new PsFlowDeltaTracker();
  private readonly psReportIntervalMs: number;

  private broker: EntradePaperBroker | null = null;
  private marketSource: MarketSource | null = null;
  private stateStore: MarketStateStore | null = null;
  private strategy: PureCodePsStrategy | null = null;

  private symbol = 'VN30F2612';
  private feedSourceName = 'UNINITIALIZED';
  private entradeConnected = false;
  private accountSnapshot: AccountSnapshot | null = null;
  private activePos: ActiveDemoPosition | null = null;
  private lastEventAtMs: number | null = null;
  private lastPriceTicks: number | null = null;
  private lastExchangeSnapshot: PsExchangeSnapshot | null = null;
  private lastPsAnalysis: PsFlowDeltaAnalysis | null = null;
  private psReportTimer: NodeJS.Timeout | null = null;
  private startedAt = new Date().toISOString();
  private busy = false;

  constructor(options: AutonomousPsRunnerOptions = {}) {
    this.clock = options.clock ?? new SystemClock();
    this.telegram = options.telegram ?? new TelegramNotifier();
    this.psReportIntervalMs = options.psReportIntervalMs ?? 5 * 60_000;
    if (options.broker) this.broker = options.broker;
    if (options.marketSource) this.marketSource = options.marketSource;
    if (options.symbol) this.symbol = options.symbol;
  }

  getStatus(): RunnerStatusSnapshot {
    return {
      startedAt: this.startedAt,
      mode: 'ENTRADE_PAPER',
      symbol: this.symbol,
      feedSource: this.feedSourceName,
      entradeConnected: this.entradeConnected,
      entradeAccountId: this.accountSnapshot?.accountId ?? null,
      entradeEquityVnd: this.accountSnapshot?.totalEquityVnd ?? null,
      circuitState: this.breaker.getState(),
      lastEventAt: this.lastEventAtMs ? new Date(this.lastEventAtMs).toISOString() : null,
      lastPrice: this.lastPriceTicks !== null ? ticksToPrice(this.lastPriceTicks) : null,
      openPosition: this.activePos
        ? {
            symbol: this.activePos.symbol,
            side: this.activePos.side,
            entryPrice: ticksToPrice(this.activePos.entryTicks),
            currentSlPrice: ticksToPrice(this.activePos.guard.getPosition().currentSlTicks),
            orderId: this.activePos.orderId,
            dealId: this.activePos.dealId,
            apiOpenSuccess: this.activePos.apiOpenSuccess,
          }
        : null,
      dayStats: this.dayGuard.getStats(),
    };
  }

  async start(): Promise<void> {
    this.startedAt = new Date().toISOString();
    const resolved = await resolveLiveContracts({ utcMs: this.clock.nowMs() });
    if (!this.symbol || this.symbol === 'VN30F2612') {
      this.symbol = resolved.f1.symbol;
    }

    this.stateStore = new MarketStateStore({
      mode: 'ENTRADE_PAPER',
      primarySymbol: this.symbol,
    });
    this.strategy = new PureCodePsStrategy({ mode: 'ENTRADE_PAPER' });

    // 1. Connect Entrade Papertrade Demo if credentials are present
    const entCfg = loadEntradeConfigFromEnv();
    if (this.broker || hasEntradeCredentials(entCfg)) {
      this.broker = this.broker ?? new EntradePaperBroker({ config: entCfg, clock: this.clock });
      try {
        this.accountSnapshot = await this.broker.reconcile();
        this.entradeConnected = true;

        // Reconcile any existing open Entrade position into activePos with protective SL
        const openEntPos = this.accountSnapshot.positions.find(
          (p) => p.symbol === this.symbol && p.side !== 'FLAT' && p.netQty > 0,
        );
        if (openEntPos && openEntPos.avgEntryTicks !== null) {
          const slOffset = 15;
          const guard = new ProfitLockGuard({
            id: `reconciled-${this.symbol}`,
            side: openEntPos.side as 'LONG' | 'SHORT',
            entryTicks: openEntPos.avgEntryTicks,
            quantity: openEntPos.netQty,
            initialSlTicks:
              openEntPos.side === 'LONG'
                ? openEntPos.avgEntryTicks - slOffset
                : openEntPos.avgEntryTicks + slOffset,
          });
          this.activePos = {
            symbol: this.symbol,
            side: openEntPos.side as 'LONG' | 'SHORT',
            quantity: openEntPos.netQty,
            entryTicks: openEntPos.avgEntryTicks,
            initialSlTicks: guard.getPosition().currentSlTicks,
            targetTicks: null,
            orderId: null,
            dealId: null,
            apiOpenSuccess: true,
            apiOpenMessage: 'Reconciled existing open deal on startup',
            openedAt: this.clock.nowMs(),
            guard,
          };
        }

        await this.telegram.sendDemo(
          [
            `🚀 <b>[PROJECT 99 — ENTRADE DEMO] KHỞI ĐỘNG THÀNH CÔNG</b>`,
            `━━━━━━━━━━━━━━━━━━━━`,
            `📌 <b>Hợp đồng F1:</b> <code>${this.symbol}</code> (Đáo hạn: ${resolved.f1.expiryDate})`,
            `🆔 <b>Investor ID:</b> <code>${this.accountSnapshot.accountId}</code>`,
            `💰 <b>Vốn Demo khả dụng:</b> <code>${Math.round(this.accountSnapshot.availableCashVnd).toLocaleString('vi-VN')} đ</code>`,
            `⚙️ <b>Chế độ:</b> Pure-Code Quantitative PS + ProfitLockGuard (+1.0đ -> +0.6đ)`,
            `📡 <b>Trạng thái vị thế mở:</b> ${this.activePos ? `${this.activePos.side} ${this.activePos.quantity} HĐ @ ${ticksToPrice(this.activePos.entryTicks)}` : 'FLAT (Chưa có vị thế)'}`,
          ].join('\n'),
        );
      } catch (err) {
        this.entradeConnected = false;
        const msg = err instanceof Error ? err.message : String(err);
        await this.telegram.sendDemo(
          `⚠️ <b>[PROJECT 99 — ENTRADE DEMO]</b> Lỗi kết nối tài khoản Entrade Demo: <code>${msg}</code>`,
        );
      }
    }

    // 2. Choose SSI FastConnect v3 when configured, else Public VN30F feed
    if (!this.marketSource) {
      const ssiCfg = loadSsiConfigFromEnv();
      if (hasSsiDataCredentials(ssiCfg)) {
        this.marketSource = new SsiMarketSource({
          config: ssiCfg,
          symbols: [resolved.f1.symbol, resolved.f2.symbol],
          clock: this.clock,
        });
      } else {
        this.marketSource = new PublicVn30fMarketSource({
          symbol: this.symbol,
          clock: this.clock,
          onExchangeSnapshot: (snap) => {
            this.lastExchangeSnapshot = snap;
          },
        });
      }
    }
    this.feedSourceName = this.marketSource.name;

    await this.marketSource.start((ev) => {
      void this.processEvent(ev);
    });

    // 3. Periodic PS Group Noti (SSI matched Long/Short + VPS resting Bid/Ask + interval delta)
    if (this.psReportIntervalMs > 0) {
      this.psReportTimer = setInterval(() => {
        void this.publishPsFlowUpdateIfInSession();
      }, this.psReportIntervalMs);
    }
  }

  async stop(): Promise<void> {
    if (this.psReportTimer) {
      clearInterval(this.psReportTimer);
      this.psReportTimer = null;
    }
    if (this.marketSource) {
      await this.marketSource.stop();
    }
  }

  async publishPsFlowUpdateIfInSession(force: boolean = false): Promise<PsFlowDeltaAnalysis | null> {
    const now = this.clock.nowMs();
    const phase = getSessionPhase(now);
    if (!force && !isContinuousSession(phase) && phase !== 'ATO' && phase !== 'ATC') {
      return null;
    }
    const snap = this.lastExchangeSnapshot ?? (await fetchSsiAndVpsSnapshot(this.symbol, now));
    if (!snap) return null;
    const analysis = this.psFlowTracker.update(snap);
    this.lastPsAnalysis = analysis;
    const msg = formatPsFlowTelegramReport(analysis, 'DÒNG TIỀN PS • SSI + VPS');
    await this.telegram.sendPs(msg);
    return analysis;
  }

  async processEvent(ev: EventEnvelope): Promise<void> {
    if (!this.stateStore || !this.strategy) return;
    const snapshot = this.stateStore.apply(ev);
    this.lastEventAtMs = snapshot.asOf;
    if (snapshot.lastPriceTicks !== null) {
      this.lastPriceTicks = snapshot.lastPriceTicks;
    }

    // Skip warmup/approximate historical candles for live order placement
    if (ev.quality.includes('APPROXIMATE')) {
      return;
    }
    if (this.busy || snapshot.lastPriceTicks === null) {
      return;
    }

    this.busy = true;
    try {
      // 1. Evaluate ProfitLockGuard on every live tick if position is open
      if (this.activePos) {
        const lockEval = this.activePos.guard.evaluateTick(snapshot.lastPriceTicks);
        if (lockEval.action === 'UPDATE_SL') {
          await this.telegram.sendDemo(
            [
              `🔒 <b>[PROFIT LOCK GUARD] DỜI STOPLOSS KHÓA LÃI</b>`,
              `📌 <b>${this.activePos.side}</b> <code>${this.activePos.symbol}</code> @ <code>${ticksToPrice(this.activePos.entryTicks)}</code>`,
              `💹 <b>Giá hiện tại:</b> <code>${ticksToPrice(snapshot.lastPriceTicks)}</code>`,
              `🛡️ <b>SL mới:</b> <code>${ticksToPrice(lockEval.currentSlTicks)}</code> (${lockEval.reason})`,
            ].join('\n'),
          );
        } else if (lockEval.action === 'STOP_OUT') {
          await this.executeClose(snapshot.lastPriceTicks, lockEval.reason);
          return;
        }
      }

      // 2. Evaluate Pure-Code PS Strategy
      const currentPosState: PositionState = this.activePos
        ? {
            symbol: this.activePos.symbol,
            side: this.activePos.side,
            netQty: this.activePos.quantity,
            avgEntryTicks: this.activePos.entryTicks,
            unrealizedPnlVnd: computeGrossPnlVnd(
              this.activePos.side,
              this.activePos.entryTicks,
              snapshot.lastPriceTicks,
              this.activePos.quantity,
            ),
            realizedPnlVnd: this.dayGuard.getStats().realizedDayPnlVnd,
            pendingBuyQty: 0,
            pendingSellQty: 0,
            updatedAt: snapshot.asOf,
          }
        : {
            symbol: this.symbol,
            side: 'FLAT',
            netQty: 0,
            avgEntryTicks: null,
            unrealizedPnlVnd: 0,
            realizedPnlVnd: this.dayGuard.getStats().realizedDayPnlVnd,
            pendingBuyQty: 0,
            pendingSellQty: 0,
            updatedAt: snapshot.asOf,
          };

      const intent = this.strategy.evaluateIntent(snapshot, currentPosState);
      if (intent.action === 'WAIT' || intent.action === 'HOLD') {
        return;
      }

      if (intent.action === 'EXIT' && this.activePos) {
        await this.executeClose(snapshot.lastPriceTicks, intent.reasonCodes.join(', '));
        return;
      }

      if ((intent.action === 'LONG' || intent.action === 'SHORT') && !this.activePos) {
        const dayCheck = this.dayGuard.canOpenNewPosition(snapshot.asOf);
        if (!dayCheck.allowed) return;

        if (!this.accountSnapshot && this.broker) {
          this.accountSnapshot = await this.broker.reconcile();
        }
        const acct = this.accountSnapshot;
        if (!acct) return;

        const riskResult = this.guardian.assess(intent, snapshot, acct, this.breaker.getState());
        if (!riskResult.approved || !riskResult.approvedOrder) return;

        const slTicks = intent.riskRequest?.stopTicks;
        const slPoints =
          slTicks !== undefined
            ? Number((Math.abs(snapshot.lastPriceTicks - slTicks) / 10).toFixed(1))
            : 1.2;
        const tpTicks = intent.riskRequest?.targetTicks;
        const tpPoints =
          tpTicks !== undefined
            ? Number((Math.abs(tpTicks - snapshot.lastPriceTicks) / 10).toFixed(1))
            : undefined;

        await this.executeOpen({
          side: intent.action,
          approvedOrder: riskResult.approvedOrder,
          entryTicks: snapshot.lastPriceTicks,
          stopLossPoints: slPoints,
          takeProfitPoints: tpPoints,
          targetTicks: tpTicks ?? null,
          reasonCodes: intent.reasonCodes,
        });
      }
    } finally {
      this.busy = false;
    }
  }

  private async executeOpen(params: {
    side: 'LONG' | 'SHORT';
    approvedOrder: NonNullable<ReturnType<RiskGuardian['assess']>['approvedOrder']>;
    entryTicks: number;
    stopLossPoints: number;
    takeProfitPoints?: number;
    targetTicks: number | null;
    reasonCodes: readonly string[];
  }): Promise<void> {
    const slTicksOffset = Math.max(1, Math.round(params.stopLossPoints * 10));
    const initialSlTicks =
      params.side === 'LONG'
        ? params.entryTicks - slTicksOffset
        : params.entryTicks + slTicksOffset;

    let orderId: string | null = null;
    let dealId: number | null = null;
    let apiSuccess = false;
    let apiMsg = 'Chưa cấu hình Entrade broker';
    let serverSlAttached = false;
    let guard = new ProfitLockGuard({
      id: params.approvedOrder.clientRequestId,
      side: params.side,
      entryTicks: params.entryTicks,
      quantity: params.approvedOrder.quantity,
      initialSlTicks,
    });

    if (this.broker) {
      try {
        const res = await this.broker.openPositionWithStopLoss({
          order: params.approvedOrder,
          stopLossPoints: params.stopLossPoints,
          takeProfitPoints: params.takeProfitPoints,
          referenceEntryTicks: params.entryTicks,
        });
        orderId = res.ack.orderId;
        dealId = res.dealId;
        apiSuccess = res.ack.accepted;
        serverSlAttached = res.serverPnlConfigAttached;
        if (res.profitLockGuard) guard = res.profitLockGuard;
        apiMsg = apiSuccess
          ? `✅ THÀNH CÔNG — OrderID: <code>${orderId ?? 'N/A'}</code> | DealID: <code>${dealId ?? 'pending'}</code> | Server SL: ${serverSlAttached ? 'ON' : 'Local ProfitLock'}`
          : `❌ TỪ CHỐI — ${res.ack.message ?? res.ack.rawStatus ?? 'UNKNOWN'}`;
      } catch (err) {
        apiSuccess = false;
        apiMsg = `❌ LỖI API ENTRADE — <code>${err instanceof Error ? err.message : String(err)}</code>`;
      }
    }

    const actualEntryTicks = guard.getPosition().entryTicks;
    const adjustedTargetTicks =
      params.takeProfitPoints !== undefined && params.takeProfitPoints > 0
        ? params.side === 'LONG'
          ? actualEntryTicks + Math.round(params.takeProfitPoints * 10)
          : actualEntryTicks - Math.round(params.takeProfitPoints * 10)
        : params.targetTicks;

    this.activePos = {
      symbol: params.approvedOrder.symbol,
      side: params.side,
      quantity: params.approvedOrder.quantity,
      entryTicks: actualEntryTicks,
      initialSlTicks: guard.getPosition().currentSlTicks,
      targetTicks: adjustedTargetTicks,
      orderId,
      dealId,
      apiOpenSuccess: apiSuccess,
      apiOpenMessage: apiMsg,
      openedAt: this.clock.nowMs(),
      guard,
    };

    const flowContextLine = this.lastExchangeSnapshot
      ? `📊 <b>SSI Khớp:</b> Long ${this.lastExchangeSnapshot.matchedLongPct ?? 'N/A'}% / Short ${this.lastExchangeSnapshot.matchedShortPct ?? 'N/A'}% | <b>VPS Kê:</b> ${this.lastExchangeSnapshot.restingLong ?? 'N/A'}L / ${this.lastExchangeSnapshot.restingShort ?? 'N/A'}S`
      : '';

    const icon = params.side === 'LONG' ? '🟢 <b>MỞ VỊ THẾ LONG</b>' : '🔴 <b>MỞ VỊ THẾ SHORT</b>';
    const openMsg = [
      `${icon} [ENTRADE DEMO]`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `📌 <b>Hợp đồng:</b> <code>${this.activePos.symbol}</code> | <b>SL:</b> ${this.activePos.quantity} HĐ (${params.approvedOrder.orderType})`,
      `🎯 <b>Giá vào:</b> <code>${ticksToPrice(this.activePos.entryTicks)}</code>`,
      `🛡️ <b>Stop Loss:</b> <code>${ticksToPrice(this.activePos.initialSlTicks)}</code> (-${params.stopLossPoints.toFixed(1)}đ)`,
      this.activePos.targetTicks !== null
        ? `🎯 <b>Take Profit:</b> <code>${ticksToPrice(this.activePos.targetTicks)}</code> (+${params.takeProfitPoints?.toFixed(1) ?? ''}đ)`
        : '',
      `💡 <b>Tín hiệu (Pure Code):</b> ${params.reasonCodes.join(', ')}`,
      flowContextLine,
      `📡 <b>Trạng thái bắn API Entrade:</b> ${apiMsg}`,
    ]
      .filter(Boolean)
      .join('\n');

    await this.telegram.sendDemo(openMsg);
    if (this.lastPsAnalysis) {
      await this.telegram.sendPs(
        `${openMsg}\n\n${formatPsFlowTelegramReport(this.lastPsAnalysis, 'CHI TIẾT SSI/VPS LÚC VÀO LỆNH')}`,
      );
    }
  }

  private async executeClose(exitTicks: number, reason: string): Promise<void> {
    if (!this.activePos) return;
    const pos = this.activePos;
    const closeSide = pos.side === 'LONG' ? 'SELL' : 'BUY';

    let closeApiMsg = '📝 Không có broker Entrade kết nối';
    if (this.broker && pos.apiOpenSuccess) {
      try {
        const counterOrder = sealApprovedOrder({
          clientRequestId: `close-${Date.now()}`,
          decisionId: `exit-${Date.now()}`,
          snapshotId: `exit-snap-${Date.now()}`,
          mode: 'ENTRADE_PAPER',
          symbol: pos.symbol,
          side: closeSide,
          orderType: 'MTL',
          quantity: pos.quantity,
          priceTicks: exitTicks,
          timeInForce: 'DAY',
          createdAt: this.clock.nowMs(),
          validUntil: this.clock.nowMs() + 30_000,
          policyVersion: 'exit-v1',
          correlationId: `exit-${pos.orderId ?? 'local'}`,
        });

        const closeRes = await this.broker.closePosition({
          symbol: pos.symbol,
          orderType: 'MTL',
          fallbackCounterOrder: counterOrder,
        });
        if (closeRes.closedVia === 'CLOSE_DEAL') {
          closeApiMsg = `✅ THÀNH CÔNG — Đóng trực tiếp qua <code>_close_deal</code> (Deal IDs: ${closeRes.dealIdsClosed.join(', ')})`;
        } else if (closeRes.closedVia === 'COUNTER_ORDER' && closeRes.ack?.accepted) {
          closeApiMsg = `✅ THÀNH CÔNG — Lệnh đối ứng ${closeSide} MTL (OrderID: <code>${closeRes.ack.orderId ?? 'OK'}</code>)`;
        } else {
          closeApiMsg = `⚠️ CHƯA XÁC NHẬN ĐÓNG TRÊN SÀN (${closeRes.closedVia})`;
        }
      } catch (err) {
        closeApiMsg = `❌ LỖI ĐÓNG LỆNH API ENTRADE — <code>${err instanceof Error ? err.message : String(err)}</code>`;
      }
    }

    const grossVnd = computeGrossPnlVnd(pos.side, pos.entryTicks, exitTicks, pos.quantity);
    const feeVnd = computeSideCostVnd(pos.quantity, DEFAULT_RESEARCH_FEE_SCHEDULE) * 2;
    const netVnd = grossVnd - feeVnd;
    const netPts = Number((netVnd / (pos.quantity * 100_000)).toFixed(2));

    this.dayGuard.recordClosedEpisode(netVnd, this.clock.nowMs());
    const stats = this.dayGuard.getStats();
    this.activePos = null;

    if (this.broker) {
      try {
        this.accountSnapshot = await this.broker.reconcile();
      } catch {
        // non-fatal
      }
    }

    const banner = netVnd >= 0 ? '🎉 <b>ĐÓNG VỊ THẾ — CHỐT LÃI</b>' : '🛑 <b>ĐÓNG VỊ THẾ — CẮT LỖ</b>';
    await this.telegram.sendDemo(
      [
        `${banner} [ENTRADE DEMO]`,
        `━━━━━━━━━━━━━━━━━━━━`,
        `📌 <b>Hợp đồng:</b> <code>${pos.symbol}</code> | <b>Vị thế:</b> ${pos.side} ${pos.quantity} HĐ`,
        `📍 <b>Giá vào:</b> <code>${ticksToPrice(pos.entryTicks)}</code> ➔ <b>Giá đóng:</b> <code>${ticksToPrice(exitTicks)}</code>`,
        `💰 <b>Lãi/lỗ ròng:</b> <code>${netPts >= 0 ? '+' : ''}${netPts}đ</code> (<b>${netVnd >= 0 ? '+' : ''}${Math.round(netVnd).toLocaleString('vi-VN')} đ</b>)`,
        `📝 <b>Lý do đóng:</b> ${reason}`,
        `📡 <b>Trạng thái bắn API Entrade:</b> ${closeApiMsg}`,
        `📊 <b>Lũy kế ngày:</b> <code>${Math.round(stats.realizedDayPnlVnd).toLocaleString('vi-VN')} đ</code> | Chuỗi thua: ${stats.consecutiveLosses}`,
      ].join('\n'),
    );
  }
}
