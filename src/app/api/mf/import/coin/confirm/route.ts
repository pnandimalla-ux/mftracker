import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/service";
import { fetchSchemeMeta, refreshNavCache } from "@/lib/mfapi";
import { syncNewFund } from "@/lib/peers/tier3Sync";
import { isRealSchemeCode } from "@/lib/peers/peerSync";
import { derivePeerGroup } from "@/lib/peers/peerGroup";
import { CATEGORY_OPTIONS } from "@/lib/categoryOptions";
import {
  loadSavedState,
  resolveMissingSchemeCodes,
  toCsvFunds,
  withRealCodes,
  type SavedLotRow,
} from "@/lib/importData";
import { planHasChanges, planImport, type FundPlan, type ImportMode } from "@/lib/importPlan";
import { findSchemeConflicts } from "@/lib/schemeConflicts";
import { PENDING_MATCH_DAYS, reconcilePending, type PendingRowLike, type SettleEvidence } from "@/lib/pendingMatch";

export const maxDuration = 60;

// mfapi.in lookups at a time.
const META_CONCURRENCY = 5;

type Owner = "praveen" | "geetha";

interface ConfirmLot {
  trade_date: string;
  amount: number;
  units: number;
  nav: number;
  lot_type: "sip" | "lumpsum";
  settlement_id?: string;
  order_tag?: string | null;
  ordered_at?: string | null;
}

interface ConfirmFund {
  isin: string;
  scheme_code: string | null;
  scheme_name: string;
  owner: Owner;
  category: string;
  amc: string | null;
  lots: ConfirmLot[];
}

interface ConfirmSell {
  isin: string;
  scheme_code: string | null;
  scheme_name: string;
  owner: Owner;
  trade_date: string;
  amount: number;
  units: number;
  settlement_id: string | null;
}

type Plan = FundPlan<ConfirmLot, ConfirmSell>;
type ServiceClient = ReturnType<typeof createServiceClient>;

interface PendingOrderInput {
  isin: string;
  scheme_code: string | null;
  scheme_name: string;
  owner: Owner;
  category: string | null;
  lot_type: "sip" | "lumpsum";
  amount: number;
  trade_date: string;
  ordered_at: string | null;
  remarks: string | null;
}

interface CancelledOrderInput {
  isin: string;
  owner: Owner;
  amount: number;
  trade_date: string;
  lot_type: "sip" | "lumpsum";
  order_tag: string | null;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PENDING_CONFLICT_KEY = "user_id,owner,isin,trade_date,amount,lot_type";

function isoToUtcMs(iso: string): number {
  const [y, m, d] = iso.split("-").map(Number);
  return Date.UTC(y, m - 1, d);
}

function shiftIsoDays(iso: string, days: number): string {
  return new Date(isoToUtcMs(iso) + days * 86400000).toISOString().slice(0, 10);
}

function textOrNull(raw: unknown): string | null {
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

function parseOwner(raw: unknown): Owner | null {
  return raw === "praveen" || raw === "geetha" ? raw : null;
}

// Null if any order in it is unusable: importing the rest would leave a hole
// in the fund's history.
function parseFund(raw: Record<string, unknown>): ConfirmFund | null {
  const owner = parseOwner(raw?.owner);
  const schemeName = textOrNull(raw?.scheme_name);
  const category = textOrNull(raw?.category);
  if (!owner || !schemeName || !category || !CATEGORY_OPTIONS.includes(category)) return null;
  if (!Array.isArray(raw.lots) || raw.lots.length === 0) return null;
  const lots: ConfirmLot[] = [];
  for (const l of raw.lots as Record<string, unknown>[]) {
    const [amount, units, nav] = [Number(l?.amount), Number(l?.units), Number(l?.nav)];
    if (!(amount > 0) || !(units > 0) || !(nav > 0) || !ISO_DATE_RE.test(String(l.trade_date))) return null;
    lots.push({
      trade_date: String(l.trade_date),
      amount,
      units,
      nav,
      lot_type: l.lot_type === "sip" ? "sip" : "lumpsum",
      settlement_id: textOrNull(l.settlement_id) ?? "",
      order_tag: textOrNull(l.order_tag),
      ordered_at: textOrNull(l.ordered_at),
    });
  }
  return {
    isin: textOrNull(raw.isin) ?? "",
    scheme_code: textOrNull(raw.scheme_code),
    scheme_name: schemeName,
    owner,
    category,
    amc: textOrNull(raw.amc),
    lots,
  };
}

function parseSell(raw: Record<string, unknown>): ConfirmSell | null {
  const owner = parseOwner(raw?.owner);
  const schemeName = textOrNull(raw?.scheme_name);
  const [amount, units] = [Number(raw?.amount), Number(raw?.units)];
  if (!owner || !schemeName || !(units > 0) || !(amount >= 0) || !ISO_DATE_RE.test(String(raw.trade_date))) return null;
  return {
    isin: textOrNull(raw.isin) ?? "",
    scheme_code: textOrNull(raw.scheme_code),
    scheme_name: schemeName,
    owner,
    trade_date: String(raw.trade_date),
    amount,
    units,
    settlement_id: textOrNull(raw.settlement_id),
  };
}

function parsePendingOrders(raw: unknown): PendingOrderInput[] {
  if (!Array.isArray(raw)) return [];
  const out: PendingOrderInput[] = [];
  for (const r of raw as Record<string, unknown>[]) {
    if (!r || typeof r !== "object") continue;
    const owner = r.owner === "praveen" || r.owner === "geetha" ? r.owner : null;
    const isin = typeof r.isin === "string" ? r.isin.trim() : "";
    const schemeName = typeof r.scheme_name === "string" ? r.scheme_name.trim() : "";
    const amount = Number(r.amount);
    const tradeDate = typeof r.trade_date === "string" ? r.trade_date.trim() : "";
    const lotType = r.lot_type === "sip" || r.lot_type === "lumpsum" ? r.lot_type : null;
    if (!owner || !isin || !schemeName || !lotType) continue;
    if (!Number.isFinite(amount) || amount <= 0 || !ISO_DATE_RE.test(tradeDate)) continue;
    out.push({
      isin,
      scheme_code: typeof r.scheme_code === "string" && r.scheme_code.trim() ? r.scheme_code.trim() : null,
      scheme_name: schemeName,
      owner,
      category: typeof r.category === "string" && r.category.trim() ? r.category.trim() : null,
      lot_type: lotType,
      amount,
      trade_date: tradeDate,
      ordered_at: typeof r.ordered_at === "string" && r.ordered_at.trim() ? r.ordered_at.trim() : null,
      remarks: typeof r.remarks === "string" && r.remarks.trim() ? r.remarks.trim() : null,
    });
  }
  return out;
}

function parseCancelledOrders(raw: unknown): CancelledOrderInput[] {
  if (!Array.isArray(raw)) return [];
  const out: CancelledOrderInput[] = [];
  for (const r of raw as Record<string, unknown>[]) {
    if (!r || typeof r !== "object") continue;
    const owner = r.owner === "praveen" || r.owner === "geetha" ? r.owner : null;
    const isin = typeof r.isin === "string" ? r.isin.trim() : "";
    const amount = Number(r.amount);
    const tradeDate = typeof r.trade_date === "string" ? r.trade_date.trim() : "";
    const lotType = r.lot_type === "sip" || r.lot_type === "lumpsum" ? r.lot_type : "lumpsum";
    const source = textOrNull(r.sip_source);
    if (!owner || !isin || !Number.isFinite(amount) || amount <= 0 || !ISO_DATE_RE.test(tradeDate)) continue;
    out.push({ isin, owner, amount, trade_date: tradeDate, lot_type: lotType, order_tag: source === "untagged" ? null : source });
  }
  return out;
}

interface PendingPlan {
  enabled: boolean;
  clearIds: string[];
  newPending: PendingOrderInput[];
  remainingExistingAmount: number;
}

interface SavedPending extends PendingRowLike {
  id: string;
}

interface PendingState {
  existing: SavedPending[];
  holdingsEvidence: SettleEvidence[];
}

// Saved pending orders, and the saved lots that may show they've settled.
// If mf_pending_orders doesn't exist yet (migration_010 not run) the whole
// feature is skipped so regular imports keep working.
async function loadPendingState(
  serviceClient: ServiceClient,
  userId: string,
  incoming: PendingOrderInput[]
): Promise<PendingState | null> {
  const { data: existingRaw, error: existingError } = await serviceClient
    .from("mf_pending_orders")
    .select("id, owner, isin, scheme_code, amount, trade_date, lot_type")
    .eq("user_id", userId);
  if (existingError) {
    console.error("mf_pending_orders unavailable — skipping pending orders (run migration_010?):", existingError.message);
    return null;
  }
  const existing = (existingRaw ?? []).map((r) => ({
    id: r.id as string,
    owner: r.owner as string,
    isin: (r.isin as string | null) ?? null,
    scheme_code: (r.scheme_code as string | null) ?? null,
    amount: Number(r.amount),
    trade_date: String(r.trade_date).slice(0, 10),
    lot_type: r.lot_type as string,
  }));

  // (c) COMPLETE lots already in mf_holdings — an order that settled in an
  // earlier import must not linger as pending.
  const holdingsEvidence: SettleEvidence[] = [];
  const allDates = [...existing.map((p) => p.trade_date), ...incoming.map((p) => p.trade_date)].sort();
  if (allDates.length > 0) {
    const { data: lots, error: lotsError } = await serviceClient
      .from("mf_holdings")
      .select("owner, scheme_code, invested_amount, as_on_date, lot_type")
      .eq("user_id", userId)
      .gte("as_on_date", shiftIsoDays(allDates[0], -PENDING_MATCH_DAYS));
    if (lotsError) {
      console.error("Failed to load holdings for pending reconciliation:", lotsError.message);
    }
    for (const l of lots ?? []) {
      holdingsEvidence.push({
        owner: l.owner as Owner,
        scheme_code: (l.scheme_code as string | null) ?? null,
        isin: null,
        amount: Number(l.invested_amount),
        trade_date: String(l.as_on_date).slice(0, 10),
        lot_type: (l.lot_type as string | null) ?? null,
      });
    }
  }

  return { existing, holdingsEvidence };
}

// Works out which saved pending orders have settled or been cancelled, and
// which incoming PROCESSING orders are genuinely new. `funds` must leave out
// any fund that isn't imported, or its settled orders would vanish from both
// places.
function planPendingOrders(
  state: PendingState | null,
  funds: ConfirmFund[],
  incoming: PendingOrderInput[],
  cancelled: CancelledOrderInput[]
): PendingPlan {
  if (!state) return { enabled: false, clearIds: [], newPending: [], remainingExistingAmount: 0 };

  // (a) Every COMPLETE BUY lot in this request — inserted or skipped as an
  // already-imported duplicate — plus every FAILED / CANCELLED order.
  const csvEvidence: SettleEvidence[] = [];
  for (const f of funds) {
    for (const lot of f.lots) {
      csvEvidence.push({
        owner: f.owner,
        scheme_code: f.scheme_code,
        isin: f.isin || null,
        amount: Number(lot.amount),
        trade_date: lot.trade_date,
        lot_type: lot.lot_type ?? null,
        order_tag: textOrNull(lot.order_tag),
      });
    }
  }
  for (const c of cancelled) {
    csvEvidence.push({ owner: c.owner, scheme_code: null, isin: c.isin, amount: c.amount, trade_date: c.trade_date, lot_type: c.lot_type, order_tag: c.order_tag });
  }

  // (b) Incoming PROCESSING orders, minus any already settled / cancelled
  // and any already stored, come back as newPending.
  const { settled, newPending } = reconcilePending(state.existing, incoming, csvEvidence, state.holdingsEvidence);
  const clearSet = new Set(settled.map((p) => p.id));
  return {
    enabled: true,
    clearIds: Array.from(clearSet),
    newPending,
    remainingExistingAmount: state.existing.filter((p) => !clearSet.has(p.id)).reduce((sum, p) => sum + p.amount, 0),
  };
}

// Name of the uploaded CSV(s) as sent by the client ("a.csv, b.csv" for a
// multi-file upload). Any directory part is dropped from each name; rows
// imported before this was tracked carry DEFAULT_IMPORT_FILENAME.
const DEFAULT_IMPORT_FILENAME = "Zerodha Coin order history";
function cleanImportFilename(raw: unknown): string {
  if (typeof raw !== "string") return DEFAULT_IMPORT_FILENAME;
  const cleaned = raw
    .split(",")
    .map((part) => part.trim().split(/[\\/]/).pop() ?? "")
    .filter(Boolean)
    .join(", ")
    .slice(0, 200)
    .trim();
  return cleaned || DEFAULT_IMPORT_FILENAME;
}

// What a fund's rows need beyond the order itself.
interface FundDetails {
  category: string;
  amc: string | null;
  mf_api_category: string | null;
  peer_group: string | null;
}

// Carries out one fund's plan. There is no database transaction across these
// calls, so each step queues its own undo: if a later one fails, the fund is
// put back as it was. Sales are recorded last, once their lots are changed.
// Returns an error message, or null if everything was written.
async function writePlan(
  client: ServiceClient,
  userId: string,
  plan: Plan,
  details: FundDetails | undefined,
  importId: string | null
): Promise<string | null> {
  const undo: (() => PromiseLike<{ error: { message: string } | null }>)[] = [];
  const insertRows = async (table: string, rows: Record<string, unknown>[]) => {
    if (rows.length === 0) return;
    const { data, error } = await client.from(table).insert(rows).select("id");
    if (error) throw new Error(`couldn't save to ${table}: ${error.message}`);
    const ids = (data ?? []).map((r) => r.id as string);
    undo.push(() => client.from(table).delete().in("id", ids));
  };
  const common = {
    user_id: userId,
    import_id: importId,
    owner: plan.owner,
    scheme_code: plan.scheme_code,
    scheme_name: plan.scheme_name,
  };

  try {
    if (plan.inserts.length + plan.ledger_buys.length > 0 && !details) throw new Error("its details are missing");
    await insertRows(
      "mf_holdings",
      plan.inserts.map(({ buy, units, invested_amount }) => ({
        ...common,
        ...details,
        units,
        avg_nav: buy.nav,
        invested_amount,
        as_on_date: buy.trade_date,
        lot_type: buy.lot_type,
        settlement_id: buy.settlement_id,
        order_tag: buy.order_tag,
        ordered_at: buy.ordered_at,
      }))
    );
    // The ledger keeps each purchase as placed, whatever was sold since.
    await insertRows(
      "mf_transactions",
      plan.ledger_buys.map((buy) => ({
        ...common,
        category: details?.category,
        transaction_type: "BUY",
        lot_type: buy.lot_type,
        amount: buy.amount,
        units: buy.units,
        nav: buy.nav,
        trade_date: buy.trade_date,
        settlement_id: buy.settlement_id,
        order_tag: buy.order_tag,
        ordered_at: buy.ordered_at,
      }))
    );
    for (const { lot, units, invested_amount } of plan.lot_changes) {
      const row = (lot as SavedLotRow).row;
      const lots = client.from("mf_holdings");
      // Matching on the units read earlier catches a lot changed meanwhile.
      const { data, error } = await (units > 0 ? lots.update({ units, invested_amount }) : lots.delete())
        .eq("id", lot.id)
        .eq("user_id", userId)
        .eq("units", lot.units)
        .select("id");
      if (error) throw new Error(`couldn't change the lot of ${lot.as_on_date}: ${error.message}`);
      if (data?.length !== 1) throw new Error(`the lot of ${lot.as_on_date} changed during the import`);
      undo.push(() => client.from("mf_holdings").upsert(row));
    }
    const newSells = plan.sells.filter((s) => s.record).map((s) => s.sell);
    const sellRow = (s: ConfirmSell) => ({
      ...common,
      units: s.units,
      amount: s.amount,
      trade_date: s.trade_date,
      settlement_id: s.settlement_id,
    });
    await insertRows("mf_sell_transactions", newSells.map(sellRow));
    await insertRows(
      "mf_transactions",
      newSells.map((s) => ({
        ...sellRow(s),
        category: null,
        transaction_type: "SELL",
        lot_type: null,
        nav: s.amount / s.units,
      }))
    );
    return null;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    const failedUndos: string[] = [];
    for (const step of undo.reverse()) {
      const { error } = await step();
      if (error) failedUndos.push(error.message);
    }
    return failedUndos.length === 0
      ? `${reason}. Nothing was changed for this fund.`
      : `${reason}. It could NOT be put back fully (${failedUndos.join("; ")}) — check its lots before importing again.`;
  }
}

const ownerName = (owner: string) => (owner === "praveen" ? "Praveen" : "Geetha");

export async function POST(request: Request) {
  try {
    const supabase = createClient();

    const {
      data: { user },
    } = await supabase.auth.getUser();

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }

    const { funds, duplicate_action, check_only, sells, pending_orders, cancelled_orders, filename } = body as {
      filename?: unknown;
      funds?: unknown;
      duplicate_action?: unknown;
      check_only?: unknown;
      sells?: unknown;
      pending_orders?: unknown;
      cancelled_orders?: unknown;
    };

    const importFilename = cleanImportFilename(filename);
    const validPending = parsePendingOrders(pending_orders);
    const validCancelled = parseCancelledOrders(cancelled_orders);

    if (!Array.isArray(funds) || (sells !== undefined && !Array.isArray(sells))) {
      return NextResponse.json({ error: "Invalid funds or sells" }, { status: 400 });
    }
    const validFunds: ConfirmFund[] = [];
    const validSells: ConfirmSell[] = [];
    for (const raw of funds as Record<string, unknown>[]) {
      const fund = parseFund(raw);
      if (!fund) {
        return NextResponse.json(
          { error: `Nothing was imported: ${textOrNull(raw?.scheme_name) ?? "a fund"} has missing or invalid details` },
          { status: 400 }
        );
      }
      validFunds.push(fund);
    }
    for (const raw of (sells ?? []) as Record<string, unknown>[]) {
      const sell = parseSell(raw);
      if (!sell) {
        return NextResponse.json(
          { error: `Nothing was imported: a sale of ${textOrNull(raw?.scheme_name) ?? "a fund"} has missing or invalid details` },
          { status: 400 }
        );
      }
      validSells.push(sell);
    }
    if (validFunds.length === 0 && validSells.length === 0 && validPending.length === 0 && validCancelled.length === 0) {
      return NextResponse.json({ error: "At least one fund is required" }, { status: 400 });
    }

    // Lots and sales are planned here from what's saved now; nothing the
    // browser says about the outcome is used.
    const serviceClient = createServiceClient();
    const saved = await loadSavedState(serviceClient, user.id);
    await resolveMissingSchemeCodes(validFunds, saved.lots, true);
    await resolveMissingSchemeCodes([...validPending, ...validSells], saved.lots, false);
    const conflicts = findSchemeConflicts([...validFunds, ...validPending, ...validSells], saved.lots);
    const csvFunds = toCsvFunds(validFunds, validSells);
    const planFrom = (state: typeof saved, mode: ImportMode): Plan[] =>
      planImport(csvFunds, withRealCodes(state, validFunds), mode);

    if (check_only) {
      return NextResponse.json({
        conflicts,
        plans: {
          skip: planFrom(saved, "skip"),
          add_lots: planFrom(saved, "add_lots"),
          replace: planFrom(saved, "replace"),
        },
      });
    }

    if (conflicts.length > 0) {
      const list = conflicts
        .map((c) => `${c.scheme_name} (saved as ${c.saved_codes.join(", ")}, this CSV: ${c.scheme_code ?? "not verified"})`)
        .join("; ");
      return NextResponse.json(
        { error: `Nothing was imported. Already saved under a different scheme code: ${list}`, conflicts },
        { status: 409 }
      );
    }

    const mode: ImportMode = duplicate_action === "skip" || duplicate_action === "replace" ? duplicate_action : "add_lots";

    // Precise peer comparison bucket, derived from mfapi.in's own category
    // string + the fund name (e.g. splits "Sectoral/Thematic" into
    // "Sectoral - MNC" vs "Sectoral - Technology") — best-effort only, a
    // manual/unmatched fund or an mfapi.in miss just leaves this null. Fetched
    // before the final plan, so that one is made from fresh data.
    const details = new Map<string, FundDetails>();
    const detailsKey = (p: { owner: string; scheme_code: string | null }) => `${p.owner}|${p.scheme_code}`;
    for (const f of validFunds) {
      details.set(detailsKey(f), { category: f.category, amc: f.amc, mf_api_category: null, peer_group: null });
    }
    const toLookUp = planFrom(saved, mode).filter((p) => !p.blocked && p.inserts.length > 0 && isRealSchemeCode(p.scheme_code!));
    for (let i = 0; i < toLookUp.length; i += META_CONCURRENCY) {
      await Promise.all(
        toLookUp.slice(i, i + META_CONCURRENCY).map(async (p) => {
          const meta = await fetchSchemeMeta(p.scheme_code!);
          const d = details.get(detailsKey(p));
          if (!meta || !d) return;
          d.mf_api_category = meta.mf_api_category;
          d.peer_group = derivePeerGroup(meta.mf_api_category, p.scheme_name);
        })
      );
    }

    const plans = planFrom(await loadSavedState(serviceClient, user.id), mode);
    const blocked = plans
      .filter((p) => p.blocked)
      .map((p) => ({ owner: p.owner, scheme_name: p.scheme_name, reason: p.blocked! }));
    const toWrite = plans.filter((p) => !p.blocked && planHasChanges(p));

    const pendingState = await loadPendingState(serviceClient, user.id, validPending);
    // Settled orders of a fund that isn't imported must stay pending.
    const pendingPlanWithout = (left: { owner: string; scheme_code: string | null }[]) => {
      const keys = new Set(left.map(detailsKey));
      return planPendingOrders(pendingState, validFunds.filter((f) => !keys.has(detailsKey(f))), validPending, validCancelled);
    };
    let pendingPlan = pendingPlanWithout(plans.filter((p) => p.blocked));

    if (toWrite.length === 0 && pendingPlan.newPending.length === 0 && pendingPlan.clearIds.length === 0) {
      if (blocked.length > 0) {
        const list = blocked.map((b) => `${b.scheme_name} (${ownerName(b.owner)}): ${b.reason}`).join("; ");
        return NextResponse.json({ error: `Nothing was imported. ${list}`, blocked }, { status: 409 });
      }
      const ignored = plans.reduce((n, p) => n + p.sells_ignored, 0);
      const reason = plans.some((p) => p.skipped && p.buys_ignored + p.sells_ignored > 0)
        ? `funds you already hold were skipped${ignored > 0 ? `, and ${ignored} sale(s) ignored` : ""}`
        : "all lots were already imported";
      return NextResponse.json({ error: `No lots to import (${reason})` }, { status: 400 });
    }

    // Needs migration_011's columns; without them every insert would fail.
    if (toWrite.some((p) => p.ledger_buys.length > 0 || p.inserts.length > 0)) {
      const checks = await Promise.all(
        ["mf_holdings", "mf_transactions"].map((table) =>
          serviceClient.from(table).select("order_tag, ordered_at").limit(1)
        )
      );
      const columnError = checks.find((c) => c.error)?.error;
      if (columnError) {
        console.error("order_tag / ordered_at check failed:", columnError.message);
        return NextResponse.json(
          {
            error:
              "Nothing was imported: the database isn't ready. Run migration_011_order_source.sql in Supabase, then try again.",
            detail: columnError.message,
          },
          { status: 503 }
        );
      }
    }

    // mf_cas_imports is inserted FIRST (per owner) so each row can carry the
    // batch's id — lets a later delete of the import remove every holding it
    // created.
    const importIdMap = new Map<string, string>();
    const addsRows = (p: Plan) => p.inserts.length > 0 || p.ledger_buys.length > 0;
    const ownersImported = Array.from(
      new Set([...toWrite.filter(addsRows).map((p) => p.owner), ...pendingPlan.newPending.map((p) => p.owner)])
    );
    const lotsOf = (owner: string, of: Plan[]) =>
      of.filter((p) => p.owner === owner).reduce((n, p) => n + p.inserts.length, 0);
    for (const owner of ownersImported) {
      const { data: importRow, error: importError } = await serviceClient
        .from("mf_cas_imports")
        .insert({
          user_id: user.id,
          owner,
          filename: importFilename,
          status: "success",
          rows_imported: lotsOf(owner, toWrite),
        })
        .select()
        .single();
      if (importError) {
        if (importIdMap.size > 0) {
          await serviceClient.from("mf_cas_imports").delete().in("id", Array.from(importIdMap.values()));
        }
        return NextResponse.json(
          { error: `Nothing was imported: couldn't create the import record (${importError.message})` },
          { status: 500 }
        );
      }
      importIdMap.set(owner, importRow.id as string);
    }

    // One fund failing doesn't stop the others.
    const errors: string[] = [];
    const done: Plan[] = [];
    const failed: Plan[] = [];
    for (const plan of toWrite) {
      const error = await writePlan(
        serviceClient,
        user.id,
        plan,
        details.get(detailsKey(plan)),
        importIdMap.get(plan.owner) ?? null
      );
      if (error) {
        console.error(`Import failed for ${plan.owner}/${plan.scheme_code}: ${error}`);
        errors.push(`${plan.scheme_name} (${ownerName(plan.owner)}): ${error}`);
        failed.push(plan);
      } else {
        done.push(plan);
      }
    }
    if (failed.length > 0) pendingPlan = pendingPlanWithout([...plans.filter((p) => p.blocked), ...failed]);

    for (const [owner, id] of Array.from(importIdMap.entries())) {
      const incomplete = [...failed, ...plans.filter((p) => p.blocked)].some((p) => p.owner === owner);
      if (!incomplete) continue;
      const wroteSomething =
        done.some((p) => p.owner === owner && addsRows(p)) || pendingPlan.newPending.some((p) => p.owner === owner);
      const { error } = await serviceClient
        .from("mf_cas_imports")
        .update({ status: wroteSomething ? "partial" : "failed", rows_imported: lotsOf(owner, done) })
        .eq("id", id);
      if (error) errors.push(`Import history may show the wrong lot count: ${error.message}`);
    }

    const schemeCodeCategories = new Map<string, string>();
    for (const p of done) {
      if (addsRows(p)) schemeCodeCategories.set(p.scheme_code!, details.get(detailsKey(p))!.category);
    }

    // Pending (PROCESSING) orders: clear the ones that settled or were
    // cancelled, then store the new ones under the owner's import_id so
    // deleting that import removes them too.
    let pendingCleared = 0;
    let pendingSaved = 0;
    let pendingSavedAmount = 0;
    if (pendingPlan.enabled && pendingPlan.clearIds.length > 0) {
      const { error: clearError } = await serviceClient
        .from("mf_pending_orders")
        .delete()
        .eq("user_id", user.id)
        .in("id", pendingPlan.clearIds);
      if (clearError) {
        errors.push(`Settled orders are still shown as processing: ${clearError.message}`);
      } else {
        pendingCleared = pendingPlan.clearIds.length;
      }
    }
    if (pendingPlan.enabled && pendingPlan.newPending.length > 0) {
      const { data: savedRows, error: pendingError } = await serviceClient
        .from("mf_pending_orders")
        .upsert(
          pendingPlan.newPending.map((p) => ({
            user_id: user.id,
            import_id: importIdMap.get(p.owner) ?? null,
            owner: p.owner,
            isin: p.isin,
            scheme_code: p.scheme_code,
            scheme_name: p.scheme_name,
            category: p.category,
            lot_type: p.lot_type,
            amount: p.amount,
            trade_date: p.trade_date,
            ordered_at: p.ordered_at,
            remarks: p.remarks,
          })),
          { onConflict: PENDING_CONFLICT_KEY, ignoreDuplicates: true }
        )
        .select("amount");
      if (pendingError) {
        errors.push(`Processing orders weren't saved: ${pendingError.message}`);
      } else {
        pendingSaved = savedRows?.length ?? 0;
        pendingSavedAmount = (savedRows ?? []).reduce((sum, r) => sum + Number(r.amount), 0);
      }
    }
    const pendingTotalAmount = pendingPlan.remainingExistingAmount + pendingSavedAmount;

    // Best-effort background follow-up — never block the response on mfapi.in.
    for (const schemeCode of Array.from(schemeCodeCategories.keys())) {
      refreshNavCache(schemeCode).catch((err) => console.error(`refreshNavCache(${schemeCode}) failed:`, err));
    }
    for (const [schemeCode, category] of Array.from(schemeCodeCategories.entries())) {
      if (isRealSchemeCode(schemeCode)) {
        syncNewFund(schemeCode, category).catch((err) =>
          console.error(`Tier3 syncNewFund failed for ${schemeCode}:`, err)
        );
      }
    }

    const import_ids: { praveen?: string; geetha?: string } = {};
    for (const [owner, id] of Array.from(importIdMap.entries())) {
      if (owner === "praveen" || owner === "geetha") import_ids[owner] = id;
    }

    const imported = done.filter((p) => p.inserts.length > 0 || p.ledger_buys.length > 0);
    const sum = (plans: Plan[], of: (p: Plan) => number) => plans.reduce((n, p) => n + of(p), 0);
    return NextResponse.json({
      funds_imported: imported.length,
      funds_skipped: plans.filter((p) => p.skipped).length,
      lots_imported: sum(done, (p) => p.inserts.length),
      lots_skipped_duplicates: sum(plans, (p) => p.buys_already_saved),
      import_ids,
      sells_applied: sum(done, (p) => p.sells.length),
      sells_skipped_already_applied: sum(plans, (p) => p.sells_already_saved),
      sells_ignored: sum(plans, (p) => p.sells_ignored),
      funds_exited: done.filter((p) => p.sells.length > 0 && p.units_after === 0).length,
      lots_reduced: sum(done, (p) => p.lot_changes.filter((c) => c.units > 0).length),
      blocked,
      errors,
      pending_saved: pendingSaved,
      pending_cleared: pendingCleared,
      pending_total_amount: pendingTotalAmount,
    });
  } catch (err) {
    console.error("POST /api/mf/import/coin/confirm failed:", err);
    return NextResponse.json(
      { error: "Internal server error", detail: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}
