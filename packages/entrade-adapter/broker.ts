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
import { ProfitLockGuard } from '../risk/index.js';
import {
  EntradePaperClient,
  type EntradeDealResponse,
  type EntradeOrderResponse,
  type EntradeSide,
} from './client.js';
import { loadEntradeConfigFromEnv, type EntradePaperConfig } from './config.js';

export function mapEntradeOrderStatus(rawStatus: string | undefined): InternalOrderState {
  const s = (rawStatus ?? '').trim().toLowerCase();
  switch (s) {
    case 'pendingnew':
    case 'pending':
      return 'PENDING_ACK';
    case 'new':
    case 'working':
      return 'WORKING';
    case 'partiallyfilled':
    case 'partial':
      return 'PARTIAL';
    case 'filled':
      return 'FILLED';
    case 'cancelled':
    case 'canceled':
      return 'CANCELED';
    case 'rejected':
      return 'REJECTED';
    case 'expired':
      return 'EXPIRED';
    case 'pendingcancel':
      return 'CANCEL_PENDING';
    default:
      return 'UNKNOWN';
  }
}

function toEntradeSide(side: 'BUY' | 'SELL'): EntradeSide {
  return side === 'BUY' ? 'NB' : 'NS';
}

function fromEntradeSide(side: string): 'BUY' | 'SELL' {
  return side.toUpperCase() === 'NB' ? 'BUY' : 'SELL';
}

export interface EntradePaperBrokerOptions {
  readonly config?: EntradePaperConfig;
  readonly client?: EntradePaperClient;
  readonly clock?: Clock;
}

/**
 * Project 99 BrokerAdapter backed by Entrade Papertrade (demo funds on Entrade Product).
 * Hard-locked to ENTRADE_PAPER mode and papertrade-entrade-api.
 */
export class EntradePaperBroker implements BrokerAdapter {
  readonly name = 'ENTRADE_PAPERTRADE';
  readonly mode: RunMode = 'ENTRADE_PAPER';
  private readonly cfg: EntradePaperConfig;
  private readonly client: EntradePaperClient;
  private readonly clock: Clock;
  private readonly clientReqToOrderId = new Map<string, string>();

  constructor(options: EntradePaperBrokerOptions = {}) {
    this.cfg = options.config ?? loadEntradeConfigFromEnv();
    assertModeIsolation({ mode: 'ENTRADE_PAPER', targetUrl: this.cfg.paperBaseUrl });
    this.client = options.client ?? new EntradePaperClient(this.cfg);
    this.clock = options.clock ?? new SystemClock();
  }

  getClient(): EntradePaperClient {
    return this.client;
  }

  async submit(order: ApprovedOrder): Promise<BrokerAck> {
    if (!isSealedApprovedOrder(order)) {
      throw new Error('Security violation: EntradePaperBroker.submit requires a RiskGate-sealed ApprovedOrder');
    }
    assertModeIsolation({ mode: 'ENTRADE_PAPER', targetUrl: this.cfg.paperBaseUrl });

    const price = order.priceTicks !== null ? ticksToPrice(order.priceTicks) : 0;
    const res = await this.client.placeDerivativeOrder({
      symbol: order.symbol,
      price,
      orderType: order.orderType,
      side: toEntradeSide(order.side),
      quantity: order.quantity,
    });

    const orderId = String(res.id);
    this.clientReqToOrderId.set(order.clientRequestId, orderId);
    const status = mapEntradeOrderStatus(res.orderStatus);

    return {
      accepted: status !== 'REJECTED',
      clientRequestId: order.clientRequestId,
      orderId,
      status,
      ackTs: this.clock.nowMs(),
      rawStatus: res.orderStatus,
    };
  }

  async cancel(orderId: string, clientRequestId?: string): Promise<BrokerAck> {
    const resolvedId = this.clientReqToOrderId.get(orderId) ?? orderId;
    const res = await this.client.cancelDerivativeOrder(resolvedId);
    return {
      accepted: true,
      clientRequestId: clientRequestId ?? resolvedId,
      orderId: String(res.id ?? resolvedId),
      status: mapEntradeOrderStatus(res.orderStatus ?? 'PendingCancel'),
      ackTs: this.clock.nowMs(),
      rawStatus: res.orderStatus,
    };
  }

  async getOpenOrders(): Promise<readonly BrokerOrderSnapshot[]> {
    const orders = await this.client.getDerivativeOrders(0, 100);
    return orders.map((o) => this.mapOrder(o));
  }

  /**
   * Open a position on Entrade Papertrade with explicit Stop Loss (and optional Take Profit).
   * Attaches BOTH server-side deal pnl-config (when dealId is active & endpoint available)
   * AND returns a local integer-tick ProfitLockGuard for monotonic SL ratcheting.
   */
  async openPositionWithStopLoss(params: {
    order: ApprovedOrder;
    stopLossPoints: number;
    takeProfitPoints?: number;
    referenceEntryTicks?: number;
  }): Promise<{
    ack: BrokerAck;
    dealId: number | null;
    serverPnlConfigAttached: boolean;
    profitLockGuard: ProfitLockGuard | null;
  }> {
    const ack = await this.submit(params.order);
    if (!ack.accepted || !ack.orderId) {
      return { ack, dealId: null, serverPnlConfigAttached: false, profitLockGuard: null };
    }

    let dealId: number | null = null;
    let avgEntryTicks = params.order.priceTicks ?? params.referenceEntryTicks ?? null;
    try {
      const orderDetail = await this.client.getDerivativeOrderById(ack.orderId);
      if (orderDetail.dealId && orderDetail.dealId > 0) {
        dealId = orderDetail.dealId;
      }
      if (orderDetail.averagePrice && orderDetail.averagePrice > 0) {
        avgEntryTicks = priceToTicks(orderDetail.averagePrice);
      }
      if (!dealId) {
        const deals = await this.client.getDerivativeDeals(0, 20);
        const match = deals.find(
          (d) =>
            String(d.status).toUpperCase() === 'OPEN' &&
            d.symbol === params.order.symbol,
        );
        if (match) dealId = match.id;
      }
    } catch {
      // Non-fatal: order is accepted; ProfitLockGuard still initializes from referenceEntryTicks if available.
    }

    let serverPnlConfigAttached = false;
    if (dealId !== null && params.stopLossPoints > 0) {
      try {
        await this.client.setDealPnlConfig(dealId, {
          stopLossEnabled: true,
          stopLossStrategy: 'DELTA_PRICE',
          stopLossOrderType: 'FASTEST',
          stopLossDeltaPrice: params.stopLossPoints,
          takeProfitEnabled: Boolean(params.takeProfitPoints && params.takeProfitPoints > 0),
          takeProfitStrategy: 'DELTA_PRICE',
          takeProfitOrderType: 'FASTEST',
          takeProfitDeltaPrice:
            params.takeProfitPoints && params.takeProfitPoints > 0 ? params.takeProfitPoints : undefined,
        });
        serverPnlConfigAttached = true;
      } catch {
        // Papertrade environment may or may not expose dnse-derivative-deal-risk; local ProfitLockGuard still enforces SL.
      }
    }

    const posSide: 'LONG' | 'SHORT' = params.order.side === 'BUY' ? 'LONG' : 'SHORT';
    const slTicksOffset = Math.max(1, Math.round(params.stopLossPoints * 10));
    const profitLockGuard =
      avgEntryTicks !== null && avgEntryTicks > 0
        ? new ProfitLockGuard({
            id: dealId ? String(dealId) : ack.orderId,
            side: posSide,
            entryTicks: avgEntryTicks,
            quantity: params.order.quantity,
            initialSlTicks:
              posSide === 'LONG' ? avgEntryTicks - slTicksOffset : avgEntryTicks + slTicksOffset,
          })
        : null;

    return {
      ack,
      dealId,
      serverPnlConfigAttached,
      profitLockGuard,
    };
  }

  /**
   * Close an open position on Entrade Papertrade:
   * First attempts Entrade's native `_close_deal` on open deals for `symbol`;
   * if no open dealId or `_close_deal` is unavailable, submits the RiskGate-sealed `fallbackCounterOrder`.
   */
  async closePosition(params: {
    symbol: string;
    orderType?: 'LO' | 'MTL';
    fallbackCounterOrder?: ApprovedOrder;
  }): Promise<{ closedVia: 'CLOSE_DEAL' | 'COUNTER_ORDER' | 'NONE'; ack?: BrokerAck; dealIdsClosed: number[] }> {
    const deals = await this.client.getDerivativeDeals(0, 50);
    const openDeals = deals.filter(
      (d) =>
        String(d.status).toUpperCase() === 'OPEN' &&
        d.symbol === params.symbol &&
        Number(d.openQuantity ?? d.quantity ?? 0) > 0,
    );

    const dealIdsClosed: number[] = [];
    for (const d of openDeals) {
      try {
        await this.client.closeDerivativeDeal(d.id, params.orderType ?? 'MTL');
        dealIdsClosed.push(d.id);
      } catch {
        // Will fall back to counter order if provided
      }
    }

    if (dealIdsClosed.length > 0 && dealIdsClosed.length === openDeals.length) {
      return { closedVia: 'CLOSE_DEAL', dealIdsClosed };
    }

    if (params.fallbackCounterOrder) {
      const ack = await this.submit(params.fallbackCounterOrder);
      return { closedVia: 'COUNTER_ORDER', ack, dealIdsClosed };
    }

    return { closedVia: 'NONE', dealIdsClosed };
  }

  async reconcile(): Promise<AccountSnapshot> {
    await this.client.login().catch((err) => {
      // If token is already cached and valid, login might not be needed, otherwise bubble error
      if (!this.client.getJwtClaims()) throw err;
    });

    const now = this.clock.nowMs();
    const [balance, orders, deals] = await Promise.all([
      this.client.getAccountBalance(),
      this.client.getDerivativeOrders(0, 100),
      this.client.getDerivativeDeals(0, 100),
    ]);

    const mappedOrders = orders.map((o) => this.mapOrder(o));
    const positions = this.aggregateDealsToPositions(deals, mappedOrders, now);

    const totalEquity = Number(balance.nav ?? balance.totalCash ?? 0);
    const availableCash = Number(balance.purchasingPower ?? balance.availableCash ?? balance.totalCash ?? 0);
    const reservedMargin = Math.max(0, Number(balance.totalSecure ?? 0));

    return {
      broker: 'ENTRADE_PAPER',
      accountId: String(this.client.getInvestorId()),
      asOf: now,
      totalEquityVnd: totalEquity,
      availableCashVnd: availableCash,
      reservedMarginVnd: reservedMargin,
      marginHeadroomVnd: availableCash,
      positions,
      openOrders: mappedOrders,
      reconciled: true,
    };
  }

  private mapOrder(o: EntradeOrderResponse): BrokerOrderSnapshot {
    const createdAt = o.createdDate ? Date.parse(o.createdDate) : this.clock.nowMs();
    const updatedAt = o.modifiedDate ? Date.parse(o.modifiedDate) : createdAt;
    return {
      orderId: String(o.id),
      symbol: o.symbol,
      side: fromEntradeSide(String(o.side)),
      orderType: (String(o.orderType).toUpperCase() as ApprovedOrder['orderType']),
      priceTicks: o.price > 0 ? priceToTicks(o.price) : null,
      quantity: o.quantity,
      filledQuantity: o.fillQuantity ?? 0,
      avgFillPriceTicks: o.averagePrice > 0 ? priceToTicks(o.averagePrice) : null,
      status: mapEntradeOrderStatus(o.orderStatus),
      createdAt: Number.isFinite(createdAt) ? createdAt : this.clock.nowMs(),
      updatedAt: Number.isFinite(updatedAt) ? updatedAt : this.clock.nowMs(),
      rawStatus: o.orderStatus,
    };
  }

  private aggregateDealsToPositions(
    deals: readonly EntradeDealResponse[],
    orders: readonly BrokerOrderSnapshot[],
    asOf: number,
  ): PositionState[] {
    const bySymbol = new Map<
      string,
      { signedQty: number; weightedCostSum: number; absQty: number; unrealized: number; realized: number }
    >();

    for (const d of deals) {
      const status = String(d.status ?? '').toUpperCase();
      if (status !== 'OPEN') {
        const entry = bySymbol.get(d.symbol) ?? {
          signedQty: 0,
          weightedCostSum: 0,
          absQty: 0,
          unrealized: 0,
          realized: 0,
        };
        entry.realized += Number(d.realizedProfit ?? 0);
        bySymbol.set(d.symbol, entry);
        continue;
      }

      const openQty = Number(d.openQuantity ?? d.quantity ?? 0);
      if (openQty <= 0) continue;
      const sign = String(d.side).toUpperCase() === 'NB' ? 1 : -1;
      const cost = Number(d.averageCostPrice ?? d.costPrice ?? 0);

      const entry = bySymbol.get(d.symbol) ?? {
        signedQty: 0,
        weightedCostSum: 0,
        absQty: 0,
        unrealized: 0,
        realized: 0,
      };
      entry.signedQty += sign * openQty;
      entry.weightedCostSum += cost * openQty;
      entry.absQty += openQty;
      entry.unrealized += Number(d.unrealizedProfit ?? 0);
      entry.realized += Number(d.realizedProfit ?? 0);
      bySymbol.set(d.symbol, entry);
    }

    const out: PositionState[] = [];
    for (const [symbol, agg] of bySymbol.entries()) {
      const pendingBuyQty = orders
        .filter((o) => o.symbol === symbol && o.side === 'BUY' && (o.status === 'WORKING' || o.status === 'PARTIAL' || o.status === 'PENDING_ACK' || o.status === 'CANCEL_PENDING'))
        .reduce((sum, o) => sum + Math.max(0, o.quantity - o.filledQuantity), 0);
      const pendingSellQty = orders
        .filter((o) => o.symbol === symbol && o.side === 'SELL' && (o.status === 'WORKING' || o.status === 'PARTIAL' || o.status === 'PENDING_ACK' || o.status === 'CANCEL_PENDING'))
        .reduce((sum, o) => sum + Math.max(0, o.quantity - o.filledQuantity), 0);

      const avgCost = agg.absQty > 0 ? agg.weightedCostSum / agg.absQty : 0;
      out.push({
        symbol,
        side: agg.signedQty > 0 ? 'LONG' : agg.signedQty < 0 ? 'SHORT' : 'FLAT',
        netQty: Math.abs(agg.signedQty),
        avgEntryTicks: avgCost > 0 ? priceToTicks(avgCost) : null,
        unrealizedPnlVnd: agg.unrealized,
        realizedPnlVnd: agg.realized,
        pendingBuyQty,
        pendingSellQty,
        updatedAt: asOf,
      });
    }
    return out;
  }
}
