// Read-only: shows what importing a Coin CSV with "Add new lots" would change,
// using the same planner as the app. Writes nothing.
//
//   npm run check:import -- "C:\path\to\orders.csv"
import { config } from "dotenv";
import { readFileSync } from "node:fs";
import path from "node:path";

config({ path: path.resolve(process.cwd(), ".env.local"), quiet: true });

async function main() {
  const file = process.argv[2];
  if (!file) {
    console.error("Usage: npm run check:import -- <csv path>");
    process.exit(1);
  }

  // Imported after dotenv so the database client sees the env vars.
  const { parseCoinCsv } = await import("@/lib/parsers/coinCsvParser");
  const { loadSavedState, resolveMissingSchemeCodes, toCsvFunds, withRealCodes } = await import("@/lib/importData");
  const { planHasChanges, planImport } = await import("@/lib/importPlan");
  const { findSchemeConflicts } = await import("@/lib/schemeConflicts");
  const { createServiceRoleClient } = await import("@/lib/supabase/serviceRoleClient");

  const supabase = createServiceRoleClient();
  const [parsed, { data: users, error }] = await Promise.all([
    parseCoinCsv(readFileSync(file, "utf8")),
    supabase.from("mf_cas_imports").select("user_id"),
  ]);
  if (error) throw new Error(`Could not read saved data: ${error.message}`);
  const userIds = Array.from(new Set((users ?? []).map((u) => u.user_id as string)));
  if (userIds.length !== 1) throw new Error(`Expected one app user with imports, found ${userIds.length}`);

  const saved = await loadSavedState(supabase, userIds[0]);
  await resolveMissingSchemeCodes(parsed.funds, saved.lots, true);
  await resolveMissingSchemeCodes(parsed.sell_transactions, saved.lots, false);
  const conflicts = findSchemeConflicts([...parsed.funds, ...parsed.sell_transactions], saved.lots);
  const plans = planImport(toCsvFunds(parsed.funds, parsed.sell_transactions), withRealCodes(saved, parsed.funds), "add_lots");

  const n = (v: number) => v.toLocaleString("en-IN", { maximumFractionDigits: 4 });
  const lots = parsed.funds.reduce((s, f) => s + f.lots.length, 0);
  console.log(`${path.basename(file)}: ${lots} purchase(s), ${parsed.sell_transactions.length} sale(s), ${plans.length} fund(s)`);
  let changes = 0;
  let blocked = 0;
  for (const p of plans) {
    const name = `${p.scheme_name} (${p.owner}, ${p.scheme_code ?? p.isin})`;
    const conflict = conflicts.find((c) => c.owner === p.owner && c.isin === p.isin);
    const reason = conflict ? `already saved under ${conflict.saved_codes.join(", ")}` : p.blocked;
    if (reason) {
      blocked++;
      console.log(`  BLOCKED  ${name}: ${reason}`);
      continue;
    }
    if (p.warning) console.log(`  WARNING  ${name}: ${p.warning}`);
    if (!planHasChanges(p)) continue;
    changes++;
    console.log(
      `  CHANGE   ${name}: ${n(p.units_before)} units + ${n(p.units_bought)} bought - ${n(p.units_sold)} sold = ${n(p.units_after)}`
    );
    for (const b of p.ledger_buys) {
      const left = p.inserts.find((i) => i.buy === b);
      console.log(
        `             buy  ${b.trade_date}  ${n(b.units)} units  ₹${n(b.amount)}  ${b.lot_type}  ${b.settlement_id || "no settlement ID"}` +
          (!left ? "  (fully sold in this file)" : left.units < b.units ? `  (${n(left.units)} left after sales)` : "")
      );
    }
    for (const { sell, reductions } of p.sells) {
      const from = reductions.map((r) => `${n(r.units)} from ${r.trade_date}`).join(", ");
      console.log(`             sell ${sell.trade_date}  ${n(sell.units)} units: ${from}`);
    }
  }
  console.log(`  ${changes} fund(s) would change, ${blocked} blocked. Nothing was written.`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
