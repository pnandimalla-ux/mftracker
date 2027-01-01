// AMFI's daily NAV file is the authoritative ISIN -> scheme code list.
const AMFI_NAV_URL = "https://www.amfiindia.com/spages/NAVAll.txt";
const AMFI_TIMEOUT_MS = 10000;
const CACHE_TTL_MS = 10 * 60 * 1000;

export interface AmfiScheme {
  scheme_code: string;
  scheme_name: string;
}

export type AmfiIsinMap = Map<string, AmfiScheme>;

// Rows are semicolon-separated: code; ISIN growth/payout; ISIN reinvestment;
// name; [plan; option;] NAV; date. AMFI added plan and option as their own
// columns; older files have them inside the name. Headings, category and AMC
// lines don't start with a numeric code. An ISIN listed under two different
// codes (a few old closed-end funds) is left out: neither can be trusted.
export function parseAmfiNav(text: string): AmfiIsinMap {
  const map: AmfiIsinMap = new Map();
  const ambiguous = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const f = line.split(";").map((v) => v.trim());
    if (f.length < 6 || !/^\d+$/.test(f[0])) continue;
    const scheme: AmfiScheme = {
      scheme_code: f[0],
      scheme_name: f.slice(3, -2).filter((v) => v && v !== "-").join(" - "),
    };
    for (const isin of [f[1].toUpperCase(), f[2].toUpperCase()]) {
      if (!/^INF[A-Z0-9]{9}$/.test(isin)) continue;
      const existing = map.get(isin);
      if (existing && existing.scheme_code !== scheme.scheme_code) ambiguous.add(isin);
      else map.set(isin, scheme);
    }
  }
  ambiguous.forEach((isin) => map.delete(isin));
  return map;
}

let cached: { at: number; map: Promise<AmfiIsinMap | null> } | null = null;

export function clearAmfiCache() {
  cached = null;
}

// The ISIN map, or null when AMFI can't be reached. A multi-file import
// parses each file in its own request, so the result is shared for a few
// minutes; a failure isn't kept.
export function fetchAmfiIsinMap(): Promise<AmfiIsinMap | null> {
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.map;
  const entry = { at: Date.now(), map: download() };
  cached = entry;
  entry.map.then((map) => {
    if (!map && cached === entry) cached = null;
  });
  return entry.map;
}

async function download(): Promise<AmfiIsinMap | null> {
  try {
    // The signal covers reading the body too, not just the headers.
    const res = await fetch(AMFI_NAV_URL, {
      cache: "no-store",
      redirect: "follow",
      signal: AbortSignal.timeout(AMFI_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const map = parseAmfiNav(await res.text());
    if (map.size === 0) throw new Error("no schemes in the response");
    return map;
  } catch (err) {
    console.error("AMFI NAV file unavailable:", err instanceof Error ? err.message : err);
    return null;
  }
}
