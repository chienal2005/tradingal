import {
  asyncTradingWs,
  OrderSide as SsiOrderSide,
  OrderType as SsiOrderType,
  Trading,
  type Order,
  type TradingWSService,
} from '@ssi.developer/ssi-sdk';
import {
  assertModeIsolation,
  isSealedApprovedOrder,
  priceToTicks,
  SystemClock,
  ticksToPrice,
  type AccountSnapshot,
  type ApprovedOrder,
  type BrokerAck,
  type BrokerAdapter,
  type BrokerOrderSnapshot,
  type Clock,
  type InternalOrderState,
  type PositionState,
  type RunMode,
} from '../domain/index.js';
import { createSsiAuth, loadSsiConfigFromEnv, type SsiAdapterConfig } from './config.js';

export interface SsiTradingAdapterOptions {
  readonly mode: Extract<RunMode, 'UAT' | 'LIVE'>;
  readonly accountNo: string;
  readonly config?: SsiAdapterConfig;
  readonly clock?: Clock;
  readonly allowLiveTrading?: boolean;
  readonly useTradingWs?: boolean;
}

export function mapSsiOrderStatus(rawStatus: string | undefined): InternalOrderState {
  const s = (rawStatus ?? '').trim().toUpperCase();
  switch (s) {
    case 'PD':
    case 'PENDING':
      return 'PENDING_ACK';
    case 'WA':
    case 'RS':
    case 'SD':
    case 'NEW':
    case 'QU':
      return 'WORKING';
    case 'PF':
    case 'PARTIAL':
      return 'PARTIAL';
    case 'FF':
    case 'FILLED':
      return 'FILLED';
    case 'CL':
    case 'CA':
    case 'CANCELED':
    case 'CANCELLED':
      return 'CANCELED';
    case 'RJ':
    case 'REJECTED':
      return 'REJECTED';
    case 'EX':
    case 'EXPIRED':
      return 'EXPIRED';
    default:
      return 'UNKNOWN';
  }
}

function toSsiSide(side: 'BUY' | 'SELL'): SsiOrderSide {
  return side === 'BUY' ? SsiOrderSide.BUY : SsiOrderSide.SELL;
}

function toSsiOrderType(orderType: ApprovedOrder['orderType']): SsiOrderType {
  switch (orderType) {
    case 'LO':
      return SsiOrderType.LO;
    case 'MTL':
      return SsiOrderType.MTL;
    case 'ATO':
      return SsiOrderType.ATO;
    case 'ATC':
      return SsiOrderType.ATC;
    case 'MAK':
      return SsiOrderType.MAK;
    case 'MOK':
      return SsiOrderType.MOK;
  }
}

/**
 * SSI FastConnect v3 Trading Adapter (REST + optional Trading WebSocket).
 * Locked behind UAT/LIVE mode isolation + sealed ApprovedOrder runtime check.
 * Never retries failed/timed-out order placements automatically (reconcile first).
 */
export class SsiTradingAdapter implements BrokerAdapter {
  readonly name = 'SSI_TRADING_V3';
  readonly mode: RunMode;
  private readonly accountNo: string;
  private readonly cfg: SsiAdapterConfig;
  private readonly clock: Clock;
  private readonly allowLiveTrading: boolean;
  private readonly useTradingWs: boolean;
  private trading: Trading | null = null;
  private ws: TradingWSService | null = null;

  constructor(options: SsiTradingAdapterOptions) {
    this.mode = options.mode;
    this.accountNo = options.accountNo;
    this.cfg = options.config ?? loadSsiConfigFromEnv();
    this.clock = options.clock ?? new SystemClock();
    this.allowLiveTrading = options.allowLiveTrading ?? false;
    this.useTradingWs = options.useTradingWs ?? false;

    assertModeIsolation({
      mode: this.mode,
      hasLivePrivateKey: Boolean(this.cfg.privateKey),
      allowLiveTrading: this.allowLiveTrading,
    });
  }

  private async ensureConnected(): Promise<Trading> {
    if (this.trading) return this.trading;
    const auth = createSsiAuth(this.cfg);
    await auth.authenticate(this.cfg.otp);
    this.trading = new Trading(auth);
    if (this.useTradingWs) {
      this.ws = await asyncTradingWs(auth);
      await this.ws.subscribeOrderEvents(this.accountNo);
      await this.ws.subscribePortfolioEvents(this.accountNo);
    }
    return this.trading;
  }

  async submit(order: ApprovedOrder): Promise<BrokerAck> {
    if (!isSealedApprovedOrder(order)) {
      throw new Error('Security violation: SsiTradingAdapter.submit requires a RiskGate-sealed ApprovedOrder');
    }
    assertModeIsolation({
      mode: this.mode,
      hasLivePrivateKey: Boolean(this.cfg.privateKey),
      allowLiveTrading: this.allowLiveTrading,
    });

    const t = await this.ensureConnected();
    const priceStr = order.priceTicks !== null ? ticksToPrice(order.priceTicks).toFixed(1) : '0';

    if (this.ws) {
      const wsRes = await this.ws.placeOrder(
        this.accountNo,
        order.symbol,
        toSsiSide(order.side),
        order.quantity,
        priceStr,
        toSsiOrderType(order.orderType),
        order.clientRequestId,
      );
      const raw = wsRes as unknown as Record<string, unknown>;
      // SSI Trading WS often returns PD ack before orderId is assigned.
      const orderId = typeof raw.orderId === 'string' && raw.orderId ? raw.orderId : null;
      const status = mapSsiOrderStatus(typeof raw.status === 'string' ? raw.status : 'PD');
      return {
        accepted: status !== 'REJECTED',
        clientRequestId: order.clientRequestId,
        orderId,
        status,
        ackTs: this.clock.nowMs(),
        rawStatus: typeof raw.status === 'string' ? raw.status : 'PD',
      };
    }

    const res = await t.trading.placeOrder(
      this.accountNo,
      order.symbol,
      toSsiSide(order.side),
      order.quantity,
      priceStr,
      toSsiOrderType(order.orderType),
      order.clientRequestId,
    );
    const rec = res as unknown as Record<string, unknown>;
    const orderId = typeof rec.orderID === 'string'
      ? rec.orderID
      : typeof rec.orderId === 'string'
        ? rec.orderId
        : null;

    return {
      accepted: true,
      clientRequestId: order.clientRequestId,
      orderId,
      status: orderId ? 'WORKING' : 'PENDING_ACK',
      ackTs: this.clock.nowMs(),
      rawStatus: typeof rec.status === 'string' ? rec.status : undefined,
    };
  }

  async cancel(orderId: string, clientRequestId?: string): Promise<BrokerAck> {
    const t = await this.ensureConnected();
    await t.trading.cancelOrderById(this.accountNo, orderId);
    return {
      accepted: true,
      clientRequestId: clientRequestId ?? orderId,
      orderId,
      status: 'CANCEL_PENDING',
      ackTs: this.clock.nowMs(),
    };
  }

  async reconcile(): Promise<AccountSnapshot> {
    const t = await this.ensureConnected();
    const now = this.clock.nowMs();
    const [bal, openPos, orders] = await Promise.all([
      t.portfolio.getDerivativeBalance(this.accountNo),
      t.portfolio.getOpenDerivativePositions(this.accountNo),
      t.portfolio.getTodayOrders(this.accountNo),
    ]);

    const positions: PositionState[] = openPos.map((p) => {
      const net = p.net;
      return {
        symbol: p.symbol,
        side: net > 0 ? 'LONG' : net < 0 ? 'SHORT' : 'FLAT',
        netQty: Math.abs(net),
        avgEntryTicks: p.tradePrice ? priceToTicks(p.tradePrice) : null,
        unrealizedPnlVnd: p.floatingPl ?? 0,
        realizedPnlVnd: p.tradingPl ?? 0,
        pendingBuyQty: 0,
        pendingSellQty: 0,
        updatedAt: now,
      };
    });

    const mappedOrders: BrokerOrderSnapshot[] = orders.map((o: Order) => {
      const rec = o as unknown as Record<string, unknown>;
      const rawPrice = Number(rec.price ?? 0);
      const rawAvg = Number(rec.avgPrice ?? 0);
      return {
        orderId: String(rec.orderId ?? rec.orderID ?? ''),
        clientRequestId: typeof rec.clientRequestId === 'string' ? rec.clientRequestId : undefined,
        symbol: String(rec.symbol ?? ''),
        side: String(rec.side ?? '').toUpperCase().startsWith('B') ? 'BUY' : 'SELL',
        orderType: (String(rec.orderType ?? 'LO').toUpperCase() as ApprovedOrder['orderType']),
        priceTicks: rawPrice > 0 ? priceToTicks(rawPrice) : null,
        quantity: Number(rec.quantity ?? 0),
        filledQuantity: Number(rec.filledQuantity ?? 0),
        avgFillPriceTicks: rawAvg > 0 ? priceToTicks(rawAvg) : null,
        status: mapSsiOrderStatus(typeof rec.orderStatus === 'string' ? rec.orderStatus : undefined),
        createdAt: now,
        updatedAt: now,
        rawStatus: typeof rec.orderStatus === 'string' ? rec.orderStatus : undefined,
      };
    });

    const balRec = (bal ?? {}) as unknown as Record<string, unknown>;
    const totalEquity = Number(balRec.accountBalance ?? balRec.nav ?? 0);
    const availableCash = Number(balRec.cashBalance ?? balRec.purchasingPower ?? totalEquity);
    const reservedMargin = Number(balRec.marginReq ?? 0);

    return {
      broker: this.mode === 'LIVE' ? 'SSI_LIVE' : 'SSI_UAT',
      accountId: this.accountNo,
      asOf: now,
      totalEquityVnd: totalEquity,
      availableCashVnd: availableCash,
      reservedMarginVnd: reservedMargin,
      marginHeadroomVnd: Math.max(0, availableCash - reservedMargin),
      positions,
      openOrders: mappedOrders,
      reconciled: true,
    };
  }

  async close(): Promise<void> {
    if (this.ws) {
      await this.ws.close();
      this.ws = null;
    }
  }
}
