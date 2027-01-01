// Reads what the import planner needs from the database, and gives every CSV
// fund its scheme code. Read-only. Shared by the Coin confirm route and
// scripts/check-import.ts.
import type { SupabaseClient } from "@supabase/supabase-js";
import type { CsvFund, CsvOrder, LedgerOrder, SavedLot, SavedState } from "@/lib/importPlan";
import { fetchSchemeIsin, sameFundName } from "@/lib/mfapi";
import { isRealSchemeCode } from "@/lib/peers/peerSync";
import type { FundIdentity, SavedFund } from "@/lib/schemeConflicts";

const PAGE_SIZE = 1000;

// The whole saved row, so a failed import can put it back.
export type SavedLotRow = SavedLot & { row: Record<string, unknown> };

async function readAll(client: SupabaseClient, table: string, userId: string): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await client
      .from(table)
      .select("*")
      .eq("user_id", userId)
      .order("id", { ascending: true })
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw new Error(`Failed to read ${table}: ${error.message}`);
    rows.push(...(data ?? []));
    if ((data ?? []).length < PAGE_SIZE) return rows;
  }
}

const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);

function toOrder(r: Record<string, unknown>): LedgerOrder {
  return {
    owner: String(r.owner),
    scheme_code: text(r.scheme_code),
    scheme_name: String(r.scheme_name ?? ""),
    trade_date: String(r.trade_date).slice(0, 10),
    units: Number(r.units),
    amount: Number(r.amount),
    settlement_id: text(r.settlement_id),
    import_id: text(r.import_id),
  };
}

// Throws if anything can't be read in full: a plan made from partial data
// would import purchases twice.
export async function loadSavedState(client: SupabaseClient, userId: string): Promise<SavedState & { lots: SavedLotRow[] }> {
  const [holdings, transactions, sells] = await Promise.all(
    ["mf_holdings", "mf_transactions", "mf_sell_transactions"].map((t) => readAll(client, t, userId))
  );
  return {
    lots: holdings.map((r) => ({
      id: String(r.id),
      owner: String(r.owner),
      scheme_code: String(r.scheme_code),
      scheme_name: String(r.scheme_name),
      units: Number(r.units),
      invested_amount: Number(r.invested_amount),
      as_on_date: String(r.as_on_date).slice(0, 10),
      settlement_id: text(r.settlement_id),
      row: r,
    })),
    ledgerBuys: transactions.filter((r) => r.transaction_type === "BUY").map(toOrder),
    ledgerSells: transactions.filter((r) => r.transaction_type === "SELL").map(toOrder),
    recordedSells: sells.map(toOrder),
  };
}

// A fund's early imports can sit in the ledger under a manual-* placeholder
// although its lots were later given their real code. Read those rows as the
// real fund's, or its purchases look unrecorded. Only when the same owner has
// exactly one real code under that name. Nothing saved is changed.
export function withRealCodes<S extends SavedState>(state: S, funds: FundIdentity[]): S {
  const named = [...state.lots, ...state.ledgerBuys, ...funds].filter((r) => r.scheme_code && isRealSchemeCode(r.scheme_code));
  const heldCodes = new Set(state.lots.map((l) => `${l.owner}|${l.scheme_code}`));
  const fix = (r: LedgerOrder): LedgerOrder => {
    if ((r.scheme_code && isRealSchemeCode(r.scheme_code)) || heldCodes.has(`${r.owner}|${r.scheme_code}`)) return r;
    const codes = new Set(
      named.filter((n) => n.owner === r.owner && sameFundName(n.scheme_name, r.scheme_name)).map((n) => n.scheme_code)
    );
    return codes.size === 1 ? { ...r, scheme_code: Array.from(codes)[0] } : r;
  };
  return {
    ...state,
    ledgerBuys: state.ledgerBuys.map(fix),
    ledgerSells: state.ledgerSells.map(fix),
    recordedSells: state.recordedSells.map(fix),
  };
}

// A fund the parser couldn't resolve arrives with scheme_code null. Minting a
// fresh manual-* code for it on every import defeated the duplicate check, so
// each re-upload re-inserted its lots. Reuse the code already saved for the
// same fund name (either owner) — but only once mfapi.in confirms its ISIN;
// otherwise this owner's existing manual-* code. Mutates the items in place.
export async function resolveMissingSchemeCodes(items: FundIdentity[], saved: SavedFund[], reuseManual: boolean) {
  await Promise.all(
    items
      .filter((i) => !i.scheme_code)
      .map(async (item) => {
        const matches = saved.filter((s) => sameFundName(s.scheme_name, item.scheme_name));
        const realCodes = Array.from(new Set(matches.map((s) => s.scheme_code).filter(isRealSchemeCode)));
        for (const code of item.isin ? realCodes : []) {
          if ((await fetchSchemeIsin(code)) === item.isin) {
            item.scheme_code = code;
            return;
          }
        }
        if (!reuseManual) return;
        item.scheme_code =
          matches.find((s) => s.owner === item.owner && !isRealSchemeCode(s.scheme_code))?.scheme_code ?? null;
      })
  );
}

// Joins each fund's purchases with its sales. A fund with purchases but no
// verified code gets a manual-* placeholder, shared with its sales; sales
// alone can't be placed and keep a null code.
export function toCsvFunds<B extends CsvOrder, S extends CsvOrder>(
  funds: (FundIdentity & { lots: B[] })[],
  sells: (FundIdentity & S)[]
): CsvFund<B, S>[] {
  const out: CsvFund<B, S>[] = funds.map((f) => {
    f.scheme_code ??= `manual-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    return { owner: f.owner, isin: f.isin, scheme_name: f.scheme_name, scheme_code: f.scheme_code, buys: f.lots, sells: [] };
  });
  for (const s of sells) {
    const fund = out.find(
      (f) => f.owner === s.owner && (s.isin && f.isin ? f.isin === s.isin : !!s.scheme_code && f.scheme_code === s.scheme_code)
    );
    if (fund) fund.sells.push(s);
    else out.push({ owner: s.owner, isin: s.isin, scheme_name: s.scheme_name, scheme_code: s.scheme_code, buys: [], sells: [s] });
  }
  return out;
}
