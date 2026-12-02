import { ticksToPrice, type Bar, type Swing } from '../domain/index.js';

export interface BarPivotConfig {
  readonly leftBars: number;
  readonly rightBars: number;
}

/**
 * Causal Bar-Window Swing Engine (A03):
 * Pivot at bar i is ONLY emitted once bar i + rightBars has closed;
 * confirmTs is strictly bars[i + rightBars].closeTs, never backdated to pivotTs.
 */
export function detectConfirmedBarSwings(
  bars: readonly Bar[],
  cfg: BarPivotConfig = { leftBars: 2, rightBars: 2 },
  atrPoints: number | null = null,
): Swing[] {
  const { leftBars, rightBars } = cfg;
  const closed = bars.filter((b) => !b.partial);
  const swings: Swing[] = [];
  let lastId: string | null = null;
  let lastPriceTicks: number | null = null;

  for (let i = leftBars; i < closed.length - rightBars; i++) {
    const center = closed[i];
    let isHigh = true;
    let isLow = true;

    for (let j = i - leftBars; j <= i + rightBars; j++) {
      if (j === i) continue;
      if (closed[j].highTicks >= center.highTicks) isHigh = false;
      if (closed[j].lowTicks <= center.lowTicks) isLow = false;
    }

    const confirmTs = closed[i + rightBars].closeTs;
    if (isHigh) {
      const id = `swing-H-${center.openTs}-${center.highTicks}`;
      const sizeAtr =
        atrPoints && atrPoints > 0 && lastPriceTicks !== null
          ? Math.abs(ticksToPrice(center.highTicks) - ticksToPrice(lastPriceTicks)) / atrPoints
          : null;
      swings.push({
        id,
        side: 'HIGH',
        priceTicks: center.highTicks,
        pivotTs: center.openTs,
        confirmTs,
        parentId: lastId,
        sizeAtr,
        provisional: false,
        source: `bar_pivot_${leftBars}_${rightBars}`,
        version: 1,
      });
      lastId = id;
      lastPriceTicks = center.highTicks;
    }
    if (isLow) {
      const id = `swing-L-${center.openTs}-${center.lowTicks}`;
      const sizeAtr =
        atrPoints && atrPoints > 0 && lastPriceTicks !== null
          ? Math.abs(ticksToPrice(center.lowTicks) - ticksToPrice(lastPriceTicks)) / atrPoints
          : null;
      swings.push({
        id,
        side: 'LOW',
        priceTicks: center.lowTicks,
        pivotTs: center.openTs,
        confirmTs,
        parentId: lastId,
        sizeAtr,
        provisional: false,
        source: `bar_pivot_${leftBars}_${rightBars}`,
        version: 1,
      });
      lastId = id;
      lastPriceTicks = center.lowTicks;
    }
  }

  return swings;
}

/**
 * Causal Directional-Change Swing Engine (A03):
 * Updates provisional extreme in real time and confirms a swing ONLY once price reverses
 * by threshold d = max(kAtr * atrTicks, minTicks).
 */
export class DirectionalSwingTracker {
  private direction: 'UP' | 'DOWN' | null = null;
  private extremeTicks: number | null = null;
  private extremeTs = 0;
  private anchorId: string | null = null;
  private version = 0;
  private readonly confirmed: Swing[] = [];

  onPrice(
    priceTicks: number,
    tsMs: number,
    reversalThresholdTicks: number,
  ): { newlyConfirmed: Swing | null; provisional: Swing | null } {
    const d = Math.max(1, Math.round(reversalThresholdTicks));

    if (this.direction === null || this.extremeTicks === null) {
      this.direction = 'UP';
      this.extremeTicks = priceTicks;
      this.extremeTs = tsMs;
      return { newlyConfirmed: null, provisional: this.makeProvisional(tsMs) };
    }

    let newlyConfirmed: Swing | null = null;

    if (this.direction === 'UP') {
      if (priceTicks > this.extremeTicks) {
        this.extremeTicks = priceTicks;
        this.extremeTs = tsMs;
        this.version += 1;
      } else if (this.extremeTicks - priceTicks >= d) {
        this.version += 1;
        const id = `dc-H-${this.extremeTs}-${this.extremeTicks}-v${this.version}`;
        newlyConfirmed = {
          id,
          side: 'HIGH',
          priceTicks: this.extremeTicks,
          pivotTs: this.extremeTs,
          confirmTs: tsMs,
          parentId: this.anchorId,
          sizeAtr: null,
          provisional: false,
          source: 'directional_change',
          version: this.version,
        };
        this.confirmed.push(newlyConfirmed);
        this.anchorId = id;
        this.direction = 'DOWN';
        this.extremeTicks = priceTicks;
        this.extremeTs = tsMs;
      }
    } else {
      if (priceTicks < this.extremeTicks) {
        this.extremeTicks = priceTicks;
        this.extremeTs = tsMs;
        this.version += 1;
      } else if (priceTicks - this.extremeTicks >= d) {
        this.version += 1;
        const id = `dc-L-${this.extremeTs}-${this.extremeTicks}-v${this.version}`;
        newlyConfirmed = {
          id,
          side: 'LOW',
          priceTicks: this.extremeTicks,
          pivotTs: this.extremeTs,
          confirmTs: tsMs,
          parentId: this.anchorId,
          sizeAtr: null,
          provisional: false,
          source: 'directional_change',
          version: this.version,
        };
        this.confirmed.push(newlyConfirmed);
        this.anchorId = id;
        this.direction = 'UP';
        this.extremeTicks = priceTicks;
        this.extremeTs = tsMs;
      }
    }

    return { newlyConfirmed, provisional: this.makeProvisional(tsMs) };
  }

  private makeProvisional(asOf: number): Swing | null {
    if (this.extremeTicks === null || this.direction === null) return null;
    return {
      id: `dc-prov-${this.direction}-${this.extremeTs}`,
      side: this.direction === 'UP' ? 'HIGH' : 'LOW',
      priceTicks: this.extremeTicks,
      pivotTs: this.extremeTs,
      confirmTs: asOf,
      parentId: this.anchorId,
      sizeAtr: null,
      provisional: true,
      source: 'directional_change_provisional',
      version: this.version,
    };
  }

  getConfirmedSwings(): readonly Swing[] {
    return this.confirmed;
  }
}
