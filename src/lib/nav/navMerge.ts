// Pure NAV date / history rules, shared by the sync, the cache writer and the
// dashboard. All dates are ISO yyyy-mm-dd unless noted, compared as text.

// A NAV older than this many days is reported as stale.
export const NAV_STALE_DAYS = 4;
// How far back missing days are filled in from AMFI.
export const BACKFILL_MAX_DAYS = 31;

const DAY_MS = 86400000;

// As stored in mf_nav_cache.nav_history (mfapi.in's format), newest first.
export interface HistoryEntry {
  date: string; // DD-MM-YYYY
  nav: string;
}

export interface NavPoint {
  date: string;
  nav: number;
}

// Today in India, whatever the server's or browser's timezone.
export function todayIst(now: Date = new Date()): string {
  return new Date(now.getTime() + 5.5 * 3600000).toISOString().slice(0, 10);
}

export function addDays(iso: string, days: number): string {
  return new Date(Date.parse(`${iso}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

export function isNavStale(navDate: string | null, today: string = todayIst()): boolean {
  return !navDate || navDate.slice(0, 10) < addDays(today, -NAV_STALE_DAYS);
}

export function historyDateToIso(date: string): string {
  const [dd, mm, yyyy] = date.split("-");
  return `${yyyy}-${mm}-${dd}`;
}

export function toHistoryEntry(p: NavPoint): HistoryEntry {
  const [yyyy, mm, dd] = p.date.split("-");
  return { date: `${dd}-${mm}-${yyyy}`, nav: p.nav.toFixed(5) };
}

// Every date in either list, newest first. For a date in both, the incoming
// value is used unless it isn't a valid NAV.
export function mergeHistory(stored: HistoryEntry[], incoming: HistoryEntry[]): HistoryEntry[] {
  const byDate = new Map(stored.map((e) => [historyDateToIso(e.date), e]));
  for (const e of incoming) {
    const date = historyDateToIso(e.date);
    if (Number(e.nav) > 0 || !byDate.has(date)) byDate.set(date, e);
  }
  return Array.from(byDate.entries())
    .sort(([a], [b]) => (a < b ? 1 : a > b ? -1 : 0))
    .map(([, e]) => e);
}

function weekdaysBetween(from: string, to: string): number {
  let count = 0;
  for (let d = addDays(from, 1); d < to; d = addDays(d, 1)) {
    const dow = new Date(`${d}T00:00:00Z`).getUTCDay();
    if (dow !== 0 && dow !== 6) count++;
  }
  return count;
}

// First day to fill in so `history` runs up to `latest`, or null when nothing
// is missing. Besides the days since the last stored date, this finds older
// gaps of 2+ weekdays, left when an earlier backfill failed (a single missing
// weekday there is almost always a market holiday).
export function backfillStart(history: HistoryEntry[], latest: string, today: string = todayIst()): string | null {
  if (history.length === 0) return null;
  const earliest = addDays(today, -BACKFILL_MAX_DAYS);
  const dates = history.map((e) => historyDateToIso(e.date)).sort();
  const last = dates[dates.length - 1];
  const recent = dates.filter((d, i) => d >= earliest || (dates[i + 1] ?? latest) >= earliest);
  for (let i = 1; i < recent.length; i++) {
    if (weekdaysBetween(recent[i - 1], recent[i]) >= 2) {
      const from = addDays(recent[i - 1], 1);
      return from > earliest ? from : earliest;
    }
  }
  if (latest <= last || weekdaysBetween(last, latest) === 0) return null;
  const from = addDays(last, 1);
  return from > earliest ? from : earliest;
}
