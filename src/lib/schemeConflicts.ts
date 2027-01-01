// Finds imported funds the same owner already holds under another scheme
// code. Importing one would split the holding and could value it on the
// wrong NAV, so the fund is blocked until the saved records are corrected.
import { sameFundName } from "@/lib/mfapi";
import { isRealSchemeCode } from "@/lib/peers/peerSync";

export interface FundIdentity {
  isin: string;
  owner: string;
  scheme_name: string;
  scheme_code: string | null;
}

export interface SavedFund {
  owner: string;
  scheme_name: string;
  scheme_code: string;
}

export interface SchemeConflict extends FundIdentity {
  saved_codes: string[];
}

const isReal = (code: string | null) => !!code && isRealSchemeCode(code);

// A fund with no verified code conflicts with any real saved code: it can't
// be shown to be the same scheme. A verified one also conflicts with a saved
// manual-* placeholder, whose lots would otherwise be imported twice.
export function findSchemeConflicts(items: FundIdentity[], saved: SavedFund[]): SchemeConflict[] {
  const conflicts = new Map<string, SchemeConflict>();
  for (const item of items) {
    const savedCodes = saved
      .filter(
        (s) =>
          s.owner === item.owner &&
          s.scheme_code !== item.scheme_code &&
          (isReal(s.scheme_code) || isReal(item.scheme_code)) &&
          sameFundName(s.scheme_name, item.scheme_name)
      )
      .map((s) => s.scheme_code);
    if (savedCodes.length === 0) continue;
    conflicts.set(`${item.owner}|${item.isin}|${item.scheme_code}`, {
      isin: item.isin,
      owner: item.owner,
      scheme_name: item.scheme_name,
      scheme_code: item.scheme_code,
      saved_codes: Array.from(new Set(savedCodes)).sort(),
    });
  }
  return Array.from(conflicts.values());
}
