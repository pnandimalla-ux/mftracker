import { NextResponse } from "next/server";

// Retired. This once filled mf_transactions from mf_holdings for imports made
// before the ledger existed. Imports now write the ledger themselves, and a
// lot reduced by a sale no longer matches its original purchase, so running
// it again would record that purchase twice. The database function
// (migration_009) still exists but must not be called.
export async function POST() {
  return NextResponse.json(
    { error: "The transaction backfill has been removed. Imports record every purchase and sale themselves." },
    { status: 410 }
  );
}
