// The only writer of mf_nav_cache's NAV columns. Whatever the source, a NAV
// never replaces one with a newer date, and history is merged, never replaced.
import { createServiceRoleClient } from "@/lib/supabase/serviceRoleClient";
import { mergeHistory, todayIst, toHistoryEntry, type HistoryEntry, type NavPoint } from "@/lib/nav/navMerge";

export interface NavUpdate {
  scheme_code: string;
  scheme_name?: string | null;
  latest?: NavPoint;
  // A scheme's whole history from mfapi.in.
  fullHistory?: HistoryEntry[];
  // A few recent days from AMFI. Only added to a history that already exists:
  // on their own they would pass for a complete one.
  recentPoints?: NavPoint[];
  // False when days are known to be missing, so the history is refetched.
  recentPointsComplete?: boolean;
}

export interface SavedNav {
  nav: number | null;
  nav_date: string | null;
  history: HistoryEntry[];
}

// Throws if the cache can't be read or written.
export async function saveNav(update: NavUpdate): Promise<SavedNav> {
  const supabase = createServiceRoleClient();
  const code = update.scheme_code;
  const withHistory = !!update.fullHistory || !!update.recentPoints;

  const { data, error } = await supabase
    .from("mf_nav_cache")
    .select(withHistory ? "nav, nav_date, nav_history" : "nav, nav_date")
    .eq("scheme_code", code)
    .maybeSingle();
  if (error) throw new Error(`Failed to read nav cache for ${code}: ${error.message}`);
  const existing = data as unknown as { nav: number | null; nav_date: string | null; nav_history?: unknown } | null;

  const now = new Date().toISOString();
  const shared: Record<string, unknown> = { fetched_at: now };

  let history: HistoryEntry[] = Array.isArray(existing?.nav_history) ? (existing.nav_history as HistoryEntry[]) : [];
  if (update.fullHistory) {
    history = mergeHistory(history, update.fullHistory);
    shared.nav_history = history;
    shared.nav_history_fetched_at = now;
  }
  if (update.recentPoints && history.length > 0) {
    history = mergeHistory(history, update.recentPoints.map(toHistoryEntry));
    shared.nav_history = history;
    if (update.recentPointsComplete) shared.nav_history_fetched_at = now;
  }

  // A future-dated NAV is a source error, and would block every later one.
  const latest =
    update.latest && update.latest.nav > 0 && update.latest.date <= todayIst() ? update.latest : undefined;
  const headline = latest && {
    nav: latest.nav,
    nav_date: latest.date,
    ...(update.scheme_name ? { scheme_name: update.scheme_name } : {}),
  };

  if (!existing) {
    const { error: insertError } = await supabase
      .from("mf_nav_cache")
      .upsert({ scheme_code: code, ...shared, ...headline }, { onConflict: "scheme_code", ignoreDuplicates: true });
    if (insertError) throw new Error(`Failed to write nav cache for ${code}: ${insertError.message}`);
    return { nav: latest?.nav ?? null, nav_date: latest?.date ?? null, history };
  }

  const { error: updateError } = await supabase.from("mf_nav_cache").update(shared).eq("scheme_code", code);
  if (updateError) throw new Error(`Failed to write nav cache for ${code}: ${updateError.message}`);

  const current = { nav: existing.nav, nav_date: existing.nav_date, history };
  if (!headline || (Number(existing.nav) > 0 && existing.nav_date && existing.nav_date > headline.nav_date)) {
    return current;
  }
  // The date is checked again in the query, in case a newer NAV was saved
  // since the read above.
  const { error: navError } = await supabase
    .from("mf_nav_cache")
    .update(headline)
    .eq("scheme_code", code)
    .or(`nav.is.null,nav.lte.0,nav_date.is.null,nav_date.lte.${headline.nav_date}`);
  if (navError) throw new Error(`Failed to write nav cache for ${code}: ${navError.message}`);
  return { nav: headline.nav, nav_date: headline.nav_date, history };
}
