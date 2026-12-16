import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import {
  handleGetFeedback,
  handleListFeedback,
  handleListFeedbackMaterialDelta,
  handlePublicFeedbackSubmit,
  handleUpdateFeedback,
} from "../src/routes/feedback";

vi.mock("@cloudflare/containers", () => ({
  getRandom: async () => ({ fetch: async () => Response.json({ stack_text: "" }) }),
}));

const MIGRATION_DIR = fileURLToPath(new URL("../../migrations/sql/", import.meta.url));
const CLOSURE_MIGRATION = "0127_feedback_closure_source.sql";

type Bound = {
  _execute: () => { results: unknown[]; success: true; meta: { changes: number } };
  run: () => Promise<unknown>; all: () => Promise<unknown>; first: <T>() => Promise<T | null>;
};

function d1(db: Database.Database) {
  const prepare = (sql: string) => {
    const indexes: number[] = [];
    const statement = db.prepare(sql.replace(/\?(\d+)/g, (_m, i) => { indexes.push(Number(i)); return "?"; }));
    const bind = (...input: unknown[]): Bound => {
      const params = (indexes.length > 0 ? indexes.map((i) => input[i - 1]) : input).map((v) => v === undefined ? null : v);
      const execute = () => statement.reader
        ? { results: statement.all(...params), success: true as const, meta: { changes: 0 } }
        : { results: [], success: true as const, meta: { changes: statement.run(...params).changes } };
      return { _execute: execute, run: async () => execute(), all: async () => execute(),
        first: async <T>() => (statement.get(...params) as T | undefined) ?? null };
    };
    return { bind, run: () => bind().run(), all: () => bind().all(), first: <T>() => bind().first<T>() };
  };
  return { prepare, batch: async (s: Bound[]) => db.transaction(() => s.map((x) => x._execute()))() };
}

function migrate(sqlite: Database.Database, filter: (name: string) => boolean) {
  for (const name of readdirSync(MIGRATION_DIR).sort()) {
    if (name.endsWith(".sql") && filter(name)) sqlite.exec(readFileSync(`${MIGRATION_DIR}${name}`, "utf8"));
  }
}

function environment() {
  const sqlite = new Database(":memory:");
  migrate(sqlite, () => true);
  sqlite.prepare(`INSERT INTO organizations (id, slug, name, external_provider, external_id, created_at)
    VALUES ('org', 'org', 'Org', 'raft', 'server', 1)`).run();
  sqlite.prepare(`INSERT INTO apps (id, org_id, slug, name, platform, client_key, created_at)
    VALUES ('app', 'org', 'raft-android', 'Raft', 'android', 'client-key', 1)`).run();
  const pending: Promise<unknown>[] = [];
  const env = { DB: d1(sqlite), ENVIRONMENT: "production", DASHBOARD_ORIGIN: "https://dashboard.example", RAFT_CLIENT_ID: "hands-test",
    APK_BUCKET: { put: async () => undefined } } as unknown as Env;
  const executionCtx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException: () => undefined };
  return { sqlite, env, executionCtx, pending };
}

function ctx(env: Env, params: Record<string, string>, body: unknown = {}) {
  return {
    env,
    req: { url: "https://hands.test/api", method: "GET", param: (n: string) => params[n], query: () => undefined, json: async () => body },
    get: (n: string) => n === "admin_actor" ? "staff:test" : undefined,
    header: () => undefined,
    json: (data: unknown, status = 200) => Response.json(data, { status }),
  } as any;
}

async function submit(h: ReturnType<typeof environment>, ip: string, metadata: Record<string, unknown>) {
  const form = new FormData();
  form.set("kind", "crash");
  form.set("message", "System kill");
  form.set("metadata", JSON.stringify({ version_name: "1.0.0", version_code: 10000000, crash_type: "system_kill",
    crash_exception_class: "SystemKill", crash_top_frame: "other", ...metadata }));
  const res = await handlePublicFeedbackSubmit({
    env: h.env, executionCtx: h.executionCtx,
    req: { url: "https://hands.test/public/v2/apps/raft-android/feedback", raw: { cf: { clientIp: ip } },
      param: (n: string) => n === "slug" ? "raft-android" : undefined,
      header: (n: string) => n === "X-Hands-Client-Key" ? "client-key" : undefined,
      query: () => undefined, formData: async () => form },
    header: () => undefined,
    json: (data: unknown, status = 200) => Response.json(data, { status }),
  } as any);
  expect(res.status).toBe(201);
  return String((await res.json() as { id: string }).id);
}

const SWIPE = { crash_exit_reason_code: 13, crash_exit_status: 0, crash_exit_reason: "other", crash_exit_importance: 400,
  crash_foreground: false, crash_recent_foreground: true, crash_exit_description: "SwipeUpClean", device_brand: "Xiaomi" };

describe("feedback closure source", () => {
  it("reports a rule closure with the rule's id, source and version in the list, material delta and detail", async () => {
    const h = environment();
    const ruled = await submit(h, "192.0.2.1", { ...SWIPE, device_id: "d1" });
    // Not matched by the rule; closed as a routine system kill instead.
    const routine = await submit(h, "192.0.2.2", { ...SWIPE, device_brand: "samsung", device_id: "d2" });
    await Promise.allSettled(h.pending);
    const expected = { closure_source: "rule", closure_rule_id: "default:xiaomi-swipe-up-clean", closure_rule_source: "default",
      closure_rule_version: 1, closure_rule_name: "Xiaomi/Redmi background SwipeUpClean" };
    const none = { closure_source: "system", closure_rule_id: null, closure_rule_source: null, closure_rule_version: null, closure_rule_name: null };

    const list = await (await handleListFeedback(ctx(h.env, { appId: "app" }))).json() as any;
    expect(list.tickets.find((t: any) => t.id === ruled)).toMatchObject({ status: "closed", closure_reason: "not_planned", ...expected });
    expect(list.tickets.find((t: any) => t.id === routine)).toMatchObject({ status: "closed", closure_reason: "not_planned", ...none });
    const delta = await (await handleListFeedbackMaterialDelta(ctx(h.env, { appId: "app" }))).json() as any;
    expect(delta.tickets.find((t: any) => t.id === ruled)).toMatchObject(expected);
    const detail = await (await handleGetFeedback(ctx(h.env, { appId: "app", ticketId: ruled }))).json() as any;
    expect(detail.ticket).toMatchObject(expected);
    expect(JSON.parse(detail.ticket.metadata_json)).toMatchObject({ crash_exit_description: "SwipeUpClean", crash_exit_reason_code: 13 });

    // Reopened by staff: the closure is now theirs, and no rule is reported.
    const reopened = await handleUpdateFeedback(ctx(h.env, { appId: "app", ticketId: ruled }, { status: "open" }));
    expect(reopened.status).toBe(200);
    const after = await (await handleGetFeedback(ctx(h.env, { appId: "app", ticketId: ruled }))).json() as any;
    expect(after.ticket).toMatchObject({ status: "open", closure_source: "manual", closure_rule_id: null });
    // Assignee-only change keeps the source.
    await handleUpdateFeedback(ctx(h.env, { appId: "app", ticketId: routine }, { assignee: "someone" }));
    expect(h.sqlite.prepare("SELECT closure_source FROM feedback_tickets WHERE id = ?").get(routine)).toEqual({ closure_source: "system" });
  });

  it("marks a background system kill closed at intake as system", async () => {
    const h = environment();
    const id = await submit(h, "192.0.2.3", { crash_exit_reason_code: 2, crash_exit_status: 9, crash_exit_reason: "signaled",
      crash_exit_importance: 400, crash_foreground: false, device_brand: "HUAWEI", device_id: "d3" });
    expect(h.sqlite.prepare("SELECT status, closure_source FROM feedback_tickets WHERE id = ?").get(id))
      .toEqual({ status: "closed", closure_source: "system" });
  });

  it("backfills rule only for rule closures nobody changed since, and manual for those staff changed", () => {
    const sqlite = new Database(":memory:");
    migrate(sqlite, (n) => n !== CLOSURE_MIGRATION);
    sqlite.prepare("INSERT INTO apps (id, slug, name, platform, created_at) VALUES ('app', 'a', 'A', 'android', 1)").run();
    const stamp = JSON.stringify({ hands_rule: { id: "r1", name: "Rule", action: "close" } });
    const ticket = (id: string, status: string, reason: string | null, metadata: string, kind = "crash") => sqlite.prepare(
      `INSERT INTO feedback_tickets (id, app_id, kind, status, closure_reason, message, metadata_json, created_at, updated_at)
       VALUES (?, 'app', ?, ?, ?, 'x', ?, 1, 1)`,
    ).run(id, kind, status, reason, metadata);
    const audit = (ticketId: string, payload: Record<string, unknown>) => sqlite.prepare(
      `INSERT INTO audit_logs (id, app_id, action, actor, payload, created_at) VALUES (?, 'app', 'feedback.update', 'staff', ?, 1)`,
    ).run(crypto.randomUUID(), JSON.stringify({ ticket_id: ticketId, ...payload }));
    ticket("ruled", "closed", "not_planned", stamp);
    ticket("assigned", "closed", "not_planned", stamp);
    audit("assigned", { previous_status: "closed", status: "closed", previous_closure_reason: "not_planned", closure_reason: "not_planned",
      previous_assignee: null, assignee: "x" });
    ticket("reopened", "open", null, stamp);
    audit("reopened", { previous_status: "closed", status: "open", previous_closure_reason: "not_planned", closure_reason: null });
    ticket("reclosed", "closed", "not_planned", stamp);
    audit("reclosed", { previous_status: "closed", status: "open", previous_closure_reason: "not_planned", closure_reason: null });
    audit("reclosed", { previous_status: "open", status: "closed", previous_closure_reason: null, closure_reason: "not_planned" });
    ticket("muted", "open", null, JSON.stringify({ hands_rule: { id: "r2", name: "Mute", action: "mute" } }));
    ticket("plain", "closed", "not_planned", "{}");
    ticket("bad-json", "closed", "not_planned", "not json");
    sqlite.exec(readFileSync(`${MIGRATION_DIR}${CLOSURE_MIGRATION}`, "utf8"));
    expect(Object.fromEntries((sqlite.prepare("SELECT id, closure_source FROM feedback_tickets").all() as any[])
      .map((r) => [r.id, r.closure_source]))).toEqual({
      ruled: "rule", assigned: "rule", reopened: "manual", reclosed: "manual", muted: null, plain: null, "bad-json": null,
    });
  });
});
