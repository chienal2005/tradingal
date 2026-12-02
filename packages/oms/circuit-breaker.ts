import type { CircuitBreakerState } from '../domain/index.js';

export interface CircuitIncident {
  readonly ts: number;
  readonly channel: 'MARKET_WS' | 'TRADING_WS' | 'REST' | 'HEARTBEAT' | 'OMS' | 'OPERATOR';
  readonly reason: string;
  readonly nextState: CircuitBreakerState;
}

/**
 * Circuit Breaker State Machine (B04):
 * HEALTHY -> DEGRADED -> ISOLATED -> RECONCILING -> HALTED.
 * Any reconnect ALWAYS enters RECONCILING first (never jumps straight to HEALTHY).
 */
export class CircuitBreaker {
  private state: CircuitBreakerState = 'HEALTHY';
  private marketHealthy = true;
  private tradingHealthy = true;
  private reconciled = true;
  private killSwitchLatched = false;
  private readonly incidents: CircuitIncident[] = [];

  constructor(initialState: CircuitBreakerState = 'HEALTHY') {
    this.state = initialState;
  }

  getState(): CircuitBreakerState {
    return this.state;
  }

  canOpenNewExposure(): boolean {
    return this.state === 'HEALTHY' && !this.killSwitchLatched;
  }

  getIncidents(): readonly CircuitIncident[] {
    return this.incidents;
  }

  onMarketFault(ts: number, reason: string): CircuitBreakerState {
    this.marketHealthy = false;
    this.reconciled = false;
    if (this.state === 'HEALTHY') {
      this.state = 'DEGRADED';
    }
    this.incidents.push({ ts, channel: 'MARKET_WS', reason, nextState: this.state });
    return this.state;
  }

  onTradingControlFault(ts: number, reason: string): CircuitBreakerState {
    this.tradingHealthy = false;
    this.reconciled = false;
    if (this.state !== 'HALTED') {
      this.state = 'ISOLATED';
    }
    this.incidents.push({ ts, channel: 'TRADING_WS', reason, nextState: this.state });
    return this.state;
  }

  onReconnectStarted(ts: number, reason: string = 'reconnect'): CircuitBreakerState {
    this.reconciled = false;
    if (this.state !== 'HALTED') {
      this.state = 'RECONCILING';
    }
    this.incidents.push({ ts, channel: 'HEARTBEAT', reason, nextState: this.state });
    return this.state;
  }

  onReconcileCompleted(
    ts: number,
    params: { marketOk: boolean; tradingOk: boolean; hasUnresolvedUnknownOrders: boolean },
  ): CircuitBreakerState {
    if (this.killSwitchLatched) {
      this.state = 'HALTED';
      return this.state;
    }

    this.marketHealthy = params.marketOk;
    this.tradingHealthy = params.tradingOk;

    if (params.hasUnresolvedUnknownOrders) {
      this.reconciled = false;
      this.state = 'HALTED';
      this.incidents.push({
        ts,
        channel: 'OMS',
        reason: 'unresolved_unknown_orders_after_reconcile',
        nextState: 'HALTED',
      });
      return this.state;
    }

    if (this.marketHealthy && this.tradingHealthy) {
      this.reconciled = true;
      this.state = 'HEALTHY';
    } else if (!this.tradingHealthy) {
      this.state = 'ISOLATED';
    } else {
      this.state = 'DEGRADED';
    }
    return this.state;
  }

  activateKillSwitch(ts: number, reason: string): void {
    this.killSwitchLatched = true;
    this.state = 'HALTED';
    this.incidents.push({ ts, channel: 'OPERATOR', reason, nextState: 'HALTED' });
  }

  /**
   * Kill switch never auto-resets intra-session; requires explicit operator reset.
   */
  operatorReset(ts: number, operatorApproved: boolean): CircuitBreakerState {
    if (!operatorApproved) {
      throw new Error('Operator approval required to reset HALTED circuit breaker');
    }
    this.killSwitchLatched = false;
    this.state = 'RECONCILING';
    this.incidents.push({ ts, channel: 'OPERATOR', reason: 'operator_reset_to_reconciling', nextState: 'RECONCILING' });
    return this.state;
  }
}
