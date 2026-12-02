import type { Zone, ZoneStateLabel } from '../domain/index.js';

export interface ZoneMergeOptions {
  readonly maxGapTicks?: number;
  readonly maxWidthTicks?: number;
}

/**
 * Bounded Confluence Zone Fusion (A06):
 * Sorts by lowTicks, merges overlapping/nearby zones up to maxWidthTicks (no giant single-link chains),
 * and deduplicates evidence by originFamily so multiple Fibo ratios from one anchor count once.
 */
export function mergeConfluenceZones(
  zones: readonly Zone[],
  options: ZoneMergeOptions = {},
): Zone[] {
  const maxGapTicks = options.maxGapTicks ?? 2;
  const maxWidthTicks = options.maxWidthTicks ?? 25;
  if (zones.length === 0) return [];

  const sorted = [...zones].sort((a, b) => a.lowTicks - b.lowTicks || a.highTicks - b.highTicks);
  const clusters: Zone[] = [];

  for (const z of sorted) {
    const last = clusters[clusters.length - 1];
    if (last) {
      const candidateLow = Math.min(last.lowTicks, z.lowTicks);
      const candidateHigh = Math.max(last.highTicks, z.highTicks);
      const gap = z.lowTicks - last.highTicks;

      if (gap <= maxGapTicks && candidateHigh - candidateLow <= maxWidthTicks) {
        const mergedFamilies = new Set<string>([
          ...last.originFamily.split('+'),
          ...z.originFamily.split('+'),
        ]);
        const mergedSources = Array.from(new Set([...last.sources, ...z.sources]));
        clusters[clusters.length - 1] = {
          ...last,
          lowTicks: candidateLow,
          highTicks: candidateHigh,
          mathLowPrice: Math.min(last.mathLowPrice, z.mathLowPrice),
          mathHighPrice: Math.max(last.mathHighPrice, z.mathHighPrice),
          originFamily: Array.from(mergedFamilies).sort().join('+'),
          sources: mergedSources,
          strength: mergedFamilies.size,
        };
        continue;
      }
    }
    clusters.push({
      ...z,
      strength: new Set(z.originFamily.split('+')).size,
    });
  }

  return clusters;
}

export interface ZoneUpdateInput {
  readonly zone: Zone;
  readonly prevPriceTicks: number | null;
  readonly lastPriceTicks: number | null;
  readonly bestBidTicks: number | null;
  readonly bestAskTicks: number | null;
  readonly approachDistTicks?: number;
  readonly rejectionTicks?: number;
}

export interface ZoneTransitionResult {
  readonly zone: Zone;
  readonly event: 'NONE' | 'APPROACH' | 'TOUCH_LAST' | 'TOUCH_QUOTE' | 'GAP_CROSS' | 'REACTION' | 'ACCEPTANCE';
}

/**
 * Zone State Machine (A07):
 * Evaluates touch_last, touch_quote, gap_cross (when price jumps across zone without touching inside),
 * approach, and reaction/acceptance transitions.
 */
export function updateZoneState(input: ZoneUpdateInput): ZoneTransitionResult {
  const {
    zone,
    prevPriceTicks,
    lastPriceTicks,
    bestBidTicks,
    bestAskTicks,
    approachDistTicks = 10,
    rejectionTicks = 5,
  } = input;

  if (zone.state === 'INVALID' || lastPriceTicks === null) {
    return { zone, event: 'NONE' };
  }

  const inZoneLast = lastPriceTicks >= zone.lowTicks && lastPriceTicks <= zone.highTicks;
  const quoteTouches =
    (bestBidTicks !== null && bestBidTicks >= zone.lowTicks && bestBidTicks <= zone.highTicks) ||
    (bestAskTicks !== null && bestAskTicks >= zone.lowTicks && bestAskTicks <= zone.highTicks);

  // Gap cross check (e.g. 1753.5 -> 1751.0 jumping over zone [1751.9, 1752.8] without trade inside)
  const jumpedAcross =
    prevPriceTicks !== null &&
    !inZoneLast &&
    ((prevPriceTicks > zone.highTicks && lastPriceTicks < zone.lowTicks) ||
      (prevPriceTicks < zone.lowTicks && lastPriceTicks > zone.highTicks));

  if (jumpedAcross) {
    return {
      zone: { ...zone, state: 'GAP_CROSS' },
      event: 'GAP_CROSS',
    };
  }

  if (inZoneLast) {
    const newTouches = zone.state === 'TOUCH_LAST' ? zone.touches : zone.touches + 1;
    return {
      zone: { ...zone, state: 'TOUCH_LAST', touches: newTouches },
      event: 'TOUCH_LAST',
    };
  }

  if (quoteTouches) {
    return {
      zone: { ...zone, state: 'TOUCH_QUOTE' },
      event: 'TOUCH_QUOTE',
    };
  }

  // Distance check
  const dist =
    lastPriceTicks < zone.lowTicks
      ? zone.lowTicks - lastPriceTicks
      : lastPriceTicks > zone.highTicks
        ? lastPriceTicks - zone.highTicks
        : 0;

  let nextState: ZoneStateLabel = zone.state;
  let event: ZoneTransitionResult['event'] = 'NONE';

  if (zone.state === 'TOUCH_LAST' || zone.state === 'TOUCH_QUOTE') {
    if (dist >= rejectionTicks) {
      nextState = 'REACTION';
      event = 'REACTION';
    }
  } else if (dist <= approachDistTicks) {
    nextState = 'APPROACH';
    event = 'APPROACH';
  } else if (dist > approachDistTicks * 2 && zone.state !== 'FAR') {
    nextState = 'FAR';
  }

  return {
    zone: nextState === zone.state ? zone : { ...zone, state: nextState },
    event,
  };
}
