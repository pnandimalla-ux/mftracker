// Scheme code for each ISIN. A code is only ever returned after its ISIN has
// been checked — a fund name alone is never enough.
import { fetchAmfiIsinMap } from "@/lib/amfi";
import { fetchSchemeIsin, searchDirectGrowthScheme } from "@/lib/mfapi";
import { KNOWN_ISIN_MAP } from "@/lib/peers/isinMapping";

export interface SchemeResolution {
  scheme_code: string | null;
  source: "known" | "amfi" | "mfapi" | null;
  // Why there's no code. Set only when scheme_code is null.
  reason?: string;
}

// Keeps a slow mfapi.in inside the import route's 60s limit.
const NAME_SEARCH_DEADLINE_MS = 25000;

export async function resolveSchemeCodes(
  nameByIsin: Map<string, string>
): Promise<Map<string, SchemeResolution>> {
  const out = new Map<string, SchemeResolution>();
  const unknown: [string, string][] = [];
  nameByIsin.forEach((name, isin) => {
    const known = KNOWN_ISIN_MAP[isin];
    if (known) out.set(isin, { scheme_code: known.scheme_code, source: "known" });
    else unknown.push([isin, name]);
  });
  if (unknown.length === 0) return out;

  const amfi = await fetchAmfiIsinMap();
  await Promise.all(
    unknown.map(async ([isin, name]) => {
      const scheme = amfi?.get(isin);
      if (scheme) {
        out.set(isin, { scheme_code: scheme.scheme_code, source: "amfi" });
        return;
      }
      const why = amfi ? "AMFI doesn't list this ISIN" : "AMFI's fund list is unavailable";
      const unresolved = (detail: string): SchemeResolution => ({
        scheme_code: null,
        source: null,
        reason: `${why}, and ${detail}`,
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<SchemeResolution>((resolve) => {
        timer = setTimeout(() => resolve(unresolved("the mfapi.in search took too long")), NAME_SEARCH_DEADLINE_MS);
      });
      const search = async (): Promise<SchemeResolution> => {
        const match = await searchDirectGrowthScheme(name, { strict: true });
        if (!match) return unresolved("mfapi.in has no close name match");
        if ((await fetchSchemeIsin(match.scheme_code)) !== isin) {
          return unresolved(`the closest mfapi.in match (${match.scheme_code}) couldn't be confirmed by ISIN`);
        }
        return { scheme_code: match.scheme_code, source: "mfapi" };
      };
      out.set(isin, await Promise.race([search(), timeout]));
      clearTimeout(timer);
    })
  );
  return out;
}
