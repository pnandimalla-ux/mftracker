// Read-only: shows how each fund in a Coin CSV resolves to a scheme code, and
// whether saved holdings use the same code. Writes nothing.
//
//   npm run check:isin -- "C:\path\to\orders.csv"
import { config } from "dotenv";
import { readFileSync } from "node:fs";
import path from "node:path";

config({ path: path.resolve(process.cwd(), ".env.local"), quiet: true });

const PAGE_SIZE = 1000;

async function main() {
  const file = process.argv[2];
  if (!file) {
    console.error("Usage: npm run check:isin -- <csv path>");
    process.exit(1);
  }

  // Imported after dotenv so the database client sees the env vars.
  const { parseCoinCsv } = await import("@/lib/parsers/coinCsvParser");
  const { fetchAmfiIsinMap } = await import("@/lib/amfi");
  const { findSchemeConflicts } = await import("@/lib/schemeConflicts");
  const { sameFundName } = await import("@/lib/mfapi");
  const { createServiceRoleClient } = await import("@/lib/supabase/serviceRoleClient");

  const [parsed, amfi] = await Promise.all([parseCoinCsv(readFileSync(file, "utf8")), fetchAmfiIsinMap()]);

  const supabase = createServiceRoleClient();
  const saved: { owner: string; scheme_name: string; scheme_code: string }[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabase
      .from("mf_holdings")
      .select("owner, scheme_name, scheme_code")
      .order("id")
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw new Error(`Could not read saved holdings: ${error.message}`);
    saved.push(...(data ?? []));
    if ((data ?? []).length < PAGE_SIZE) break;
  }

  const funds = new Map<string, { isin: string; owner: string; scheme_name: string; scheme_code: string | null }>();
  for (const f of [...parsed.funds, ...parsed.pending_orders, ...parsed.sell_transactions]) {
    funds.set(`${f.isin}|${f.owner}`, f);
  }

  if (!amfi) console.log("AMFI is unavailable — AMFI names can't be shown.\n");
  let problems = 0;
  for (const f of Array.from(funds.values()).sort((a, b) => a.scheme_name.localeCompare(b.scheme_name))) {
    const conflict = findSchemeConflicts([f], saved)[0];
    const held = saved.some(
      (s) => s.owner === f.owner && (s.scheme_code === f.scheme_code || sameFundName(s.scheme_name, f.scheme_name))
    );
    const scheme = amfi?.get(f.isin);
    const bad = !!conflict || !f.scheme_code || (!!scheme && scheme.scheme_code !== f.scheme_code);
    if (bad) problems++;
    console.log(`${bad ? "!!" : "ok"}  ${f.isin}  ${f.scheme_name} (${f.owner})`);
    console.log(`      code: ${f.scheme_code ?? "NOT RESOLVED"}   AMFI: ${scheme ? `${scheme.scheme_code} ${scheme.scheme_name}` : "—"}`);
    console.log(
      `      saved holdings: ${conflict ? `DIFFERENT CODE ${conflict.saved_codes.join(", ")}` : held ? "same code" : "none"}`
    );
  }
  for (const u of parsed.unresolved_funds) console.log(`\n${u.isin} ${u.scheme_name}: ${u.reason}`);
  console.log(`\n${funds.size} fund(s) checked, ${problems} problem(s). Nothing was written.`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
