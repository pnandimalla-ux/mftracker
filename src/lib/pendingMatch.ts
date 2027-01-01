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

// sameOrder + same lot type (unknown on either side counts as the same).
export function evidenceMatchesPending(e: SettleEvidence, p: PendingRowLike): boolean {
  if (e.lot_type && p.lot_type && e.lot_type !== p.lot_type) return false;
  return sameOrder(e, p);
}

// Order identity without the lot type.
function orderKey(p: PendingRowLike): string {
  return `${p.owner}|${p.isin ?? ""}|${p.trade_date}|${p.amount.toFixed(2)}`;
}

// Mirrors the mf_pending_orders unique constraint.
export function pendingKey(p: PendingRowLike): string {
  return `${orderKey(p)}|${p.lot_type}`;
}

// Saved pending orders that have settled or been cancelled.
//
// An order's type can change when it settles: a PROCESSING row has no
// settlement ID, so an untagged lumpsum is saved as a SIP and only reads as
// a lumpsum once COMPLETE. Requiring equal types would leave it pending
// forever, so evidence of the other type from this same CSV also counts —
// unless the CSV still lists the order as PROCESSING, or that evidence is an
// exact match for a different pending order.
export function findSettledPending<T extends PendingRowLike>(
  existing: T[],
  incoming: PendingRowLike[],
  csvEvidence: SettleEvidence[],
  holdingsEvidence: SettleEvidence[]
): T[] {
  const allEvidence = [...csvEvidence, ...holdingsEvidence];
  const stillProcessing = new Set(incoming.map(orderKey));
  return existing.filter((p) => {
    if (allEvidence.some((e) => evidenceMatchesPending(e, p))) return true;
    if (stillProcessing.has(orderKey(p))) return false;
    return csvEvidence.some(
      (e) => sameOrder(e, p) && ![...existing, ...incoming].some((q) => evidenceMatchesPending(e, q))
    );
  });
}

// Incoming PROCESSING orders worth saving: not settled, and not already
// saved — including under the other lot type, when the CSV has only one such
// order (a row saved before the classification rules changed).
export function findNewPending<T extends PendingRowLike>(
  incoming: T[],
  remaining: PendingRowLike[],
  evidence: SettleEvidence[]
): T[] {
  const incomingKeys = new Set(incoming.map(pendingKey));
  const seen = new Set(remaining.map(pendingKey));
  const savedAsOtherType = new Set(remaining.filter((p) => !incomingKeys.has(pendingKey(p))).map(orderKey));
  return incoming.filter((p) => {
    if (evidence.some((e) => evidenceMatchesPending(e, p))) return false;
    if (seen.has(pendingKey(p)) || savedAsOtherType.has(orderKey(p))) return false;
    seen.add(pendingKey(p));
    return true;
  });
}
