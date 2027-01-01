// Decides which saved pending (Coin PROCESSING) orders have settled. Shared
// by the Coin confirm route and scripts/check-coin-pending.ts.
import { isRealSchemeCode } from "@/lib/peers/peerSync";

// Something that proves an order is no longer pending: a COMPLETE lot (in
// this CSV or already in mf_holdings) or a FAILED / CANCELLED order.
export interface SettleEvidence {
  owner: string;
  scheme_code: string | null;
  isin: string | null;
  amount: number;
  trade_date: string;
  lot_type: string | null;
  // The order's Coin tag; null / missing when blank or not known.
  order_tag?: string | null;
}

export interface PendingRowLike {
  owner: string;
  scheme_code: string | null;
  isin: string | null;
  amount: number;
  trade_date: string;
  lot_type: string;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const PENDING_MATCH_DAYS = 3;

function isoToUtcMs(iso: string): number {
  const [y, m, d] = iso.split("-").map(Number);
  return Date.UTC(y, m - 1, d);
}

// Same owner + fund (scheme_code when both sides have a real one, else ISIN)
// + amount, with the trade date within ±3 days. Ignores lot type.
function sameOrder(e: SettleEvidence, p: PendingRowLike): boolean {
  if (e.owner !== p.owner) return false;
  const eCode = e.scheme_code && isRealSchemeCode(e.scheme_code) ? e.scheme_code : null;
  const pCode = p.scheme_code && isRealSchemeCode(p.scheme_code) ? p.scheme_code : null;
  if (eCode && pCode) {
    if (eCode !== pCode) return false;
  } else if (!(e.isin && p.isin && e.isin === p.isin)) {
    return false;
  }
  if (Math.abs(e.amount - p.amount) > 0.01) return false;
  if (!ISO_DATE_RE.test(e.trade_date) || !ISO_DATE_RE.test(p.trade_date)) return false;
  return Math.abs(isoToUtcMs(e.trade_date) - isoToUtcMs(p.trade_date)) / 86400000 <= PENDING_MATCH_DAYS;
}

// Order identity without the lot type.
function orderKey(p: PendingRowLike): string {
  return `${p.owner}|${p.isin ?? ""}|${p.trade_date}|${p.amount.toFixed(2)}`;
}

// Mirrors the mf_pending_orders unique constraint.
function pendingKey(p: PendingRowLike): string {
  return `${orderKey(p)}|${p.lot_type}`;
}

// Unknown evidence type counts as the same type.
function sameType(e: SettleEvidence, p: PendingRowLike): boolean {
  return !e.lot_type || e.lot_type === p.lot_type;
}

// The one way an order's type changes as it settles: a PROCESSING row has no
// settlement ID, so a blank-tag lumpsum is saved as a SIP and only reads as a
// lumpsum once COMPLETE. Any tag at all gives the same type before and after,
// so a tagged lumpsum is always a different order.
function settlesAsLumpsum(e: SettleEvidence, p: PendingRowLike): boolean {
  return p.lot_type === "sip" && e.lot_type === "lumpsum" && !e.order_tag?.trim();
}

// A lot imported earlier appears both in this CSV and in mf_holdings; drop
// the holdings copy so it counts as one lot.
function withoutCsvCopies(holdings: SettleEvidence[], csv: SettleEvidence[]): SettleEvidence[] {
  const unpaired = [...csv];
  return holdings.filter((h) => {
    const at = unpaired.findIndex(
      (c) => c.trade_date === h.trade_date && sameOrder(c, { ...h, lot_type: h.lot_type ?? "" })
    );
    if (at === -1) return true;
    unpaired.splice(at, 1);
    return false;
  });
}

// Works out which saved pending orders have settled or been cancelled, and
// which incoming PROCESSING orders are new.
//
// Each piece of evidence settles at most one order, closest date first. All
// same-type matches are made before any different-type one, and a
// different-type match (see settlesAsLumpsum) needs evidence from this CSV,
// for a saved order the CSV no longer lists as PROCESSING.
export function reconcilePending<E extends PendingRowLike, I extends PendingRowLike>(
  existing: E[],
  incoming: I[],
  csvEvidence: SettleEvidence[],
  holdingsEvidence: SettleEvidence[]
): { settled: E[]; newPending: I[] } {
  // Incoming orders not saved yet — nor saved under the other lot type, when
  // the CSV has only one such order (saved before the rules changed).
  const incomingKeys = new Set(incoming.map(pendingKey));
  const seen = new Set(existing.map(pendingKey));
  const savedAsOtherType = new Set(existing.filter((p) => !incomingKeys.has(pendingKey(p))).map(orderKey));
  const unsaved = incoming.filter((p) => {
    if (seen.has(pendingKey(p)) || savedAsOtherType.has(orderKey(p))) return false;
    seen.add(pendingKey(p));
    return true;
  });

  const usedEvidence = new Set<SettleEvidence>();
  const done = new Set<PendingRowLike>();
  const settle = (
    orders: PendingRowLike[],
    evidence: SettleEvidence[],
    typeMatches: (e: SettleEvidence, p: PendingRowLike) => boolean
  ) => {
    orders
      .flatMap((p) =>
        evidence
          .filter((e) => typeMatches(e, p) && sameOrder(e, p))
          .map((e) => ({ p, e, gap: Math.abs(isoToUtcMs(e.trade_date) - isoToUtcMs(p.trade_date)) }))
      )
      .sort((a, b) => a.gap - b.gap)
      .forEach(({ p, e }) => {
        if (done.has(p) || usedEvidence.has(e)) return;
        done.add(p);
        usedEvidence.add(e);
      });
  };

  settle([...existing, ...unsaved], [...csvEvidence, ...withoutCsvCopies(holdingsEvidence, csvEvidence)], sameType);
  const stillProcessing = new Set(incoming.map(orderKey));
  settle(existing.filter((p) => !stillProcessing.has(orderKey(p))), csvEvidence, settlesAsLumpsum);

  return { settled: existing.filter((p) => done.has(p)), newPending: unsaved.filter((p) => !done.has(p)) };
}
