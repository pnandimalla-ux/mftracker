import { NextResponse } from "next/server";
import { createServiceRoleClient } from "@/lib/supabase/serviceRoleClient";
import { summariseSync, syncAllHoldings } from "@/lib/nav/navSync";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request: Request) {
  const authHeader = request.headers.get("authorization");
  const cronSecret = process.env.CRON_SECRET;

  if (!cronSecret || authHeader !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const result = await syncAllHoldings();
  const { status, message } = summariseSync(result);

  const supabase = createServiceRoleClient();
  const { error: logError } = await supabase.from("mf_sync_log").insert({
    cron_name: "mf-daily",
    status,
    rows_updated: result.synced,
    error_message: message,
  });
  if (logError) console.error("Failed to log mf-daily:", logError.message);

  return NextResponse.json({ status, ...result });
}
