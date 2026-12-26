/**
 * Crash alerts are decided after symbolication, not on a timer.
 *
 * Regression: a Raft Android 1.26.0 crash whose retrace took 21.6 s was
 * announced as a new group under its obfuscated signature, although the
 * retraced stack belonged to an existing group. Here retrace is held open for
 * as long as the test likes; no alert may go out until it settles.
 */
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";

let releaseRetrace: () => void = () => {};
let retraceGate: Promise<void> = Promise.resolve();
let retraceCalls = 0;
let containerRequests: Request[] = [];
/** Answer a URL-download request like a container that predates it (empty body: 400). */
let containerIgnoresUrl = false;
/** What /symbolicate-dsym resolves, by frame index; empty answers no frames. */
let dsymResolved: Array<{ index: number; resolved?: string; function?: string; error?: string }> = [];
const RETRACED = "Stack trace:\njava.lang.IllegalStateException: LayoutNode should be attached to an owner\n\tat androidx.compose.ui.node.LayoutNodeKt.requireOwner(LayoutNode.kt:1)\n\tat build.raft.app.Feed.scroll(Feed.kt:9)\n";

vi.mock("@cloudflare/containers", () => ({
  getRandom: async () => ({
    fetch: async (request: Request) => {
      containerRequests.push(request);
      if (containerIgnoresUrl && request.headers.get("x-symbols-url")) {
        return Response.json({ error: "empty dSYM zip" }, { status: 400 });
      }
      retraceCalls += 1;
      await retraceGate;
      if (new URL(request.url).pathname === "/symbolicate-dsym") return Response.json({ frames: dsymResolved });
      return Response.json({ retraced: RETRACED });
    },
  }),
}));

const { handlePublicFeedbackSubmit, sweepPendingCrashAlerts, sweepStuckSymbolication, decideCrashAlert, firstSymbolicatedAppFrame, dsymLookupOffset, unhandledExceptionFrame, exceptionLookupOffset, imageContaining } = await import("../src/routes/feedback");

const MIGRATION_DIR = fileURLToPath(new URL("../../migrations/sql/", import.meta.url));

type BoundStatement = {
  _execute: () => { results: unknown[]; success: true; meta: { changes: number } };
  run: () => Promise<{ results: unknown[]; success: true; meta: { changes: number } }>;
  all: () => Promise<{ results: unknown[]; success: true; meta: { changes: number } }>;
  first: <T>() => Promise<T | null>;
};

function d1(db: Database.Database) {
  const prepare = (sql: string) => {
    const indexes: number[] = [];
    const normalized = sql.replace(/\?(\d+)/g, (_match, index) => {
      indexes.push(Number(index));
      return "?";
    });
    const statement = db.prepare(normalized);
    const bind = (...input: unknown[]): BoundStatement => {
      const params = (indexes.length > 0 ? indexes.map((index) => input[index - 1]) : input)
        .map((value) => value === undefined ? null : value);
      const execute = () => {
        if (statement.reader) {
          return { results: statement.all(...params), success: true as const, meta: { changes: 0 } };
        }
        const info = statement.run(...params);
        return { results: [], success: true as const, meta: { changes: info.changes } };
      };
      return {
        _execute: execute,
        run: async () => execute(),
        all: async () => execute(),
        first: async <T>() => (statement.get(...params) as T | undefined) ?? null,
      };
    };
    return {
      bind,
      run: () => bind().run(),
      all: () => bind().all(),
      first: <T>() => bind().first<T>(),
    };
  };
  return {
    prepare,
    batch: async (statements: BoundStatement[]) =>
      db.transaction(() => statements.map((statement) => statement._execute()))(),
  };
}


const RETRACED_SIGNATURE = "java.lang.IllegalStateException@androidx.compose.ui.node.LayoutNodeKt.requireOwner";

function environment() {
  const sqlite = new Database(":memory:");
  for (const name of readdirSync(MIGRATION_DIR).sort()) {
    if (name.endsWith(".sql")) sqlite.exec(readFileSync(`${MIGRATION_DIR}${name}`, "utf8"));
  }
  sqlite.prepare(
    `INSERT INTO organizations (id, slug, name, external_provider, external_id, created_at)
     VALUES ('org', 'org', 'Org', 'raft', 'server', 1)`,
  ).run();
  sqlite.prepare(
    `INSERT INTO raft_accounts (id, provider_subject, server_id, principal_type, display_name, raw_profile,
       created_at, updated_at, last_login_at)
     VALUES ('account', 'account', 'server', 'agent', 'Account', '{}', 1, 1, 1)`,
  ).run();
  sqlite.prepare(
    `INSERT INTO apps (id, org_id, slug, name, platform, client_key, created_at)
     VALUES ('app', 'org', 'raft-android', 'Raft Android', 'android', 'client-key', 1)`,
  ).run();
  sqlite.prepare(
    `INSERT INTO builds (id, app_id, version_name, version_code, created_at, updated_at)
     VALUES ('build', 'app', '1.26.0', 12600001, 1, 1)`,
  ).run();
  sqlite.prepare(
    `INSERT INTO build_assets (id, build_id, platform, filetype, r2_key, file_hash, size_bytes, created_at, artifact_kind)
     VALUES ('mapping', 'build', 'android', 'txt', 'mappings/build.txt', 'h', 1, 1, 'proguard-mapping')`,
  ).run();
  sqlite.prepare(
    `INSERT INTO webhooks (id, org_id, app_id, url, secret, events_json, enabled, created_by, created_at, updated_at)
     VALUES ('wh', 'org', 'app', 'https://hooks.test/crash', 'secret', '["crash:new_group","crash:spike"]', 1, 'account', 1, 1)`,
  ).run();
  const objects = new Map<string, Uint8Array>();
  const pending: Promise<unknown>[] = [];
  const env = {
    DB: d1(sqlite),
    APK_BUCKET: {
      put: async (key: string, value: ArrayBuffer) => objects.set(key, new Uint8Array(value)),
      delete: async () => {},
      head: async () => null,
      get: async (key: string) => {
        const value = objects.get(key);
        return value
          ? {
            size: value.byteLength,
            get body() { return new Blob([value]).stream(); },
            text: async () => new TextDecoder().decode(value),
            arrayBuffer: async () => value.buffer,
          }
          : null;
      },
    },
    R2_S3_ENDPOINT: "https://r2.test",
    R2_BUCKET_NAME: "bucket",
    R2_S3_ACCESS_KEY_ID: "id",
    R2_S3_SECRET_ACCESS_KEY: "secret",
    ENVIRONMENT: "production",
    DASHBOARD_ORIGIN: "https://dashboard.test",
    FEEDBACK_AUDIT_HMAC_KEY: "crash-alert-test-audit-key-with-enough-entropy",
    FEEDBACK_AUDIT_KEY_VERSION: "test-v1",
  } as unknown as Env;
  const executionCtx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException: () => undefined };
  return { sqlite, env, executionCtx, pending, objects };
}

async function submitObfuscatedCrash(h: ReturnType<typeof environment>, ip: string) {
  const form = new FormData();
  form.set("kind", "crash");
  form.set("message", "Crash: java.lang.IllegalStateException: LayoutNode should be attached to an owner\nat x26.c(r8-map-id-abc:3)");
  form.set("metadata", JSON.stringify({ version_name: "1.26.0", version_code: 12600001, crash_exception_class: "java.lang.IllegalStateException", crash_top_frame: "x26.c(r8-map-id-abc:3)" }));
  form.append("attachments", new File(["Stack trace:\njava.lang.IllegalStateException: LayoutNode should be attached to an owner\n\tat x26.c(r8-map-id-abc:3)\n"], "crash.txt", { type: "text/plain" }));
  const res = await handlePublicFeedbackSubmit({
    env: h.env,
    executionCtx: h.executionCtx,
    req: {
      url: "https://hands.test/public/v2/apps/raft-android/feedback",
      raw: { cf: { clientIp: ip } },
      param: (name: string) => (name === "slug" ? "raft-android" : undefined),
      header: (name: string) => (name === "X-Hands-Client-Key" ? "client-key" : undefined),
      query: () => undefined,
      formData: async () => form,
    },
    header: () => undefined,
    json: (data: unknown, status = 200) => Response.json(data, { status }),
  } as any);
  expect(res.status).toBe(201);
  return String((await res.json() as { id: string }).id);
}

const alerts = (sqlite: Database.Database) =>
  sqlite.prepare("SELECT event_type, payload_json FROM webhook_deliveries WHERE webhook_id = 'wh' ORDER BY created_at").all() as Array<{ event_type: string; payload_json: string }>;
const ticket = (sqlite: Database.Database, id: string) =>
  sqlite.prepare("SELECT signature, symbolication_status, crash_alert_pending_since FROM feedback_tickets WHERE id = ?").get(id) as Record<string, unknown>;
const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("crash alerts wait for symbolication", () => {
  it("announces nothing while retrace runs, then nothing for an existing group", async () => {
    const h = environment();
    h.sqlite.prepare(
      `INSERT INTO feedback_tickets (id, app_id, kind, message, signature, created_at, updated_at)
       VALUES ('old', 'app', 'crash', 'old crash', ?, 1, 1)`,
    ).run(RETRACED_SIGNATURE);
    retraceGate = new Promise((resolve) => { releaseRetrace = resolve; });

    const id = await submitObfuscatedCrash(h, "192.0.2.1");
    for (let i = 0; i < 5; i += 1) await tick();
    expect(retraceCalls).toBeGreaterThan(0);
    expect(alerts(h.sqlite)).toEqual([]);
    expect(ticket(h.sqlite, id).crash_alert_pending_since).not.toBeNull();

    releaseRetrace();
    await Promise.all(h.pending);
    expect(ticket(h.sqlite, id)).toMatchObject({ signature: RETRACED_SIGNATURE, symbolication_status: "symbolicated", crash_alert_pending_since: null });
    expect(alerts(h.sqlite)).toEqual([]);
  });

  it("announces a genuinely new group under its retraced signature and stack", async () => {
    const h = environment();
    retraceGate = Promise.resolve();
    const id = await submitObfuscatedCrash(h, "192.0.2.2");
    await Promise.all(h.pending);
    const sent = alerts(h.sqlite);
    expect(sent.map((a) => a.event_type)).toEqual(["crash:new_group"]);
    const payload = JSON.parse(sent[0]!.payload_json).payload;
    expect(payload).toMatchObject({ ticket_id: id, signature: RETRACED_SIGNATURE });
    expect(payload.top_frames[0]).toContain("androidx.compose.ui.node.LayoutNodeKt.requireOwner");
  });

  it("a retrace slower than 20 seconds is still announced under its retraced group, once", async () => {
    const h = environment();
    retraceGate = new Promise((resolve) => { releaseRetrace = resolve; });
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    let id: string;
    try {
      id = await submitObfuscatedCrash(h, "192.0.2.4");
      // The in-request run used to give up and announce the raw group here.
      await vi.advanceTimersByTimeAsync(26_000);
    } finally {
      vi.useRealTimers();
    }
    await tick();
    expect(alerts(h.sqlite)).toEqual([]);
    releaseRetrace();
    await Promise.all(h.pending);
    const sent = alerts(h.sqlite);
    expect(sent.map((a) => a.event_type)).toEqual(["crash:new_group"]);
    expect(JSON.parse(sent[0]!.payload_json).payload).toMatchObject({ ticket_id: id, signature: RETRACED_SIGNATURE });
  });

  it("the cron sweep finishes a run that was cut short", async () => {
    const h = environment();
    retraceGate = new Promise(() => {}); // the in-request run never finishes
    const id = await submitObfuscatedCrash(h, "192.0.2.3");
    await tick();
    expect(alerts(h.sqlite)).toEqual([]);
    const createdAt = (h.sqlite.prepare("SELECT created_at FROM feedback_tickets WHERE id = ?").get(id) as { created_at: number }).created_at;

    // Too young: the in-request run may still be going.
    expect(await sweepPendingCrashAlerts(h.env, createdAt + 30_000)).toBe(0);
    retraceGate = Promise.resolve();
    expect(await sweepPendingCrashAlerts(h.env, createdAt + 2 * 60_000)).toBe(1);
    expect(ticket(h.sqlite, id)).toMatchObject({ signature: RETRACED_SIGNATURE, symbolication_status: "symbolicated", crash_alert_pending_since: null });
    expect(alerts(h.sqlite).map((a) => a.event_type)).toEqual(["crash:new_group"]);
    // Decided once: a later sweep finds nothing.
    expect(await sweepPendingCrashAlerts(h.env, createdAt + 10 * 60_000)).toBe(0);
    expect(alerts(h.sqlite)).toHaveLength(1);
  });

  it("raises a spike for one device crash-looping and says how many devices", async () => {
    const h = environment();
    const signature = "org.intellij.markdown.MarkdownParsingException@org.intellij.markdown.parser.TreeBuilder.buildTree";
    const base = Date.now() - 30 * 60_000;
    for (let n = 1; n <= 11; n += 1) {
      const id = `t${n}`;
      h.sqlite.prepare(
        `INSERT INTO feedback_tickets (id, app_id, kind, message, signature, device_id, created_at, updated_at, crash_alert_pending_since)
         VALUES (?, 'app', 'crash', 'Crash: MarkdownParsingException', ?, 'device-a', ?, ?, ?)`,
      ).run(id, signature, base + n * 1000, base + n * 1000, base + n * 1000);
      await decideCrashAlert(h.env, id);
    }
    const sent = alerts(h.sqlite);
    expect(sent.map((a) => a.event_type)).toEqual(["crash:new_group", "crash:spike"]);
    expect(JSON.parse(sent[1]!.payload_json).payload).toMatchObject({ count_last_hour: 10, devices_last_hour: 1 });
  });
});

async function submitSystemKill(h: ReturnType<typeof environment>, ip: string, extra: Record<string, unknown>) {
  const form = new FormData();
  form.set("kind", "crash");
  form.set("message", "System kill: signaled (reasonCode=2 status=9 importance=125)");
  form.set("metadata", JSON.stringify({ version_name: "1.0.0-alpha", version_code: 10000000, crash_type: "system_kill", crash_exception_class: "SystemKill", crash_top_frame: String(extra.crash_exit_reason), crash_exit_importance: 125, ...extra }));
  const res = await handlePublicFeedbackSubmit({
    env: h.env,
    executionCtx: h.executionCtx,
    req: {
      url: "https://hands.test/public/v2/apps/raft-android/feedback",
      raw: { cf: { clientIp: ip } },
      param: (name: string) => (name === "slug" ? "raft-android" : undefined),
      header: (name: string) => (name === "X-Hands-Client-Key" ? "client-key" : undefined),
      query: () => undefined,
      formData: async () => form,
    },
    header: () => undefined,
    json: (data: unknown, status = 200) => Response.json(data, { status }),
  } as any);
  expect(res.status).toBe(201);
  return String((await res.json() as { id: string }).id);
}

describe("crash alerts skip routine system kills", () => {
  it("closes system kills that are not the app's own failure and never alerts on them; crash, native crash, ANR and excessive resource usage still alert", async () => {
    retraceGate = Promise.resolve();
    const h = environment();
    const row = (id: string) => h.sqlite.prepare(
      "SELECT kind, status, closure_reason, closure_source, crash_alert_pending_since FROM feedback_tickets WHERE id = ?").get(id);
    const routine = { kind: "crash", status: "closed", closure_reason: "not_planned", closure_source: "system", crash_alert_pending_since: null };
    // A SIGKILL from outside, from ten distinct devices within the hour: kept, closed, no spike.
    const signaled = { crash_exit_reason_code: 2, crash_exit_status: 9, crash_exit_reason: "signaled" };
    const ids: string[] = [];
    for (let i = 0; i < 10; i += 1) ids.push(await submitSystemKill(h, `192.0.2.${70 + i}`, { ...signaled, device_id: `device-${i}` }));
    // Foreground kills: low memory while recently used (a Xiaomi swipe-up recorded as
    // low_memory), an OEM cleanup, a dependency dying, and no reason at all.
    ids.push(await submitSystemKill(h, "192.0.2.41", { crash_exit_reason_code: 3, crash_exit_status: 0, crash_exit_reason: "low_memory",
      crash_exit_importance: 400, crash_recent_foreground: true, crash_exit_description: "[FORCE STOP] stop build.raft.app due to SwipeUpClean" }));
    ids.push(await submitSystemKill(h, "192.0.2.42", { crash_exit_reason_code: 13, crash_exit_status: 0, crash_exit_reason: "other", crash_exit_importance: 100 }));
    ids.push(await submitSystemKill(h, "192.0.2.43", { crash_exit_reason_code: 12, crash_exit_status: 0, crash_exit_reason: "dependency_died", crash_exit_importance: 100 }));
    ids.push(await submitSystemKill(h, "192.0.2.44", { crash_exit_reason_code: 0, crash_exit_status: 0, crash_exit_reason: "unknown", crash_exit_importance: 100 }));
    await Promise.all(h.pending);
    for (const id of ids) expect(row(id)).toEqual(routine);
    expect(alerts(h.sqlite)).toEqual([]);

    // The app's own failures recorded as system kills stay open and alert.
    for (const [i, own] of ([
      { crash_exit_reason_code: 4, crash_exit_reason: "crash" },
      { crash_exit_reason_code: 5, crash_exit_reason: "crash_native" },
      { crash_exit_reason_code: 6, crash_exit_reason: "anr" },
      { crash_exit_reason_code: 9, crash_exit_reason: "excessive_resource_usage" },
    ] as Record<string, unknown>[]).entries()) {
      const fresh = environment();
      const id = await submitSystemKill(fresh, `192.0.2.${90 + i}`, { ...own, crash_exit_status: 0, crash_top_frame: `own-${i}` });
      await Promise.all(fresh.pending);
      expect([own, fresh.sqlite.prepare("SELECT status FROM feedback_tickets WHERE id = ?").get(id)]).toEqual([own, { status: "open" }]);
      expect([own, alerts(fresh.sqlite).map((a) => a.event_type)]).toEqual([own, ["crash:new_group"]]);
    }
  });

  it("does not alert on a routine system kill still pending from before the change", async () => {
    retraceGate = Promise.resolve();
    const h = environment();
    const createdAt = Date.now() - 5 * 60_000;
    h.sqlite.prepare(
      `INSERT INTO feedback_tickets (id, app_id, kind, message, signature, device_id, metadata_json, version_code, created_at, updated_at, crash_alert_pending_since)
       VALUES ('old', 'app', 'crash', 'System kill', 'SystemKill@low_memory', 'd', ?, 10000000, ?, ?, ?)`,
    ).run(JSON.stringify({ crash_type: "system_kill", crash_exit_reason_code: 3, crash_exit_reason: "low_memory" }), createdAt, createdAt, createdAt);
    await decideCrashAlert(h.env, "old");
    expect(alerts(h.sqlite)).toEqual([]);
    expect(h.sqlite.prepare("SELECT crash_alert_pending_since FROM feedback_tickets WHERE id = 'old'").get()).toEqual({ crash_alert_pending_since: null });
  });
});

describe("per-app noise rules", () => {
  it("closes a matching system kill as not_planned, names the rule, sends no alert, and never matches a native crash", async () => {
    retraceGate = Promise.resolve();
    const h = environment();
    const appId = (h.sqlite.prepare("SELECT id FROM apps WHERE slug = 'raft-android'").get() as { id: string }).id;
    h.sqlite.prepare(`INSERT INTO feedback_rules (id, app_id, name, enabled, action, match_json, protect_high_risk, created_at, updated_at)
      VALUES ('rule-1', ?, 'Huawei background kill', 1, 'close', ?, 1, 1, 1)`)
      .run(appId, JSON.stringify({ exit_reason_codes: [2, 5], exit_statuses: [9], exit_importance_min: 200, foreground: false }));
    const id = await submitSystemKill(h, "192.0.2.200",
      { crash_exit_reason_code: 2, crash_exit_status: 9, crash_exit_reason: "signaled", crash_exit_importance: 230, crash_foreground: false, device_id: "p1" });
    await Promise.all(h.pending);
    const row = h.sqlite.prepare("SELECT status, closure_reason, metadata_json FROM feedback_tickets WHERE id = ?").get(id) as
      { status: string; closure_reason: string; metadata_json: string };
    expect([row.status, row.closure_reason]).toEqual(["closed", "not_planned"]);
    expect(JSON.parse(row.metadata_json).hands_rule).toEqual({ id: "rule-1", name: "Huawei background kill", action: "close", source: "app" });
    expect(alerts(h.sqlite)).toEqual([]);
    expect(h.sqlite.prepare("SELECT hits FROM feedback_rules WHERE id = 'rule-1'").get()).toEqual({ hits: 1 });
    // Exit reason 5 (CRASH_NATIVE) is in the rule's codes, but high-risk exits are protected.
    const native = await submitSystemKill(h, "192.0.2.201",
      { crash_exit_reason_code: 5, crash_exit_status: 9, crash_exit_reason: "crash_native", crash_exit_importance: 230, crash_foreground: false, device_id: "p2" });
    await Promise.all(h.pending);
    expect(h.sqlite.prepare("SELECT status FROM feedback_tickets WHERE id = ?").get(native)).toEqual({ status: "open" });
    // A disabled rule does nothing: the kill is still closed, as routine, not by the rule.
    h.sqlite.prepare("UPDATE feedback_rules SET enabled = 0").run();
    const after = await submitSystemKill(h, "192.0.2.202",
      { crash_exit_reason_code: 2, crash_exit_status: 9, crash_exit_reason: "signaled", crash_exit_importance: 230, crash_foreground: false, device_id: "p3" });
    expect(h.sqlite.prepare("SELECT status, closure_source FROM feedback_tickets WHERE id = ?").get(after)).toEqual({ status: "closed", closure_source: "system" });
  });

  it("closes a Xiaomi swipe-up clean by Hands' default rule, records its version, and stops when the app switches it off", async () => {
    retraceGate = Promise.resolve();
    const h = environment();
    const appId = (h.sqlite.prepare("SELECT id FROM apps WHERE slug = 'raft-android'").get() as { id: string }).id;
    const swipe = { crash_exit_reason_code: 13, crash_exit_status: 0, crash_exit_reason: "other", crash_exit_importance: 400,
      crash_foreground: false, crash_recent_foreground: true, crash_exit_description: "SwipeUpClean", device_brand: "Redmi" };
    const id = await submitSystemKill(h, "192.0.2.210", { ...swipe, device_id: "x1" });
    await Promise.all(h.pending);
    const row = h.sqlite.prepare("SELECT status, closure_reason, metadata_json FROM feedback_tickets WHERE id = ?").get(id) as
      { status: string; closure_reason: string; metadata_json: string };
    expect([row.status, row.closure_reason]).toEqual(["closed", "not_planned"]);
    const metadata = JSON.parse(row.metadata_json);
    expect(metadata.hands_rule).toEqual({ id: "default:xiaomi-swipe-up-clean", name: "Xiaomi/Redmi background SwipeUpClean",
      action: "close", source: "default", version: 1, category: "user_cleanup" });
    // The exit record is stored as reported.
    expect(metadata).toMatchObject({ crash_exit_reason_code: 13, crash_exit_description: "SwipeUpClean", crash_exit_importance: 400 });
    expect(alerts(h.sqlite)).toEqual([]);
    expect(h.sqlite.prepare("SELECT enabled, hits FROM feedback_default_rule_settings WHERE app_id = ? AND rule_key = 'xiaomi-swipe-up-clean'")
      .get(appId)).toEqual({ enabled: 1, hits: 1 });
    // The app's own rule goes first.
    h.sqlite.prepare(`INSERT INTO feedback_rules (id, app_id, name, enabled, action, match_json, protect_high_risk, created_at, updated_at)
      VALUES ('own', ?, 'Own swipe rule', 1, 'mute', ?, 1, 1, 1)`).run(appId, JSON.stringify({ exit_descriptions: ["SwipeUpClean"] }));
    const own = await submitSystemKill(h, "192.0.2.211", { ...swipe, device_id: "x2" });
    expect(JSON.parse((h.sqlite.prepare("SELECT metadata_json FROM feedback_tickets WHERE id = ?").get(own) as any).metadata_json).hands_rule.id).toBe("own");
    h.sqlite.prepare("DELETE FROM feedback_rules").run();
    // Switched off for this app: the rule no longer closes it (the routine-kill closure still does).
    h.sqlite.prepare("UPDATE feedback_default_rule_settings SET enabled = 0").run();
    const off = await submitSystemKill(h, "192.0.2.212", { ...swipe, device_id: "x3" });
    expect(h.sqlite.prepare("SELECT status, closure_source FROM feedback_tickets WHERE id = ?").get(off)).toEqual({ status: "closed", closure_source: "system" });
    // Another brand with the same exit record is not matched.
    h.sqlite.prepare("UPDATE feedback_default_rule_settings SET enabled = 1").run();
    const other = await submitSystemKill(h, "192.0.2.213", { ...swipe, device_brand: "samsung", device_id: "x4" });
    expect(h.sqlite.prepare("SELECT status, closure_source FROM feedback_tickets WHERE id = ?").get(other)).toEqual({ status: "closed", closure_source: "system" });
  });

  it("closes a HUAWEI/HONOR iAware low-memory kill of a background foreground service by Hands' default rule", async () => {
    retraceGate = Promise.resolve();
    const h = environment();
    const lowMem = { crash_exit_reason_code: 2, crash_exit_status: 9, crash_exit_reason: "signaled", crash_exit_importance: 125,
      crash_foreground: false, crash_exit_description: "iAwareF[LowMem](fg-service) -1ms", device_brand: "HONOR" };
    const status = (id: string) => h.sqlite.prepare("SELECT closure_source FROM feedback_tickets WHERE id = ?").get(id);
    const honor = await submitSystemKill(h, "192.0.2.220", { ...lowMem, device_id: "h1" });
    await Promise.all(h.pending);
    const row = h.sqlite.prepare("SELECT status, closure_reason, metadata_json FROM feedback_tickets WHERE id = ?").get(honor) as
      { status: string; closure_reason: string; metadata_json: string };
    expect([row.status, row.closure_reason]).toEqual(["closed", "not_planned"]);
    expect(JSON.parse(row.metadata_json).hands_rule).toEqual({ id: "default:huawei-honor-lowmem-fg-service",
      name: "HUAWEI/HONOR background iAwareF LowMem (fg-service)", action: "close", source: "default", version: 4 });
    // Brand or manufacturer, case-insensitive.
    const huawei = await submitSystemKill(h, "192.0.2.221", { ...lowMem, device_brand: undefined, device_manufacturer: "huawei", device_id: "h2" });
    expect(status(huawei)).toEqual({ closure_source: "rule" });
    // The LowMemoryKill spelling some builds record (v2).
    const lmk = await submitSystemKill(h, "192.0.2.222", { ...lowMem, crash_exit_description: "iAwareF[LowMemoryKill](fg-service) -1ms", device_brand: "HUAWEI", device_id: "h3" });
    expect(status(lmk)).toEqual({ closure_source: "rule" });
    // The LowMem kill with a positive duration some devices record (v3).
    const timed = await submitSystemKill(h, "192.0.2.223", { ...lowMem, crash_exit_description: "iAwareF[LowMem](fg-service) 1326452ms", device_id: "h4" });
    expect(status(timed)).toEqual({ closure_source: "rule" });
    // Additional iAwareF memory/swap-pressure tags seen on EMUI/HarmonyOS (v4).
    for (const [j, desc] of [
      "iAwareF[AK-LowMem](fg-service) 922810ms",
      "iAwareF[AK-LowMem-L1](fg-service) -1ms",
      "iAwareF[AK-LowMem-L2](fg-service) 439033ms",
      "iAwareF[AK-SwapFull](fg-service) 4754686ms",
      "iAwareF[ZSWAPD_PRESSURE](fg-service) -1ms",
    ].entries()) {
      const id = await submitSystemKill(h, `192.0.2.${224 + j}`, { ...lowMem, crash_exit_description: desc, device_id: `h${5 + j}` });
      expect([desc, status(id)]).toEqual([desc, { closure_source: "rule" }]);
    }
    // Every condition must hold.
    for (const [i, change] of ([
      { device_brand: "Xiaomi" },
      { crash_foreground: true },
      { crash_exit_importance: 100 },
      { crash_exit_status: 6 },
      { crash_exit_reason_code: 3, crash_exit_reason: "low_memory" },
      { crash_exit_description: "iAwareF[LowMem](fg-service) 0ms" },
      { crash_exit_description: "iAwareF[LowMem](fg-service) 12 ms" },
      { crash_exit_description: "iAwareF[LowMem](fg-service) 12ms extra" },
      { crash_exit_description: "iAwareF[OtherTag](fg-service) 922810ms" },
      { crash_exit_description: "iAwareF[LowMem] -1ms" },
      { crash_exit_description: "iAwareF[LowMemoryKill](fg-service) 12ms" },
      { crash_exit_description: "iAwareF[LowMemoryKill] -1ms" },
    ] as Record<string, unknown>[]).entries()) {
      const id = await submitSystemKill(h, `192.0.2.${230 + i}`, { ...lowMem, ...change, device_id: `n${i}` });
      expect([change, status(id)]).toEqual([change, { closure_source: "system" }]);
    }
  });
});

const NATIVE_EVENTS = '["crash:new_group","crash:new_in_version","crash:spike"]';

function iosEnvironment() {
  const h = environment();
  h.sqlite.prepare(
    `INSERT INTO apps (id, org_id, slug, name, platform, client_key, created_at)
     VALUES ('ios', 'org', 'raft-ios', 'Raft iOS', 'ios', 'ios-key', 1)`,
  ).run();
  h.sqlite.prepare(
    `INSERT INTO builds (id, app_id, version_name, version_code, created_at, updated_at)
     VALUES ('ios-build', 'ios', '1.40.0', 14000004, 1, 1)`,
  ).run();
  h.sqlite.prepare(
    `INSERT INTO build_assets (id, build_id, platform, filetype, r2_key, file_hash, size_bytes, created_at, artifact_kind)
     VALUES ('dsym', 'ios-build', 'ios', 'zip', 'dsyms/ios-build.zip', 'h', 5, 1, 'dsym')`,
  ).run();
  h.objects.set("dsyms/ios-build.zip", new TextEncoder().encode("dsym!"));
  h.sqlite.prepare(
    `INSERT INTO webhooks (id, org_id, app_id, url, secret, events_json, enabled, created_by, created_at, updated_at)
     VALUES ('wh-ios', 'org', 'ios', 'https://hooks.test/ios', 'secret', ?, 1, 'account', 1, 1)`,
  ).run(NATIVE_EVENTS);
  return h;
}

async function submitIosSignal(h: ReturnType<typeof environment>, ip: string, versionCode = 14000004) {
  const form = new FormData();
  form.set("kind", "crash");
  form.set("message", "Crash: SIGSEGV");
  form.set("metadata", JSON.stringify({
    version_name: "1.40.0",
    version_code: versionCode,
    crash_reason: "native_signal",
    crash_exception_class: "SIGSEGV",
    device_model: "iPhone16,1",
    os_version: "18.2",
    crash_binary_images: [{ name: "Raft", uuid: "U", load_address: "0x100000000", end_address: "0x100ffffff" }],
    crash_frames: [{ index: 0, address: "0x100001000" }],
  }));
  const res = await handlePublicFeedbackSubmit({
    env: h.env,
    executionCtx: h.executionCtx,
    req: {
      url: "https://hands.test/public/v2/apps/raft-ios/feedback",
      raw: { cf: { clientIp: ip } },
      param: (name: string) => (name === "slug" ? "raft-ios" : undefined),
      header: (name: string) => (name === "X-Hands-Client-Key" ? "ios-key" : undefined),
      query: () => undefined,
      formData: async () => form,
    },
    header: () => undefined,
    json: (data: unknown, status = 200) => Response.json(data, { status }),
  } as any);
  expect(res.status).toBe(201);
  return String((await res.json() as { id: string }).id);
}

const iosAlerts = (sqlite: Database.Database) =>
  sqlite.prepare("SELECT event_type, payload_json FROM webhook_deliveries WHERE webhook_id = 'wh-ios' ORDER BY created_at, event_type").all() as Array<{ event_type: string; payload_json: string }>;

describe("native crash alerts wait for symbolication, then the sweep", () => {
  it("holds the alert while the dSYM lane runs, then the sweep alerts the first crash of an old signature in a new version, once per version", async () => {
    const h = iosEnvironment();
    const signature = (await (async () => {
      // An old ticket in an earlier version: the signature is not a new group.
      retraceGate = Promise.resolve();
      const id = await submitIosSignal(h, "198.51.100.1", 13901001);
      await Promise.all(h.pending);
      return (h.sqlite.prepare("SELECT signature FROM feedback_tickets WHERE id = ?").get(id) as { signature: string }).signature;
    })());
    expect(signature).toMatch(/^SIGSEGV@/);
    h.sqlite.prepare("DELETE FROM webhook_deliveries").run();
    h.pending.length = 0;

    containerRequests = [];
    retraceGate = new Promise(() => {}); // symbolication never finishes
    const id = await submitIosSignal(h, "198.51.100.2");
    for (let i = 0; i < 5; i += 1) await tick();
    // Not announced on the raw group while symbolication runs.
    expect(ticket(h.sqlite, id)).toMatchObject({ symbolication_status: "pending" });
    expect(ticket(h.sqlite, id).crash_alert_pending_since).not.toBeNull();
    expect(iosAlerts(h.sqlite)).toEqual([]);

    // The container downloads the symbol archive itself; the Worker never holds it.
    const request = containerRequests.at(-1)!;
    expect(new URL(request.url).pathname).toBe("/symbolicate-dsym");
    expect(request.headers.get("x-symbols-url")).toMatch(/^https:\/\/.*dsyms%2Fios-build\.zip|^https:\/\/.*dsyms\/ios-build\.zip/);
    expect(await request.text()).toBe("");

    // Past the maximum wait, the sweep sends it on the group it has.
    const createdAt = (h.sqlite.prepare("SELECT created_at FROM feedback_tickets WHERE id = ?").get(id) as { created_at: number }).created_at;
    void sweepPendingCrashAlerts(h.env, createdAt + 11 * 60_000);
    for (let i = 0; i < 5; i += 1) await tick();
    expect(ticket(h.sqlite, id).crash_alert_pending_since).toBeNull();
    const sent = iosAlerts(h.sqlite);
    expect(sent.map((a) => a.event_type)).toEqual(["crash:new_in_version"]);
    expect(JSON.parse(sent[0]!.payload_json).payload).toMatchObject({
      ticket_id: id, signature, version_code: 14000004, device_model: "iPhone16,1", os_version: "18.2",
    });

    // A second crash of that signature in the same version stays quiet.
    const second = await submitIosSignal(h, "198.51.100.3");
    for (let i = 0; i < 5; i += 1) await tick();
    await decideCrashAlert(h.env, second);
    expect(iosAlerts(h.sqlite)).toHaveLength(1);
  });

  it("the sweep decides every alert before re-running symbolication, and drops alerts hours late", async () => {
    const h = iosEnvironment();
    const now = Date.now();
    const insert = (id: string, version: number, pendingSince: number) => h.sqlite.prepare(
      `INSERT INTO feedback_tickets (id, app_id, kind, message, signature, version_code, metadata_json,
         symbolication_status, created_at, updated_at, crash_alert_pending_since)
       VALUES (?, 'ios', 'crash', 'Crash: SIGABRT', 'SIGABRT@', ?, ?, 'pending', ?, ?, ?)`,
    ).run(id, version, JSON.stringify({
      crash_reason: "native_signal",
      crash_binary_images: [{ name: "Raft", uuid: "U", load_address: "0x100000000", end_address: "0x100ffffff" }],
      crash_frames: [{ index: 0, address: "0x100001000" }],
    }), pendingSince, pendingSince, pendingSince);
    insert("stale", 13901001, now - 7 * 60 * 60_000);
    // Past the ten-minute wait: decided before any symbolication is re-run.
    insert("fresh-a", 14000004, now - 12 * 60_000);
    insert("fresh-b", 14000003, now - 11 * 60_000);
    retraceGate = new Promise(() => {}); // re-symbolication hangs
    const sweep = sweepPendingCrashAlerts(h.env, now);
    for (let i = 0; i < 5; i += 1) await tick();
    // Both fresh alerts went out although symbolication of the first never returns.
    expect(iosAlerts(h.sqlite).map((a) => JSON.parse(a.payload_json).payload.ticket_id).sort()).toEqual(["fresh-a", "fresh-b"]);
    for (const id of ["stale", "fresh-a", "fresh-b"]) {
      expect(ticket(h.sqlite, id).crash_alert_pending_since).toBeNull();
    }
    void sweep;
  });

  it("retries a symbolication run that was cut short after its alert went out", async () => {
    const h = iosEnvironment();
    retraceGate = new Promise(() => {}); // the in-request dSYM run never finishes
    const id = await submitIosSignal(h, "198.51.100.40");
    for (let i = 0; i < 5; i += 1) await tick();
    const createdAt = (h.sqlite.prepare("SELECT created_at FROM feedback_tickets WHERE id = ?").get(id) as { created_at: number }).created_at;
    // The alert sweep sends it once the wait is over; its own re-run hangs too.
    void sweepPendingCrashAlerts(h.env, createdAt + 11 * 60_000);
    for (let i = 0; i < 5; i += 1) await tick();
    expect(ticket(h.sqlite, id)).toMatchObject({ signature: "SIGSEGV@", symbolication_status: "pending", crash_alert_pending_since: null });
    // The alert is decided, so the alert sweep no longer touches this ticket.
    expect(await sweepPendingCrashAlerts(h.env, createdAt + 20 * 60_000)).toBe(0);
    // A pending ticket from long ago is past the retry window.
    h.sqlite.prepare(
      `INSERT INTO feedback_tickets (id, app_id, kind, message, signature, version_code, metadata_json,
         symbolication_status, symbolicated_at, created_at, updated_at)
       VALUES ('ancient', 'ios', 'crash', 'Crash: SIGSEGV', 'SIGSEGV@', 14000004, '{}', 'pending', 1, 1, 1)`,
    ).run();

    // Too young: the in-request run may still be going.
    expect(await sweepStuckSymbolication(h.env, createdAt + 5 * 60_000)).toBe(0);
    retraceGate = Promise.resolve();
    dsymResolved = [{ index: 0, resolved: "kfun:build.raft.Feed.scroll (Feed.kt:9)" }];
    try {
      expect(await sweepStuckSymbolication(h.env, createdAt + 16 * 60_000)).toBe(1);
    } finally {
      dsymResolved = [];
    }
    expect(ticket(h.sqlite, id)).toMatchObject({ signature: "SIGSEGV@kfun:build.raft.Feed.scroll", symbolication_status: "symbolicated" });
    expect(ticket(h.sqlite, "ancient")).toMatchObject({ symbolication_status: "pending" });
    // Settled: nothing left to retry.
    expect(await sweepStuckSymbolication(h.env, createdAt + 40 * 60_000)).toBe(0);
  });

  it("an Android exception still waits for retrace, but not forever", async () => {
    const h = environment();
    retraceGate = new Promise(() => {});
    const id = await submitObfuscatedCrash(h, "192.0.2.90");
    await tick();
    const createdAt = (h.sqlite.prepare("SELECT created_at FROM feedback_tickets WHERE id = ?").get(id) as { created_at: number }).created_at;
    expect(alerts(h.sqlite)).toEqual([]);
    const sweep = sweepPendingCrashAlerts(h.env, createdAt + 11 * 60_000);
    for (let i = 0; i < 5; i += 1) await tick();
    expect(alerts(h.sqlite).map((a) => a.event_type)).toEqual(["crash:new_group"]);
    expect(ticket(h.sqlite, id).crash_alert_pending_since).toBeNull();
    void sweep;
  });
});

describe("symbol archives reach the container without passing through Worker memory", () => {
  it("streams the archive when the container answers a URL request with 400 (an older image)", async () => {
    const h = iosEnvironment();
    containerRequests = [];
    containerIgnoresUrl = true;
    retraceGate = Promise.resolve();
    try {
      await submitIosSignal(h, "198.51.100.9");
      await Promise.all(h.pending);
    } finally {
      containerIgnoresUrl = false;
    }
    const [byUrl, streamed] = containerRequests.filter((r) => new URL(r.url).pathname === "/symbolicate-dsym");
    expect(byUrl!.headers.get("x-symbols-url")).toBeTruthy();
    expect(streamed!.headers.get("x-symbols-url")).toBeNull();
    expect(streamed!.headers.get("content-length")).toBe("5");
    expect(await streamed!.text()).toBe("dsym!");
  });
});

async function submitIosSignalWithFrames(h: ReturnType<typeof environment>, ip: string, extra: Record<string, unknown> = {}) {
  const form = new FormData();
  form.set("kind", "crash");
  form.set("message", "Crash: SIGSEGV");
  form.set("metadata", JSON.stringify({
    version_name: "1.40.0",
    version_code: 14000004,
    crash_reason: "signal", // what the iOS SDK sends
    crash_exception_class: "SIGSEGV",
    crash_binary_images: [
      { name: "Hands", uuid: "H", load_address: "0x200000000", end_address: "0x200ffffff" },
      { name: "iosApp", uuid: "A", load_address: "0x100000000", end_address: "0x100ffffff" },
    ],
    crash_frames: [{ index: 0, address: "0x200001000" }, { index: 1, address: "0x100002000" }, { index: 2, address: "0x100003000" }],
    ...extra,
  }));
  const res = await handlePublicFeedbackSubmit({
    env: h.env,
    executionCtx: h.executionCtx,
    req: {
      url: "https://hands.test/public/v2/apps/raft-ios/feedback",
      raw: { cf: { clientIp: ip } },
      param: (name: string) => (name === "slug" ? "raft-ios" : undefined),
      header: (name: string) => (name === "X-Hands-Client-Key" ? "ios-key" : undefined),
      query: () => undefined,
      formData: async () => form,
    },
    header: () => undefined,
    json: (data: unknown, status = 200) => Response.json(data, { status }),
  } as any);
  expect(res.status).toBe(201);
  return String((await res.json() as { id: string }).id);
}

describe("iOS native crashes are grouped by their first symbolicated app frame", () => {
  const APP_FRAME = "kfun:build.raft.webcontainer.WebMediaSilencerIos$sync$1.invoke#internal";

  it("picks the first resolved frame outside the Hands SDK and drops the source location", () => {
    expect(firstSymbolicatedAppFrame([
      { image: "Hands", resolved: "hands_signal_handler (handler.c:10)" },
      { image: "libsystem_kernel.dylib", resolved: undefined },
      { image: "iosApp", resolved: "?? (??:0)" },
      { image: "iosApp", resolved: `${APP_FRAME} (/src/WebMediaSilencerIos.kt:34)` },
    ])).toBe(APP_FRAME);
    expect(firstSymbolicatedAppFrame([{ image: "Hands", resolved: "x (y.c:1)" }])).toBeNull();
  });

  // As the container resolves a real unhandled Kotlin exception.
  const KOTLIN_HANDLER_FRAMES = [
    { image: "Hands", resolved: "HandsHandleSignal (/src/HandsCrashReporter.m:531)" },
    { image: "libsystem_c.dylib", resolved: undefined },
    { image: "iosApp", resolved: "(anonymous namespace)::terminateWithUnhandledException(ObjHeader*)::$_0::operator()() const (??:0)" },
    { image: "iosApp", resolved: "void (anonymous namespace)::$_0::operator()<(anonymous namespace)::terminateWithUnhandledException(ObjHeader*)::$_0>((anonymous namespace)::terminateWithUnhandledException(ObjHeader*)::$_0) (??:0)" },
    { image: "iosApp", resolved: "(anonymous namespace)::terminateWithUnhandledException(ObjHeader*) (??:0)" },
    { image: "iosApp", resolved: "(anonymous namespace)::TerminateHandler::kotlinHandler() (??:0)" },
    { image: "libc++abi.dylib", resolved: undefined },
  ];
  const KOTLIN_THROW_FRAMES = [
    { image: "iosApp", resolved: "ExceptionObjHolder::Throw(ObjHeader*) (??:0)" },
    { image: "iosApp", resolved: "ThrowException (??:0)" },
  ];

  it("passes over Kotlin's unhandled-exception frames for the frame that threw", () => {
    const thrower = "kfun:androidx.compose.ui.scene.BaseComposeScene#measureAndLayout(){}-impl";
    expect(firstSymbolicatedAppFrame([
      ...KOTLIN_HANDLER_FRAMES,
      ...KOTLIN_THROW_FRAMES,
      { image: "iosApp", resolved: `${thrower} (/src/BaseComposeScene.skiko.kt:160)` },
      { image: "iosApp", resolved: "main (/src/iOSApp.swift:0)" },
    ])).toBe(thrower);
  });

  it("passes over the coroutine Job that rethrew for the function that completed it", () => {
    const job = [
      { image: "iosApp", resolved: "kfun:kotlinx.coroutines.JobSupport#handleOnCompletionException(kotlin.Throwable){}-impl (/src/JobSupport.kt:1092)" },
      { image: "iosApp", resolved: "kfun:kotlinx.coroutines.JobSupport.finalizeFinishingState#internal (/src/JobSupport.kt:233)" },
      { image: "iosApp", resolved: "<inlined-lambda> (/src/JobSupport.kt:727)", function: "kfun:kotlinx.coroutines.JobSupport.cancelMakeCompleting#internal" },
      { image: "iosApp", resolved: "kfun:kotlinx.coroutines#cancel__at__kotlinx.coroutines.CoroutineScope(){} (/src/CoroutineScope.kt:287)" },
    ];
    const dispose = "kfun:androidx.compose.ui.scene.ComposeContainer#disposeComposeScene(){}";
    const main = { image: "iosApp", resolved: "main (/src/iOSApp.swift:0)" };
    const thrown = [...KOTLIN_HANDLER_FRAMES, ...KOTLIN_THROW_FRAMES];
    expect(firstSymbolicatedAppFrame([...thrown, ...job, { image: "iosApp", resolved: `${dispose} (/src/C.kt:363)` }, main])).toBe(dispose);
    expect(firstSymbolicatedAppFrame([...thrown, ...job, main])).toBe("kfun:kotlinx.coroutines.JobSupport#handleOnCompletionException(kotlin.Throwable){}-impl");
    // Other coroutine frames that threw, and a crash inside the Job itself, keep their own name.
    const channel = "kfun:kotlinx.coroutines.channels.BufferedChannel#close(){}";
    expect(firstSymbolicatedAppFrame([...thrown, { image: "iosApp", resolved: channel }, main])).toBe(channel);
    expect(firstSymbolicatedAppFrame([...job, main])).toBe("kfun:kotlinx.coroutines.JobSupport#handleOnCompletionException(kotlin.Throwable){}-impl");
  });

  it("finds a frame's image although shared-cache libraries report the same end address", () => {
    // Load addresses of a real iOS 27.2 crash.
    const image = (name: string, load: bigint, end = 0x319f94000n) => ({ name, uuid: name, load_address: load, end_address: end });
    const images = [
      image("iosApp", 0x1042dc000n, 0x1103a8000n),
      image("libc++.1.dylib", 0x1a170b000n),
      image("CoreFoundation", 0x18a5dc000n),
      image("libdispatch.dylib", 0x1b8f50000n),
      image("libbz2.1.0.dylib", 0x2d3397000n),
      image("libc++abi.dylib", 0x2d33a4000n),
    ];
    const name = (address: bigint) => imageContaining(images, address)?.name;
    expect(name(0x1b8f61cd0n)).toBe("libdispatch.dylib");
    expect(name(0x2d33b7c5cn)).toBe("libc++abi.dylib");
    expect(name(0x18a625614n)).toBe("CoreFoundation");
    expect(name(0x10ccc0520n)).toBe("iosApp");
    expect(name(0x110400000n)).toBeUndefined();
  });

  it("groups by the enclosing function, not a helper inlined into it", () => {
    const trace = "kfun:androidx.compose.ui.util#trace(){} (/src/Trace.kt:30)";
    expect(firstSymbolicatedAppFrame([
      ...KOTLIN_THROW_FRAMES,
      { image: "iosApp", resolved: trace, function: "kfun:a.SurfaceMetalRedrawer.draw#internal" },
    ])).toBe("kfun:a.SurfaceMetalRedrawer.draw#internal");
    expect(firstSymbolicatedAppFrame([{ image: "iosApp", resolved: trace }])).toBe("kfun:androidx.compose.ui.util#trace(){}");
  });

  it("names the unhandled exception when only the entry point is left", () => {
    expect(firstSymbolicatedAppFrame([
      ...KOTLIN_HANDLER_FRAMES,
      { image: "UIKitCore", resolved: undefined },
      { image: "iosApp", resolved: "main (/src/iOSApp.swift:0)" },
    ])).toBe("(anonymous namespace)::terminateWithUnhandledException(ObjHeader*)::$_0::operator()() const");
    // Without Kotlin frames, main is an ordinary app frame; an app's own throw helper too.
    expect(firstSymbolicatedAppFrame([{ image: "iosApp", resolved: "main (/src/iOSApp.swift:0)" }])).toBe("main");
    expect(firstSymbolicatedAppFrame([{ image: "iosApp", resolved: "kfun:a.B#ThrowException(){} (B.kt:1)" }])).toBe("kfun:a.B#ThrowException(){}");
  });

  it("looks return addresses up at the call, and the interrupted frame at its exact address", async () => {
    const h = iosEnvironment();
    retraceGate = Promise.resolve();
    containerRequests = [];
    await submitIosSignalWithFrames(h, "198.51.100.21");
    await Promise.all(h.pending);
    const request = containerRequests.find((r) => new URL(r.url).pathname === "/symbolicate-dsym")!;
    expect(JSON.parse(request.headers.get("x-quiver-frames")!)).toEqual([
      { index: 0, offset: "0xfff", image: "Hands" },
      { index: 1, offset: "0x1fff", image: "iosApp" },
      { index: 2, offset: "0x3000", image: "iosApp" },
    ]);
    // An NSException carries only return addresses; an image's first byte has nothing before it.
    expect(dsymLookupOffset(0x3000n, 2, false)).toBe(0x2fffn);
    expect(dsymLookupOffset(0n, 3, true)).toBe(0n);
  });

  it("regroups the ticket before the alert, so the alert names the function", async () => {
    const h = iosEnvironment();
    retraceGate = Promise.resolve();
    dsymResolved = [
      { index: 0, resolved: "hands_signal_handler (handler.c:10)" },
      { index: 1, resolved: "kfun:a.util#inlined(){} (/src/Util.kt:3)", function: APP_FRAME },
      { index: 2, resolved: "kfun:other (Other.kt:1)" },
    ];
    try {
      // An older SIGSEGV elsewhere: the raw "SIGSEGV@" group already exists.
      h.sqlite.prepare(
        `INSERT INTO feedback_tickets (id, app_id, kind, message, signature, version_code, created_at, updated_at)
         VALUES ('old', 'ios', 'crash', 'old', 'SIGSEGV@', 13901001, 1, 1)`,
      ).run();
      const id = await submitIosSignalWithFrames(h, "198.51.100.20");
      await Promise.all(h.pending);
      const signature = `SIGSEGV@${APP_FRAME}`;
      expect(ticket(h.sqlite, id)).toMatchObject({ signature, symbolication_status: "symbolicated", crash_alert_pending_since: null });
      const sent = iosAlerts(h.sqlite);
      // A new group is announced once, not again as new in this version.
      expect(sent.map((a) => a.event_type)).toEqual(["crash:new_group"]);
      for (const alert of sent) expect(JSON.parse(alert.payload_json).payload.signature).toBe(signature);
    } finally {
      dsymResolved = [];
    }
  });
  it("a run the Worker cut short is finished by the sweep, which announces the regrouped signature", async () => {
    const h = iosEnvironment();
    retraceGate = new Promise(() => {}); // the in-request dSYM run never finishes
    const id = await submitIosSignalWithFrames(h, "198.51.100.30");
    for (let i = 0; i < 5; i += 1) await tick();
    expect(iosAlerts(h.sqlite)).toEqual([]);
    const createdAt = (h.sqlite.prepare("SELECT created_at FROM feedback_tickets WHERE id = ?").get(id) as { created_at: number }).created_at;
    retraceGate = Promise.resolve();
    dsymResolved = [{ index: 1, resolved: `${APP_FRAME} (/src/WebMediaSilencerIos.kt:34)` }];
    try {
      expect(await sweepPendingCrashAlerts(h.env, createdAt + 2 * 60_000)).toBe(1);
    } finally {
      dsymResolved = [];
    }
    const signature = `SIGSEGV@${APP_FRAME}`;
    expect(ticket(h.sqlite, id)).toMatchObject({ signature, crash_alert_pending_since: null });
    expect(iosAlerts(h.sqlite).map((a) => [a.event_type, JSON.parse(a.payload_json).payload.signature]))
      .toEqual([["crash:new_group", signature]]);
  });

  it("announces a new group once when a later crash of it is decided first", async () => {
    const h = iosEnvironment();
    const signature = `SIGSEGV@${APP_FRAME}`;
    const insert = (id: string, createdAt: number, sig: string) => h.sqlite.prepare(
      `INSERT INTO feedback_tickets (id, app_id, kind, message, signature, version_code, metadata_json,
         created_at, updated_at, crash_alert_pending_since)
       VALUES (?, 'ios', 'crash', 'Crash: SIGSEGV', ?, 14000004, '{}', ?, ?, ?)`,
    ).run(id, sig, createdAt, createdAt, createdAt);
    const now = Date.now();
    // The first crash is still symbolicating (raw group) when the second is decided.
    insert("first", now - 2_000, "SIGSEGV@");
    insert("second", now - 1_000, signature);
    await decideCrashAlert(h.env, "second");
    h.sqlite.prepare("UPDATE feedback_tickets SET signature = ? WHERE id = 'first'").run(signature);
    await decideCrashAlert(h.env, "first");
    expect(iosAlerts(h.sqlite).map((a) => a.event_type)).toEqual(["crash:new_group"]);
  });

  it("still announces the earlier crash's version when a later crash of another version announced the group", async () => {
    const h = iosEnvironment();
    const signature = `SIGSEGV@${APP_FRAME}`;
    const insert = (id: string, createdAt: number, sig: string, version: number) => h.sqlite.prepare(
      `INSERT INTO feedback_tickets (id, app_id, kind, message, signature, version_code, metadata_json,
         created_at, updated_at, crash_alert_pending_since)
       VALUES (?, 'ios', 'crash', 'Crash: SIGSEGV', ?, ?, '{}', ?, ?, ?)`,
    ).run(id, sig, version, createdAt, createdAt, createdAt);
    const now = Date.now();
    insert("first", now - 2_000, "SIGSEGV@", 14000004);
    insert("second", now - 1_000, signature, 13901001);
    await decideCrashAlert(h.env, "second");
    h.sqlite.prepare("UPDATE feedback_tickets SET signature = ? WHERE id = 'first'").run(signature);
    await decideCrashAlert(h.env, "first");
    expect(iosAlerts(h.sqlite).map((a) => [a.event_type, JSON.parse(a.payload_json).payload.version_code]))
      .toEqual([["crash:new_group", 13901001], ["crash:new_in_version", 14000004]]);
  });

  it("sends only new_group when the earlier crash is decided while a later one of another version is still pending", async () => {
    const h = iosEnvironment();
    const signature = `SIGSEGV@${APP_FRAME}`;
    const now = Date.now();
    for (const [id, at, version] of [["first", now - 2_000, 14000004], ["second", now - 1_000, 13901001]] as const) {
      h.sqlite.prepare(
        `INSERT INTO feedback_tickets (id, app_id, kind, message, signature, version_code, metadata_json,
           created_at, updated_at, crash_alert_pending_since)
         VALUES (?, 'ios', 'crash', 'Crash: SIGSEGV', ?, ?, '{}', ?, ?, ?)`,
      ).run(id, signature, version, at, at, at);
    }
    await decideCrashAlert(h.env, "first");
    expect(iosAlerts(h.sqlite).map((a) => a.event_type)).toEqual(["crash:new_group"]);
  });
});

describe("a recorded unhandled exception names and groups the crash", () => {
  const frame = (fn: string) => ({ image: "iosApp", resolved: `${fn} (/src/F.kt:1)`, function: fn });

  it("groups by the app's function nearest to the throw, without lambda numbers", () => {
    const layout = [
      frame("kfun:androidx.collection.internal#throwIllegalStateException(kotlin.String){}"),
      frame("kfun:androidx.compose.ui.node.LookaheadCapablePlaceable#layout(){}"),
    ];
    for (const fn of [
      "kfun:build.raft.app.ServerSwitcherRow$$inlined$Row$1.invoke#internal",
      "kfun:build.raft.app.ServerSwitcherRow$12.measure#internal",
    ]) {
      expect(unhandledExceptionFrame([...layout, frame(fn), frame("kfun:build.raft.app.Outer#b(){}")]))
        .toBe("kfun:build.raft.app.ServerSwitcherRow");
    }
    expect(unhandledExceptionFrame([frame("kfun:build.raft.Feed#load$default(kotlin.Int){}")]))
      .toBe("kfun:build.raft.Feed#load$default(kotlin.Int){}");
  });

  it("uses the function that threw when the app is not in the trace", () => {
    expect(unhandledExceptionFrame([
      frame("kfun:kotlin.Throwable#<init>(kotlin.String?){}"),
      frame("kfun:kotlinx.coroutines.CompletionHandlerException#<init>(){}"),
      frame("kfun:androidx.compose.ui.internal#checkPrecondition(){}"),
      frame("kfun:androidx.compose.foundation.text.input.TextFieldBuffer#setComposition(){}"),
      frame("kfun:androidx.compose.ui.window.ComposeTextInputView#objc:resignFirstResponder"),
      frame("main"),
    ])).toBe("kfun:androidx.compose.foundation.text.input.TextFieldBuffer#setComposition(){}");
    expect(unhandledExceptionFrame([frame("main"), { image: "UIKitCore", resolved: undefined }])).toBeNull();
  });

  it("passes over the coroutine Job a completion handler failed in", () => {
    const thrown = [
      frame("kfun:kotlinx.coroutines.CompletionHandlerException#<init>(kotlin.String;kotlin.Throwable){}"),
      frame("kfun:kotlinx.coroutines.JobSupport.completeStateFinalization#internal"),
      frame("kfun:kotlinx.coroutines.JobSupport#cancelInternal(kotlin.Throwable){}"),
    ];
    const dispose = "kfun:androidx.compose.ui.scene.ComposeContainer#disposeComposeScene(){}";
    expect(unhandledExceptionFrame([...thrown, frame(dispose), frame("main")])).toBe(dispose);
    expect(unhandledExceptionFrame([...thrown, frame("main")])).toBe("kfun:kotlinx.coroutines.JobSupport.completeStateFinalization#internal");
  });

  it("groups sizes that do not fit in Constraints by the layout that asked for them", () => {
    const thrown = [
      frame("kfun:androidx.compose.ui.unit#throwInvalidConstraintException(kotlin.Int;kotlin.Int){}"),
      frame("kfun:androidx.compose.ui.unit#createConstraints(kotlin.Int;kotlin.Int;kotlin.Int;kotlin.Int){}androidx.compose.ui.unit.Constraints"),
      frame("kfun:androidx.compose.ui.unit#Constraints(kotlin.Int;kotlin.Int;kotlin.Int;kotlin.Int){}androidx.compose.ui.unit.Constraints"),
    ];
    expect(unhandledExceptionFrame([
      ...thrown,
      frame("kfun:androidx.compose.foundation.layout.SizeNode.measure#internal"),
      frame("kfun:androidx.compose.ui.node.NodeCoordinator#measure(androidx.compose.ui.unit.Constraints){}androidx.compose.ui.layout.Placeable"),
    ])).toBe("kfun:androidx.compose.foundation.layout.SizeNode.measure#internal");
    expect(unhandledExceptionFrame([...thrown, frame("kfun:build.raft.app.Feed.measure#internal")]))
      .toBe("kfun:build.raft.app.Feed.measure#internal");
  });

  it("steps back only addresses that are still return addresses", () => {
    expect(exceptionLookupOffset(0x1003n)).toBe(0x1003n);
    expect(exceptionLookupOffset(0x1004n)).toBe(0x1003n);
    expect(exceptionLookupOffset(0n)).toBe(0n);
  });

  const EXCEPTION = {
    crash_exception_class: "SIGABRT",
    crash_unhandled_type: "kotlin.IllegalStateException",
    crash_unhandled_message: "LayoutNode should be attached to an owner",
    crash_unhandled_frames: JSON.stringify([{ index: 0, address: "0x100005003" }, { index: 1, address: "0x100006003" }]),
  };

  it("symbolicates its trace with the crash and alerts on its group", async () => {
    const h = iosEnvironment();
    retraceGate = Promise.resolve();
    containerRequests = [];
    dsymResolved = [
      { index: 1, resolved: "kfun:a.Redrawer#draw(){} (/src/R.kt:1)", function: "kfun:a.Redrawer#draw(){}" },
      { index: 1000, resolved: "kfun:androidx.compose.ui.node#requireOwner(){} (/src/L.kt:1597)" },
      { index: 1001, resolved: "kfun:build.raft.app.shell.RaftChildPage$$inlined$cache$4.invoke#internal (/src/P.kt:9)" },
    ];
    try {
      const id = await submitIosSignalWithFrames(h, "198.51.100.50", EXCEPTION);
      await Promise.all(h.pending);
      const signature = "kotlin.IllegalStateException@kfun:build.raft.app.shell.RaftChildPage";
      expect(ticket(h.sqlite, id)).toMatchObject({ signature, symbolication_status: "symbolicated" });
      expect(iosAlerts(h.sqlite).map((x) => JSON.parse(x.payload_json).payload.signature)).toEqual([signature]);
      const request = containerRequests.find((x) => new URL(x.url).pathname === "/symbolicate-dsym")!;
      expect(JSON.parse(request.headers.get("x-quiver-frames")!).slice(3)).toEqual([
        { index: 1000, offset: "0x5003", image: "iosApp" },
        { index: 1001, offset: "0x6003", image: "iosApp" },
      ]);
      const { symbolicated_stack: stack } = h.sqlite
        .prepare("SELECT symbolicated_stack FROM feedback_tickets WHERE id = ?").get(id) as { symbolicated_stack: string };
      expect(stack).toContain("kotlin.IllegalStateException thrown at:\n#00 iosApp 0x5003 — kfun:androidx.compose.ui.node#requireOwner");
      expect(stack).toContain("Crashed thread:\n#00 Hands 0x1000");
    } finally {
      dsymResolved = [];
    }
  });

  it("keeps the exception's type when its trace does not resolve", async () => {
    const h = iosEnvironment();
    retraceGate = Promise.resolve();
    dsymResolved = [{ index: 1, resolved: "kfun:a.Redrawer#draw(){} (/src/R.kt:1)" }];
    try {
      const id = await submitIosSignalWithFrames(h, "198.51.100.51", { ...EXCEPTION, crash_unhandled_frames: "junk" });
      await Promise.all(h.pending);
      expect(ticket(h.sqlite, id)).toMatchObject({ signature: "kotlin.IllegalStateException@kfun:a.Redrawer#draw(){}" });
    } finally {
      dsymResolved = [];
    }
  });
});
