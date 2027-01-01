// A small in-memory stand-in for Supabase's REST API, for test scripts. It
// answers the HTTP requests supabase-js really sends, so query filters are
// exercised too. An operator it doesn't know throws rather than matching.
type Row = Record<string, unknown>;

export const FAKE_SUPABASE_URL = "http://supabase.test";

export class FakeSupabase {
  writes: { method: string; table: string; body: unknown }[] = [];
  failWrites = false;
  constructor(public tables: Record<string, Row[]>) {}

  private test(row: Row, column: string, condition: string): boolean {
    const dot = condition.indexOf(".");
    const op = condition.slice(0, dot);
    const arg = condition.slice(dot + 1);
    const value = row[column];
    if (op === "is" && arg === "null") return value === null || value === undefined;
    if (op === "in") return arg.slice(1, -1).split(",").map((v) => v.replace(/^"|"$/g, "")).includes(String(value));
    if (value === null || value === undefined) return false;
    if (op === "eq") return String(value) === arg;
    if (op === "lte") return typeof value === "number" ? value <= Number(arg) : String(value) <= arg;
    throw new Error(`fakeSupabase: unsupported filter ${column}=${condition}`);
  }

  async handle(url: URL, init: RequestInit = {}): Promise<Response> {
    const table = url.pathname.replace("/rest/v1/", "");
    if (table.startsWith("rpc/")) return Response.json(null);
    const method = init.method ?? "GET";
    const headers = new Headers(init.headers);
    const rows = (this.tables[table] ??= []);
    const body = init.body ? JSON.parse(String(init.body)) : null;
    if (method !== "GET") {
      this.writes.push({ method, table, body });
      if (this.failWrites) return Response.json({ message: "write refused" }, { status: 500 });
    }

    if (method === "POST") {
      const prefer = headers.get("prefer") ?? "";
      for (const row of (Array.isArray(body) ? body : [body]) as Row[]) {
        const existing = prefer.includes("resolution=") && rows.find((r) => r.scheme_code === row.scheme_code);
        if (!existing) rows.push({ ...row });
        else if (prefer.includes("merge-duplicates")) Object.assign(existing, row);
      }
      return new Response(null, { status: 201 });
    }

    let matched = rows;
    url.searchParams.forEach((value, key) => {
      if (["select", "order", "limit", "offset", "columns", "on_conflict"].includes(key)) return;
      matched = matched.filter((row) =>
        key === "or"
          ? value.slice(1, -1).split(",").some((part) => {
              const dot = part.indexOf(".");
              return this.test(row, part.slice(0, dot), part.slice(dot + 1));
            })
          : this.test(row, key, value)
      );
    });
    if (method === "PATCH") {
      matched.forEach((row) => Object.assign(row, body));
      return new Response(null, { status: 204 });
    }
    if (method !== "GET") throw new Error(`fakeSupabase: unsupported method ${method}`);
    const offset = Number(url.searchParams.get("offset") ?? 0);
    const page = matched.slice(offset, offset + Number(url.searchParams.get("limit") ?? 1000));
    if ((headers.get("accept") ?? "").includes("pgrst.object")) {
      return page.length === 1
        ? Response.json(page[0])
        : Response.json({ code: "PGRST116", message: "not one row", details: `${page.length} rows` }, { status: 406 });
    }
    return Response.json(page);
  }
}
