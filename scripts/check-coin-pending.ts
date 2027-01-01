// Assertion script for PROCESSING / FAILED rows in src/lib/parsers/coinCsvParser.ts.
// Run with `npm run test:pending`. mfapi.in is stubbed out so this runs
// offline and deterministically (scheme_code resolves to null).
import { parseCoinCsv } from "@/lib/parsers/coinCsvParser";
import { reconcilePending } from "@/lib/pendingMatch";

globalThis.fetch = (async () =>
  new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } })) as typeof fetch;

const CSV = [
  "client_id,isin,scheme_name,plan,transaction_mode,settlement_id,trade_date,ordered_at,folio_number,amount,units,nav,status,exchange_order_id,remarks,tag",
  "EKT509,INF740K01PU7,DSP India T.I.G.E.R. Fund,,BUY,,31/10/2026,03:16 AM,,10000,0,0,PROCESSING,,Pending execution (UPI Autopay SIP),coiniossip",
  "EKT509,INF740K01PU7,DSP India T.I.G.E.R. Fund,,BUY,S1001,01/10/2026,03:10 AM,F123,10000,30.5,327.87,COMPLETE,E1001,,coiniossip",
  "EKT509,INF740K01PU7,DSP India T.I.G.E.R. Fund,,BUY,S1016,16/10/2026,03:12 AM,F123,10000,30.1,332.22,COMPLETE,E1016,,coiniossip",
  "EKT509,INF205K01UP5,Invesco India Contra Fund,,BUY,,20/10/2026,10:00 AM,,5000,0,0,FAILED,,Payment failed,coinweb",
  "EKT509,INF204KB14I2,Nippon India ETF Nifty BeES,,BUY,,30/10/2026,09:30 AM,,2000,0,0,PROCESSING,,Pending execution,coinweb",
].join("\n");

let failures = 0;
function assert(name: string, ok: boolean, detail = "") {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

(async () => {
  const result = await parseCoinCsv(CSV);

  const p = result.pending_orders;
  assert("exactly 1 pending order", p.length === 1, `got ${p.length}`);
  const tiger = p[0];
  assert(
    "pending is T.I.G.E.R. sip ₹10000 on 2026-10-31 for geetha",
    !!tiger &&
      tiger.isin === "INF740K01PU7" &&
      tiger.lot_type === "sip" &&
      tiger.amount === 10000 &&
      tiger.trade_date === "2026-10-31" &&
      tiger.owner === "geetha",
    JSON.stringify(tiger)
  );
  assert("pending keeps ordered_at + remarks", tiger?.ordered_at === "03:16 AM" && tiger?.remarks.includes("UPI Autopay"));

  assert("1 cancelled order", result.cancelled_orders.length === 1, `got ${result.cancelled_orders.length}`);
  assert("ETF is not pending", !p.some((o) => o.isin === "INF204KB14I2"));

  const fund = result.funds.find((f) => f.isin === "INF740K01PU7");
  assert("T.I.G.E.R. fund has 2 complete lots", fund?.lots.length === 2, `got ${fund?.lots.length}`);
  assert("T.I.G.E.R. total_invested is ₹20,000", fund?.total_invested === 20000, `got ${fund?.total_invested}`);
  assert("overall total_invested is ₹20,000", result.total_invested === 20000, `got ${result.total_invested}`);
  assert("geetha owner_split is ₹20,000", result.owner_split.geetha === 20000);

  // --- Matching settled orders to pending ones (src/lib/pendingMatch.ts) ---
  const WEB_JSON = '{"tag": ["coinweb"]}';
  const order = (lot_type: string, day: string, order_tag: string | null = null) => ({
    owner: "geetha", scheme_code: "100", isin: "INF000TEST", amount: 10000, trade_date: `2026-12-${day}`, lot_type, order_tag,
  });
  type O = ReturnType<typeof order>;
  const run = (existing: O[], csv: O[], incoming: O[] = [], holdings: O[] = []) => {
    const r = reconcilePending(existing, incoming, csv, holdings);
    const show = (list: O[]) => list.map((p) => `${p.lot_type}@${p.trade_date.slice(8)}`).join(",");
    return `${show(r.settled)}|${show(r.newPending)}`;
  };
  const expect = (name: string, got: string, want: string) => assert(name, got === want, `got ${got}`);
  const sip = (day: string, tag: string | null = null) => order("sip", day, tag);
  const lump = (day: string, tag: string | null = null) => order("lumpsum", day, tag);

  // Rule 1: same type wins, even when the other type is closer in date.
  expect("1: lumpsum lot clears the lumpsum, not a closer sip", run([sip("10"), lump("12")], [lump("10")]), "lumpsum@12|");
  expect("1: sip with both lots takes the sip lot, leaving the lumpsum lot unused", run([sip("10"), sip("13")], [sip("10"), lump("10", "coinios")]), "sip@10|");
  // Rule 2: only sip -> lumpsum.
  expect("2: pending sip clears on a blank-tag lumpsum", run([sip("10")], [lump("10")]), "sip@10|");
  expect("2: pending lumpsum never clears on a sip", run([lump("10")], [sip("10")]), "|");
  // Rule 3: a tagged order never matches across types.
  expect("3: JSON coinweb lumpsum doesn't clear a sip 2 days apart", run([sip("10", "coiniossip")], [lump("12", WEB_JSON)]), "|");
  expect("3: coinios lumpsum doesn't clear a sip", run([sip("10")], [lump("10", "coinios")]), "|");
  expect("3: a whitespace tag counts as blank", run([sip("10")], [lump("10", "  ")]), "sip@10|");
  expect("3: a tagged lumpsum still clears a pending lumpsum", run([lump("10")], [lump("12", WEB_JSON)]), "lumpsum@10|");
  // Rule 4: one lot, one order.
  expect("4: one sip lot clears only the closest of two sips", run([sip("08"), sip("10")], [sip("10")]), "sip@10|");
  expect("4: one blank lumpsum clears only one of two sips", run([sip("08"), sip("10")], [lump("10")]), "sip@10|");
  expect("4: two lots clear two", run([sip("08"), sip("10")], [sip("08"), sip("10")]), "sip@08,sip@10|");
  expect("4: a lot in both the CSV and holdings counts once", run([sip("08"), sip("10")], [sip("10")], [], [sip("10")]), "sip@10|");
  expect("4: a lot used by a saved order doesn't drop a new one", run([sip("10")], [sip("10")], [sip("12")]), "sip@10|sip@12");
  // Other guards.
  expect("no cross-type clear while still PROCESSING", run([sip("10")], [lump("09")], [sip("10")]), "|");
  expect("no cross-type clear from an older saved lot", run([sip("10")], [], [], [lump("09")]), "|");
  expect("same-type lot saved earlier still clears", run([sip("10")], [], [], [sip("11")]), "sip@10|");
  expect("order saved as the other type isn't saved twice", run([lump("10")], [], [sip("10")]), "|");
  expect("a real sip + lumpsum pair is saved as two", run([], [], [sip("10"), lump("10")]), "|sip@10,lumpsum@10");

  if (failures > 0) {
    console.error(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log("\nAll pending-order parser checks passed");
})();
