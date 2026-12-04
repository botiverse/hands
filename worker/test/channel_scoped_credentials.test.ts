/**
 * Channel-limited deploy credentials, on the real migration chain: tokens and
 * trusted publishers store a channel list, the OIDC exchange copies it onto the
 * token it mints, and the guard refuses every write outside those channels.
 */

import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { handleCreateAppDeployToken, handleListAppDeployTokens } from "../src/routes/deploy_tokens";
import { handleCreateTrustedPublisher, handleListTrustedPublishers } from "../src/routes/trusted_publishers";
import { loadDeployToken, parseChannelIds, type AppDeployToken } from "../src/lib/deploy_tokens";
import { channelScopeGuard, CHANNEL_SCOPED_ROUTES } from "../src/middleware/channel_scope";

const MIGRATION_DIR = fileURLToPath(new URL("../../migrations/sql/", import.meta.url));
const APP = "app-desktop";

function d1(db: Database.Database) {
  const prepare = (sql: string) => {
    const indexes: number[] = [];
    const statement = db.prepare(sql.replace(/\?(\d+)/g, (_m, i) => { indexes.push(Number(i)); return "?"; }));
    const bind = (...input: unknown[]) => {
      const params = (indexes.length ? indexes.map((i) => input[i - 1]) : input).map((v) => v === undefined ? null : v);
      const execute = () => statement.reader
        ? { results: statement.all(...params), success: true as const, meta: { changes: 0 } }
        : { results: [], success: true as const, meta: { changes: statement.run(...params).changes } };
      return { _execute: execute, run: async () => execute(), all: async () => execute(),
        first: async <T>() => (statement.get(...params) as T | undefined) ?? null };
    };
    return { bind, run: () => bind().run(), all: () => bind().all(), first: <T>() => bind().first<T>() };
  };
  return { prepare, batch: async (sts: { _execute: () => unknown }[]) => db.transaction(() => sts.map((s) => s._execute()))() };
}

function environment() {
  const sqlite = new Database(":memory:");
  for (const name of readdirSync(MIGRATION_DIR).sort()) if (name.endsWith(".sql")) sqlite.exec(readFileSync(`${MIGRATION_DIR}${name}`, "utf8"));
  sqlite.prepare("INSERT INTO organizations (id, slug, name, external_provider, external_id, created_at) VALUES ('org','org','Org','raft','s',1)").run();
  sqlite.prepare("INSERT INTO apps (id, org_id, slug, name, platform, client_key, created_at) VALUES (?, 'org', 'raft-desktop', 'Raft', 'electron', 'ck', 1)").run(APP);
  sqlite.prepare("INSERT INTO apps (id, org_id, slug, name, platform, client_key, created_at) VALUES ('app-other', 'org', 'other', 'Other', 'electron', 'ck2', 1)").run();
  sqlite.prepare(`INSERT INTO channels (id, app_id, slug, name, created_at) VALUES
    ('ch-main', ?1, 'main', 'Main', 1), ('ch-canary', ?1, 'canary', 'Canary', 1),
    ('ch-canary-fe', ?1, 'canary-frontend', 'Canary frontend', 1), ('ch-other', 'app-other', 'canary', 'Canary', 1)`.replace(/\?1/g, `'${APP}'`)).run();
  let code = 0;
  const build = (id: string, channel: string) => sqlite.prepare(
    "INSERT INTO builds (id, app_id, channel_id, version_name, version_code, created_at, updated_at) VALUES (?, ?, ?, '1', ?, 1, 1)",
  ).run(id, APP, channel, ++code);
  const release = (id: string, buildId: string, channel: string) => sqlite.prepare(
    `INSERT INTO releases (id, app_id, build_id, channel_id, product_type, release_type, status, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'app', 'stable', 'draft', 't', 1, 1)`,
  ).run(id, APP, buildId, channel);
  build("b-canary", "ch-canary"); release("r-canary", "b-canary", "ch-canary");
  build("b-main", "ch-main"); release("r-main", "b-main", "ch-main");
  // A canary build also released on main: changing it changes main.
  build("b-shared", "ch-canary"); release("r-shared-canary", "b-shared", "ch-canary"); release("r-shared-main", "b-shared", "ch-main");
  return { sqlite, env: { DB: d1(sqlite) } as unknown as Env };
}

async function call(handler: (c: any) => Promise<Response>, env: Env, params: Record<string, string>, body?: unknown) {
  const c = {
    env,
    req: { param: (n: string) => params[n] ?? "", json: async () => body ?? {}, query: () => undefined, header: () => undefined },
    json: (data: unknown, s = 200) => new Response(JSON.stringify(data), { status: s }),
    get: () => undefined,
    set: () => undefined,
  } as any;
  const response = await handler(c);
  return { status: response.status, body: await response.json() as any };
}

/** The guard as production mounts it, behind a stub that loads the bearer token, in front of a handler that echoes the body. */
function guarded(env: Env) {
  const app = new Hono<{ Bindings: Env; Variables: { admin_deploy_token?: AppDeployToken } }>();
  app.use("*", async (c, next) => {
    const token = await loadDeployToken(c.env, c.req.header("authorization")?.slice("Bearer ".length));
    if (token) c.set("admin_deploy_token", token);
    await next();
  });
  app.use("*", channelScopeGuard());
  app.all("*", async (c) => c.json({ ok: true, body: c.req.method === "GET" ? null : await c.req.json().catch(() => null) }));
  return (token: string, method: string, path: string, body?: unknown) => app.fetch(new Request(`https://h.test${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), env);
}

async function canaryToken(env: Env, channels: unknown = ["canary", "canary-frontend"]) {
  const created = await call(handleCreateAppDeployToken, env, { appId: APP }, { name: "ci", app_role: "publisher", channels });
  return created;
}

const A = `/api/apps/${APP}`;

describe("channel-limited deploy credentials", () => {
  it("stores channels by id, shows them by name, and validates them", async () => {
    const { env, sqlite } = environment();
    const created = await canaryToken(env, ["canary", "ch-canary-fe", "canary"]);
    expect(created.status).toBe(201);
    expect(created.body.deploy_token.channels).toEqual(["canary", "canary-frontend"]);
    expect(sqlite.prepare("SELECT channel_ids_json FROM app_deploy_tokens").get()).toEqual({ channel_ids_json: '["ch-canary","ch-canary-fe"]' });
    const listed = await call(handleListAppDeployTokens, env, { appId: APP });
    expect(listed.body.deploy_tokens[0]).toMatchObject({ channels: ["canary", "canary-frontend"], grant_valid: true });

    // Another app's channel of the same name is unknown here.
    sqlite.prepare("DELETE FROM channels WHERE id = 'ch-canary-fe'").run();
    expect((await canaryToken(env, ["canary-frontend"])).body.error).toBe("unknown channel(s): canary-frontend");
    expect((await canaryToken(env, [])).status).toBe(400);
    expect((await canaryToken(env, "canary")).status).toBe(400);
    expect((await canaryToken(env, [""])).status).toBe(400);
    // Unrestricted by default.
    const plain = await call(handleCreateAppDeployToken, env, { appId: APP }, { name: "all", app_role: "publisher" });
    expect(plain.body.deploy_token.channels).toBeNull();
  });

  it("allows reads and publishes to its channels, refuses everything else", async () => {
    const { env } = environment();
    const token = (await canaryToken(env)).body.token as string;
    const send = guarded(env);
    const ok = async (method: string, path: string, body?: unknown) => {
      const res = await send(token, method, path, body);
      expect([method, path, res.status, await res.text()]).toEqual([method, path, 200, expect.stringContaining('"ok":true')]);
    };
    const refused = async (method: string, path: string, body?: unknown) => {
      const res = await send(token, method, path, body);
      expect([method, path, res.status]).toEqual([method, path, 403]);
      expect(((await res.json()) as any).code).toBe("channel_scope_denied");
    };

    await ok("GET", `${A}/releases?channel=main`);
    await ok("GET", `${A}/channels`);
    await ok("POST", `${A}/upload`);
    await ok("POST", `${A}/desktop/files/missing`, { files: [] });
    await ok("POST", `${A}/builds`, { channel_id: "ch-canary", version_name: "1" });
    await ok("POST", `${A}/builds`, { channel_id: "canary-frontend" });
    await ok("PATCH", `${A}/builds/b-canary`, { status: "succeeded" });
    await ok("POST", `${A}/builds/b-canary/assets/uploads`, {});
    await ok("POST", `${A}/builds/b-canary/assets/a1/upload/complete`, {});
    await ok("POST", `${A}/releases`, { build_id: "b-canary", channel_id: "ch-canary", status: "draft" });
    await ok("POST", `${A}/releases`, { build_id: "b-canary" });
    await ok("POST", `${A}/releases/r-canary/publish`, {});
    await ok("POST", `${A}/releases/r-canary/rollback`, {});
    await ok("PATCH", `${A}/releases/r-canary`, { changelog: "x" });
    // The handler still reads the body the guard read.
    const echoed = await send(token, "POST", `${A}/builds`, { channel_id: "ch-canary", version_name: "9" });
    expect(((await echoed.json()) as any).body).toEqual({ channel_id: "ch-canary", version_name: "9" });

    await refused("POST", `${A}/builds`, { channel_id: "ch-main" });
    await refused("POST", `${A}/builds`, { channel_id: "main" });
    await refused("POST", `${A}/builds`, {});
    await refused("POST", `${A}/builds`, { channel_id: 7 });
    await refused("PATCH", `${A}/builds/b-main`, { status: "succeeded" });
    await refused("POST", `${A}/builds/b-main/assets/uploads`, {});
    // A canary build that is also released on main.
    await refused("POST", `${A}/builds/b-shared/assets/uploads`, {});
    // A canary build released onto main, explicitly or by falling back to a main build's channel.
    await refused("POST", `${A}/releases`, { build_id: "b-canary", channel_id: "ch-main" });
    await refused("POST", `${A}/releases/draft`, { build_id: "b-main" });
    await refused("POST", `${A}/releases`, {});
    await refused("POST", `${A}/releases/r-main/publish`, {});
    await refused("POST", `${A}/releases/r-main/rollback`, {});
    await refused("DELETE", `${A}/releases/r-main`);
    await refused("POST", `${A}/releases/r-main/bump-rollout`, {});
    // Ids that are not exactly a build or release of the app: some handlers match by prefix.
    await refused("POST", `${A}/builds/b-mai/generate-delta-patches`, {});
    await refused("POST", `${A}/builds/%25/generate-delta-patches`, {});
    await refused("POST", `${A}/releases/r-mai/publish`, {});
    // Adds a target to an existing build by version name; not a channel publish.
    await refused("POST", `${A}/builds/publish-version`, { channel_id: "ch-canary", version_name: "1" });
    // Writes that are not a channel publish, and other apps.
    await refused("PUT", `${A}/feature-flags/x`, { value: true });
    await refused("POST", `${A}/device-groups`, { name: "x" });
    await refused("POST", `${A}/releases/r-canary/shares`, {});
    await refused("POST", `${A}/deploy-tokens`, { name: "escalate", app_role: "publisher" });
    await refused("POST", `/api/apps/app-other/builds`, { channel_id: "ch-other" });
    await refused("POST", `/api/orgs/org/apps`, {});

    // An unrestricted token is not affected.
    const plain = (await call(handleCreateAppDeployToken, env, { appId: APP }, { name: "all", app_role: "publisher" })).body.token;
    expect((await send(plain, "POST", `${A}/releases/r-main/publish`, {})).status).toBe(200);
  });

  it("fails closed on a corrupt stored channel list", async () => {
    const { env, sqlite } = environment();
    const token = (await canaryToken(env)).body.token as string;
    for (const stored of ["[]", "not json", '[""]', '{"a":1}']) {
      sqlite.prepare("UPDATE app_deploy_tokens SET channel_ids_json = ?").run(stored);
      expect([stored, (await guarded(env)(token, "POST", `${A}/builds`, { channel_id: "ch-canary" })).status]).toEqual([stored, 403]);
      expect([stored, (await guarded(env)(token, "POST", `${A}/upload`)).status]).toEqual([stored, 403]);
      expect((await guarded(env)(token, "GET", `${A}/channels`)).status).toBe(200);
    }
    expect(parseChannelIds(null)).toBeNull();
    expect(parseChannelIds('["a"]')).toEqual(["a"]);
    expect((await call(handleListAppDeployTokens, env, { appId: APP })).body.deploy_tokens[0].grant_valid).toBe(false);
  });

  it("every allowed route is a real route, and none is app-wide", () => {
    const index = readFileSync(fileURLToPath(new URL("../src/index.ts", import.meta.url)), "utf8");
    for (const route of CHANNEL_SCOPED_ROUTES) {
      const registered = new RegExp(`bindAdmin\\("${route.method.toLowerCase()}", "${route.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`);
      expect([route.method, route.path, registered.test(index)]).toEqual([route.method, route.path, true]);
    }
  });
});

describe("channel-limited trusted publishers", () => {
  it("stores the channels and lists them by name", async () => {
    const { env, sqlite } = environment();
    const created = await call(handleCreateTrustedPublisher, env, { appId: APP }, {
      repository: "botiverse/slock", workflow_path: ".github/workflows/desktop-preview.yml",
      ref_patterns: ["refs/heads/staging"], environment: "desktop-canary", channels: ["canary", "canary-frontend"],
    });
    expect(created.status).toBe(201);
    expect(created.body.trusted_publisher.channels).toEqual(["canary", "canary-frontend"]);
    expect(sqlite.prepare("SELECT channel_ids_json FROM app_github_trusted_publishers").get())
      .toEqual({ channel_ids_json: '["ch-canary","ch-canary-fe"]' });
    expect((await call(handleListTrustedPublishers, env, { appId: APP })).body.trusted_publishers[0].channels)
      .toEqual(["canary", "canary-frontend"]);
    const bad = await call(handleCreateTrustedPublisher, env, { appId: APP }, {
      repository: "botiverse/slock", workflow_path: ".github/workflows/x.yml", ref_patterns: ["refs/heads/staging"], channels: ["nope"],
    });
    expect(bad).toMatchObject({ status: 400, body: { error: "unknown channel(s): nope" } });
  });
});
