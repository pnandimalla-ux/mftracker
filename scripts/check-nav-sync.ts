// Assertion script for the NAV sync. Run with `npm run test:nav`. Supabase,
// AMFI and mfapi.in are stubbed, so it runs offline and touches no real data.
import { FakeSupabase, FAKE_SUPABASE_URL } from "./fakeSupabase";
process.env.NEXT_PUBLIC_SUPABASE_URL = FAKE_SUPABASE_URL;
process.env.SUPABASE_SERVICE_ROLE_KEY = "test";
import { clearAmfiCache, parseAmfiDate, parseAmfiHistory, parseAmfiNav } from "@/lib/amfi";
import { getNavHistories, refreshNavAndHistory, refreshNavCache } from "@/lib/mfapi";
import { addDays, backfillStart, isNavStale, mergeHistory, todayIst, toHistoryEntry } from "@/lib/nav/navMerge";
import { summariseSync, syncAllHoldings } from "@/lib/nav/navSync";

let failures = 0;
function check(name: string, got: unknown, want: unknown) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : ` — got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`}`);
}

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const amfiDate = (iso: string) => `${iso.slice(8)}-${MON[Number(iso.slice(5, 7)) - 1]}-${iso.slice(0, 4)}`;
const entry = (date: string, nav: number) => toHistoryEntry({ date, nav });
const today = todayIst();
const ago = (n: number) => addDays(today, -n);

const NAV_HEADER =
  "Scheme Code;ISIN Div Payout/ ISIN Growth;ISIN Div Reinvestment;Scheme Name;Plan;Option;Net Asset Value;Date";
const HISTORY_HEADER =
  "Scheme Code;Scheme Name;Plan;Option;ISIN Div Payout/ISIN Growth;ISIN Div Reinvestment;Net Asset Value;Date";

let db = new FakeSupabase({});
let navAll: string | null = null; // null: AMFI is down
let amfiHistory: string | null = null;
let mfapi: Record<string, { date: string; nav: string }[]> = {};
let calls = { navAll: 0, history: [] as string[], mfapi: [] as string[] };

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  if (url.origin === FAKE_SUPABASE_URL) return db.handle(url, init);
  if (url.pathname.includes("DownloadNAVHistoryReport")) {
    calls.history.push(url.search);
    return amfiHistory === null ? new Response("no", { status: 404 }) : new Response(amfiHistory);
  }
  if (url.hostname.includes("amfiindia")) {
    calls.navAll++;
    return navAll === null ? new Response("no", { status: 503 }) : new Response(navAll);
  }
  const code = url.pathname.split("/")[2];
  calls.mfapi.push(code);
  const data = mfapi[code];
  if (!data) return new Response("no", { status: 502 });
  return Response.json({ meta: { scheme_name: `mfapi ${code}` }, data: url.pathname.endsWith("/latest") ? data.slice(0, 1) : data });
}) as typeof fetch;

function reset(tables: FakeSupabase["tables"]) {
  db = new FakeSupabase(tables);
  navAll = amfiHistory = null;
  mfapi = {};
  calls = { navAll: 0, history: [], mfapi: [] };
  clearAmfiCache();
}
const cacheRow = (code: string) => db.tables.mf_nav_cache.find((r) => r.scheme_code === code)!;
const navOf = (code: string) => [cacheRow(code).nav, cacheRow(code).nav_date];
const historyOf = (code: string) => cacheRow(code).nav_history as { date: string; nav: string }[];

async function main() {
  // Parsing. Rows copied from AMFI's real files of 31 Dec 2026.
  check("date", parseAmfiDate("31-Dec-2026"), "2026-12-31");
  check("date with one-digit day", parseAmfiDate("1-Jan-2027"), "2027-01-01");
  check("bad dates", ["", "31-12-2026", "31-Foo-2026", "00-Jan-2026"].map(parseAmfiDate), [null, null, null, null]);
  const parsed = parseAmfiNav(
    [
      NAV_HEADER,
      "119247;INF740K01PU7;-;DSP India T.I.G.E.R. Fund;Direct Plan;Growth;384.6700;31-Dec-2026",
      "152064;INF174KA1PD4;-;Kotak Multi Asset Allocation Fund;Direct Plan;Growth Option;16.074;31-Dec-2026",
      "1;INF000A00001;-;Na Fund;Direct Plan;Growth;N.A.;31-Dec-2026",
      "2;INF000A00002;-;Zero Fund;Direct Plan;Growth;0.0000;31-Dec-2026",
      "3;INF000A00003;-;Blank Fund;Direct Plan;Growth;;31-Dec-2026",
      "4;INF000A00004;-;Negative Fund;Direct Plan;Growth;-5;31-Dec-2026",
      "5;INF000A00005;-;Undated Fund;Direct Plan;Growth;10;",
    ].join("\r\n")
  );
  check("only valid NAVs are kept", Array.from(parsed.navByCode.keys()), ["119247", "152064"]);
  check("NAV and date columns", [parsed.navByCode.get("119247")!.nav, parsed.navByCode.get("119247")!.date], [384.67, "2026-12-31"]);
  check("a fund without a NAV still resolves by ISIN", parsed.byIsin.get("INF000A00001")?.scheme_code, "1");
  const hist = parseAmfiHistory(
    [
      HISTORY_HEADER,
      "152064;Kotak Multi Asset Allocation Fund;Direct Plan;Growth Option;INF174KA1PD4;;15.94;30-Dec-2026",
      "152064;Kotak Multi Asset Allocation Fund;Direct Plan;Growth Option;INF174KA1PD4;;N.A.;31-Dec-2026",
      "999;Other;Direct Plan;Growth;INF000A00009;;1;31-Dec-2026",
    ].join("\n"),
    new Set(["152064"])
  );
  check("history columns", Array.from(hist ?? []), [["152064", [{ nav: 15.94, date: "2026-12-30" }]]]);
  check("history without headings is refused", parseAmfiHistory("<html>error</html>", new Set(["1"])), null);

  // Pure rules
  check("stale after 4 days", [isNavStale("2026-12-28", "2027-01-01"), isNavStale("2026-12-27", "2027-01-01"), isNavStale(null)], [false, true, true]);
  check("today is the Indian date", todayIst(new Date("2026-12-31T20:00:00Z")), "2027-01-01");
  check(
    "merge keeps every date, newest first",
    mergeHistory([entry("2026-12-31", 3), entry("2026-12-24", 1)], [entry("2026-12-24", 1.5), entry("2026-12-23", 0.9)]),
    [entry("2026-12-31", 3), entry("2026-12-24", 1.5), entry("2026-12-23", 0.9)]
  );
  check("merge ignores an invalid value for a known date", mergeHistory([entry("2026-12-24", 1)], [entry("2026-12-24", 0)]), [entry("2026-12-24", 1)]);
  check("stored format", entry("2026-12-31", 16.074), { date: "31-12-2026", nav: "16.07400" });
  check("backfill starts after the last date", backfillStart([entry("2026-12-24", 1)], "2026-12-31", "2027-01-01"), "2026-12-25");
  check("backfill is capped at 31 days", backfillStart([entry("2026-10-01", 1)], "2026-12-31", "2027-01-01"), "2026-12-01");
  check("no backfill over a weekend", backfillStart([entry("2026-12-25", 1)], "2026-12-28", "2026-12-28"), null);
  check("an older gap is found", backfillStart([entry("2026-12-31", 1), entry("2026-12-24", 1)], "2026-12-31", "2027-01-01"), "2026-12-25");

  // A whole sync: AMFI ahead of a stuck mfapi.in
  const holdings = () => [
    { id: "1", user_id: "u", scheme_code: "111", scheme_name: "Alpha Fund", units: 10, avg_nav: 5 },
    { id: "2", user_id: "u", scheme_code: "222", scheme_name: "Beta Fund", units: 10, avg_nav: 5 },
    { id: "3", user_id: "u", scheme_code: "manual-1", scheme_name: "Alpha Fund", units: 10, avg_nav: 5 },
  ];
  const transactions = () => [
    { id: "1", user_id: "u", scheme_code: "manual-1", scheme_name: "Alpha Fund" },
    { id: "2", user_id: "u", scheme_code: null, scheme_name: "Alpha Fund" },
  ];
  const cached = (code: string, daysAgo: number, nav: number) => ({
    scheme_code: code,
    nav,
    nav_date: ago(daysAgo),
    nav_history: [entry(ago(daysAgo), nav), entry(ago(daysAgo + 1), nav)],
  });
  reset({ mf_holdings: holdings(), mf_transactions: transactions(), mf_nav_cache: [cached("111", 8, 100), cached("222", 8, 50)] });
  navAll = `${NAV_HEADER}\n111;INF000A00011;-;Alpha Fund;Direct Plan;Growth;108;${amfiDate(ago(1))}`;
  amfiHistory = [HISTORY_HEADER, ...[3, 2, 1].map((d) => `111;Alpha Fund;Direct Plan;Growth;INF000A00011;;${109 - d};${amfiDate(ago(d))}`)].join("\n");
  mfapi = { "222": [entry(ago(8), 50), entry(ago(9), 49)] };
  let r = await syncAllHoldings("u");
  check("AMFI is downloaded once", calls.navAll, 1);
  check("one history download", calls.history.length, 1);
  check("mfapi.in is used only for the scheme AMFI lacks", Array.from(new Set(calls.mfapi)), ["222"]);
  check("AMFI's newer NAV is saved", navOf("111"), [108, ago(1)]);
  check("missing days are filled in", historyOf("111").slice(0, 4), [entry(ago(1), 108), entry(ago(2), 107), entry(ago(3), 106), entry(ago(8), 100)]);
  check("counts", [r.synced, r.failed], [2, 0]);
  check("the stale fund is reported", r.stale, [{ scheme_code: "222", scheme_name: "Beta Fund", nav_date: ago(8) }]);
  check("mf-daily status", summariseSync(r), { status: "partial", message: `NAV more than 4 days old: Beta Fund (222): ${ago(8)}` });
  check("the unverified fund is reported", r.unresolved, [{ scheme_name: "Alpha Fund" }]);
  check("holdings are unchanged", db.tables.mf_holdings, holdings());
  check("transactions are unchanged", db.tables.mf_transactions, transactions());
  check("only mf_nav_cache is written", Array.from(new Set(db.writes.map((w) => w.table))), ["mf_nav_cache"]);

  // Every mfapi.in path, with data older than what's cached
  mfapi = { "111": [entry(ago(8), 100), entry(ago(9), 99), entry(ago(10), 98)] };
  const before = historyOf("111").length;
  const returned = await refreshNavAndHistory("111");
  check("refreshNavAndHistory keeps the newer NAV", [navOf("111"), returned.nav_date], [[108, ago(1)], ago(1)]);
  check("mfapi.in refresh adds dates and drops none", [historyOf("111").length, historyOf("111")[0]], [before + 1, entry(ago(1), 108)]);
  navAll = null;
  clearAmfiCache();
  await refreshNavCache("111");
  check("refreshNavCache keeps the newer NAV", navOf("111"), [108, ago(1)]);

  // Value chart refresh: history behind the NAV makes it refetch
  reset({ mf_nav_cache: [{ scheme_code: "111", nav: 108, nav_date: ago(1), nav_history: [entry(ago(12), 90), entry(ago(20), 80)] }] });
  mfapi = { "111": [entry(ago(8), 100), entry(ago(9), 99)] };
  await getNavHistories(["111"]);
  check("chart refresh keeps the newer NAV", navOf("111"), [108, ago(1)]);
  check("chart refresh merges history", historyOf("111").map((e) => e.nav), [100, 99, 90, 80].map((n) => n.toFixed(5)));
  reset({ mf_nav_cache: [] });
  mfapi = { "111": [entry(ago(1), 100), entry(ago(2), 99)] };
  db.failWrites = true;
  check("chart still gets history that can't be cached", (await getNavHistories(["111"])).histories.get("111")?.length, 2);

  // AMFI older than the cache, and new schemes
  reset({ mf_nav_cache: [cached("111", 1, 108)] });
  navAll = `${NAV_HEADER}\n111;INF000A00011;-;Alpha Fund;Direct Plan;Growth;100;${amfiDate(ago(8))}`;
  await refreshNavCache("111");
  check("an older AMFI NAV doesn't overwrite either", navOf("111"), [108, ago(1)]);
  reset({ mf_nav_cache: [] });
  navAll = `${NAV_HEADER}\n111;INF000A00011;-;Alpha Fund;Direct Plan;Growth;108;${amfiDate(ago(1))}`;
  await refreshNavCache("111");
  check("a new scheme is added, without a one-point history", [navOf("111"), historyOf("111")], [[108, ago(1)], undefined]);
  reset({ mf_nav_cache: [cached("111", 2, 100)] });
  navAll = `${NAV_HEADER}\n111;INF000A00011;-;Alpha Fund;Direct Plan;Growth;108;${amfiDate(addDays(today, 30))}`;
  await refreshNavCache("111");
  check("a future-dated NAV is ignored", navOf("111"), [100, ago(2)]);

  // AMFI down
  reset({ mf_holdings: holdings().slice(0, 1), mf_nav_cache: [cached("111", 8, 100)] });
  mfapi = { "111": [entry(ago(1), 108), entry(ago(8), 100)] };
  r = await syncAllHoldings();
  check("AMFI down: mfapi.in is used", [navOf("111"), r.synced, r.failed], [[108, ago(1)], 1, 0]);
  check("AMFI down is logged", summariseSync(r), { status: "success", message: "AMFI unavailable, used mfapi.in" });
  reset({ mf_holdings: holdings().slice(0, 1), mf_nav_cache: [cached("111", 8, 100)] });
  r = await syncAllHoldings();
  check("both down: failed, and the old NAV is kept", [summariseSync(r).status, navOf("111")], ["failed", [100, ago(8)]]);

  // History download down
  reset({ mf_holdings: holdings().slice(0, 1), mf_nav_cache: [cached("111", 8, 100)] });
  navAll = `${NAV_HEADER}\n111;INF000A00011;-;Alpha Fund;Direct Plan;Growth;108;${amfiDate(ago(1))}`;
  r = await syncAllHoldings();
  check("no backfill: the NAV is still saved", navOf("111"), [108, ago(1)]);
  check("no backfill is logged", [summariseSync(r).status, r.errors.length, /not backfilled/.test(r.errors[0])], ["success", 1, true]);
  amfiHistory = [HISTORY_HEADER, `111;Alpha Fund;Direct Plan;Growth;INF000A00011;;105;${amfiDate(ago(4))}`].join("\n");
  await syncAllHoldings();
  check("the next sync fills the gap", historyOf("111").some((e) => e.nav === "105.00000"), true);

  console.log(failures === 0 ? "\nAll passed" : `\n${failures} failed`);
  process.exit(failures === 0 ? 0 : 1);
}
main();
