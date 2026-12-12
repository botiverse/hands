import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { openApiDocument } from "../src/openapi";
import { authMiddleware } from "../src/middleware/auth";
import { requireAppRole } from "../src/lib/permissions";
import { generateDeployToken, hashDeployToken } from "../src/lib/deploy_tokens";
import { handleAgentManifest } from "../src/routes/auth";
import { handlePurgeApp, handleUpdateFeatureFlag } from "../src/routes/apps";
import {
  handleAddFeedbackComment,
  handleListFeedbackMaterialDelta,
  handleListFeedback,
  handleListCrashGroups,
  handleFeedbackStats,
  handleGetFeedback,
  handlePublicFeedbackSubmit,
  handlePublicMinidumpSubmit,
  handleUpdateFeedback,
} from "../src/routes/feedback";
import {
  handleAddReporterComment,
  handleDownloadReporterAttachment,
  handleGetReporterFeedback,
  handleListReporterFeedback,
} from "../src/routes/reporter_feedback";

vi.mock("@cloudflare/containers", () => ({
  getRandom: async () => ({
    fetch: async () => Response.json({ stack_text: "" }),
  }),
}));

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

function environment(includeMaterial = true) {
  const sqlite = new Database(":memory:");
  sqlite.pragma("foreign_keys = ON");
  for (const name of readdirSync(MIGRATION_DIR).sort()) {
    if (name.endsWith(".sql") && (includeMaterial || name !== "0060_feedback_material_delta.sql")) {
      sqlite.exec(readFileSync(`${MIGRATION_DIR}${name}`, "utf8"));
    }
  }
  const DB = d1(sqlite);
  sqlite.prepare(
    `INSERT INTO organizations
     (id, slug, name, external_provider, external_id, created_at)
     VALUES ('org', 'org', 'Org', 'raft', 'server', 1)`,
  ).run();
  sqlite.prepare(
    `INSERT INTO raft_accounts
     (id, provider_subject, server_id, principal_type, display_name, raw_profile,
      created_at, updated_at, last_login_at)
     VALUES ('account', 'account', 'server', 'agent', 'Account', '{}', 1, 1, 1)`,
  ).run();
  sqlite.prepare(
    `INSERT INTO apps (id, org_id, slug, name, platform, client_key, created_at)
     VALUES ('app-a', 'org', 'app-a', 'App A', 'electron', 'client-key', 1),
            ('app-b', 'org', 'app-b', 'App B', 'electron', 'client-key-b', 1)`,
  ).run();
  const objects = new Map<string, Uint8Array>();
  const pending: Promise<unknown>[] = [];
  const env = {
    DB,
    APK_BUCKET: {
      put: async (key: string, value: ArrayBuffer) => objects.set(key, new Uint8Array(value)),
      delete: async (key: string | string[]) => {
        for (const item of Array.isArray(key) ? key : [key]) objects.delete(item);
      },
      list: async () => ({ objects: [], truncated: false }),
      head: async (key: string) => objects.has(key) ? { size: objects.get(key)!.byteLength } : null,
      get: async (key: string) => {
        const value = objects.get(key);
        return value
          ? {
              body: new Response(value).body,
              arrayBuffer: async () => value.buffer,
              text: async () => new TextDecoder().decode(value),
            }
          : null;
      },
    },
    ENVIRONMENT: "production",
    DASHBOARD_ORIGIN: "https://dashboard.example",
    RAFT_CLIENT_ID: "hands-test",
    FEEDBACK_AUDIT_HMAC_KEY: "material-delta-test-audit-key-with-enough-entropy",
    FEEDBACK_AUDIT_KEY_VERSION: "test-v1",
  } as unknown as Env;
  const executionCtx = {
    waitUntil: (promise: Promise<unknown>) => {
      pending.push(promise);
    },
    passThroughOnException: () => undefined,
  } as unknown as ExecutionContext;
  return { sqlite, env, executionCtx, pending };
}

function jsonContext(
  env: Env,
  params: Record<string, string>,
  body: unknown = {},
  queries: Record<string, string> = {},
) {
  const headers = new Headers();
  return {
    env,
    req: {
      url: `https://hands.test/api/apps/${params.appId ?? ""}/feedback`,
      method: "GET",
      param: (name: string) => params[name],
      query: (name: string) => queries[name],
      json: async () => body,
    },
    get: (name: string) => name === "admin_actor" ? "staff:test" : undefined,
    header: (name: string, value: string) => headers.set(name, value),
    json: (data: unknown, status = 200) => Response.json(data, { status, headers }),
  } as any;
}

function material(sqlite: Database.Database, ticketId: string) {
  return (sqlite.prepare(
    "SELECT material_sequence AS sequence FROM feedback_tickets WHERE id = ?",
  ).get(ticketId) as { sequence: number }).sequence;
}

function cursor(value: unknown) {
  return btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

describe("feedback material delta production routes", () => {
  it("advances through every current production writer exactly once", async () => {
    const { sqlite, env, executionCtx, pending } = environment();

    const feedbackForm = new FormData();
    feedbackForm.set("message", "ordinary feedback");
    const feedbackResponse = await handlePublicFeedbackSubmit({
      env,
      executionCtx,
      req: {
        url: "https://hands.test/public/v2/apps/app-a/feedback",
        raw: { cf: { clientIp: "192.0.2.1" } },
        param: (name: string) => name === "slug" ? "app-a" : undefined,
        header: (name: string) => name === "X-Hands-Client-Key" ? "client-key" : undefined,
        query: () => undefined,
        formData: async () => feedbackForm,
      },
      header: () => undefined,
      json: (data: unknown, status = 200) => Response.json(data, { status }),
    } as any);
    expect(feedbackResponse.status).toBe(201);
    const ticketId = String((await feedbackResponse.json() as { id: string }).id);
    expect(material(sqlite, ticketId)).toBe(1);

    const minidumpForm = new FormData();
    minidumpForm.set("version", "1.0.0");
    minidumpForm.append(
      "upload_file_minidump",
      new File([new Uint8Array([1, 2, 3])], "minidump.dmp", { type: "application/x-minidump" }),
    );
    const minidumpResponse = await handlePublicMinidumpSubmit({
      env,
      executionCtx,
      req: {
        raw: { cf: { clientIp: "192.0.2.2" } },
        param: (name: string) => name === "slug" ? "app-a" : undefined,
        header: (name: string) => name === "X-Hands-Client-Key" ? "client-key" : undefined,
        query: () => undefined,
        formData: async () => minidumpForm,
      },
      json: (data: unknown, status = 200) => Response.json(data, { status }),
    } as any);
    expect(minidumpResponse.status).toBe(200);
    const minidumpId = await minidumpResponse.text();
    expect(material(sqlite, minidumpId)).toBe(2);
    await Promise.allSettled(pending);
    expect(material(sqlite, minidumpId)).toBe(2);
    const appBTicket = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    sqlite.prepare(
      `INSERT INTO feedback_tickets
       (id, app_id, kind, status, message, metadata_json, created_at, updated_at)
       VALUES (?, 'app-b', 'feedback', 'open', 'independent', '{}', 1, 1)`,
    ).run(appBTicket);
    expect([material(sqlite, appBTicket), sqlite.prepare(
      "SELECT high_water FROM feedback_material_sequence_state WHERE app_id='app-b'",
    ).get()]).toEqual([1, { high_water: 1 }]);

    const updateContext = (body: unknown) => jsonContext(env, { appId: "app-a", ticketId }, body);
    expect((await handleUpdateFeedback(updateContext({ status: "in_progress", assignee: "owner" }))).status)
      .toBe(200);
    expect(material(sqlite, ticketId)).toBe(3);
    const noop = await handleUpdateFeedback(updateContext({ status: "in_progress", assignee: "owner" }));
    expect(await noop.json()).toMatchObject({ changed: false });
    expect(material(sqlite, ticketId)).toBe(3);

    const concurrent = await Promise.all([
      handleUpdateFeedback(updateContext({ status: "resolved", assignee: "next-owner" })),
      handleUpdateFeedback(updateContext({ status: "resolved", assignee: "next-owner" })),
    ]);
    const concurrentBodies = await Promise.all(concurrent.map((response) => response.json() as Promise<any>));
    expect(concurrentBodies.filter((body) => body.changed)).toHaveLength(1);
    expect(material(sqlite, ticketId)).toBe(4);

    expect((await handleAddFeedbackComment(jsonContext(
      env,
      { appId: "app-a", ticketId },
      { body: "external", internal: false },
    ))).status).toBe(201);
    expect(material(sqlite, ticketId)).toBe(5);
    expect((await handleAddFeedbackComment(jsonContext(
      env,
      { appId: "app-a", ticketId },
      { body: "internal", internal: true },
    ))).status).toBe(201);
    expect(material(sqlite, ticketId)).toBe(6);

    const integrationId = "11111111-1111-4111-8111-111111111111";
    const reporterId = "r".repeat(32);
    const credential = generateDeployToken();
    sqlite.prepare(
      `INSERT INTO app_reporter_integrations (id, app_id, name, created_at, updated_at)
       VALUES (?, 'app-a', 'inbox', 1, 1)`,
    ).run(integrationId);
    sqlite.prepare(
      `INSERT INTO app_deploy_tokens
       (id, app_id, name, token_prefix, token_hash, app_role, scopes_json,
        created_by_actor, created_at, reporter_integration_id)
       VALUES ('reporter-token', 'app-a', 'reporter', ?, ?, NULL,
               '["feedback:read","feedback:comment"]', 'test', 1, ?)`,
    ).run(credential.token_prefix, await hashDeployToken(credential.token), integrationId);
    sqlite.prepare(
      "UPDATE feedback_tickets SET reporter_id = ?, reporter_integration_id = ? WHERE id = ?",
    ).run(reporterId, integrationId, ticketId);
    sqlite.prepare(
      `INSERT INTO webhooks
       (id, org_id, app_id, url, secret, events_json, enabled, created_by, created_at, updated_at)
       VALUES ('reporter-hook', 'org', 'app-a', 'https://example.test/hook', 'secret',
               '["feedback:comment_created"]', 1, 'account', 1, 1)`,
    ).run();
    sqlite.prepare(
      `INSERT INTO app_reporter_webhook_subscriptions
       (app_id, reporter_integration_id, webhook_id, created_at)
       VALUES ('app-a', ?, 'reporter-hook', 1)`,
    ).run(integrationId);
    sqlite.prepare(
      `INSERT INTO app_reporter_routes
       (app_id, reporter_integration_id, reporter_id, route_subject, subject_version, created_at)
       VALUES ('app-a', ?, ?, ?, 'v1', 1)`,
    ).run(integrationId, reporterId, `rfr_v1_${"A".repeat(64)}`);

    const sendBatch = vi.fn(async () => undefined);
    env.WEBHOOK_QUEUE = { sendBatch } as unknown as Queue;
    const reporterContext = (
      input: unknown = {},
      queries: Record<string, string> = {},
      params: Record<string, string> = {},
    ) => {
      const responseHeaders = new Headers();
      return {
        env,
        executionCtx,
        req: {
          param: (name: string) => name === "appId"
            ? "app-a"
            : name === "ticketId"
              ? ticketId
              : params[name],
          header: (name: string) => name.toLowerCase() === "authorization"
            ? `Bearer ${credential.token}`
            : name === "X-Hands-Reporter-Id"
              ? reporterId
              : name.toLowerCase() === "content-type" && input instanceof FormData
                ? "multipart/form-data; boundary=test"
                : undefined,
          query: (name: string) => queries[name],
          json: async () => input instanceof FormData ? {} : input,
          formData: async () => input instanceof FormData ? input : new FormData(),
        },
        header: (name: string, value: string) => responseHeaders.set(name, value),
        json: (data: unknown, status = 200) => Response.json(data, { status, headers: responseHeaders }),
      } as any;
    };
    const reporterInput = {
      body: "reporter follow-up",
      submission_id: "22222222-2222-4222-8222-222222222222",
    };
    const reporterForm = new FormData();
    reporterForm.set("body", reporterInput.body);
    reporterForm.set("submission_id", reporterInput.submission_id);
    const reporterResponse = await handleAddReporterComment(reporterContext(reporterForm));
    expect(reporterResponse.status).toBe(201);
    await Promise.all(pending);
    const deliveryIds = sqlite.prepare(
      "SELECT id FROM webhook_deliveries WHERE event_id IN (SELECT id FROM feedback_events WHERE json_extract(payload_json, '$.payload.comment.id') IN (SELECT id FROM feedback_comments WHERE submission_id = ?)) ORDER BY id",
    ).all(reporterInput.submission_id) as { id: string }[];
    expect(deliveryIds).toHaveLength(1);
    expect(sendBatch).toHaveBeenCalledTimes(1);
    expect(sendBatch).toHaveBeenCalledWith(
      deliveryIds.map(({ id }) => ({ body: { delivery_id: id } })),
    );
    expect(material(sqlite, ticketId)).toBe(7);
    expect(sqlite.prepare(
      "SELECT high_water FROM feedback_material_sequence_state WHERE app_id = 'app-a'",
    ).get()).toEqual({ high_water: 7 });

    const replay = await handleAddReporterComment(reporterContext(reporterForm));
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ idempotent_replay: true });
    expect(material(sqlite, ticketId)).toBe(7);
    const conflict = await handleAddReporterComment(reporterContext({
      ...reporterInput,
      body: "conflicting replay",
    }));
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({
      error: "submission_id already used with a different body",
      code: "submission_payload_mismatch",
    });
    expect(material(sqlite, ticketId)).toBe(7);

    const failedForm = new FormData();
    failedForm.set("body", "failed attachment batch");
    failedForm.set("submission_id", "23232323-2323-4232-8232-232323232323");
    failedForm.append("attachments", new File(["image"], "failure.png", { type: "image/png" }));
    const originalBatch = (env.DB as any).batch.bind(env.DB);
    const rollbackCounts = () => sqlite.prepare(
      `SELECT
         (SELECT COUNT(*) FROM feedback_comments WHERE ticket_id=@ticket) AS comments,
         (SELECT COUNT(*) FROM feedback_attachments WHERE ticket_id=@ticket) AS attachments,
         (SELECT COUNT(*) FROM audit_logs WHERE app_id='app-a') AS audits,
         (SELECT COUNT(*) FROM feedback_events WHERE ticket_id=@ticket) AS events,
         (SELECT COUNT(*) FROM webhook_deliveries) AS deliveries`,
    ).get({ ticket: ticketId });
    const beforeFailedBatch = rollbackCounts();
    (env.DB as any).batch = async (statements: BoundStatement[]) => {
      if (statements.length > 4) {
        // Execute every production statement, including the comment insert and
        // both 0060 allocator writes, then fail at the tail of the SAME D1
        // transaction. A non-atomic adapter mutation makes the assertions
        // below observe the partially committed rows and sequences.
        return originalBatch([
          ...statements,
          env.DB.prepare("INSERT INTO feedback_comments (id) VALUES ('invalid-tail')") as any,
        ]);
      }
      return originalBatch(statements);
    };
    await expect(handleAddReporterComment(reporterContext(failedForm)))
      .rejects.toThrow();
    (env.DB as any).batch = originalBatch;
    expect(material(sqlite, ticketId)).toBe(7);
    expect(sqlite.prepare(
      "SELECT high_water FROM feedback_material_sequence_state WHERE app_id='app-a'",
    ).get()).toEqual({ high_water: 7 });
    expect(sqlite.prepare(
      "SELECT COUNT(*) AS count FROM feedback_comments WHERE submission_id='23232323-2323-4232-8232-232323232323'",
    ).get()).toEqual({ count: 0 });
    expect(rollbackCounts()).toEqual(beforeFailedBatch);
    await Promise.all(pending);
    expect(sendBatch).toHaveBeenCalledTimes(1);
    expect(sqlite.prepare(
      "SELECT COUNT(*) AS count FROM feedback_reporter_r2_cleanup",
    ).get()).toEqual({ count: 0 });

    const materialCursorOnReporterRoute = await handleGetReporterFeedback(reporterContext(
      {},
      { comment_cursor: cursor(["material-v1", "app-a", 7]) },
    ));
    expect(materialCursorOnReporterRoute.status).toBe(400);

    const reporterList = await handleListReporterFeedback(reporterContext());
    expect(reporterList.status).toBe(200);
    const listEvidence = JSON.stringify({
      body: await reporterList.json(),
      headers: [...reporterList.headers],
    });
    expect(listEvidence).not.toMatch(/material_sequence|material-v1/);

    const detailPage1 = await handleGetReporterFeedback(reporterContext({}, { comment_limit: "1" }));
    expect(detailPage1.status).toBe(200);
    const detailPage1Body = await detailPage1.json() as any;
    expect(detailPage1Body.comments).toHaveLength(1);
    expect(detailPage1Body.next_comment_cursor).toBeTypeOf("string");
    expect(JSON.stringify({ body: detailPage1Body, headers: [...detailPage1.headers] }))
      .not.toMatch(/material_sequence|material-v1/);
    expect(material(sqlite, ticketId)).toBe(7);
    expect(sqlite.prepare(
      "SELECT COUNT(*) AS count FROM feedback_reporter_ticket_reads WHERE ticket_id=?",
    ).get(ticketId)).toEqual({ count: 1 });
    const detailPage2 = await handleGetReporterFeedback(reporterContext(
      {},
      { comment_limit: "1", comment_cursor: detailPage1Body.next_comment_cursor },
    ));
    expect(detailPage2.status).toBe(200);
    expect(JSON.stringify({ body: await detailPage2.json(), headers: [...detailPage2.headers] }))
      .not.toMatch(/material_sequence|material-v1/);
    expect(material(sqlite, ticketId)).toBe(7);

    const attachmentId = "24242424-2424-4242-8242-242424242424";
    const attachmentKey = `feedback/app-a/${ticketId}/evidence.png`;
    sqlite.prepare(
      `INSERT INTO feedback_attachments
       (id, ticket_id, r2_key, filename, content_type, size_bytes, origin, visibility, created_at)
       VALUES (?, ?, ?, 'evidence.png', 'image/png', 3, 'submission', 'reporter', 4)`,
    ).run(attachmentId, ticketId, attachmentKey);
    await env.APK_BUCKET.put(attachmentKey, new Uint8Array([1, 2, 3]).buffer);
    const download = await handleDownloadReporterAttachment(reporterContext(
      {},
      {},
      { attachmentId },
    ));
    expect(download.status).toBe(200);
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    expect(JSON.stringify([...download.headers])).not.toMatch(/material_sequence|material-v1/);
    expect(material(sqlite, ticketId)).toBe(7);
    expect(sqlite.prepare(
      `SELECT COUNT(*) AS count FROM feedback_reporter_access_audits
       WHERE ticket_id=? AND attachment_id=? AND endpoint='attachment'`,
    ).get(ticketId, attachmentId)).toEqual({ count: 1 });

    const eventPayloads = sqlite.prepare(
      "SELECT payload_json FROM feedback_events WHERE ticket_id = ?",
    ).all(ticketId);
    expect(JSON.stringify(eventPayloads)).not.toMatch(/material_sequence|material-v1/);
    const deliveryPayloads = sqlite.prepare(
      "SELECT payload_json FROM webhook_deliveries WHERE event_type='feedback:comment_created'",
    ).all();
    expect(deliveryPayloads.length).toBeGreaterThan(0);
    expect(JSON.stringify(deliveryPayloads)).not.toMatch(/material_sequence|material-v1/);
    const reporterSchema = Object.fromEntries(Object.entries(openApiDocument.paths ?? {})
      .filter(([path]) => path.includes("reporter-feedback") && !path.endsWith("/changes")));
    // The new integration-only endpoint has a separate encrypted cursor; all
    // per-reporter endpoints still must not expose the app-wide cursor family.
    expect(JSON.stringify(reporterSchema)).not.toMatch(/material_sequence|material-v1/);
    for (const source of ["reporter_feedback.ts", "reporter_sessions.ts"]) {
      expect(readFileSync(new URL(`../src/routes/${source}`, import.meta.url), "utf8"))
        .not.toMatch(/material_sequence|material-v1/);
    }

    const beforeBatch = (sqlite.prepare(
      "SELECT high_water FROM feedback_material_sequence_state WHERE app_id='app-a'",
    ).get() as { high_water: number }).high_water;
    await (env.DB as any).batch([
      env.DB.prepare(
        `INSERT INTO feedback_comments
         (id, ticket_id, author_actor, author_type, body, internal, created_at)
         VALUES ('batch-one', ?1, 'staff:test', 'staff', 'one', 1, 10)`,
      ).bind(ticketId),
      env.DB.prepare(
        `INSERT INTO feedback_comments
         (id, ticket_id, author_actor, author_type, body, internal, created_at)
         VALUES ('batch-two', ?1, 'staff:test', 'staff', 'two', 1, 10)`,
      ).bind(minidumpId),
    ]);
    expect([material(sqlite, ticketId), material(sqlite, minidumpId)].sort((a, b) => a - b))
      .toEqual([beforeBatch + 1, beforeBatch + 2]);

    const beforeCompetingHandlers = beforeBatch + 2;
    const competingHandlers = await Promise.all([
      handleAddFeedbackComment(jsonContext(
        env,
        { appId: "app-a", ticketId },
        { body: "competing-one", internal: true },
      )),
      handleAddFeedbackComment(jsonContext(
        env,
        { appId: "app-a", ticketId: minidumpId },
        { body: "competing-two", internal: true },
      )),
    ]);
    expect(competingHandlers.map((response) => response.status)).toEqual([201, 201]);
    expect([material(sqlite, ticketId), material(sqlite, minidumpId)].sort((a, b) => a - b))
      .toEqual([beforeCompetingHandlers + 1, beforeCompetingHandlers + 2]);
    expect(sqlite.prepare(
      "SELECT high_water FROM feedback_material_sequence_state WHERE app_id='app-a'",
    ).get()).toEqual({ high_water: beforeCompetingHandlers + 2 });
    expect(sqlite.prepare(
      "SELECT high_water FROM feedback_material_sequence_state WHERE app_id='app-b'",
    ).get()).toEqual({ high_water: 1 });
    expect(material(sqlite, appBTicket)).toBe(1);

    // The reporter list and detail echo which client filed the ticket, from the
    // submission metadata only, as bounded text; nothing else from metadata leaks.
    const reporterTicket = async () => {
      const list = await (await handleListReporterFeedback(reporterContext())).json() as any;
      const detail = await (await handleGetReporterFeedback(reporterContext())).json() as any;
      const item = list.tickets.find((t: any) => t.id === ticketId);
      return { item, detail: detail.ticket ?? detail, raw: JSON.stringify([list, detail]) };
    };
    const unlabeled = await reporterTicket();
    expect([unlabeled.item.client_kind, unlabeled.item.client_version]).toEqual([null, null]);
    sqlite.prepare("UPDATE feedback_tickets SET metadata_json = ? WHERE id = ?").run(JSON.stringify({
      client_kind: "web", client_version: ` Raft Desktop 1.4.0 ${"x".repeat(100)}`, secret_note: "not for reporters",
    }), ticketId);
    const labeled = await reporterTicket();
    for (const view of [labeled.item, labeled.detail]) {
      expect(view.client_kind).toBe("web");
      expect(view.client_version).toBe(`Raft Desktop 1.4.0 ${"x".repeat(100)}`.slice(0, 80));
    }
    expect(labeled.raw).not.toContain("not for reporters");
    sqlite.prepare("UPDATE feedback_tickets SET metadata_json = ? WHERE id = ?")
      .run(JSON.stringify({ client_kind: 7, client_version: { v: 1 } }), ticketId);
    const nonText = await reporterTicket();
    expect([nonText.item.client_kind, nonText.detail.client_version]).toEqual([null, null]);
  });

  it("returns 404 for attachments the requesting reporter may not see", async () => {
    const { sqlite, env, executionCtx } = environment();
    const integrationId = "11111111-1111-4111-8111-111111111111";
    const ownerId = "r".repeat(32);
    const otherReporterId = "s".repeat(32);
    const ownTicketId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const otherTicketId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const visibleId = "c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1";
    const internalId = "c2c2c2c2-c2c2-4c2c-8c2c-c2c2c2c2c2c2";
    const otherTicketAttachmentId = "c3c3c3c3-c3c3-4c3c-8c3c-c3c3c3c3c3c3";
    const credential = generateDeployToken();
    sqlite.prepare(
      `INSERT INTO app_reporter_integrations (id, app_id, name, created_at, updated_at)
       VALUES (?, 'app-a', 'inbox', 1, 1)`,
    ).run(integrationId);
    sqlite.prepare(
      `INSERT INTO app_deploy_tokens
       (id, app_id, name, token_prefix, token_hash, app_role, scopes_json,
        created_by_actor, created_at, reporter_integration_id)
       VALUES ('reporter-token', 'app-a', 'reporter', ?, ?, NULL, '["feedback:read"]', 'test', 1, ?)`,
    ).run(credential.token_prefix, await hashDeployToken(credential.token), integrationId);
    const insertTicket = sqlite.prepare(
      `INSERT INTO feedback_tickets
       (id, app_id, kind, status, message, metadata_json, reporter_id,
        reporter_integration_id, created_at, updated_at)
       VALUES (?, 'app-a', 'feedback', 'open', 'ticket', '{}', ?, ?, 1, 1)`,
    );
    insertTicket.run(ownTicketId, ownerId, integrationId);
    insertTicket.run(otherTicketId, otherReporterId, integrationId);
    const insertAttachment = sqlite.prepare(
      `INSERT INTO feedback_attachments
       (id, ticket_id, r2_key, filename, content_type, size_bytes, origin, visibility, created_at)
       VALUES (?, ?, ?, 'file.txt', 'text/plain', 3, 'submission', ?, 2)`,
    );
    for (const [id, ticketId, visibility] of [
      [visibleId, ownTicketId, "reporter"],
      [internalId, ownTicketId, "internal"],
      [otherTicketAttachmentId, otherTicketId, "reporter"],
    ]) {
      const key = `feedback/app-a/${ticketId}/${id}`;
      insertAttachment.run(id, ticketId, key, visibility);
      await env.APK_BUCKET.put(key, new Uint8Array([1, 2, 3]).buffer);
    }
    const download = (reporterId: string, ticketId: string, attachmentId: string) =>
      handleDownloadReporterAttachment({
        env,
        executionCtx,
        req: {
          param: (name: string) => ({ appId: "app-a", ticketId, attachmentId })[name],
          header: (name: string) => name.toLowerCase() === "authorization"
            ? `Bearer ${credential.token}`
            : name === "X-Hands-Reporter-Id" ? reporterId : undefined,
          query: () => undefined,
        },
        header: () => undefined,
        json: (data: unknown, status = 200) => Response.json(data, { status }),
      } as any);

    // The owner can read its own reporter-visible attachment, so each 404
    // below comes from the ownership or visibility check, not the setup.
    expect((await download(ownerId, ownTicketId, visibleId)).status).toBe(200);
    // Another reporter on the same integration asks for the owner's ticket.
    const otherReporter = await download(otherReporterId, ownTicketId, visibleId);
    expect(otherReporter.status).toBe(404);
    // The owner asks for an internal attachment on its own ticket.
    const internal = await download(ownerId, ownTicketId, internalId);
    expect(internal.status).toBe(404);
    // The owner names its own ticket but another reporter's attachment id.
    const crossTicket = await download(ownerId, ownTicketId, otherTicketAttachmentId);
    expect(crossTicket.status).toBe(404);
    // All three are indistinguishable from a missing ticket.
    const missing = await download(ownerId, ownTicketId, "c4c4c4c4-c4c4-4c4c-8c4c-c4c4c4c4c4c4");
    const missingBody = await missing.json();
    for (const response of [otherReporter, internal, crossTicket]) {
      expect(await response.json()).toEqual(missingBody);
    }
  });

  it("pages snapshot deltas without omission and rejects every foreign cursor family", async () => {
    const { sqlite, env } = environment(false);
    const insert = sqlite.prepare(
      `INSERT INTO feedback_tickets
       (id, app_id, kind, status, message, metadata_json, created_at, updated_at)
       VALUES (?, 'app-a', 'feedback', 'open', ?, '{}', ?, ?)`,
    );
    for (const [index, id] of [
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    ].entries()) insert.run(id, `ticket-${index}`, index + 1, index + 1);
    sqlite.exec(readFileSync(`${MIGRATION_DIR}0060_feedback_material_delta.sql`, "utf8"));

    const firstResponse = await handleListFeedbackMaterialDelta(jsonContext(
      env,
      { appId: "app-a" },
      {},
      { limit: "2" },
    ));
    const first = await firstResponse.json() as any;
    expect(first.tickets.map((ticket: any) => ticket.id)).toEqual([
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    ]);
    expect(first.has_more).toBe(true);
    expect(JSON.stringify(first)).not.toContain("material_sequence");
    expect(JSON.parse(atob(first.next_cursor))).toEqual(["material-v1", "app-a", 2]);

    sqlite.prepare(
      "UPDATE feedback_tickets SET status = 'resolved' WHERE id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'",
    ).run();
    const second = await (await handleListFeedbackMaterialDelta(jsonContext(
      env,
      { appId: "app-a" },
      {},
      { limit: "2", cursor: first.next_cursor },
    ))).json() as any;
    expect(second.tickets.map((ticket: any) => ticket.id)).toEqual([
      "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    ]);
    expect(second.has_more).toBe(false);

    const empty = await (await handleListFeedbackMaterialDelta(jsonContext(
      env,
      { appId: "app-a" },
      {},
      { cursor: second.next_cursor },
    ))).json() as any;
    expect(empty).toMatchObject({ tickets: [], next_cursor: second.next_cursor, has_more: false });

    for (const invalid of [
      cursor(["sequence-v1", 0, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"]),
      cursor(["sequence-v2", "app-a", 0]),
      cursor([0, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"]),
      cursor(["material-v1", "app-a", -1]),
      cursor(["material-v1", "app-a", 1.5]),
      cursor(["material-v1", "app-a", Number.MAX_SAFE_INTEGER + 1]),
      cursor(["material-v1", "app-a", 0, "extra"]),
      "",
      "not-base64",
    ]) {
      const invalidResponse = await handleListFeedbackMaterialDelta(jsonContext(
        env,
        { appId: "app-a" },
        {},
        { cursor: invalid },
      ));
      expect(invalidResponse.status).toBe(400);
      expect(JSON.stringify({ body: await invalidResponse.json(), headers: [...invalidResponse.headers] }))
        .not.toMatch(/material_sequence|material-v1/);
    }

    let crossAppQueries = 0;
    const failFastEnv = {
      ...env,
      DB: {
        prepare: () => {
          crossAppQueries += 1;
          throw new Error("cross-app cursor reached DB");
        },
      },
    } as unknown as Env;
    expect((await handleListFeedbackMaterialDelta(jsonContext(
      failFastEnv,
      { appId: "app-a" },
      {},
      { cursor: cursor(["material-v1", "app-b", 0]) },
    ))).status).toBe(400);
    expect(crossAppQueries).toBe(0);
  });

  it("wires the literal admin route and rejects a feedback:read reporter token", async () => {
    const { sqlite, env } = environment();
    const integrationId = "33333333-3333-4333-8333-333333333333";
    sqlite.prepare(
      `INSERT INTO app_reporter_integrations (id, app_id, name, created_at, updated_at)
       VALUES (?, 'app-a', 'inbox', 1, 1)`,
    ).run(integrationId);
    const reporter = generateDeployToken();
    const viewer = generateDeployToken();
    const insertToken = sqlite.prepare(
      `INSERT INTO app_deploy_tokens
       (id, app_id, name, token_prefix, token_hash, app_role, scopes_json,
        created_by_actor, created_at, reporter_integration_id)
       VALUES (?, 'app-a', ?, ?, ?, ?, ?, 'test', 1, ?)`,
    );
    insertToken.run(
      "reporter", "reporter", reporter.token_prefix, await hashDeployToken(reporter.token),
      null, '["feedback:read"]', integrationId,
    );
    insertToken.run(
      "viewer", "viewer", viewer.token_prefix, await hashDeployToken(viewer.token),
      "viewer", null, null,
    );

    const path = "https://hands.test/api/apps/app-a/feedback/material-delta";
    const mini = new Hono<any>();
    mini.use("*", authMiddleware);
    mini.get(
      "/api/apps/:appId/feedback/material-delta",
      requireAppRole("viewer"),
      handleListFeedbackMaterialDelta,
    );
    const reporterResponse = await mini.request(
      path,
      { headers: { authorization: `Bearer ${reporter.token}` } },
      env,
    );
    expect(reporterResponse.status).toBe(403);
    expect(await reporterResponse.json()).toMatchObject({
      error: "insufficient_app_role",
      required_role: "viewer",
      current_role: null,
    });
    expect((await mini.request(
      path,
      { headers: { authorization: `Bearer ${viewer.token}` } },
      env,
    )).status).toBe(200);

    // Ordering is the property: `/feedback/material-delta` must be registered
    // before `/feedback/:ticketId`, or the literal path is captured as a ticket
    // id. Matched on the route paths alone — an earlier version pinned the whole
    // registration line including its middleware, so changing the guard made
    // `indexOf` return -1 and the ordering assertion passed vacuously on a
    // missing string rather than failing loudly.
    const indexSource = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
    const materialRoute = indexSource.indexOf('"/api/apps/:appId/feedback/material-delta"');
    const ticketRoute = indexSource.indexOf('"/api/apps/:appId/feedback/:ticketId"');
    expect(materialRoute).toBeGreaterThan(-1);
    expect(ticketRoute).toBeGreaterThan(-1);
    expect(ticketRoute).toBeGreaterThan(materialRoute);
  });

  it("keeps the production app-purge entrypoint compatible with 0059 comments and 0060 guards", async () => {
    const { sqlite, env } = environment();
    const integrationId = "44444444-4444-4444-8444-444444444444";
    const ticketId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    sqlite.prepare(
      `INSERT INTO app_reporter_integrations (id, app_id, name, created_at, updated_at)
       VALUES (?, 'app-a', 'inbox', 1, 1)`,
    ).run(integrationId);
    sqlite.prepare(
      `INSERT INTO feedback_tickets
       (id, app_id, kind, status, message, metadata_json, reporter_id,
        reporter_integration_id, created_at, updated_at)
       VALUES (?, 'app-a', 'feedback', 'open', 'ticket', '{}', ?, ?, 1, 1)`,
    ).run(ticketId, "r".repeat(32), integrationId);
    sqlite.prepare(
      `INSERT INTO feedback_comments
       (id, ticket_id, author_actor, author_type, body, internal, created_at)
       VALUES ('visible', ?, 'staff:test', 'staff', 'visible', 0, 2),
              ('internal', ?, 'staff:test', 'staff', 'internal', 1, 3)`,
    ).run(ticketId, ticketId);
    expect(sqlite.prepare(
      "SELECT id, reporter_sequence FROM feedback_comments ORDER BY id DESC",
    ).all()).toEqual([
      { id: "visible", reporter_sequence: 1 },
      { id: "internal", reporter_sequence: null },
    ]);
    sqlite.prepare("UPDATE apps SET archived = 1 WHERE id = 'app-a'").run();

    const response = await handlePurgeApp(jsonContext(
      env,
      { appId: "app-a" },
      { confirm_slug: "app-a" },
    ));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, purged_app_id: "app-a" });
    expect(sqlite.prepare(
      `SELECT
         (SELECT COUNT(*) FROM apps WHERE id='app-a') AS apps,
         (SELECT COUNT(*) FROM feedback_tickets WHERE app_id='app-a') AS tickets,
         (SELECT COUNT(*) FROM feedback_comments WHERE ticket_id=?) AS comments,
         (SELECT COUNT(*) FROM app_reporter_integrations WHERE app_id='app-a') AS integrations,
         (SELECT COUNT(*) FROM feedback_material_sequence_state WHERE app_id='app-a') AS state`,
    ).get(ticketId)).toEqual({ apps: 0, tickets: 0, comments: 0, integrations: 0, state: 0 });
  });

  it("separates configured and external bundle IDs without losing unknown or cursor entries", async () => {
    const { sqlite, env } = environment();
    sqlite.prepare("UPDATE apps SET platform = 'ios' WHERE id = 'app-a'").run();
    sqlite.prepare(`INSERT INTO channels (id, app_id, slug, name, bundle_id, created_at)
      VALUES ('main', 'app-a', 'main', 'Main', 'build.raft.app', 1),
             ('preview', 'app-a', 'preview', 'Preview', 'raft-ios.preview', 1)`).run();
    sqlite.prepare(`INSERT INTO feature_flags (id, app_id, key, default_enabled, updated_at)
      VALUES ('origin-flag', 'app-a', 'feedback_build_origin_filter', 1, 1)`).run();
    const insert = sqlite.prepare(`INSERT INTO feedback_tickets
      (id, app_id, kind, status, message, metadata_json, signature, created_at, updated_at)
      VALUES (?, 'app-a', 'crash', 'open', ?, ?, 'same-group', ?, ?)`);
    const now = Date.now();
    const samples = [
      ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", JSON.stringify({ bundle_id: "BUILD.RAFT.APP" }), "configured"],
      ["bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", JSON.stringify({ bundle_id: "raft-ios.preview" }), "configured"],
      ["cccccccc-cccc-4ccc-8ccc-cccccccccccc", JSON.stringify({ bundle_id: "dev.vgent.raft.app" }), "external"],
      ["dddddddd-dddd-4ddd-8ddd-dddddddddddd", JSON.stringify({ source: "testflight" }), "unknown"],
      ["eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", "{", "unknown"],
      ["ffffffff-ffff-4fff-8fff-ffffffffffff", JSON.stringify({ bundle_id: { id: "bad" } }), "unknown"],
      ["11111111-1111-4111-8111-111111111111", JSON.stringify({ bundle_id: "bad/value" }), "unknown"],
      ["22222222-2222-4222-8222-222222222222", JSON.stringify({ bundle_id: " build.raft.app " }), "unknown"],
      ["33333333-3333-4333-8333-333333333333", JSON.stringify({ bundle_id: "..." }), "unknown"],
    ] as const;
    for (const [index, [id, metadata]] of samples.entries()) insert.run(id, "crash", metadata, now + index, now + index);

    const read = async (scope?: string) => (await (await handleListFeedback(jsonContext(
      env, { appId: "app-a" }, {}, scope ? { build_scope: scope } : {},
    ))).json() as any).tickets;
    const normal = await read();
    expect(normal.map((t: any) => t.id)).not.toContain(samples[2][0]);
    expect(normal).toHaveLength(8);
    expect(normal.find((t: any) => t.id === samples[0][0]).build_origin).toBe("configured");
    expect(normal.find((t: any) => t.id === samples[3][0]).build_origin).toBe("unknown");
    expect((await read("external")).map((t: any) => t.id)).toEqual([samples[2][0]]);
    expect(await read("all")).toHaveLength(9);
    expect((await handleListFeedback(jsonContext(env, { appId: "app-a" }, {}, { build_scope: "bad" }))).status).toBe(400);
    const detail = await (await handleGetFeedback(jsonContext(env, { appId: "app-a", ticketId: samples[2][0] }))).json() as any;
    expect(detail.ticket.build_origin).toBe("external");

    const normalGroups = await (await handleListCrashGroups(jsonContext(env, { appId: "app-a" }))).json() as any;
    const externalGroups = await (await handleListCrashGroups(jsonContext(env, { appId: "app-a" }, {}, { build_scope: "external" }))).json() as any;
    expect(normalGroups.groups[0].count).toBe(8);
    expect(externalGroups.groups[0].count).toBe(1);
    const normalStats = await (await handleFeedbackStats(jsonContext(env, { appId: "app-a" }))).json() as any;
    const externalStats = await (await handleFeedbackStats(jsonContext(env, { appId: "app-a" }, {}, { build_scope: "external" }))).json() as any;
    expect(normalStats.daily.reduce((n: number, row: any) => n + row.n, 0)).toBe(8);
    expect(externalStats.daily.reduce((n: number, row: any) => n + row.n, 0)).toBe(1);

    const seen: Array<{ id: string; build_origin: string }> = [];
    let next: string | undefined;
    let checkpoint = "";
    do {
      const page = await (await handleListFeedbackMaterialDelta(jsonContext(env, { appId: "app-a" }, {},
        { limit: "2", ...(next ? { cursor: next } : {}) }))).json() as any;
      seen.push(...page.tickets.map((t: any) => ({ id: t.id, build_origin: t.build_origin })));
      checkpoint = page.next_cursor;
      next = page.has_more ? page.next_cursor : undefined;
    } while (next);
    expect(seen).toEqual(samples.map(([id, , build_origin]) => ({ id, build_origin })));
    // Config changes affect the list dynamically without changing or deleting tickets.
    sqlite.prepare("INSERT INTO channels (id, app_id, slug, name, bundle_id, created_at) VALUES ('fork', 'app-a', 'fork', 'Fork', 'dev.vgent.raft.app', 2)").run();
    expect(await read("external")).toHaveLength(0);
    expect(await read()).toHaveLength(9);
    const afterConfigChange = await (await handleListFeedbackMaterialDelta(jsonContext(env, { appId: "app-a" }, {}, { cursor: checkpoint }))).json() as any;
    expect(afterConfigChange.tickets).toEqual([]);
    sqlite.prepare("UPDATE feature_flags SET default_enabled = 0 WHERE id = 'origin-flag'").run();
    expect((await read()).every((t: any) => t.build_origin === null)).toBe(true);
  });

  it("keeps external submissions but emits ordinary webhook cards only for configured or unknown origins", async () => {
    const { sqlite, env, executionCtx, pending } = environment();
    sqlite.prepare("UPDATE apps SET platform = 'ios' WHERE id = 'app-a'").run();
    sqlite.prepare("INSERT INTO channels (id, app_id, slug, name, bundle_id, created_at) VALUES ('main', 'app-a', 'main', 'Main', 'build.raft.app', 1)").run();
    sqlite.prepare("INSERT INTO feature_flags (id, app_id, key, default_enabled, updated_at) VALUES ('origin-flag', 'app-a', 'feedback_build_origin_filter', 1, 1)").run();
    sqlite.prepare(`INSERT INTO webhooks (id, org_id, app_id, url, secret, events_json, enabled, created_by, created_at, updated_at)
      VALUES ('hook', 'org', 'app-a', 'https://example.test/hook', 'key', '["feedback:new"]', 1, 'account', 1, 1)`).run();
    const send = async (bundleId?: string) => {
      const form = new FormData();
      form.set("message", "feedback");
      form.set("metadata", JSON.stringify(bundleId === undefined ? {} : { bundle_id: bundleId }));
      return handlePublicFeedbackSubmit({
        env, executionCtx,
        req: { url: "https://hands.test/public/v2/apps/app-a/feedback", raw: { cf: { clientIp: "192.0.2.1" } },
          param: (name: string) => name === "slug" ? "app-a" : undefined,
          header: (name: string) => name === "X-Hands-Client-Key" ? "client-key" : undefined,
          query: () => undefined, formData: async () => form },
        header: () => undefined, json: (data: unknown, status = 200) => Response.json(data, { status }),
      } as any);
    };
    for (const id of ["dev.vgent.raft.app", "build.raft.app", undefined]) expect((await send(id)).status).toBe(201);
    await Promise.allSettled(pending);
    expect((sqlite.prepare("SELECT count(*) AS n FROM feedback_tickets WHERE app_id='app-a'").get() as any).n).toBe(3);
    expect((sqlite.prepare("SELECT count(*) AS n FROM webhook_deliveries WHERE event_type='feedback:new'").get() as any).n).toBe(2);
  });

  it("requires an iOS app and a usable configured bundle before enabling separation", async () => {
    const { sqlite, env } = environment();
    const context = () => jsonContext(env, { appId: "app-a", key: "feedback_build_origin_filter" }, { default_enabled: true });
    expect((await handleUpdateFeatureFlag(jsonContext(env, { appId: "app-a", key: "feedback_build_origin_filter" }, { default_enabled: 1 }))).status).toBe(400);
    expect((await handleUpdateFeatureFlag(context())).status).toBe(400);
    sqlite.prepare("UPDATE apps SET platform='ios' WHERE id='app-a'").run();
    expect((await handleUpdateFeatureFlag(context())).status).toBe(400);
    sqlite.prepare("INSERT INTO channels (id, app_id, slug, name, bundle_id, created_at) VALUES ('main', 'app-a', 'main', 'Main', 'bad/value', 1)").run();
    expect((await handleUpdateFeatureFlag(context())).status).toBe(400);
    sqlite.prepare("UPDATE channels SET bundle_id='...' WHERE id='main'").run();
    expect((await handleUpdateFeatureFlag(context())).status).toBe(400);
    sqlite.prepare("UPDATE channels SET bundle_id='build.raft.app' WHERE id='main'").run();
    expect((await handleUpdateFeatureFlag(context())).status).toBe(200);
    expect(sqlite.prepare("SELECT default_enabled FROM feature_flags WHERE app_id='app-a' AND key='feedback_build_origin_filter'").get())
      .toEqual({ default_enabled: 1 });
  });

  it("keeps minidumps but suppresses ordinary notifications for an external bundle", async () => {
    const { sqlite, env, executionCtx, pending } = environment();
    sqlite.prepare("UPDATE apps SET platform='ios' WHERE id='app-a'").run();
    sqlite.prepare("INSERT INTO channels (id, app_id, slug, name, bundle_id, created_at) VALUES ('main', 'app-a', 'main', 'Main', 'build.raft.app', 1)").run();
    sqlite.prepare("INSERT INTO feature_flags (id, app_id, key, default_enabled, updated_at) VALUES ('origin-flag', 'app-a', 'feedback_build_origin_filter', 1, 1)").run();
    sqlite.prepare(`INSERT INTO webhooks (id, org_id, app_id, url, secret, events_json, enabled, created_by, created_at, updated_at)
      VALUES ('hook', 'org', 'app-a', 'https://example.test/hook', 'key', '["feedback:new"]', 1, 'account', 1, 1)`).run();
    for (const bundleId of ["dev.vgent.raft.app", "build.raft.app"]) {
      const form = new FormData();
      form.set("bundle_id", bundleId);
      form.set("upload_file_minidump", new File(["dump"], "dump.dmp"));
      const response = await handlePublicMinidumpSubmit({
        env, executionCtx,
        req: { raw: { cf: { clientIp: "192.0.2.1" } },
          param: (name: string) => name === "slug" ? "app-a" : undefined,
          header: (name: string) => name === "X-Hands-Client-Key" ? "client-key" : undefined,
          query: () => undefined, formData: async () => form },
        json: (data: unknown, status = 200) => Response.json(data, { status }),
      } as any);
      expect(response.status).toBe(200);
    }
    await Promise.allSettled(pending);
    expect(sqlite.prepare("SELECT count(*) AS n FROM feedback_tickets WHERE app_id='app-a'").get()).toEqual({ n: 2 });
    expect(sqlite.prepare("SELECT count(*) AS n FROM feedback_attachments").get()).toEqual({ n: 2 });
    expect(sqlite.prepare("SELECT count(*) AS n FROM webhook_deliveries WHERE event_type='feedback:new'").get()).toEqual({ n: 1 });
  });

  it("retains dedicated reporter delivery and idempotency while suppressing external ordinary cards", async () => {
    const { sqlite, env, executionCtx, pending } = environment();
    sqlite.prepare("UPDATE apps SET platform='ios' WHERE id='app-a'").run();
    sqlite.prepare("INSERT INTO channels (id, app_id, slug, name, bundle_id, created_at) VALUES ('main', 'app-a', 'main', 'Main', 'build.raft.app', 1)").run();
    sqlite.prepare("INSERT INTO feature_flags (id, app_id, key, default_enabled, updated_at) VALUES ('origin-flag', 'app-a', 'feedback_build_origin_filter', 1, 1)").run();
    const integrationId = "11111111-1111-4111-8111-111111111111";
    const reporterId = "r".repeat(32);
    const credential = generateDeployToken();
    sqlite.prepare("INSERT INTO app_reporter_integrations (id, app_id, name, created_at, updated_at) VALUES (?, 'app-a', 'inbox', 1, 1)").run(integrationId);
    sqlite.prepare(`INSERT INTO app_deploy_tokens
      (id, app_id, name, token_prefix, token_hash, app_role, scopes_json, created_by_actor, created_at, reporter_integration_id)
      VALUES ('reporter-token', 'app-a', 'reporter', ?, ?, NULL, '["feedback:write"]', 'test', 1, ?)`)
      .run(credential.token_prefix, await hashDeployToken(credential.token), integrationId);
    sqlite.prepare(`INSERT INTO app_reporter_routes (app_id, reporter_integration_id, reporter_id, route_subject, subject_version, created_at)
      VALUES ('app-a', ?, ?, ?, 'v1', 1)`).run(integrationId, reporterId, `rfr_v1_${"A".repeat(64)}`);
    sqlite.prepare(`INSERT INTO webhooks (id, org_id, app_id, url, secret, events_json, enabled, created_by, created_at, updated_at)
      VALUES ('ordinary', 'org', 'app-a', 'https://example.test/ordinary', 'key', '[]', 1, 'account', 1, 1),
             ('dedicated', 'org', 'app-a', 'https://example.test/dedicated', 'key', '[]', 1, 'account', 1, 1)`).run();
    sqlite.prepare("INSERT INTO app_reporter_webhook_subscriptions (app_id, reporter_integration_id, webhook_id, created_at) VALUES ('app-a', ?, 'dedicated', 1)").run(integrationId);
    env.WEBHOOK_QUEUE = { sendBatch: async () => undefined } as unknown as Queue;

    const form = new FormData();
    form.set("message", "external feedback");
    form.set("metadata", JSON.stringify({ bundle_id: "dev.vgent.raft.app" }));
    form.set("submission_id", "22222222-2222-4222-8222-222222222222");
    const submit = () => handlePublicFeedbackSubmit({
      env, executionCtx,
      req: { url: "https://hands.test/public/v2/apps/app-a/feedback", raw: { cf: { clientIp: "192.0.2.1" } },
        param: (name: string) => name === "slug" ? "app-a" : undefined,
        header: (name: string) => ({ "x-hands-client-key": "client-key", "x-hands-reporter-id": reporterId,
          authorization: `Bearer ${credential.token}` } as Record<string, string>)[name.toLowerCase()],
        query: () => undefined, formData: async () => form },
      header: () => undefined, json: (data: unknown, status = 200) => Response.json(data, { status }),
    } as any);
    const first = await submit();
    expect(first.status).toBe(201);
    const ticketId = (await first.json() as { id: string }).id;
    expect((await submit()).status).toBe(200);
    const replied = await handleAddFeedbackComment(jsonContext(env, { appId: "app-a", ticketId }, { body: "reply" }));
    expect(replied.status).toBe(201);
    expect(((await replied.json()) as { reporter_event: string }).reporter_event).toBe("queued");
    // An archived reporter integration: the reply is stored, nobody is notified, and the answer says so.
    sqlite.prepare("UPDATE app_reporter_integrations SET archived_at = 1").run();
    const unheard = await handleAddFeedbackComment(jsonContext(env, { appId: "app-a", ticketId }, { body: "unheard" }));
    expect(((await unheard.json()) as { reporter_event: string }).reporter_event).toBe("reporter_inactive");
    sqlite.prepare("UPDATE app_reporter_integrations SET archived_at = NULL").run();
    expect((await handleUpdateFeedback(jsonContext(env, { appId: "app-a", ticketId }, { status: "resolved" }))).status).toBe(200);
    await Promise.allSettled(pending);
    expect(sqlite.prepare("SELECT event_type, webhook_id FROM webhook_deliveries ORDER BY event_type").all()).toEqual([
      { event_type: "feedback:comment_created", webhook_id: "dedicated" },
      { event_type: "feedback:new", webhook_id: "dedicated" },
      { event_type: "feedback:status_changed", webhook_id: "dedicated" },
    ]);
    // The status event says who changed it, in the comment author's shape.
    const statusEvent = JSON.parse(sqlite.prepare("SELECT payload_json FROM webhook_deliveries WHERE event_type='feedback:status_changed'").pluck().get() as string);
    expect(statusEvent.payload.changed_by).toEqual({ type: "staff", actor: expect.any(String) });
    expect(sqlite.prepare("SELECT count(*) AS n FROM feedback_tickets WHERE submission_id='22222222-2222-4222-8222-222222222222'").get()).toEqual({ n: 1 });
    // New channel configuration reclassifies subsequent events as ordinary.
    sqlite.prepare("INSERT INTO channels (id, app_id, slug, name, bundle_id, created_at) VALUES ('fork', 'app-a', 'fork', 'Fork', 'dev.vgent.raft.app', 1)").run();
    expect((await handleAddFeedbackComment(jsonContext(env, { appId: "app-a", ticketId }, { body: "second reply" }))).status).toBe(201);
    expect(sqlite.prepare("SELECT count(*) AS n FROM webhook_deliveries WHERE event_type='feedback:comment_created' AND webhook_id='ordinary'").get()).toEqual({ n: 1 });
  });

  it("publishes the admin route in OpenAPI without adding another manifest action", async () => {
    expect(openApiDocument.paths?.["/api/apps/{appId}/feedback/material-delta"]?.get).toBeDefined();
    const response = await handleAgentManifest({
      env: { RAFT_CLIENT_ID: "hands-test" },
      req: { url: "https://hands.test/.well-known/raft-agent-manifest.json" },
      header: () => undefined,
      json: (data: unknown, status = 200) => Response.json(data, { status }),
    } as any);
    const manifest = await response.json() as any;
    expect(manifest.actions.find((action: any) => action.name === "list-feedback-material-delta")).toBeUndefined();
  });
});
