// Why an import can't be deleted. Deleting one removes its lots and its ledger
// rows by cascade, so it must not hold either side of a recorded sale:
//   - the sale itself: its record would go, but the units wouldn't come back
//   - a purchase sold later, whichever import the sale came from: the sale
//     would stay on record without its purchase
// Used by the delete route and the Import page.
import type { SupabaseClient } from "@supabase/supabase-js";
import { loadSavedState, withRealCodes, type SavedLotRow } from "@/lib/importData";
import { fundKey, type LedgerOrder } from "@/lib/importPlan";

export const HAS_SALES_MESSAGE =
  "This import includes sales. Deleting it would remove the sale record without restoring the units.";
export const LATER_SOLD_MESSAGE =
  "This import includes purchases that were later sold. Deleting it would leave the sale on record without its purchase.";

export interface LockSale {
  scheme_name: string;
  trade_date: string;
  units: number;
  amount: number;
}

export interface ImportLock {
  message: string;
  sales: LockSale[]; // recorded by this import
  // Bought in this import and followed by a sale of the same owner's fund.
  // Only filled when the import has no sales of its own.
  purchases: { scheme_name: string; trade_date: string; units: number; sales: LockSale[] }[];
}

const toSale = (s: LedgerOrder): LockSale => ({
  scheme_name: s.scheme_name,
  trade_date: s.trade_date,
  units: s.units,
  amount: s.amount,
});

// The user's locked imports, by import id. Throws if any table can't be read
// in full, so a failed check never looks like "not locked".
export async function loadImportLocks(client: SupabaseClient, userId: string): Promise<Record<string, ImportLock>> {
  const saved = withRealCodes(await loadSavedState(client, userId), []);

  // A sale is recorded in two tables. One found in either counts, once.
  const saleKey = (s: LedgerOrder) =>
    [s.import_id ?? "", s.owner, s.scheme_code, s.trade_date, s.units.toFixed(4), s.settlement_id ?? ""].join("|");
  const recorded = new Set(saved.recordedSells.map(saleKey));
  const sales = [...saved.recordedSells, ...saved.ledgerSells.filter((s) => !recorded.has(saleKey(s)))].sort((a, b) =>
    a.trade_date.localeCompare(b.trade_date)
  );

  const locks: Record<string, ImportLock> = {};
  for (const s of sales) {
    if (!s.import_id) continue;
    (locks[s.import_id] ??= { message: HAS_SALES_MESSAGE, sales: [], purchases: [] }).sales.push(toSale(s));
  }

  // The ledger still has lots that were sold in full. Current lots are added
  // for any purchase the ledger lacks, or that Replace moved to this import.
  const buyKey = (b: LedgerOrder) => [b.import_id, fundKey(b.owner, b.scheme_code), b.trade_date].join("|");
  const inLedger = new Set(saved.ledgerBuys.map(buyKey));
  const lots: SavedLotRow[] = saved.lots;
  const held = lots.map(
    (l): LedgerOrder => ({
      owner: l.owner,
      scheme_code: l.scheme_code,
      scheme_name: l.scheme_name,
      trade_date: l.as_on_date,
      units: l.units,
      amount: l.invested_amount,
      settlement_id: l.settlement_id,
      import_id: (l.row.import_id as string | null) ?? null,
    })
  );
  for (const b of [...saved.ledgerBuys, ...held.filter((h) => !inLedger.has(buyKey(h)))]) {
    if (!b.import_id || locks[b.import_id]?.sales.length) continue;
    const later = sales.filter(
      (s) => fundKey(s.owner, s.scheme_code) === fundKey(b.owner, b.scheme_code) && s.trade_date >= b.trade_date
    );
    if (later.length === 0) continue;
    (locks[b.import_id] ??= { message: LATER_SOLD_MESSAGE, sales: [], purchases: [] }).purchases.push({
      scheme_name: b.scheme_name,
      trade_date: b.trade_date,
      units: b.units,
      sales: later.map(toSale),
    });
  }
  return locks;
}
