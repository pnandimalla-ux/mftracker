// Assertion script for Coin imports. Run with `npm run test:import`. The
// planner is tested directly; the confirm route runs for real against an
// in-memory database. Offline, and touches no real data.
import { FakeSupabase, FAKE_SUPABASE_URL } from "./fakeSupabase";
process.env.NEXT_PUBLIC_SUPABASE_URL = FAKE_SUPABASE_URL;
process.env.SUPABASE_SERVICE_ROLE_KEY = "test";
import { readFileSync } from "node:fs";
import { createClient as createSupabaseClient } from "@supabase/supabase-js";
import { withRealCodes } from "@/lib/importData";
import { HAS_SALES_MESSAGE, LATER_SOLD_MESSAGE } from "@/lib/importLocks";
import { mergeOrders, planHasChanges, planImport, type CsvFund, type FundPlan, type ImportMode, type SavedState } from "@/lib/importPlan";
import { parseCoinCsv } from "@/lib/parsers/coinCsvParser";

let failures = 0;
function check(name: string, got: unknown, want: unknown) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : ` — got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`}`);
}

// --- Stubs ---
let db = new FakeSupabase({});
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  return url.origin === FAKE_SUPABASE_URL ? db.handle(url, init) : new Response("offline", { status: 503 });
}) as typeof fetch;
const serverClient = require.resolve("@/lib/supabase/server");
require.cache[serverClient] = {
  id: serverClient,
  filename: serverClient,
  loaded: true,
  exports: {
    createClient: () => {
      const client = createSupabaseClient(FAKE_SUPABASE_URL, "test");
      return { auth: { getUser: async () => ({ data: { user: { id: "u" } } }) }, from: client.from.bind(client) };
    },
  },
} as unknown as NodeJS.Module;
console.error = () => {}; // expected failures are asserted on instead

// --- Planner helpers: one fund, "X", owned by geetha ---
interface Order {
  trade_date: string;
  units: number;
  amount: number;
  settlement_id: string;
  nav: number;
  lot_type: "sip" | "lumpsum";
}
const order = (trade_date: string, units: number, amount: number, settlement_id: string, lot_type: "sip" | "lumpsum" = "lumpsum"): Order => ({
  trade_date,
  units,
  amount,
  settlement_id,
  nav: amount / units,
  lot_type,
});
const fund = (buys: Order[], sells: Order[] = [], code = "X"): CsvFund<Order, Order> => ({
  owner: "geetha",
  isin: `ISIN-${code}`,
  scheme_name: `Fund ${code}`,
  scheme_code: code,
  buys,
  sells,
});
const empty = (): SavedState => ({ lots: [], ledgerBuys: [], ledgerSells: [], recordedSells: [] });

// The saved state after a plan is carried out.
let ids = 0;
function apply(state: SavedState, plans: FundPlan<Order, Order>[]): SavedState {
  const next: SavedState = { ...state, lots: [...state.lots] };
  for (const p of plans) {
    const row = { owner: p.owner, scheme_code: p.scheme_code!, scheme_name: p.scheme_name };
    for (const c of p.lot_changes) {
      next.lots = next.lots.flatMap((l) =>
        l.id !== c.lot.id ? [l] : c.units > 0 ? [{ ...l, units: c.units, invested_amount: c.invested_amount }] : []
      );
    }
    next.lots.push(
      ...p.inserts.map((i) => ({
        ...row,
        id: String(ids++),
        units: i.units,
        invested_amount: i.invested_amount,
        as_on_date: i.buy.trade_date,
        settlement_id: i.buy.settlement_id,
      }))
    );
    next.ledgerBuys = [...next.ledgerBuys, ...p.ledger_buys.map((b) => ({ ...row, ...b }))];
    const sells = p.sells.filter((s) => s.record).map((s) => ({ ...row, ...s.sell }));
    next.ledgerSells = [...next.ledgerSells, ...sells];
    next.recordedSells = [...next.recordedSells, ...sells];
  }
  return next;
}
const run = (state: SavedState, f: CsvFund<Order, Order> | CsvFund<Order, Order>[], mode: ImportMode = "add_lots") => {
  const plans = planImport(Array.isArray(f) ? f : [f], state, mode);
  return { plans, plan: plans[0], state: apply(state, plans) };
};
const lots = (s: SavedState) => s.lots.map((l) => [l.as_on_date, l.units, l.invested_amount]).sort();

const S1 = order("2026-08-03", 100, 10000, "2026145", "sip");
const S2 = order("2026-09-03", 80, 10000, "2026166");
const SELL50 = order("2026-09-10", 50, 6000, "2026171");

function plannerTests() {
  const s1Saved = run(empty(), fund([S1])).state;
  let r = run(s1Saved, fund([S1, S2], [SELL50]));
  check("example: 130 units, S1 50 + S2 80", lots(r.state), [["2026-08-03", 50, 5000], ["2026-09-03", 80, 10000]]);
  check("example: units and invested", [r.plan.units_after, r.state.lots.reduce((s, l) => s + l.invested_amount, 0)], [130, 15000]);
  check("example: the sale names the lot it reduces", r.plan.sells[0].reductions, [{ trade_date: "2026-08-03", units: 50, units_left: 50 }]);
  const again = run(r.state, fund([S1, S2], [SELL50]));
  check("same file twice changes nothing", [planHasChanges(again.plan), again.plan.blocked, again.plan.units_after], [false, null, 130]);
  check("a saved lot reduced by a sale is recognised", again.plan.buys_already_saved, 2);

  r = run(empty(), fund([S1, S2], [SELL50]));
  check("full history of a new fund", lots(r.state), [["2026-08-03", 50, 5000], ["2026-09-03", 80, 10000]]);
  check("the ledger keeps original units", r.state.ledgerBuys.map((b) => b.units), [100, 80]);
  check("inserted lots keep their type", r.plan.inserts.map((i) => i.buy.lot_type), ["sip", "lumpsum"]);

  const sold = run(empty(), fund([S1], [order("2026-09-10", 100, 12000, "2026171")]));
  check("bought and fully sold in one file leaves no lot", [lots(sold.state), sold.state.ledgerBuys.length], [[], 1]);
  check("a fully sold lot isn't inserted again", planHasChanges(run(sold.state, fund([S1])).plan), false);

  const QA = order("2026-08-07", 45367.724, 500000, "2627088");
  const qaSell = order("2026-09-09", 25000, 277004.73, "2026170");
  const quant = run(run(empty(), fund([QA])).state, fund([], [qaSell])).state;
  check("Quant Arbitrage after the sale", lots(quant), [["2026-08-07", 20367.724, 224473.72]]);
  r = run(quant, fund([QA], [qaSell]));
  check("Quant Arbitrage re-import changes nothing", [planHasChanges(r.plan), lots(r.state)], [false, [["2026-08-07", 20367.724, 224473.72]]]);
  check("Quant Arbitrage without a ledger row is still recognised", run({ ...quant, ledgerBuys: [] }, fund([QA])).plan.inserts.length, 0);

  const T1 = order("2026-09-09", 50, 20000, "2026170");
  const T2 = order("2026-09-09", 75, 30000, "2026170");
  check("two orders, one settlement ID: both kept", lots(run(empty(), fund([T1, T2])).state).length, 2);
  r = run(run(empty(), fund([T1])).state, fund([T1, T2]));
  check("only the missing one is added", r.plan.inserts.map((i) => i.units), [75]);
  r = run(run(empty(), fund([T2], [order("2026-09-15", 30, 1, "s")])).state, fund([T1, T2]));
  check("... also when the saved one is part-sold", r.plan.inserts.map((i) => i.units), [50]);
  check("identical orders are counted", run(run(empty(), fund([T1])).state, fund([T1, T1])).plan.inserts.length, 1);

  const later = order("2026-09-20", 100, 10000, "2026180");
  r = run(run(empty(), fund([S1, later])).state, fund([], [order("2026-09-10", 60, 1, "s")]));
  check("a sale takes the oldest lot", lots(r.state), [["2026-08-03", 40, 4000], ["2026-09-20", 100, 10000]]);
  r = run(run(empty(), fund([S1, later])).state, fund([], [order("2026-09-10", 120, 1, "s")]));
  check("a sale never touches a later lot", [/older purchases are missing/.test(r.plan.blocked ?? ""), lots(r.state).length], [true, 2]);
  r = run(empty(), fund([S1], [order(S1.trade_date, 30, 1, "s")]));
  check("a same-day purchase can be sold", r.plan.units_after, 70);

  r = run(s1Saved, [fund([], [order("2026-09-10", 500, 1, "s")]), fund([S2], [], "Y")]);
  check("over-sell blocked, lots kept, other fund imported", [!!r.plans[0].blocked, r.plans[1].blocked, lots(r.state)], [true, null, [["2026-08-03", 100, 10000], ["2026-09-03", 80, 10000]]]);

  const after = run(s1Saved, fund([S1, S2], [SELL50])).state;
  r = run(after, fund([S1, S2], [SELL50]), "replace");
  check("replace with full history", lots(r.state), [["2026-08-03", 50, 5000], ["2026-09-03", 80, 10000]]);
  check("replace doesn't duplicate the ledger", [r.state.ledgerBuys.length, r.state.ledgerSells.length], [2, 1]);
  r = run(after, fund([S2], [SELL50]), "replace");
  check("replace missing a purchase is blocked", [/full history/.test(r.plan.blocked ?? ""), lots(r.state)], [true, lots(after)]);
  check("replace missing a sale is blocked", /full history/.test(run(after, fund([S1, S2]), "replace").plan.blocked ?? ""), true);

  r = run(s1Saved, [fund([S1, S2], [SELL50]), fund([S2], [], "Y")], "skip");
  check("skip leaves a held fund alone", [r.plans[0].units_after, r.plans[0].sells_ignored, r.plans[0].buys_ignored], [100, 1, 1]);
  check("skip imports a new fund", r.plans[1].inserts.length, 1);

  const off: SavedState = { ...s1Saved, ledgerBuys: [] };
  r = run(off, fund([S2]));
  check("units that don't match the ledger: warning", [!!r.plan.warning, r.plan.blocked, r.plan.inserts.length], [true, null, 1]);
  check("... and a new sale is blocked", !!run(off, fund([S2], [SELL50])).plan.blocked, true);

  const deleted: SavedState = { ...empty(), ledgerSells: after.ledgerSells, recordedSells: after.recordedSells };
  r = run(deleted, fund([S1, S2], [SELL50]));
  check("re-import after deleting the import applies the sale again", [r.plan.units_after, r.state.ledgerSells.length], [130, 1]);
  check("... but not without the sale in the file", !!run(deleted, fund([S1, S2])).plan.blocked, true);
  check("unverified code: a sale is blocked", !!planImport([{ ...fund([], [SELL50]), scheme_code: null }], empty(), "add_lots")[0].blocked, true);

  const row = (scheme_code: string) => ({ owner: "geetha", scheme_code, scheme_name: "Alpha Fund", trade_date: "2026-08-03", units: 1, amount: 1, settlement_id: "" });
  const fixed = withRealCodes({ ...empty(), ledgerBuys: [row("123"), row("manual-1")] }, []);
  check("a manual-* ledger row counts as the real fund's", fixed.ledgerBuys.map((b) => b.scheme_code), ["123", "123"]);
  const unclear = withRealCodes({ ...empty(), ledgerBuys: [row("123"), row("456"), row("manual-1")] }, []);
  check("... unless the name has two codes", unclear.ledgerBuys[2].scheme_code, "manual-1");

  check("overlapping files: an order counts once", mergeOrders([[S1, S2], [S2, later]]).length, 3);
  check("identical orders in one file both count", mergeOrders([[T1, T1], [T1]]).length, 2);
}

// --- Parser and route, on real CSV text ---
const HEADER = "client_id,isin,scheme_name,plan,transaction_mode,settlement_id,trade_date,ordered_at,folio_number,amount,units,nav,status,exchange_order_id,remarks,tag";
const DSP = "INF740K01PU7"; // 119247, in the built-in ISIN map or AMFI
const KOTAK = "INF174KA1PD4";
const csvRow = (isin: string, mode: string, o: Order, tag = "") =>
  `EKT509,${isin},Fund ${isin},DIRECT,${mode},${o.settlement_id},${o.trade_date.split("-").reverse().join("/")},,F1,${o.amount},${o.units},${o.nav},COMPLETE,1,,${tag}`;

async function routeTests() {
  const { POST } = await import("@/app/api/mf/import/coin/confirm/route");
  const upload = async (rows: string[], extra: Record<string, unknown> = {}) => {
    const parsed = await parseCoinCsv([HEADER, ...rows].join("\n"));
    const withCodes = <T extends { isin: string }>(items: T[]) =>
      items.map((i) => ({ ...i, scheme_code: i.isin === DSP ? "119247" : "152064", category: "Flexi Cap" }));
    const res = await POST(
      new Request("http://test", {
        method: "POST",
        body: JSON.stringify({ funds: withCodes(parsed.funds), sells: withCodes(parsed.sell_transactions), ...extra }),
      })
    );
    return { status: res.status, json: await res.json(), parsed };
  };
  const held = () => db.tables.mf_holdings.map((h) => [h.scheme_code, h.as_on_date, h.units, h.invested_amount]).sort();
  const count = (t: string) => (db.tables[t] ?? []).length;
  const sip = order("2026-08-03", 100, 10000, "2627087");
  const both = [csvRow(DSP, "BUY", sip, "coiniossip"), csvRow(DSP, "BUY", S2), csvRow(DSP, "SELL", SELL50)];

  db = new FakeSupabase({});
  let r = await upload([csvRow(DSP, "BUY", sip, "coiniossip")]);
  check("route: first import", [r.status, held()], [200, [["119247", "2026-08-03", 100, 10000]]]);
  const before = { avg_nav: 100, lot_type: "sip", settlement_id: "2627087", order_tag: "coiniossip", as_on_date: "2026-08-03" };
  r = await upload(both);
  check("parser: every order kept", [r.parsed.funds[0].lots.length, r.parsed.sell_transactions.length], [2, 1]);
  check("route: 130 units", held(), [["119247", "2026-08-03", 50, 5000], ["119247", "2026-09-03", 80, 10000]]);
  const s1 = db.tables.mf_holdings.find((h) => h.as_on_date === "2026-08-03")!;
  check("route: type, NAV, date and IDs survive a sale", Object.fromEntries(Object.keys(before).map((k) => [k, s1[k]])), before);
  check("route: lumpsum stays lumpsum", db.tables.mf_holdings.find((h) => h.as_on_date === "2026-09-03")!.lot_type, "lumpsum");
  check("route: ledger", [count("mf_transactions"), count("mf_sell_transactions")], [3, 1]);
  const snapshot = JSON.stringify(db.tables);
  r = await upload(both);
  check("route: same file twice writes nothing", [r.status, /already imported/.test(r.json.error), JSON.stringify(db.tables) === snapshot], [400, true, true]);
  r = await upload(both, { check_only: true });
  check("route: preview has all three plans", [Object.keys(r.json.plans), JSON.stringify(db.tables) === snapshot], [["skip", "add_lots", "replace"], true]);
  r = await upload(both, { duplicate_action: "replace" });
  check("route: replace", [r.status, held(), count("mf_transactions")], [200, [["119247", "2026-08-03", 50, 5000], ["119247", "2026-09-03", 80, 10000]], 3]);

  // A blocked fund doesn't stop the other one
  r = await upload([csvRow(DSP, "SELL", order("2026-09-12", 900, 1, "s")), csvRow(KOTAK, "BUY", S2)]);
  check("route: blocked fund reported, other imported", [r.status, r.json.blocked.length, r.json.lots_imported, count("mf_sell_transactions")], [200, 1, 1, 1]);
  check("route: import marked partial", db.tables.mf_cas_imports.at(-1)!.status, "partial");

  // Failed writes: reported, and the fund is put back
  const fund = () => JSON.stringify([held().filter((h) => h[0] === "119247"), count("mf_transactions"), count("mf_sell_transactions")]);
  const newOrders = [csvRow(DSP, "BUY", order("2026-10-01", 10, 1000, "9")), csvRow(DSP, "SELL", order("2026-10-05", 60, 700, "10"))];
  for (const [label, method, table] of [
    ["lot insert", "POST", "mf_holdings"],
    ["lot reduction", "PATCH", "mf_holdings"],
    ["lot removal", "DELETE", "mf_holdings"],
    ["sale record", "POST", "mf_sell_transactions"],
  ]) {
    const was = fund();
    let refused = false; // refuse once, so that undoing can work
    db.refuse = (m, t) => !refused && m === method && t === table && (refused = true);
    r = await upload(newOrders);
    check(`route: failed ${label} is reported and undone`, [r.json.errors?.length, fund() === was], [1, true]);
  }
  db.refuse = (_m, t, body) => t === "mf_transactions" && JSON.stringify(body).includes("SELL");
  const was = fund();
  r = await upload(newOrders);
  check("route: failed ledger sale is reported and undone", [r.json.errors?.length, fund() === was], [1, true]);
  db.refuse = () => false;
  r = await upload(newOrders);
  check("route: the same file then imports", [r.json.errors, held().filter((h) => h[0] === "119247")], [[], [["119247", "2026-09-03", 70, 8750], ["119247", "2026-10-01", 10, 1000]]]);
}

async function deleteTests() {
  const { DELETE } = await import("@/app/api/mf/import/[id]/route");
  const remove = async (id: string) => {
    const res = await DELETE(new Request("http://test", { method: "DELETE" }), { params: { id } });
    return { status: res.status, json: await res.json() };
  };
  const row = (id: string, import_id: string, extra = {}) => ({ id, import_id, user_id: "u", owner: "geetha", scheme_code: "1", scheme_name: "Alpha Fund", ...extra });
  const sale = { trade_date: "2026-09-10", units: 50, amount: 6000, settlement_id: "s" };
  const beta = { scheme_code: "2", scheme_name: "Beta Fund", as_on_date: "2026-08-03" };
  const tables = () => ({
    mf_cas_imports: [{ id: "buys", user_id: "u" }, { id: "sales", user_id: "u" }, { id: "ledger-only", user_id: "u" }, { id: "other", user_id: "someone" }],
    mf_holdings: [row("h1", "buys", beta), row("h2", "sales", { as_on_date: "2026-08-03" })],
    mf_transactions: [
      row("t1", "buys", { transaction_type: "BUY", trade_date: "2026-08-03", ...beta }),
      row("t2", "sales", { transaction_type: "SELL", ...sale }),
      row("t3", "ledger-only", { transaction_type: "SELL", ...sale }),
    ],
    mf_sell_transactions: [row("s1", "sales", sale)],
    mf_sip_schedules: [],
  });
  const ids = (t: string) => db.tables[t].map((r) => r.id);
  const listed = [{ scheme_name: "Alpha Fund", trade_date: "2026-09-10", units: 50, amount: 6000 }];

  db = new FakeSupabase(tables());
  check("delete: import with a sale is refused, sale listed once", await remove("sales"), { status: 409, json: { error: HAS_SALES_MESSAGE, lock: { message: HAS_SALES_MESSAGE, sales: listed, purchases: [] } } });
  check("delete: a sale only in the ledger counts too", (await remove("ledger-only")).status, 409);
  check("delete: refusing writes nothing", [db.writes.length, JSON.stringify(db.tables) === JSON.stringify(tables())], [0, true]);
  check("delete: another user's import isn't found", (await remove("other")).status, 404);
  check("delete: import without sales", await remove("buys"), { status: 200, json: { deleted_holdings: 1, deleted_sip_schedules: 0 } });
  check("delete: only its own rows are gone", [ids("mf_cas_imports"), ids("mf_holdings"), ids("mf_transactions"), ids("mf_sell_transactions")], [["sales", "ledger-only", "other"], ["h2"], ["t2", "t3"], ["s1"]]);

  for (const table of ["mf_holdings", "mf_transactions", "mf_sell_transactions"]) {
    db = new FakeSupabase(tables());
    db.handle = ((real) => async (url: URL, init?: RequestInit) =>
      url.pathname.endsWith(`/${table}`) ? Response.json({ message: "down" }, { status: 400 }) : real(url, init))(db.handle.bind(db));
    check(`delete: nothing deleted when ${table} can't be read`, [(await remove("buys")).status, db.writes.length], [500, 0]);
  }

  // Purchases later sold, the sale being in another import
  const quant = { scheme_code: "153426", scheme_name: "Quant Arbitrage" };
  const bought = (import_id: string, trade_date: string, extra = {}) =>
    row(`t-${import_id}`, import_id, { ...quant, transaction_type: "BUY", trade_date, units: 45367.724, amount: 500000, settlement_id: "2627088", ...extra });
  const lot = (import_id: string, as_on_date: string, extra = {}) =>
    row(`h-${import_id}`, import_id, { ...quant, as_on_date, units: 20367.724, invested_amount: 224473.72, settlement_id: "2627088", ...extra });
  const sold = { ...quant, trade_date: "2026-09-09", units: 25000, amount: 277004.73, settlement_id: "2026170" };
  const start = (holdings: Record<string, unknown>[], transactions: Record<string, unknown>[]) => {
    db = new FakeSupabase({
      mf_cas_imports: ["aug", "sep", "late", "praveen"].map((id) => ({ id, user_id: "u" })),
      mf_holdings: holdings,
      mf_transactions: [...transactions, row("t-sep", "sep", { ...sold, transaction_type: "SELL" })],
      mf_sell_transactions: [row("s-sep", "sep", sold)],
      mf_sip_schedules: [],
    });
  };
  const listedSale = { scheme_name: "Quant Arbitrage", trade_date: "2026-09-09", units: 25000, amount: 277004.73 };
  const lock = {
    message: LATER_SOLD_MESSAGE,
    sales: [],
    purchases: [{ scheme_name: "Quant Arbitrage", trade_date: "2026-08-07", units: 45367.724, sales: [listedSale] }],
  };

  start([lot("aug", "2026-08-07")], [bought("aug", "2026-08-07")]);
  check("locks: Quant Arbitrage purchase is refused, with fund, date and sale", await remove("aug"), { status: 409, json: { error: LATER_SOLD_MESSAGE, lock } });
  check("locks: refusing writes nothing", db.writes.length, 0);
  start([], [bought("aug", "2026-08-07")]);
  check("locks: a fully sold lot is refused", (await remove("aug")).status, 409);
  start([lot("aug", "2026-08-07")], []);
  check("locks: a held lot missing from the ledger is refused", (await remove("aug")).status, 409);
  start([], [bought("aug", "2026-09-09")]);
  check("locks: a purchase on the day of the sale is refused", (await remove("aug")).status, 409);
  start([lot("aug", "2026-08-07")], [bought("aug", "2026-08-07", { scheme_code: "manual-1" })]);
  db.tables.mf_holdings[0].import_id = null;
  check("locks: a manual-* ledger purchase is refused", (await remove("aug")).status, 409);
  start([], [bought("aug", "2026-08-07")]);
  db.tables.mf_sell_transactions[0].import_id = null;
  db.tables.mf_transactions = db.tables.mf_transactions.filter((t) => t.transaction_type === "BUY");
  check("locks: a sale not tied to an import counts", (await remove("aug")).status, 409);
  start([], [...Array.from({ length: 1000 }, (_, i) => row(`f${i}`, "late", { ...beta, transaction_type: "BUY", trade_date: "2026-08-03" })), bought("aug", "2026-08-07")]);
  check("locks: purchases past the 1,000-row limit are seen", (await remove("aug")).status, 409);

  const p = { owner: "praveen" };
  start([lot("aug", "2026-08-07"), lot("praveen", "2026-08-07", p)], [bought("aug", "2026-08-07"), bought("praveen", "2026-08-07", p)]);
  check("locks: the other owner's same fund is deleted", [(await remove("praveen")).status, ids("mf_holdings")], [200, ["h-aug"]]);
  start([lot("late", "2026-09-10")], [bought("late", "2026-09-10")]);
  check("locks: a purchase after the sale is deleted", [(await remove("late")).status, ids("mf_transactions")], [200, ["t-sep"]]);
  start([lot("late", "2026-08-03", beta)], [bought("late", "2026-08-03", beta)]);
  check("locks: an import with no sold funds is deleted", await remove("late"), { status: 200, json: { deleted_holdings: 1, deleted_sip_schedules: 0 } });
}

async function backfillTests() {
  const { POST } = await import("@/app/api/mf/transactions/backfill/route");
  db = new FakeSupabase({});
  const res = await POST();
  check("backfill: 410 Gone, database not called", [res.status, db.rpcs, db.writes], [410, [], []]);
  check("backfill: no button in Settings", /backfill/i.test(readFileSync("src/app/settings/SettingsClient.tsx", "utf8")), false);
}

plannerTests();
routeTests()
  .then(deleteTests)
  .then(backfillTests)
  .catch((err) => {
    failures++;
    console.log("FAIL  route tests threw:", err);
  })
  .finally(() => {
    console.log(failures === 0 ? "\nAll passed" : `\n${failures} failed`);
    process.exit(failures === 0 ? 0 : 1);
  });
