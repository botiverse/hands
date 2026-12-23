import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { handlePublicFeedbackSubmit } from "../src/routes/feedback";

vi.mock("@cloudflare/containers", () => ({
  getRandom: async () => ({ fetch: async () => Response.json({ stack_text: "" }) }),
}));

const MIGRATION_DIR = fileURLToPath(new URL("../../migrations/sql/", import.meta.url));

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
    VALUES ('app', 'org', 'raft-ios', 'Raft', 'ios', 'client-key', 1)`).run();
  const pending: Promise<unknown>[] = [];
  const env = { DB: d1(sqlite), ENVIRONMENT: "production", DASHBOARD_ORIGIN: "https://dashboard.example", RAFT_CLIENT_ID: "hands-test",
    APK_BUCKET: { put: async () => undefined } } as unknown as Env;
  const executionCtx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException: () => undefined };
  return { sqlite, env, executionCtx, pending };
}

async function submit(h: ReturnType<typeof environment>, metadata: Record<string, unknown>, ip = "192.0.2.1") {
  const form = new FormData();
  form.set("kind", "crash");
  form.set("message", "Crash");
  form.set("metadata", JSON.stringify({ platform: "ios", version_name: "1.43.0", version_code: 14300002,
    device_id: "device-1", ...metadata }));
  const res = await handlePublicFeedbackSubmit({
    env: h.env, executionCtx: h.executionCtx,
    req: { url: "https://hands.test/public/v2/apps/raft-ios/feedback", raw: { cf: { clientIp: ip } },
      param: (n: string) => n === "slug" ? "raft-ios" : undefined,
      header: (n: string) => n === "X-Hands-Client-Key" ? "client-key" : undefined,
      query: () => undefined, formData: async () => form },
    header: () => undefined,
    json: (data: unknown, status = 200) => Response.json(data, { status }),
  } as any);
  expect(res.status).toBe(201);
  return String((await res.json() as { id: string }).id);
}

// What the iOS SDK (<= 0.3.0) uploads for one uncaught NSException: the
// exception, then the SIGABRT of the abort() that ends it, crash_at cut to seconds.
const EXCEPTION = { crash_reason: "uncaught_exception", crash_exception_class: "NSGenericException",
  crash_top_frame: "54  iosApp  0x0000000102d56b34 iosApp + 322356", crash_at: "1798011918536" };
const ABORT = { crash_reason: "signal", crash_exception_class: "SIGABRT", crash_top_frame: "", crash_at: "1798011918000" };

function ticket(h: ReturnType<typeof environment>, id: string) {
  return h.sqlite.prepare(`SELECT status, closure_reason, closure_source, duplicate_of_ticket_id,
    crash_alert_pending_since IS NOT NULL AS alert_pending FROM feedback_tickets WHERE id = ?`).get(id);
}
const OPEN = { status: "open", closure_reason: null, duplicate_of_ticket_id: null };

describe("iOS abort after an uncaught exception", () => {
  it("closes the SIGABRT report that arrives after the exception as its duplicate, without an alert", async () => {
    const h = environment();
    const exception = await submit(h, EXCEPTION);
    const abort = await submit(h, ABORT);
    expect(ticket(h, exception)).toMatchObject(OPEN);
    expect(ticket(h, abort)).toEqual({ status: "closed", closure_reason: "duplicate", closure_source: "system",
      duplicate_of_ticket_id: exception, alert_pending: 0 });
    await Promise.allSettled(h.pending);
  });

  it("closes an open SIGABRT report that arrived first once its exception arrives, and drops its pending alert", async () => {
    const h = environment();
    const abort = await submit(h, ABORT);
    // Its alert is still waiting on symbolication (a real report carries frames for the dSYM lane).
    await Promise.allSettled(h.pending);
    h.sqlite.prepare("UPDATE feedback_tickets SET crash_alert_pending_since = 1 WHERE id = ?").run(abort);
    const exception = await submit(h, EXCEPTION);
    expect(ticket(h, exception)).toMatchObject(OPEN);
    expect(ticket(h, abort)).toEqual({ status: "closed", closure_reason: "duplicate", closure_source: "system",
      duplicate_of_ticket_id: exception, alert_pending: 0 });
    await Promise.allSettled(h.pending);
  });

  it("leaves a SIGABRT someone already triaged alone", async () => {
    const h = environment();
    const abort = await submit(h, ABORT);
    h.sqlite.prepare("UPDATE feedback_tickets SET status = 'in_progress' WHERE id = ?").run(abort);
    await submit(h, EXCEPTION);
    expect(ticket(h, abort)).toMatchObject({ status: "in_progress", duplicate_of_ticket_id: null });
    await Promise.allSettled(h.pending);
  });

  it("keeps crashes that are not the same one apart", async () => {
    const h = environment();
    const exception = await submit(h, EXCEPTION);
    const later = await submit(h, { ...ABORT, crash_at: "1798011930000" });
    const otherDevice = await submit(h, { ...ABORT, device_id: "device-2" });
    const otherBuild = await submit(h, { ...ABORT, version_code: 14300003 });
    const segv = await submit(h, { ...ABORT, crash_exception_class: "SIGSEGV" });
    for (const id of [exception, later, otherDevice, otherBuild, segv]) expect(ticket(h, id)).toMatchObject(OPEN);
    await Promise.allSettled(h.pending);
  });
});
