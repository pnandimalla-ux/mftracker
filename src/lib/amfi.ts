// AMFI's daily NAV file: the authoritative ISIN -> scheme code list, and the
// source of each scheme's latest NAV.
import type { NavPoint } from "@/lib/nav/navMerge";

// Redirects to portal.amfiindia.com.
const AMFI_NAV_URL = "https://www.amfiindia.com/spages/NAVAll.txt";
// Served only from the portal host (www returns 404).
const AMFI_HISTORY_URL = "https://portal.amfiindia.com/DownloadNAVHistoryReport_Po.aspx";
const AMFI_TIMEOUT_MS = 10000;
const CACHE_TTL_MS = 10 * 60 * 1000;

export interface AmfiScheme {
  scheme_code: string;
  scheme_name: string;
}

export interface AmfiData {
  byIsin: Map<string, AmfiScheme>;
  // Schemes with a valid NAV, by scheme code.
  navByCode: Map<string, NavPoint & { scheme_name: string }>;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

// "31-Dec-2026" -> "2026-12-31", as text so no timezone can shift the day.
export function parseAmfiDate(raw: string): string | null {
  const m = raw.trim().match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/);
  const month = m ? MONTHS.indexOf(m[2].toLowerCase()) + 1 : 0;
  if (!m || month === 0 || Number(m[1]) < 1 || Number(m[1]) > 31) return null;
  return `${m[3]}-${String(month).padStart(2, "0")}-${m[1].padStart(2, "0")}`;
}

// Null for "N.A.", zero and anything else that isn't a usable NAV.
function parseNavPoint(rawNav: string, rawDate: string): NavPoint | null {
  const nav = Number(rawNav.trim() || NaN);
  const date = parseAmfiDate(rawDate);
  return Number.isFinite(nav) && nav > 0 && date ? { nav, date } : null;
}

// Rows are semicolon-separated: code; ISIN growth/payout; ISIN reinvestment;
// name; [plan; option;] NAV; date. AMFI added plan and option as their own
// columns; older files have them inside the name. Headings, category and AMC
// lines don't start with a numeric code. An ISIN listed under two different
// codes (a few old closed-end funds) is left out: neither can be trusted.
export function parseAmfiNav(text: string): AmfiData {
  const map: AmfiData["byIsin"] = new Map();
  const navByCode: AmfiData["navByCode"] = new Map();
  const ambiguous = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const f = line.split(";").map((v) => v.trim());
    if (f.length < 6 || !/^\d+$/.test(f[0])) continue;
    const scheme: AmfiScheme = {
      scheme_code: f[0],
      scheme_name: f.slice(3, -2).filter((v) => v && v !== "-").join(" - "),
    };
    const point = parseNavPoint(f[f.length - 2], f[f.length - 1]);
    if (point) navByCode.set(scheme.scheme_code, { ...point, scheme_name: scheme.scheme_name });
    for (const isin of [f[1].toUpperCase(), f[2].toUpperCase()]) {
      if (!/^INF[A-Z0-9]{9}$/.test(isin)) continue;
      const existing = map.get(isin);
      if (existing && existing.scheme_code !== scheme.scheme_code) ambiguous.add(isin);
      else map.set(isin, scheme);
    }
  }
  ambiguous.forEach((isin) => map.delete(isin));
  return { byIsin: map, navByCode };
}

// AMFI's history download. Its columns are in a different order from
// NAVAll.txt (code; name; plan; option; ISIN; ISIN; NAV; date), so NAV and
// date are found by heading. Null if the headings aren't there.
export function parseAmfiHistory(text: string, codes: Set<string>): Map<string, NavPoint[]> | null {
  const points = new Map<string, NavPoint[]>();
  let navCol = -1;
  let dateCol = -1;
  for (const line of text.split(/\r?\n/)) {
    const f = line.split(";").map((v) => v.trim());
    if (f[0].toLowerCase() === "scheme code") {
      navCol = f.findIndex((h) => /^net asset value$/i.test(h));
      dateCol = f.findIndex((h) => /^date$/i.test(h));
      continue;
    }
    if (navCol < 0 || dateCol < 0 || !codes.has(f[0])) continue;
    const point = parseNavPoint(f[navCol] ?? "", f[dateCol] ?? "");
    if (point) points.set(f[0], [...(points.get(f[0]) ?? []), point]);
  }
  return navCol < 0 || dateCol < 0 ? null : points;
}

let cached: { at: number; data: Promise<AmfiData | null> } | null = null;

export function clearAmfiCache() {
  cached = null;
}

// Today's file, or null when AMFI can't be reached. A multi-file import
// parses each file in its own request, so the result is shared for a few
// minutes; a failure isn't kept.
export function fetchAmfi(): Promise<AmfiData | null> {
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.data;
  const entry = { at: Date.now(), data: download() };
  cached = entry;
  entry.data.then((data) => {
    if (!data && cached === entry) cached = null;
  });
  return entry.data;
}

// NAVs for `codes` from `from` to `to` (ISO dates), or null if unavailable.
export async function fetchAmfiHistory(
  from: string,
  to: string,
  codes: Set<string>,
  timeoutMs: number
): Promise<Map<string, NavPoint[]> | null> {
  const format = (iso: string) => {
    const [y, m, d] = iso.split("-");
    const month = MONTHS[Number(m) - 1];
    return `${d}-${month[0].toUpperCase()}${month.slice(1)}-${y}`;
  };
  try {
    const res = await fetch(`${AMFI_HISTORY_URL}?frmdt=${format(from)}&todt=${format(to)}`, {
      cache: "no-store",
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const points = parseAmfiHistory(await res.text(), codes);
    if (!points) throw new Error("unexpected format");
    return points;
  } catch (err) {
    console.error("AMFI NAV history unavailable:", err instanceof Error ? err.message : err);
    return null;
  }
}

async function download(): Promise<AmfiData | null> {
  try {
    // The signal covers reading the body too, not just the headers.
    const res = await fetch(AMFI_NAV_URL, {
      cache: "no-store",
      redirect: "follow",
      signal: AbortSignal.timeout(AMFI_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = parseAmfiNav(await res.text());
    if (data.byIsin.size === 0) throw new Error("no schemes in the response");
    return data;
  } catch (err) {
    console.error("AMFI NAV file unavailable:", err instanceof Error ? err.message : err);
    return null;
  }
}
