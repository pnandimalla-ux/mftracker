// Assertion script for resolving scheme codes by ISIN. Run with
// `npm run test:isin`. AMFI and mfapi.in are stubbed, so it runs offline.
import { clearAmfiCache, parseAmfiNav } from "@/lib/amfi";
import { KNOWN_ISIN_MAP } from "@/lib/peers/isinMapping";
import { parseCoinCsv } from "@/lib/parsers/coinCsvParser";
import { findSchemeConflicts } from "@/lib/schemeConflicts";

let failures = 0;
function assert(name: string, ok: boolean, detail: unknown = "") {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : ` — got ${JSON.stringify(detail)}`}`);
}

const AMFI = [
  "Scheme Code;ISIN Div Payout/ ISIN Growth;ISIN Div Reinvestment;Scheme Name;Plan;Option;Net Asset Value;Date",
  " ",
  "Open Ended Schemes(Hybrid Scheme - Multi Asset Allocation)",
  "Kotak Mahindra Mutual Fund",
  "152064;INF174KA1PD4;-;Kotak Multi Asset Allocation Fund;Direct Plan;Growth Option;16.074;31-Dec-2026",
  "135763;INF846K01WS2;INF846K01WQ6;Axis Children's Fund;Direct Plan;IDCW Option;28.9792;31-Dec-2026",
  "100001;-;-;No ISIN Fund;Direct Plan;Growth;10;31-Dec-2026",
  "111111;INF000A00001;-;Test Alpha Fund;Direct Plan;Growth;10;31-Dec-2026",
  "200001;INF000D00001;-;Twice Listed Series 8;;;10;31-Dec-2026",
  "200002;INF000D00001;-;Twice Listed Series 9;;;10;31-Dec-2026",
].join("\r\n");

let amfiUp = true;
let amfiCalls = 0;
let mfapiCalls = 0;
// mfapi.in knows one scheme, 222222; its ISIN is set per test.
let mfapiIsin: string | null = null;
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = String(input);
  if (url.includes("amfiindia")) {
    amfiCalls++;
    return amfiUp ? new Response(AMFI) : new Response("down", { status: 503 });
  }
  mfapiCalls++;
  if (url.includes("/search")) {
    return Response.json([{ schemeCode: 222222, schemeName: "Test Beta Fund - Direct Plan - Growth" }]);
  }
  return Response.json({ meta: { isin_growth: mfapiIsin }, data: [] });
}) as typeof fetch;

const HEADER =
  "client_id,isin,scheme_name,plan,transaction_mode,settlement_id,trade_date,ordered_at,folio_number,amount,units,nav,status,exchange_order_id,remarks,tag";
const row = (isin: string, name: string, pending = false) =>
  `EKT509,${isin},${name},,BUY,${pending ? "" : "2627167"},02/12/2026,03:10 AM,F1,10000,${pending ? "0,0,PROCESSING" : "10,1000,COMPLETE"},E1,,coinweb`;
const parse = (...rows: string[]) => {
  clearAmfiCache();
  amfiCalls = mfapiCalls = 0;
  return parseCoinCsv([HEADER, ...rows].join("\n"));
};

(async () => {
  const map = parseAmfiNav(AMFI).byIsin;
  assert("AMFI: growth ISIN column", map.get("INF174KA1PD4")?.scheme_code === "152064");
  assert("AMFI: both ISIN columns point at the same code",
    map.get("INF846K01WS2")?.scheme_code === "135763" && map.get("INF846K01WQ6")?.scheme_code === "135763");
  assert("AMFI: '-', headings and doubly-listed ISINs are left out", map.size === 4, Array.from(map.keys()));
  assert("AMFI: name joins plan and option",
    map.get("INF174KA1PD4")?.scheme_name === "Kotak Multi Asset Allocation Fund - Direct Plan - Growth Option", map.get("INF174KA1PD4"));
  const old = parseAmfiNav("119551;INF209KA12Z1;INF209KA13Z9;Old Layout Fund - Direct;103.1;01-Jan-2026").byIsin;
  assert("AMFI: older 6-column layout", old.get("INF209KA13Z9")?.scheme_name === "Old Layout Fund - Direct");

  assert("INF174KA1PD4 is in KNOWN_ISIN_MAP as 152064", KNOWN_ISIN_MAP.INF174KA1PD4?.scheme_code === "152064");
  let r = await parse(row("INF174KA1PD4", "Kotak Multi Asset Allocation Fund"));
  assert("Kotak Multi Asset Allocation imports as 152064", r.funds[0].scheme_code === "152064", r.funds[0]);
  assert("a known ISIN needs no lookup", amfiCalls === 0 && mfapiCalls === 0);

  r = await parse(row("INF000A00001", "Test Alpha Fund"), row("INF846K01WQ6", "Axis Childrens Fund", true));
  assert("fund resolves through AMFI", r.funds[0].scheme_code === "111111", r.funds[0]);
  assert("pending order resolves through AMFI", r.pending_orders[0].scheme_code === "135763", r.pending_orders[0]);
  assert("AMFI fetched once, no name search", amfiCalls === 1 && mfapiCalls === 0, { amfiCalls, mfapiCalls });
  assert("nothing unresolved", r.unresolved_funds.length === 0);

  mfapiIsin = "INF000B00002";
  r = await parse(row("INF000B00002", "Test Beta Fund"));
  assert("ISIN missing from AMFI: accepted when mfapi.in's ISIN matches", r.funds[0].scheme_code === "222222", r.funds[0]);

  amfiUp = false;
  r = await parse(row("INF000B00002", "Test Beta Fund"));
  assert("AMFI down: accepted when mfapi.in's ISIN matches", r.funds[0].scheme_code === "222222", r.funds[0]);
  for (const isin of ["INF999Z99999", null]) {
    mfapiIsin = isin;
    r = await parse(row("INF000B00002", "Test Beta Fund"), row("INF000B00002", "Test Beta Fund", true));
    assert(`AMFI down, mfapi.in ISIN ${isin}: null, not a guess`,
      r.funds[0].scheme_code === null && r.pending_orders[0].scheme_code === null, r.funds[0]);
    assert("  ... with one warning", r.unresolved_funds.length === 1 && !!r.unresolved_funds[0].reason, r.unresolved_funds);
  }

  const item = (scheme_code: string | null, owner = "geetha") => ({
    isin: "INF174KA1PD4", owner, scheme_name: "Kotak Multi Asset Allocation Fund", scheme_code,
  });
  const saved = (scheme_code: string, scheme_name = "Kotak Multi Asset Allocation Fund - Direct Plan - Growth") => [
    { owner: "geetha", scheme_name, scheme_code },
  ];
  const c = findSchemeConflicts([item("152064")], saved("120160"));
  assert("different saved code is blocked, both codes reported",
    c.length === 1 && c[0].scheme_code === "152064" && c[0].saved_codes.join() === "120160", c);
  assert("blocked even when also saved under the right code",
    findSchemeConflicts([item("152064")], [...saved("152064"), ...saved("120160")]).length === 1);
  assert("same saved code isn't blocked", findSchemeConflicts([item("152064")], saved("152064")).length === 0);
  assert("other owner's code isn't a conflict", findSchemeConflicts([item("152064", "praveen")], saved("120160")).length === 0);
  assert("a different fund isn't a conflict",
    findSchemeConflicts([item("152064")], saved("119777", "Kotak Multi Asset Omni Fof")).length === 0);
  assert("unverified fund held under a real code is blocked", findSchemeConflicts([item(null)], saved("120160")).length === 1);
  assert("unverified fund held under a placeholder isn't", findSchemeConflicts([item(null)], saved("manual-1")).length === 0);
  assert("verified fund held under a placeholder is", findSchemeConflicts([item("152064")], saved("manual-1")).length === 1);

  if (failures > 0) {
    console.error(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log("\nAll ISIN resolution checks passed");
})();
