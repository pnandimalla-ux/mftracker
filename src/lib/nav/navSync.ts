import { createServiceRoleClient } from "@/lib/supabase/serviceRoleClient";
import { fetchAmfi, fetchAmfiHistory } from "@/lib/amfi";
import { fetchLatestNavFast, refreshNavAndHistory } from "@/lib/mfapi";
import { saveNav } from "@/lib/nav/navCache";
import {
  addDays,
  BACKFILL_MAX_DAYS,
  backfillStart,
  historyDateToIso,
  isNavStale,
  NAV_STALE_DAYS,
  todayIst,
  type HistoryEntry,
  type NavPoint,
} from "@/lib/nav/navMerge";
import { isRealSchemeCode } from "@/lib/peers/peerSync";

const SYNC_CONCURRENCY = 5;
const PAGE_SIZE = 1000;

// Time limits, so a sync with slow sources still finishes — and logs what it
// missed — inside the routes' 60s maxDuration.
const MFAPI_TIMEOUT_MS = 8000;
const MFAPI_START_BEFORE_MS = 30000;
const HISTORY_TIMEOUT_MS = 25000;
const HISTORY_FINISH_BEFORE_MS = 48000;

export interface StaleScheme {
  scheme_code: string;
  scheme_name: string;
  nav_date: string | null;
}

export interface SyncAllHoldingsResult {
  synced: number;
  failed: number;
  errors: string[];
  // Held schemes whose NAV is still more than NAV_STALE_DAYS old.
  stale: StaleScheme[];
  // Held funds with no verified scheme code (manual-* placeholder), which
  // can't have a NAV. A sync never assigns them one: that needs an ISIN.
  unresolved: { scheme_name: string }[];
}

interface HeldFund {
  scheme_code: string | null;
  scheme_name: string;
}

async function loadHeldFunds(userId?: string): Promise<HeldFund[]> {
  const supabase = createServiceRoleClient();
  const funds: HeldFund[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    let query = supabase.from("mf_holdings").select("scheme_code, scheme_name");
    if (userId) query = query.eq("user_id", userId);
    const { data, error } = await query.order("id", { ascending: true }).range(from, from + PAGE_SIZE - 1);
    if (error) throw new Error(`Failed to load holdings: ${error.message}`);
    funds.push(...((data ?? []) as HeldFund[]));
    if ((data ?? []).length < PAGE_SIZE) return funds;
  }
}

async function loadHistories(codes: string[]): Promise<Map<string, HistoryEntry[]>> {
  const histories = new Map<string, HistoryEntry[]>();
  if (codes.length === 0) return histories;
  const { data, error } = await createServiceRoleClient()
    .from("mf_nav_cache")
    .select("scheme_code, nav_history")
    .in("scheme_code", codes);
  if (error) throw new Error(`Failed to read NAV histories: ${error.message}`);
  for (const r of data ?? []) {
    histories.set(r.scheme_code as string, Array.isArray(r.nav_history) ? (r.nav_history as HistoryEntry[]) : []);
  }
  return histories;
}

// mfapi.in for one scheme: full history, or just the latest NAV if that fails.
async function syncFromMfapi(code: string): Promise<void> {
  try {
    await refreshNavAndHistory(code, MFAPI_TIMEOUT_MS);
    return;
  } catch (err) {
    console.error(`Full NAV history refresh failed for ${code}, falling back to latest NAV:`, err);
  }
  const latest = await fetchLatestNavFast(code);
  if (!latest) throw new Error("no NAV from AMFI or mfapi.in");
  await saveNav({
    scheme_code: code,
    scheme_name: latest.schemeName || null,
    latest: { nav: latest.nav, date: latest.navDate },
  });
}

// Runs `task` for every code, a few at a time; returns each failure's message.
async function forEachCode(
  codes: string[],
  task: (code: string) => Promise<void>,
  canStart: () => boolean = () => true
): Promise<Map<string, string>> {
  const failures = new Map<string, string>();
  for (let i = 0; i < codes.length; i += SYNC_CONCURRENCY) {
    const batch = codes.slice(i, i + SYNC_CONCURRENCY);
    if (!canStart()) {
      codes.slice(i).forEach((code) => failures.set(code, "skipped, the sync ran out of time"));
      break;
    }
    const results = await Promise.allSettled(batch.map(task));
    results.forEach((r, j) => {
      if (r.status === "rejected") {
        failures.set(batch[j], r.reason instanceof Error ? r.reason.message : String(r.reason));
      }
    });
  }
  return failures;
}

async function syncSchemeCodes(codes: string[]): Promise<{ failures: Map<string, string>; notes: string[] }> {
  const startedAt = Date.now();
  const elapsed = () => Date.now() - startedAt;
  const today = todayIst();
  const notes: string[] = [];

  const amfi = await fetchAmfi();
  if (!amfi) notes.push("AMFI unavailable, used mfapi.in");
  const inAmfi = codes.filter((c) => amfi?.navByCode.has(c));
  const notInAmfi = codes.filter((c) => !amfi?.navByCode.has(c));

  // Past history still comes from mfapi.in, for a scheme that has none or
  // whose gap is longer than AMFI's backfill covers. The NAV doesn't depend
  // on it, so a failure here is only logged.
  const histories = await loadHistories(inAmfi);
  const needHistory = inAmfi.filter((c) => {
    const dates = (histories.get(c) ?? []).map((e) => historyDateToIso(e.date));
    return !dates.some((d) => d >= addDays(today, -BACKFILL_MAX_DAYS));
  });

  const mfapiFailures = await forEachCode(
    [...notInAmfi, ...needHistory],
    syncFromMfapi,
    () => elapsed() < MFAPI_START_BEFORE_MS
  );
  const failures = new Map(Array.from(mfapiFailures).filter(([code]) => notInAmfi.includes(code)));
  needHistory
    .filter((c) => mfapiFailures.has(c))
    .forEach((c) => console.error(`No past NAV history for ${c}: ${mfapiFailures.get(c)}`));
  (await loadHistories(needHistory)).forEach((h, c) => histories.set(c, h));

  // Days between each stored history and AMFI's latest NAV: one download
  // covers every scheme.
  const startFor = new Map<string, string>();
  for (const code of inAmfi) {
    const from = backfillStart(histories.get(code) ?? [], amfi!.navByCode.get(code)!.date, today);
    if (from) startFor.set(code, from);
  }
  let backfill: Map<string, NavPoint[]> | null = null;
  if (startFor.size > 0) {
    const from = Array.from(startFor.values()).sort()[0];
    const timeout = Math.min(HISTORY_TIMEOUT_MS, HISTORY_FINISH_BEFORE_MS - elapsed());
    backfill = timeout > 2000 ? await fetchAmfiHistory(from, today, new Set(startFor.keys()), timeout) : null;
    if (!backfill) {
      const note = `AMFI history unavailable, days since ${from} not backfilled`;
      console.error(note);
      notes.push(note);
    }
  }

  const saveFailures = await forEachCode(inAmfi, async (code) => {
    const quote = amfi!.navByCode.get(code)!;
    const latest = { nav: quote.nav, date: quote.date };
    await saveNav({
      scheme_code: code,
      scheme_name: quote.scheme_name,
      latest,
      recentPoints: [...(backfill?.get(code) ?? []), latest],
      recentPointsComplete: !startFor.has(code) || !!backfill,
    });
  });
  saveFailures.forEach((message, code) => failures.set(code, message));

  return { failures, notes };
}

async function findStale(names: Map<string, string>): Promise<StaleScheme[]> {
  const codes = Array.from(names.keys());
  if (codes.length === 0) return [];
  const { data, error } = await createServiceRoleClient()
    .from("mf_nav_cache")
    .select("scheme_code, nav_date")
    .in("scheme_code", codes);
  if (error) throw new Error(`Failed to check NAV dates: ${error.message}`);
  const dates = new Map((data ?? []).map((r) => [r.scheme_code as string, r.nav_date as string | null]));
  return codes
    .filter((c) => isNavStale(dates.get(c) ?? null))
    .map((c) => ({ scheme_code: c, scheme_name: names.get(c)!, nav_date: dates.get(c) ?? null }));
}

// Refreshes the NAV of every scheme held by one user, or by anyone when no
// user is given (the daily cron). Never throws. Only writes mf_nav_cache —
// saved scheme codes are never changed here.
export async function syncAllHoldings(userId?: string): Promise<SyncAllHoldingsResult> {
  const result: SyncAllHoldingsResult = { synced: 0, failed: 0, errors: [], stale: [], unresolved: [] };
  try {
    const held = await loadHeldFunds(userId);
    const names = new Map<string, string>();
    const unresolved = new Set<string>();
    for (const h of held) {
      if (h.scheme_code && isRealSchemeCode(h.scheme_code)) names.set(h.scheme_code, h.scheme_name);
      else unresolved.add(h.scheme_name.trim());
    }
    result.unresolved = Array.from(unresolved).map((scheme_name) => ({ scheme_name }));

    const { failures, notes } = await syncSchemeCodes(Array.from(names.keys()));
    result.failed = failures.size;
    result.synced = names.size - failures.size;
    result.errors = [...Array.from(failures).map(([code, message]) => `${code}: ${message}`), ...notes];
    result.stale = await findStale(names);
  } catch (err) {
    console.error("NAV sync failed:", err);
    result.failed = Math.max(result.failed, 1);
    result.errors.push(err instanceof Error ? err.message : String(err));
  }
  return result;
}

// What mf_sync_log records for a run.
export function summariseSync(r: SyncAllHoldingsResult): {
  status: "success" | "partial" | "failed";
  message: string | null;
} {
  const parts = [...r.errors];
  if (r.stale.length > 0) {
    const list = r.stale.map((s) => `${s.scheme_name} (${s.scheme_code}): ${s.nav_date ?? "no NAV"}`).join(", ");
    parts.push(`NAV more than ${NAV_STALE_DAYS} days old: ${list}`);
  }
  const status =
    r.failed > 0 && r.synced === 0 ? "failed" : r.failed > 0 || r.stale.length > 0 ? "partial" : "success";
  return { status, message: parts.length > 0 ? parts.join("; ") : null };
}
