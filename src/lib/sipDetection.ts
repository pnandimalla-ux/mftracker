// SIP schedule detection from imported Coin lots. Shared by the import
// wizard (ImportClient) and scripts/check-sip-detection.ts.
import type { Owner, SIPFrequency } from "@/types/mf";

export interface SipDetectionLot {
  trade_date: string; // ISO yyyy-mm-dd
  amount: number;
  lot_type: string;
  // A SIP instalment that was due but REJECTED / CANCELLED: it shows the
  // schedule's day and cadence, but its amount never becomes the schedule's.
  evidence_only?: boolean;
  // Where the order was placed (Coin tag). A fund's web and app SIPs are
  // separate schedules, so each source is detected on its own.
  sip_source?: string;
}

export interface SipDetectionFund {
  key: string;
  isin?: string;
  scheme_name: string;
  scheme_code: string | null;
  owner: Owner;
  category: string;
  lots: SipDetectionLot[];
}

export interface DetectedSip {
  key: string;
  scheme_name: string;
  scheme_code: string | null;
  owner: Owner;
  amount: number;
  sip_date: number;
  category: string;
  frequency: SIPFrequency;
  start_date: string;
}

// A SIP for the 1st can execute up to a few days late (holidays/weekends),
// or on the 31st of the previous month.
export const SIP_DAY_TOLERANCE = 3;

// Circular day-of-month distance: the 31st and the 1st are 1 apart.
export function dayDistance(a: number, b: number): number {
  const d = Math.abs(a - b);
  return Math.min(d, 31 - d);
}

// Start date for a new monthly schedule: the earliest of the fund's saved SIP
// lots that fall on this schedule's day, when that's before `startDate`.
export function earliestSipStart(sipDate: number, startDate: string, savedLotDates: string[]): string {
  return savedLotDates
    .filter((d) => dayDistance(Number(d.split("-")[2]), sipDate) <= SIP_DAY_TOLERANCE)
    .reduce((min, d) => (d < min ? d : min), startDate);
}

// Parses a "yyyy-mm-dd" string as a local date — never `new Date(iso)`,
// which parses date-only strings as UTC midnight and causes off-by-one
// day errors under IST (UTC+5:30).
export function parseLocalDate(iso: string): Date {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, m - 1, d);
}

export function medianGapDays(datesAsc: string[]): number {
  const gaps: number[] = [];
  for (let i = 1; i < datesAsc.length; i++) {
    const prev = parseLocalDate(datesAsc[i - 1]);
    const curr = parseLocalDate(datesAsc[i]);
    gaps.push(Math.round((curr.getTime() - prev.getTime()) / (24 * 60 * 60 * 1000)));
  }
  if (gaps.length === 0) return 0;
  const sorted = [...gaps].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function dayOf(iso: string): number {
  return Number(iso.split("-")[2]);
}

// Most frequent day-of-month in a cluster; ties go to the earliest lot's day.
function modeDay(clusterAsc: SipDetectionLot[]): number {
  const counts = new Map<number, number>();
  for (const l of clusterAsc) counts.set(dayOf(l.trade_date), (counts.get(dayOf(l.trade_date)) ?? 0) + 1);
  let best = dayOf(clusterAsc[0].trade_date);
  let bestCount = counts.get(best) ?? 0;
  for (const l of clusterAsc) {
    const d = dayOf(l.trade_date);
    const c = counts.get(d) ?? 0;
    if (c > bestCount) {
      best = d;
      bestCount = c;
    }
  }
  return best;
}

// Groups lots (date-ascending) by day-of-month: a lot joins a cluster when
// it is within SIP_DAY_TOLERANCE (circular) of any lot already in it. A lot
// that bridges two clusters merges them.
function clusterByDay(sortedAsc: SipDetectionLot[]): SipDetectionLot[][] {
  let clusters: SipDetectionLot[][] = [];
  for (const lot of sortedAsc) {
    const day = dayOf(lot.trade_date);
    const matching = clusters.filter((c) =>
      c.some((l) => dayDistance(dayOf(l.trade_date), day) <= SIP_DAY_TOLERANCE)
    );
    if (matching.length === 0) {
      clusters.push([lot]);
      continue;
    }
    const merged = matching.flat().concat(lot);
    merged.sort((a, b) => a.trade_date.localeCompare(b.trade_date));
    clusters = clusters.filter((c) => !matching.includes(c));
    clusters.push(merged);
  }
  // Stable output order: by each cluster's earliest lot.
  return clusters.sort((a, b) => a[0].trade_date.localeCompare(b[0].trade_date));
}

// A monthly SIP only ever shifts by a few days (holidays). If a cluster has
// lots further than the tolerance from its own typical day, the dates are
// drifting through the month — the signature of a weekly / bi-weekly SIP
// whose short history happened to chain into fewer than 3 clusters.
function clusterDrifts(clusterAsc: SipDetectionLot[]): boolean {
  const mode = modeDay(clusterAsc);
  return clusterAsc.some((l) => dayDistance(dayOf(l.trade_date), mode) > SIP_DAY_TOLERANCE);
}

// Detects SIP schedules from each fund's SIP-tagged lots. A fund can have
// several monthly SIPs on different dates (e.g. the 1st and the 16th) — each
// day-of-month cluster becomes its own schedule. Only a genuinely sub-monthly
// cadence (lots spread across the month, median gap <= 20 days) collapses
// into a single weekly / bi-weekly schedule. Lots are first split by
// sip_source, so a web SIP and an app SIP never add up to a false weekly or
// bi-weekly cadence; lots with no source form one group.
export function detectActiveSips(funds: SipDetectionFund[]): DetectedSip[] {
  const results: DetectedSip[] = [];
  for (const fund of funds) {
    const bySource = new Map<string, SipDetectionLot[]>();
    for (const l of fund.lots) {
      const d = dayOf(l.trade_date);
      if (l.lot_type !== "sip" || !Number.isInteger(d) || d < 1 || d > 31) continue;
      const source = l.sip_source ?? "";
      bySource.set(source, [...(bySource.get(source) ?? []), l]);
    }
    // Rejected / cancelled instalments alone never make a schedule.
    const sources = Array.from(bySource.entries()).filter(([, lots]) => lots.some((l) => !l.evidence_only));
    for (const [source, lots] of sources) {
      const key = sources.length === 1 ? fund.key : `${fund.key}::${source || "unknown"}`;
      results.push(...detectSourceSips(fund, key, lots));
    }
  }
  return results;
}

function detectSourceSips(fund: SipDetectionFund, key: string, lots: SipDetectionLot[]): DetectedSip[] {
  const results: DetectedSip[] = [];
  const sorted = [...lots].sort((a, b) => a.trade_date.localeCompare(b.trade_date));
  const lastReal = (lots: SipDetectionLot[]) => [...lots].reverse().find((l) => !l.evidence_only);

  const base = {
    scheme_name: fund.scheme_name,
    scheme_code: fund.scheme_code,
    owner: fund.owner,
    category: fund.category,
  };

  const clusters = clusterByDay(sorted);
  const overallGap = sorted.length >= 2 ? medianGapDays(sorted.map((l) => l.trade_date)) : Infinity;
  const subMonthly =
    overallGap <= 20 &&
    (clusters.length >= 3 || (sorted.length >= 4 && clusters.some(clusterDrifts)));

  if (subMonthly) {
    const mostRecent = sorted[sorted.length - 1];
    results.push({
      ...base,
      key,
      amount: (lastReal(sorted) ?? mostRecent).amount,
      sip_date: dayOf(mostRecent.trade_date),
      frequency: overallGap <= 10 ? "weekly" : "bi-weekly",
      start_date: sorted[0].trade_date,
    });
    return results;
  }

  for (const cluster of clusters) {
    const realLot = lastReal(cluster);
    if (!realLot) continue;
    const day = modeDay(cluster);
    let frequency: SIPFrequency = "monthly";
    if (cluster.length >= 2 && medianGapDays(cluster.map((l) => l.trade_date)) > 50) {
      frequency = "quarterly";
    }
    results.push({
      ...base,
      key: clusters.length === 1 ? key : `${key}::day${day}`,
      amount: realLot.amount,
      sip_date: day,
      frequency,
      start_date: cluster[0].trade_date,
    });
  }
  return results;
}

// A not-yet-settled SIP order (Coin PROCESSING row) — counts as SIP evidence
// for detection exactly like a completed SIP lot.
export interface PendingSipInput {
  isin: string;
  scheme_name: string;
  scheme_code: string | null;
  owner: Owner;
  category: string;
  amount: number;
  trade_date: string;
  lot_type: string;
  sip_source?: string;
}

// Folds pending SIP orders into the funds' lots (matched by isin + owner).
// A pending SIP whose fund has no entry gets its own detection fund, so a
// fund whose only SIP evidence is pending still yields a candidate.
export function withPendingSips(funds: SipDetectionFund[], pending: PendingSipInput[]): SipDetectionFund[] {
  const out = funds.map((f) => ({ ...f, lots: [...f.lots] }));
  for (const p of pending) {
    if (p.lot_type !== "sip") continue;
    const lot: SipDetectionLot = {
      trade_date: p.trade_date,
      amount: p.amount,
      lot_type: "sip",
      sip_source: p.sip_source,
    };
    const fund = out.find((f) => f.owner === p.owner && !!f.isin && f.isin === p.isin);
    if (fund) {
      fund.lots.push(lot);
      continue;
    }
    out.push({
      key: `pending-${p.isin}-${p.owner}`,
      isin: p.isin,
      scheme_name: p.scheme_name,
      scheme_code: p.scheme_code,
      owner: p.owner,
      category: p.category,
      lots: [lot],
    });
  }
  return out;
}

// A SIP order that Coin REJECTED / CANCELLED (or that FAILED).
export interface CancelledSipInput {
  isin: string;
  owner: Owner;
  amount: number;
  trade_date: string;
  lot_type: string;
  sip_source?: string;
}

// Adds rejected / cancelled SIP instalments to their fund's lots as
// evidence-only dates, so one failed month doesn't turn a monthly SIP into
// a 61-day "quarterly" gap. Only funds that already have SIP lots are
// touched — a rejection alone never creates a candidate.
export function withCancelledSips(funds: SipDetectionFund[], cancelled: CancelledSipInput[]): SipDetectionFund[] {
  const out = funds.map((f) => ({ ...f, lots: [...f.lots] }));
  for (const c of cancelled) {
    if (c.lot_type !== "sip") continue;
    const fund = out.find((f) => f.owner === c.owner && !!f.isin && f.isin === c.isin);
    if (!fund) continue;
    fund.lots.push({
      trade_date: c.trade_date,
      amount: c.amount,
      lot_type: "sip",
      evidence_only: true,
      sip_source: c.sip_source,
    });
  }
  return out;
}
