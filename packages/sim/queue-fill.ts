export type QueueModelMode = 'PESSIMISTIC' | 'BASE' | 'OPTIMISTIC';

export interface QueueSimConfig {
  readonly mode: QueueModelMode;
  readonly queueFactor?: number;
  readonly cancelAheadFraction?: number;
}

/**
 * Queue-Aware Limit Order Fill Simulator (B08):
 * Touch alone does NOT trigger fill. Tracks queue position `ahead` behind observed depth at arrival,
 * consuming trades at limit price (and optional cancel fraction) before filling our order.
 */
export class QueueAwareLimitOrder {
  readonly limitPriceTicks: number;
  private ahead: number;
  private remaining: number;
  private filled = 0;
  private readonly cancelAheadFraction: number;

  constructor(params: {
    limitPriceTicks: number;
    quantity: number;
    observedDepthAtArrival: number;
    config?: QueueSimConfig;
  }) {
    this.limitPriceTicks = params.limitPriceTicks;
    this.remaining = params.quantity;
    const mode = params.config?.mode ?? 'PESSIMISTIC';

    const defaultQueueFactor = mode === 'OPTIMISTIC' ? 0.5 : 1.0;
    const defaultCancelFrac = mode === 'PESSIMISTIC' ? 0 : mode === 'BASE' ? 0.25 : 0.5;

    const qFactor = params.config?.queueFactor ?? defaultQueueFactor;
    this.cancelAheadFraction = params.config?.cancelAheadFraction ?? defaultCancelFrac;
    this.ahead = Math.max(0, Math.round(params.observedDepthAtArrival * qFactor));
  }

  getAheadQty(): number {
    return this.ahead;
  }

  getRemainingQty(): number {
    return this.remaining;
  }

  getFilledQty(): number {
    return this.filled;
  }

  /**
   * Process an executed trade at `priceTicks` for `volume` contracts AFTER order arrival.
   * Returns newly filled contracts from this trade.
   */
  onTrade(priceTicks: number, volume: number): number {
    if (this.remaining <= 0 || volume <= 0) return 0;
    if (priceTicks !== this.limitPriceTicks) return 0;

    const usedAhead = Math.min(this.ahead, volume);
    this.ahead -= usedAhead;
    const availForUs = volume - usedAhead;
    const newlyFilled = Math.min(this.remaining, availForUs);
    this.remaining -= newlyFilled;
    this.filled += newlyFilled;
    return newlyFilled;
  }

  /**
   * Process observed depth reduction due to cancellations (never double-count a trade as cancel).
   */
  onCancelAtPrice(canceledVolume: number): void {
    if (canceledVolume <= 0 || this.ahead <= 0 || this.cancelAheadFraction <= 0) return;
    const advance = Math.floor(canceledVolume * this.cancelAheadFraction);
    this.ahead = Math.max(0, this.ahead - advance);
  }
}
