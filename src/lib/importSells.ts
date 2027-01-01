// Sales recorded by an import. Deleting that import would delete the sale
// record by cascade, but not give the units back to the lots it reduced, so
// such an import can't be deleted. Used by the delete route and Import page.
import type { SupabaseClient } from "@supabase/supabase-js";

export const IMPORT_HAS_SALES_MESSAGE =
  "This import includes sales. Deleting it would remove the sale record without restoring the units.";

export interface ImportSell {
  scheme_name: string;
  trade_date: string;
  units: number;
  amount: number;
}

// Sales by import id, for one import or all of the user's. A sale is recorded
// in two tables; one found in either counts, once. Throws if either can't be
// read, so a failed check never looks like "no sales".
export async function loadImportSells(
  client: SupabaseClient,
  userId: string,
  importId?: string
): Promise<Record<string, ImportSell[]>> {
  const read = async (table: "mf_sell_transactions" | "mf_transactions") => {
    let query = client
      .from(table)
      .select("import_id, owner, scheme_code, scheme_name, trade_date, units, amount, settlement_id")
      .eq("user_id", userId);
    if (table === "mf_transactions") query = query.eq("transaction_type", "SELL");
    query = importId ? query.eq("import_id", importId) : query.not("import_id", "is", null);
    const { data, error } = await query.order("trade_date", { ascending: true });
    if (error) throw new Error(`Failed to read sales from ${table}: ${error.message}`);
    return data ?? [];
  };
  const [recorded, ledger] = await Promise.all([read("mf_sell_transactions"), read("mf_transactions")]);

  const key = (r: (typeof recorded)[number]) =>
    [r.import_id, r.owner, r.scheme_code, String(r.trade_date).slice(0, 10), Number(r.units).toFixed(4), r.settlement_id ?? ""].join("|");
  const seen = new Set(recorded.map(key));
  const byImport: Record<string, ImportSell[]> = {};
  for (const r of [...recorded, ...ledger.filter((l) => !seen.has(key(l)))]) {
    (byImport[r.import_id as string] ??= []).push({
      scheme_name: r.scheme_name as string,
      trade_date: String(r.trade_date).slice(0, 10),
      units: Number(r.units),
      amount: Number(r.amount),
    });
  }
  return byImport;
}
