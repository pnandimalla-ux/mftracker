import { redirect } from "next/navigation";
import { getAuthedUser } from "@/lib/supabase/getAuthedUser";
import ImportClient from "./ImportClient";
import { loadImportLocks, type ImportLock } from "@/lib/importLocks";
import type { MFCASImport } from "@/types/mf";

export default async function ImportPage() {
  const { supabase, user, failed } = await getAuthedUser();

  if (failed || !supabase) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50 px-4">
        <div className="max-w-sm rounded-xl border border-slate-200 bg-white p-6 text-center shadow-sm">
          <p className="text-sm font-medium text-slate-700">
            Unable to connect to the database right now.
          </p>
        </div>
      </div>
    );
  }

  if (!user) {
    redirect("/login");
  }

  let importHistory: MFCASImport[] = [];

  try {
    const { data, error } = await supabase
      .from("mf_cas_imports")
      .select("*")
      .eq("user_id", user.id)
      .order("imported_at", { ascending: false });

    if (error) throw error;
    importHistory = (data ?? []) as MFCASImport[];
  } catch (err) {
    console.error("Import page: failed to load import history", err);
    importHistory = [];
  }

  // Processing (pending) orders per import — an import with 0 lots may still
  // have saved some. Missing table/migration just means no counts.
  const pendingCounts: Record<string, number> = {};
  try {
    const { data, error } = await supabase
      .from("mf_pending_orders")
      .select("import_id")
      .eq("user_id", user.id)
      .not("import_id", "is", null);
    if (error) throw error;
    for (const row of data ?? []) {
      const id = row.import_id as string;
      pendingCounts[id] = (pendingCounts[id] ?? 0) + 1;
    }
  } catch (err) {
    console.error("Import page: failed to load pending order counts", err);
  }

  // Imports with sales, or purchases sold later, can't be deleted. If this fails the page just doesn't
  // show it up front: the delete route checks again.
  let importLocks: Record<string, ImportLock> = {};
  try {
    importLocks = await loadImportLocks(supabase, user.id);
  } catch (err) {
    console.error("Import page: failed to check which imports can be deleted", err);
  }

  return (
    <ImportClient
      userEmail={user.email ?? ""}
      initialImportHistory={importHistory}
      initialPendingCounts={pendingCounts}
      importLocks={importLocks}
    />
  );
}
