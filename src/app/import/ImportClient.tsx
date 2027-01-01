"use client";

import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type FormEvent,
} from "react";
import { useRouter } from "next/navigation";
import AppHeader from "@/components/AppHeader";
import type {
  CancelledOrder,
  CoinFund,
  CoinParseResult,
  ExcludedRow,
  LotType,
  PendingOrder,
  SellRow,
  UnresolvedFund,
} from "@/lib/parsers/coinCsvParser";
import type { SchemeConflict } from "@/lib/schemeConflicts";
import type { MFCASImport, Owner, SIPFrequency } from "@/types/mf";
import { CATEGORY_OPTIONS } from "@/lib/categoryOptions";
import { detectCategory, type DetectCategoryResult } from "@/lib/analysis/fundCategoriser";
import type { ImportLock } from "@/lib/importLocks";
import { mergeOrders, type FundPlan, type ImportMode } from "@/lib/importPlan";
import { detectActiveSips, withCancelledSips, withPendingSips, type DetectedSip } from "@/lib/sipDetection";

type ConfidenceLevel = "high" | "medium" | "low";

const COIN_STEPS = [
  "Open Zerodha Coin app or coin.zerodha.com",
  "Go to Orders → Order History",
  "Set date range: All time",
  "Click Download / Export CSV",
  "Repeat for Geetha's account (EKT509) if needed",
  "Upload both CSVs below (or one at a time)",
];

interface SchemeSearchResult {
  schemeCode: number;
  schemeName: string;
}

function todayIso() {
  return new Date().toISOString().split("T")[0];
}

function daysAgoIso(days: number) {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return d.toISOString().split("T")[0];
}

interface PreviewFund extends CoinFund {
  key: string;
  selected: boolean;
  expanded: boolean;
}

type ImportPlans = Record<ImportMode, FundPlan[]>;

const IMPORT_MODES: [ImportMode, string][] = [
  ["add_lots", "Add new lots — import purchases and sales that aren't saved yet"],
  ["skip", "Skip — leave funds I already hold unchanged, only import new funds"],
  ["replace", "Replace — rebuild each fund from this file (needs its full history)"],
];

function ordinalSuffix(n: number): string {
  const v = n % 100;
  if (v >= 11 && v <= 13) return "th";
  switch (n % 10) {
    case 1:
      return "st";
    case 2:
      return "nd";
    case 3:
      return "rd";
    default:
      return "th";
  }
}

function ConfidenceBadge({ level }: { level: ConfidenceLevel }) {
  const styles: Record<ConfidenceLevel, string> = {
    high: "bg-green-100 text-green-700",
    medium: "bg-amber-100 text-amber-700",
    low: "bg-red-100 text-red-700",
  };
  return (
    <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${styles[level]}`}>
      {level[0].toUpperCase() + level.slice(1)}
    </span>
  );
}

function formatUnits(n: number) {
  return n.toLocaleString("en-IN", { maximumFractionDigits: 3 });
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

// What an import does to each fund's units, and which lots each sale reduces.
function ImportPlanTable({ plans, mode }: { plans: FundPlan[]; mode: ImportMode }) {
  const changed = plans.filter((p) => p.blocked || p.warning || p.sells_ignored > 0 || p.inserts.length + p.sells.length > 0);
  const unchanged = plans.length - changed.length;
  return (
    <div className="mt-4 rounded-lg border border-slate-200">
      <p className="px-3 py-2.5 text-sm font-medium text-slate-700">What this import will change</p>
      {changed.length > 0 && (
        <div className="overflow-x-auto border-t border-slate-100">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="text-slate-500">
                <th className="px-3 py-1.5 font-medium">Fund</th>
                <th className="px-3 py-1.5 text-right font-medium">Units now</th>
                <th className="px-3 py-1.5 text-right font-medium">Bought</th>
                <th className="px-3 py-1.5 text-right font-medium">Sold</th>
                <th className="px-3 py-1.5 text-right font-medium">Units after</th>
              </tr>
            </thead>
            <tbody>
              {changed.map((p) => (
                <tr
                  key={`${p.owner}-${p.isin}`}
                  className={`border-t border-slate-100 align-top ${p.blocked ? "bg-red-50" : ""}`}
                >
                  <td className="px-3 py-1.5">
                    <p className={p.blocked ? "font-medium text-red-800" : "text-slate-700"}>
                      {p.scheme_name}{" "}
                      <span className={p.blocked ? "text-red-600" : "text-slate-400"}>
                        ({p.owner === "praveen" ? "Praveen" : "Geetha"})
                      </span>
                    </p>
                    {p.blocked && <p className="mt-0.5 text-red-700">Not imported: {p.blocked}.</p>}
                    {!p.blocked && p.warning && <p className="mt-0.5 text-amber-700">{p.warning}.</p>}
                    {mode === "replace" && !p.blocked && p.units_before > 0 && (
                      <p className="mt-0.5 text-slate-500">Current lots removed, then rebuilt from this file.</p>
                    )}
                    {p.sells_ignored > 0 && (
                      <p className="mt-0.5 text-amber-700">
                        Already held, so left unchanged: {plural(p.sells_ignored, "new sale")} ignored.
                      </p>
                    )}
                    {p.sells.map(({ sell, reductions }, i) => (
                      <p key={i} className="mt-0.5 text-slate-500">
                        Sale {sell.trade_date}, {formatUnits(sell.units)} units:{" "}
                        {reductions
                          .map(
                            (r) =>
                              `${formatUnits(r.units)} from the ${r.trade_date} lot (${
                                r.units_left === 0 ? "fully sold" : `${formatUnits(r.units_left)} left`
                              })`
                          )
                          .join(", ")}
                      </p>
                    ))}
                  </td>
                  <td className="px-3 py-1.5 text-right tabular-nums text-slate-600">{formatUnits(p.units_before)}</td>
                  <td className="px-3 py-1.5 text-right tabular-nums text-slate-600">
                    {p.units_bought > 0 ? formatUnits(p.units_bought) : "—"}
                  </td>
                  <td className="px-3 py-1.5 text-right tabular-nums text-slate-600">
                    {p.units_sold > 0 ? formatUnits(p.units_sold) : "—"}
                  </td>
                  <td className="px-3 py-1.5 text-right font-medium tabular-nums text-slate-800">
                    {formatUnits(p.units_after)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {unchanged > 0 && (
        <p className="border-t border-slate-100 px-3 py-2 text-xs text-slate-500">
          {changed.length > 0 ? `${plural(unchanged, "other fund")}: no change.` : "Nothing new: every fund stays as it is."}
        </p>
      )}
    </div>
  );
}

function formatMoney(n: number) {
  return `₹${Math.round(n).toLocaleString("en-IN")}`;
}

const FREQUENCY_LABELS: Record<SIPFrequency, string> = {
  weekly: "Weekly",
  "bi-weekly": "Bi-weekly",
  monthly: "Monthly",
  quarterly: "Quarterly",
};

const SIP_FREQUENCY_OPTIONS: SIPFrequency[] = ["weekly", "bi-weekly", "monthly", "quarterly"];

// Rows imported before file names were recorded all carry this name.
const GENERIC_COIN_FILENAME = "Zerodha Coin order history";
// Two owners' rows from one upload are inserted moments apart.
const SAME_UPLOAD_WINDOW_MS = 5000;

function importSourceLabel(filename: string | null): string {
  if (!filename) return "—";
  return filename === GENERIC_COIN_FILENAME || filename.toLowerCase().includes(".csv") ? "Zerodha Coin" : "CAS";
}

// "31/10/2026, 5:42 PM" in IST, whatever the browser's timezone.
function formatImportedAt(iso: string): string {
  return new Date(iso).toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).replace(/\b(am|pm)\b/, (m) => m.toUpperCase());
}

// Ids of rows that share an upload with another owner's row: same file name,
// imported within SAME_UPLOAD_WINDOW_MS of each other.
function sameUploadIds(imports: MFCASImport[]): Set<string> {
  const ids = new Set<string>();
  for (const a of imports) {
    for (const b of imports) {
      if (a.id === b.id || a.owner === b.owner || a.filename !== b.filename) continue;
      if (Math.abs(new Date(a.imported_at).getTime() - new Date(b.imported_at).getTime()) <= SAME_UPLOAD_WINDOW_MS) {
        ids.add(a.id);
      }
    }
  }
  return ids;
}

export default function ImportClient({
  userEmail,
  initialImportHistory,
  initialPendingCounts = {},
  importLocks = {},
}: {
  userEmail: string;
  initialImportHistory: MFCASImport[];
  initialPendingCounts?: Record<string, number>;
  importLocks?: Record<string, ImportLock>;
}) {
  const router = useRouter();
  const fileInputRef = useRef<HTMLInputElement>(null);

  // --- Coin CSV import state ---
  const [coinFiles, setCoinFiles] = useState<File[]>([]);
  // Name(s) of the CSV(s) behind the current preview, sent with the confirm
  // so Import history can tell uploads apart.
  const [parsedFileName, setParsedFileName] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const [parsing, setParsing] = useState(false);
  const [parseError, setParseError] = useState<string | null>(null);
  const [previewFunds, setPreviewFunds] = useState<PreviewFund[]>([]);
  const [excludedEtfs, setExcludedEtfs] = useState<ExcludedRow[]>([]);
  const [sellTransactions, setSellTransactions] = useState<SellRow[]>([]);
  const [parseErrorRows, setParseErrorRows] = useState<string[]>([]);
  const [etfsOpen, setEtfsOpen] = useState(false);
  const [plans, setPlans] = useState<ImportPlans | null>(null);
  const [conflicts, setConflicts] = useState<SchemeConflict[]>([]);
  const [unresolvedFunds, setUnresolvedFunds] = useState<UnresolvedFund[]>([]);
  const [duplicateAction, setDuplicateAction] = useState<ImportMode>("add_lots");
  const [importHistory, setImportHistory] = useState<MFCASImport[]>(initialImportHistory);
  const [deletingImportId, setDeletingImportId] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [importSuccess, setImportSuccess] = useState<string | null>(null);
  const [importInfo, setImportInfo] = useState<string | null>(null);
  const [pendingOrders, setPendingOrders] = useState<PendingOrder[]>([]);
  const [cancelledOrders, setCancelledOrders] = useState<CancelledOrder[]>([]);
  // A locked import the user tried to delete, and why it's locked.
  const [undeletable, setUndeletable] = useState<{ name: string; lock: ImportLock } | null>(null);
  const [historyToast, setHistoryToast] = useState<string | null>(null);

  // --- Step 4: active SIPs detected after import ---
  const [showSipStep, setShowSipStep] = useState(false);
  const [sipCandidates, setSipCandidates] = useState<DetectedSip[]>([]);
  const [sipSelected, setSipSelected] = useState<Record<string, boolean>>({});
  const [addingSips, setAddingSips] = useState(false);
  const [sipAddResult, setSipAddResult] = useState<string | null>(null);

  // --- Manual add form state ---
  const [mOwner, setMOwner] = useState<Owner>("praveen");
  const [mSchemeName, setMSchemeName] = useState("");
  const [mSchemeCode, setMSchemeCode] = useState<string | null>(null);
  const [mCategory, setMCategory] = useState("");
  const [mDetection, setMDetection] = useState<DetectCategoryResult | null>(null);
  const [mCategoryConfirmed, setMCategoryConfirmed] = useState(false);
  const [mShowCategoryDropdown, setMShowCategoryDropdown] = useState(false);
  const [mAmc, setMAmc] = useState("");
  const [mUnits, setMUnits] = useState("");
  const [mAvgNav, setMAvgNav] = useState("");
  const [mInvested, setMInvested] = useState("");
  const [mAsOnDate, setMAsOnDate] = useState(() => daysAgoIso(30));
  const [mDateTouched, setMDateTouched] = useState(false);
  const [mDateError, setMDateError] = useState<string | null>(null);
  const [mNavLoading, setMNavLoading] = useState(false);
  const [mNavError, setMNavError] = useState<string | null>(null);
  const [mNavExhausted, setMNavExhausted] = useState(false);
  const [mNavSlow, setMNavSlow] = useState(false);
  const [mManualMode, setMManualMode] = useState(false);
  const [mSearchResults, setMSearchResults] = useState<SchemeSearchResult[]>([]);
  const [mSearching, setMSearching] = useState(false);
  const [mSaving, setMSaving] = useState(false);
  const [mError, setMError] = useState<string | null>(null);
  const [mToast, setMToast] = useState(false);

  // Units are always derived from invested amount ÷ NAV — unless the user has
  // switched to manual entry, in which case they type both directly.
  useEffect(() => {
    if (mManualMode) return;
    const amt = Number(mInvested);
    const nav = Number(mAvgNav);
    if (Number.isFinite(amt) && amt > 0 && Number.isFinite(nav) && nav > 0) {
      setMUnits((amt / nav).toFixed(4));
    } else {
      setMUnits("");
    }
  }, [mInvested, mAvgNav, mManualMode]);

  // Whenever both a fund and a date are picked, auto-fetch the NAV for that
  // date, retrying prior trading days when the market was closed. Skipped
  // entirely while the user has switched to manual NAV/units entry.
  useEffect(() => {
    if (mManualMode) return;
    if (!mSchemeCode || !mAsOnDate) {
      setMNavError(null);
      return;
    }
    if (mAsOnDate > todayIso()) {
      // Invalid (future) date — handled by the inline date error instead.
      setMNavError(null);
      return;
    }

    let cancelled = false;

    const shiftDate = (iso: string, days: number) => {
      const d = new Date(`${iso}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() + days);
      return d.toISOString().slice(0, 10);
    };

    const run = async () => {
      setMNavLoading(true);
      setMNavError(null);
      setMNavExhausted(false);
      setMNavSlow(false);
      setMAvgNav("");

      const slowTimer = setTimeout(() => {
        if (!cancelled) setMNavSlow(true);
      }, 5000);

      for (let attempt = 0; attempt < 5 && !cancelled; attempt++) {
        const tryDate = shiftDate(mAsOnDate, -attempt);
        try {
          const res = await fetch(`/api/mf/nav/${mSchemeCode}?date=${tryDate}`);
          if (res.ok) {
            const json = await res.json();
            const nav = Number(json?.data?.nav);
            if (Number.isFinite(nav) && nav > 0) {
              if (!cancelled) {
                setMAvgNav(String(nav));
                setMNavError(null);
                setMNavLoading(false);
                setMNavSlow(false);
              }
              clearTimeout(slowTimer);
              return;
            }
          }
        } catch {
          // treat as a miss for this date and fall through to retry
        }
        if (!cancelled && attempt < 4) {
          setMNavError(
            "NAV not available for this date — trying nearest trading day…"
          );
        }
      }

      clearTimeout(slowTimer);
      if (!cancelled) {
        setMNavError(
          `NAV not available for ${mAsOnDate}. Try a nearby date or enter manually.`
        );
        setMNavExhausted(true);
        setMNavLoading(false);
        setMNavSlow(false);
      }
    };

    run();

    return () => {
      cancelled = true;
    };
  }, [mSchemeCode, mAsOnDate, mManualMode]);

  // --- Coin CSV upload handlers ---

  const addCoinFiles = (incoming: File[]) => {
    const csvFiles = incoming.filter((f) => f.name.toLowerCase().endsWith(".csv"));
    if (csvFiles.length === 0) {
      setParseError("Please upload .csv file(s) exported from Coin's Order History.");
      return;
    }
    setCoinFiles((prev) => [...prev, ...csvFiles]);
    setPreviewFunds([]);
    setExcludedEtfs([]);
    setSellTransactions([]);
    setPendingOrders([]);
    setCancelledOrders([]);
    setParseErrorRows([]);
    setPlans(null);
    setConflicts([]);
    setUnresolvedFunds([]);
    setParseError(null);
    setImportSuccess(null);
    setImportInfo(null);
  };

  const handleFileInputChange = (e: ChangeEvent<HTMLInputElement>) => {
    addCoinFiles(Array.from(e.target.files ?? []));
    e.target.value = "";
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragOver(false);
    addCoinFiles(Array.from(e.dataTransfer.files ?? []));
  };

  const removeCoinFile = (index: number) => {
    setCoinFiles((prev) => prev.filter((_, i) => i !== index));
  };

  // Merges per-file parse results (a fund held in both accounts often shows
  // up as two separate exports, or the same export uploaded alongside an
  // older one) by isin + owner. An order listed in several files counts once.
  const mergeCoinResults = (results: CoinParseResult[]): CoinParseResult => {
    const fundMap = new Map<string, CoinFund[]>();
    for (const fund of results.flatMap((r) => r.funds)) {
      const key = `${fund.isin}::${fund.owner}`;
      fundMap.set(key, [...(fundMap.get(key) ?? []), fund]);
    }
    const funds = Array.from(fundMap.values()).map((copies) => {
      const lots = mergeOrders(copies.map((f) => f.lots));
      const total_invested = lots.reduce((s, l) => s + l.amount, 0);
      const total_units = lots.reduce((s, l) => s + l.units, 0);
      return { ...copies[0], lots, total_invested, total_units, avg_nav: total_invested / total_units };
    });

    const sellKeys = Array.from(new Set(results.flatMap((r) => r.sell_transactions).map((s) => `${s.isin}::${s.owner}`)));
    const sell_transactions = sellKeys.flatMap((key) =>
      mergeOrders(results.map((r) => r.sell_transactions.filter((s) => `${s.isin}::${s.owner}` === key)))
    );

    // The same PROCESSING order can appear in two overlapping exports.
    const pendingMap = new Map<string, PendingOrder>();
    for (const o of results.flatMap((r) => r.pending_orders ?? [])) {
      pendingMap.set(`${o.owner}|${o.isin}|${o.trade_date}|${o.amount}|${o.lot_type}`, o);
    }

    return {
      funds,
      excluded_etfs: results.flatMap((r) => r.excluded_etfs),
      sell_transactions,
      pending_orders: Array.from(pendingMap.values()).sort((a, b) => a.trade_date.localeCompare(b.trade_date)),
      cancelled_orders: results.flatMap((r) => r.cancelled_orders ?? []),
      unresolved_funds: Array.from(
        new Map(results.flatMap((r) => r.unresolved_funds ?? []).map((u) => [u.isin, u])).values()
      ),
      total_invested: funds.reduce((s, f) => s + f.total_invested, 0),
      owner_split: {
        praveen: funds.filter((f) => f.owner === "praveen").reduce((s, f) => s + f.total_invested, 0),
        geetha: funds.filter((f) => f.owner === "geetha").reduce((s, f) => s + f.total_invested, 0),
      },
      date_range: {
        from: results.map((r) => r.date_range.from).filter(Boolean).sort()[0] ?? "",
        to: results.map((r) => r.date_range.to).filter(Boolean).sort().at(-1) ?? "",
      },
      errors: results.flatMap((r) => r.errors),
    };
  };

  const handleParsePreview = async () => {
    if (coinFiles.length === 0) return;
    setParsing(true);
    setParseError(null);
    setPreviewFunds([]);
    setExcludedEtfs([]);
    setSellTransactions([]);
    setPendingOrders([]);
    setCancelledOrders([]);
    setParseErrorRows([]);
    setPlans(null);
    setConflicts([]);
    setUnresolvedFunds([]);
    setShowSipStep(false);
    setSipCandidates([]);
    setSipSelected({});
    setSipAddResult(null);
    setImportInfo(null);
    setParsedFileName(coinFiles.map((f) => f.name).join(", "));
    try {
      const results = await Promise.all(
        coinFiles.map(async (f) => {
          const formData = new FormData();
          formData.append("file", f);
          const res = await fetch("/api/mf/import/coin", { method: "POST", body: formData });
          const json = await res.json();
          if (!res.ok) throw new Error(json.error ?? `Failed to parse ${f.name}`);
          return json as CoinParseResult;
        })
      );

      const merged = mergeCoinResults(results);
      const hasOrders =
        merged.funds.length > 0 || merged.sell_transactions.length > 0 || merged.pending_orders.length > 0;
      if (!hasOrders) {
        setParseError("No importable orders were found in the uploaded file(s).");
      }
      setPreviewFunds(
        merged.funds.map((f, i) => ({
          ...f,
          key: `${i}-${f.isin}-${f.owner}`,
          selected: true,
          expanded: false,
        }))
      );
      setExcludedEtfs(merged.excluded_etfs);
      setSellTransactions(merged.sell_transactions);
      setPendingOrders(merged.pending_orders);
      setCancelledOrders(merged.cancelled_orders);
      setParseErrorRows(merged.errors);
      setUnresolvedFunds(merged.unresolved_funds);

      if (hasOrders) {
        const dupRes = await fetch("/api/mf/import/coin/confirm", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            check_only: true,
            funds: merged.funds.map((f) => ({
              isin: f.isin,
              scheme_code: f.scheme_code,
              scheme_name: f.scheme_name,
              owner: f.owner,
              category: f.category,
              amc: f.amc,
              lots: f.lots,
            })),
            sells: merged.sell_transactions,
            pending_orders: merged.pending_orders,
          }),
        });
        if (dupRes.ok) {
          const dupJson = await dupRes.json();
          setPlans(dupJson.plans ?? null);
          setConflicts(Array.isArray(dupJson.conflicts) ? dupJson.conflicts : []);
        } else {
          const dupJson = await dupRes.json().catch(() => ({}));
          setParseError(
            `Couldn't compare this file with your saved funds${dupJson.error ? ` (${dupJson.error})` : ""}. Parse it again before importing.`
          );
        }
      }
    } catch (err) {
      console.error("Coin CSV parse failed:", err);
      setParseError(
        err instanceof Error ? err.message : "Could not parse this file. Please check it's a valid Coin Order History export."
      );
    } finally {
      setParsing(false);
    }
  };

  const updateFund = (key: string, patch: Partial<PreviewFund>) => {
    setPreviewFunds((prev) => prev.map((f) => (f.key === key ? { ...f, ...patch } : f)));
  };

  const toggleLotType = (fundKey: string, lotIndex: number) => {
    setPreviewFunds((prev) =>
      prev.map((f) => {
        if (f.key !== fundKey) return f;
        const lots = f.lots.map((lot, i) =>
          i === lotIndex
            ? { ...lot, lot_type: (lot.lot_type === "sip" ? "lumpsum" : "sip") as LotType }
            : lot
        );
        return { ...f, lots };
      })
    );
  };

  const handleDeleteImport = async (imp: MFCASImport) => {
    const importId = imp.id;
    const ownerName = imp.owner === "praveen" ? "Praveen" : "Geetha";
    const lots = `${imp.rows_imported} lot${imp.rows_imported === 1 ? "" : "s"}`;
    const name = imp.filename ?? GENERIC_COIN_FILENAME;
    const lock = importLocks[importId];
    setUndeletable(lock ? { name, lock } : null);
    if (lock) return;
    if (
      !window.confirm(
        `Delete import '${name}' (${ownerName}, ${lots})? This removes its holdings, transactions and processing orders.`
      )
    ) {
      return;
    }
    setDeletingImportId(importId);
    try {
      const res = await fetch(`/api/mf/import/${importId}`, { method: "DELETE" });
      const json = await res.json().catch(() => ({}));
      if (res.status === 409 && json.lock) {
        setUndeletable({ name, lock: json.lock });
        return;
      }
      if (!res.ok) throw new Error(json.error ?? "Failed to delete import");
      setImportHistory((prev) => prev.filter((imp) => imp.id !== importId));
      setHistoryToast(`Deleted import (${json.deleted_holdings ?? 0} holding${json.deleted_holdings === 1 ? "" : "s"} removed)`);
      setTimeout(() => setHistoryToast(null), 3000);
    } catch (err) {
      console.error("Failed to delete import:", err);
      setHistoryToast("Failed to delete import");
      setTimeout(() => setHistoryToast(null), 3000);
    } finally {
      setDeletingImportId(null);
    }
  };

  // Already saved under a different scheme code — can't be imported.
  const isBlocked = (f: { isin: string; owner: Owner }) =>
    conflicts.some((c) => c.isin === f.isin && c.owner === f.owner);
  // A fund whose checkbox is off. One with only sales in the file has none.
  const isDeselected = (f: { isin: string; owner: Owner }) =>
    previewFunds.some((p) => p.isin === f.isin && p.owner === f.owner && !p.selected);
  const selectedFunds = previewFunds.filter((f) => f.selected && !isBlocked(f));
  const selectedSells = sellTransactions.filter((s) => !isBlocked(s) && !isDeselected(s));
  const currentPlans = (plans?.[duplicateAction] ?? []).filter((p) => {
    const fund = { isin: p.isin, owner: p.owner as Owner };
    return !isBlocked(fund) && !isDeselected(fund);
  });
  const planFor = (f: { isin: string; owner: Owner }) =>
    currentPlans.find((p) => p.isin === f.isin && p.owner === f.owner);
  const heldFunds = currentPlans.filter((p) => p.units_before > 0).length;
  const newLots = currentPlans.reduce((n, p) => n + p.inserts.length, 0);
  const newSales = currentPlans.reduce((n, p) => n + p.sells.length, 0);
  // A fund this file leaves with no units needs no SIP schedule.
  const stillHeld = (f: PreviewFund) => {
    const plan = planFor(f);
    return !plan || !!plan.blocked || plan.units_after > 0;
  };
  const sortedImportHistory = [...importHistory].sort((a, b) => b.imported_at.localeCompare(a.imported_at));
  const sharedUploadIds = sameUploadIds(importHistory);
  // Pending orders follow their fund's checkbox when the fund is in the
  // preview; a fund with only PROCESSING rows has no checkbox and is kept.
  const selectedPending = pendingOrders.filter(
    (p) => !isBlocked(p) && !isDeselected(p)
  );
  const pendingTotal = selectedPending.reduce((sum, p) => sum + p.amount, 0);
  // Without plans the file hasn't been compared with what's saved.
  const canConfirm =
    plans !== null &&
    (selectedFunds.length > 0 || selectedSells.length > 0 || selectedPending.length > 0 || cancelledOrders.length > 0);
  const selectedTotal = selectedFunds.reduce((sum, f) => sum + f.total_invested, 0);

  const foundTotalInvested = previewFunds.reduce((s, f) => s + f.total_invested, 0);
  const foundTotalLots = previewFunds.reduce((s, f) => s + f.lots.length, 0);
  const foundOwnerSplit = {
    praveen: previewFunds.filter((f) => f.owner === "praveen").reduce((s, f) => s + f.total_invested, 0),
    geetha: previewFunds.filter((f) => f.owner === "geetha").reduce((s, f) => s + f.total_invested, 0),
  };

  // SIP / lumpsum split of the lots found, so a misread order is visible
  // before importing. Follows the per-lot SIP / Lumpsum toggle.
  const foundLots = previewFunds
    .flatMap((f) => f.lots.map((lot, i) => ({ key: `${f.key}-${i}`, fund: f, lot })));
  const foundSips = foundLots.filter(({ lot }) => lot.lot_type === "sip");
  const foundLumpsums = foundLots
    .filter(({ lot }) => lot.lot_type !== "sip")
    .sort((a, b) => a.lot.trade_date.localeCompare(b.lot.trade_date));
  const sumLots = (lots: typeof foundLots) => lots.reduce((sum, { lot }) => sum + lot.amount, 0);

  const handleConfirmImport = async () => {
    if (!canConfirm) return;
    setConfirming(true);
    setParseError(null);
    setImportInfo(null);
    try {
      const res = await fetch("/api/mf/import/coin/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          duplicate_action: duplicateAction,
          filename: parsedFileName,
          funds: selectedFunds.map((f) => ({
            isin: f.isin,
            scheme_code: f.scheme_code,
            scheme_name: f.scheme_name,
            owner: f.owner,
            category: f.category,
            amc: f.amc,
            lots: f.lots,
          })),
          sells: selectedSells,
          pending_orders: selectedPending,
          cancelled_orders: cancelledOrders,
        }),
      });
      const json = await res.json();
      // A re-import with nothing new still needs the SIP review step, so
      // missing schedules (e.g. a second SIP date) can be added.
      const nothingNew =
        res.status === 400 && typeof json.error === "string" && json.error.includes("already imported");
      if (!res.ok && !nothingNew) {
        setParseError(json.error ?? "Import failed.");
        return;
      }
      if (nothingNew) {
        setImportInfo("All lots were already imported — reviewing SIP schedules");
        const detected = detectActiveSips(withCancelledSips(withPendingSips(selectedFunds.filter(stillHeld), selectedPending), cancelledOrders));
        if (detected.length > 0) {
          setSipCandidates(detected);
          setSipSelected(Object.fromEntries(detected.map((d) => [d.key, true])));
          setShowSipStep(true);
        } else {
          setImportInfo("All lots were already imported — no SIP lots found to review.");
        }
        return;
      }
      const problems: string[] = [
        ...(Array.isArray(json.blocked) ? json.blocked : []).map(
          (b: { owner: string; scheme_name: string; reason: string }) =>
            `${b.scheme_name} (${b.owner === "praveen" ? "Praveen" : "Geetha"}) wasn't imported: ${b.reason}`
        ),
        ...(Array.isArray(json.errors) ? json.errors : []),
      ];
      if (problems.length > 0) setParseError(problems.join("\n"));
      const extras = [
        json.sells_applied > 0 ? `${json.sells_applied} sell${json.sells_applied === 1 ? "" : "s"} applied` : null,
        json.funds_exited > 0 ? `${json.funds_exited} fund${json.funds_exited === 1 ? "" : "s"} fully exited` : null,
        json.lots_reduced > 0 ? `${json.lots_reduced} lot${json.lots_reduced === 1 ? "" : "s"} reduced` : null,
        json.sells_ignored > 0 ? `${plural(json.sells_ignored, "sale")} ignored` : null,
        json.pending_saved > 0
          ? `${json.pending_saved} processing order${json.pending_saved === 1 ? "" : "s"} saved`
          : null,
        json.pending_cleared > 0 ? `${json.pending_cleared} settled` : null,
      ].filter(Boolean);
      const lotsPart =
        json.lots_imported > 0
          ? `${json.funds_imported} fund${json.funds_imported === 1 ? "" : "s"} imported (${json.lots_imported} lot${json.lots_imported === 1 ? "" : "s"} total)`
          : "No new lots";
      setImportSuccess(lotsPart + (extras.length > 0 ? ` · ${extras.join(" · ")}` : ""));

      const detected = detectActiveSips(withCancelledSips(withPendingSips(selectedFunds.filter(stillHeld), selectedPending), cancelledOrders));
      if (detected.length > 0) {
        setSipCandidates(detected);
        setSipSelected(Object.fromEntries(detected.map((d) => [d.key, true])));
        setShowSipStep(true);
      } else if (problems.length === 0) {
        setTimeout(() => {
          router.push("/dashboard");
        }, 2000);
      }
    } catch (err) {
      console.error("Coin CSV import failed:", err);
      setParseError("Import failed. Please try again.");
    } finally {
      setConfirming(false);
    }
  };

  const updateSipFrequency = (key: string, frequency: SIPFrequency) => {
    setSipCandidates((prev) => prev.map((c) => (c.key === key ? { ...c, frequency } : c)));
  };

  const handleSkipDetectedSips = () => {
    setShowSipStep(false);
    router.push("/dashboard");
  };

  const handleAddDetectedSips = async () => {
    const selected = sipCandidates.filter((c) => sipSelected[c.key]);
    if (selected.length === 0) return;
    setAddingSips(true);
    setSipAddResult(null);
    try {
      const res = await fetch("/api/mf/sip/bulk", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sips: selected.map((c) => ({
            scheme_name: c.scheme_name,
            scheme_code: c.scheme_code,
            owner: c.owner,
            amount: c.amount,
            sip_date: c.sip_date,
            category: c.category,
            frequency: c.frequency,
            start_date: c.start_date,
          })),
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? "Failed to add SIPs");
      const skippedItems: { scheme_name: string; sip_date: number }[] = Array.isArray(json.skipped_items)
        ? json.skipped_items
        : [];
      const skippedDetail =
        skippedItems.length > 0
          ? ` (${skippedItems.map((i) => `${i.scheme_name} · ${i.sip_date}${ordinalSuffix(i.sip_date)}`).join("; ")})`
          : "";
      setSipAddResult(`${json.created} SIP(s) added, ${json.skipped} already existed${skippedDetail}`);
    } catch (err) {
      console.error("Failed to add detected SIPs:", err);
      setSipAddResult("Failed to add SIPs. Please try again.");
    } finally {
      setAddingSips(false);
    }
  };

  // --- Manual add handlers ---

  const handleManualSchemeSearch = async (query: string) => {
    setMSchemeName(query);
    setMSchemeCode(null);
    setMDetection(null);
    setMCategoryConfirmed(false);
    setMShowCategoryDropdown(false);
    if (query.trim().length < 3) {
      setMSearchResults([]);
      return;
    }
    setMSearching(true);
    try {
      const res = await fetch(
        `https://api.mfapi.in/mf/search?q=${encodeURIComponent(query)}`
      );
      if (res.ok) {
        const data = await res.json();
        setMSearchResults(Array.isArray(data) ? data.slice(0, 8) : []);
      } else {
        setMSearchResults([]);
      }
    } catch {
      setMSearchResults([]);
    } finally {
      setMSearching(false);
    }
  };

  const selectManualScheme = async (scheme: SchemeSearchResult) => {
    setMSchemeName(scheme.schemeName);
    setMSchemeCode(String(scheme.schemeCode));
    setMSearchResults([]);

    const detection = detectCategory(scheme.schemeName);
    setMDetection(detection);
    setMCategoryConfirmed(false);
    if (detection.confidence === "low") {
      setMCategory("");
      setMShowCategoryDropdown(true);
    } else {
      setMCategory(detection.category);
      setMShowCategoryDropdown(false);
    }

    try {
      const res = await fetch(`https://api.mfapi.in/mf/${scheme.schemeCode}`);
      if (res.ok) {
        const json = await res.json();
        const fundHouse = json?.meta?.fund_house;
        if (typeof fundHouse === "string" && fundHouse) {
          setMAmc(fundHouse);
        }
      }
    } catch {
      // best-effort only — AMC field stays editable regardless.
    }
  };

  const handleUseDetectedCategory = () => {
    if (!mDetection) return;
    setMCategory(mDetection.category);
    setMCategoryConfirmed(true);
    setMShowCategoryDropdown(false);
  };

  const handleSelectCategory = (category: string) => {
    setMCategory(category);
    setMCategoryConfirmed(true);
    setMShowCategoryDropdown(false);
  };

  const resetManualForm = () => {
    setMOwner("praveen");
    setMSchemeName("");
    setMSchemeCode(null);
    setMCategory("");
    setMDetection(null);
    setMCategoryConfirmed(false);
    setMShowCategoryDropdown(false);
    setMAmc("");
    setMUnits("");
    setMAvgNav("");
    setMInvested("");
    setMAsOnDate(daysAgoIso(30));
    setMDateTouched(false);
    setMDateError(null);
    setMNavError(null);
    setMNavExhausted(false);
    setMNavSlow(false);
    setMNavLoading(false);
    setMManualMode(false);
    setMSearchResults([]);
  };

  const handleDateChange = (value: string) => {
    setMAsOnDate(value);
    setMDateTouched(true);
    setMDateError(value > todayIso() ? "Purchase date cannot be in the future" : null);
  };

  const switchToManual = () => {
    setMManualMode(true);
    setMNavLoading(false);
    setMNavSlow(false);
    setMNavError(null);
    setMNavExhausted(false);
  };

  const switchToAutoFetch = () => {
    setMAvgNav("");
    setMUnits("");
    setMNavError(null);
    setMNavExhausted(false);
    setMNavSlow(false);
    setMManualMode(false);
  };

  const handleAddFundManually = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setMError(null);

    const units = Number(mUnits);
    const avgNav = Number(mAvgNav);
    const invested = Number(mInvested);

    if (!mSchemeName.trim()) {
      setMError("Fund name is required.");
      return;
    }
    if (!mCategory) {
      setMError("Category is required.");
      return;
    }
    if (mSchemeCode && !mCategoryConfirmed) {
      setMError("Confirm the fund category before continuing.");
      return;
    }
    if (!Number.isFinite(units) || units <= 0) {
      setMError("Units must be a positive number.");
      return;
    }
    if (!Number.isFinite(avgNav) || avgNav <= 0) {
      setMError("Average NAV must be a positive number.");
      return;
    }
    if (!Number.isFinite(invested) || invested <= 0) {
      setMError("Invested amount must be a positive number.");
      return;
    }
    if (!mAsOnDate) {
      setMError("As on date is required.");
      return;
    }
    if (mAsOnDate > todayIso()) {
      setMError("Purchase date cannot be in the future.");
      return;
    }

    setMSaving(true);
    try {
      const res = await fetch("/api/mf/holdings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          owner: mOwner,
          scheme_code: mSchemeCode,
          scheme_name: mSchemeName.trim(),
          category: mCategory,
          amc: mAmc.trim() || null,
          units,
          avg_nav: avgNav,
          invested_amount: invested,
          as_on_date: mAsOnDate,
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        setMError(json.error ?? "Failed to add fund.");
        return;
      }
      setMToast(true);
      setTimeout(() => setMToast(false), 3000);
      resetManualForm();
    } catch (err) {
      console.error("Failed to add fund:", err);
      setMError("Failed to add fund. Please try again.");
    } finally {
      setMSaving(false);
    }
  };

  // Once a fund is picked from search, the rest of the form waits for the
  // category to be confirmed (auto-detected or manually chosen) before
  // enabling — manual-only entry (no fund picked) is never gated this way.
  const formLocked = !!mSchemeCode && !mCategoryConfirmed;

  return (
    <div className="min-h-screen bg-slate-50">
      <AppHeader userEmail={userEmail} />

      <main className="mx-auto max-w-6xl px-4 py-8">
        <div className="mb-5">
          <h1 className="text-lg font-semibold text-slate-800">Import holdings</h1>
          <p className="mt-1 text-sm text-slate-500">
            Import your holdings from Zerodha Coin order history. Works for both
            Praveen (YE7266) and Geetha (EKT509).
          </p>
        </div>

        {/* Primary — Zerodha Coin CSV import */}
        <div className="rounded-xl border-2 border-blue-200 bg-white p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-lg">🪙</span>
              <h2 className="text-base font-semibold text-slate-800">
                Import from Zerodha Coin (Best option)
              </h2>
            </div>
            <span className="rounded-full bg-blue-600 px-2.5 py-1 text-xs font-bold text-white">
              Recommended ★
            </span>
          </div>
          <p className="mt-2 text-sm text-slate-500">
            Your complete order history with exact purchase dates, amounts, and
            NAV per transaction. Covers both accounts.
          </p>

          <div className="mt-3 rounded-lg bg-blue-50 px-3 py-2">
            <p className="text-xs text-blue-800">
              💡 Unlike CAMS/KFintech statements, Coin CSV has every purchase lot
              with exact NAV and date — giving you precise cost basis per lot.
            </p>
          </div>

          <ol className="mt-4 grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2">
            {COIN_STEPS.map((step, i) => (
              <li key={i} className="flex items-start gap-3">
                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-blue-100 text-xs font-semibold text-blue-700">
                  {i + 1}
                </span>
                <span className="text-sm text-slate-600">{step}</span>
              </li>
            ))}
          </ol>

          <div className="mt-5">
            <div
              onClick={() => fileInputRef.current?.click()}
              onDragOver={(e) => {
                e.preventDefault();
                setDragOver(true);
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={handleDrop}
              className={`cursor-pointer rounded-xl border-2 border-dashed px-6 py-8 text-center transition ${
                dragOver
                  ? "border-blue-500 bg-blue-50"
                  : "border-slate-300 bg-slate-50 hover:border-slate-400"
              }`}
            >
              <input
                ref={fileInputRef}
                type="file"
                accept=".csv"
                multiple
                className="hidden"
                onChange={handleFileInputChange}
              />
              <p className="text-sm font-medium text-slate-600">
                Drop CSV(s) here or click to browse
              </p>
              <p className="mt-1 text-xs text-slate-400">
                Supports both YE7266 and EKT509 — owner auto-detected from file
              </p>
            </div>

            {coinFiles.length > 0 && (
              <div className="mt-3 space-y-2">
                {coinFiles.map((f, i) => (
                  <div
                    key={`${f.name}-${i}`}
                    className="flex items-center justify-between rounded-lg border border-slate-200 bg-white px-3 py-2"
                  >
                    <div>
                      <p className="text-sm font-medium text-slate-700">{f.name}</p>
                      <p className="text-xs text-slate-400">{(f.size / 1024).toFixed(1)} KB</p>
                    </div>
                    <button
                      type="button"
                      onClick={() => removeCoinFile(i)}
                      className="text-xs font-medium text-slate-400 hover:text-red-600"
                    >
                      Remove
                    </button>
                  </div>
                ))}
                <button
                  onClick={handleParsePreview}
                  disabled={parsing}
                  className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {parsing ? "Parsing…" : "Parse & Preview"}
                </button>
              </div>
            )}

            {parseError && (
              <p className="mt-3 whitespace-pre-line rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">
                {parseError}
              </p>
            )}

            {importSuccess && (
              <p className="mt-3 rounded-lg bg-green-50 px-3 py-2 text-sm text-green-700">
                {importSuccess}
                {!parseError && !showSipStep && " — redirecting to dashboard…"}
              </p>
            )}

            {importInfo && (
              <p className="mt-3 rounded-lg bg-blue-50 px-3 py-2 text-sm text-blue-700">
                {importInfo}
              </p>
            )}
          </div>
        </div>

        <div className="mt-6 grid grid-cols-1 gap-6 lg:grid-cols-2">
          {/* Secondary — Add fund manually */}
          <div className="rounded-xl border border-slate-200 bg-white p-5">
            <h2 className="text-base font-semibold text-slate-800">
              Add fund manually
            </h2>

            {mToast && (
              <p className="mt-3 rounded-lg bg-green-50 px-3 py-2 text-sm text-green-700">
                Fund added successfully
              </p>
            )}

            <form onSubmit={handleAddFundManually} className="mt-4 space-y-4">
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-700">
                  Owner
                </label>
                <div className="flex gap-2">
                  {(["praveen", "geetha"] as Owner[]).map((o) => (
                    <button
                      key={o}
                      type="button"
                      onClick={() => setMOwner(o)}
                      className={`flex-1 rounded-lg border px-3 py-2 text-sm font-medium transition ${
                        mOwner === o
                          ? "border-blue-600 bg-blue-50 text-blue-700"
                          : "border-slate-300 text-slate-600 hover:bg-slate-50"
                      }`}
                    >
                      {o === "praveen" ? "Praveen" : "Geetha"}
                    </button>
                  ))}
                </div>
              </div>

              <div className="relative">
                <label className="mb-1 block text-xs font-medium text-slate-700">
                  Fund name
                </label>
                <input
                  type="text"
                  value={mSchemeName}
                  onChange={(e) => handleManualSchemeSearch(e.target.value)}
                  placeholder="Search mfapi.in…"
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                />
                {mSearching && (
                  <p className="mt-1 text-xs text-slate-400">Searching…</p>
                )}
                {mSearchResults.length > 0 && (
                  <ul className="absolute z-10 mt-1 max-h-56 w-full overflow-auto rounded-lg border border-slate-200 bg-white shadow-lg">
                    {mSearchResults.map((s) => (
                      <li key={s.schemeCode}>
                        <button
                          type="button"
                          onClick={() => selectManualScheme(s)}
                          className="block w-full truncate px-3 py-2 text-left text-sm text-slate-700 hover:bg-slate-50"
                        >
                          {s.schemeName}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}

                {mSchemeCode && mCategoryConfirmed && (
                  <div className="mt-2 flex items-center gap-2">
                    <span className="rounded-full bg-green-100 px-2 py-0.5 text-xs font-medium text-green-700">
                      {mCategory}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setMCategoryConfirmed(false);
                        setMShowCategoryDropdown(true);
                      }}
                      className="text-xs font-medium text-blue-600 hover:underline"
                    >
                      Change
                    </button>
                  </div>
                )}

                {mSchemeCode && !mCategoryConfirmed && mDetection && (
                  <div
                    className={`mt-2 rounded-lg border p-3 ${
                      mDetection.confidence === "high"
                        ? "border-green-200 bg-green-50"
                        : mDetection.confidence === "medium"
                          ? "border-amber-200 bg-amber-50"
                          : "border-slate-300 bg-slate-100"
                    }`}
                  >
                    <p className="text-xs font-semibold text-slate-700">🏷️ Detected category</p>

                    {mDetection.confidence === "low" ? (
                      <p className="mt-1 text-xs text-slate-500">Could not detect — please select below</p>
                    ) : (
                      <>
                        <p className="mt-1.5 text-sm font-semibold text-slate-800">{mDetection.category}</p>
                        <p className="text-xs text-slate-500">&quot;{mDetection.reason}&quot;</p>
                        <div className="mt-2 flex items-center gap-3">
                          <button
                            type="button"
                            onClick={handleUseDetectedCategory}
                            className="text-xs font-semibold text-green-700 hover:underline"
                          >
                            ✓ Use this
                          </button>
                          <button
                            type="button"
                            onClick={() => setMShowCategoryDropdown((prev) => !prev)}
                            className="text-xs font-medium text-blue-600 hover:underline"
                          >
                            Change category ▾
                          </button>
                        </div>
                      </>
                    )}

                    {mShowCategoryDropdown && (
                      <div className="mt-3 rounded-lg border border-slate-200 bg-white p-2">
                        <p className="mb-1 px-1 text-[10px] font-medium uppercase tracking-wide text-slate-400">
                          Select category
                        </p>
                        <div className="max-h-48 overflow-y-auto">
                          {CATEGORY_OPTIONS.map((c) => (
                            <button
                              key={c}
                              type="button"
                              onClick={() => handleSelectCategory(c)}
                              className={`flex w-full items-center justify-between rounded px-2 py-1.5 text-left text-xs transition hover:bg-slate-50 ${
                                c === mDetection.category ? "font-semibold text-blue-700" : "text-slate-700"
                              }`}
                            >
                              <span>
                                {c}
                                {c === mDetection.category && (
                                  <span className="ml-1.5 text-[10px] font-normal text-blue-500">(detected)</span>
                                )}
                              </span>
                              {c === mCategory && <span className="text-green-600">✓</span>}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="mb-1 block text-xs font-medium text-slate-700">
                    Category
                  </label>
                  {mSchemeCode ? (
                    <div className="flex h-[38px] items-center rounded-lg border border-slate-200 bg-slate-50 px-3 text-sm text-slate-600">
                      {mCategoryConfirmed ? mCategory : "Pending confirmation above"}
                    </div>
                  ) : (
                    <select
                      value={mCategory}
                      onChange={(e) => setMCategory(e.target.value)}
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                    >
                      <option value="" disabled>
                        Select category
                      </option>
                      {CATEGORY_OPTIONS.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </select>
                  )}
                </div>

                <div>
                  <label className="mb-1 block text-xs font-medium text-slate-700">
                    AMC
                  </label>
                  <input
                    type="text"
                    value={mAmc}
                    onChange={(e) => setMAmc(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                  />
                </div>

                <div>
                  <label className="mb-1 block text-xs font-medium text-slate-700">
                    Invested amount (₹)
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    min={0}
                    value={mInvested}
                    disabled={formLocked}
                    onChange={(e) => setMInvested(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500 disabled:cursor-not-allowed disabled:bg-slate-100 disabled:text-slate-400"
                  />
                </div>

                <div>
                  <label className="mb-1 block text-xs font-medium text-slate-700">
                    As on date
                  </label>
                  <input
                    type="date"
                    value={mAsOnDate}
                    max={todayIso()}
                    disabled={formLocked}
                    onChange={(e) => handleDateChange(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500 disabled:cursor-not-allowed disabled:bg-slate-100 disabled:text-slate-400"
                  />
                  {formLocked ? (
                    <p className="mt-1 text-xs text-amber-600">Select a category to continue</p>
                  ) : mDateError ? (
                    <p className="mt-1 text-xs text-red-600">{mDateError}</p>
                  ) : mManualMode ? (
                    <p className="mt-1 text-xs text-slate-400">
                      Manual entry — NAV won&apos;t be re-fetched
                    </p>
                  ) : mSchemeCode ? (
                    <p className="mt-1 text-xs text-slate-400">
                      NAV will be auto-fetched for the selected date
                    </p>
                  ) : (
                    mDateTouched && (
                      <p className="mt-1 text-xs text-amber-600">
                        Select a fund first to fetch NAV
                      </p>
                    )
                  )}
                </div>

                <div>
                  <label className="mb-1 flex items-center gap-1 text-xs font-medium text-slate-700">
                    {!mManualMode && <span aria-hidden="true">🔒</span>} Avg NAV (₹)
                  </label>
                  <div className="relative">
                    {mNavLoading ? (
                      <div className="flex h-[38px] w-full items-center rounded-lg border border-slate-200 bg-slate-100 px-3">
                        <div className="h-3.5 w-16 animate-pulse rounded bg-slate-300" />
                      </div>
                    ) : mManualMode ? (
                      <input
                        type="number"
                        step="0.0001"
                        min={0}
                        value={mAvgNav}
                        disabled={formLocked}
                        onChange={(e) => setMAvgNav(e.target.value)}
                        placeholder="Enter NAV"
                        className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500 disabled:cursor-not-allowed disabled:bg-slate-100 disabled:text-slate-400"
                      />
                    ) : (
                      <input
                        type="text"
                        readOnly
                        value={mAvgNav ? `₹${mAvgNav}` : ""}
                        placeholder="Auto-filled"
                        className="w-full cursor-not-allowed rounded-lg border border-slate-200 bg-slate-100 px-3 py-2 text-sm text-slate-600"
                      />
                    )}
                  </div>

                  {mManualMode ? (
                    <button
                      type="button"
                      onClick={switchToAutoFetch}
                      disabled={formLocked}
                      className="mt-1 text-xs font-medium text-blue-600 hover:underline disabled:cursor-not-allowed disabled:text-slate-400 disabled:no-underline"
                    >
                      Auto-fetch
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={switchToManual}
                      disabled={formLocked}
                      className="mt-1 text-xs font-medium text-blue-600 hover:underline disabled:cursor-not-allowed disabled:text-slate-400 disabled:no-underline"
                    >
                      Enter manually
                    </button>
                  )}

                  {mNavSlow && mNavLoading && (
                    <div className="mt-1.5 rounded-lg bg-amber-50 px-2 py-1.5">
                      <p className="text-xs text-amber-700">
                        Taking longer than usual… you can enter NAV manually below
                      </p>
                      <button
                        type="button"
                        onClick={switchToManual}
                        className="mt-1 text-xs font-semibold text-blue-600 hover:underline"
                      >
                        Enter manually
                      </button>
                    </div>
                  )}

                  {mNavError && !mManualMode && (
                    <div
                      className={`mt-1.5 flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 ${
                        mNavExhausted ? "bg-red-50" : ""
                      }`}
                    >
                      <p className={`text-xs ${mNavExhausted ? "text-red-600" : "text-amber-600"}`}>
                        {mNavError}
                      </p>
                      {mNavExhausted && (
                        <button
                          type="button"
                          onClick={switchToManual}
                          className="shrink-0 text-xs font-semibold text-blue-600 hover:underline"
                        >
                          Enter manually
                        </button>
                      )}
                    </div>
                  )}
                </div>

                <div>
                  <label className="mb-1 flex items-center gap-1 text-xs font-medium text-slate-700">
                    {!mManualMode && <span aria-hidden="true">🔒</span>} Units
                  </label>
                  {mNavLoading ? (
                    <div className="flex h-[38px] w-full items-center rounded-lg border border-slate-200 bg-slate-100 px-3">
                      <div className="h-3.5 w-16 animate-pulse rounded bg-slate-300" />
                    </div>
                  ) : mManualMode ? (
                    <input
                      type="number"
                      step="0.0001"
                      min={0}
                      value={mUnits}
                      disabled={formLocked}
                      onChange={(e) => setMUnits(e.target.value)}
                      placeholder="Enter units"
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500 disabled:cursor-not-allowed disabled:bg-slate-100 disabled:text-slate-400"
                    />
                  ) : (
                    <input
                      type="text"
                      readOnly
                      value={mUnits}
                      placeholder="Auto-calculated"
                      className="w-full cursor-not-allowed rounded-lg border border-slate-200 bg-slate-100 px-3 py-2 text-sm text-slate-600"
                    />
                  )}
                </div>
              </div>

              {mError && (
                <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">
                  {mError}
                </p>
              )}

              <button
                type="submit"
                disabled={mSaving || mNavLoading || !!mDateError || formLocked}
                className="w-full rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white transition hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {mSaving ? "Adding…" : mNavLoading ? "Fetching NAV…" : "Add Fund"}
              </button>
            </form>
          </div>

          {/* Tertiary — Other import options */}
          <div className="rounded-xl border border-slate-200 bg-white p-5">
            <h2 className="text-base font-semibold text-slate-800">
              Other import options
            </h2>
            <p className="mt-2 text-sm text-slate-500">
              Use Zerodha Coin CSV for best accuracy — these alternatives only
              cover funds serviced by that RTA.
            </p>

            <ul className="mt-4 space-y-3">
              <li className="rounded-lg border border-slate-200 px-3 py-2">
                <p className="text-sm font-medium text-slate-700">CAMS CSV</p>
                <p className="mt-0.5 text-xs text-slate-500">
                  camsonline.com → Mailback Services — CAMS-serviced funds only
                </p>
              </li>
              <li className="rounded-lg border border-slate-200 px-3 py-2">
                <p className="text-sm font-medium text-slate-700">KFintech CSV</p>
                <p className="mt-0.5 text-xs text-slate-500">
                  kfintech.com — KFintech-serviced funds only
                </p>
              </li>
            </ul>
          </div>
        </div>

        {/* Import history — full width */}
        <div className="mt-6 rounded-xl border border-slate-200 bg-white p-5">
          <div className="mb-2 flex items-center justify-between">
            <h3 className="text-sm font-semibold text-slate-800">
              Import history
            </h3>
            {historyToast && (
              <p className="text-xs font-medium text-slate-500">{historyToast}</p>
            )}
          </div>
          {undeletable && (
            <div role="alert" className="mb-3 rounded-lg border border-red-300 bg-red-50 p-3 text-xs text-red-700">
              <div className="flex items-start justify-between gap-3">
                <p className="text-sm font-semibold text-red-800">&lsquo;{undeletable.name}&rsquo; can&apos;t be deleted</p>
                <button
                  type="button"
                  onClick={() => setUndeletable(null)}
                  className="shrink-0 font-medium text-red-700 hover:underline"
                >
                  Dismiss
                </button>
              </div>
              <p className="mt-1">{undeletable.lock.message}</p>
              <ul className="mt-1.5 space-y-0.5">
                {undeletable.lock.sales.map((s, i) => (
                  <li key={i}>
                    • {s.scheme_name} — {formatUnits(s.units)} units sold on {s.trade_date} for {formatMoney(s.amount)}
                  </li>
                ))}
                {undeletable.lock.purchases.map((p, i) => (
                  <li key={i}>
                    • {p.scheme_name} — {formatUnits(p.units)} units bought on {p.trade_date};{" "}
                    {p.sales.map((s) => `${formatUnits(s.units)} sold on ${s.trade_date} for ${formatMoney(s.amount)}`).join(", ")}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div className="overflow-x-auto rounded-lg border border-slate-200">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-xs text-slate-500">
                  <th className="px-3 py-2 font-medium">Date</th>
                  <th className="px-3 py-2 font-medium">Owner</th>
                  <th className="px-3 py-2 font-medium">File</th>
                  <th className="px-3 py-2 font-medium">Rows</th>
                  <th className="px-3 py-2 font-medium">Status</th>
                  <th className="px-3 py-2 font-medium text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {importHistory.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="px-3 py-4 text-center text-slate-400">
                      No imports yet.
                    </td>
                  </tr>
                ) : (
                  sortedImportHistory.map((imp) => {
                    const sharedUpload = sharedUploadIds.has(imp.id);
                    const genericName = imp.filename === GENERIC_COIN_FILENAME;
                    const pendingCount = initialPendingCounts[imp.id] ?? 0;
                    const lock = importLocks[imp.id];
                    return (
                    <tr key={imp.id} className="border-b border-slate-100 last:border-0">
                      <td
                        className={`whitespace-nowrap px-3 py-2 text-slate-600 ${
                          sharedUpload ? "border-l-2 border-l-indigo-300" : ""
                        }`}
                      >
                        {formatImportedAt(imp.imported_at)}
                      </td>
                      <td className="px-3 py-2">
                        <span
                          className={`inline-flex h-5 w-5 items-center justify-center rounded-full text-[10px] font-semibold ${
                            imp.owner === "praveen"
                              ? "bg-blue-100 text-blue-700"
                              : "bg-amber-100 text-amber-700"
                          }`}
                        >
                          {imp.owner === "praveen" ? "P" : "G"}
                        </span>
                      </td>
                      <td className="max-w-[16rem] px-3 py-2">
                        <p
                          className={`truncate ${genericName ? "italic text-slate-400" : "text-slate-700"}`}
                          title={
                            genericName
                              ? "File name not recorded (imported before this was tracked)"
                              : imp.filename ?? undefined
                          }
                        >
                          {imp.filename ?? "—"}
                        </p>
                        <p className="text-[11px] text-slate-400">
                          {importSourceLabel(imp.filename)}
                          {sharedUpload && (
                            <span title="One upload created an import row for each owner"> · same file</span>
                          )}
                        </p>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 text-slate-600">
                        {imp.rows_imported === 0 && pendingCount > 0 ? (
                          <span title="Deleting this import also removes its processing orders.">
                            0 lots · {pendingCount} processing
                          </span>
                        ) : (
                          imp.rows_imported
                        )}
                      </td>
                      <td className="px-3 py-2">
                        <span
                          className={`rounded-full px-2 py-0.5 text-xs font-medium ${
                            imp.status === "success"
                              ? "bg-green-100 text-green-700"
                              : imp.status === "partial"
                                ? "bg-amber-100 text-amber-700"
                                : "bg-red-100 text-red-700"
                          }`}
                        >
                          {imp.status ?? "unknown"}
                        </span>
                      </td>
                      <td className="px-3 py-2 text-right">
                        <button
                          type="button"
                          onClick={() => handleDeleteImport(imp)}
                          disabled={deletingImportId === imp.id}
                          aria-label={lock ? "Why this import can't be deleted" : "Delete import"}
                          title={lock ? `Can't be deleted: ${lock.sales.length > 0 ? "includes sales" : "purchases were later sold"}` : "Delete import and all its holdings"}
                          className="rounded-md px-1.5 py-1 text-slate-400 transition hover:bg-red-50 hover:text-red-600 disabled:cursor-not-allowed disabled:opacity-60"
                        >
                          {deletingImportId === imp.id ? "…" : lock ? "🔒" : "🗑"}
                        </button>
                      </td>
                    </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>

        {/* Preview & confirm — full width */}
        {(previewFunds.length > 0 || sellTransactions.length > 0 || pendingOrders.length > 0) && (
          <div className="mt-6 rounded-xl border border-slate-200 bg-white p-5">
            <h3 className="mb-1 text-base font-semibold text-slate-800">
              Found {previewFunds.length} mutual fund{previewFunds.length === 1 ? "" : "s"} · {foundTotalLots} purchase
              lot{foundTotalLots === 1 ? "" : "s"} · {formatMoney(foundTotalInvested)} total
              {pendingOrders.length > 0 && (
                <span className="ml-1 text-sm font-normal text-slate-500">
                  + {formatMoney(pendingOrders.reduce((sum, p) => sum + p.amount, 0))} processing
                </span>
              )}
            </h3>
            <p className="text-sm text-slate-500">
              Praveen: {formatMoney(foundOwnerSplit.praveen)} · Geetha: {formatMoney(foundOwnerSplit.geetha)}
              {excludedEtfs.length > 0 && ` · Excluded ${excludedEtfs.length} ETF${excludedEtfs.length === 1 ? "" : "s"}`}
            </p>
            {foundLots.length > 0 && (
              <p className="mt-1 text-sm text-slate-500">
                <span className="font-medium text-blue-700">
                  SIP: {foundSips.length} · {formatMoney(sumLots(foundSips))}
                </span>
                {" · "}
                <span className="font-medium text-violet-700">
                  Lumpsum: {foundLumpsums.length} · {formatMoney(sumLots(foundLumpsums))}
                </span>
              </p>
            )}

            {conflicts.length > 0 && (
              <div role="alert" className="mt-4 rounded-lg border border-red-300 bg-red-50 p-3">
                <p className="text-sm font-semibold text-red-800">
                  ⛔ {conflicts.length} fund{conflicts.length === 1 ? "" : "s"} blocked — already saved under a different
                  scheme code
                </p>
                <ul className="mt-1.5 space-y-0.5 text-xs text-red-700">
                  {conflicts.map((c) => (
                    <li key={`${c.owner}-${c.isin}-${c.scheme_code}`}>
                      • {c.scheme_name} ({c.owner === "praveen" ? "Praveen" : "Geetha"}) — saved as{" "}
                      <strong>{c.saved_codes.join(", ")}</strong>, this CSV&apos;s ISIN {c.isin} is{" "}
                      <strong>{c.scheme_code ?? "not verified"}</strong>
                    </li>
                  ))}
                </ul>
                <p className="mt-2 text-xs text-red-700">
                  Importing would split the holding. Its purchases, sales and processing orders are left out until the
                  saved records are corrected; then parse this file again. Other funds can be imported now.
                </p>
              </div>
            )}

            {unresolvedFunds.length > 0 && (
              <div role="alert" className="mt-4 rounded-lg border border-amber-200 bg-amber-50 p-3">
                <p className="text-sm font-semibold text-amber-800">
                  ⚠️ {unresolvedFunds.length} fund{unresolvedFunds.length === 1 ? "" : "s"} without a verified scheme code
                </p>
                <ul className="mt-1.5 space-y-0.5 text-xs text-amber-700">
                  {unresolvedFunds.map((u) => (
                    <li key={u.isin}>
                      • {u.scheme_name} ({u.isin}) — {u.reason}
                    </li>
                  ))}
                </ul>
                <p className="mt-2 text-xs text-amber-700">
                  New ones are saved without a live NAV. You can deselect them and import later instead.
                </p>
              </div>
            )}

            {plans && (
              <fieldset className="mt-4 rounded-lg border border-slate-200 bg-slate-50 p-3">
                <legend className="sr-only">How to import</legend>
                <p className="text-xs font-medium text-slate-700">
                  {heldFunds > 0 ? `You already hold ${plural(heldFunds, "fund")} in this file. ` : ""}How should it be
                  imported?
                </p>
                <div className="mt-1.5 space-y-1.5">
                  {IMPORT_MODES.map(([value, label]) => (
                    <label key={value} className="flex items-center gap-2 text-xs text-slate-700">
                      <input
                        type="radio"
                        name="duplicate_action"
                        checked={duplicateAction === value}
                        onChange={() => setDuplicateAction(value)}
                      />
                      {label}
                    </label>
                  ))}
                </div>
              </fieldset>
            )}

            {currentPlans.length > 0 && <ImportPlanTable plans={currentPlans} mode={duplicateAction} />}

            {previewFunds.length > 0 && (
            <div className="mt-4 overflow-x-auto rounded-lg border border-slate-200">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-xs text-slate-500">
                    <th className="px-3 py-2 font-medium">
                      <input
                        type="checkbox"
                        checked={previewFunds.every((f) => f.selected)}
                        onChange={(e) =>
                          setPreviewFunds((prev) => prev.map((f) => ({ ...f, selected: e.target.checked })))
                        }
                      />
                    </th>
                    <th className="px-3 py-2 font-medium">Fund</th>
                    <th className="px-3 py-2 font-medium">Owner</th>
                    <th className="px-3 py-2 font-medium">Category</th>
                    <th className="px-3 py-2 font-medium">Lots</th>
                    <th className="px-3 py-2 font-medium">Total invested</th>
                    <th className="px-3 py-2 font-medium">Avg NAV</th>
                    <th className="px-3 py-2 font-medium">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {previewFunds.map((f) => (
                    <>
                      <tr
                        key={f.key}
                        className={`border-b border-slate-100 last:border-0 ${
                          isBlocked(f) || planFor(f)?.blocked ? "bg-red-50" : ""
                        }`}
                      >
                        <td className="px-3 py-2">
                          <input
                            type="checkbox"
                            checked={f.selected && !isBlocked(f)}
                            disabled={isBlocked(f)}
                            title={isBlocked(f) ? "Blocked: saved under a different scheme code" : undefined}
                            onChange={(e) => updateFund(f.key, { selected: e.target.checked })}
                          />
                        </td>
                        <td className="px-3 py-2 text-slate-800">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate">{f.scheme_name}</span>
                          </div>
                          {!f.scheme_code && (
                            <p className="mt-0.5 text-xs text-amber-700">Scheme code not verified</p>
                          )}
                        </td>
                        <td className="px-3 py-2">
                          <span
                            className={`inline-flex h-5 w-5 items-center justify-center rounded-full text-[10px] font-semibold ${
                              f.owner === "praveen" ? "bg-blue-100 text-blue-700" : "bg-amber-100 text-amber-700"
                            }`}
                          >
                            {f.owner === "praveen" ? "P" : "G"}
                          </span>
                        </td>
                        <td className="px-3 py-2">
                          <div className="flex items-center gap-1.5">
                            <select
                              value={f.category}
                              onChange={(e) => updateFund(f.key, { category: e.target.value })}
                              className="rounded border border-slate-300 px-2 py-1 text-xs"
                            >
                              {CATEGORY_OPTIONS.map((c) => (
                                <option key={c} value={c}>
                                  {c}
                                </option>
                              ))}
                            </select>
                            <span title={f.category_confidence === "medium" ? "Please verify" : undefined}>
                              <ConfidenceBadge level={f.category_confidence} />
                            </span>
                          </div>
                        </td>
                        <td className="px-3 py-2 text-slate-600">{f.lots.length}</td>
                        <td className="px-3 py-2 text-slate-800">{formatMoney(f.total_invested)}</td>
                        <td className="px-3 py-2 text-slate-600">
                          ₹{f.avg_nav.toLocaleString("en-IN", { maximumFractionDigits: 4 })}
                        </td>
                        <td className="px-3 py-2">
                          <button
                            type="button"
                            onClick={() => updateFund(f.key, { expanded: !f.expanded })}
                            className="text-xs font-medium text-blue-600 hover:underline"
                          >
                            {f.expanded ? "Hide lots" : "Show lots"}
                          </button>
                        </td>
                      </tr>
                      {f.expanded && (
                        <tr key={`${f.key}-lots`} className="border-b border-slate-100 last:border-0 bg-slate-50">
                          <td />
                          <td colSpan={7} className="px-3 py-2">
                            <table className="w-full text-left text-xs">
                              <thead>
                                <tr className="text-slate-500">
                                  <th className="py-1 pr-3 font-medium">Date</th>
                                  <th className="py-1 pr-3 font-medium">Amount</th>
                                  <th className="py-1 pr-3 font-medium">Units</th>
                                  <th className="py-1 pr-3 font-medium">NAV</th>
                                  <th className="py-1 pr-3 font-medium">Type</th>
                                  <th className="py-1 pr-3 font-medium">Settlement ID</th>
                                </tr>
                              </thead>
                              <tbody>
                                {f.lots.map((lot, i) => (
                                  <tr key={i} className="border-t border-slate-200">
                                    <td className="py-1 pr-3 text-slate-600">{lot.trade_date}</td>
                                    <td className="py-1 pr-3 text-slate-600">{formatMoney(lot.amount)}</td>
                                    <td className="py-1 pr-3 text-slate-600">
                                      {lot.units.toLocaleString("en-IN", { maximumFractionDigits: 4 })}
                                    </td>
                                    <td className="py-1 pr-3 text-slate-600">
                                      ₹{lot.nav.toLocaleString("en-IN", { maximumFractionDigits: 4 })}
                                    </td>
                                    <td className="py-1 pr-3">
                                      <button
                                        type="button"
                                        onClick={() => toggleLotType(f.key, i)}
                                        title="Click to toggle SIP / Lumpsum"
                                        className={`rounded-full px-2 py-0.5 text-[10px] font-semibold transition ${
                                          lot.lot_type === "sip"
                                            ? "bg-blue-100 text-blue-700 hover:bg-blue-200"
                                            : "bg-slate-200 text-slate-600 hover:bg-slate-300"
                                        }`}
                                      >
                                        {lot.lot_type === "sip" ? "SIP" : "Lumpsum"}
                                      </button>
                                    </td>
                                    <td className="py-1 pr-3 text-slate-600">{lot.settlement_id || "—"}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </td>
                        </tr>
                      )}
                    </>
                  ))}
                </tbody>
              </table>
            </div>
            )}

            {foundLumpsums.length > 0 && (
              <div className="mt-4 rounded-lg border border-violet-200">
                <p className="px-3 pt-2.5 text-sm font-medium text-slate-700">
                  Lumpsum orders — {foundLumpsums.length} · {formatMoney(sumLots(foundLumpsums))}
                </p>
                <p className="px-3 pb-2 text-xs text-slate-500">
                  Everything else is a SIP. If one is wrong, use Show lots above to change its type.
                </p>
                <div className="max-h-72 overflow-auto border-t border-violet-100">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className="text-slate-500">
                        <th className="px-3 py-1.5 font-medium">Date</th>
                        <th className="px-3 py-1.5 font-medium">Fund</th>
                        <th className="px-3 py-1.5 font-medium">Owner</th>
                        <th className="px-3 py-1.5 font-medium">Amount</th>
                        <th className="px-3 py-1.5 font-medium">Coin tag</th>
                        <th className="px-3 py-1.5 font-medium">Settlement ID</th>
                      </tr>
                    </thead>
                    <tbody>
                      {foundLumpsums.map(({ key, fund, lot }) => (
                        <tr
                          key={key}
                          className={`border-t border-slate-100 ${fund.selected && !isBlocked(fund) ? "" : "opacity-50"}`}
                        >
                          <td className="whitespace-nowrap px-3 py-1.5 text-slate-600">{lot.trade_date}</td>
                          <td className="px-3 py-1.5 text-slate-700">
                            {fund.scheme_name}
                            {isBlocked(fund)
                              ? " (fund blocked — not imported)"
                              : !fund.selected && " (fund deselected — not imported)"}
                          </td>
                          <td className="px-3 py-1.5 text-slate-600">
                            {fund.owner === "praveen" ? "Praveen" : "Geetha"}
                          </td>
                          <td className="whitespace-nowrap px-3 py-1.5 tabular-nums text-slate-700">
                            {formatMoney(lot.amount)}
                          </td>
                          <td className="px-3 py-1.5 text-slate-500">{lot.order_tag ?? "—"}</td>
                          <td className="px-3 py-1.5 text-slate-500">{lot.settlement_id || "—"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {parseErrorRows.length > 0 && (
              <p className="mt-3 text-xs text-slate-400">
                {parseErrorRows.length} row{parseErrorRows.length === 1 ? "" : "s"} could not be parsed and were
                skipped.
              </p>
            )}

            {pendingOrders.length > 0 && (
              <div className="mt-4 rounded-lg border border-dashed border-slate-300 bg-slate-50/60">
                <p className="px-3 pt-2.5 text-sm font-medium text-slate-700">
                  ⏳ Processing orders — {pendingOrders.length} order{pendingOrders.length === 1 ? "" : "s"} Coin
                  hasn&apos;t settled yet
                </p>
                <p className="px-3 pb-2 text-xs text-slate-500">
                  Not counted as invested. Each will be added as a lot when Coin settles it (re-import later).
                </p>
                <div className="overflow-x-auto border-t border-slate-200">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className="text-slate-500">
                        <th className="px-3 py-1.5 font-medium">Fund</th>
                        <th className="px-3 py-1.5 font-medium">Owner</th>
                        <th className="px-3 py-1.5 font-medium">Type</th>
                        <th className="px-3 py-1.5 font-medium">Amount</th>
                        <th className="px-3 py-1.5 font-medium">Date</th>
                        <th className="px-3 py-1.5 font-medium">Remarks</th>
                      </tr>
                    </thead>
                    <tbody>
                      {pendingOrders.map((o) => {
                        const included = selectedPending.includes(o);
                        return (
                          <tr
                            key={`${o.owner}-${o.isin}-${o.trade_date}-${o.amount}-${o.lot_type}`}
                            className={`border-t border-slate-100 ${included ? "" : "opacity-50"}`}
                          >
                            <td className="px-3 py-1.5 text-slate-700">{o.scheme_name}</td>
                            <td className="px-3 py-1.5">
                              <span
                                className={`inline-flex h-5 w-5 items-center justify-center rounded-full text-[10px] font-semibold ${
                                  o.owner === "praveen" ? "bg-blue-100 text-blue-700" : "bg-amber-100 text-amber-700"
                                }`}
                              >
                                {o.owner === "praveen" ? "P" : "G"}
                              </span>
                            </td>
                            <td className="px-3 py-1.5 text-slate-600">{o.lot_type === "sip" ? "SIP" : "Lumpsum"}</td>
                            <td className="px-3 py-1.5 tabular-nums text-slate-700">{formatMoney(o.amount)}</td>
                            <td className="px-3 py-1.5 text-slate-600">
                              {o.trade_date}
                              {o.ordered_at ? ` · ${o.ordered_at}` : ""}
                            </td>
                            <td className="px-3 py-1.5 text-slate-500">
                              {o.remarks || "—"}
                              {!included && (isBlocked(o) ? " (fund blocked — not saved)" : " (fund deselected — not saved)")}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {excludedEtfs.length > 0 && (
              <div className="mt-3 rounded-lg border border-slate-200">
                <button
                  type="button"
                  onClick={() => setEtfsOpen((v) => !v)}
                  className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm font-medium text-slate-700"
                >
                  <span>{etfsOpen ? "▼" : "▶"}</span>
                  {excludedEtfs.length} ETF{excludedEtfs.length === 1 ? "" : "s"} excluded — track in StockSense-AI
                </button>
                {etfsOpen && (
                  <ul className="space-y-1 border-t border-slate-100 px-3 py-2 text-xs text-slate-600">
                    {excludedEtfs.map((e, i) => (
                      <li key={i}>{e.scheme_name}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <p className="text-sm text-slate-600">
                {selectedFunds.length} of {previewFunds.length} funds selected · Total invested:{" "}
                {formatMoney(selectedTotal)}
                {selectedPending.length > 0 && (
                  <span className="text-slate-400"> + {formatMoney(pendingTotal)} processing</span>
                )}
              </p>
              <button
                onClick={handleConfirmImport}
                disabled={confirming || !canConfirm}
                className="rounded-lg bg-blue-600 px-5 py-2 text-sm font-bold text-white transition hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {confirming
                  ? "Importing…"
                  : newLots + newSales > 0
                    ? `Import ${[newLots > 0 && plural(newLots, "new lot"), newSales > 0 && plural(newSales, "sale")].filter(Boolean).join(" + ")}${selectedPending.length > 0 ? ` + ${selectedPending.length} processing` : ""} →`
                    : selectedPending.length > 0
                      ? `Save ${plural(selectedPending.length, "processing order")} →`
                      : "Nothing new — review SIPs →"}
              </button>
            </div>
          </div>
        )}

        {/* Step 4 — active SIPs detected after import */}
        {showSipStep && sipCandidates.length > 0 && (
          <div className="mt-6 rounded-xl border-2 border-blue-200 bg-white p-5">
            <h3 className="text-base font-semibold text-slate-800">
              Active SIPs Detected
            </h3>
            <p className="mt-1 text-sm text-slate-500">
              These SIPs were found in your import. Confirm to add them to your SIP calendar.
            </p>

            <div className="mt-4 space-y-2">
              {sipCandidates.map((c) => (
                <label
                  key={c.key}
                  className="flex cursor-pointer items-center gap-3 rounded-lg border border-slate-200 px-3 py-2 hover:bg-slate-50"
                >
                  <input
                    type="checkbox"
                    checked={sipSelected[c.key] ?? false}
                    onChange={(e) =>
                      setSipSelected((prev) => ({ ...prev, [c.key]: e.target.checked }))
                    }
                  />
                  <span
                    className={`inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold ${
                      c.owner === "praveen" ? "bg-blue-100 text-blue-700" : "bg-amber-100 text-amber-700"
                    }`}
                  >
                    {c.owner === "praveen" ? "P" : "G"}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-slate-800">
                      {c.scheme_name} · {c.sip_date}
                      {ordinalSuffix(c.sip_date)} · {FREQUENCY_LABELS[c.frequency].toLowerCase()} ·{" "}
                      {formatMoney(c.amount)}
                    </p>
                    <p className="text-xs text-slate-500">
                      starts {c.start_date} · {c.category}
                    </p>
                  </div>
                  <select
                    value={c.frequency}
                    onChange={(e) => updateSipFrequency(c.key, e.target.value as SIPFrequency)}
                    className="shrink-0 rounded border border-slate-300 px-2 py-1 text-xs"
                  >
                    {SIP_FREQUENCY_OPTIONS.map((f) => (
                      <option key={f} value={f}>
                        {FREQUENCY_LABELS[f]}
                      </option>
                    ))}
                  </select>
                </label>
              ))}
            </div>

            {sipAddResult && (
              <p className="mt-3 rounded-lg bg-green-50 px-3 py-2 text-sm text-green-700">
                {sipAddResult}
              </p>
            )}

            <div className="mt-4 flex items-center gap-4">
              <button
                type="button"
                onClick={handleAddDetectedSips}
                disabled={addingSips || !Object.values(sipSelected).some(Boolean)}
                className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white transition hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {addingSips
                  ? "Adding…"
                  : `Save ${Object.values(sipSelected).filter(Boolean).length} SIP${Object.values(sipSelected).filter(Boolean).length === 1 ? "" : "s"} →`}
              </button>
              <button
                type="button"
                onClick={handleSkipDetectedSips}
                disabled={addingSips}
                className="text-sm font-medium text-slate-500 hover:text-slate-700 disabled:cursor-not-allowed disabled:opacity-60"
              >
                Skip
              </button>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
