// Assertion script for SIP / lumpsum classification in
// src/lib/parsers/coinCsvParser.ts. Run with `npm run test:classify`.
// Each case goes through the real CSV parser; mfapi.in is stubbed out.
import Papa from "papaparse";
import { parseCoinCsv } from "@/lib/parsers/coinCsvParser";

globalThis.fetch = (async () =>
  new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } })) as typeof fetch;

const WEB_JSON = '{"tag": ["coinweb"]}';

interface Case {
  name: string;
  tag: string;
  settlement: string;
  date: string; // DD/MM/YYYY, as Coin exports it
  status?: "PROCESSING" | "CANCELLED";
  want: "sip" | "lumpsum";
  source?: string;
}

const CASES: Case[] = [
  { name: "JSON coinweb, 2026225", tag: WEB_JSON, settlement: "2026225", date: "20/11/2026", want: "lumpsum" },
  { name: "JSON coinweb, 2627128", tag: WEB_JSON, settlement: "2627128", date: "05/10/2026", want: "lumpsum" },
  { name: "plain coinios, 2627090", tag: "coinios", settlement: "2627090", date: "12/08/2026", want: "lumpsum", source: "coinios" },
  { name: "blank, 2026161 on 26/08/2026", tag: "", settlement: "2026161", date: "26/08/2026", want: "lumpsum" },
  { name: "plain coinweb, 2627167", tag: "coinweb", settlement: "2627167", date: "02/12/2026", want: "sip", source: "coinweb" },
  { name: "blank, 2627179", tag: "", settlement: "2627179", date: "17/12/2026", want: "sip", source: "untagged" },
  { name: "coiniossip", tag: "coiniossip", settlement: "2627170", date: "07/12/2026", want: "sip", source: "coiniossip" },
  { name: "coiniossip beats a calendar-year settlement ID", tag: "coiniossip", settlement: "2026170", date: "07/12/2026", want: "sip" },
  { name: "tag is trimmed, case-insensitive", tag: "  CoinIOSSip ", settlement: "2627170", date: "07/12/2026", want: "sip", source: "coiniossip" },
  { name: "last year's prefix isn't this year's", tag: "coinweb", settlement: "2026250", date: "04/01/2027", want: "sip" },
  { name: "PROCESSING, plain coinweb, no settlement ID", tag: "coinweb", settlement: "", date: "30/12/2026", status: "PROCESSING", want: "sip", source: "coinweb" },
  { name: "PROCESSING, JSON tag, no settlement ID", tag: WEB_JSON, settlement: "", date: "30/12/2026", status: "PROCESSING", want: "lumpsum" },
  { name: "CANCELLED, blank tag", tag: "", settlement: "", date: "30/12/2026", status: "CANCELLED", want: "sip", source: "untagged" },
  { name: "CANCELLED, plain coinios", tag: "coinios", settlement: "", date: "30/12/2026", status: "CANCELLED", want: "lumpsum" },
];

(async () => {
  let failures = 0;
  for (const c of CASES) {
    const settled = !c.status;
    const csv = Papa.unparse([
      {
        client_id: "EKT509", isin: "INF740K01PU7", scheme_name: "DSP India T.I.G.E.R. Fund", plan: "",
        transaction_mode: "BUY", settlement_id: c.settlement, trade_date: c.date, ordered_at: "03:16 AM",
        folio_number: "F1", amount: "10000", units: settled ? "30.5" : "0", nav: settled ? "327.87" : "0",
        status: c.status ?? "COMPLETE", exchange_order_id: "E1", remarks: "", tag: c.tag,
      },
    ]);
    const r = await parseCoinCsv(csv);
    const lot = r.funds[0]?.lots[0];
    const got = c.status === "PROCESSING" ? r.pending_orders[0] : c.status === "CANCELLED" ? r.cancelled_orders[0] : lot;
    const problems: string[] = [];
    if (got?.lot_type !== c.want) problems.push(`lot_type ${got?.lot_type}`);
    if (c.source && got?.sip_source !== c.source) problems.push(`sip_source ${got?.sip_source}`);
    if (settled && (lot?.order_tag !== (c.tag.trim() || null) || lot?.ordered_at !== "03:16 AM")) {
      problems.push(`evidence ${lot?.order_tag} / ${lot?.ordered_at}`);
    }
    if (problems.length > 0) failures++;
    console.log(`${problems.length ? "FAIL" : "PASS"}  ${c.name} -> ${c.want}${problems.length ? " — got " + problems.join(", ") : ""}`);
  }
  if (failures > 0) {
    console.error(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log("\nAll classification checks passed");
})();
