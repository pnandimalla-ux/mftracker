// Decides what a Coin import changes, one fund (owner + scheme code) at a
// time. Pure: no database access, so the confirm route, the preview and
// scripts/check-import.ts all get the same answer from the same data.

export type ImportMode = "skip" | "add_lots" | "replace";

export interface SavedLot {
  id: string;
  owner: string;
  scheme_code: string;
  scheme_name: string;
  units: number;
  invested_amount: number;
  as_on_date: string;
  settlement_id: string | null;
}

// A purchase or sale as first recorded, before any later sale reduced it.
export interface LedgerOrder {
  owner: string;
  scheme_code: string | null;
  scheme_name: string;
  trade_date: string;
  units: number;
  amount: number;
  settlement_id: string | null;
  import_id?: string | null;
}

export interface CsvOrder {
  trade_date: string;
  units: number;
  amount: number;
  settlement_id?: string | null;
}

export interface CsvFund<B extends CsvOrder = CsvOrder, S extends CsvOrder = CsvOrder> {
  owner: string;
  isin: string;
  scheme_name: string;
  // Null when the ISIN couldn't be matched to a code: always blocked.
  scheme_code: string | null;
  buys: B[];
  sells: S[];
}

export interface SavedState {
  lots: SavedLot[];
  ledgerBuys: LedgerOrder[];
  // Sales are recorded in two tables (mf_transactions and
  // mf_sell_transactions); one found in either has been applied.
  ledgerSells: LedgerOrder[];
  recordedSells: LedgerOrder[];
}

export interface Reduction {
  trade_date: string;
  units: number;
  units_left: number;
}

export interface FundPlan<B extends CsvOrder = CsvOrder, S extends CsvOrder = CsvOrder> {
  owner: string;
  isin: string;
  scheme_name: string;
  scheme_code: string | null;
  // Why nothing is imported for this fund, or null.
  blocked: string | null;
  warning: string | null;
  // Already held and left alone ("skip").
  skipped: boolean;
  units_before: number;
  units_bought: number;
  units_sold: number;
  units_after: number;
  // Lots to insert, with what's left of each after this file's sales.
  inserts: { buy: B; units: number; invested_amount: number }[];
  // Purchases the ledger doesn't have yet. Includes ones sold in this file.
  ledger_buys: B[];
  // Saved lots to reduce; zero units means delete.
  lot_changes: { lot: SavedLot; units: number; invested_amount: number }[];
  // Sales applied, and the lots each one reduces. `record` is false for one
  // that's already recorded and only replayed.
  sells: { sell: S; record: boolean; reductions: Reduction[] }[];
  buys_already_saved: number;
  sells_already_saved: number;
  buys_ignored: number;
  sells_ignored: number;
}

const MATCH_UNITS = 0.0006; // saved to 4 decimals
const MATCH_AMOUNT = 0.011;
const ZERO_UNITS = 0.001; // Coin reports 3 decimals
const BALANCE_TOLERANCE = 0.01;

const round = (n: number, digits: number) => Number(n.toFixed(digits));
const sumUnits = (rows: { units: number }[]) => rows.reduce((sum, r) => sum + r.units, 0);
const fmt = (n: number) => String(round(n, 3));
const day = (iso: string) => iso.slice(0, 10);
const settlement = (o: { settlement_id?: string | null }) => (o.settlement_id ?? "").trim();

export const fundKey = (owner: string, schemeCode: string | null) => `${owner}|${schemeCode ?? ""}`;

// Settlement ID alone isn't an identity: a fund can have several orders under
// one (real case: two T.I.G.E.R. purchases under 2026170).
function sameOrder(a: CsvOrder, b: CsvOrder): boolean {
  return (
    day(a.trade_date) === day(b.trade_date) &&
    Math.abs(a.units - b.units) < MATCH_UNITS &&
    Math.abs(a.amount - b.amount) < MATCH_AMOUNT
  );
}
const sameSettlement = (a: CsvOrder, b: CsvOrder) => settlement(a) === settlement(b);
// A lot added by hand has no settlement ID.
const settlementMissing = (a: CsvOrder, b: CsvOrder) => !settlement(a) || !settlement(b);

// A saved lot that a sale has already reduced: same day and settlement, fewer
// units, at the same cost per unit (a sale reduces both in proportion).
function isReducedCopy(lot: CsvOrder, order: CsvOrder): boolean {
  if (day(lot.trade_date) !== day(order.trade_date) || !sameSettlement(lot, order)) return false;
  if (lot.units <= 0 || lot.units >= order.units) return false;
  const cost = order.amount / order.units;
  return Math.abs(lot.amount / lot.units - cost) <= cost * 0.001 + 0.01 / lot.units;
}

type Test = (a: CsvOrder, b: CsvOrder) => boolean;
const EXACT: Test[] = [
  (a, b) => sameOrder(a, b) && sameSettlement(a, b),
  (a, b) => sameOrder(a, b) && settlementMissing(a, b),
];

// Pairs rows one to one, trying the strictest test first, so two identical
// orders need two saved copies. Returns the rows of each side left unpaired.
function pair<A extends CsvOrder, B extends CsvOrder>(as: A[], bs: B[], tests: Test[]): { as: A[]; bs: B[] } {
  let restA = as;
  const restB = [...bs];
  for (const test of tests) {
    restA = restA.filter((a) => {
      const at = restB.findIndex((b) => test(a, b));
      if (at === -1) return true;
      restB.splice(at, 1);
      return false;
    });
  }
  return { as: restA, bs: restB };
}

// Orders from several exports, each order once. Overlapping date ranges
// repeat an order across files, while two identical orders in one file are
// two orders — so keep the most copies any single file has.
export function mergeOrders<T extends CsvOrder>(files: T[][]): T[] {
  const merged: T[] = [];
  for (const orders of files) {
    merged.push(...pair(orders, merged, EXACT).as);
  }
  return merged.sort((a, b) => a.trade_date.localeCompare(b.trade_date));
}

interface WorkingLot {
  date: string;
  units: number;
  invested: number;
  saved?: SavedLot;
}

// Takes each sale out of the oldest lots bought on or before its date.
// Returns null, leaving `lots` part-changed, if there aren't enough units.
function applySells<S extends CsvOrder>(
  lots: WorkingLot[],
  sells: S[]
): { applied: { sell: S; reductions: Reduction[] }[] } | { oversold: S; available: number } {
  const oldestFirst = [...lots].sort((a, b) => a.date.localeCompare(b.date));
  const applied: { sell: S; reductions: Reduction[] }[] = [];
  for (const sell of [...sells].sort((a, b) => a.trade_date.localeCompare(b.trade_date))) {
    const eligible = oldestFirst.filter((l) => l.date <= day(sell.trade_date) && l.units > 0);
    const available = sumUnits(eligible);
    if (sell.units > available + ZERO_UNITS) return { oversold: sell, available };
    let remaining = sell.units;
    const reductions: Reduction[] = [];
    for (const lot of eligible) {
      if (remaining < ZERO_UNITS / 2) break;
      const left = lot.units - remaining < ZERO_UNITS ? 0 : lot.units - remaining;
      const taken = lot.units - left;
      lot.invested = left === 0 ? 0 : (lot.invested * left) / lot.units;
      lot.units = left;
      remaining -= taken;
      reductions.push({ trade_date: lot.date, units: round(taken, 4), units_left: round(left, 4) });
    }
    applied.push({ sell, reductions });
  }
  return { applied };
}

function planFund<B extends CsvOrder, S extends CsvOrder>(
  fund: CsvFund<B, S>,
  state: SavedState,
  mode: ImportMode
): FundPlan<B, S> {
  const held = sumUnits(state.lots);
  const plan: FundPlan<B, S> = {
    owner: fund.owner,
    isin: fund.isin,
    scheme_name: fund.scheme_name,
    scheme_code: fund.scheme_code,
    blocked: null,
    warning: null,
    skipped: false,
    units_before: round(held, 4),
    units_bought: 0,
    units_sold: 0,
    units_after: round(held, 4),
    inserts: [],
    ledger_buys: [],
    lot_changes: [],
    sells: [],
    buys_already_saved: 0,
    sells_already_saved: 0,
    buys_ignored: 0,
    sells_ignored: 0,
  };
  const block = (reason: string): FundPlan<B, S> => ({ ...plan, blocked: reason });
  if (!fund.scheme_code) return block("its scheme code couldn't be verified, so there is nothing to match the sale to");

  // What's already saved. A held lot normally has its purchase in the ledger;
  // only one that doesn't is matched to the file directly.
  const asOrder = (l: SavedLot) => ({
    lot: l,
    trade_date: l.as_on_date,
    units: l.units,
    amount: l.invested_amount,
    settlement_id: l.settlement_id,
  });
  const ledger = pair(fund.buys, state.ledgerBuys, EXACT);
  const lotsNotInLedger = pair(state.lots.map(asOrder), state.ledgerBuys, [...EXACT, isReducedCopy]).as;
  const byHolding = pair(ledger.as, lotsNotInLedger, [...EXACT, (csv, lot) => isReducedCopy(lot, csv)]);
  const newBuys = byHolding.as;

  const otherSells = pair(state.recordedSells, state.ledgerSells, EXACT).as;
  const savedSells = [...state.ledgerSells, ...otherSells];
  const sells = pair(fund.sells, savedSells, EXACT);
  const newSells = new Set(sells.as);
  plan.buys_already_saved = fund.buys.length - newBuys.length;
  plan.sells_already_saved = fund.sells.length - newSells.size;

  if (mode === "skip" && state.lots.length > 0) {
    return { ...plan, skipped: true, buys_ignored: newBuys.length, sells_ignored: newSells.size };
  }

  const ledgerBalance = sumUnits(state.ledgerBuys) - sumUnits(savedSells);
  const balanced = Math.abs(held - ledgerBalance) <= BALANCE_TOLERANCE;
  // The fund's imports were deleted but its sales are still on record: its
  // purchases are coming back whole, so the sales have to be applied again.
  const rebuilding =
    mode !== "replace" && state.lots.length === 0 && state.ledgerBuys.length === 0 && savedSells.length > 0 && newBuys.length > 0;

  if (mode === "replace") {
    const missing = ledger.bs.length + byHolding.bs.length;
    if (missing > 0) {
      return block(`Replace needs the full history: ${missing} saved purchase(s) aren't in this file`);
    }
    if (sells.bs.length > 0) {
      return block(`Replace needs the full history: ${sells.bs.length} saved sale(s) aren't in this file`);
    }
  }
  if (!balanced && !rebuilding) {
    plan.warning = `Saved units (${fmt(held)}) don't match its recorded purchases minus sales (${fmt(ledgerBalance)})`;
    if (newSells.size > 0) return block(`${plan.warning}, so a new sale can't be applied safely`);
  }

  if (rebuilding && sells.bs.length > 0) {
    return block(`${sells.bs.length} saved sale(s) of this fund aren't in this file. Import its full history in one go`);
  }

  const replay = mode === "replace" || rebuilding;
  const buys = mode === "replace" ? fund.buys : newBuys;
  const sellsToApply = replay ? fund.sells : sells.as;
  const incoming = buys.map((buy) => ({ buy, date: day(buy.trade_date), units: buy.units, invested: buy.amount }));
  const kept: WorkingLot[] =
    mode === "replace"
      ? []
      : state.lots.map((l) => ({ date: day(l.as_on_date), units: l.units, invested: l.invested_amount, saved: l }));
  const result = applySells([...kept, ...incoming], sellsToApply);
  if ("oversold" in result) {
    const { oversold, available } = result;
    return block(
      `older purchases are missing: ${fmt(oversold.units)} units were sold on ${day(oversold.trade_date)}, but only ${fmt(available)} bought by then are available`
    );
  }

  const ledgerBuys = mode === "replace" ? ledger.as : newBuys;
  const after = sumUnits(kept) + sumUnits(incoming);
  const ledgerAfter = ledgerBalance + sumUnits(ledgerBuys) - sumUnits(sells.as);
  if ((balanced || rebuilding) && Math.abs(after - ledgerAfter) > BALANCE_TOLERANCE) {
    return block(
      `it would end at ${fmt(after)} units, but its recorded purchases minus sales come to ${fmt(ledgerAfter)}`
    );
  }

  return {
    ...plan,
    units_bought: round(sumUnits(buys), 4),
    units_sold: round(sumUnits(sellsToApply), 4),
    units_after: round(after, 4),
    inserts: incoming
      .filter((l) => l.units > 0)
      .map((l) => ({ buy: l.buy, units: round(l.units, 4), invested_amount: round(l.invested, 2) })),
    ledger_buys: ledgerBuys,
    lot_changes:
      mode === "replace"
        ? state.lots.map((lot) => ({ lot, units: 0, invested_amount: 0 }))
        : kept
            .filter((l) => l.units !== l.saved!.units)
            .map((l) => ({ lot: l.saved!, units: round(l.units, 4), invested_amount: round(l.invested, 2) })),
    sells: result.applied.map((a) => ({ ...a, record: newSells.has(a.sell) })),
  };
}

export function planImport<B extends CsvOrder, S extends CsvOrder>(
  funds: CsvFund<B, S>[],
  state: SavedState,
  mode: ImportMode
): FundPlan<B, S>[] {
  const merged = new Map<string, CsvFund<B, S>>();
  for (const f of funds) {
    const key = f.scheme_code ? fundKey(f.owner, f.scheme_code) : `${f.owner}|isin:${f.isin}`;
    const existing = merged.get(key);
    if (existing) {
      existing.buys.push(...f.buys);
      existing.sells.push(...f.sells);
    } else {
      merged.set(key, { ...f, buys: [...f.buys], sells: [...f.sells] });
    }
  }
  return Array.from(merged.values()).map((fund) => {
    const ofFund = <T extends { owner: string; scheme_code: string | null }>(rows: T[]) =>
      rows.filter((r) => r.owner === fund.owner && r.scheme_code === fund.scheme_code);
    return planFund(
      fund,
      {
        lots: ofFund(state.lots),
        ledgerBuys: ofFund(state.ledgerBuys),
        ledgerSells: ofFund(state.ledgerSells),
        recordedSells: ofFund(state.recordedSells),
      },
      mode
    );
  });
}

// Whether carrying out the plan would write anything.
export function planHasChanges(p: FundPlan): boolean {
  return p.inserts.length > 0 || p.ledger_buys.length > 0 || p.lot_changes.length > 0 || p.sells.length > 0;
}
