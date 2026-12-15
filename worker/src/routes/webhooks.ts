/**
 * /api/orgs/:orgId/webhooks + /api/orgs/:orgId/webhooks/:webhookId + delivery
 *
 * Implements P2.5.8 webhook dispatch per docs/publish-architecture.md §5
 * + docs/publish-tasks.md P2.5.8.
 *
 * Scope: webhooks are org-wide (events from any app in the org, managed by
 * org admins under /api/orgs/:orgId/webhooks) OR per-app (events only from
 * that app, also manageable by app admins under /api/apps/:appId/webhooks).
 *
 * Events emitted (from worker/src/routes/webhook_events.ts):
 *   release:new           - release activated (created active or published)
 *   release:draft_created - draft release created (QA/integration trigger)
 *   release:superseded - release marked superseded by a new one
 *   release:rolled_back - explicit rollback or fallback restored by cancel
 *   release:channel_emptied - cancel left no active release in the channel
 *   release:cancelled   - release cancelled
 *   build:succeeded     - build parsing succeeded
 *   build:failed        - build parsing failed
 *
 * Delivery: a Cloudflare Queue message triggers the first attempt right after
 * the event is recorded; the Worker Cron Trigger (every 5 min) retries and
 * picks up anything the queue missed. Deliveries to one webhook are sent one
 * at a time in the order they were created (drainWebhookInOrder), so a
 * subscriber never sees an older event arrive after a newer one, except that
 * a delivery waiting to be retried does not hold back newer ones.
 */

import type { Context } from "hono";
import { currentActorInfo } from "../middleware/auth";
import type { AdminContext } from "../lib/permissions";

export const WEBHOOK_EVENT_TYPES = [
  "testflight:upload_processing", "testflight:internal_distribution_ready", "testflight:crash_submission_created",
  "app_store:version_state_changed", "testflight:external_state_changed", "app_store:build_upload_state_changed",
  "feedback:new", "feedback:comment_created", "feedback:status_changed",
  "crash:new_group", "crash:new_in_version", "crash:spike", "error:new_group", "error:spike",
  "appgallery:invitation_state_changed",
  "appgallery:package_state_changed",
  "google_play:submission_succeeded", "google_play:submission_failed", "google_play:release_state_changed",
  "google_play:access_failed", "google_play:access_restored",
  "release:new", "release:draft_created", "release:superseded", "release:rolled_back", "release:channel_emptied", "release:cancelled",
  "release:published",
  "build:succeeded", "build:failed",
] as const;
type WebhookEventType = typeof WEBHOOK_EVENT_TYPES[number];

interface WebhookRow {
  id: string;
  org_id: string;
  app_id: string | null;
  url: string;
  secret: string;
  events_json: string;
  enabled: number;
  created_by: string | null;
  created_at: number;
  updated_at: number;
  archived_at: number | null;
}

const INTERNAL_RAFT_WEBHOOK_MARKER = "/api/internal/raft-notifications/";

async function isInternalRaftWebhook(
  db: D1Database,
  webhookId: string,
  scopeColumn: "org_id" | "app_id",
  scopeId: string,
): Promise<boolean> {
  const row = await db.prepare(
    `SELECT 1 AS internal FROM webhooks
     WHERE id = ?1 AND ${scopeColumn} = ?2
       AND url LIKE ?3
     LIMIT 1`,
  ).bind(webhookId, scopeId, `%${INTERNAL_RAFT_WEBHOOK_MARKER}%`).first<{ internal: number }>();
  return row?.internal === 1;
}

// ============================================================================
// Org webhook CRUD
// ============================================================================

export async function handleListWebhooks(c: AdminContext) {
  const orgId = c.req.param("orgId") ?? "";
  const { results: rows } = await c.env.DB.prepare(
    `SELECT id, org_id, app_id, url, events_json, enabled, created_at, updated_at, archived_at
     FROM webhooks
     WHERE org_id = ?1 AND archived_at IS NULL
       AND url NOT LIKE '%/api/internal/raft-notifications/%'
     ORDER BY created_at DESC`,
  ).bind(orgId).all<Omit<WebhookRow, "secret">>();
  return c.json({
    webhooks: rows.map((w: Omit<WebhookRow, "secret">) => ({
      ...w,
      secret: undefined, // strip
      secret_set: true,
    })),
  });
}

export async function handleCreateWebhook(c: AdminContext) {
  const orgId = c.req.param("orgId") ?? "";
  const body = (await c.req.json().catch(() => ({}))) as {
    url?: string;
    secret?: string;
    events?: WebhookEventType[];
    app_id?: string | null;
  };
  if (!body.url) return c.json({ error: "url required" }, 400);
  if (!body.secret) return c.json({ error: "secret required" }, 400);
  try {
    new URL(body.url);
  } catch {
    return c.json({ error: "url must be a valid URL" }, 400);
  }
  const appId = body.app_id ?? null;
  if (appId !== null) {
    if (typeof appId !== "string" || appId.length === 0) {
      return c.json({ error: "app_id must be a non-empty string or null" }, 400);
    }
    // An org webhook may only narrow to an app this org owns, the same bar the
    // app-webhook route applies. A foreign app's events are routed to its own
    // org, so such a row would never fire here, and it would survive that
    // app's transfer pointing at an app the org does not hold.
    const owned = await c.env.DB.prepare(
      "SELECT 1 AS ok FROM apps WHERE id = ?1 AND org_id = ?2 AND archived = 0",
    ).bind(appId, orgId).first<{ ok: number }>();
    if (!owned) return c.json({ error: "app not found" }, 404);
  }
  const events = Array.isArray(body.events) ? body.events : [];
  const id = crypto.randomUUID();
  const now = Date.now();
  const actor = currentActorInfo(c);
  await c.env.DB.prepare(
    `INSERT INTO webhooks
     (id, org_id, app_id, url, secret, events_json, enabled, created_by, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, ?7, ?8, ?9)`,
  ).bind(
    id,
    orgId,
    appId,
    body.url,
    body.secret,
    JSON.stringify(events),
    actor.id,
    now,
    now,
  ).run();
  return c.json({
    id,
    url: body.url,
    events,
    secret_set: true,
    created_at: now,
  }, 201);
}

export async function handleDeleteWebhook(c: AdminContext) {
  const orgId = c.req.param("orgId") ?? "";
  const webhookId = c.req.param("webhookId") ?? "";
  if (await isInternalRaftWebhook(c.env.DB, webhookId, "org_id", orgId)) {
    return c.json({ error: "webhook not found" }, 404);
  }
  // Soft-delete (set archived_at) so the scheduled reaper can identify and
  // terminalize pending deliveries without attempting the retired endpoint.
  await c.env.DB.prepare(
    `UPDATE webhooks SET archived_at = ?1 WHERE id = ?2 AND org_id = ?3`,
  ).bind(Date.now(), webhookId, orgId).run();
  return c.json({ ok: true });
}

export async function handleUpdateWebhook(c: AdminContext) {
  const orgId = c.req.param("orgId") ?? "";
  const webhookId = c.req.param("webhookId") ?? "";
  if (await isInternalRaftWebhook(c.env.DB, webhookId, "org_id", orgId)) {
    return c.json({ error: "webhook not found" }, 404);
  }
  const body = (await c.req.json().catch(() => ({}))) as {
    url?: string;
    events?: WebhookEventType[];
    enabled?: boolean;
  };
  const updates: string[] = [];
  const binds: (string | number)[] = [];
  if (body.url !== undefined) {
    try {
      new URL(body.url);
    } catch {
      return c.json({ error: "url must be a valid URL" }, 400);
    }
    updates.push("url = ?");
    binds.push(body.url);
  }
  if (body.events !== undefined) {
    updates.push("events_json = ?");
    binds.push(JSON.stringify(body.events));
  }
  if (body.enabled !== undefined) {
    updates.push("enabled = ?");
    binds.push(body.enabled ? 1 : 0);
  }
  if (updates.length === 0) return c.json({ error: "nothing to update" }, 400);
  updates.push("updated_at = ?");
  binds.push(Date.now());
  binds.push(webhookId, orgId);
  await c.env.DB.prepare(
    `UPDATE webhooks SET ${updates.join(", ")} WHERE id = ? AND org_id = ?`,
  ).bind(...binds).run();
  return c.json({ ok: true });
}

// ============================================================================
// Secret rotation and test deliveries (org and app scope)
// ============================================================================

/** 32 random bytes as hex, prefixed so a leaked value is recognisable. */
function generateWebhookSecret(): string {
  const data = new Uint8Array(32);
  crypto.getRandomValues(data);
  return `whsec_${Array.from(data, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

type WebhookScope = { column: "org_id" | "app_id"; id: string };

async function findLiveWebhook(db: D1Database, webhookId: string, scope: WebhookScope) {
  return db.prepare(
    `SELECT id, org_id, app_id, url, enabled FROM webhooks
     WHERE id = ?1 AND ${scope.column} = ?2 AND archived_at IS NULL
     LIMIT 1`,
  ).bind(webhookId, scope.id).first<{ id: string; org_id: string; app_id: string | null; url: string; enabled: number }>();
}

/**
 * Replace the webhook's secret with a new one Hands generates and return it
 * once. Every delivery from now on, including retries still pending, is
 * signed with it; the old secret stops working at once.
 */
async function rotateWebhookSecret(c: AdminContext, scope: WebhookScope) {
  const webhookId = c.req.param("webhookId") ?? "";
  if (await isInternalRaftWebhook(c.env.DB, webhookId, scope.column, scope.id)) {
    return c.json({ error: "webhook not found" }, 404);
  }
  const secret = generateWebhookSecret();
  const result = await c.env.DB.prepare(
    `UPDATE webhooks SET secret = ?1, updated_at = ?2
     WHERE id = ?3 AND ${scope.column} = ?4 AND archived_at IS NULL`,
  ).bind(secret, Date.now(), webhookId, scope.id).run();
  if (!result.meta.changes) return c.json({ error: "webhook not found" }, 404);
  return c.json({ id: webhookId, secret, secret_set: true });
}

/**
 * Send one signed `ping` to the webhook now and report what its endpoint
 * answered. It is recorded with the webhook's deliveries, is attempted once
 * (no retries) and goes to a paused webhook too, so the endpoint can be
 * checked before deliveries are switched on.
 */
async function sendTestDelivery(c: AdminContext, scope: WebhookScope) {
  const webhookId = c.req.param("webhookId") ?? "";
  if (await isInternalRaftWebhook(c.env.DB, webhookId, scope.column, scope.id)) {
    return c.json({ error: "webhook not found" }, 404);
  }
  const webhook = await findLiveWebhook(c.env.DB, webhookId, scope);
  if (!webhook) return c.json({ error: "webhook not found" }, 404);
  const now = Date.now();
  const id = crypto.randomUUID();
  const actor = currentActorInfo(c);
  const payload = JSON.stringify({
    event: "ping",
    delivered_at: now,
    org_id: webhook.org_id,
    app_id: webhook.app_id,
    payload: { webhook_id: webhook.id, sent_by: actor.display_name, message: "Test delivery from Hands" },
  });
  await c.env.DB.prepare(
    `INSERT INTO webhook_deliveries
     (id, webhook_id, event_type, payload_json, status,
      attempts, max_attempts, last_attempt_at, next_attempt_at,
      created_at, updated_at, claimed_until)
     VALUES (?1, ?2, 'ping', ?3, 'pending', 0, 1, NULL, NULL, ?4, ?4, ?5)`,
  ).bind(id, webhook.id, payload, now, now + DELIVERY_CLAIM_MS).run();
  await attemptTestDelivery(c.env, id);
  const delivery = await c.env.DB.prepare(
    `SELECT id, webhook_id, event_type, status, attempts, max_attempts,
            last_attempt_at, next_attempt_at, last_response_status,
            last_response_body, last_error, created_at, completed_at
     FROM webhook_deliveries WHERE id = ?1`,
  ).bind(id).first();
  return c.json({ delivery });
}

/** One attempt that ignores the pause switch; the regular path would refuse a paused webhook. */
async function attemptTestDelivery(env: Pick<Env, "DB">, deliveryId: string) {
  const d = await env.DB.prepare(
    `SELECT d.id, d.payload_json, w.url, w.secret
     FROM webhook_deliveries d JOIN webhooks w ON w.id = d.webhook_id
     WHERE d.id = ?1`,
  ).bind(deliveryId).first<{ id: string; payload_json: string; url: string; secret: string }>();
  if (!d) return;
  const result = await postOnce(d.url, d.secret, d.payload_json, d.id, null, (input, init) => fetch(input, init), DELIVERY_ATTEMPT_TIMEOUT_MS);
  const now = Date.now();
  await env.DB.prepare(
    `UPDATE webhook_deliveries
     SET status = ?1, attempts = 1, last_attempt_at = ?2, next_attempt_at = NULL,
         last_response_status = ?3, last_response_body = ?4, last_error = ?5,
         completed_at = ?2, updated_at = ?2, claimed_until = NULL
     WHERE id = ?6 AND status = 'pending'`,
  ).bind(
    result.ok ? "succeeded" : "failed",
    now,
    result.status,
    result.body ?? null,
    result.ok ? null : (result.errorCode ?? "webhook_http_error"),
    d.id,
  ).run();
}

export const handleRotateWebhookSecret = (c: AdminContext) =>
  rotateWebhookSecret(c, { column: "org_id", id: c.req.param("orgId") ?? "" });
export const handleTestWebhook = (c: AdminContext) =>
  sendTestDelivery(c, { column: "org_id", id: c.req.param("orgId") ?? "" });
export const handleRotateAppWebhookSecret = (c: AdminContext) =>
  rotateWebhookSecret(c, { column: "app_id", id: c.req.param("appId") ?? "" });
export const handleTestAppWebhook = (c: AdminContext) =>
  sendTestDelivery(c, { column: "app_id", id: c.req.param("appId") ?? "" });

// ============================================================================
// Deliveries (read-only history for UI)
// ============================================================================

export async function handleListDeliveries(c: AdminContext) {
  const orgId = c.req.param("orgId") ?? "";
  const webhookId = c.req.param("webhookId") ?? "";
  if (await isInternalRaftWebhook(c.env.DB, webhookId, "org_id", orgId)) {
    return c.json({ error: "webhook not found" }, 404);
  }
  const { results: deliveries } = await c.env.DB.prepare(
    `SELECT id, webhook_id, event_type, status, attempts, max_attempts,
            last_attempt_at, next_attempt_at, last_response_status,
            last_response_body, last_error, created_at, completed_at
     FROM webhook_deliveries
     WHERE webhook_id = ?1
       AND webhook_id IN (SELECT id FROM webhooks WHERE org_id = ?2)
     ORDER BY created_at DESC
     LIMIT 100`,
  ).bind(webhookId, orgId).all<{
    id: string;
    webhook_id: string;
    event_type: string;
    status: string;
    attempts: number;
    max_attempts: number;
    last_attempt_at: number | null;
    next_attempt_at: number | null;
    last_response_status: number | null;
    last_response_body: string | null;
    last_error: string | null;
    created_at: number;
    completed_at: number | null;
  }>();
  return c.json({ deliveries });
}

// ============================================================================
// App-scoped webhook CRUD (/api/apps/:appId/webhooks, app admin)
//
// Lets an app admin manage webhooks for their own app without org-admin
// rights. Every statement is confined to `app_id = :appId` (and the app's
// org); the body can never widen scope — `app_id` in the body is ignored,
// and org-wide webhooks (app_id NULL) are neither listed nor mutable here.
// ============================================================================

const WEBHOOK_EVENTS: ReadonlySet<string> = new Set([...WEBHOOK_EVENT_TYPES, "*"]);

function parseAppWebhookEvents(value: unknown): { events: string[] } | { error: string } {
  if (value === undefined) return { events: [] };
  if (!Array.isArray(value) || !value.every((e) => typeof e === "string")) {
    return { error: "events must be an array of event names" };
  }
  const unknown = value.filter((e) => !WEBHOOK_EVENTS.has(e));
  if (unknown.length > 0) return { error: `unknown events: ${unknown.join(", ")}` };
  return { events: [...new Set(value as string[])] };
}

function isHttpUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

export async function handleListAppWebhooks(c: AdminContext) {
  const appId = c.req.param("appId") ?? "";
  const { results: rows } = await c.env.DB.prepare(
    `SELECT w.id, w.org_id, w.app_id, w.url, w.events_json, w.enabled,
            w.created_at, w.updated_at
     FROM webhooks w
     JOIN apps a ON a.id = w.app_id AND a.org_id = w.org_id
     WHERE w.app_id = ?1 AND w.archived_at IS NULL
       AND w.url NOT LIKE '%/api/internal/raft-notifications/%'
     ORDER BY w.created_at DESC`,
  ).bind(appId).all<Omit<WebhookRow, "secret" | "archived_at">>();
  return c.json({ webhooks: rows.map((w) => ({ ...w, secret_set: true })) });
}

export async function handleCreateAppWebhook(c: AdminContext) {
  const appId = c.req.param("appId") ?? "";
  const body = (await c.req.json().catch(() => ({}))) as {
    url?: unknown;
    secret?: unknown;
    events?: unknown;
  };
  if (!body.url) return c.json({ error: "url required" }, 400);
  if (!isHttpUrl(body.url)) return c.json({ error: "url must be a valid http(s) URL" }, 400);
  if (typeof body.secret !== "string" || body.secret.length === 0) {
    return c.json({ error: "secret required" }, 400);
  }
  const parsed = parseAppWebhookEvents(body.events);
  if ("error" in parsed) return c.json({ error: parsed.error }, 400);
  const app = await c.env.DB.prepare(
    "SELECT org_id FROM apps WHERE id = ?1 AND archived = 0",
  ).bind(appId).first<{ org_id: string | null }>();
  if (!app?.org_id) return c.json({ error: "app not found" }, 404);
  const id = crypto.randomUUID();
  const now = Date.now();
  const actor = currentActorInfo(c);
  await c.env.DB.prepare(
    `INSERT INTO webhooks
     (id, org_id, app_id, url, secret, events_json, enabled, created_by, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, ?7, ?8, ?8)`,
  ).bind(id, app.org_id, appId, body.url, body.secret, JSON.stringify(parsed.events), actor.id, now).run();
  return c.json({
    id,
    app_id: appId,
    url: body.url,
    events: parsed.events,
    enabled: true,
    secret_set: true,
    created_at: now,
  }, 201);
}

export async function handleUpdateAppWebhook(c: AdminContext) {
  const appId = c.req.param("appId") ?? "";
  const webhookId = c.req.param("webhookId") ?? "";
  if (await isInternalRaftWebhook(c.env.DB, webhookId, "app_id", appId)) {
    return c.json({ error: "webhook not found" }, 404);
  }
  const body = (await c.req.json().catch(() => ({}))) as {
    url?: unknown;
    events?: unknown;
    enabled?: unknown;
    secret?: unknown;
  };
  const updates: string[] = [];
  const binds: (string | number)[] = [];
  if (body.url !== undefined) {
    if (!isHttpUrl(body.url)) return c.json({ error: "url must be a valid http(s) URL" }, 400);
    updates.push("url = ?");
    binds.push(body.url);
  }
  if (body.events !== undefined) {
    const parsed = parseAppWebhookEvents(body.events);
    if ("error" in parsed) return c.json({ error: parsed.error }, 400);
    updates.push("events_json = ?");
    binds.push(JSON.stringify(parsed.events));
  }
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== "boolean") return c.json({ error: "enabled must be a boolean" }, 400);
    updates.push("enabled = ?");
    binds.push(body.enabled ? 1 : 0);
  }
  if (body.secret !== undefined) {
    if (typeof body.secret !== "string" || body.secret.length === 0) {
      return c.json({ error: "secret must be a non-empty string" }, 400);
    }
    updates.push("secret = ?");
    binds.push(body.secret);
  }
  if (updates.length === 0) return c.json({ error: "nothing to update" }, 400);
  updates.push("updated_at = ?");
  binds.push(Date.now());
  binds.push(webhookId, appId);
  const result = await c.env.DB.prepare(
    `UPDATE webhooks SET ${updates.join(", ")}
     WHERE id = ? AND app_id = ? AND archived_at IS NULL`,
  ).bind(...binds).run();
  if (result.meta.changes === 0) return c.json({ error: "webhook not found" }, 404);
  return c.json({ ok: true });
}

export async function handleDeleteAppWebhook(c: AdminContext) {
  const appId = c.req.param("appId") ?? "";
  const webhookId = c.req.param("webhookId") ?? "";
  if (await isInternalRaftWebhook(c.env.DB, webhookId, "app_id", appId)) {
    return c.json({ error: "webhook not found" }, 404);
  }
  // Soft-delete, same as the org route, so the reaper terminalizes pending
  // deliveries instead of posting to a retired endpoint.
  const result = await c.env.DB.prepare(
    `UPDATE webhooks SET archived_at = ?1
     WHERE id = ?2 AND app_id = ?3 AND archived_at IS NULL`,
  ).bind(Date.now(), webhookId, appId).run();
  if (result.meta.changes === 0) return c.json({ error: "webhook not found" }, 404);
  return c.json({ ok: true });
}

export async function handleListAppWebhookDeliveries(c: AdminContext) {
  const appId = c.req.param("appId") ?? "";
  const webhookId = c.req.param("webhookId") ?? "";
  if (await isInternalRaftWebhook(c.env.DB, webhookId, "app_id", appId)) {
    return c.json({ error: "webhook not found" }, 404);
  }
  const owned = await c.env.DB.prepare(
    "SELECT 1 AS ok FROM webhooks WHERE id = ?1 AND app_id = ?2",
  ).bind(webhookId, appId).first<{ ok: number }>();
  if (!owned) return c.json({ error: "webhook not found" }, 404);
  const { results: deliveries } = await c.env.DB.prepare(
    `SELECT id, webhook_id, event_type, status, attempts, max_attempts,
            last_attempt_at, next_attempt_at, last_response_status,
            last_response_body, last_error, created_at, completed_at
     FROM webhook_deliveries
     WHERE webhook_id = ?1
     ORDER BY created_at DESC
     LIMIT 100`,
  ).bind(webhookId).all();
  return c.json({ deliveries });
}

// ============================================================================
// Event emission (called from release / build endpoints)
// ============================================================================

/**
 * The org whose webhooks receive an app's events: the org that owns the app.
 * Never the caller's selected org (`c.get("org_id")`) -- a cross-org actor
 * would otherwise leak the event into their own org's org-wide webhooks and
 * starve the owning org, and a deploy token, which carries no org, would emit
 * nothing at all.
 */
export async function appOwningOrgId(db: D1Database, appId: string): Promise<string | null> {
  // Callers run this after their mutation has committed; emission is
  // best-effort there, so a failed lookup must not turn into a 500.
  try {
    const row = await db.prepare("SELECT org_id FROM apps WHERE id = ?1")
      .bind(appId)
      .first<{ org_id: string | null }>();
    return row?.org_id ?? null;
  } catch (err) {
    console.warn("[webhooks] app org lookup failed; event not emitted", err);
    return null;
  }
}

export async function emitWebhookEvent(
  env: EnqueueDeliveriesEnv,
  payload: {
    orgId: string;
    appId: string | null;
    event: WebhookEventType;
    body: Record<string, unknown>;
    /** Optional stable id for this occurrence. Emitted to consumers as
     *  `event_id` and stored in `external_event_id`, whose unique index makes a
     *  replayed emit a no-op instead of a second delivery. Events that can be
     *  recomputed from state (a release staying active) need this; events
     *  derived from an immutable upstream record do not. */
    eventId?: string;
  },
): Promise<void> {
  const db = env.DB;
  // Find all enabled, non-archived webhooks in this org that subscribe to
  // this event (org-wide OR per-app matching appId).
  const { results: subs } = await db
    .prepare(
      `SELECT id, url, secret, events_json
       FROM webhooks
       WHERE org_id = ?1
         AND enabled = 1
         AND archived_at IS NULL
         AND (
           app_id IS NULL
           OR app_id = ?2
         )`,
    )
    .bind(payload.orgId, payload.appId ?? null)
    .all<{ id: string; url: string; secret: string; events_json: string }>();

  if (subs.length === 0) return;

  const matchesEvent = (
    eventsJson: string,
    event: WebhookEventType,
  ): boolean => {
    try {
      const events = JSON.parse(eventsJson) as string[];
      return events.length === 0 || events.includes(event) || events.includes("*");
    } catch {
      return false;
    }
  };

  const filtered = subs.filter((s) => matchesEvent(s.events_json, payload.event));
  if (filtered.length === 0) return;

  const now = Date.now();
  const body = JSON.stringify({
    event: payload.event,
    ...(payload.eventId ? { event_id: payload.eventId } : {}),
    delivered_at: now,
    org_id: payload.orgId,
    app_id: payload.appId,
    payload: payload.body,
  });

  // Batch insert pending deliveries.
  const deliveryIds = filtered.map(() => crypto.randomUUID());
  const stmts = filtered.map((s, i) =>
    db
      .prepare(
        `INSERT INTO webhook_deliveries
         (id, webhook_id, event_type, payload_json, status,
          attempts, max_attempts, last_attempt_at, next_attempt_at,
          created_at, updated_at, external_event_id)
         VALUES (?1, ?2, ?3, ?4, 'pending', 0, 3, NULL, ?5, ?6, ?7, ?8)
         ON CONFLICT(webhook_id, external_event_id) WHERE external_event_id IS NOT NULL DO NOTHING`,
      )
      .bind(deliveryIds[i], s.id, payload.event, body, now, now, now, payload.eventId ?? null),
  );
  await db.batch(stmts);

  // Real-time first attempt: hand the new delivery ids to the queue so a
  // consumer POSTs immediately. The cron reaper stays as the backoff /
  // safety-net lane — enqueue failure here must never fail the event.
  try {
    await enqueueDeliveries(env, deliveryIds);
  } catch {
    // Swallowed: a queue outage only delays the first attempt to the cron.
  }
}

// ============================================================================
// Delivery worker (called from Worker Cron Trigger every 5 min)
// ============================================================================

const BACKOFF_SCHEDULE_MS = [5 * 60_000, 30 * 60_000, 2 * 60 * 60_000]; // 5m, 30m, 2h

const DELIVERY_ATTEMPT_TIMEOUT_MS = 10_000;
const DELIVERY_REAPER_CONCURRENCY = 5;
const DELIVERY_REAPER_BATCH_SIZE = 50;
const DELIVERY_RESPONSE_BODY_LIMIT_BYTES = 500;

interface ReapDeliveriesOptions {
  now?: number;
  scheduledTime?: number | null;
  fetchImpl?: typeof fetch;
  deliveryTimeoutMs?: number;
  concurrency?: number;
}

export interface ReapDeliveriesSummary {
  scheduledTime: number | null;
  selected: number;
  succeeded: number;
  retried: number;
  terminalized: number;
  durationMs: number;
  errorCodes: Record<string, number>;
}

// ============================================================================
// Real-time first attempt (Cloudflare Queue)
// ============================================================================
// webhook_deliveries stays the single source of truth: the queue only carries
// the delivery_id and acts as the *first-attempt* trigger. Retry/backoff and
// terminalization still run through the same D1 state machine used by the cron
// reaper, which remains as the safety net for any delivery whose queue message
// is lost or whose handler throws before the attempt is recorded.

interface EnqueueDeliveriesEnv {
  DB: D1Database;
  // `| undefined` (not just `?`) so `Env` and Partial<Pick<Env,...>> callers
  // assign cleanly under exactOptionalPropertyTypes.
  WEBHOOK_QUEUE?: Queue<unknown> | undefined;
}

/**
 * Hand newly-created pending deliveries to the queue for an immediate first
 * attempt. Non-blocking for correctness — a failure here just means the cron
 * reaper delivers on its next tick.
 */
export async function enqueueDeliveries(
  env: EnqueueDeliveriesEnv,
  deliveryIds: string[],
): Promise<number> {
  if (deliveryIds.length === 0 || !env.WEBHOOK_QUEUE) return 0;
  // Cloudflare Queue sendBatch caps at 100 messages per call.
  const CHUNK = 100;
  let sent = 0;
  for (let i = 0; i < deliveryIds.length; i += CHUNK) {
    const chunk = deliveryIds.slice(i, i + CHUNK);
    await env.WEBHOOK_QUEUE.sendBatch(
      chunk.map((id) => ({ body: { delivery_id: id } })),
    );
    sent += chunk.length;
  }
  return sent;
}

/**
 * After a producer batch commits, sweep the due pending deliveries created at
 * or after `createdAt` (pass the `now` the producer stamped on its rows) and
 * hand them to the queue for an immediate first attempt. This covers
 * emitWebhookEvent's per-sub insert AND the dedicated INSERT...SELECT paths
 * uniformly. A row queued twice is sent once: the consumer claims a row before
 * sending it and skips rows that are no longer pending.
 */
export async function enqueueDueDeliveries(
  env: EnqueueDeliveriesEnv,
  createdAt: number,
): Promise<number> {
  if (!env.WEBHOOK_QUEUE) return 0;
  const { results } = await env.DB.prepare(
    `SELECT id FROM webhook_deliveries
     WHERE status = 'pending'
       AND created_at >= ?1
       AND (next_attempt_at IS NULL OR next_attempt_at <= ?2)
     ORDER BY created_at ASC, id ASC
     LIMIT 100`,
  )
    .bind(createdAt, Date.now())
    .all<{ id: string }>();
  return enqueueDeliveries(env, results.map((r) => r.id));
}

/** How far back `enqueueRecentDeliveries` looks for rows its caller just wrote. */
const RECENT_DELIVERY_WINDOW_MS = 5 * 60_000;

/**
 * `enqueueDueDeliveries` for producers that cannot pass the exact `now` they
 * stamped (it was taken inside a helper): queues every due pending delivery
 * created in the last few minutes. Older rows are left to the cron reaper.
 */
export function enqueueRecentDeliveries(env: EnqueueDeliveriesEnv): Promise<number> {
  return enqueueDueDeliveries(env, Date.now() - RECENT_DELIVERY_WINDOW_MS);
}

/**
 * Request-scoped trigger for `enqueueDueDeliveries`: fire-and-forget via
 * `executionCtx.waitUntil` so the response isn't held, with a catch-all so an
 * enqueue outage only delays the first attempt to the cron tick. Falls back to
 * a plain (still awaited-by-nobody) call when executionCtx is absent (tests).
 */
export function triggerDeliveryNow(
  c: { executionCtx?: { waitUntil(p: Promise<unknown>): void } },
  env: EnqueueDeliveriesEnv,
  createdAt: number,
): void {
  const job = enqueueDueDeliveries(env, createdAt).catch(() => {
    // Enqueue failure only delays the first attempt to the cron tick.
  });
  try {
    c.executionCtx?.waitUntil(job);
  } catch {
    void job;
  }
}

/** How long a worker owns a delivery it is sending. Longer than one attempt
 * (DELIVERY_ATTEMPT_TIMEOUT_MS) plus its D1 writes; if the worker dies, the
 * delivery becomes sendable again after this. */
const DELIVERY_CLAIM_MS = 60_000;
/** Most deliveries one queue message sends while draining its webhook. The
 * consumer handles a batch's messages one after another, so this also bounds
 * how long one webhook's backlog delays the next message. */
const QUEUE_DRAIN_LIMIT = 10;
/** A failed delivery with at most this many attempts holds back newer
 * deliveries of its webhook until its retry (the first retry comes after
 * 5 minutes). After that newer deliveries go ahead, so one undeliverable event
 * cannot stall a webhook for the whole retry schedule. */
const ORDER_HOLD_MAX_ATTEMPTS = 1;
/** When a queue message finds its delivery held back, check again after this. */
const QUEUE_DEFERRED_RETRY_SECONDS = 30;

const DUE_DELIVERY_COLUMNS = `d.id, d.webhook_id,
            COALESCE(d.external_event_id, d.event_id, d.feedback_submission_event_id) AS event_id,
            d.attempts, d.max_attempts, d.payload_json, d.signing_secret,
            w.id AS resolved_webhook_id, w.url AS webhook_url,
            w.secret AS webhook_secret, w.enabled AS webhook_enabled,
            w.archived_at AS webhook_archived_at`;

/**
 * Send the due pending deliveries of one webhook one at a time, oldest first
 * (created_at, then id), so the subscriber receives events in the order they
 * happened. Every worker that touches a webhook (queue consumer, cron reaper)
 * goes through here:
 *  - The oldest due delivery is claimed (claimed_until) before it is sent. If
 *    another worker holds it, this one stops: that worker re-reads the oldest
 *    delivery after each send and so goes on to the newer ones itself.
 *  - A delivery whose first attempt failed holds back newer deliveries until
 *    its retry (ORDER_HOLD_MAX_ATTEMPTS): a passing receiver error must not
 *    let a newer event overtake it. A delivery that failed more often no
 *    longer holds them back.
 *  - A test ping (sendTestDelivery) is claimed while it is being sent and is
 *    skipped rather than waited for.
 *  - A thrown error leaves the claim in place until it expires, which also
 *    keeps newer deliveries of the webhook from overtaking it.
 * `take` is asked before each send and stops the drain when it returns false.
 */
async function drainWebhookInOrder(
  env: Pick<Env, "DB">,
  webhookId: string,
  clock: () => number,
  take: () => boolean,
  options: { fetchImpl?: typeof fetch; deliveryTimeoutMs?: number },
  summary: ReapDeliveriesSummary,
  recordError: (code: string) => void,
): Promise<void> {
  while (true) {
    // Read the clock per delivery: a run can outlast one claim.
    const now = clock();
    const d = await env.DB.prepare(
      `SELECT ${DUE_DELIVERY_COLUMNS}, d.claimed_until, d.next_attempt_at
       FROM webhook_deliveries d
       LEFT JOIN webhooks w ON w.id = d.webhook_id
       WHERE d.webhook_id = ?1 AND d.status = 'pending'
         AND (d.next_attempt_at IS NULL OR d.next_attempt_at <= ?2 OR d.attempts <= ?3)
         AND NOT (d.event_type = 'ping' AND COALESCE(d.claimed_until, 0) > ?2)
       ORDER BY d.created_at ASC, d.id ASC
       LIMIT 1`,
    )
      .bind(webhookId, now, ORDER_HOLD_MAX_ATTEMPTS)
      .first<DueDelivery & { claimed_until: number | null; next_attempt_at: number | null }>();
    if (!d) break;
    // Waiting for its retry: newer deliveries wait with it.
    if (d.next_attempt_at !== null && d.next_attempt_at > now) break;
    if (d.claimed_until !== null && d.claimed_until > now) break;
    if (!take()) break;
    // Re-check what was read: another worker may have sent and failed this
    // row since, leaving it unclaimed but waiting for its retry.
    const claim = await env.DB.prepare(
      `UPDATE webhook_deliveries SET claimed_until = ?2
       WHERE id = ?1 AND status = 'pending' AND attempts = ?4
         AND (next_attempt_at IS NULL OR next_attempt_at <= ?3)
         AND (claimed_until IS NULL OR claimed_until <= ?3)`,
    ).bind(d.id, now + DELIVERY_CLAIM_MS, now, d.attempts).run();
    if (claim.meta.changes !== 1) break;
    summary.selected++;
    await processDeliveryRow(env, d, now, options, summary, recordError);
  }
}

/**
 * Queue consumer fast path for one delivery id: drains the delivery's webhook
 * in order (drainWebhookInOrder), so older pending deliveries of the same
 * webhook go out first and this one may be sent by a worker already draining
 * the webhook. Returns a short outcome tag for the consumer's summary;
 * unknown/terminal ids are no-ops (already delivered).
 */
export async function processDeliveryById(
  env: EnqueueDeliveriesEnv,
  deliveryId: string,
  options: { fetchImpl?: typeof fetch; deliveryTimeoutMs?: number } = {},
): Promise<string> {
  const target = await env.DB.prepare(
    `SELECT webhook_id, status FROM webhook_deliveries WHERE id = ?1`,
  )
    .bind(deliveryId)
    .first<{ webhook_id: string; status: string }>();
  if (!target) return "missing";
  // Already delivered/terminalized (e.g. a duplicate queue message or the cron
  // beat the consumer): the D1 row is authoritative — do not attempt again.
  if (target.status !== "pending") return "already_terminal";
  const summary: ReapDeliveriesSummary = {
    scheduledTime: null,
    selected: 0,
    succeeded: 0,
    retried: 0,
    terminalized: 0,
    durationMs: 0,
    errorCodes: {},
  };
  const recordError = (code: string) => {
    summary.errorCodes[code] = (summary.errorCodes[code] ?? 0) + 1;
  };
  let remaining = QUEUE_DRAIN_LIMIT;
  await drainWebhookInOrder(env, target.webhook_id, Date.now, () => remaining-- > 0, options, summary, recordError);
  const after = await env.DB.prepare(
    `SELECT status, attempts FROM webhook_deliveries WHERE id = ?1`,
  )
    .bind(deliveryId)
    .first<{ status: string; attempts: number }>();
  if (!after) return "missing";
  if (after.status === "succeeded") return "succeeded";
  if (after.status !== "pending") return "terminalized";
  // Still pending: it failed and waits for a retry, or another worker owns
  // the webhook's drain right now and will send it.
  return after.attempts > 0 ? "retried" : "deferred";
}

/** Shared single-delivery attempt used by both the cron reaper and the queue
 * consumer. Performs the full pending→{succeeded|failed|pending(retry)}
 * transition against webhook_deliveries. */
async function processDeliveryRow(
  env: Pick<Env, "DB">,
  d: DueDelivery,
  now: number,
  options: { fetchImpl?: typeof fetch; deliveryTimeoutMs?: number },
  summary: ReapDeliveriesSummary,
  recordError: (code: string) => void,
): Promise<void> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const deliveryTimeoutMs = options.deliveryTimeoutMs ?? DELIVERY_ATTEMPT_TIMEOUT_MS;
  const unavailableCode = !d.resolved_webhook_id
    ? "webhook_missing"
    : d.webhook_archived_at !== null
      ? "webhook_archived"
      : d.webhook_enabled !== 1
        ? "webhook_disabled"
        : null;
  if (unavailableCode) {
    await env.DB.prepare(
      `UPDATE webhook_deliveries
       SET status = 'failed', next_attempt_at = NULL, last_error = ?1,
           completed_at = ?2, updated_at = ?2, claimed_until = NULL
       WHERE id = ?3 AND status = 'pending'`,
    ).bind(unavailableCode, now, d.id).run();
    summary.terminalized++;
    recordError(unavailableCode);
    return;
  }

  const result = await postOnce(
    d.webhook_url!,
    d.signing_secret ?? d.webhook_secret!,
    d.payload_json,
    d.id,
    d.event_id,
    fetchImpl,
    deliveryTimeoutMs,
  );
  const nextAttempts = d.attempts + 1;
  if (result.ok) {
    await env.DB.prepare(
      `UPDATE webhook_deliveries
       SET status = 'succeeded', attempts = ?1, last_attempt_at = ?2,
           next_attempt_at = NULL, last_response_status = ?3,
           last_response_body = ?4, last_error = NULL,
           completed_at = ?2, updated_at = ?2, claimed_until = NULL
       WHERE id = ?5 AND status = 'pending'`,
    ).bind(nextAttempts, now, result.status, result.body ?? null, d.id).run();
    summary.succeeded++;
    return;
  }

  const errorCode = result.errorCode ?? "webhook_http_error";
  recordError(errorCode);
  if (nextAttempts >= d.max_attempts) {
    await env.DB.prepare(
      `UPDATE webhook_deliveries
       SET status = 'failed', attempts = ?1, last_attempt_at = ?2,
           next_attempt_at = NULL, last_response_status = ?3,
           last_response_body = ?4, last_error = ?5,
           completed_at = ?2, updated_at = ?2, claimed_until = NULL
       WHERE id = ?6 AND status = 'pending'`,
    ).bind(
      nextAttempts,
      now,
      result.status,
      result.body ?? null,
      errorCode,
      d.id,
    ).run();
    summary.terminalized++;
    return;
  }

  const backoff =
    BACKOFF_SCHEDULE_MS[d.attempts] ??
    BACKOFF_SCHEDULE_MS[BACKOFF_SCHEDULE_MS.length - 1] ??
    60_000;
  await env.DB.prepare(
    `UPDATE webhook_deliveries
     SET attempts = ?1, last_attempt_at = ?2, next_attempt_at = ?3,
         last_response_status = ?4, last_response_body = ?5,
         last_error = ?6, updated_at = ?2, claimed_until = NULL
     WHERE id = ?7 AND status = 'pending'`,
  ).bind(
    nextAttempts,
    now,
    now + backoff,
    result.status,
    result.body ?? null,
    errorCode,
    d.id,
  ).run();
  summary.retried++;
}

interface DueDelivery {
  id: string;
  webhook_id: string;
  event_id: string | null;
  attempts: number;
  max_attempts: number;
  payload_json: string;
  signing_secret: string | null;
  resolved_webhook_id: string | null;
  webhook_url: string | null;
  webhook_secret: string | null;
  webhook_enabled: number | null;
  webhook_archived_at: number | null;
}

export async function handleReapDeliveries(c: Context<{ Bindings: Env }>) {
  const summary = await reapWebhookDeliveries(c.env);
  return c.json({
    processed: summary.selected,
    failed: summary.retried + summary.terminalized,
    ...summary,
  });
}

export async function reapWebhookDeliveries(
  env: Pick<Env, "DB">,
  options: ReapDeliveriesOptions = {},
): Promise<ReapDeliveriesSummary> {
  const startedAt = Date.now();
  const now = options.now ?? startedAt;
  const pinned = options.now;
  const clock = pinned === undefined ? Date.now : () => pinned;
  const fetchImpl = options.fetchImpl ?? fetch;
  const deliveryTimeoutMs = options.deliveryTimeoutMs ?? DELIVERY_ATTEMPT_TIMEOUT_MS;
  const concurrency = Math.max(1, Math.min(
    options.concurrency ?? DELIVERY_REAPER_CONCURRENCY,
    DELIVERY_REAPER_BATCH_SIZE,
  ));

  // One row per webhook with due deliveries, the webhook whose oldest due
  // delivery is oldest first. Orphaned deliveries (webhook deleted) group
  // under their stale webhook_id and are terminalized by processDeliveryRow
  // instead of occupying the oldest slots forever.
  const { results: webhooks } = await env.DB.prepare(
    `SELECT d.webhook_id, MIN(d.created_at) AS oldest
     FROM webhook_deliveries d
     WHERE d.status = 'pending'
       AND (d.next_attempt_at IS NULL OR d.next_attempt_at <= ?1)
     GROUP BY d.webhook_id
     ORDER BY oldest ASC, d.webhook_id ASC
     LIMIT ${DELIVERY_REAPER_BATCH_SIZE}`,
  )
    .bind(now)
    .all<{ webhook_id: string }>();

  const summary: ReapDeliveriesSummary = {
    scheduledTime: options.scheduledTime ?? null,
    selected: 0,
    succeeded: 0,
    retried: 0,
    terminalized: 0,
    durationMs: 0,
    errorCodes: {},
  };
  const recordError = (code: string) => {
    summary.errorCodes[code] = (summary.errorCodes[code] ?? 0) + 1;
  };

  // Webhooks drain in parallel; each webhook's deliveries go out in order.
  // The run as a whole sends at most DELIVERY_REAPER_BATCH_SIZE deliveries.
  let budget = DELIVERY_REAPER_BATCH_SIZE;
  let nextIndex = 0;
  const workers = Array.from(
    { length: Math.min(concurrency, webhooks.length) },
    async () => {
      while (budget > 0) {
        const webhook = webhooks[nextIndex++];
        if (!webhook) return;
        try {
          await drainWebhookInOrder(
            env,
            webhook.webhook_id,
            // Tests pin the clock with options.now; a real run reads it per
            // delivery because a run can outlast one claim.
            clock,
            () => budget-- > 0,
            { fetchImpl, deliveryTimeoutMs },
            summary,
            recordError,
          );
        } catch {
          // A single D1/fetch/runtime failure must not prevent other webhooks
          // from making progress. The claimed row stays pending and is
          // retried once its claim expires.
          summary.retried++;
          recordError("delivery_processing_error");
        }
      }
    },
  );
  await Promise.all(workers);
  summary.durationMs = Math.max(0, Date.now() - startedAt);
  return summary;
}

async function postOnce(
  url: string,
  secret: string,
  body: string,
  deliveryId: string,
  eventId: string | null,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<{ ok: boolean; status: number; body?: string; errorCode?: string }> {
  const controller = new AbortController();
  let timedOut = false;
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<never>((_resolve, reject) => {
      timeoutHandle = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new Error("delivery_timeout"));
      }, timeoutMs);
    });
    return await Promise.race([
      (async () => {
        const sig = await hmacSha256Hex(secret, body);
        // Standard Webhooks (standardwebhooks.com): the delivery id is the
        // message id, so retries of one delivery share it and a receiver can
        // deduplicate; the timestamp is per attempt.
        const timestamp = String(Math.floor(Date.now() / 1000));
        const standardSig = await standardWebhookSignature(secret, deliveryId, timestamp, body);
        const event = (() => {
          try { return JSON.parse(body).event ?? ""; } catch { return ""; }
        })();
        const headers: Record<string, string> = {
          "content-type": "application/json",
          // New canonical headers; legacy X-Quiver-* sent too so existing
          // webhook consumers keep verifying without a change.
          "X-Hands-Signature": `sha256=${sig}`,
          "X-Hands-Event": event,
          "X-Hands-Delivery-Id": deliveryId,
          "X-Quiver-Signature": `sha256=${sig}`,
          "X-Quiver-Event": event,
          "webhook-id": deliveryId,
          "webhook-timestamp": timestamp,
          "webhook-signature": standardSig,
        };
        if (eventId) headers["X-Hands-Event-Id"] = eventId;
        const response = await fetchImpl(url, {
          method: "POST",
          headers,
          body,
          signal: controller.signal,
        });
        const responseBody = await readResponseBodyPrefix(
          response,
          DELIVERY_RESPONSE_BODY_LIMIT_BYTES,
          controller.signal,
        );
        return {
          ok: response.ok,
          status: response.status,
          body: responseBody,
          ...(response.ok ? {} : { errorCode: "webhook_http_error" }),
        };
      })(),
      deadline,
    ]);
  } catch {
    return {
      ok: false,
      status: 0,
      errorCode: timedOut ? "delivery_timeout" : "webhook_fetch_error",
    };
  } finally {
    if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
  }
}

async function readResponseBodyPrefix(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<string> {
  if (!response.body || maxBytes <= 0) return "";

  const reader = response.body.getReader();
  const prefix = new Uint8Array(maxBytes);
  let length = 0;
  const cancelForAbort = () => {
    void reader.cancel("delivery_aborted").catch(() => undefined);
  };
  if (signal.aborted) cancelForAbort();
  else signal.addEventListener("abort", cancelForAbort, { once: true });

  try {
    while (length < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const take = Math.min(value.byteLength, maxBytes - length);
      prefix.set(value.subarray(0, take), length);
      length += take;
      if (length === maxBytes) {
        // Cancellation is advisory cleanup. A hostile stream may return a
        // cancel promise that never settles, so it must not become another
        // head-of-line wait after the bounded prefix is already complete.
        void reader.cancel("response_body_prefix_complete").catch(() => undefined);
        break;
      }
    }
  } finally {
    signal.removeEventListener("abort", cancelForAbort);
    reader.releaseLock();
  }

  return new TextDecoder().decode(prefix.subarray(0, length));
}

async function hmacSha256(secret: string, message: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(message),
  );
  return new Uint8Array(sig);
}

export async function hmacSha256Hex(secret: string, body: string): Promise<string> {
  return Array.from(await hmacSha256(secret, body))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * The Standard Webhooks `webhook-signature` value: `v1,` + base64 of
 * HMAC-SHA256 over `id.timestamp.body`. The key is the secret's UTF-8 bytes,
 * the same key as `X-Hands-Signature`, so receivers use `whsec_` + base64 of
 * those bytes as their Standard Webhooks secret.
 */
export async function standardWebhookSignature(
  secret: string,
  id: string,
  timestamp: string,
  body: string,
): Promise<string> {
  const mac = await hmacSha256(secret, `${id}.${timestamp}.${body}`);
  let binary = "";
  for (const b of mac) binary += String.fromCharCode(b);
  return `v1,${btoa(binary)}`;
}

// ============================================================================
// Queue consumer — real-time first attempt for each enqueued delivery id
// ============================================================================

export interface WebhookQueueMessage {
  delivery_id?: unknown;
}

/**
 * Cloudflare Queue consumer. Each message carries { delivery_id }; the consumer
 * resolves it and runs the same first-attempt path as the cron reaper. The D1
 * row is authoritative, so:
 *  - messages are acked (not retried at the queue layer) once an attempt was
 *    made or the delivery is gone; a delivery held back behind an older one
 *    ("deferred") is retried after QUEUE_DEFERRED_RETRY_SECONDS. An HTTP
 *    failure is already recorded as a pending row with a backoff
 *    next_attempt_at, and a thrown error leaves the row pending for the cron
 *    safety net. Queue-level redelivery would only double-attempt.
 *  - unknown / non-pending ids are no-ops (already delivered or terminalized).
 */
export async function handleWebhookQueue(
  batch: MessageBatch<WebhookQueueMessage>,
  env: EnqueueDeliveriesEnv,
): Promise<void> {
  const outcomes: Record<string, number> = {};
  for (const message of batch.messages) {
    const deliveryId =
      message.body && typeof message.body === "object"
        ? (message.body as WebhookQueueMessage).delivery_id
        : undefined;
    let outcome = "malformed";
    if (typeof deliveryId === "string" && deliveryId.length > 0) {
      try {
        outcome = await processDeliveryById(env, deliveryId);
      } catch {
        // Left pending for the cron reaper; never propagate so the whole batch
        // isn't retried on one bad row.
        outcome = "processing_error";
      }
    }
    outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
    // Not attempted because an older delivery of its webhook was being sent
    // or waits for its retry: look again shortly instead of leaving it to the
    // cron. Nothing was sent, so a redelivery cannot double-attempt.
    if (outcome === "deferred") message.retry({ delaySeconds: QUEUE_DEFERRED_RETRY_SECONDS });
    else message.ack();
  }
  console.info(
    "hands_webhook_queue_batch",
    JSON.stringify({
      queue: batch.queue,
      size: batch.messages.length,
      outcomes,
    }),
  );
}
