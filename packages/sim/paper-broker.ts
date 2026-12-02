import { randomUUID } from 'node:crypto';
import {
  computeGrossPnlVnd,
  computeSideCostVnd,
  DEFAULT_RESEARCH_FEE_SCHEDULE,
  isSealedApprovedOrder,
  SystemClock,
  type AccountSnapshot,
  type ApprovedOrder,
  type BookState,
  type BrokerAck,
  type BrokerAdapter,
  type BrokerOrderSnapshot,
  type Clock,
  type FeeSchedule,
  type FillEvent,
  type PositionState,
  type RunMode,
} from '../domain/index.js';
import { walkBookForOrder } from './slippage.js';

export interface PaperBrokerOptions {
  readonly initialEquityVnd?: number;
  readonly marginPerContractVnd?: number;
  readonly feeSchedule?: FeeSchedule;
  readonly clock?: Clock;
  readonly mode?: Extract<RunMode, 'PAPER' | 'REPLAY'>;
}

/**
 * Deterministic Paper/Replay BrokerAdapter powered by B07 walk-book slippage.
 * Tracks open positions, realized/unrealized PnL, fees, and rejects unsealed orders.
 */
export class PaperBrokerAdapter implements BrokerAdapter {
  readonly name = 'PAPER_SIM_BROKER';
  readonly mode: RunMode;
  private readonly clock: Clock;
  private readonly feeSchedule: FeeSchedule;
  private readonly marginPerContractVnd: number;

  private cashVnd: number;
  private realizedPnlVnd = 0;
  private latestBook: BookState | null = null;
  private lastPriceTicks: number | null = null;

  private readonly orders = new Map<string, BrokerOrderSnapshot>();
  private readonly fills: FillEvent[] = [];
  private readonly positions = new Map<string, { signedQty: number; avgEntryTicks: number | null }>();

  constructor(options: PaperBrokerOptions = {}) {
    this.mode = options.mode ?? 'PAPER';
    this.clock = options.clock ?? new SystemClock();
    this.feeSchedule = options.feeSchedule ?? DEFAULT_RESEARCH_FEE_SCHEDULE;
    this.cashVnd = options.initialEquityVnd ?? 100_000_000;
    this.marginPerContractVnd = options.marginPerContractVnd ?? 20_000_000;
  }

  onMarketUpdate(book: BookState | null, lastPriceTicks: number | null): void {
    if (book) this.latestBook = book;
    if (lastPriceTicks !== null) this.lastPriceTicks = lastPriceTicks;
  }

  getFills(): readonly FillEvent[] {
    return this.fills;
  }

  async submit(order: ApprovedOrder): Promise<BrokerAck> {
    if (!isSealedApprovedOrder(order)) {
      throw new Error('Security violation: PaperBrokerAdapter.submit requires a RiskGate-sealed ApprovedOrder');
    }
    const now = this.clock.nowMs();
    const orderId = `paper-${randomUUID().slice(0, 8)}`;

    // Walk executable book for marketable orders or limit orders that cross current book
    const walk = walkBookForOrder({
      book: this.latestBook,
      side: order.side,
      quantity: order.quantity,
      limitPriceTicks: order.orderType === 'LO' ? order.priceTicks : null,
    });

    let filledQty = walk.filledQty;
    let avgFillTicks = walk.vwapTicks;

    // If no book snapshot is present but order is marketable and we have lastPriceTicks, reject empty book per B07!
    if (filledQty > 0 && avgFillTicks !== null) {
      for (const leg of walk.legs) {
        const fee = computeSideCostVnd(leg.qty, this.feeSchedule);
        this.applyFill(order.symbol, order.side, leg.qty, leg.priceTicks, fee, now, orderId, order.clientRequestId);
      }
    }

    const status =
      filledQty === order.quantity
        ? 'FILLED'
        : filledQty > 0
          ? 'PARTIAL'
          : order.orderType === 'LO'
            ? 'WORKING'
            : 'CANCELED';

    this.orders.set(orderId, {
      orderId,
      clientRequestId: order.clientRequestId,
      symbol: order.symbol,
      side: order.side,
      orderType: order.orderType,
      priceTicks: order.priceTicks,
      quantity: order.quantity,
      filledQuantity: filledQty,
      avgFillPriceTicks: avgFillTicks,
      status,
      createdAt: now,
      updatedAt: now,
    });

    return {
      accepted: true,
      clientRequestId: order.clientRequestId,
      orderId,
      status,
      ackTs: now,
    };
  }

  private applyFill(
    symbol: string,
    side: 'BUY' | 'SELL',
    qty: number,
    priceTicks: number,
    feeVnd: number,
    fillTs: number,
    orderId: string,
    clientRequestId: string,
  ): void {
    this.fills.push({
      fillId: `fill-${randomUUID().slice(0, 8)}`,
      orderId,
      clientRequestId,
      symbol,
      side,
      qty,
      priceTicks,
      feeVnd,
      fillTs,
    });

    this.cashVnd -= feeVnd;
    const pos = this.positions.get(symbol) ?? { signedQty: 0, avgEntryTicks: null };
    const delta = side === 'BUY' ? qty : -qty;

    if (pos.signedQty === 0 || Math.sign(pos.signedQty) === Math.sign(delta)) {
      const oldAbs = Math.abs(pos.signedQty);
      const newAbs = oldAbs + qty;
      const newAvg =
        oldAbs === 0 || pos.avgEntryTicks === null
          ? priceTicks
          : Math.round((pos.avgEntryTicks * oldAbs + priceTicks * qty) / newAbs);
      this.positions.set(symbol, {
        signedQty: pos.signedQty + delta,
        avgEntryTicks: newAvg,
      });
    } else {
      const closeQty = Math.min(Math.abs(pos.signedQty), qty);
      const existingSide = pos.signedQty > 0 ? 'LONG' : 'SHORT';
      if (pos.avgEntryTicks !== null) {
        const gross = computeGrossPnlVnd(existingSide, pos.avgEntryTicks, priceTicks, closeQty);
        this.cashVnd += gross;
        this.realizedPnlVnd += gross;
      }
      const nextSigned = pos.signedQty + delta;
      this.positions.set(symbol, {
        signedQty: nextSigned,
        avgEntryTicks: nextSigned === 0 ? null : Math.sign(nextSigned) === Math.sign(pos.signedQty) ? pos.avgEntryTicks : priceTicks,
      });
    }
  }

  async cancel(orderId: string, clientRequestId?: string): Promise<BrokerAck> {
    const existing = this.orders.get(orderId);
    const now = this.clock.nowMs();
    if (existing && (existing.status === 'WORKING' || existing.status === 'PARTIAL')) {
      this.orders.set(orderId, { ...existing, status: 'CANCELED', updatedAt: now });
    }
    return {
      accepted: Boolean(existing),
      clientRequestId: clientRequestId ?? orderId,
      orderId,
      status: 'CANCELED',
      ackTs: now,
    };
  }

  async reconcile(): Promise<AccountSnapshot> {
    const now = this.clock.nowMs();
    let totalUnrealized = 0;
    let totalReserved = 0;
    const posList: PositionState[] = [];

    for (const [symbol, pos] of this.positions.entries()) {
      const absQty = Math.abs(pos.signedQty);
      if (absQty === 0) continue;
      const side = pos.signedQty > 0 ? 'LONG' : 'SHORT';
      let unrealized = 0;
      if (pos.avgEntryTicks !== null && this.lastPriceTicks !== null) {
        unrealized = computeGrossPnlVnd(side, pos.avgEntryTicks, this.lastPriceTicks, absQty);
      }
      totalUnrealized += unrealized;
      totalReserved += absQty * this.marginPerContractVnd;

      posList.push({
        symbol,
        side,
        netQty: absQty,
        avgEntryTicks: pos.avgEntryTicks,
        unrealizedPnlVnd: unrealized,
        realizedPnlVnd: this.realizedPnlVnd,
        pendingBuyQty: 0,
        pendingSellQty: 0,
        updatedAt: now,
      });
    }

    const totalEquity = this.cashVnd + totalUnrealized;
    const headroom = Math.max(0, totalEquity - totalReserved);

    return {
      broker: 'PAPER',
      accountId: 'paper-sim-01',
      asOf: now,
      totalEquityVnd: totalEquity,
      availableCashVnd: headroom,
      reservedMarginVnd: totalReserved,
      marginHeadroomVnd: headroom,
      positions: posList,
      openOrders: [...this.orders.values()].filter(
        (o) => o.status === 'WORKING' || o.status === 'PARTIAL' || o.status === 'PENDING_ACK',
      ),
      reconciled: true,
    };
  }
}
