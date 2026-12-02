import { resolveActiveContracts, toVnDateParts, type CalendarConfig, type ContractSpec } from './calendar.js';

export interface Vn30Component {
  readonly symbol: string;
  readonly weight: number;
  readonly isPillar: boolean;
}

/**
 * Baseline VN30 basket constituents & reference weights (approximate when official index divisor is absent).
 */
export const DEFAULT_VN30_COMPONENTS: readonly Vn30Component[] = [
  { symbol: 'VCB', weight: 13.5, isPillar: true },
  { symbol: 'VIC', weight: 9.5, isPillar: true },
  { symbol: 'VHM', weight: 8.5, isPillar: true },
  { symbol: 'BID', weight: 7.2, isPillar: true },
  { symbol: 'CTG', weight: 6.5, isPillar: false },
  { symbol: 'GAS', weight: 6.0, isPillar: false },
  { symbol: 'FPT', weight: 5.8, isPillar: true },
  { symbol: 'SAB', weight: 5.5, isPillar: false },
  { symbol: 'TCB', weight: 4.8, isPillar: false },
  { symbol: 'HPG', weight: 4.5, isPillar: false },
  { symbol: 'MBB', weight: 4.2, isPillar: false },
  { symbol: 'MWG', weight: 4.0, isPillar: true },
  { symbol: 'VPB', weight: 3.8, isPillar: false },
  { symbol: 'ACB', weight: 3.5, isPillar: false },
  { symbol: 'STB', weight: 3.0, isPillar: false },
  { symbol: 'VNM', weight: 2.8, isPillar: false },
  { symbol: 'SSI', weight: 2.5, isPillar: false },
  { symbol: 'MSN', weight: 2.2, isPillar: false },
  { symbol: 'VND', weight: 2.0, isPillar: false },
  { symbol: 'GVR', weight: 1.8, isPillar: false },
  { symbol: 'BCM', weight: 1.5, isPillar: false },
  { symbol: 'VRE', weight: 1.5, isPillar: false },
  { symbol: 'HCM', weight: 1.2, isPillar: false },
  { symbol: 'POW', weight: 1.2, isPillar: false },
  { symbol: 'VJC', weight: 1.0, isPillar: false },
  { symbol: 'HDB', weight: 1.5, isPillar: false },
  { symbol: 'VIB', weight: 1.0, isPillar: false },
  { symbol: 'SSB', weight: 1.0, isPillar: false },
  { symbol: 'LPB', weight: 0.8, isPillar: false },
  { symbol: 'SHB', weight: 0.8, isPillar: false },
];

export interface ResolvedContractsResult {
  readonly f1: ContractSpec;
  readonly f2: ContractSpec;
  readonly isExpiryDay: boolean;
  readonly isPreExpiryDay: boolean;
  readonly resolvedFromExchangeMap: boolean;
}

interface RawPsListMapItem {
  readonly SYMBOL?: string;
  readonly CHART_CODE?: string;
  readonly MATURE_DATE?: string;
  readonly matureDate?: string;
}

function parseDdMmYyyyToIso(dateText: string | undefined): string | null {
  if (!dateText) return null;
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(dateText.trim());
  if (!m) return null;
  return `${m[3]}-${m[2]}-${m[1]}`;
}

/**
 * Resolve active F1/F2 contracts dynamically from exchange pslistmap (supports KRX symbols like 41I1...)
 * with deterministic calendar-rule fallback. Never hardcodes "VN30F1M" as a broker ticker.
 */
export async function resolveLiveContracts(options?: {
  utcMs?: number;
  calendar?: CalendarConfig;
  psListMapUrl?: string;
  timeoutMs?: number;
}): Promise<ResolvedContractsResult> {
  const utcMs = options?.utcMs ?? Date.now();
  const calResult = resolveActiveContracts(utcMs, options?.calendar);
  const url = options?.psListMapUrl ?? 'https://bgapidatafeed.vps.com.vn/pslistmap';
  const timeoutMs = options?.timeoutMs ?? 4000;
  const vnDate = toVnDateParts(utcMs).dateStr;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' },
        signal: controller.signal,
      });
      if (res.ok) {
        const list = (await res.json()) as RawPsListMapItem[];
        if (Array.isArray(list)) {
          const f1Item = list.find((d) => (d.CHART_CODE ?? '').toUpperCase() === 'VN30F1M');
          const f2Item = list.find((d) => (d.CHART_CODE ?? '').toUpperCase() === 'VN30F2M');
          if (f1Item?.SYMBOL) {
            const f1Expiry = parseDdMmYyyyToIso(f1Item.MATURE_DATE ?? f1Item.matureDate) ?? calResult.f1.expiryDate;
            const f2Expiry = parseDdMmYyyyToIso(f2Item?.MATURE_DATE ?? f2Item?.matureDate) ?? calResult.f2.expiryDate;
            const f1: ContractSpec = {
              symbol: f1Item.SYMBOL,
              expiryDate: f1Expiry,
              tickSize: 0.1,
              multiplierVnd: 100_000,
              source: 'ENTRADE_MASTER',
              version: 'pslistmap-v1',
            };
            const f2: ContractSpec = f2Item?.SYMBOL
              ? {
                  symbol: f2Item.SYMBOL,
                  expiryDate: f2Expiry,
                  tickSize: 0.1,
                  multiplierVnd: 100_000,
                  source: 'ENTRADE_MASTER',
                  version: 'pslistmap-v1',
                }
              : calResult.f2;

            const isExpiryDay = f1.expiryDate === vnDate;
            const prevDayIso = new Date(Date.parse(`${f1.expiryDate}T00:00:00Z`) - 86_400_000)
              .toISOString()
              .slice(0, 10);
            return {
              f1,
              f2,
              isExpiryDay,
              isPreExpiryDay: vnDate === prevDayIso,
              resolvedFromExchangeMap: true,
            };
          }
        }
      }
    } finally {
      clearTimeout(timer);
    }
  } catch {
    // Fallback cleanly to deterministic calendar rule
  }

  const prevDayIso = new Date(Date.parse(`${calResult.f1.expiryDate}T00:00:00Z`) - 86_400_000)
    .toISOString()
    .slice(0, 10);
  return {
    f1: calResult.f1,
    f2: calResult.f2,
    isExpiryDay: calResult.isExpiryDay,
    isPreExpiryDay: vnDate === prevDayIso,
    resolvedFromExchangeMap: false,
  };
}
