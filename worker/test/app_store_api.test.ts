import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { exportPKCS8, generateKeyPair } from "jose";
import { storeAscCredentials } from "../src/lib/asc_credentials";
import { requireAppRole } from "../src/lib/permissions";
import { ascQuotaObservation } from "../src/lib/asc_quota";
import { ascPassthroughUrl, handleAscPassthrough } from "../src/routes/app_store_api";

const migrationDir = fileURLToPath(new URL("../../migrations/sql/", import.meta.url));
let p8: string;
beforeAll(async () => {
  p8 = await exportPKCS8((await generateKeyPair("ES256", { extractable: true })).privateKey);
});
afterEach(() => vi.restoreAllMocks());

function d1(sqlite: Database.Database): D1Database {
  const prepare = (sql: string) => {
    const indexes: number[] = [];
    const statement = sqlite.prepare(sql.replace(/\?(\d+)/g, (_m, index) => { indexes.push(Number(index)); return "?"; }));
    const bind = (...parameters: unknown[]) => {
      const expanded = indexes.length ? indexes.map((index) => parameters[index - 1]) : parameters;
      return {
        run: async () => ({ success: true, meta: { changes: statement.run(...expanded).changes } }),
        all: async () => ({ success: true, results: statement.all(...expanded) }),
        first: async (column?: string) => {
          const row = statement.get(...expanded) as Record<string, unknown> | undefined;
          return column ? row?.[column] ?? null : row ?? null;
        },
      };
    };
    return { bind, run: () => bind().run(), all: () => bind().all(), first: () => bind().first() };
  };
  return { prepare } as unknown as D1Database;
}

async function harness(opts: { role?: "admin" | "publisher"; bundleId?: string | null; credentials?: boolean } = {}) {
  const sqlite = new Database(":memory:");
  sqlite.pragma("foreign_keys = ON");
  for (const name of readdirSync(migrationDir).sort()) if (name.endsWith(".sql")) sqlite.exec(readFileSync(`${migrationDir}${name}`, "utf8"));
  const now = Date.now();
  sqlite.prepare("INSERT INTO apps (id, slug, name, platform, created_at) VALUES ('app', 'raft-ios', 'Raft iOS', 'ios', ?)").run(now);
  sqlite.prepare("INSERT INTO channels (id, app_id, slug, name, bundle_id, created_at) VALUES ('ch', 'app', 'main', 'Main', ?, ?)")
    .run(opts.bundleId === undefined ? "build.raft.app" : opts.bundleId, now);
  sqlite.prepare(`INSERT INTO raft_accounts (id, provider, provider_subject, server_id, server_slug, principal_type, server_role,
      username, display_name, avatar_url, raw_profile, created_at, updated_at, last_login_at)
      VALUES ('acct', 'raft', 'acct', 'server', 'test', 'human', 'member', 'acct', 'Acct', NULL, '{}', ?, ?, ?)`).run(now, now, now);
  sqlite.prepare("INSERT INTO app_members (id, app_id, account_id, app_role, joined_at) VALUES ('m', 'app', 'acct', ?, ?)").run(opts.role ?? "admin", now);
  const env = { DB: d1(sqlite), ENVIRONMENT: "development", ASC_CRED_ENC_KEY: "test-key" } as unknown as Env;
  if (opts.credentials !== false) {
    await storeAscCredentials(env.DB, "test-key", { app_id: "app", key_id: "KEY123", issuer_id: "issuer", p8, actor: "raft:acct@test" });
  }
  const app = new Hono<{ Bindings: Env; Variables: { admin_account: any; admin_actor: string } }>();
  app.use("*", async (c, next) => {
    c.set("admin_account", { id: "acct", provider: "raft", provider_subject: "acct", server_id: "server", server_slug: "test",
      principal_type: "human", server_role: "member", username: "acct", display_name: "Acct", avatar_url: null, raw_profile: "{}",
      created_at: 1, updated_at: 1, last_login_at: 1 });
    c.set("admin_actor", "raft:acct@test");
    await next();
  });
  app.post("/api/apps/:appId/app-store/api", requireAppRole("admin"), handleAscPassthrough as any);
  const call = (body: unknown) => app.fetch(new Request("https://hands.test/api/apps/app/app-store/api", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), env,
    { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext);
  return { sqlite, env, call };
}

const audits = (sqlite: Database.Database) =>
  sqlite.prepare("SELECT action, payload AS payload_json FROM audit_logs ORDER BY created_at").all() as Array<{ action: string; payload_json: string }>;

describe("App Store Connect API passthrough", () => {
  it("sends a GET with the stored key and returns Apple's status, body and quota as is", async () => {
    const h = await harness();
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ data: [{ id: "r1" }] }, {
      headers: { "x-rate-limit": "user-hour-lim:3600;user-hour-rem:3500;" } }));
    const res = await h.call({ method: "get", path: "/v1/apps/asc-app/analyticsReportRequests?limit=5&fields[x]=a,b" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ method: "GET", path: "/v1/apps/asc-app/analyticsReportRequests?limit=5&fields[x]=a,b", status: 200,
      rate_limit: { limit: 3600, remaining: 3500 }, body: { data: [{ id: "r1" }] } });
    const [input, init] = fetch.mock.calls[0]!;
    expect(String(input)).toBe("https://api.appstoreconnect.apple.com/v1/apps/asc-app/analyticsReportRequests?limit=5&fields[x]=a,b");
    expect(new Headers(init?.headers).get("authorization")).toMatch(/^Bearer ey/);
    expect(init?.redirect).toBe("manual");
    // Reads are not audited; Apple's quota for the key is recorded.
    expect(audits(h.sqlite)).toEqual([]);
    expect(await ascQuotaObservation(h.env.DB, "KEY123")).toMatchObject({ limit: 3600, remaining: 3500 });
  });

  it("passes Apple's errors through and audits every write with method, path and status", async () => {
    const h = await harness();
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ errors: [{ status: "409", code: "ENTITY_ERROR" }] }, { status: 409 }));
    const res = await h.call({ method: "POST", path: "/v1/analyticsReportRequests", body: { data: { type: "analyticsReportRequests" } } });
    expect(await res.json()).toMatchObject({ method: "POST", status: 409, body: { errors: [{ code: "ENTITY_ERROR" }] } });
    expect(fetch.mock.calls[0]![1]).toMatchObject({ method: "POST", body: JSON.stringify({ data: { type: "analyticsReportRequests" } }) });
    expect(audits(h.sqlite).map((a) => [a.action, JSON.parse(a.payload_json)])).toEqual([
      ["asc.api_passthrough", { method: "POST", path: "/v1/analyticsReportRequests", asc_status: 409 }]]);
  });

  it("refuses paths that are not ASC API paths, without calling anyone", async () => {
    const h = await harness();
    const fetch = vi.spyOn(globalThis, "fetch");
    for (const path of ["https://evil.example/v1/apps", "//evil.example/v1/apps", "/v1/../../evil", "/v1/%2e%2e/x", "v1/apps", "/apps",
      "/v1/apps\\x", "/v1/apps#x", "/v1/ apps", "/v1//apps", 5, "", "/v1/./apps"]) {
      const res = await h.call({ method: "GET", path });
      expect([path, res.status]).toEqual([path, 400]);
    }
    for (const method of ["PUT", "HEAD", "OPTIONS", 1]) {
      expect((await h.call({ method, path: "/v1/apps" })).status).toBe(400);
    }
    expect((await h.call({ method: "GET", path: "/v1/apps", body: {} })).status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
    expect(ascPassthroughUrl("/v2/inAppPurchases/1").ok).toBe(true);
  });

  it("is for app admins only, and needs the app's key", async () => {
    const fetch = vi.spyOn(globalThis, "fetch");
    expect((await (await harness({ role: "publisher" })).call({ method: "GET", path: "/v1/apps" })).status).toBe(403);
    const res = await (await harness({ credentials: false })).call({ method: "GET", path: "/v1/apps" });
    expect([res.status, ((await res.json()) as any).code]).toEqual([409, "ASC_NOT_CONFIGURED"]);
    expect(fetch).not.toHaveBeenCalled();
  });
});
