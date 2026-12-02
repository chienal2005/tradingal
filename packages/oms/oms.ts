import { createHash } from 'node:crypto';
import {
  isSealedApprovedOrder,
  SystemClock,
  type AccountSnapshot,
  type ApprovedOrder,
  type BrokerAck,
  type BrokerAdapter,
  type Clock,
  type FillEvent,
  type InternalOrderState,
} from '../domain/index.js';
import type { DurableOmsStore, OutboxOrderRecord, PersistedOmsState } from '../storage/index.js';
import type { CircuitBreaker } from './circuit-breaker.js';

const TERMINAL_STATES = new Set<InternalOrderState>(['FILLED', 'CANCELED', 'REJECTED', 'EXPIRED']);

export interface OmsUpdateEvent {
  readonly clientRequestId?: string;
  readonly orderId?: string;
  readonly status?: InternalOrderState;
  readonly fill?: FillEvent;
  readonly ts: number;
  readonly message?: string;
}

/**
 * Order Management System (Chapter 31 / B05):
 * - Enforces runtime ApprovedOrder sealing
 * - Persists durable outbox BEFORE calling broker.submit
 * - Handles PD ACK without orderId
 * - Marks timeouts UNKNOWN and locks new exposure via CircuitBreaker (never retries blindly)
 * - Guarantees monotonic state transitions and idempotent fill deduplication
 */
export class OrderManagementSystem {
  private readonly broker: BrokerAdapter;
  private readonly store?: DurableOmsStore;
  private readonly breaker: CircuitBreaker;
  private readonly clock: Clock;

  private state: PersistedOmsState = {
    schemaVersion: '1.0',
    orders: {},
    seenFillIds: [],
    fills: [],
  };
  private readonly seenFillSet = new Set<string>();

  constructor(params: {
    broker: BrokerAdapter;
    breaker: CircuitBreaker;
    store?: DurableOmsStore;
    clock?: Clock;
  }) {
    this.broker = params.broker;
    this.breaker = params.breaker;
    this.store = params.store;
    this.clock = params.clock ?? new SystemClock();

    if (this.store) {
      this.state = this.store.load();
      for (const fid of this.state.seenFillIds) {
        this.seenFillSet.add(fid);
      }
    }
  }

  getOrders(): readonly OutboxOrderRecord[] {
    return Object.values(this.state.orders);
  }

  getFills(): readonly FillEvent[] {
    return this.state.fills;
  }

  hasUnknownOrders(): boolean {
    return Object.values(this.state.orders).some((o) => o.status === 'UNKNOWN');
  }

  private persist(): void {
    this.store?.save(this.state);
  }

  async submitApprovedOrder(order: ApprovedOrder): Promise<BrokerAck> {
    if (!isSealedApprovedOrder(order)) {
      throw new Error('OMS rejected unsealed order: must originate from RiskGate');
    }
    if (!this.breaker.canOpenNewExposure()) {
      throw new Error(`OMS blocked submit: circuit breaker state is ${this.breaker.getState()}`);
    }
    if (this.state.orders[order.clientRequestId]) {
      throw new Error(`Duplicate clientRequestId refused by OMS outbox: ${order.clientRequestId}`);
    }

    const now = this.clock.nowMs();
    const payloadHash = createHash('sha256')
      .update(JSON.stringify({
        symbol: order.symbol,
        side: order.side,
        orderType: order.orderType,
        quantity: order.quantity,
        priceTicks: order.priceTicks,
      }))
      .digest('hex');

    // Persist durable outbox record BEFORE network send (B05)
    this.state.orders[order.clientRequestId] = {
      clientRequestId: order.clientRequestId,
      decisionId: order.decisionId,
      snapshotId: order.snapshotId,
      orderId: null,
      symbol: order.symbol,
      side: order.side,
      orderType: order.orderType,
      quantity: order.quantity,
      priceTicks: order.priceTicks,
      filledQuantity: 0,
      avgFillPriceTicks: null,
      status: 'PENDING_ACK',
      payloadHash,
      createdAt: now,
      updatedAt: now,
    };
    this.persist();

    try {
      const ack = await this.broker.submit(order);
      const rec = this.state.orders[order.clientRequestId];
      const nextStatus = TERMINAL_STATES.has(rec.status) ? rec.status : ack.status;

      this.state.orders[order.clientRequestId] = {
        ...rec,
        orderId: ack.orderId ?? rec.orderId,
        status: nextStatus,
        updatedAt: ack.ackTs,
        lastMessage: ack.message,
      };
      this.persist();
      return ack;
    } catch (err) {
      // Timeout or transport error: mark UNKNOWN and isolate exposure; never blindly resend!
      const rec = this.state.orders[order.clientRequestId];
      const errMsg = err instanceof Error ? err.message : String(err);
      this.state.orders[order.clientRequestId] = {
        ...rec,
        status: 'UNKNOWN',
        updatedAt: this.clock.nowMs(),
        lastMessage: errMsg,
      };
      this.persist();
      this.breaker.onTradingControlFault(this.clock.nowMs(), `submit_timeout_or_error:${errMsg}`);

      return {
        accepted: false,
        clientRequestId: order.clientRequestId,
        orderId: null,
        status: 'UNKNOWN',
        ackTs: this.clock.nowMs(),
        message: errMsg,
      };
    }
  }

  async cancelOrder(clientRequestId: string): Promise<BrokerAck> {
    const rec = this.state.orders[clientRequestId];
    if (!rec) {
      throw new Error(`Order not found in OMS: ${clientRequestId}`);
    }
    if (TERMINAL_STATES.has(rec.status)) {
      return {
        accepted: false,
        clientRequestId,
        orderId: rec.orderId,
        status: rec.status,
        ackTs: this.clock.nowMs(),
        message: 'Order already terminal',
      };
    }

    this.state.orders[clientRequestId] = {
      ...rec,
      status: 'CANCEL_PENDING',
      updatedAt: this.clock.nowMs(),
    };
    this.persist();

    return this.broker.cancel(rec.orderId ?? clientRequestId, clientRequestId);
  }

  /**
   * Apply asynchronous fill / order status event with monotonic state transitions & fill deduplication.
   */
  applyEvent(ev: OmsUpdateEvent): OutboxOrderRecord | null {
    const target = this.findOrder(ev.clientRequestId, ev.orderId);
    if (!target) return null;

    let updated = { ...target };

    if (ev.orderId && !updated.orderId) {
      updated.orderId = ev.orderId;
    }

    if (ev.fill) {
      if (!this.seenFillSet.has(ev.fill.fillId)) {
        this.seenFillSet.add(ev.fill.fillId);
        this.state.seenFillIds.push(ev.fill.fillId);
        this.state.fills.push(ev.fill);

        const nextFilled = Math.min(updated.quantity, updated.filledQuantity + ev.fill.qty);
        const addedQty = nextFilled - updated.filledQuantity;
        if (addedQty > 0) {
          const prevNotional = (updated.avgFillPriceTicks ?? 0) * updated.filledQuantity;
          const nextAvg = Math.round((prevNotional + ev.fill.priceTicks * addedQty) / nextFilled);
          updated.filledQuantity = nextFilled;
          updated.avgFillPriceTicks = nextAvg;
        }
        if (updated.filledQuantity >= updated.quantity) {
          updated.status = 'FILLED';
        } else if (updated.status === 'PENDING_ACK' || updated.status === 'WORKING') {
          updated.status = 'PARTIAL';
        }
      }
    }

    // Monotonic status transition: terminal states cannot be resurrected by late non-terminal events
    if (ev.status) {
      if (TERMINAL_STATES.has(updated.status)) {
        // Ignore late non-terminal event; allow FILLED to supersede CANCELED only if filledQty == qty
        if (ev.status === 'FILLED' && updated.filledQuantity >= updated.quantity) {
          updated.status = 'FILLED';
        }
      } else {
        updated.status = updated.filledQuantity >= updated.quantity ? 'FILLED' : ev.status;
      }
    }

    updated.updatedAt = ev.ts;
    if (ev.message) updated.lastMessage = ev.message;

    this.state.orders[updated.clientRequestId] = updated;
    this.persist();
    return updated;
  }

  /**
   * Reconcile OMS outbox against broker snapshot on startup or after reconnect/timeout (B04/B05).
   */
  async reconcileWithBroker(marketOk: boolean = true): Promise<AccountSnapshot> {
    this.breaker.onReconnectStarted(this.clock.nowMs(), 'oms_reconcile');
    const snap = await this.broker.reconcile();
    const now = this.clock.nowMs();

    for (const bo of snap.openOrders) {
      const target = this.findOrder(bo.clientRequestId, bo.orderId);
      if (target) {
        const nextFilled = Math.max(target.filledQuantity, bo.filledQuantity);
        const nextStatus = TERMINAL_STATES.has(target.status)
          ? target.status
          : nextFilled >= target.quantity
            ? 'FILLED'
            : bo.status;

        this.state.orders[target.clientRequestId] = {
          ...target,
          orderId: bo.orderId || target.orderId,
          filledQuantity: nextFilled,
          avgFillPriceTicks: bo.avgFillPriceTicks ?? target.avgFillPriceTicks,
          status: nextStatus,
          updatedAt: now,
        };
      }
    }

    this.persist();
    this.breaker.onReconcileCompleted(now, {
      marketOk,
      tradingOk: snap.reconciled,
      hasUnresolvedUnknownOrders: this.hasUnknownOrders(),
    });

    return snap;
  }

  private findOrder(clientRequestId?: string, orderId?: string): OutboxOrderRecord | undefined {
    if (clientRequestId && this.state.orders[clientRequestId]) {
      return this.state.orders[clientRequestId];
    }
    if (orderId) {
      return Object.values(this.state.orders).find((o) => o.orderId === orderId);
    }
    return undefined;
  }
}
