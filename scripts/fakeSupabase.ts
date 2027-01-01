// A small in-memory stand-in for Supabase's REST API, for test scripts. It
// answers the HTTP requests supabase-js really sends, so query filters are
// exercised too. An operator it doesn't know throws rather than matching.
type Row = Record<string, unknown>;

export const FAKE_SUPABASE_URL = "http://supabase.test";

export class FakeSupabase {
  writes: { method: string; table: string; body: unknown }[] = [];
  rpcs: string[] = [];
  failWrites = false;
  // Refuses writes this returns true for.
  refuse: (method: string, table: string, body: unknown) => boolean = () => false;
  private nextId = 1;
  constructor(public tables: Record<string, Row[]>) {}

  private test(row: Row, column: string, condition: string): boolean {
    const dot = condition.indexOf(".");
    const op = condition.slice(0, dot);
    const arg = condition.slice(dot + 1);
    const value = row[column];
    if (op === "not") return !this.test(row, column, arg);
    if (op === "is" && arg === "null") return value === null || value === undefined;
    if (op === "in") return arg.slice(1, -1).split(",").map((v) => v.replace(/^"|"$/g, "")).includes(String(value));
    if (value === null || value === undefined) return false;
    if (op === "eq") return typeof value === "number" ? value === Number(arg) : String(value) === arg;
    if (op === "gte") return String(value) >= arg;
    if (op === "lte") return typeof value === "number" ? value <= Number(arg) : String(value) <= arg;
    throw new Error(`fakeSupabase: unsupported filter ${column}=${condition}`);
  }

  async handle(url: URL, init: RequestInit = {}): Promise<Response> {
    const table = url.pathname.replace("/rest/v1/", "");
    if (table.startsWith("rpc/")) {
      this.rpcs.push(table.slice(4));
      return Response.json(null);
    }
    const method = init.method ?? "GET";
    const headers = new Headers(init.headers);
    const rows = (this.tables[table] ??= []);
    const wantsOne = (headers.get("accept") ?? "").includes("pgrst.object");
    const returned = (result: Row[], status: number) =>
      (headers.get("prefer") ?? "").includes("return=representation")
        ? Response.json(wantsOne ? result[0] : result, { status })
        : new Response(null, { status: status === 200 ? 204 : status });
    const body = init.body ? JSON.parse(String(init.body)) : null;
    if (method !== "GET" && method !== "HEAD") {
      this.writes.push({ method, table, body });
      if (this.failWrites || this.refuse(method, table, body)) return Response.json({ message: "write refused" }, { status: 500 });
    }

    if (method === "POST") {
      const prefer = headers.get("prefer") ?? "";
      const added: Row[] = [];
      for (const row of (Array.isArray(body) ? body : [body]) as Row[]) {
        const key = url.searchParams.get("on_conflict") ?? (table === "mf_nav_cache" ? "scheme_code" : "id");
        const existing =
          prefer.includes("resolution=") &&
          rows.find((r) => key.split(",").every((k) => r[k] === row[k] && row[k] !== undefined));
        if (!existing) {
          // mf_nav_cache is the one table keyed by something other than id.
          const stored: Row = table === "mf_nav_cache" ? { ...row } : { id: `new-${this.nextId++}`, ...row };
          rows.push(stored);
          added.push(stored);
        } else if (prefer.includes("merge-duplicates")) Object.assign(existing, row);
      }
      return returned(added, 201);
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
      return returned(matched, 200);
    }
    if (method === "DELETE") {
      const gone = new Set(matched);
      this.tables[table] = rows.filter((row) => !gone.has(row));
      // import_id is ON DELETE CASCADE everywhere.
      if (table === "mf_cas_imports") {
        const importIds = new Set(matched.map((r) => r.id));
        for (const name of Object.keys(this.tables)) {
          this.tables[name] = this.tables[name].filter((r) => !r.import_id || !importIds.has(r.import_id));
        }
      }
      return returned(matched, 200);
    }
    const counted = { "content-range": `*/${matched.length}` };
    if (method === "HEAD") return new Response(null, { headers: counted });
    if (method !== "GET") throw new Error(`fakeSupabase: unsupported method ${method}`);
    const offset = Number(url.searchParams.get("offset") ?? 0);
    const page = matched.slice(offset, offset + Number(url.searchParams.get("limit") ?? 1000));
    if (wantsOne) {
      return page.length === 1
        ? Response.json(page[0])
        : Response.json({ code: "PGRST116", message: "not one row", details: `${page.length} rows` }, { status: 406 });
    }
    return Response.json(page, { headers: counted });
  }
}
