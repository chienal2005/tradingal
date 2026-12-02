/**
 * HNX VN30F session calendar and contract master resolver (Asia/Ho_Chi_Minh, UTC+7).
 * Never hardcodes "VN30F1M" as a live tradable ticker; resolves actual contract codes.
 */

export type SessionPhase =
  | 'PRE_OPEN'
  | 'ATO'
  | 'CONTINUOUS_MORNING'
  | 'LUNCH_BREAK'
  | 'CONTINUOUS_AFTERNOON'
  | 'ATC'
  | 'POST_CLOSE'
  | 'HOLIDAY';

export interface ContractSpec {
  readonly symbol: string;
  readonly expiryDate: string; // YYYY-MM-DD (UTC+7)
  readonly tickSize: number;
  readonly multiplierVnd: number;
  readonly ceilingTicks?: number;
  readonly floorTicks?: number;
  readonly refTicks?: number;
  readonly source: 'CALENDAR_RULE' | 'SSI_MASTER' | 'ENTRADE_MASTER' | 'FIXTURE';
  readonly version: string;
}

export interface CalendarConfig {
  readonly holidays: ReadonlySet<string>; // YYYY-MM-DD in Asia/Ho_Chi_Minh
  readonly overrides?: readonly ContractSpec[];
}

const VN_OFFSET_MS = 7 * 60 * 60 * 1000;

export function toVnDateParts(utcMs: number): {
  year: number;
  month: number;
  day: number;
  dayOfWeek: number; // 0=Sun..6=Sat
  hour: number;
  minute: number;
  second: number;
  dateStr: string;
  minutesOfDay: number;
} {
  const vn = new Date(utcMs + VN_OFFSET_MS);
  const year = vn.getUTCFullYear();
  const month = vn.getUTCMonth() + 1;
  const day = vn.getUTCDate();
  const dayOfWeek = vn.getUTCDay();
  const hour = vn.getUTCHours();
  const minute = vn.getUTCMinutes();
  const second = vn.getUTCSeconds();
  const mm = String(month).padStart(2, '0');
  const dd = String(day).padStart(2, '0');
  return {
    year,
    month,
    day,
    dayOfWeek,
    hour,
    minute,
    second,
    dateStr: `${year}-${mm}-${dd}`,
    minutesOfDay: hour * 60 + minute,
  };
}

/**
 * Determine the HNX derivatives session phase for a UTC timestamp in ms.
 */
export function getSessionPhase(
  utcMs: number,
  calendar: CalendarConfig = { holidays: new Set() },
): SessionPhase {
  const p = toVnDateParts(utcMs);
  if (p.dayOfWeek === 0 || p.dayOfWeek === 6 || calendar.holidays.has(p.dateStr)) {
    return 'HOLIDAY';
  }
  const m = p.minutesOfDay;
  if (m < 8 * 60 + 45) return 'PRE_OPEN';
  if (m < 9 * 60) return 'ATO';
  if (m < 11 * 60 + 30) return 'CONTINUOUS_MORNING';
  if (m < 13 * 60) return 'LUNCH_BREAK';
  if (m < 14 * 60 + 30) return 'CONTINUOUS_AFTERNOON';
  if (m < 14 * 60 + 45) return 'ATC';
  return 'POST_CLOSE';
}

export function isContinuousSession(phase: SessionPhase): boolean {
  return phase === 'CONTINUOUS_MORNING' || phase === 'CONTINUOUS_AFTERNOON';
}

export function isCashEquityContinuous(utcMs: number, calendar?: CalendarConfig): boolean {
  const phase = getSessionPhase(utcMs, calendar);
  if (phase === 'CONTINUOUS_AFTERNOON') return true;
  if (phase !== 'CONTINUOUS_MORNING') return false;
  const p = toVnDateParts(utcMs);
  // HOSE/VN30 cash enters continuous session at 09:15 (futures starts at 09:00).
  return p.minutesOfDay >= 9 * 60 + 15;
}

/**
 * Compute the 3rd Thursday of a given (year, month) in YYYY-MM-DD format.
 */
export function getThirdThursdayDate(year: number, month: number): string {
  const firstDay = new Date(Date.UTC(year, month - 1, 1));
  const firstDow = firstDay.getUTCDay(); // 0=Sun..4=Thu..6=Sat
  const offsetToFirstThu = (4 - firstDow + 7) % 7;
  const thirdThuDay = 1 + offsetToFirstThu + 14;
  const mm = String(month).padStart(2, '0');
  const dd = String(thirdThuDay).padStart(2, '0');
  return `${year}-${mm}-${dd}`;
}

/**
 * Shift (year, month) by delta months.
 */
function addMonths(year: number, month: number, delta: number): { year: number; month: number } {
  const total = year * 12 + (month - 1) + delta;
  const nextYear = Math.floor(total / 12);
  const nextMonth = (total % 12) + 1;
  return { year: nextYear, month: nextMonth };
}

/**
 * Format standard VN30FYYMM contract symbol (e.g., 2026-12 -> VN30F2612).
 * Note: Master data from SSI/Entrade can override if exchange uses KRX format (e.g. 41I1G...).
 */
export function formatStandardVn30fSymbol(year: number, month: number): string {
  const yy = String(year).slice(-2);
  const mm = String(month).padStart(2, '0');
  return `VN30F${yy}${mm}`;
}

/**
 * Resolve active F1 (front-month) and F2 (next-month) contracts as of a UTC timestamp.
 * If master overrides are provided, returns matching active contracts sorted by expiryDate.
 */
export function resolveActiveContracts(
  utcMs: number,
  calendar: CalendarConfig = { holidays: new Set() },
): { f1: ContractSpec; f2: ContractSpec; isExpiryDay: boolean } {
  const p = toVnDateParts(utcMs);

  if (calendar.overrides && calendar.overrides.length >= 2) {
    const active = [...calendar.overrides]
      .filter((c) => c.expiryDate >= p.dateStr)
      .sort((a, b) => a.expiryDate.localeCompare(b.expiryDate));
    if (active.length >= 2) {
      return {
        f1: active[0],
        f2: active[1],
        isExpiryDay: active[0].expiryDate === p.dateStr,
      };
    }
  }

  // Standard rule: current month if dateStr <= 3rd Thursday (adjusted if holiday before expiry).
  let f1Month = { year: p.year, month: p.month };
  let f1Expiry = getThirdThursdayDate(f1Month.year, f1Month.month);

  // Move back if 3rd Thursday is a declared holiday (HNX rule: preceding trading day).
  f1Expiry = adjustExpiryForHolidays(f1Expiry, calendar.holidays);

  if (p.dateStr > f1Expiry) {
    f1Month = addMonths(p.year, p.month, 1);
    f1Expiry = adjustExpiryForHolidays(
      getThirdThursdayDate(f1Month.year, f1Month.month),
      calendar.holidays,
    );
  }

  const f2Month = addMonths(f1Month.year, f1Month.month, 1);
  const f2Expiry = adjustExpiryForHolidays(
    getThirdThursdayDate(f2Month.year, f2Month.month),
    calendar.holidays,
  );

  return {
    f1: {
      symbol: formatStandardVn30fSymbol(f1Month.year, f1Month.month),
      expiryDate: f1Expiry,
      tickSize: 0.1,
      multiplierVnd: 100_000,
      source: 'CALENDAR_RULE',
      version: 'vn30f-calendar-v1',
    },
    f2: {
      symbol: formatStandardVn30fSymbol(f2Month.year, f2Month.month),
      expiryDate: f2Expiry,
      tickSize: 0.1,
      multiplierVnd: 100_000,
      source: 'CALENDAR_RULE',
      version: 'vn30f-calendar-v1',
    },
    isExpiryDay: f1Expiry === p.dateStr,
  };
}

function adjustExpiryForHolidays(dateStr: string, holidays: ReadonlySet<string>): string {
  let ms = Date.parse(`${dateStr}T00:00:00Z`);
  for (let i = 0; i < 10; i++) {
    const d = new Date(ms);
    const dow = d.getUTCDay();
    const s = d.toISOString().slice(0, 10);
    if (dow !== 0 && dow !== 6 && !holidays.has(s)) {
      return s;
    }
    ms -= 24 * 60 * 60 * 1000;
  }
  return dateStr;
}
