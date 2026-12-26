/**
 * Feedback tickets (task #66): public SDK-facing submission endpoint plus
 * admin ticket management.
 *
 * Public submit is unauthenticated (like update checks) but rate-limited per
 * app + hashed client IP. Attachments live in R2 under feedback/…; admins
 * download them through an authenticated streaming endpoint (no presign
 * needed).
 */
import { privateDownloadUrl, redirectToPrivateDownload } from "../lib/downloads";
import type { Context } from "hono";
import { defaultRulesForApp, firstMatch, recordRuleHit, ruleFromRow, ruleMatches, rulesForIngest, ruleStamp, type FeedbackRule } from "../lib/feedback_rules";
import { currentActor, type AdminEnv } from "../middleware/auth";
import { emitWebhookEvent, triggerDeliveryNow } from "./webhooks";
import { presignR2UploadUrl } from "../lib/r2_presign";
import { generateSignedR2Url } from "./public_v2";
import { dashboardOrigin, requestOrigin } from "../lib/origin";
import { filterClassBlock, MAPPING_INDEX_VERSION, mappingIndexKey, rangesForTrace, retraceInput, traceFrameMethods } from "../lib/r8_mapping_index";
import { loadDeployToken } from "../lib/deploy_tokens";
import { isFeedbackOnlyToken, REPORTER_ID_PATTERN } from "../lib/reporter_auth";
import type { AppPermission } from "../lib/app_permissions";
import { buildFeedbackCommentEvent, buildFeedbackStatusEvent } from "../lib/feedback_events";
import { computeReporterAuditHash } from "../lib/reporter_audit";
import {
  FEEDBACK_BUILD_ORIGIN_FIELD_SQL,
  feedbackBuildScope,
  feedbackBuildScopeClause,
  feedbackSubmissionBuildOrigin,
} from "../lib/feedback_build_origin";

type AdminContext = Context<AdminEnv & { Bindings: Env }>;

const MAX_ATTACHMENTS = 9;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024; // inline multipart cap (through the Worker)
const MAX_PRESIGNED_BYTES = 200 * 1024 * 1024; // direct-to-R2 cap
const PRESIGN_TTL_SECONDS = 900;
const MULTIPART_PART_BYTES = 5 * 1024 * 1024;
const MAX_MULTIPART_PARTS = MAX_PRESIGNED_BYTES / MULTIPART_PART_BYTES;
const MAX_MESSAGE_CHARS = 10_000;
const DIRECT_RATE_LIMIT_PER_HOUR = 10;
const TRUSTED_REPORTER_RATE_LIMIT_PER_HOUR = 100;

const TICKET_STATUSES = ["open", "in_progress", "resolved", "closed"] as const;
const TICKET_KINDS = ["feedback", "bug", "crash", "error"] as const;
const FEEDBACK_CLOSURE_REASONS = [
  "completed",
  "not_planned",
  "cannot_reproduce",
  "duplicate",
] as const;
const SUBMISSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MATERIAL_DELTA_DEFAULT_LIMIT = 100;
const MATERIAL_DELTA_MAX_LIMIT = 200;

function encodeMaterialCursor(appId: string, sequence: number): string {
  return btoa(JSON.stringify(["material-v1", appId, sequence]))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

function decodeMaterialCursor(value: string | undefined, appId: string): number | null {
  if (value === undefined) return 0;
  if (!value) return null;
  try {
    const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    const decoded = JSON.parse(atob(padded));
    if (
      !Array.isArray(decoded)
      || decoded.length !== 3
      || decoded[0] !== "material-v1"
      || decoded[1] !== appId
      || !Number.isSafeInteger(decoded[2])
      || decoded[2] < 0
    ) {
      return null;
    }
    return decoded[2];
  } catch {
    return null;
  }
}

function timingDuration(start: number, end: number): string {
  return Math.max(0, end - start).toFixed(1);
}

function setServerTiming(
  c: unknown,
  value: string,
): void {
  const header = (c as {
    header?: (name: string, value: string) => void;
  }).header;
  header?.call(c, "Server-Timing", value);
}

type FeedbackApp = {
  id: string;
  org_id: string | null;
  slug: string;
  client_key: string | null;
  platform: string | null;
  feedback_origin_filter_enabled: number;
};

// Read the opt-in alongside the app, so other apps' submissions do not gain a
// second database round trip just for a feature they have not enabled.
const FEEDBACK_APP_SQL = `SELECT id, org_id, slug, client_key, platform,
  CASE WHEN platform = 'ios' THEN EXISTS (
    SELECT 1 FROM feature_flags f
    WHERE f.app_id = apps.id AND f.key = 'feedback_build_origin_filter'
      AND f.default_enabled = 1
  ) ELSE 0 END AS feedback_origin_filter_enabled
  FROM apps WHERE slug = ?1 AND archived = 0`;

async function authorizeFeedbackUpload(c: Context<{ Bindings: Env }>) {
  const slug = c.req.param("slug");
  if (!slug) return { response: c.json({ error: "slug required" }, 400) };
  const app = await c.env.DB.prepare(
    "SELECT id, client_key FROM apps WHERE slug = ?1 AND archived = 0",
  )
    .bind(slug)
    .first<{ id: string; client_key: string | null }>();
  if (!app) return { response: c.json({ error: `app '${slug}' not found` }, 404) };
  const presented =
    c.req.header("X-Hands-Client-Key") ?? c.req.header("X-Quiver-Client-Key") ?? c.req.query("client_key") ?? "";
  if (!app.client_key || presented !== app.client_key) {
    return { response: c.json({ error: "invalid or missing client key" }, 401) };
  }
  return { app };
}

function validFeedbackMultipartKey(appId: string, r2Key: string): boolean {
  return r2Key.startsWith(`feedback/${appId}/presigned/`) && r2Key.length <= 512;
}

/**
 * Presigned direct-to-R2 upload for large feedback attachments. Client-key
 * gated (same as submit). Body: { files: [{ filename, content_type, size }] }.
 * Returns per-file { attachment_id, r2_key, upload_url, expires_at }; the
 * client PUTs bytes to upload_url, then submits the ticket referencing the
 * r2_keys via the `presigned` form field.
 */
export async function handlePresignFeedbackAttachments(c: Context<{ Bindings: Env }>) {
  const auth = await authorizeFeedbackUpload(c);
  if ("response" in auth) return auth.response;
  const { app } = auth;

  let body: {
    files?: Array<{ filename?: string; content_type?: string; size?: number }>;
    upload_mode?: string;
  };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "JSON body required" }, 400);
  }
  const files = Array.isArray(body.files) ? body.files : [];
  if (files.length === 0 || files.length > MAX_ATTACHMENTS) {
    return c.json({ error: `files must contain 1-${MAX_ATTACHMENTS} entries` }, 400);
  }
  // Validate the complete batch before creating any multipart session. A bad
  // later entry must not strand an earlier R2 multipart upload.
  for (const [index, file] of files.entries()) {
    const size = typeof file.size === "number" ? file.size : 0;
    if (size <= 0 || size > MAX_PRESIGNED_BYTES) {
      return c.json(
        { error: `file ${index} size must be 1-${MAX_PRESIGNED_BYTES} bytes` },
        400,
      );
    }
  }

  const now = Date.now();
  const multipart = body.upload_mode === "r2_multipart_proxy";
  const out: Array<{
    attachment_id: string;
    r2_key: string;
    upload_url?: string;
    expires_at?: number;
    upload_id?: string;
    part_size?: number;
  }> = [];
  const startedMultipartUploads: R2MultipartUpload[] = [];
  for (const [index, file] of files.entries()) {
    const safeName =
      String(file.filename ?? "").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) ||
      `attachment-${index}`;
    const contentType = String(file.content_type ?? "application/octet-stream").slice(0, 100);
    const attachmentId = crypto.randomUUID();
    const r2Key = `feedback/${app.id}/presigned/${attachmentId}-${safeName}`;
    if (multipart) {
      let upload: R2MultipartUpload;
      try {
        upload = await c.env.APK_BUCKET.createMultipartUpload(r2Key, {
          httpMetadata: { contentType },
        });
      } catch {
        await Promise.allSettled(startedMultipartUploads.map((started) => started.abort()));
        return c.json({ error: "multipart upload is not available" }, 503);
      }
      startedMultipartUploads.push(upload);
      out.push({
        attachment_id: attachmentId,
        r2_key: r2Key,
        upload_id: upload.uploadId,
        part_size: MULTIPART_PART_BYTES,
      });
      continue;
    }
    const uploadUrl = await presignR2UploadUrl(c.env, r2Key, contentType, PRESIGN_TTL_SECONDS);
    if (!uploadUrl) {
      return c.json({ error: "direct upload is not configured on this server" }, 501);
    }
    out.push({
      attachment_id: attachmentId,
      r2_key: r2Key,
      upload_url: uploadUrl,
      expires_at: now + PRESIGN_TTL_SECONDS * 1000,
    });
  }
  return c.json({ uploads: out });
}

/**
 * Proxies one bounded raw part from pure ArkTS into an R2 multipart upload.
 * The body is streamed through to R2; the Worker never buffers the attachment
 * or even a complete 5 MiB part.
 */
export async function handleFeedbackMultipartPart(c: Context<{ Bindings: Env }>) {
  const auth = await authorizeFeedbackUpload(c);
  if ("response" in auth) return auth.response;
  const r2Key = c.req.query("r2_key") ?? "";
  const uploadId = c.req.query("upload_id") ?? "";
  const partNumber = Number(c.req.query("part_number") ?? "0");
  const declaredBytes = Number(c.req.header("X-Hands-Part-Bytes") ?? "0");
  if (!validFeedbackMultipartKey(auth.app.id, r2Key)) {
    return c.json({ error: "invalid multipart r2_key" }, 400);
  }
  if (uploadId.length === 0 || uploadId.length > 2048) {
    return c.json({ error: "invalid multipart upload_id" }, 400);
  }
  if (!Number.isSafeInteger(partNumber) || partNumber < 1 || partNumber > MAX_MULTIPART_PARTS) {
    return c.json({ error: `part_number must be 1-${MAX_MULTIPART_PARTS}` }, 400);
  }
  if (!Number.isSafeInteger(declaredBytes) || declaredBytes < 1 || declaredBytes > MULTIPART_PART_BYTES) {
    return c.json({ error: `X-Hands-Part-Bytes must be 1-${MULTIPART_PART_BYTES}` }, 400);
  }
  if (!c.req.raw.body) return c.json({ error: "raw part body required" }, 400);

  let receivedBytes = 0;
  const boundedBody = c.req.raw.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      receivedBytes += chunk.byteLength;
      if (receivedBytes > declaredBytes || receivedBytes > MULTIPART_PART_BYTES) {
        throw new Error("multipart part exceeds declared size");
      }
      controller.enqueue(chunk);
    },
  }));
  const upload = c.env.APK_BUCKET.resumeMultipartUpload(r2Key, uploadId);
  try {
    const part = await upload.uploadPart(partNumber, boundedBody);
    if (receivedBytes !== declaredBytes) {
      await upload.abort();
      return c.json({ error: "multipart part size mismatch" }, 400);
    }
    return c.json({ part_number: part.partNumber, etag: part.etag, size: receivedBytes });
  } catch (error) {
    console.warn(JSON.stringify({
      event: "feedback_multipart_part_failed",
      app_id: auth.app.id,
      part_number: partNumber,
      error: error instanceof Error ? error.message : String(error),
    }));
    return c.json({ error: "multipart part upload failed" }, 502);
  }
}

export async function handleCompleteFeedbackMultipart(c: Context<{ Bindings: Env }>) {
  const auth = await authorizeFeedbackUpload(c);
  if ("response" in auth) return auth.response;
  let body: {
    r2_key?: string;
    upload_id?: string;
    size?: number;
    parts?: Array<{ part_number?: number; etag?: string }>;
  };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "JSON body required" }, 400);
  }
  const r2Key = String(body.r2_key ?? "");
  const uploadId = String(body.upload_id ?? "");
  const size = typeof body.size === "number" ? body.size : 0;
  const parts = Array.isArray(body.parts) ? body.parts : [];
  if (!validFeedbackMultipartKey(auth.app.id, r2Key)) {
    return c.json({ error: "invalid multipart r2_key" }, 400);
  }
  if (uploadId.length === 0 || uploadId.length > 2048) {
    return c.json({ error: "invalid multipart upload_id" }, 400);
  }
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_PRESIGNED_BYTES) {
    return c.json({ error: `size must be 1-${MAX_PRESIGNED_BYTES}` }, 400);
  }
  const expectedParts = Math.ceil(size / MULTIPART_PART_BYTES);
  if (parts.length !== expectedParts || expectedParts > MAX_MULTIPART_PARTS) {
    return c.json({ error: `parts must contain exactly ${expectedParts} entries` }, 400);
  }
  const uploadedParts: R2UploadedPart[] = [];
  for (let index = 0; index < parts.length; index++) {
    const entry = parts[index];
    if (!entry) return c.json({ error: "missing multipart part" }, 400);
    const partNumber = entry.part_number;
    const etag = String(entry.etag ?? "");
    if (partNumber !== index + 1 || etag.length === 0 || etag.length > 256) {
      return c.json({ error: "parts must be sequential and contain valid etags" }, 400);
    }
    uploadedParts.push({ partNumber, etag });
  }
  const upload = c.env.APK_BUCKET.resumeMultipartUpload(r2Key, uploadId);
  try {
    const object = await upload.complete(uploadedParts);
    if (object.size !== size) {
      await c.env.APK_BUCKET.delete(r2Key);
      return c.json({ error: "completed multipart upload size mismatch" }, 400);
    }
    return c.json({ r2_key: r2Key, size: object.size });
  } catch (error) {
    console.warn(JSON.stringify({
      event: "feedback_multipart_complete_failed",
      app_id: auth.app.id,
      error: error instanceof Error ? error.message : String(error),
    }));
    return c.json({ error: "multipart completion failed" }, 502);
  }
}

export async function handleAbortFeedbackMultipart(c: Context<{ Bindings: Env }>) {
  const auth = await authorizeFeedbackUpload(c);
  if ("response" in auth) return auth.response;
  let body: { r2_key?: string; upload_id?: string };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "JSON body required" }, 400);
  }
  const r2Key = String(body.r2_key ?? "");
  const uploadId = String(body.upload_id ?? "");
  if (!validFeedbackMultipartKey(auth.app.id, r2Key) || uploadId.length === 0 || uploadId.length > 2048) {
    return c.json({ error: "invalid multipart upload target" }, 400);
  }
  try {
    await c.env.APK_BUCKET.resumeMultipartUpload(r2Key, uploadId).abort();
    return c.json({ aborted: true });
  } catch {
    // Abort is idempotent from the SDK's perspective: an already-expired or
    // already-aborted upload has no durable attachment to clean up.
    return c.json({ aborted: true });
  }
}

export async function handlePublicFeedbackSubmit(c: Context<{ Bindings: Env }>) {
  const startedAt = performance.now();
  const slug = c.req.param("slug");
  if (!slug) return c.json({ error: "slug required" }, 400);
  const app = await c.env.DB.prepare(
    FEEDBACK_APP_SQL,
  )
    .bind(slug)
    .first<FeedbackApp>();
  if (!app) return c.json({ error: `app '${slug}' not found` }, 404);

  // Client-key gate (Sentry-DSN model): always required. Apps predating the
  // key column have none until an admin generates one — their submissions
  // are rejected rather than silently open.
  const presented =
    c.req.header("X-Hands-Client-Key") ?? c.req.header("X-Quiver-Client-Key") ?? c.req.query("client_key") ?? "";
  if (!app.client_key || presented !== app.client_key) {
    return c.json({ error: "invalid or missing client key" }, 401);
  }

  let form: FormData;
  try {
    form = await c.req.formData();
  } catch {
    return c.json({ error: "multipart/form-data body required" }, 400);
  }

  const message = String(form.get("message") ?? "").trim();
  if (!message) return c.json({ error: "message is required" }, 400);
  if (message.length > MAX_MESSAGE_CHARS) {
    return c.json({ error: `message too long (max ${MAX_MESSAGE_CHARS} chars)` }, 400);
  }
  const kindRaw = String(form.get("kind") ?? "feedback");
  const kind = (TICKET_KINDS as readonly string[]).includes(kindRaw) ? kindRaw : "feedback";
  const contact = String(form.get("contact") ?? "").trim() || null;
  const submissionIdRaw = String(form.get("submission_id") ?? "").trim() || null;
  if (submissionIdRaw && !SUBMISSION_ID_PATTERN.test(submissionIdRaw)) {
    return c.json({ error: "submission_id must be a UUID" }, 400);
  }
  const clientSubmissionId = submissionIdRaw?.toLowerCase() ?? null;

  let metadata: Record<string, unknown> = {};
  const metadataRaw = form.get("metadata");
  if (typeof metadataRaw === "string" && metadataRaw.trim()) {
    try {
      const parsed = JSON.parse(metadataRaw);
      if (parsed && typeof parsed === "object") metadata = parsed as Record<string, unknown>;
    } catch {
      return c.json({ error: "metadata must be valid JSON" }, 400);
    }
  }
  const meta = (key: string, max = 200): string | null => {
    const value = metadata[key];
    if (value === undefined || value === null) return null;
    return String(value).slice(0, max) || null;
  };
  const parseVersionCode = (raw: unknown): number | null => {
    if (typeof raw === "number" && Number.isFinite(raw)) return Math.trunc(raw);
    if (typeof raw === "string" && /^\d+$/.test(raw.trim())) return Math.trunc(Number(raw.trim()));
    return null;
  };
  // A system kill carries a stable per-exit id; without an explicit
  // submission_id it becomes the idempotency key, so a resend of the same exit
  // (lost response, deferred queue) returns the first ticket instead of a new one.
  const exitEventSubmissionId = !clientSubmissionId && (kind === "crash" || kind === "error")
    ? await systemKillExitSubmissionId(metadata)
    : null;
  const submissionId = clientSubmissionId ?? exitEventSubmissionId;
  const versionName = meta("version_name") ?? meta("fallback_version_name");
  const versionCode = parseVersionCode(metadata["version_code"]) ?? parseVersionCode(metadata["fallback_version_code"]);
  const backgroundSystemKill =
    (kind === "crash" || kind === "error") && isBackgroundSystemKill(metadata);
  // Every system kill that is not the app's own failure (background or not)
  // is closed here and raises no crash alert; see isRoutineSystemKill.
  const routineSystemKill =
    (kind === "crash" || kind === "error") && isRoutineSystemKill(metadata);
  let initialStatus = routineSystemKill ? "closed" : "open";
  let initialClosureReason: string | null = routineSystemKill ? "not_planned" : null;
  // Who closed it at intake (feedback_tickets.closure_source).
  let initialClosureSource: "rule" | "system" | null = routineSystemKill ? "system" : null;
  let initialDuplicateOf: string | null = null;

  // Direct SDK clients are rate-limited by client IP. A trusted server proxy
  // may instead provide a stable pseudonymous reporter id, but only while
  // authenticating with an app-scoped token whose sole effective permission is
  // feedback:write for this app. This
  // prevents public clients from rotating a spoofed forwarded identity to
  // bypass the IP bucket.
  const clientIp =
    (c.req.raw?.cf as { clientIp?: string } | undefined)?.clientIp ??
    c.req.header("cf-connecting-ip") ??
    "unknown";
  const reporterId = (c.req.header("X-Hands-Reporter-Id") ?? "").trim();
  let rateLimitHashInput = `feedback:${app.id}:${clientIp}`;
  let rateLimitPerHour = DIRECT_RATE_LIMIT_PER_HOUR;
  let reporterIntegrationId: string | null = null;
  if (reporterId) {
    if (!REPORTER_ID_PATTERN.test(reporterId)) {
      return c.json({ error: "X-Hands-Reporter-Id must be a 16-200 character opaque base64url value" }, 400);
    }
    const authorization = c.req.header("authorization") ?? "";
    const bearerToken = authorization.startsWith("Bearer ")
      ? authorization.slice("Bearer ".length).trim()
      : "";
    const deployToken = await loadDeployToken(c.env, bearerToken);
    if (
      !deployToken
      || !isFeedbackOnlyToken(deployToken, app.id, "feedback:write")
    ) {
      return c.json({ error: "trusted reporter identity requires feedback:write permission for this app" }, 401);
    }
    const integration = await c.env.DB.prepare(
      `SELECT ri.id,
              EXISTS (
                SELECT 1 FROM app_reporter_routes route
                WHERE route.app_id = ri.app_id
                  AND route.reporter_integration_id = ri.id
                  AND route.reporter_id = ?3
              ) AS route_exists
       FROM app_reporter_integrations ri
       WHERE ri.id = ?1 AND ri.app_id = ?2 AND ri.archived_at IS NULL`,
    ).bind(deployToken.reporter_integration_id, app.id, reporterId)
      .first<{ id: string; route_exists: number }>();
    if (!integration) {
      return c.json({ error: "trusted reporter identity requires an active reporter integration" }, 401);
    }
    reporterIntegrationId = deployToken.reporter_integration_id;
    if (integration.route_exists !== 1) {
      return c.json({ error: "route_required" }, 409);
    }
    rateLimitHashInput = `feedback:${app.id}:integration:${reporterIntegrationId}:reporter:${reporterId}`;
    rateLimitPerHour = TRUSTED_REPORTER_RATE_LIMIT_PER_HOUR;
  }
  const authorizedAt = performance.now();
  const clientIpHash = await sha256Hex(rateLimitHashInput);
  const oneHourAgo = Date.now() - 3600_000;
  // A cheap indexed lookup happens before attachment hashing/R2 HEAD work.
  // Only a known idempotency key may bypass the rate-limit count so a lost
  // response remains recoverable; a new key is rejected before expensive
  // attachment processing once the subject is over quota.
  const existingPromise = submissionId
    ? findFeedbackSubmission(c.env.DB, app.id, submissionId, reporterIntegrationId)
    : Promise.resolve(null);
  const recentPromise = c.env.DB.prepare(
    `SELECT COUNT(*) AS count, MIN(created_at) AS oldest_created_at FROM feedback_tickets
     WHERE app_id = ?1 AND client_ip_hash = ?2 AND created_at > ?3`,
  )
    .bind(app.id, clientIpHash, oneHourAgo)
    .first<{ count: number; oldest_created_at: number | null }>();
  const [existingSubmission, recent] = await Promise.all([
    existingPromise,
    recentPromise,
  ]);
  const preflightAt = performance.now();
  if (existingSubmission && existingSubmission.reporter_id !== (reporterId || null)) {
    return c.json({
      error: "submission_id already used by a different reporter",
      code: "submission_reporter_mismatch",
    }, 409);
  }
  if (!existingSubmission) {
    if ((recent?.count ?? 0) >= rateLimitPerHour) {
      const retryAfter = Math.max(
        1,
        Math.ceil(((recent?.oldest_created_at ?? Date.now()) + 3600_000 - Date.now()) / 1000),
      );
      c.header("Retry-After", String(retryAfter));
      return c.json({ error: "too many feedback submissions; try again later" }, 429);
    }
  }

  const attachmentValidationError = (error: string, code: string) => {
    if (existingSubmission) {
      return submissionPayloadMismatch(c, existingSubmission, reporterId);
    }
    return c.json({ error, code }, 400);
  };

  // Collect attachments before writing anything.
  const files: File[] = [];
  for (const entry of form.getAll("attachments")) {
    if (typeof entry === "string") continue;
    const file = entry as File;
    if (file.size === 0) continue;
    if (files.length >= MAX_ATTACHMENTS) {
      return attachmentValidationError(`too many attachments (max ${MAX_ATTACHMENTS})`, "attachments_limit_exceeded");
    }
    if (file.size > MAX_ATTACHMENT_BYTES) {
      return c.json(
        { error: `attachment '${file.name}' too large (max ${MAX_ATTACHMENT_BYTES} bytes)` },
        400,
      );
    }
    files.push(file);
  }

  const attachmentRows: Array<{
    id: string;
    r2Key: string;
    filename: string;
    contentType: string | null;
    sizeBytes: number;
    inlineFile?: File;
    fingerprint: Record<string, unknown>;
  }> = [];
  for (const [index, file] of files.entries()) {
    const safeName = file.name.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) || `attachment-${index}`;
    attachmentRows.push({
      id: crypto.randomUUID(),
      r2Key: "",
      filename: safeName,
      contentType: file.type || null,
      sizeBytes: file.size,
      inlineFile: file,
      fingerprint: {
        source: "inline",
        index,
        filename: safeName,
        content_type: file.type || null,
        size_bytes: file.size,
        sha256: await sha256BufferHex(await file.arrayBuffer()),
      },
    });
  }

  // Presigned attachments: already PUT directly to R2 by the client. We only
  // record them (namespace-guarded, existence-verified), never re-upload.
  const presignedRaw = form.get("presigned");
  if (typeof presignedRaw === "string" && presignedRaw.trim()) {
    let presigned: Array<{ r2_key?: string; filename?: string; content_type?: string; size?: number }>;
    try {
      const parsed = JSON.parse(presignedRaw);
      if (!Array.isArray(parsed)) throw new Error("invalid presigned array");
      presigned = parsed;
    } catch {
      return attachmentValidationError("presigned must be a JSON array", "presigned_invalid");
    }
    for (const item of presigned) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return attachmentValidationError("invalid presigned r2_key", "presigned_invalid");
      }
      if (attachmentRows.length >= MAX_ATTACHMENTS) {
        return attachmentValidationError(`too many attachments (max ${MAX_ATTACHMENTS})`, "attachments_limit_exceeded");
      }
      const r2Key = String(item.r2_key ?? "");
      // Namespace guard: only this app's presigned prefix.
      if (!r2Key.startsWith(`feedback/${app.id}/presigned/`)) {
        return attachmentValidationError("invalid presigned r2_key", "presigned_invalid");
      }
      const head = await c.env.APK_BUCKET.head(r2Key);
      if (!head) {
        return attachmentValidationError(`presigned upload not found: ${r2Key}`, "presigned_not_found");
      }
      const declaredSize = typeof item.size === "number" ? item.size : 0;
      if (declaredSize <= 0 || head.size !== declaredSize) {
        return attachmentValidationError(`presigned upload size mismatch: ${r2Key}`, "presigned_size_mismatch");
      }
      const filename =
        String(item.filename ?? "").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) ||
        r2Key.split("/").pop() ||
        "attachment";
      attachmentRows.push({
        id: crypto.randomUUID(),
        r2Key,
        filename,
        contentType: (item.content_type ? String(item.content_type).slice(0, 100) : null),
        sizeBytes: head.size,
        fingerprint: {
          source: "presigned",
          index: attachmentRows.length,
          r2_key: r2Key,
          filename,
          content_type: item.content_type ? String(item.content_type).slice(0, 100) : null,
          size_bytes: head.size,
          etag: head.etag,
        },
      });
    }
  }

  const submissionFingerprint = submissionId
    ? await sha256Hex(stableJson({
        message,
        kind,
        contact,
        metadata,
        reporter_id: reporterId || null,
        attachments: attachmentRows.map((attachment) => attachment.fingerprint),
      }))
    : null;

  const mergeInput = {
    app, kind, clientSubmissionId, metadata, attachmentRows, reporterId,
  };
  if (existingSubmission && submissionFingerprint) {
    if (
      existingSubmission.submission_fingerprint !== submissionFingerprint
      && !(exitEventSubmissionId && existingSubmission.reporter_id === (reporterId || null))
    ) {
      if (canMergeCrashSubmission(existingSubmission, mergeInput)) {
        const mergedResponse = await mergeCrashSubmission(c, existingSubmission, mergeInput);
        if (mergedResponse) return mergedResponse;
      }
      if (await isSameSystemKillExit(c.env.DB, app.id, existingSubmission, metadata, reporterId)) {
        return feedbackSubmitResponse(c, app, existingSubmission.id, 200, true);
      }
      return submissionPayloadMismatch(c, existingSubmission, reporterId);
    }
    return feedbackSubmitResponse(c, app, existingSubmission.id, 200, true);
  }

  // An opted-in app can separate client-reported bundle mismatches for triage.
  // The report is retained; the hint is not an authentication decision.
  const buildOrigin = app.platform === "ios" && app.feedback_origin_filter_enabled === 1
    ? await feedbackSubmissionBuildOrigin(c.env.DB, app.id, metadata)
    : null;
  const externalBuild = buildOrigin === "external";

  // Crash and error tickets get a grouping signature from their exception
  // class + top app frame (populated by the SDK). Background system kills are
  // collapsed into a single aggregated signature ("后台被系统结束").
  const signature =
    kind === "crash" || kind === "error"
      ? (backgroundSystemKill ? BACKGROUND_SYSTEM_KILL_SIGNATURE : crashSignature(metadata))
      : null;

  // Noise rules (lib/feedback_rules.ts): the app's own first, then Hands'
  // default rules for its platform. The report is stored either way; a
  // matching rule closes it or keeps it out of alerts, and the ticket's
  // metadata names the rule, where it came from and its version.
  const ruleHit = (kind === "crash" || kind === "error") && !backgroundSystemKill
    ? firstMatch(await rulesForIngest(c.env.DB, app.id, app.platform).catch(() => []), {
      kind, signature, channel: meta("channel"), device_model: meta("device_model"), version_code: versionCode, metadata,
    })
    : null;
  if (ruleHit) {
    metadata["hands_rule"] = ruleStamp(ruleHit);
    if (ruleHit.action === "close") {
      initialStatus = "closed";
      initialClosureReason = "not_planned";
      initialClosureSource = "rule";
    }
  }

  // One uncaught NSException is recorded twice by the iOS SDK: as the
  // exception, then as the SIGABRT of the abort() that ends it. Whichever
  // report arrives second is matched to the first; the SIGABRT one is closed
  // as a duplicate of the exception, which names what went wrong.
  const abortPair = app.platform === "ios" && kind === "crash" && !routineSystemKill && !ruleHit
    ? await findAbortExceptionPair(c.env, app.id, clientIpHash, metadata, signature)
    : null;
  if (abortPair?.duplicateOf) {
    initialStatus = "closed";
    initialClosureReason = "duplicate";
    initialClosureSource = "system";
    initialDuplicateOf = abortPair.duplicateOf;
  }

  const now = Date.now();
  const ticketId = crypto.randomUUID();
  const submissionEventId = reporterIntegrationId ? crypto.randomUUID() : null;
  // Crash alerting: a new-group or spike alert is owed for this ticket. It is
  // recorded with the ticket and decided once symbolication has settled the
  // ticket's group (see decideCrashAlert). Routine system kills skip
  // real-time alerts; background ones are reported in a once-a-day summary.
  const crashAlertEligible = !externalBuild && (kind === "crash" || kind === "error")
    && Boolean(signature) && Boolean(app.org_id) && !routineSystemKill && !ruleHit
    && !initialDuplicateOf;
  // Same pseudonymous actor that reporter comments carry
  // (`reporter:<HMAC(app, integration, reporter)>`), so a webhook consumer can
  // correlate a ticket with its later comments without seeing the raw id.
  // Null for anonymous direct-SDK submissions or when the audit key is absent.
  const authorActor = await reporterAuthorActor(c.env, app.id, reporterIntegrationId, reporterId);
  const genericSubmissionPayload = app.org_id ? JSON.stringify({
    event: "feedback:new",
    delivered_at: now,
    org_id: app.org_id,
    app_id: app.id,
    payload: {
      ticket_id: ticketId,
      app_slug: app.slug,
      kind,
      message: message.slice(0, 500),
      version_name: versionName,
      version_code: versionCode,
      attachments: attachmentRows.length,
      reporter_id: reporterId || null,
      reporter_integration_id: reporterIntegrationId,
      author_actor: authorActor,
    },
  }) : null;
  const dedicatedSubmissionPayload = submissionEventId ? JSON.stringify({
    id: submissionEventId,
    event: "feedback:new",
    created_at: now,
    delivered_at: now,
    org_id: app.org_id,
    app_id: app.id,
    payload: {
      ticket_id: ticketId,
      kind,
      reporter_integration_id: reporterIntegrationId,
      reporter_id: reporterId,
      author_actor: authorActor,
    },
  }) : null;

  for (const [index, attachment] of attachmentRows.entries()) {
    if (!attachment.inlineFile) continue;
    attachment.r2Key = `feedback/${app.id}/${ticketId}/${index}-${attachment.filename}`;
    await c.env.APK_BUCKET.put(attachment.r2Key, await attachment.inlineFile.arrayBuffer(), {
      httpMetadata: { contentType: attachment.contentType || "application/octet-stream" },
    });
  }

  const statements = [
    c.env.DB.prepare(
      `INSERT INTO feedback_tickets
       (id, app_id, kind, status, closure_reason, message, contact, version_name, version_code,
        channel, device_id, device_model, os_version, arch, locale,
        metadata_json, client_ip_hash, signature, submission_id,
        submission_fingerprint, reporter_id, reporter_integration_id, created_at, updated_at,
        crash_alert_pending_since, closure_source, duplicate_of_ticket_id)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15,
              ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27
       WHERE ?22 IS NULL OR EXISTS (
         SELECT 1 FROM app_reporter_routes r
         JOIN apps active_app ON active_app.id = r.app_id AND active_app.archived = 0
         JOIN app_reporter_integrations active_ri
           ON active_ri.id = r.reporter_integration_id
          AND active_ri.app_id = r.app_id AND active_ri.archived_at IS NULL
         WHERE r.app_id = ?2 AND r.reporter_integration_id = ?22
           AND r.reporter_id = ?21
       )
       RETURNING id`,
    ).bind(
      ticketId,
      app.id,
      kind,
      initialStatus,
      initialClosureReason,
      message,
      contact,
      versionName,
      versionCode,
      meta("channel"),
      meta("device_id"),
      meta("device_model"),
      meta("os_version"),
      meta("arch"),
      meta("locale", 40),
      JSON.stringify(metadata),
      clientIpHash,
      signature,
      submissionId,
      submissionFingerprint,
      reporterId || null,
      reporterIntegrationId,
      now,
      now,
      crashAlertEligible ? now : null,
      initialClosureSource,
      initialDuplicateOf,
    ),
    ...attachmentRows.map((a) =>
      c.env.DB.prepare(
        `INSERT INTO feedback_attachments
         (id, ticket_id, r2_key, filename, content_type, size_bytes, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
      ).bind(a.id, ticketId, a.r2Key, a.filename, a.contentType, a.sizeBytes, now),
    ),
    ...(submissionEventId && dedicatedSubmissionPayload && !backgroundSystemKill
      ? [
          ...(genericSubmissionPayload && app.org_id ? [c.env.DB.prepare(
            `INSERT INTO feedback_submission_events
             (id, event_type, app_id, ticket_id, reporter_integration_id,
              reporter_id, payload_json, route_outcome, route_subject, created_at)
             SELECT ?1, 'feedback:new', ?2, ?3, ?4, ?5,
                    json_set(?6, '$.payload.route_outcome', 'route_bound',
                                 '$.payload.route_subject', r.route_subject),
                    'route_bound', r.route_subject, ?7
             FROM feedback_tickets t
             JOIN apps a ON a.id = t.app_id AND a.archived = 0
             JOIN app_reporter_integrations ri
               ON ri.id = t.reporter_integration_id
              AND ri.app_id = t.app_id AND ri.archived_at IS NULL
             JOIN app_reporter_routes r
               ON r.app_id = t.app_id
              AND r.reporter_integration_id = t.reporter_integration_id
              AND r.reporter_id = t.reporter_id
             WHERE t.id = ?3 AND t.app_id = ?2
               AND t.reporter_integration_id = ?4 AND t.reporter_id = ?5`,
          ).bind(
            submissionEventId,
            app.id,
            ticketId,
            reporterIntegrationId,
            reporterId,
            dedicatedSubmissionPayload,
            now,
          ),
          ...(!externalBuild ? [c.env.DB.prepare(
            `INSERT INTO webhook_deliveries
             (id, webhook_id, event_type, feedback_submission_event_id,
              payload_json, signing_secret, signature_key_version, reporter_delivery, status,
              attempts, max_attempts, next_attempt_at, created_at, updated_at)
             SELECT ?1 || ':' || w.id, w.id, 'feedback:new', ?1, ?2,
                    w.secret, w.signature_key_version, 0, 'pending', 0, 3, ?3, ?3, ?3
             FROM feedback_submission_events fe
             JOIN apps a ON a.id = fe.app_id AND a.archived = 0
             JOIN app_reporter_integrations ri
               ON ri.id = fe.reporter_integration_id
              AND ri.app_id = fe.app_id AND ri.archived_at IS NULL
             JOIN webhooks w ON w.org_id = ?4
             WHERE fe.id = ?1 AND w.enabled = 1 AND w.archived_at IS NULL
               AND (w.app_id IS NULL OR w.app_id = ?5)
               AND CASE WHEN json_valid(w.events_json) THEN (
                 json_array_length(w.events_json) = 0
                 OR EXISTS (SELECT 1 FROM json_each(w.events_json) e
                            WHERE e.value IN ('feedback:new', '*'))
               ) ELSE 0 END
               AND NOT EXISTS (
                 SELECT 1 FROM app_reporter_webhook_subscriptions s
                 WHERE s.webhook_id = w.id AND s.app_id = fe.app_id
                   AND s.reporter_integration_id = fe.reporter_integration_id
               )
             ON CONFLICT(webhook_id, feedback_submission_event_id)
               WHERE feedback_submission_event_id IS NOT NULL DO NOTHING`,
          ).bind(submissionEventId, genericSubmissionPayload, now, app.org_id, app.id)] : []),
          c.env.DB.prepare(
            `INSERT INTO webhook_deliveries
             (id, webhook_id, event_type, feedback_submission_event_id,
              payload_json, signing_secret, signature_key_version, reporter_delivery, status,
              attempts, max_attempts, next_attempt_at, created_at, updated_at)
             SELECT ?1 || ':' || w.id, w.id, 'feedback:new', ?1, fe.payload_json,
                    w.secret, w.signature_key_version, 1, 'pending', 0, 3, ?2, ?2, ?2
             FROM feedback_submission_events fe
             JOIN apps a ON a.id = fe.app_id AND a.archived = 0
             JOIN app_reporter_webhook_subscriptions s
               ON s.app_id = fe.app_id
              AND s.reporter_integration_id = fe.reporter_integration_id
             JOIN app_reporter_integrations ri
               ON ri.id = s.reporter_integration_id
              AND ri.app_id = s.app_id AND ri.archived_at IS NULL
             JOIN webhooks w ON w.id = s.webhook_id
             WHERE fe.id = ?1 AND w.app_id = fe.app_id AND w.org_id = ?3
               AND w.enabled = 1 AND w.archived_at IS NULL
               AND CASE WHEN json_valid(w.events_json) THEN (
                 json_array_length(w.events_json) = 0
                 OR EXISTS (SELECT 1 FROM json_each(w.events_json) e
                            WHERE e.value IN ('feedback:new', '*'))
               ) ELSE 0 END
             ON CONFLICT(webhook_id, feedback_submission_event_id)
               WHERE feedback_submission_event_id IS NOT NULL DO NOTHING`,
          ).bind(submissionEventId, now, app.org_id)] : []),
        ]
      : []),
  ];
  const cleanupInlineUploads = () => Promise.allSettled(
    attachmentRows
      .filter((attachment) => attachment.inlineFile)
      .map((attachment) => c.env.APK_BUCKET.delete(attachment.r2Key)),
  );
  try {
    const results = await c.env.DB.batch(statements);
    const committedTicket = results[0]?.results[0] as { id?: unknown } | undefined;
    if (committedTicket?.id !== ticketId) {
      await cleanupInlineUploads();
      return c.json({ error: "route_required" }, 409);
    }
    // Real-time first attempt for the webhook deliveries this submission just
    // created (feedback:new generic + dedicated). Non-blocking; the cron reaper
    // remains the safety net.
    triggerDeliveryNow(c, c.env, now);
    if (ruleHit) await recordRuleHit(c.env.DB, ruleHit, now).catch(() => undefined);
    if (abortPair?.abortTicketIds.length) {
      await closeAbortDuplicates(c.env, app.id, ticketId, abortPair.abortTicketIds, now).catch(() => undefined);
    }
  } catch (error) {
    if (submissionId && submissionFingerprint) {
      const existing = await findFeedbackSubmission(
        c.env.DB,
        app.id,
        submissionId,
        reporterIntegrationId,
      );
      if (existing) {
        await cleanupInlineUploads();
        if (existing.reporter_id !== (reporterId || null)) {
          // Lost a concurrent insert race to another reporter. The legacy
          // error text is kept; the code identifies the actual conflict.
          return c.json({
            error: "submission_id already used with a different payload",
            code: "submission_reporter_mismatch",
          }, 409);
        }
        if (existing.submission_fingerprint !== submissionFingerprint && !exitEventSubmissionId) {
          if (canMergeCrashSubmission(existing, mergeInput)) {
            const mergedResponse = await mergeCrashSubmission(c, existing, mergeInput);
            if (mergedResponse) return mergedResponse;
          }
          if (await isSameSystemKillExit(c.env.DB, app.id, existing, metadata, reporterId)) {
            return feedbackSubmitResponse(c, app, existing.id, 200, true);
          }
          return submissionPayloadMismatch(c, existing, reporterId);
        }
        return feedbackSubmitResponse(c, app, existing.id, 200, true);
      }
    }
    await cleanupInlineUploads();
    throw error;
  }
  const committedAt = performance.now();
  // Crash tickets: symbolicate in the background (retrace / native / OHOS / dSYM
  // lanes) and record the result on the ticket's symbolicated_stack /
  // symbolication_status fields. See dispatchSymbolication.
  if (kind === "crash" || kind === "error") {
    const logKey = attachmentRows.length > 0 ? attachmentRows[0]!.r2Key : null;
    // A retraced Android exception or a dSYM-symbolicated iOS native crash may
    // move to another group, so its alert waits for symbolication: announcing
    // the raw group would call an existing group new, lump every native crash
    // under its signal, and show an obfuscated stack. It is decided as soon as
    // symbolication finishes, never on the raw group from here; if this
    // background work is cut short (the Worker keeps it for 30 s), the ticket
    // keeps its pending alert and the cron sweep finishes it
    // (sweepPendingCrashAlerts). Every other crash keeps the group it arrived
    // with, so its alert goes out first and never waits on symbolication.
    const symbolicate = () => dispatchSymbolication(
      c.env,
      { id: app.id, platform: app.platform },
      ticketId,
      versionCode,
      metadata,
      logKey,
    ).catch(() => {});
    const decide = () => (crashAlertEligible ? decideCrashAlert(c.env, ticketId) : Promise.resolve());
    const work = (crashAlertWaitsForSymbolication(app.platform, metadata)
      ? symbolicate().then(decide)
      : decide().then(symbolicate))
      .catch(() => {});
    try {
      c.executionCtx.waitUntil(work);
    } catch {
      // no execution context (tests): the promise still runs
    }
  }

  if (app.org_id && !reporterIntegrationId && !externalBuild && !backgroundSystemKill) {
    await emitWebhookEvent(c.env, {
      orgId: app.org_id,
      appId: app.id,
      event: "feedback:new",
      eventId: `feedback:new:${ticketId}`,
      body: {
        ticket_id: ticketId,
        app_slug: app.slug,
        kind,
        message: message.slice(0, 500),
        version_name: versionName,
        version_code: versionCode,
        attachments: attachmentRows.length,
        reporter_id: reporterId || null,
        reporter_integration_id: reporterIntegrationId,
        author_actor: authorActor,
      },
    }).catch(() => {
      // webhook fan-out must never fail the submission
    });
  }

  const respondedAt = performance.now();
  setServerTiming(c, [
    `hands_auth;dur=${timingDuration(startedAt, authorizedAt)}`,
    `hands_preflight;dur=${timingDuration(authorizedAt, preflightAt)}`,
    `hands_commit;dur=${timingDuration(preflightAt, committedAt)}`,
    `hands_postcommit;dur=${timingDuration(committedAt, respondedAt)}`,
  ].join(", "));
  return feedbackNewSubmitResponse(c, app, {
    ticketId,
    status: initialStatus,
    closureReason: initialClosureReason,
    signature,
    backgroundSystemKill,
    versionName,
    versionCode,
    attachmentRefs: attachmentRows.map(({ id, filename }) => ({ id, filename })),
  });
}

type FeedbackAttachmentRef = {
  id: string;
  filename: string;
};

function feedbackReference(
  app: FeedbackApp,
  input: {
    ticketId: string;
    versionName: string | null;
    versionCode: number | null;
    attachmentRefs: FeedbackAttachmentRef[];
  },
) {
  const versionLabel = input.versionName
    ? input.versionCode != null
      ? `${input.versionName} (${input.versionCode})`
      : input.versionName
    : input.versionCode != null
      ? String(input.versionCode)
      : null;
  const referenceLine = [app.slug, versionLabel, `ticket ${input.ticketId}`]
    .filter(Boolean)
    .join(" · ");
  return input.attachmentRefs.length
    ? `${referenceLine}\nattachments:\n${input.attachmentRefs
      .map(({ id, filename }) => `${id} · ${filename}`)
      .join("\n")}`
    : referenceLine;
}

function feedbackNewSubmitResponse(
  c: Context<{ Bindings: Env }>,
  app: FeedbackApp,
  input: {
    ticketId: string;
    status: string;
    closureReason: string | null;
    signature: string | null;
    backgroundSystemKill: boolean;
    versionName: string | null;
    versionCode: number | null;
    attachmentRefs: FeedbackAttachmentRef[];
  },
) {
  const attachmentNames = input.attachmentRefs.map(({ filename }) => filename);
  return c.json({
    id: input.ticketId,
    status: input.status,
    ...(input.closureReason !== null ? { closure_reason: input.closureReason } : {}),
    ...(input.signature !== null ? { signature: input.signature } : {}),
    ...(input.backgroundSystemKill ? { background_system_kill: true } : {}),
    attachments: input.attachmentRefs.length,
    attachment_names: attachmentNames,
    attachment_refs: input.attachmentRefs,
    reference: feedbackReference(app, input),
    ticket_url: `${dashboardOrigin(c.env)}/apps/${app.id}/feedback/${input.ticketId}`,
    idempotent_replay: false,
  }, 201);
}

/**
 * Crash alerting: a webhook when a signature is first seen or when it spikes.
 *
 * Runs once a ticket's group is settled, i.e. after symbolication (which may
 * regroup a retraced exception), for a ticket whose crash_alert_pending_since
 * is set. Emits are idempotent per occurrence (event ids), so the in-request
 * path and the cron sweep may both reach the same ticket without a second
 * alert. The pending mark is cleared only after the emits, so a failure leaves
 * it for the sweep. Never throws.
 */
export async function decideCrashAlert(env: Env, ticketId: string): Promise<void> {
  try {
    const t = await env.DB.prepare(
      `SELECT t.app_id, t.kind, t.signature, t.metadata_json, t.message, t.version_name,
              t.version_code, t.created_at, t.symbolicated_stack, t.symbolication_status,
              t.device_model, t.os_version, a.slug AS app_slug, a.org_id
       FROM feedback_tickets t JOIN apps a ON a.id = t.app_id
       WHERE t.id = ?1 AND t.crash_alert_pending_since IS NOT NULL`,
    ).bind(ticketId).first<{
      app_id: string; kind: string; signature: string | null; metadata_json: string | null;
      message: string; version_name: string | null; version_code: number | null; created_at: number;
      symbolicated_stack: string | null; symbolication_status: string | null;
      device_model: string | null; os_version: string | null;
      app_slug: string; org_id: string | null;
    }>();
    if (!t) return;
    const signature = t.signature;
    let metadata: Record<string, unknown> = {};
    try {
      metadata = JSON.parse(t.metadata_json || "{}") as Record<string, unknown>;
    } catch {
      metadata = {};
    }
    // A routine system kill still pending from before it stopped alerting.
    if (signature && t.org_id && signature !== BACKGROUND_SYSTEM_KILL_SIGNATURE && !isRoutineSystemKill(metadata)) {
      await emitCrashAlert(env, t.org_id, {
        appId: t.app_id,
        appSlug: t.app_slug,
        kind: t.kind,
        signature,
        metadata,
        ticketId,
        message: t.message,
        versionName: t.version_name,
        versionCode: t.version_code,
        createdAt: t.created_at,
        stack: t.symbolication_status === "symbolicated" ? t.symbolicated_stack : null,
        deviceModel: t.device_model,
        osVersion: t.os_version,
      });
    }
    await env.DB.prepare(
      "UPDATE feedback_tickets SET crash_alert_pending_since = NULL WHERE id = ?1",
    ).bind(ticketId).run();
  } catch (err) {
    console.error(
      `[crash-alert] left pending for ticket ${ticketId}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

async function emitCrashAlert(
  env: Env,
  orgId: string,
  input: {
    appId: string;
    appSlug: string;
    kind: string;
    signature: string;
    metadata: Record<string, unknown>;
    ticketId: string;
    message: string;
    versionName: string | null;
    versionCode: number | null;
    createdAt: number;
    /** The deobfuscated stack, when symbolication produced one. */
    stack: string | null;
    deviceModel?: string | null;
    osVersion?: string | null;
  },
) {
  const { appId, kind, signature, metadata, ticketId, message, versionName, versionCode, createdAt } = input;
  const eventPrefix = kind === "crash" ? "crash" : "error";
  // Show what crashed: the deobfuscated stack when there is one, otherwise
  // what the SDK reported.
  const summary = (input.stack ? stackSummary(input.stack) : null) ?? stackSummary(message);
  const nonFatal = kind === "crash" && isNonFatalCrash(metadata);
  const base = {
    app_slug: input.appSlug,
    signature,
    crash_type: crashTypeOf(metadata),
    ...(nonFatal ? { fatal: false } : {}),
    ticket_id: ticketId,
    message: message.slice(0, 300),
    version_name: versionName,
    version_code: versionCode,
    ...(input.deviceModel ? { device_model: input.deviceModel.slice(0, 120) } : {}),
    ...(input.osVersion ? { os_version: input.osVersion.slice(0, 60) } : {}),
    ...(summary ? { exception: summary.exception, top_frames: summary.frames } : {}),
  };
  // A fatal ticket announces its group the first time the signature is seen
  // fatally, even if non-fatal tickets came first; a non-fatal ticket only
  // when the signature has never been seen at all.
  // Only tickets up to this one count: when a later ticket of the group was
  // decided first (its symbolication finished sooner), this one is still the
  // group's first and its new_group collapses into the same event id rather
  // than being announced again as new in version.
  const prior = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM feedback_tickets t
     WHERE app_id = ?1 AND signature = ?2 AND id != ?3 AND created_at <= ?4
       ${nonFatal ? "" : `AND NOT (kind = 'crash' AND ${NON_FATAL_CRASH_SQL})`}
       AND ${feedbackBuildScopeClause("standard")}`,
  )
    .bind(appId, signature, ticketId, createdAt)
    .first<{ n: number }>();
  if ((prior?.n ?? 0) === 0) {
    // A new group is also the first of its signature in this version, so it
    // is announced once, as a new group, not a second time as new in version.
    await emitWebhookEvent(env, {
      orgId,
      appId,
      event: `${eventPrefix}:new_group`,
      // A signature is first seen once, so (app, signature) is the
      // occurrence. This also makes concurrent decisions that both read
      // prior.n === 0 collapse instead of double-notifying.
      eventId: `${eventPrefix}:new_group:${nonFatal ? "non_fatal:" : ""}${appId}:${signature}`,
      body: base,
    });
    // When a later ticket of another version announced the group first (its
    // symbolication finished sooner), the event above collapsed into that
    // one, so this version has not been announced yet. Only decided tickets
    // count: one still pending has announced nothing.
    if (kind === "crash" && !nonFatal && versionCode !== null) {
      const others = await env.DB.prepare(
        `SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN version_code = ?4 THEN 1 ELSE 0 END), 0) AS in_version
         FROM feedback_tickets t
         WHERE app_id = ?1 AND signature = ?2 AND id != ?3
           AND crash_alert_pending_since IS NULL
           AND kind = 'crash' AND NOT ${NON_FATAL_CRASH_SQL}
           AND ${feedbackBuildScopeClause("standard")}`,
      )
        .bind(appId, signature, ticketId, versionCode)
        .first<{ n: number; in_version: number }>();
      if ((others?.n ?? 0) > 0 && (others?.in_version ?? 0) === 0) {
        await emitWebhookEvent(env, {
          orgId,
          appId,
          event: "crash:new_in_version",
          eventId: `crash:new_in_version:${appId}:${versionCode}:${signature}`,
          body: base,
        });
      }
    }
    return;
  }
  // The first fatal crash of an existing signature in a version: a release
  // regression even when the signature is old (a generic native signal such
  // as "SIGSEGV@" was seen long ago, so it is never a new group). Once per
  // (app, version, signature).
  if (kind === "crash" && !nonFatal && versionCode !== null) {
    const inVersion = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM feedback_tickets t
       WHERE app_id = ?1 AND signature = ?2 AND version_code = ?3 AND id != ?4
         AND created_at <= ?5
         AND kind = 'crash' AND NOT ${NON_FATAL_CRASH_SQL}
         AND ${feedbackBuildScopeClause("standard")}`,
    )
      .bind(appId, signature, versionCode, ticketId, createdAt)
      .first<{ n: number }>();
    if ((inVersion?.n ?? 0) === 0) {
      await emitWebhookEvent(env, {
        orgId,
        appId,
        event: "crash:new_in_version",
        eventId: `crash:new_in_version:${appId}:${versionCode}:${signature}`,
        body: base,
      });
    }
  }
  // Non-fatal crashes are grouped and announced once, but never counted as a spike.
  if (nonFatal) return;
  // The hour up to this ticket, so a decision made late (by the sweep) counts
  // what had arrived by then, not what arrived since. A spike is about reports:
  // one device crash-looping still alerts. The device count is shown so the
  // reader can tell. A ticket with no device id counts as its own device.
  const recent = await env.DB.prepare(
    `SELECT COUNT(*) AS n, COUNT(DISTINCT COALESCE(device_id, 'ticket:' || id)) AS devices
     FROM feedback_tickets t
     WHERE app_id = ?1 AND signature = ?2 AND created_at >= ?3 AND created_at <= ?4
       AND NOT (kind = 'crash' AND ${NON_FATAL_CRASH_SQL})
       AND ${feedbackBuildScopeClause("standard")}`,
  )
    .bind(appId, signature, createdAt - 60 * 60 * 1000, createdAt)
    .first<{ n: number; devices: number }>();
  const hourCount = recent?.n ?? 0;
  if (hourCount === 10 || hourCount === 50 || hourCount === 100) {
    await emitWebhookEvent(env, {
      orgId,
      appId,
      event: `${eventPrefix}:spike`,
      // The threshold alone is not enough: this fires only when the hourly
      // count is exactly 10/50/100, so a later hour returning to 10 is a
      // genuine second outbreak. Without the hour bucket that one collides
      // with the earlier key and is silently dropped.
      eventId: `${eventPrefix}:spike:${appId}:${signature}:${Math.floor(createdAt / 3_600_000)}:${hourCount}`,
      body: { ...base, count_last_hour: hourCount, devices_last_hour: recent?.devices ?? 0 },
    });
  }
}

/** A pending alert older than this lost its in-request run (which ends within 30 s). */
const CRASH_ALERT_SWEEP_AGE_MS = 60_000;
/**
 * Even an alert that waits for its group (a retraced Android exception or an
 * iOS native crash with frames for the dSYM lane) is sent after this long, on
 * the group it has: a symbolication that never settles must not hold the
 * alert forever.
 */
const CRASH_ALERT_MAX_WAIT_MS = 10 * 60_000;
/**
 * A real-time alert this late is noise (the crash is already on the
 * dashboard): the sweep drops it instead of sending it.
 */
const CRASH_ALERT_STALE_MS = 6 * 60 * 60_000;

/**
 * Whether a ticket's crash alert waits for symbolication: only where it can
 * change the group. A retraced Android Java exception (regroupFromRetrace) and
 * an iOS native crash with frames for the dSYM lane (regroupFromDsym) can;
 * Android native signals, HarmonyOS, ANRs and system kills keep the signature
 * they arrived with, so their alert never waits.
 */
/**
 * A crash recorded from a signal handler. The Android SDK reports
 * `crash_reason=native_signal`, the iOS SDK `crash_reason=signal`.
 */
export function isSignalCrash(metadata: Record<string, unknown>): boolean {
  const reason = metadata["crash_reason"];
  return reason === "native_signal" || reason === "signal";
}

/**
 * How far apart the two reports of one uncaught NSException are (see
 * findAbortExceptionPair). The SIGABRT report's crash_at is cut to whole
 * seconds; the abort follows the exception handler within milliseconds.
 */
const ABORT_AFTER_EXCEPTION_WINDOW_MS = 5_000;
/** Both reports are uploaded in the same pass, from the same address. */
const ABORT_AFTER_EXCEPTION_LOOKBACK_MS = 60 * 60_000;

function crashAtMillis(metadata: Record<string, unknown>): number | null {
  const raw = metadata["crash_at"];
  const value = typeof raw === "number" ? raw : typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw) : NaN;
  return Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * The other report of the same uncaught NSException, when this iOS crash is
 * one of a pair. The iOS SDK's NSUncaughtExceptionHandler records the
 * exception; the abort() that follows raises SIGABRT, which its signal handler
 * records too. Same device, same build, crash_at within
 * ABORT_AFTER_EXCEPTION_WINDOW_MS. For a SIGABRT report, `duplicateOf` is the
 * exception's ticket; for an exception report, `abortTicketIds` are the open
 * SIGABRT tickets to close as its duplicates.
 */
export async function findAbortExceptionPair(
  env: Env,
  appId: string,
  clientIpHash: string,
  metadata: Record<string, unknown>,
  signature: string | null,
  now = Date.now(),
): Promise<{ duplicateOf: string | null; abortTicketIds: string[] } | null> {
  const isException = metadata["crash_reason"] === "uncaught_exception";
  const isAbort = isSignalCrash(metadata) && Boolean(signature?.startsWith("SIGABRT@"));
  if (!isException && !isAbort) return null;
  const deviceId = metadata["device_id"] == null ? "" : String(metadata["device_id"]).slice(0, 200);
  const crashAt = crashAtMillis(metadata);
  if (!deviceId || crashAt === null) return null;
  const versionCode = metadata["version_code"] == null ? null : Number(metadata["version_code"]);
  const { results } = await env.DB.prepare(
    `SELECT id, status, signature, metadata_json FROM feedback_tickets
     WHERE app_id = ?1 AND client_ip_hash = ?2 AND created_at >= ?3
       AND kind = 'crash' AND device_id = ?4
       AND json_valid(metadata_json)
       AND json_extract(metadata_json, '$.crash_reason') = ?5
     ORDER BY created_at DESC LIMIT 20`,
  ).bind(appId, clientIpHash, now - ABORT_AFTER_EXCEPTION_LOOKBACK_MS, deviceId,
    isException ? "signal" : "uncaught_exception")
    .all<{ id: string; status: string; signature: string | null; metadata_json: string }>();
  const matches = (results ?? []).filter((row) => {
    let other: Record<string, unknown>;
    try {
      other = JSON.parse(row.metadata_json);
    } catch {
      return false;
    }
    const otherAt = crashAtMillis(other);
    if (otherAt === null || Math.abs(otherAt - crashAt) > ABORT_AFTER_EXCEPTION_WINDOW_MS) return false;
    if (versionCode !== null && other["version_code"] != null && Number(other["version_code"]) !== versionCode) return false;
    return isException ? Boolean(row.signature?.startsWith("SIGABRT@")) : true;
  });
  if (matches.length === 0) return null;
  if (isAbort) return { duplicateOf: matches[0]!.id, abortTicketIds: [] };
  return { duplicateOf: null, abortTicketIds: matches.filter((row) => row.status === "open").map((row) => row.id) };
}

/**
 * Close SIGABRT tickets reported before the uncaught exception they end as
 * its duplicates, and drop the crash alert they still owe. A ticket someone
 * already triaged is left alone.
 */
async function closeAbortDuplicates(
  env: Env,
  appId: string,
  exceptionTicketId: string,
  abortTicketIds: string[],
  now: number,
): Promise<void> {
  for (const id of abortTicketIds) {
    await env.DB.prepare(
      `UPDATE feedback_tickets
       SET status = 'closed', closure_reason = 'duplicate', duplicate_of_ticket_id = ?1,
           closure_source = 'system', crash_alert_pending_since = NULL, updated_at = ?2
       WHERE app_id = ?3 AND id = ?4 AND status = 'open'`,
    ).bind(exceptionTicketId, now, appId, id).run();
  }
}

/**
 * The Hands SDK's own image: its signal handler is the top frame of every
 * native crash it records, so it never says what crashed.
 */
const HANDS_SDK_IMAGES = new Set(["Hands"]);

/**
 * Kotlin/Native's own frames between a `throw` nobody caught and abort(). They
 * are linked into the app, so they resolve like app code, and they are the same
 * for every unhandled Kotlin exception: grouping on one of them merges all of
 * an app's Kotlin crashes.
 */
const KOTLIN_UNHANDLED_EXCEPTION_FRAME =
  /^ThrowException$|\bExceptionObjHolder::Throw\(|\bterminateWithUnhandledException\(|\bTerminateHandler::/;

/**
 * A coroutine Job finishing. It rethrows whatever a completion handler threw,
 * so its frames are the same for every such crash; who completed or cancelled
 * the job is below them.
 */
const COROUTINE_JOB_FRAME = /^kfun:kotlinx\.coroutines\.JobSupport[.#]/;
/** The library's own wrappers that lead to it, such as CoroutineScope.cancel(). */
const COROUTINE_LIBRARY_FRAME = /^kfun:kotlinx\.coroutines[.#]/;

interface SymbolicatedFrame {
  image: string;
  /** "fn (file:line)", the innermost inlined function. */
  resolved?: string | null | undefined;
  /** The function `resolved` was inlined into; absent from older container images. */
  function?: string | null | undefined;
}

/**
 * The function of the first frame, in crash order, that dSYM symbolication
 * resolved in an image other than the Hands SDK's. System libraries ship no
 * dSYM, so their frames never resolve. "kfun:a.B.c#internal (B.kt:34)" ->
 * "kfun:a.B.c#internal". A frame counts as the function it was compiled into,
 * not a helper inlined there: the helper is the same for all its callers.
 * Kotlin's unhandled-exception frames are passed over for the frame that threw;
 * when only the program's entry point is left below them, the first of them is
 * the best name there is. A coroutine Job that rethrew is passed over the same
 * way. Null when no frame resolved.
 */
export function firstSymbolicatedAppFrame(
  frames: SymbolicatedFrame[],
): string | null {
  let unhandledException: string | null = null;
  let job: string | null = null;
  for (const frame of frames) {
    const image = frame.image.split("/").pop() ?? "";
    if (HANDS_SDK_IMAGES.has(image)) continue;
    const resolved = (frame.resolved ?? "").trim();
    if (!resolved || resolved.startsWith("??")) continue;
    const fn = (frame.function ?? resolved.replace(/ \([^()]*\)$/, "")).trim();
    if (!fn || fn.startsWith("??")) continue;
    if (KOTLIN_UNHANDLED_EXCEPTION_FRAME.test(fn)) {
      unhandledException ??= fn;
      continue;
    }
    if (unhandledException && (job ? COROUTINE_LIBRARY_FRAME : COROUTINE_JOB_FRAME).test(fn)) {
      job ??= fn;
      continue;
    }
    if (unhandledException && fn === "main") break;
    return fn;
  }
  return job ?? unhandledException;
}

/** Kotlin's and Compose's own packages: below an app's code in any stack, never what an app got wrong. */
const KOTLIN_FRAMEWORK_FRAME = /^kfun:(?:kotlin|kotlinx|androidx|org\.jetbrains)\./;
/**
 * Constructors and check helpers that throw on behalf of their caller. Building
 * Compose Constraints from sizes that do not fit is the caller's mistake too.
 */
const KOTLIN_THROW_HELPER_FRAME =
  /^kfun:(?:kotlin\.|androidx\.collection\.internal#|androidx\.compose\.[\w.]+\.internal#|androidx\.compose\.ui\.unit(?:\.Constraints(?:\.Companion)?)?#(?:\w*Constraints\b|copy\b|fixed))|#<init>|#throw[A-Z]/;

/**
 * The function to group an unhandled Kotlin exception by, from the stack trace
 * of the exception itself: the app's own function nearest to the throw, or the
 * function that threw when the app has none in the trace. Lambdas and inlined
 * copies count as the function they are in; their numbers change with
 * unrelated edits. Null when nothing resolved.
 */
export function unhandledExceptionFrame(frames: SymbolicatedFrame[]): string | null {
  let thrower: string | null = null;
  let job: string | null = null;
  for (const frame of frames) {
    const fn = (frame.function ?? (frame.resolved ?? "").replace(/ \([^()]*\)$/, "")).trim();
    if (!fn.startsWith("kfun:")) continue;
    if (!KOTLIN_FRAMEWORK_FRAME.test(fn)) return fn.replace(/\$\$inlined\$.*$|\$\d+\b.*$/, "") || fn;
    if (KOTLIN_THROW_HELPER_FRAME.test(fn)) continue;
    if (!thrower && (job ? COROUTINE_LIBRARY_FRAME : COROUTINE_JOB_FRAME).test(fn)) job ??= fn;
    else thrower ??= fn;
  }
  return thrower ?? job;
}

/**
 * Regroup an iOS native crash under its first symbolicated app frame: the SDK
 * can only name the signal ("SIGSEGV@"), which lumps every native crash of an
 * app into one group. A recorded unhandled exception is grouped by its own
 * stack trace instead. Like regroupFromRetrace, the group is settled before
 * the crash alert is decided.
 */
export async function regroupFromDsym(
  env: Env,
  appId: string,
  ticketId: string,
  frames: SymbolicatedFrame[],
  exceptionFrames: SymbolicatedFrame[] = [],
) {
  const ticket = await env.DB.prepare(
    `SELECT signature, metadata_json FROM feedback_tickets WHERE app_id = ?1 AND id = ?2`,
  ).bind(appId, ticketId).first<{ signature: string | null; metadata_json: string | null }>();
  if (!ticket?.signature || ticket.signature === BACKGROUND_SYSTEM_KILL_SIGNATURE) return;
  let metadata: Record<string, unknown> = {};
  try {
    metadata = JSON.parse(ticket.metadata_json ?? "{}");
  } catch {
    return;
  }
  if (!isSignalCrash(metadata)) return;
  const fn = unhandledExceptionFrame(exceptionFrames) ?? firstSymbolicatedAppFrame(frames);
  if (!fn) return;
  const signal = ticket.signature.split("@")[0] || "UnknownSignal";
  const next = `${signal}@${fn}`.slice(0, 300);
  if (next === ticket.signature) return;
  await env.DB.prepare(
    `UPDATE feedback_tickets SET signature = ?1 WHERE app_id = ?2 AND id = ?3`,
  ).bind(next, appId, ticketId).run();
}

export function crashAlertWaitsForSymbolication(
  platform: string | null | undefined,
  metadata: Record<string, unknown>,
): boolean {
  if (platform === "ios") {
    return isSignalCrash(metadata)
      && parseBinaryImages(metadata["crash_binary_images"]).length > 0
      && parseCrashFrames(metadata["crash_frames"]).length > 0;
  }
  if (platform != null && platform !== "android") return false;
  if (crashTypeOf(metadata) !== "exception") return false;
  return metadata["crash_reason"] !== "signal";
}
const CRASH_ALERT_SWEEP_BATCH = 20;
/** At most this many symbolication runs per alert sweep. */
const CRASH_ALERT_SWEEP_RERUNS = 3;

/**
 * Cron safety net for crash alerts whose background run was cut short (the
 * Worker keeps waitUntil work for 30 s after the response; a slow retrace can
 * outlast it, and a symbolication that runs out of memory kills it).
 *
 * Alerts that do not wait for their group (see
 * crashAlertWaitsForSymbolication), and any alert pending longer than
 * CRASH_ALERT_MAX_WAIT_MS, are decided first, for the whole batch, before any
 * symbolication is re-run: re-running it is what can fail or kill this
 * invocation, and alerts must not depend on it. A decided alert clears its
 * pending mark, so the sweep re-symbolicates such a ticket at most once. The
 * rest finish symbolication first, so their decision is made on the final group.
 */
export async function sweepPendingCrashAlerts(env: Env, now = Date.now()): Promise<number> {
  const { results } = await env.DB.prepare(
    `SELECT t.id, t.app_id, t.version_code, t.metadata_json, t.symbolication_status,
            t.crash_alert_pending_since, a.platform
     FROM feedback_tickets t JOIN apps a ON a.id = t.app_id
     WHERE t.crash_alert_pending_since IS NOT NULL AND t.crash_alert_pending_since <= ?1
     ORDER BY t.crash_alert_pending_since
     LIMIT ?2`,
  ).bind(now - CRASH_ALERT_SWEEP_AGE_MS, CRASH_ALERT_SWEEP_BATCH).all<{
    id: string; app_id: string; version_code: number | null; metadata_json: string | null;
    symbolication_status: string | null; crash_alert_pending_since: number; platform: string | null;
  }>();
  const tickets = (results ?? []).map((t) => {
    let metadata: Record<string, unknown> = {};
    try {
      metadata = JSON.parse(t.metadata_json || "{}") as Record<string, unknown>;
    } catch {
      metadata = {};
    }
    const decideFirst = !crashAlertWaitsForSymbolication(t.platform, metadata)
      || t.crash_alert_pending_since <= now - CRASH_ALERT_MAX_WAIT_MS;
    return { ...t, metadata, decideFirst, stale: false };
  });
  for (const t of tickets) {
    if (t.crash_alert_pending_since <= now - CRASH_ALERT_STALE_MS) {
      console.warn(`[crash-alert] dropped stale pending alert for ticket ${t.id}`);
      await env.DB.prepare(
        "UPDATE feedback_tickets SET crash_alert_pending_since = NULL WHERE id = ?1",
      ).bind(t.id).run();
      t.decideFirst = false;
      t.stale = true;
      continue;
    }
    if (t.decideFirst) await decideCrashAlert(env, t.id);
  }
  let reruns = 0;
  // Re-run slots go first to alerts still waiting for their group.
  const byNeed = [...tickets].sort((a, b) => Number(a.decideFirst || a.stale) - Number(b.decideFirst || b.stale));
  for (const t of byNeed) {
    if (t.symbolication_status === null || t.symbolication_status === "pending") {
      // Each re-run can take most of a minute (a cold container fetching a
      // dSYM). Past the cap, a waiting alert stays pending for the next sweep,
      // or is decided on its group once CRASH_ALERT_MAX_WAIT_MS has passed.
      if (reruns >= CRASH_ALERT_SWEEP_RERUNS) continue;
      reruns += 1;
      const log = await env.DB.prepare(
        "SELECT r2_key FROM feedback_attachments WHERE ticket_id = ?1 ORDER BY created_at, id LIMIT 1",
      ).bind(t.id).first<{ r2_key: string }>();
      await dispatchSymbolication(
        env,
        { id: t.app_id, platform: t.platform },
        t.id,
        t.version_code,
        t.metadata,
        log?.r2_key ?? null,
      ).catch(() => {});
    }
    if (!t.decideFirst && !t.stale) await decideCrashAlert(env, t.id);
  }
  return tickets.length;
}

/** A symbolication run is retried once it has been pending this long. */
const SYMBOLICATION_RETRY_AGE_MS = 15 * 60_000;
/** Tickets older than this are not retried: a run that keeps dying stops costing container time. */
const SYMBOLICATION_RETRY_WINDOW_MS = 6 * 60 * 60_000;
/** Each retry can take most of a minute (a cold container fetching a dSYM); keep the batch small. */
const SYMBOLICATION_RETRY_BATCH = 3;

/**
 * Cron safety net for symbolication itself. sweepPendingCrashAlerts re-runs
 * symbolication only for tickets whose alert is still pending; once the alert
 * is decided (a crash whose group symbolication cannot change, or any alert
 * past CRASH_ALERT_MAX_WAIT_MS), a run that the 30 s waitUntil limit cut short
 * left the ticket in "pending" for good. The first crash in a new iOS version hits this: a cold container
 * fetching a ~130 MB dSYM outlasts the limit. A run that completes or fails
 * settles on a terminal status, so only cut-short runs are picked up here;
 * each retry restarts the pending clock (resetSymbolication).
 */
export async function sweepStuckSymbolication(env: Env, now = Date.now()): Promise<number> {
  const { results } = await env.DB.prepare(
    `SELECT t.id, t.app_id, t.version_code, t.metadata_json, a.platform
     FROM feedback_tickets t JOIN apps a ON a.id = t.app_id
     WHERE t.kind IN ('crash', 'error')
       AND t.symbolication_status = 'pending'
       AND t.crash_alert_pending_since IS NULL
       AND COALESCE(t.symbolicated_at, t.created_at) <= ?1
       AND t.created_at >= ?2
     ORDER BY t.created_at
     LIMIT ?3`,
  ).bind(now - SYMBOLICATION_RETRY_AGE_MS, now - SYMBOLICATION_RETRY_WINDOW_MS, SYMBOLICATION_RETRY_BATCH).all<{
    id: string; app_id: string; version_code: number | null; metadata_json: string | null; platform: string | null;
  }>();
  const tickets = results ?? [];
  for (const t of tickets) {
    let metadata: Record<string, unknown> = {};
    try {
      metadata = JSON.parse(t.metadata_json || "{}") as Record<string, unknown>;
    } catch {
      metadata = {};
    }
    const log = await env.DB.prepare(
      "SELECT r2_key FROM feedback_attachments WHERE ticket_id = ?1 ORDER BY created_at, id LIMIT 1",
    ).bind(t.id).first<{ r2_key: string }>();
    await dispatchSymbolication(
      env,
      { id: t.app_id, platform: t.platform },
      t.id,
      t.version_code,
      metadata,
      log?.r2_key ?? null,
    ).catch(() => {});
  }
  return tickets.length;
}

type CrashMergeInput = {
  app: FeedbackApp;
  kind: string;
  clientSubmissionId: string | null;
  metadata: Record<string, unknown>;
  attachmentRows: Array<{
    r2Key: string;
    filename: string;
    contentType: string | null;
    sizeBytes: number;
    inlineFile?: File;
  }>;
  reporterId: string;
};

const MERGEABLE_KINDS = new Set(["crash", "error"]);

/** Fields that classify and group a crash; native evidence decides them. */
const CRASH_CLASSIFICATION_KEYS = [
  "crash_type",
  "crash_reason",
  "crash_exception_class",
  "exception_class",
  "crash_top_frame",
  "top_frame",
  "crash_fatal",
] as const;
const MAX_MERGE_RECORDS = 5;
const MAX_MERGE_CONFLICT_BYTES = 8 * 1024;
/** Room past MAX_ATTACHMENTS kept for a native record and its tombstone. */
const NATIVE_MERGE_ATTACHMENT_RESERVE = 2;

/** The build a report names, read as a submission reads it (version_name, then fallback_version_name). */
export function metadataVersion(metadata: Record<string, unknown>): { versionName: string | null; versionCode: number | null } {
  const text = (key: string): string | null => {
    const value = metadata[key];
    if (value === undefined || value === null) return null;
    return String(value).slice(0, 200) || null;
  };
  const code = (raw: unknown): number | null => {
    if (typeof raw === "number" && Number.isFinite(raw)) return Math.trunc(raw);
    if (typeof raw === "string" && /^\d+$/.test(raw.trim())) return Math.trunc(Number(raw.trim()));
    return null;
  };
  return {
    versionName: text("version_name") ?? text("fallback_version_name"),
    versionCode: code(metadata["version_code"]) ?? code(metadata["fallback_version_code"]),
  };
}

function isNativeCrashMetadata(metadata: Record<string, unknown>): boolean {
  return metadata["crash_reason"] === "native_signal" && metadata["crash_native_frames"] !== undefined;
}

/**
 * Two different crash reports under one explicit client submission_id are one
 * event seen from two sides only when exactly one of them is the SDK's native
 * crash record (the other being the app's own exit report), or when both are
 * the same native record resent. Those merge; derived system-kill ids, every
 * other kind and every other pairing keep the strict replay/409 contract.
 */
function canMergeCrashSubmission(existing: FeedbackSubmissionRow, input: CrashMergeInput): boolean {
  return Boolean(input.clientSubmissionId)
    && MERGEABLE_KINDS.has(existing.kind)
    && MERGEABLE_KINDS.has(input.kind)
    && existing.reporter_id === (input.reporterId || null);
}

function sameJson(a: unknown, b: unknown): boolean {
  return stableJson(a) === stableJson(b);
}

/**
 * Merge a later crash submission into the ticket that owns its submission_id.
 * Returns null when the pair is not one event seen from two sides (see
 * canMergeCrashSubmission); the caller then answers 409.
 *
 * - Native evidence wins classification: whichever side is the native record
 *   supplies crash_type/reason/exception/top frame, and the ticket's signature
 *   is recomputed from it. Every other field from both sides is kept.
 * - A conflicting value never disappears: the losing side's values are kept in
 *   the ticket's `crash_merge` metadata, with any attachment dropped at the cap.
 * - A ticket that was auto-closed as a background system kill and is no longer
 *   one is reopened, and its crash alerts fire as for a new crash.
 * - Attachments not already on the ticket (same filename and size) are added;
 *   the native side may exceed the ticket limit by its record and tombstone.
 * - Re-sending the same merge changes nothing.
 *
 * Only a trusted reporter that owns the ticket is told its id; an anonymous
 * caller learns that the merge happened, never which ticket it joined.
 */
async function mergeCrashSubmission(
  c: Context<{ Bindings: Env }>,
  existing: FeedbackSubmissionRow,
  input: CrashMergeInput,
): Promise<Response | null> {
  const { app } = input;
  const now = Date.now();
  const current = await c.env.DB.prepare(
    `SELECT metadata_json, status, closure_reason, signature, message, version_name, version_code
     FROM feedback_tickets WHERE app_id = ?1 AND id = ?2`,
  ).bind(app.id, existing.id).first<{
    metadata_json: string | null;
    status: string;
    closure_reason: string | null;
    signature: string | null;
    message: string;
    version_name: string | null;
    version_code: number | null;
  }>();
  if (!current) return null;
  let currentMetadata: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(current.metadata_json ?? "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) currentMetadata = parsed;
  } catch {
    // An unreadable stored object is treated as empty.
  }
  // crash_merge is server-owned; a client cannot plant or replace it.
  const incoming = Object.fromEntries(
    Object.entries(input.metadata)
      .filter(([key, value]) => key !== "crash_merge" && value !== null && value !== undefined),
  );
  const existingNative = isNativeCrashMetadata(currentMetadata);
  const incomingNative = isNativeCrashMetadata(incoming);
  const sameNativeRecord = existingNative && incomingNative
    && typeof incoming["crash_process_event_id"] === "string"
    && incoming["crash_process_event_id"] === currentMetadata["crash_process_event_id"];
  if (existingNative === incomingNative && !sameNativeRecord) return null;

  // primary wins conflicts; secondary fills what primary lacks.
  const nativeIncoming = incomingNative && !existingNative;
  const { crash_merge: priorMerges, ...currentFields } = currentMetadata;
  const primary = nativeIncoming ? incoming : currentFields;
  const secondary = nativeIncoming ? currentFields : incoming;
  const merged: Record<string, unknown> = { ...secondary, ...primary };
  if (existingNative !== incomingNative) {
    for (const key of CRASH_CLASSIFICATION_KEYS) {
      if (!(key in primary)) delete merged[key];
    }
  }
  const conflicts: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(secondary)) {
    if (key === "crash_merge") continue;
    if (key in merged && sameJson(merged[key], value)) continue;
    conflicts[key] = value;
  }
  let conflictJson = JSON.stringify(conflicts);
  const conflictsTruncated = conflictJson.length > MAX_MERGE_CONFLICT_BYTES;
  if (conflictsTruncated) conflictJson = "{}";

  // Attachments.
  const limit = MAX_ATTACHMENTS + (incomingNative && !existingNative ? NATIVE_MERGE_ATTACHMENT_RESERVE : 0);
  const added: string[] = [];
  const dropped: string[] = [];
  for (const [index, attachment] of input.attachmentRows.entries()) {
    const duplicate = await c.env.DB.prepare(
      `SELECT 1 AS hit FROM feedback_attachments WHERE ticket_id = ?1 AND filename = ?2 AND size_bytes = ?3`,
    ).bind(existing.id, attachment.filename, attachment.sizeBytes).first<{ hit: number }>();
    if (duplicate) continue;
    const count = await c.env.DB.prepare(
      `SELECT COUNT(*) AS n FROM feedback_attachments WHERE ticket_id = ?1`,
    ).bind(existing.id).first<{ n: number }>();
    if ((count?.n ?? 0) >= limit) {
      dropped.push(attachment.filename);
      continue;
    }
    const id = crypto.randomUUID();
    const r2Key = attachment.inlineFile
      ? `feedback/${app.id}/${existing.id}/merge-${id.slice(0, 8)}-${index}-${attachment.filename}`
      : attachment.r2Key;
    if (attachment.inlineFile) {
      await c.env.APK_BUCKET.put(r2Key, await attachment.inlineFile.arrayBuffer(), {
        httpMetadata: { contentType: attachment.contentType || "application/octet-stream" },
      });
    }
    const inserted = await c.env.DB.prepare(
      `INSERT INTO feedback_attachments
       (id, ticket_id, r2_key, filename, content_type, size_bytes, created_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
       WHERE NOT EXISTS (
         SELECT 1 FROM feedback_attachments
         WHERE ticket_id = ?2 AND filename = ?4 AND size_bytes = ?6
       )
       AND (SELECT COUNT(*) FROM feedback_attachments WHERE ticket_id = ?2) < ?8
       RETURNING id`,
    ).bind(id, existing.id, r2Key, attachment.filename, attachment.contentType, attachment.sizeBytes, now, limit)
      .first<{ id: string }>();
    if (inserted) {
      added.push(attachment.filename);
    } else {
      if (attachment.inlineFile) await c.env.APK_BUCKET.delete(r2Key).catch(() => {});
      dropped.push(attachment.filename);
    }
  }

  const priorRecords: Array<Record<string, unknown>> = Array.isArray(priorMerges) ? priorMerges : [];
  // An attachment already recorded as dropped is not news on a resend.
  const priorDropped = new Set(priorRecords.flatMap((record) =>
    Array.isArray(record?.dropped_attachments) ? record.dropped_attachments as string[] : []));
  const newlyDropped = dropped.filter((name) => !priorDropped.has(name));
  const fieldsChanged = !sameJson(merged, currentFields);
  const changed = fieldsChanged || added.length > 0 || newlyDropped.length > 0;
  if (changed && !sameNativeRecord && priorRecords.length >= MAX_MERGE_RECORDS) {
    // One event has two sides; a ticket that keeps changing under merges is
    // not that, and a known submission_id must not be an unmetered write path.
    return c.json({ error: "submission_id merge limit reached", code: "submission_merge_limit" }, 409);
  }
  const mergeRecords = priorRecords.slice(-(MAX_MERGE_RECORDS - 1));
  const finalMetadata: Record<string, unknown> = { ...merged };
  if (changed && !sameNativeRecord) {
    mergeRecords.push({
      merged_at: now,
      precedence: nativeIncoming ? "incoming_native" : "existing_native",
      conflicts: JSON.parse(conflictJson),
      ...(conflictsTruncated ? { conflicts_truncated: true } : {}),
      ...(newlyDropped.length > 0 ? { dropped_attachments: newlyDropped } : {}),
    });
  }
  if (mergeRecords.length > 0) finalMetadata["crash_merge"] = mergeRecords;

  const kind = existing.kind;
  const signature = crashSignature(finalMetadata);
  const wasBackgroundKill = current.signature === BACKGROUND_SYSTEM_KILL_SIGNATURE;
  const backgroundKill = isBackgroundSystemKill(finalMetadata);
  const nextSignature = backgroundKill ? BACKGROUND_SYSTEM_KILL_SIGNATURE : signature;
  // A ticket closed at intake as a routine system kill reopens when the merged
  // record shows the app's own failure after all.
  const wasRoutineKill = wasBackgroundKill || isRoutineSystemKill(currentMetadata);
  const reopen = wasRoutineKill && !isRoutineSystemKill(finalMetadata)
    && current.status === "closed" && current.closure_reason === "not_planned";

  // The build comes from whichever side reported it: an SDK native record has
  // no crash-time version, the app's exit report does. Fill an empty build;
  // never replace one already on the ticket.
  const mergedVersion = metadataVersion(finalMetadata);
  if (changed) {
    const updated = await c.env.DB.prepare(
      `UPDATE feedback_tickets
       SET metadata_json = ?1, signature = ?2, updated_at = ?3,
           status = CASE WHEN ?4 THEN 'open' ELSE status END,
           closure_reason = CASE WHEN ?4 THEN NULL ELSE closure_reason END,
           closure_source = CASE WHEN ?4 THEN NULL ELSE closure_source END,
           version_name = COALESCE(version_name, ?8),
           version_code = COALESCE(version_code, ?9)
       WHERE app_id = ?5 AND id = ?6 AND metadata_json IS ?7
       RETURNING id`,
    ).bind(
      JSON.stringify(finalMetadata),
      nextSignature,
      now,
      reopen ? 1 : 0,
      app.id,
      existing.id,
      current.metadata_json,
      mergedVersion.versionName,
      mergedVersion.versionCode,
    ).first<{ id: string }>();
    if (!updated) {
      // A concurrent merge rewrote the ticket first; the client retries and
      // its next attempt merges against the new state.
      return c.json({ error: "ticket changed during merge; retry", code: "submission_merge_conflict" }, 503);
    }
  }

  let symbolicating: Promise<void> | undefined;
  if (fieldsChanged && finalMetadata["crash_native_frames"] !== undefined && !existingNative) {
    const run = async () => {
      const first = await c.env.DB.prepare(
        `SELECT r2_key FROM feedback_attachments WHERE ticket_id = ?1 ORDER BY created_at, id LIMIT 1`,
      ).bind(existing.id).first<{ r2_key: string }>();
      await dispatchSymbolication(
        c.env,
        { id: app.id, platform: app.platform },
        existing.id,
        current.version_code ?? mergedVersion.versionCode,
        finalMetadata,
        first?.r2_key ?? null,
      );
    };
    symbolicating = run().catch(() => {});
    try {
      c.executionCtx.waitUntil(symbolicating);
    } catch {
      // no execution context (tests): the promise still runs
    }
  }

  // Alerts follow the merged classification: a new signature (or a ticket that
  // stopped being a background kill) is announced as any new crash would be.
  // Apps that separate external builds decide that at submission time; a merge
  // does not re-derive it, so it stays quiet rather than alert on one.
  const alertsAllowed = !(app.platform === "ios" && app.feedback_origin_filter_enabled === 1);
  if (
    alertsAllowed && changed && app.org_id && nextSignature && !backgroundKill
    && nextSignature !== current.signature
  ) {
    // Owed once the merged ticket's group is final: after the native
    // symbolication started above, if any.
    await c.env.DB.prepare(
      "UPDATE feedback_tickets SET crash_alert_pending_since = ?1 WHERE id = ?2",
    ).bind(now, existing.id).run();
    const waitFor = crashAlertWaitsForSymbolication(app.platform, finalMetadata)
      ? (symbolicating ?? Promise.resolve())
      : Promise.resolve();
    const decide = waitFor
      .then(() => decideCrashAlert(c.env, existing.id))
      .catch(() => {});
    try {
      c.executionCtx.waitUntil(decide);
    } catch {
      await decide;
    }
  }
  if (alertsAllowed && changed && wasBackgroundKill && !backgroundKill && app.org_id && !existing.reporter_id) {
    await emitWebhookEvent(c.env, {
      orgId: app.org_id,
      appId: app.id,
      event: "feedback:new",
      eventId: `feedback:new:${existing.id}`,
      body: {
        ticket_id: existing.id,
        app_slug: app.slug,
        kind,
        message: current.message.slice(0, 500),
        version_name: current.version_name ?? mergedVersion.versionName,
        version_code: current.version_code ?? mergedVersion.versionCode,
        attachments: added.length,
        reporter_id: null,
        reporter_integration_id: null,
        author_actor: null,
      },
    }).catch(() => {});
  }

  const disclose = Boolean(input.reporterId) && existing.reporter_id === input.reporterId;
  return c.json({
    ...(disclose ? { id: existing.id } : {}),
    merged: true,
    reopened: reopen,
    attachments_added: added.length,
    attachments_dropped: dropped.length,
    idempotent_replay: !changed,
  }, 200);
}

/**
 * Whether a report under an existing ticket's submission_id is a resend of the
 * system kill that ticket already records: same reporter, same
 * `crash_exit_event_id`. The SDK reads memory, disk and uptime on every send,
 * so a resend after a lost response never matches the first fingerprint.
 */
async function isSameSystemKillExit(
  db: D1Database,
  appId: string,
  existing: FeedbackSubmissionRow,
  metadata: Record<string, unknown>,
  reporterId: string,
): Promise<boolean> {
  if (!MERGEABLE_KINDS.has(existing.kind) || existing.reporter_id !== (reporterId || null)) return false;
  const incomingExit = await systemKillExitSubmissionId(metadata);
  if (!incomingExit) return false;
  const row = await db.prepare(
    "SELECT metadata_json FROM feedback_tickets WHERE app_id = ?1 AND id = ?2",
  ).bind(appId, existing.id).first<{ metadata_json: string | null }>();
  try {
    const stored = JSON.parse(row?.metadata_json ?? "null");
    return Boolean(stored) && typeof stored === "object"
      && (await systemKillExitSubmissionId(stored)) === incomingExit;
  } catch {
    return false;
  }
}

/**
 * 409 for a submission_id that already created a ticket with a different
 * fingerprint. Callers must have already verified that the existing ticket
 * belongs to the requesting reporter. The existing ticket id is disclosed only
 * to an authenticated trusted reporter identity (X-Hands-Reporter-Id with a
 * feedback:write token); anonymous submissions never receive it, because the
 * submission_id alone is not proof of authorship.
 */
function submissionPayloadMismatch(
  c: Context<{ Bindings: Env }>,
  existing: { id: string; reporter_id: string | null },
  reporterId: string,
) {
  const sameTrustedReporter = Boolean(reporterId) && existing.reporter_id === reporterId;
  return c.json({
    error: "submission_id already used with a different payload",
    code: "submission_payload_mismatch",
    ...(sameTrustedReporter ? { id: existing.id } : {}),
  }, 409);
}

type FeedbackSubmissionRow = {
  id: string;
  kind: string;
  submission_fingerprint: string | null;
  reporter_id: string | null;
  version_code: number | null;
};

async function findFeedbackSubmission(
  db: D1Database,
  appId: string,
  submissionId: string,
  reporterIntegrationId: string | null,
) {
  return db.prepare(
    `SELECT id, kind, submission_fingerprint, reporter_id, version_code
     FROM feedback_tickets
     WHERE app_id = ?1 AND submission_id = ?2
       AND reporter_integration_id IS ?3`,
  )
    .bind(appId, submissionId, reporterIntegrationId)
    .first<FeedbackSubmissionRow>();
}

async function feedbackSubmitResponse(
  c: Context<{ Bindings: Env }>,
  app: FeedbackApp,
  ticketId: string,
  httpStatus: 200 | 201,
  idempotentReplay: boolean,
) {
  const ticket = await c.env.DB.prepare(
    `SELECT status, version_name, version_code
     FROM feedback_tickets
     WHERE app_id = ?1 AND id = ?2`,
  )
    .bind(app.id, ticketId)
    .first<{ status: string; version_name: string | null; version_code: number | null }>();
  if (!ticket) return c.json({ error: "feedback ticket not found" }, 500);

  const attachments = await c.env.DB.prepare(
    `SELECT id, filename
     FROM feedback_attachments
     WHERE ticket_id = ?1
     ORDER BY created_at, id`,
  )
    .bind(ticketId)
    .all<FeedbackAttachmentRef>();
  const attachmentRefs = attachments.results.filter(({ id, filename }) => id && filename);
  const attachmentNames = attachmentRefs.map(({ filename }) => filename);

  return c.json(
    {
      id: ticketId,
      status: ticket.status,
      attachments: attachmentNames.length,
      attachment_names: attachmentNames,
      attachment_refs: attachmentRefs,
      reference: feedbackReference(app, {
        ticketId,
        versionName: ticket.version_name,
        versionCode: ticket.version_code,
        attachmentRefs,
      }),
      ticket_url: `${dashboardOrigin(c.env)}/apps/${app.id}/feedback/${ticketId}`,
      idempotent_replay: idempotentReplay,
    },
    httpStatus,
  );
}

function stableJson(value: unknown): string {
  const sort = (entry: unknown): unknown => {
    if (Array.isArray(entry)) return entry.map(sort);
    if (!entry || typeof entry !== "object") return entry;
    return Object.fromEntries(
      Object.entries(entry as Record<string, unknown>)
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([key, child]) => [key, sort(child)]),
    );
  };
  return JSON.stringify(sort(value));
}

const MINIDUMP_MAX_BYTES = 64 * 1024 * 1024; // Crashpad dumps are usually < a few MB

/**
 * Crashpad minidump crash ingest. Electron's built-in crashReporter POSTs a
 * multipart/form-data with the minidump under `upload_file_minidump` plus a
 * flat set of annotation fields (productName, version, and any `extra`/
 * `globalExtra` the SDK set). We store the dump as a crash-ticket attachment,
 * fold every annotation into metadata (product_type from the annotation, see
 * crashProductKind), and fire the
 * minidump symbolication lane against the version's breakpad-symbols asset.
 *
 * Client-key gate: the SDK puts it in the submitURL query (`?client_key=`),
 * which Crashpad preserves, or an X-Quiver-Client-Key header.
 */
/**
 * Which product produced a Crashpad minidump. Closed set: anything absent or
 * unrecognised is Electron, so clients that predate this annotation keep the
 * exact output they had before — the only producer of a non-Electron value is a
 * client that deliberately sends one.
 */
const CRASH_PRODUCT_KINDS = ["electron", "tauri"] as const;
type CrashProductKind = (typeof CRASH_PRODUCT_KINDS)[number];

function crashProductKind(annotated: string | null): CrashProductKind {
  const value = (annotated ?? "").trim().toLowerCase();
  return (CRASH_PRODUCT_KINDS as readonly string[]).includes(value)
    ? (value as CrashProductKind)
    : "electron";
}

/** Human-facing product name for a ticket title. */
const CRASH_PRODUCT_LABEL: Record<CrashProductKind, string> = {
  electron: "Electron",
  tauri: "Tauri",
};

/**
 * Apps whose minidump uploads are discarded without being stored. On macOS,
 * processes started by Raft Desktop inherit its crash handler, so dumps of
 * unrelated programs (with their memory) arrive as Desktop crashes. Remove an
 * app once its uploads only contain its own processes.
 */
export const MINIDUMP_PAUSED_APP_SLUGS: ReadonlySet<string> = new Set<string>();

/**
 * Lowest app version whose minidumps are kept, per app. Raft Desktop limits its
 * crash handler to its own processes from 1.35.0, so earlier dumps (and dumps
 * whose version cannot be read) may still hold other programs' memory and are
 * discarded like a paused app's.
 */
export const MINIDUMP_MIN_VERSION_BY_APP_SLUG: Readonly<Record<string, string>> = {
  "raft-desktop": "1.35.0",
};

/**
 * True when `version` is a plain `major.minor.patch` (optionally with a
 * `-prerelease` or `+build` suffix) at or above `min`. A prerelease of the
 * minimum itself does not count, and anything unparseable is refused.
 */
export function minidumpVersionAllowed(version: string | null, min: string): boolean {
  const parse = (value: string) => {
    const m = /^v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/.exec(value.trim());
    return m ? { parts: [Number(m[1]), Number(m[2]), Number(m[3])], pre: Boolean(m[4]) } : null;
  };
  const have = version ? parse(version) : null;
  const want = parse(min);
  if (!have || !want) return false;
  for (let i = 0; i < 3; i++) {
    const a = have.parts[i] ?? 0;
    const b = want.parts[i] ?? 0;
    if (a !== b) return a > b;
  }
  return !have.pre;
}

function minidumpDiscarded(): Response {
  return new Response("discarded", {
    status: 200,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
}

export async function handlePublicMinidumpSubmit(c: Context<{ Bindings: Env }>) {
  const slug = c.req.param("slug");
  if (!slug) return c.json({ error: "slug required" }, 400);
  const app = await c.env.DB.prepare(
    FEEDBACK_APP_SQL,
  )
    .bind(slug)
    .first<FeedbackApp>();
  if (!app) return c.json({ error: `app '${slug}' not found` }, 404);

  const presented =
    c.req.header("X-Hands-Client-Key") ?? c.req.header("X-Quiver-Client-Key") ?? c.req.query("client_key") ?? "";
  if (!app.client_key || presented !== app.client_key) {
    return c.json({ error: "invalid or missing client key" }, 401);
  }

  if (MINIDUMP_PAUSED_APP_SLUGS.has(app.slug)) {
    // Drop the upload unread and answer 200 so Crashpad does not retry it.
    await c.req.raw.body?.cancel().catch(() => undefined);
    return minidumpDiscarded();
  }

  let form: FormData;
  try {
    form = await readMinidumpForm(c);
  } catch (err) {
    if (err instanceof MinidumpBodyTooLarge) {
      return c.json({ error: `minidump too large (max ${MINIDUMP_MAX_BYTES} bytes)` }, 413);
    }
    return c.json({ error: "multipart/form-data body required" }, 400);
  }

  // Crashpad names the dump field `upload_file_minidump`; accept `minidump` too.
  const dumpEntry = form.get("upload_file_minidump") ?? form.get("minidump");
  if (dumpEntry === null || typeof dumpEntry === "string") {
    return c.json({ error: "missing minidump (upload_file_minidump)" }, 400);
  }
  const dump = dumpEntry as File;
  if (dump.size === 0) {
    return c.json({ error: "missing minidump (upload_file_minidump)" }, 400);
  }
  if (dump.size > MINIDUMP_MAX_BYTES) {
    return c.json({ error: `minidump too large (max ${MINIDUMP_MAX_BYTES} bytes)` }, 413);
  }

  // Every other string field is a Crashpad annotation → metadata. Map the
  // Sentry-electron-style well-known keys to ticket columns.
  const annotations: Record<string, string> = {};
  for (const [key, value] of form.entries()) {
    if (typeof value !== "string") continue;
    if (key === "upload_file_minidump" || key === "minidump") continue;
    annotations[key] = value.slice(0, 2000);
  }
  const pick = (...keys: string[]): string | null => {
    for (const k of keys) {
      const v = annotations[k];
      if (v !== undefined && v !== null && v !== "") return v;
    }
    return null;
  };

  const versionName = pick("version", "app_version", "appVersion", "version_name", "release");
  const minVersion = MINIDUMP_MIN_VERSION_BY_APP_SLUG[app.slug];
  if (minVersion !== undefined && !minidumpVersionAllowed(versionName, minVersion)) {
    // Same answer as a paused app: nothing stored, 200 so Crashpad does not retry.
    return minidumpDiscarded();
  }
  const versionCodeRaw = pick("version_code", "versionCode", "build");
  const versionCode =
    versionCodeRaw && /^\d+$/.test(versionCodeRaw) ? Math.trunc(Number(versionCodeRaw)) : null;
  // Crashpad's own `ptype` names the crashed process (browser / renderer / gpu-process / utility);
  // hands-electron's `process_type` annotation is a static "main" on every dump.
  const processType = pick("ptype", "process_type", "type");
  const productKind = crashProductKind(pick("product_type", "product"));
  const metadata: Record<string, unknown> = {
    ...annotations,
    product_type: productKind,
    process_type: processType,
    crash_platform: pick("platform", "os") ?? productKind,
  };
  const buildOrigin = app.platform === "ios" && app.feedback_origin_filter_enabled === 1
    ? await feedbackSubmissionBuildOrigin(c.env.DB, app.id, metadata)
    : null;

  const clientIp =
    (c.req.raw?.cf as { clientIp?: string } | undefined)?.clientIp ??
    c.req.header("cf-connecting-ip") ??
    "unknown";
  const clientIpHash = await sha256Hex(`feedback:${app.id}:${clientIp}`);
  const recent = await c.env.DB.prepare(
    `SELECT COUNT(*) AS count FROM feedback_tickets
     WHERE app_id = ?1 AND client_ip_hash = ?2 AND created_at > ?3`,
  )
    .bind(app.id, clientIpHash, Date.now() - 3600_000)
    .first<{ count: number }>();
  if ((recent?.count ?? 0) >= DIRECT_RATE_LIMIT_PER_HOUR) {
    return c.json({ error: "too many crash reports; try again later" }, 429);
  }

  const now = Date.now();
  const ticketId = crypto.randomUUID();
  const dumpKey = `feedback/${app.id}/${ticketId}/minidump.dmp`;
  await c.env.APK_BUCKET.put(dumpKey, await dump.arrayBuffer(), {
    httpMetadata: { contentType: "application/x-minidump" },
  });

  const reasonBits = [processType, versionName].filter(Boolean).join(" · ");
  const message =
    `${CRASH_PRODUCT_LABEL[productKind]} crash${reasonBits ? ` (${reasonBits})` : ""}`;

  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO feedback_tickets
       (id, app_id, kind, status, message, contact, version_name, version_code,
        channel, device_id, device_model, os_version, arch, locale,
        metadata_json, client_ip_hash, signature, created_at, updated_at)
       VALUES (?1, ?2, 'crash', 'open', ?3, NULL, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, NULL, ?14, ?15)`,
    ).bind(
      ticketId,
      app.id,
      message,
      versionName,
      versionCode,
      pick("channel", "environment"),
      pick("device_id", "guid"),
      pick("device_model", "model"),
      pick("os_version", "os_release"),
      pick("arch", "cpu_arch"),
      (pick("locale") ?? "").slice(0, 40) || null,
      JSON.stringify(metadata),
      clientIpHash,
      now,
      now,
    ),
    c.env.DB.prepare(
      `INSERT INTO feedback_attachments
       (id, ticket_id, r2_key, filename, content_type, size_bytes, created_at)
       VALUES (?1, ?2, ?3, 'minidump.dmp', 'application/x-minidump', ?4, ?5)`,
    ).bind(crypto.randomUUID(), ticketId, dumpKey, dump.size, now),
  ]);

  // Symbolicate against the version's breakpad-symbols asset (background).
  const target: MinidumpSymbolTarget = {
    versionName,
    versionCode,
    platform: pick("platform"),
    arch: pick("arch", "cpu_arch"),
  };
  const run = () => symbolicateMinidumpCrashTicket(c.env, app.id, ticketId, target, dumpKey);
  try {
    c.executionCtx.waitUntil(run());
  } catch {
    run().catch(() => {});
  }

  if (app.org_id && buildOrigin !== "external") {
    await emitWebhookEvent(c.env, {
      orgId: app.org_id,
      appId: app.id,
      event: "feedback:new",
      eventId: `feedback:new:${ticketId}`,
      body: {
        ticket_id: ticketId,
        app_slug: app.slug,
        kind: "crash",
        message,
        version_name: versionName,
        version_code: versionCode,
        attachments: 1,
        reporter_id: null,
        author_actor: null,
      },
    }).catch(() => {});
  }

  return minidumpAccepted(c, ticketId);
}

/**
 * Crashpad counts an upload as done only on HTTP 200, and records the response
 * body as the report id. Anything else (201 included) is logged as a failed
 * upload and never retried. Callers that ask for JSON get the same id as JSON.
 */
function minidumpAccepted(c: Context<{ Bindings: Env }>, ticketId: string): Response {
  if ((c.req.header("Accept") ?? "").includes("application/json")) {
    return c.json({ id: ticketId, status: "open" }, 200);
  }
  return new Response(ticketId, { status: 200, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

class MinidumpBodyTooLarge extends Error {}

/** Upper bound on a decompressed upload: the dump plus its annotation fields. */
const MINIDUMP_FORM_MAX_BYTES = MINIDUMP_MAX_BYTES + 1024 * 1024;

/**
 * Parse the multipart upload. Electron's crashReporter defaults to
 * `compress: true`, which makes Crashpad gzip the whole multipart body and send
 * `Content-Encoding: gzip`; Workers hands it over still compressed. Inflate it
 * first, capped so a small compressed body cannot expand without bound.
 */
async function readMinidumpForm(c: Context<{ Bindings: Env }>): Promise<FormData> {
  const encoding = (c.req.header("Content-Encoding") ?? "").trim().toLowerCase();
  if (encoding === "" || encoding === "identity") return c.req.formData();
  if (encoding !== "gzip" && encoding !== "x-gzip" && encoding !== "deflate") {
    throw new Error(`unsupported Content-Encoding: ${encoding}`);
  }
  const body = c.req.raw.body;
  if (!body) throw new Error("empty body");
  let total = 0;
  const capped = body
    .pipeThrough(new DecompressionStream(encoding === "deflate" ? "deflate" : "gzip"))
    .pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          total += chunk.byteLength;
          if (total > MINIDUMP_FORM_MAX_BYTES) {
            controller.error(new MinidumpBodyTooLarge());
            return;
          }
          controller.enqueue(chunk);
        },
      }),
    );
  let inflated: ArrayBuffer;
  try {
    inflated = await new Response(capped).arrayBuffer();
  } catch (err) {
    if (err instanceof MinidumpBodyTooLarge || total > MINIDUMP_FORM_MAX_BYTES) throw new MinidumpBodyTooLarge();
    throw err;
  }
  const contentType = c.req.header("Content-Type") ?? "";
  return new Response(inflated, { headers: { "Content-Type": contentType } }).formData();
}

async function reporterAuthorActor(
  env: Env,
  appId: string,
  integrationId: string | null,
  reporterId: string,
): Promise<string | null> {
  if (!integrationId || !reporterId) return null;
  const key = env.FEEDBACK_AUDIT_HMAC_KEY;
  if (!key || !env.FEEDBACK_AUDIT_KEY_VERSION?.trim()) return null;
  const hash = await computeReporterAuditHash({ key, appId, integrationId, reporterId });
  return hash ? `reporter:${hash}` : null;
}

/**
 * The exception the app recorded right before a runtime aborted it (iOS SDK
 * recordUnhandledException): crash_unhandled_type, next to the SIGABRT the
 * signal handler saw.
 */
function unhandledExceptionType(metadata: Record<string, unknown>): string | null {
  const type = metadata["crash_unhandled_type"];
  return typeof type === "string" && type.trim() ? type.trim() : null;
}

/** Signature = "<ExceptionClass>@<top app frame>", trimmed and bounded. */
export function crashSignature(metadata: Record<string, unknown>): string | null {
  // The exception behind an abort says more than its signal, SIGABRT.
  const exc = String(
    unhandledExceptionType(metadata) ?? metadata["crash_exception_class"] ?? metadata["exception_class"] ?? "",
  ).trim();
  const frame = String(metadata["crash_top_frame"] ?? metadata["top_frame"] ?? "").trim();
  if (!exc && !frame) return null;
  // Strip source line numbers from the frame so the same crash groups across
  // builds: "a.b.C.m(File.kt:42)" -> "a.b.C.m".
  const normFrame = normalizeAppleBacktraceLine(frame) ?? frame.replace(/\([^)]*\)/, "").trim();
  return `${exc || "UnknownException"}@${normFrame}`.slice(0, 300);
}

/**
 * An NSException top frame arrives as an Apple backtrace line,
 * "8   iosApp   0x00000001251dc714 $s6iosApp...F + 5152". Its frame index
 * moves with the call depth and its address with ASLR on every launch, so
 * left in the signature every crash opens a new group. Keep the image and the
 * function; keep the offset only when the frame has no symbol name ("iosApp +
 * 177596"), where the image-relative offset is the only stable identity.
 * Null when the frame is not in that form.
 */
export function normalizeAppleBacktraceLine(frame: string): string | null {
  const match = /^\d+\s+(\S+)\s+0x[0-9a-fA-F]+\s+(.+?)(?:\s+\+\s+(\d+))?$/.exec(frame.trim());
  if (!match) return null;
  const image = match[1] ?? "";
  const symbol = match[2] ?? "";
  const offset = match[3];
  const unnamed = symbol === image || /^0x[0-9a-fA-F]+$/.test(symbol);
  if (unnamed) return offset ? `${image} + ${offset}` : image;
  return `${image} ${symbol}`;
}

export type SymbolicationStatus =
  | "pending"
  | "symbolicated"
  | "no_symbols"
  | "unsymbolicated"
  | "failed"
  | "not_applicable";

// Higher rank wins when several lanes touch one ticket (e.g. an Android crash
// with both a Java stack and native frames): a real symbolicated stack must
// never be downgraded to "no_symbols".
const SYMBOLICATION_RANK: Record<SymbolicationStatus, number> = {
  pending: 0,
  not_applicable: 1,
  failed: 2,
  unsymbolicated: 3,
  no_symbols: 4,
  symbolicated: 5,
};

/** Clear a ticket's symbolication fields before a fresh run (ingest or re-run). */
export async function resetSymbolication(env: Env, ticketId: string): Promise<void> {
  const now = Date.now();
  await env.DB.prepare(
    `UPDATE feedback_tickets
     SET symbolication_status = 'pending', symbolicated_stack = NULL,
         symbolicated_at = ?1, updated_at = ?2
     WHERE id = ?3`,
  )
    .bind(now, now, ticketId)
    .run();
}

/**
 * Persist one lane's symbolication result on the ticket — the first-class
 * replacement for the old synthetic `quiver-symbolicate` comments (#136).
 * Appends the labeled block to `symbolicated_stack` (lanes run sequentially, so
 * this read-modify-write is race-free) and raises `symbolication_status` to the
 * best result seen so far.
 */
export async function appendSymbolication(
  env: Env,
  ticketId: string,
  label: string,
  status: SymbolicationStatus,
  text: string | null,
): Promise<void> {
  const now = Date.now();
  const row = await env.DB.prepare(
    "SELECT symbolicated_stack, symbolication_status FROM feedback_tickets WHERE id = ?1",
  )
    .bind(ticketId)
    .first<{ symbolicated_stack: string | null; symbolication_status: string | null }>();
  if (!row) return;
  const prev = (row.symbolication_status as SymbolicationStatus | null) ?? "pending";
  const nextStatus = SYMBOLICATION_RANK[status] >= SYMBOLICATION_RANK[prev] ? status : prev;
  let stack = row.symbolicated_stack;
  if (text && text.trim()) {
    const block = `[${label}]\n${text.trim()}`;
    stack = (stack ? `${stack}\n\n${block}` : block).slice(0, 40_000);
  }
  await env.DB.prepare(
    `UPDATE feedback_tickets
     SET symbolication_status = ?1, symbolicated_stack = ?2, symbolicated_at = ?3, updated_at = ?4
     WHERE id = ?5`,
  )
    .bind(nextStatus, stack, now, now, ticketId)
    .run();
}

/**
 * Best-effort deobfuscation: find the proguard-mapping build asset for the
 * crash's version_code, fetch the crash log, run the container retrace tool,
 * and append the result as an internal comment.
 */
export async function retraceCrashTicket(
  env: Env,
  appId: string,
  ticketId: string,
  versionCode: number | null,
  logR2Key: string,
): Promise<void> {
  try {
    if (versionCode === null) return;
    const mapping = await env.DB.prepare(
      `SELECT ba.r2_key FROM build_assets ba
       JOIN builds b ON b.id = ba.build_id
       WHERE b.app_id = ?1 AND b.version_code = ?2
         AND ba.artifact_kind = 'proguard-mapping'
       ORDER BY ba.created_at DESC LIMIT 1`,
    )
      .bind(appId, versionCode)
      .first<{ r2_key: string }>();
    if (!mapping) {
      await appendSymbolication(
        env,
        ticketId,
        "android-r8",
        "no_symbols",
        `No proguard-mapping asset for version_code ${versionCode}. ` +
          "Publish the build with its R8 mapping (hands builds publish-android --mapping).",
      );
      return;
    }

    const logObj = await env.APK_BUCKET.get(logR2Key);
    if (!logObj) return;
    const logText = retraceInput(await logObj.text());

    // Release mappings run to hundreds of MB: more than a Worker can hold,
    // and far more than one trace needs. With the mapping's class index the
    // Worker reads just the header and the blocks the trace names and sends
    // those inline. Without it, the container streams the whole mapping from a
    // presigned URL once and returns the index for every later retrace.
    const startedAt = Date.now();
    const indexKey = mappingIndexKey(mapping.r2_key);
    const indexObj = await env.APK_BUCKET.get(indexKey).catch(() => null);
    const indexText = indexObj ? await indexObj.text() : null;
    const indexReadAt = Date.now();
    let request: Record<string, unknown> | null = null;
    let inlineBytes = 0;
    if (indexText !== null) {
      const inline = await readIndexedMapping(env, mapping.r2_key, indexText, logText);
      if (inline !== null) {
        request = { mapping: inline, trace: logText };
        inlineBytes = inline.length;
      }
    }
    const blocksReadAt = Date.now();
    if (!request) {
      const mappingUrl = await privateDownloadUrl(
        env,
        { key: mapping.r2_key, filetype: "mapping.txt", contentDisposition: "attachment" },
        3600,
      );
      if (!mappingUrl) {
        await appendSymbolication(env, ticketId, "android-r8", "unsymbolicated",
          "R8 retrace could not read the mapping: R2 presigning is not configured on this server.");
        return;
      }
      request = { mapping_url: mappingUrl, trace: logText, build_index: indexText === null };
    }
    const path = "mapping" in request ? "indexed" : request.build_index ? "stream_build_index" : "stream";

    const { getRandom } = await import("@cloudflare/containers");
    const container = await getRandom(env.APK_PARSER, 1);
    const res = await container.fetch(
      new Request("http://container/retrace", {
        method: "POST",
        body: JSON.stringify(request),
        headers: { "content-type": "application/json" },
        signal: AbortSignal.timeout(900_000),
      }),
    );
    if (!res.ok) {
      const detail = await res.json().catch(() => ({})) as { error?: string; code?: string };
      await appendSymbolication(env, ticketId, "android-r8", "unsymbolicated",
        `R8 retrace failed (${detail.code ?? res.status}): ${String(detail.error ?? "").slice(0, 300)}`);
      return;
    }
    const { retraced, index, classes_kept: classesKept, timing } = (await res.json()) as {
      retraced?: string; index?: unknown; classes_kept?: unknown; timing?: unknown;
    };
    const containerDoneAt = Date.now();
    // Metadata only: no trace, mapping key or ticket content.
    console.info("hands_retrace_timing", JSON.stringify({
      path,
      trace_bytes: logText.length,
      index_bytes: indexText?.length ?? 0,
      inline_bytes: inlineBytes,
      index_read_ms: indexReadAt - startedAt,
      blocks_read_ms: blocksReadAt - indexReadAt,
      container_ms: containerDoneAt - blocksReadAt,
      classes_kept: typeof classesKept === "number" ? classesKept : null,
      container: timing && typeof timing === "object" ? timing : null,
    }));
    if (typeof index === "string" && index.startsWith(`${MAPPING_INDEX_VERSION}\n`)) {
      await env.APK_BUCKET.put(indexKey, index, { httpMetadata: { contentType: "text/plain" } })
        .catch((err: unknown) => console.error(
          `[retrace] could not store mapping index: ${err instanceof Error ? err.message : String(err)}`,
        ));
    }
    if (!retraced || !retraced.trim()) return;

    await appendSymbolication(
      env,
      ticketId,
      "android-r8",
      "symbolicated",
      retraced.trim().slice(0, 20_000),
    );
    await regroupFromRetrace(env, appId, ticketId, retraced);
  } catch (err) {
    console.error(
      `[retrace] failed for ticket ${ticketId}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** Above these, an indexed read falls back to the container streaming the mapping. */
const INDEXED_MAPPING_MAX_BLOCKS = 2_000;
const INDEXED_MAPPING_MAX_BYTES = 32 * 1024 * 1024;

/**
 * The mapping text a trace needs (header plus the class blocks it names),
 * read by byte range through the mapping's index. Null when the index is
 * unusable, the read is unexpectedly large, or a range cannot be read.
 */
export async function readIndexedMapping(
  env: Env,
  mappingKey: string,
  index: string,
  trace: string,
): Promise<string | null> {
  const ranges = rangesForTrace(index, trace);
  if (!ranges || ranges.length > INDEXED_MAPPING_MAX_BLOCKS) return null;
  if (ranges.reduce((n, r) => n + r.length, 0) > INDEXED_MAPPING_MAX_BYTES) return null;
  const parts = await Promise.all(ranges.map(async (range) => {
    const obj = await env.APK_BUCKET.get(mappingKey, { range }).catch(() => null);
    return obj ? new Uint8Array(await obj.arrayBuffer()) : null;
  }));
  if (parts.some((part, i) => part === null || part.byteLength !== ranges[i]!.length)) return null;
  // Large classes (Compose, heavily inlined code) run to megabytes; retrace
  // only needs the members the frames enter, so each block is cut to those.
  const decoder = new TextDecoder();
  const frames = traceFrameMethods(trace);
  const texts = (parts as Uint8Array[]).map((part) => {
    const text = decoder.decode(part);
    const end = text.indexOf("\n");
    // The comment header has no class header line and is kept as is.
    const target = /^\S+ -> (\S+):\s*$/.exec(end >= 0 ? text.slice(0, end) : text)?.[1];
    return target ? filterClassBlock(text, frames.get(target)) : text;
  });
  return texts.join("");
}

/** Leading frames that only raise the exception, not where it went wrong. */
const THROW_HELPER_FRAME = /(^|\.)throw[A-Z_]\w*$|^kotlin\.jvm\.internal\.|^androidx\.compose\.ui\.unit\.Constraints(Kt|\$Companion)?\.|Preconditions\.\w+$|^java\.util\.Objects\.requireNonNull$/;

/**
 * The grouping signature of a deobfuscated Java/Kotlin trace: the first
 * exception's class and its first frame that is not a throw helper, in the
 * same `Class@frame` form crashSignature builds from SDK metadata. Null when
 * the text has no recognisable exception with frames.
 */
export function retracedSignature(retraced: string): string | null {
  const lines = retraced.split(/\r?\n/);
  const frameOf = (line: string) => /^\s+at\s+([\w$.<>-]+)\s*\(/.exec(line)?.[1] ?? null;
  const firstFrame = lines.findIndex((line) => frameOf(line) !== null);
  if (firstFrame < 1) return null;
  const header = lines[firstFrame - 1]!.trim();
  const exceptionClass = /^([\w$.]+)(?::|$)/.exec(header)?.[1];
  if (!exceptionClass || !exceptionClass.includes(".")) return null;
  const frames: string[] = [];
  for (let i = firstFrame; i < lines.length; i++) {
    const frame = frameOf(lines[i]!);
    if (!frame) break;
    frames.push(frame);
  }
  const chosen = frames.find((frame) => !THROW_HELPER_FRAME.test(frame)) ?? frames[0]!;
  return crashSignature({ crash_exception_class: exceptionClass, crash_top_frame: chosen });
}

/**
 * The first exception line and its leading frames from a crash log or a
 * ticket message, for alerts: "java.lang.X: message" and up to three
 * "Class.method(File.kt:12)" frames. Null when no exception with frames is found.
 */
export function stackSummary(text: string): { exception: string; frames: string[] } | null {
  const lines = text.split(/\r?\n/);
  const frameOf = (line: string) => /^\s*at\s+([\w$.<>-]+\s*\([^)]*\))/.exec(line)?.[1] ?? null;
  const first = lines.findIndex((line) => frameOf(line) !== null);
  if (first < 1) return null;
  const exception = lines[first - 1]!.trim();
  if (!/^[\w$.]+(?::|$)/.test(exception)) return null;
  const frames: string[] = [];
  for (let i = first; i < lines.length && frames.length < 3; i++) {
    const frame = frameOf(lines[i]!);
    if (!frame) break;
    frames.push(frame.slice(0, 200));
  }
  return { exception: exception.slice(0, 300), frames };
}

/**
 * After a successful R8 retrace, regroup an exception ticket under the
 * signature of its deobfuscated stack, so one bug keeps one group across
 * builds instead of a new obfuscated name per release. ANRs, system kills and
 * other typed crashes keep their own signatures.
 */
export async function regroupFromRetrace(env: Env, appId: string, ticketId: string, retraced: string) {
  const ticket = await env.DB.prepare(
    `SELECT signature, metadata_json FROM feedback_tickets WHERE app_id = ?1 AND id = ?2`,
  ).bind(appId, ticketId).first<{ signature: string | null; metadata_json: string | null }>();
  if (!ticket || ticket.signature === BACKGROUND_SYSTEM_KILL_SIGNATURE) return;
  let metadata: Record<string, unknown> = {};
  try {
    metadata = JSON.parse(ticket.metadata_json ?? "{}");
  } catch {
    return;
  }
  if (crashTypeOf(metadata) !== "exception") return;
  const next = retracedSignature(retraced);
  if (!next || next === ticket.signature) return;
  await env.DB.prepare(
    `UPDATE feedback_tickets SET signature = ?1 WHERE app_id = ?2 AND id = ?3`,
  ).bind(next, appId, ticketId).run();
}

export interface NativeFrame {
  index: number;
  offset: string;
  soname: string;
  build_id?: string;
}

/**
 * SDK contract (symbolication matrix): metadata.crash_native_frames is a
 * JSON array (or already-parsed array) of
 * { index, offset, soname, build_id? }. Legacy clients may omit build_id, so
 * parsing preserves those frames for diagnostics, but native symbolication is
 * fail-closed per frame and never resolves one without an exact ELF BuildId.
 * Input is bounded and shape-checked here so a hostile client can't feed junk
 * to the container.
 */
export function parseNativeFrames(raw: unknown): NativeFrame[] {
  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(value)) return [];
  const frames: NativeFrame[] = [];
  for (const entry of value.slice(0, 256)) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    const offset = String(e["offset"] ?? "").trim();
    const soname = String(e["soname"] ?? "").trim();
    if (!/^(0x)?[0-9a-fA-F]{1,16}$/.test(offset) || !soname) continue;
    const frame: NativeFrame = {
      index: Number.isFinite(Number(e["index"])) ? Number(e["index"]) : frames.length,
      offset,
      soname: soname.slice(0, 200),
    };
    const buildId = String(e["build_id"] ?? "").trim().toLowerCase();
    if (/^[0-9a-f]{8,64}$/.test(buildId)) frame.build_id = buildId;
    frames.push(frame);
  }
  return frames;
}

/**
 * Resolve native frames against the build's native-symbols archive via the
 * container's llvm-symbolizer endpoint and append the result as an internal
 * comment — same UX as the Java/R8 retrace flow. Missing artifact leaves an
 * operator-actionable comment naming the asset kind (matrix decision #6).
 */
export async function symbolicateNativeCrashTicket(
  env: Env,
  appId: string,
  ticketId: string,
  versionCode: number | null,
  frames: NativeFrame[],
  publishHint: string = "hands builds publish-android --symbols",
): Promise<void> {
  try {
    if (versionCode === null || frames.length === 0) return;

    if (!frames.some((frame) => Boolean(frame.build_id))) {
      await appendSymbolication(
        env,
        ticketId,
        "native",
        "unsymbolicated",
        "Native frames did not include an ELF BuildId. Hands refuses basename/version-only " +
          "symbolication because it can select the wrong binary. Update to a QNC2-capable " +
          "Android SDK and reproduce the crash on the successor runtime.",
      );
      return;
    }

    const symbols = await env.DB.prepare(
      `SELECT ba.r2_key FROM build_assets ba
       JOIN builds b ON b.id = ba.build_id
       WHERE b.app_id = ?1 AND b.version_code = ?2
         AND ba.artifact_kind = 'native-symbols'
       ORDER BY ba.created_at DESC LIMIT 1`,
    )
      .bind(appId, versionCode)
      .first<{ r2_key: string }>();
    if (!symbols) {
      const ids = [...new Set(frames.map((f) => f.build_id).filter(Boolean))].join(", ");
      await appendSymbolication(
        env,
        ticketId,
        "native",
        "no_symbols",
        `No 'native-symbols' build asset for version_code ${versionCode}` +
          `${ids ? ` (crash BuildId: ${ids})` : ""}. ` +
          `Publish the build with its unstripped .so archive (${publishHint}).`,
      );
      return;
    }

    const res = await postSymbolsToContainer(env, symbols.r2_key, "/symbolicate-native", frames);
    if (!res) return;
    if (!res.ok) {
      await appendSymbolication(
        env,
        ticketId,
        "native",
        "unsymbolicated",
        `Native symbolicator rejected the evidence (HTTP ${res.status}); no unverified fallback was used.`,
      );
      return;
    }
    const parsed = (await res.json()) as {
      frames?: Array<{ index: number; resolved?: string; error?: string }>;
    };
    const resolved = parsed.frames ?? [];
    if (resolved.length === 0) return;

    const byIndex = new Map(resolved.map((f) => [f.index, f]));
    const lines = frames.map((f) => {
      const r = byIndex.get(f.index);
      const outcome = r?.resolved ?? (r?.error ? `?? (${r.error})` : "??");
      return `#${String(f.index).padStart(2, "0")} ${f.offset} ${f.soname} — ${outcome}`;
    });
    await appendSymbolication(
      env,
      ticketId,
      "native",
      resolved.some((frame) => Boolean(frame.resolved && frame.resolved !== "??"))
        ? "symbolicated"
        : "unsymbolicated",
      lines.join("\n").slice(0, 20_000),
    );
  } catch (err) {
    console.error(
      `[symbolicate] failed for ticket ${ticketId}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function ohosBasename(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] ?? "";
}

/**
 * Parse OHOS/HarmonyOS native crash frames out of the fault log the OHOS SDK
 * (HandsFaultWatcher) uploads. That log embeds the hiAppEvent `exception`,
 * whose native backtrace shows up either as a debuggerd-style text stack
 * (`#00 pc <offset> <path>.so(sym+off)(BuildId: <id>)`) or as structured JSON
 * frames. Both are reduced to { index, offset, soname, build_id } — the exact
 * shape the native-symbols lane feeds llvm-symbolizer — so OHOS reuses the
 * Android native path unchanged (OHOS binaries are ARM64 ELF `.so`). The
 * `.so`-relative program counter (`pc`) is the address llvm-symbolizer needs;
 * a symbol-relative offset, when present, is display-only and ignored.
 */
export function parseOhosNativeFrames(logText: string): NativeFrame[] {
  if (!logText) return [];
  // hiAppEvent stacks often arrive JSON-stringified, so real newlines may be
  // escaped as a literal backslash-n. Normalise so a line scan sees one frame
  // per line and object regexes see clean field boundaries.
  const normalized = logText
    .replace(/\\r\\n|\\n|\\r/g, "\n")
    .replace(/\r\n/g, "\n");

  const frames: NativeFrame[] = [];
  const seen = new Set<number>();

  // Lane A — `#NN pc <off> <path>.so …` text backtrace. Covers both the
  // Kotlin/Native runtime form `… .so (0) [arm64-v8a::<buildid>]` (what our
  // KMP libshared.so emits — validated against the Kuikly/Bugly OHOS format)
  // and the HarmonyOS system cppcrash form `… .so(sym+off)(BuildId: <id>)`.
  const frameRe = /#0*(\d+)\s+pc\s+([0-9a-fA-F]{1,16})\s+(\S+?\.so(?:\.\d+)?)\b/i;
  // Build id appears in one of three forms across HarmonyOS backtrace sources:
  //   `(BuildId: <hex>)`        — labeled (some system cppcrash dumps)
  //   `.so(<hex>)`              — bare hex in parens after the lib (system
  //                               faultlogger fault-log file form)
  //   `[<arch>::<hex>]`         — Kotlin/Native runtime backtrace
  // (a `(symbol+offset)` group is not pure hex, so it never matches these.)
  const buildIdRes = [
    /\bBuildId:\s*([0-9a-fA-F]{8,64})/i,
    /\.so(?:\.\d+)?\(([0-9a-fA-F]{8,64})\)/i,
    /\[[^\]]*::([0-9a-fA-F]{8,64})\]/,
  ];
  for (const rawLine of normalized.split("\n")) {
    if (frames.length >= 256) break;
    const line = rawLine.trim();
    const m = frameRe.exec(line);
    if (!m) continue;
    const index = Number(m[1]);
    if (!Number.isFinite(index) || seen.has(index)) continue;
    const soname = ohosBasename(m[3]!);
    if (!soname) continue;
    const frame: NativeFrame = {
      index,
      offset: `0x${m[2]!.toLowerCase()}`,
      soname: soname.slice(0, 200),
    };
    for (const re of buildIdRes) {
      const bid = re.exec(line);
      if (bid) {
        frame.build_id = bid[1]!.toLowerCase();
        break;
      }
    }
    frames.push(frame);
    seen.add(index);
  }
  if (frames.length > 0) return frames;

  // Lane B — structured JSON frames: `"frames":[{"file":"…​.so","pc":"…"}]`.
  // Map file->soname and the .so-relative pc (falling back to offset) into our
  // shape. Field mapping validated against a real device sample (task #95).
  const objRe = /\{[^{}]*?"file"\s*:\s*"([^"]*?\.so)"[^{}]*?\}/gi;
  let om: RegExpExecArray | null;
  let autoIndex = 0;
  while ((om = objRe.exec(normalized)) !== null) {
    if (frames.length >= 256) break;
    const obj = om[0];
    const soname = ohosBasename(om[1]!);
    if (!soname) continue;
    const pcM = /"pc"\s*:\s*"?(?:0x)?([0-9a-fA-F]{1,16})"?/i.exec(obj);
    const offM = /"offset"\s*:\s*"?(?:0x)?([0-9a-fA-F]{1,16})"?/i.exec(obj);
    const hex = pcM ? pcM[1]! : offM ? offM[1]! : "";
    if (!hex) continue;
    const idxM = /"index"\s*:\s*(\d+)/i.exec(obj);
    const index = idxM ? Number(idxM[1]) : autoIndex;
    const frame: NativeFrame = {
      index,
      offset: `0x${hex.toLowerCase()}`,
      soname: soname.slice(0, 200),
    };
    const bidM = /"[bB]uild[_]?[iI]d"\s*:\s*"([0-9a-fA-F]{8,64})"/.exec(obj);
    if (bidM) frame.build_id = bidM[1]!.toLowerCase();
    frames.push(frame);
    autoIndex++;
  }
  return frames;
}

/**
 * OHOS native crash symbolication (server side, task #95). Reads the uploaded
 * HarmonyOS fault log, extracts native frames, and hands them to the shared
 * native-symbols lane — no OHOS-specific container work, since OHOS binaries
 * are ARM64 ELF `.so` (same tooling as Android native). The `native-symbols`
 * archive is what `publish-ohos --symbols` uploads.
 */
export async function symbolicateOhosCrashTicket(
  env: Env,
  appId: string,
  ticketId: string,
  versionCode: number | null,
  logR2Key: string,
): Promise<void> {
  try {
    if (versionCode === null) return;
    const logObj = await env.APK_BUCKET.get(logR2Key);
    if (!logObj) return;
    const logText = await logObj.text();
    // Only act on OHOS fault logs (HandsFaultWatcher writes this signature on
    // the first line); ignore anything else routed here.
    if (!logText.includes("Hands OHOS fault log")) return;
    const frames = parseOhosNativeFrames(logText);
    if (frames.length === 0) return;
    await symbolicateNativeCrashTicket(
      env,
      appId,
      ticketId,
      versionCode,
      frames,
      "hands builds publish-ohos --symbols",
    );
  } catch (err) {
    console.error(
      `[symbolicate-ohos] failed for ticket ${ticketId}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export interface DsymImage {
  uuid: string;
  load_address: bigint;
  end_address: bigint;
  name: string;
}

export interface DsymFrame {
  index: number;
  address: bigint;
}

interface DsymLookupFrame {
  index: number;
  /** Offset into the image, hex. */
  offset: string;
  image: string;
}

function parseHexBig(v: unknown): bigint | null {
  if (typeof v !== "string" && typeof v !== "number") return null;
  const s = String(v).trim();
  if (!s) return null;
  try {
    if (s.startsWith("0x") || s.startsWith("0X")) return BigInt(s);
    if (/^\d+$/.test(s)) return BigInt(s);
    if (/^[0-9a-fA-F]+$/.test(s)) return BigInt("0x" + s);
    return null;
  } catch {
    return null;
  }
}

/**
 * The image an address is in. The system libraries of the dyld shared cache
 * share one __LINKEDIT, so they all report the same end address and their
 * ranges overlap: the one loaded closest below the address is the right one.
 */
export function imageContaining(images: DsymImage[], address: bigint): DsymImage | undefined {
  let best: DsymImage | undefined;
  for (const image of images) {
    if (address < image.load_address || address > image.end_address) continue;
    if (!best || image.load_address > best.load_address) best = image;
  }
  return best;
}

/**
 * SDK contract (symbolication matrix, iOS lane): metadata.crash_binary_images
 * is a JSON array of { uuid, load_address, base_address, end_address, slide,
 * path, name }. load_address / end_address are RUNTIME addresses (already
 * include the ASLR slide), so a frame address inside [load, end] maps to that
 * image and its file offset is `address - load_address`.
 */
export function parseBinaryImages(raw: unknown): DsymImage[] {
  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(value)) return [];
  const out: DsymImage[] = [];
  for (const entry of value.slice(0, 512)) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    const load = parseHexBig(e["load_address"]);
    if (load === null) continue;
    const end = parseHexBig(e["end_address"]) ?? load;
    const pathName =
      typeof e["path"] === "string" ? (e["path"] as string).split("/").pop() ?? "" : "";
    const name = String(e["name"] ?? pathName ?? "").trim();
    if (!name) continue;
    out.push({ uuid: String(e["uuid"] ?? "").trim(), load_address: load, end_address: end, name });
  }
  return out;
}

/**
 * metadata.crash_frames is a JSON array of { index, address } where address is
 * the RUNTIME instruction address (post-slide). Bounded and shape-checked.
 */
export function parseCrashFrames(raw: unknown): DsymFrame[] {
  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(value)) return [];
  const out: DsymFrame[] = [];
  for (const entry of value.slice(0, 256)) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    const address = parseHexBig(e["address"]);
    const index = typeof e["index"] === "number" ? e["index"] : Number(e["index"]);
    if (address === null || !Number.isFinite(index)) continue;
    out.push({ index, address });
  }
  return out;
}

/**
 * Position of the interrupted function in a signal crash's frames: the SDK
 * calls backtrace() in its handler, so 0 is the handler and 1 the system's
 * signal trampoline.
 */
const SIGNAL_INTERRUPTED_FRAME_INDEX = 2;

/**
 * The offset to look a frame up at. Every frame but the interrupted one holds
 * a return address: the instruction after the call. When the call is a
 * function's last instruction (abort, a Kotlin throw) that already belongs to
 * the next function in the binary, so look up the call itself, one byte back.
 * The interrupted frame holds the exact instruction that was running.
 */
export function dsymLookupOffset(offset: bigint, index: number, signalCrash: boolean): bigint {
  if (signalCrash && index === SIGNAL_INTERRUPTED_FRAME_INDEX) return offset;
  return offset > 0n ? offset - 1n : offset;
}

/**
 * The same for a stack trace the app's runtime recorded. Kotlin/Native already
 * steps its addresses back to the call; other runtimes may hand over return
 * addresses. arm64 instructions are 4 bytes long, so only an address that was
 * not stepped back is a multiple of 4.
 */
export function exceptionLookupOffset(offset: bigint): bigint {
  return offset > 0n && offset % 4n === 0n ? offset - 1n : offset;
}

/** Frames the container accepts per request. */
const DSYM_MAX_FRAMES = 256;
/** Exception frames follow the crash frames in one request, numbered from here. */
const EXCEPTION_FRAME_INDEX_BASE = 1000;

/**
 * Resolve iOS crash frames against the build's dSYM asset via the container's
 * llvm-symbolizer endpoint and append the result as an internal comment —
 * mirrors symbolicateNativeCrashTicket. Missing dSYM leaves an
 * operator-actionable comment.
 */
export async function symbolicateDsymCrashTicket(
  env: Env,
  appId: string,
  ticketId: string,
  versionCode: number | null,
  images: DsymImage[],
  frames: DsymFrame[],
  signalCrash: boolean,
  exception: { type: string; frames: DsymFrame[] } | null = null,
): Promise<void> {
  try {
    if (versionCode === null || frames.length === 0 || images.length === 0) return;

    // Map each frame to its containing image → { index, offset(hex), image }.
    const locate = (f: DsymFrame): DsymLookupFrame[] => {
      const img = imageContaining(images, f.address) ?? images[0];
      if (!img || f.address < img.load_address) return [];
      return [{ index: f.index, offset: "0x" + (f.address - img.load_address).toString(16), image: img.name }];
    };
    const containerFrames = frames.flatMap(locate);
    if (containerFrames.length === 0) return;
    const exceptionFrames = (exception?.frames ?? [])
      .flatMap(locate)
      .slice(0, Math.max(0, DSYM_MAX_FRAMES - containerFrames.length))
      .map((f, i) => ({ ...f, index: EXCEPTION_FRAME_INDEX_BASE + i }));

    const dsym = await env.DB.prepare(
      `SELECT ba.r2_key FROM build_assets ba
       JOIN builds b ON b.id = ba.build_id
       WHERE b.app_id = ?1 AND b.version_code = ?2
         AND ba.artifact_kind = 'dsym'
       ORDER BY ba.created_at DESC LIMIT 1`,
    )
      .bind(appId, versionCode)
      .first<{ r2_key: string }>();
    if (!dsym) {
      const uuids = [...new Set(images.map((i) => i.uuid).filter(Boolean))].slice(0, 6).join(", ");
      await appendSymbolication(
        env,
        ticketId,
        "ios-dsym",
        "no_symbols",
        `No 'dsym' build asset for version_code ${versionCode}` +
          `${uuids ? ` (image UUIDs: ${uuids})` : ""}. ` +
          `Publish the build with its dSYM archive (hands builds publish-ios --dsym).`,
      );
      return;
    }

    // The stack text keeps the offsets as reported; only the lookup moves.
    const lookupFrames = [
      ...containerFrames.map((cf) => ({
        ...cf,
        offset: "0x" + dsymLookupOffset(BigInt(cf.offset), cf.index, signalCrash).toString(16),
      })),
      ...exceptionFrames.map((ef) => ({
        ...ef,
        offset: "0x" + exceptionLookupOffset(BigInt(ef.offset)).toString(16),
      })),
    ];
    const res = await postSymbolsToContainer(env, dsym.r2_key, "/symbolicate-dsym", lookupFrames);
    if (!res) return;
    if (!res.ok) return;
    const parsed = (await res.json()) as {
      frames?: Array<{ index: number; resolved?: string; function?: string; error?: string }>;
    };
    const resolved = parsed.frames ?? [];
    if (resolved.length === 0) return;

    const byIndex = new Map(resolved.map((f) => [f.index, f]));
    const line = (cf: DsymLookupFrame, position: number) => {
      const r = byIndex.get(cf.index);
      const outcome = r?.resolved ?? (r?.error ? `?? (${r.error})` : "??");
      return `#${String(position).padStart(2, "0")} ${cf.image} ${cf.offset} — ${outcome}`;
    };
    const lines = [
      ...(exception && exceptionFrames.length > 0
        ? [`${exception.type} thrown at:`, ...exceptionFrames.map(line), "", "Crashed thread:"]
        : []),
      ...containerFrames.map((cf) => line(cf, cf.index)),
    ];
    await appendSymbolication(
      env,
      ticketId,
      "ios-dsym",
      "symbolicated",
      lines.join("\n").slice(0, exceptionFrames.length > 0 ? 40_000 : 20_000),
    );
    const symbolicated = (cf: DsymLookupFrame): SymbolicatedFrame => {
      const r = byIndex.get(cf.index);
      return { image: cf.image, resolved: r?.resolved, function: r?.function };
    };
    await regroupFromDsym(
      env,
      appId,
      ticketId,
      containerFrames.map(symbolicated),
      exceptionFrames.map(symbolicated),
    );
  } catch (err) {
    console.error(
      `[symbolicate-dsym] failed for ticket ${ticketId}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * The Breakpad lane symbolicates any Crashpad minidump, so its output names no
 * product. It previously said "Electron" and pointed at `publish-electron`,
 * which told operators of every other product the wrong thing — including the
 * wrong command to run. The product is already on the ticket as `product_type`.
 *
 * Extracted from the symbolicate path so the wording is assertable without a
 * container binding: the rule "this text mentions no product" needs something
 * that can fail.
 */
export const MINIDUMP_SYMBOLICATION_LABEL = "minidump";

export function minidumpSymbolicationText(input: {
  hasSymbols: boolean;
  crashReason: string | null;
  crashAddress: string | null;
  versionName: string | null;
  platform: string | null;
  arch: string | null;
  stack: string;
}): string {
  const header =
    `Symbolicated minidump crash (minidump-stackwalk` +
    `${input.hasSymbols ? "" : ", no breakpad-symbols asset — module+offset only"}):` +
    `${input.crashReason ? `\nReason: ${input.crashReason}${input.crashAddress ? ` @ ${input.crashAddress}` : ""}` : ""}`;
  const target = input.platform && input.arch ? ` for ${input.platform}/${input.arch}` : "";
  const tip =
    !input.hasSymbols && input.versionName !== null
      ? `\n\nTip: upload the Breakpad symbols of version ${input.versionName}${target} ` +
        `(run dump_syms, then this product's "hands builds" publish command with ` +
        `--symbols, or hands builds attach-symbols for a published build) to get ` +
        `function names instead of raw module+offset.`
      : "";
  return `${header}\n\n${input.stack}${tip}`.slice(0, 20_000);
}

/**
 * Resolve a Crashpad minidump against the version's breakpad-symbols
 * asset via the container's minidump-stackwalk lane and append the result as an
 * internal comment — mirrors the native/dSYM symbolication flows. Missing
 * symbols leaves an operator-actionable comment.
 */
/** One crashing-thread frame as the container's minidump-stackwalk lane returns it. */
export interface MinidumpStackFrame {
  index?: number;
  module?: string | null;
  function?: string | null;
  offset?: string | null;
}

/**
 * OS runtime and loader libraries that sit on top of most crashing stacks
 * (abort, raise, exception dispatch). Grouping on them would lump unrelated
 * crashes together, so the signature names the first frame outside them.
 */
const MINIDUMP_SYSTEM_MODULE =
  /^(libsystem_[\w.]+|libdyld\.dylib|libc\+\+abi\.dylib|libobjc\.A\.dylib|CoreFoundation|libc\.so(\.\d+)*|libc-[\d.]+\.so|libpthread[\w.-]*\.so(\.\d+)*|ld-linux[\w.-]*|libstdc\+\+\.so(\.\d+)*|ntdll\.dll|kernelbase\.dll|kernel32\.dll|ucrtbase\.dll|msvcrt\.dll|vcruntime\d*\.dll)$/i;

/**
 * Functions that report a crash rather than cause it. Chromium's CHECK and
 * NOTREACHED failures all crash inside `logging::LogMessage` (and its
 * `logging::CheckError` / `logging::NotReachedError` variants), so once symbols
 * name them, grouping on that frame would merge every assertion failure.
 */
const MINIDUMP_SKIPPED_FUNCTION = /^logging::/;

/**
 * Grouping signature of a minidump: "<crash reason>@<frame>", the frame being
 * the first crashing-thread frame outside the OS runtime (falling back to the
 * top frame). A frame is named by its function without arguments, or, when
 * symbols are missing, by module and offset, which only groups within a build.
 * Null when the stack has no frames.
 */
export function minidumpSignature(crashReason: string | null, frames: MinidumpStackFrame[]): string | null {
  const name = (frame: MinidumpStackFrame): string | null => {
    const fn = (frame.function ?? "").trim();
    if (fn) return fn.replace(/\(.*$/, "").trim() || fn;
    const module = (frame.module ?? "").trim();
    if (!module) return null;
    return frame.offset ? `${module} + ${frame.offset}` : module;
  };
  const named = frames.filter((frame) => name(frame) !== null);
  if (named.length === 0) return null;
  const chosen = named.find((frame) =>
    !MINIDUMP_SYSTEM_MODULE.test((frame.module ?? "").trim())
    && !MINIDUMP_SKIPPED_FUNCTION.test((frame.function ?? "").trim())) ?? named[0]!;
  const reason = (crashReason ?? "").trim() || "UnknownCrash";
  return `${reason}@${name(chosen)}`.slice(0, 300);
}

/** "Mac OS X 14.5.0 23F79", "Linux 6.8.0-…", "Windows NT 10.0.22631": the dump's own OS, for os_version. */
export function minidumpOsVersion(os: string | null, osVersion: string | null): string | null {
  const name = (os ?? "").trim();
  const version = (osVersion ?? "").trim();
  const value = [name, version].filter(Boolean).join(" ");
  return value ? value.slice(0, 100) : null;
}

/** Which build and target a minidump came from, to pick its breakpad-symbols asset. */
export interface MinidumpSymbolTarget {
  versionName: string | null;
  versionCode: number | null;
  /** Node's process.platform as the client reported it: darwin, win32, linux. */
  platform: string | null;
  /** Node's process.arch as the client reported it: arm64, x64. */
  arch: string | null;
}

/** Above this the Worker never reads a symbol archive itself (its memory is 128 MB). */
const MINIDUMP_SYMBOLS_INLINE_MAX_BYTES = 48 * 1024 * 1024;

/**
 * The breakpad-symbols asset for a minidump: the same app and version, for the
 * platform/arch the dump was written on. Symbols are one archive per desktop
 * target. Desktop version codes are not comparable between the client and the
 * publisher (a client may report 1770100 for a build published as 1077001), so
 * the version name decides: a build matching name and code first, then name,
 * then code alone. Within a version, the client's target wins over an archive
 * published without an arch (older `publish-electron --symbols` runs), which
 * is still tried because minidump-stackwalk only applies symbols whose debug
 * id matches. Only completed uploads count. Without a platform and arch only
 * such arch-less archives can match.
 */
export async function findMinidumpSymbols(
  env: Env,
  appId: string,
  target: MinidumpSymbolTarget,
): Promise<{ r2_key: string; size_bytes: number } | null> {
  const platform = (target.platform ?? "").trim().toLowerCase() || null;
  const arch = (target.arch ?? "").trim().toLowerCase() || null;
  if (target.versionName === null && target.versionCode === null) return null;
  return env.DB.prepare(
    `SELECT ba.r2_key, ba.size_bytes FROM build_assets ba
     JOIN builds b ON b.id = ba.build_id
     WHERE b.app_id = ?1
       AND ba.artifact_kind = 'breakpad-symbols'
       AND ((LOWER(ba.platform) = ?2 AND LOWER(ba.arch) = ?3) OR ba.arch IS NULL)
       AND (b.version_name = ?4 OR b.version_code = ?5)
       AND COALESCE(json_extract(ba.metadata_json, '$.upload_state'), 'ready') = 'ready'
     ORDER BY
       CASE WHEN b.version_name = ?4 AND b.version_code = ?5 THEN 0
            WHEN b.version_name = ?4 THEN 1
            ELSE 2 END,
       CASE WHEN ba.arch IS NULL THEN 1 ELSE 0 END,
       ba.created_at DESC
     LIMIT 1`,
  )
    .bind(appId, platform, arch, target.versionName, target.versionCode)
    .first<{ r2_key: string; size_bytes: number }>();
}

export async function symbolicateMinidumpCrashTicket(
  env: Env,
  appId: string,
  ticketId: string,
  target: MinidumpSymbolTarget,
  minidumpR2Key: string,
): Promise<void> {
  try {
    const dumpObj = await env.APK_BUCKET.get(minidumpR2Key);
    if (!dumpObj) return;
    const dumpBytes = await dumpObj.arrayBuffer();

    const form = new FormData();
    form.append("minidump", new Blob([dumpBytes], { type: "application/x-minidump" }), "crash.dmp");

    // breakpad-symbols asset for this version and target (optional: stackwalk
    // still returns module+offset frames without it, which is worth posting).
    // The container downloads it from a presigned URL so the Worker never holds
    // an archive that may approach its memory limit; a small one is sent inline
    // when presigning is unavailable.
    const headers: Record<string, string> = {};
    let hasSymbols = false;
    const sym = await findMinidumpSymbols(env, appId, target);
    if (sym) {
      const url = await privateDownloadUrl(
        env,
        { key: sym.r2_key, filetype: "zip", contentDisposition: "attachment" },
        3600,
      ).catch(() => null);
      if (url) {
        // A header, not a query parameter: the presigned URL must stay out of request logs.
        headers["x-symbols-url"] = url;
        hasSymbols = true;
      } else if (sym.size_bytes <= MINIDUMP_SYMBOLS_INLINE_MAX_BYTES) {
        const symObj = await env.APK_BUCKET.get(sym.r2_key);
        if (symObj) {
          form.append("symbols", new Blob([await symObj.arrayBuffer()], { type: "application/zip" }), "symbols.zip");
          hasSymbols = true;
        }
      }
    }

    const { getRandom } = await import("@cloudflare/containers");
    const container = await getRandom(env.APK_PARSER, 1);
    const res = await container.fetch(
      new Request("http://container/symbolicate-minidump", { method: "POST", body: form, headers }),
    );
    if (!res.ok) return;
    const parsed = (await res.json()) as {
      crash_reason?: string | null;
      crash_address?: string | null;
      symbol_modules?: number;
      os?: string | null;
      os_version?: string | null;
      stack_text?: string;
      frames?: MinidumpStackFrame[];
    };
    await env.DB.prepare(
      `UPDATE feedback_tickets
       SET signature = COALESCE(signature, ?1), os_version = COALESCE(os_version, ?2)
       WHERE app_id = ?3 AND id = ?4`,
    ).bind(
      minidumpSignature(parsed.crash_reason ?? null, parsed.frames ?? []),
      minidumpOsVersion(parsed.os ?? null, parsed.os_version ?? null),
      appId,
      ticketId,
    ).run();
    const stack = (parsed.stack_text ?? "").trim();
    if (!stack) return;

    // Whether the container actually loaded symbol files: an image that ignores
    // the URL, or a failed download, leaves zero.
    const usedSymbols = typeof parsed.symbol_modules === "number" ? parsed.symbol_modules > 0 : hasSymbols;
    await appendSymbolication(
      env,
      ticketId,
      MINIDUMP_SYMBOLICATION_LABEL,
      "symbolicated",
      minidumpSymbolicationText({
        hasSymbols: usedSymbols,
        crashReason: parsed.crash_reason ?? null,
        crashAddress: parsed.crash_address ?? null,
        versionName: target.versionName,
        platform: target.platform,
        arch: target.arch,
        stack,
      }),
    );
  } catch (err) {
    console.error(
      `[symbolicate-minidump] failed for ticket ${ticketId}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Run every applicable symbolication lane for a crash ticket sequentially and
 * persist the result on the ticket (symbolicated_stack / symbolication_status).
 * Used both on crash ingest and by the on-demand re-run endpoint. Lanes run
 * sequentially so their appends to the single field don't race; status settles
 * to a terminal value so it never stays "pending".
 */
/**
 * Send a symbolication request for the archive at `r2Key` to the parser
 * container. The container downloads the archive itself from a presigned R2
 * URL, so the Worker never holds it: symbol archives outgrow the Worker's
 * 128 MB of memory (raft-ios dSYMs are ~130 MB), and running out kills the
 * whole invocation, including the cron run that retries it. Falls back to
 * streaming the archive through the Worker when presigning is not configured,
 * or when the container predates URL downloads (it then sees an empty body
 * and answers 400). Null when the archive is missing.
 */
export async function postSymbolsToContainer(
  env: Env,
  r2Key: string,
  path: "/symbolicate-native" | "/symbolicate-dsym",
  frames: unknown,
): Promise<Response | null> {
  const { getRandom } = await import("@cloudflare/containers");
  const container = await getRandom(env.APK_PARSER, 1);
  const framesHeader = JSON.stringify(frames);
  // The container starts the download right away; an hour covers a cold start.
  const url = await privateDownloadUrl(
    env,
    { key: r2Key, filetype: "zip", contentDisposition: "attachment" },
    3600,
  ).catch(() => null);
  if (url) {
    const res = await container.fetch(new Request(`http://container${path}`, {
      method: "POST",
      // A header, not a query parameter: the presigned URL must stay out of request logs.
      headers: { "x-symbols-url": url, "X-Quiver-Frames": framesHeader },
    }));
    if (res.status !== 400) return res;
    await res.body?.cancel();
  }
  const object = await env.APK_BUCKET.get(r2Key);
  if (!object) return null;
  return container.fetch(new Request(`http://container${path}`, {
    method: "POST",
    body: object.body,
    headers: {
      "content-type": "application/zip",
      "content-length": String(object.size),
      "X-Quiver-Frames": framesHeader,
    },
    duplex: "half",
  } as RequestInit));
}

export async function dispatchSymbolication(
  env: Env,
  app: { id: string; platform?: string | null },
  ticketId: string,
  versionCode: number | null,
  metadata: Record<string, unknown>,
  logKey: string | null,
): Promise<void> {
  await resetSymbolication(env, ticketId);
  // Lane applicability is platform-first: content presence alone (a crash log
  // attachment, structured frames) must never select another platform's lane —
  // an iOS crash txt used to satisfy the log-attachment gate and fall into
  // android-r8, reporting a missing ProGuard mapping on an iOS ticket. A null
  // platform (legacy app rows) keeps the content-based behavior.
  const platform = app.platform ?? null;
  let ran = false;

  if (logKey && (platform === null || platform === "android")) {
    ran = true;
    await retraceCrashTicket(env, app.id, ticketId, versionCode, logKey);
  }
  const nativeFrames = parseNativeFrames(metadata["crash_native_frames"]);
  if (
    nativeFrames.length > 0 &&
    (platform === null || platform === "android" || platform === "ohos")
  ) {
    ran = true;
    await symbolicateNativeCrashTicket(env, app.id, ticketId, versionCode, nativeFrames);
  }
  if (platform === "ohos" && logKey) {
    ran = true;
    await symbolicateOhosCrashTicket(env, app.id, ticketId, versionCode, logKey);
  }
  const dsymImages = parseBinaryImages(metadata["crash_binary_images"]);
  const dsymFrames = parseCrashFrames(metadata["crash_frames"]);
  if (
    dsymImages.length > 0 &&
    dsymFrames.length > 0 &&
    (platform === null || platform === "ios")
  ) {
    ran = true;
    const exceptionType = unhandledExceptionType(metadata);
    const exception = exceptionType
      ? { type: exceptionType, frames: parseCrashFrames(metadata["crash_unhandled_frames"]) }
      : null;
    await symbolicateDsymCrashTicket(env, app.id, ticketId, versionCode, dsymImages, dsymFrames, isSignalCrash(metadata), exception);
  } else if (platform === "ios" && logKey) {
    // iOS crash without the SDK's structured frame metadata: report the iOS
    // gap instead of settling on a silent not_applicable.
    ran = true;
    await appendSymbolication(
      env,
      ticketId,
      "ios-dsym",
      "no_symbols",
      "Crash report has no structured frame metadata (crash_binary_images / " +
        "crash_frames), so server-side dSYM symbolication cannot run. Update " +
        "the Hands iOS SDK to include them, and publish builds with their " +
        "dSYM archive (hands builds publish-ios --dsym).",
    );
  }

  const row = await env.DB.prepare(
    "SELECT symbolication_status FROM feedback_tickets WHERE id = ?1",
  )
    .bind(ticketId)
    .first<{ symbolication_status: string | null }>();
  if (!row) return;
  if (!ran) {
    await env.DB.prepare(
      "UPDATE feedback_tickets SET symbolication_status = 'not_applicable', symbolicated_at = ?1 WHERE id = ?2",
    )
      .bind(Date.now(), ticketId)
      .run();
  } else if (row.symbolication_status === "pending") {
    await env.DB.prepare(
      "UPDATE feedback_tickets SET symbolication_status = 'unsymbolicated', symbolicated_at = ?1 WHERE id = ?2",
    )
      .bind(Date.now(), ticketId)
      .run();
  }
}

export const BACKGROUND_SYSTEM_KILL_SIGNATURE = "SystemKill@background";
const ACTIONABLE_SYSTEM_KILL_REASON_CODES = new Set([4, 5, 6, 9]);
const ACTIONABLE_SYSTEM_KILL_REASONS = new Set([
  "crash",
  "crash_native",
  "anr",
  "excessive_resource_usage",
]);

/**
 * A system kill whose exit reason is not a failure of the app itself: low
 * memory, an OEM or user cleanup, a SIGKILL from outside, a dependency dying,
 * or no reason at all. Only crash, native crash, ANR and excessive resource
 * usage are the app's own. These reports are kept and grouped, but closed at
 * intake as not_planned and never raise a real-time crash alert, in the
 * foreground or the background.
 */
export function isRoutineSystemKill(metadata: Record<string, unknown>): boolean {
  if (metadata["crash_type"] !== "system_kill") return false;
  const reasonCode = systemKillInteger(metadata["crash_exit_reason_code"]);
  if (reasonCode !== null && ACTIONABLE_SYSTEM_KILL_REASON_CODES.has(reasonCode)) {
    return false;
  }
  const reason = asciiTrim(String(metadata["crash_exit_reason"] ?? metadata["crash_reason"] ?? ""))
    .toLowerCase();
  return !ACTIONABLE_SYSTEM_KILL_REASONS.has(reason);
}

/**
 * Background system kills (`crash_type = "system_kill"`, excluding
 * `REASON_EXCESSIVE_RESOURCE_USAGE` (9) and `REASON_CRASH` / `REASON_CRASH_NATIVE`
 * / `REASON_ANR` (4/5/6)) are routine
 * OS background reclamations rather than foreground crashes. When the exit
 * record carries `crash_exit_importance` (the system's value at the moment of
 * exit), it decides: `>= 400` is background, anything lower is not. Only
 * when it is missing do the app-recorded `crash_foreground` and then the
 * background memory-trim state decide; both can be seconds stale.
 *
 * Apps that also report `crash_recent_foreground` (a foreground memory sample
 * or a user interaction shortly before exit) refine this: `true` is never
 * background, whatever the importance; `false` with an importance makes every
 * non-visible importance (`>= 125`, except visible 200) background. `false`
 * only means no recent foreground evidence was recorded, so it never overrides
 * a visible importance, and without an importance today's fallback applies.
 * When the field is absent (older apps, or the app could not tell) the rule
 * above is unchanged. They are grouped
 * into `SystemKill@background` ("后台被系统结束"), auto-closed as `not_planned`,
 * and alerted only on per-device daily repeats or version-over-version spikes.
 */
export function isBackgroundSystemKill(metadata: Record<string, unknown>): boolean {
  if (!isRoutineSystemKill(metadata)) return false;

  const importance = systemKillInteger(metadata["crash_exit_importance"]);
  const recentForeground = systemKillRecentForeground(metadata);
  if (recentForeground === true) return false;
  if (recentForeground === false && importance !== null) {
    return importance >= 125 && importance !== 200;
  }
  if (importance !== null) return importance >= 400;
  if (metadata["crash_foreground"] === true) return false;
  if (metadata["crash_foreground"] === false) return true;
  const trim = asciiTrim(String(metadata["crash_trim"] ?? "")).toLowerCase();
  if (
    trim === "ui_hidden"
    || trim === "background"
    || trim === "moderate"
    || trim === "complete"
  ) {
    return true;
  }
  return false;
}

const SYSTEM_KILL_EXIT_EVENT_ID_PATTERN = /^[0-9a-f]{16,64}$/;

/**
 * The idempotency key for a system kill's `crash_exit_event_id` (hex, unique
 * per install and exit): a UUIDv8 derived from it, so it fits the
 * submission_id column and index. Null when the report is not a system kill
 * or carries no valid id.
 */
export async function systemKillExitSubmissionId(
  metadata: Record<string, unknown>,
): Promise<string | null> {
  if (metadata["crash_type"] !== "system_kill") return null;
  const raw = metadata["crash_exit_event_id"];
  if (typeof raw !== "string") return null;
  const eventId = raw.trim().toLowerCase();
  if (!SYSTEM_KILL_EXIT_EVENT_ID_PATTERN.test(eventId)) return null;
  const hex = (await sha256Hex(`hands.system_kill_exit.v1:${eventId}`)).slice(0, 32).split("");
  hex[12] = "8";
  hex[16] = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  const h = hex.join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** ASCII whitespace only, exactly what the SQL mirror's TRIM strips. */
function asciiTrim(value: string): string {
  return value.replace(/^[ \t\n\v\f\r]+|[ \t\n\v\f\r]+$/g, "");
}

/** A finite number (truncated) or an all-digit string, else null. */
function systemKillInteger(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) return Math.trunc(raw);
  if (typeof raw === "string" && /^\d+$/.test(asciiTrim(raw))) return Math.trunc(Number(asciiTrim(raw)));
  return null;
}

/**
 * `crash_recent_foreground` as true / false; null when absent or not a JSON
 * boolean (the app sends it only when it has valid evidence either way).
 */
function systemKillRecentForeground(metadata: Record<string, unknown>): boolean | null {
  const raw = metadata["crash_recent_foreground"];
  return typeof raw === "boolean" ? raw : null;
}

// Mirrors systemKillRecentForeground: 1 for true, 0 for false, else NULL.
const SYSTEM_KILL_RECENT_FOREGROUND_SQL = `(CASE json_type(t.metadata_json, '$.crash_recent_foreground')
    WHEN 'true' THEN 1 WHEN 'false' THEN 0 END)`;

const SQL_ASCII_WS = `' ' || char(9, 10, 11, 12, 13)`;

// Mirrors systemKillInteger: an integer, or an all-digit string (ASCII
// whitespace trimmed), else NULL. Migration 0091 repeats it for importance.
const systemKillIntegerSql = (path: string) => `(CASE
    WHEN json_type(t.metadata_json, '${path}') IN ('integer', 'real')
      THEN CAST(json_extract(t.metadata_json, '${path}') AS INTEGER)
    WHEN json_type(t.metadata_json, '${path}') = 'text'
      AND TRIM(json_extract(t.metadata_json, '${path}'), ${SQL_ASCII_WS}) <> ''
      AND TRIM(json_extract(t.metadata_json, '${path}'), ${SQL_ASCII_WS}) NOT GLOB '*[^0-9]*'
      THEN CAST(TRIM(json_extract(t.metadata_json, '${path}'), ${SQL_ASCII_WS}) AS INTEGER)
  END)`;
const SYSTEM_KILL_IMPORTANCE_SQL = systemKillIntegerSql("$.crash_exit_importance");
const SYSTEM_KILL_REASON_CODE_SQL = systemKillIntegerSql("$.crash_exit_reason_code");

export const BACKGROUND_SYSTEM_KILL_SQL = `(t.signature = '${BACKGROUND_SYSTEM_KILL_SIGNATURE}' OR (
  json_valid(t.metadata_json)
  AND json_extract(t.metadata_json, '$.crash_type') = 'system_kill'
  AND COALESCE(${SYSTEM_KILL_REASON_CODE_SQL}, -1) NOT IN (4, 5, 6, 9)
  AND LOWER(TRIM(COALESCE(json_extract(t.metadata_json, '$.crash_exit_reason'), json_extract(t.metadata_json, '$.crash_reason'), ''), ${SQL_ASCII_WS})) NOT IN ('crash', 'crash_native', 'anr', 'excessive_resource_usage')
  AND (CASE
    WHEN ${SYSTEM_KILL_RECENT_FOREGROUND_SQL} = 1 THEN 0
    WHEN ${SYSTEM_KILL_RECENT_FOREGROUND_SQL} = 0 AND ${SYSTEM_KILL_IMPORTANCE_SQL} IS NOT NULL
      THEN ${SYSTEM_KILL_IMPORTANCE_SQL} >= 125 AND ${SYSTEM_KILL_IMPORTANCE_SQL} <> 200
    WHEN ${SYSTEM_KILL_IMPORTANCE_SQL} IS NOT NULL THEN ${SYSTEM_KILL_IMPORTANCE_SQL} >= 400
    WHEN json_type(t.metadata_json, '$.crash_foreground') = 'true' THEN 0
    WHEN json_type(t.metadata_json, '$.crash_foreground') = 'false' THEN 1
    ELSE LOWER(TRIM(COALESCE(json_extract(t.metadata_json, '$.crash_trim'), ''), ${SQL_ASCII_WS})) IN ('ui_hidden', 'background', 'moderate', 'complete')
  END)
))`;

const EFFECTIVE_CRASH_SIGNATURE_SQL = `CASE WHEN ${BACKGROUND_SYSTEM_KILL_SQL} THEN '${BACKGROUND_SYSTEM_KILL_SIGNATURE}' ELSE COALESCE(t.signature, '(unsignatured)') END`;
const EFFECTIVE_VERSION_CODE_SQL = `COALESCE(t.version_code, CASE WHEN json_valid(t.metadata_json) THEN CAST(json_extract(t.metadata_json, '$.fallback_version_code') AS INTEGER) END)`;
const EFFECTIVE_VERSION_NAME_SQL = `COALESCE(t.version_name, CASE WHEN json_valid(t.metadata_json) THEN json_extract(t.metadata_json, '$.fallback_version_name') END)`;
const EFFECTIVE_OCCURRED_AT_SQL = `CASE
  WHEN json_valid(t.metadata_json)
    AND CAST(json_extract(t.metadata_json, '$.crash_exit_timestamp') AS INTEGER) > 946684800000
    AND CAST(json_extract(t.metadata_json, '$.crash_exit_timestamp') AS INTEGER) <= t.created_at + 86400000
  THEN CAST(json_extract(t.metadata_json, '$.crash_exit_timestamp') AS INTEGER)
  ELSE t.created_at
END`;

export function effectiveOccurredAtMs(metadata: Record<string, unknown>, createdAt: number): number {
  const raw = metadata["crash_exit_timestamp"];
  const ts =
    typeof raw === "number" && Number.isFinite(raw)
      ? Math.trunc(raw)
      : typeof raw === "string" && /^\d+$/.test(raw.trim())
        ? Math.trunc(Number(raw.trim()))
        : null;
  if (ts !== null && ts > 946_684_800_000 && ts <= createdAt + 86_400_000) {
    return ts;
  }
  return createdAt;
}

const BG_KILL_DEVICE_DAILY_THRESHOLD = 3;
/*
 * Daily background system kill summary. Reports are grouped by the channel
 * the app reported and its version name, so the builds one commit gets on
 * different channels (preview, main, Play: all one version name) are one row
 * per channel and are never compared with each other.
 *
 * Denominator: the devices that pinged from that channel and version that day
 * (device_version_days, written on every analytics ping and every update
 * check by server receive day, so a device counts on each version it was seen
 * on, whether or not it reported an exit; the Android SDK pings at most once a
 * day, so an upgrade shows on the new version at its next update check). Reports never add to it. Exits are dated by the device's exit time,
 * pings by the server's receive day, and not every device pings, so each row
 * also checks coverage: the share of its reporting devices that have an
 * activity record on that channel and version that day. Below 90% the rate is
 * not given. The first recorded day is partial and gives no rate.
 *
 * A row is compared only with the previous version of the same channel, over
 * the 7 days before the new version first appeared there (all after the first
 * recorded day), with the same coverage check, and is flagged only when both
 * sides have enough active devices and reports.
 *
 * Play and Hands main builds both report the `main` channel, so main rows are
 * split by distribution, from verifiable records only: a version code with a
 * main release that was ever activated in Hands is Hands main; one Play shows
 * published on a track is Play; one with both or neither (or no code) is
 * unconfirmed. Play and unconfirmed rows give counts only. Play builds never
 * check Hands for updates, so their activity records are incomplete. Hands
 * main rows give rates and a baseline over Hands main codes only, but are not
 * flagged until that baseline and its coverage have been checked
 * (BG_KILL_MAIN_SPIKE_HELD).
 * Attribution is not stored: each run classifies codes from the records as
 * they are then, so re-running an old day after records were added, or
 * after a Play state changed, can move a code between rows and change a
 * Hands main baseline. A cancelled release keeps activated_at, so cancelling
 * moves nothing. Summaries already sent keep the payload they were sent with.
 *
 * Reports matching a rule whose category is `user_cleanup` (cleanup the user
 * started) are counted separately and left out of rates. Rules are not applied
 * to background kills at ingest, so the rule's conditions are matched here.
 */
const BG_KILL_SUMMARY_MAX_ROWS = 12;
const BG_KILL_SUMMARY_SCAN = 20_000;
const BG_KILL_BASELINE_DAYS = 7;
const BG_KILL_FIRST_SEEN_LOOKBACK_DAYS = 120;
const BG_KILL_FIRST_SEEN_MIN_DEVICES = 3;
const BG_KILL_MIN_ACTIVE_DEVICES = 10;
const BG_KILL_MIN_COUNT = 10;
const BG_KILL_MIN_COVERAGE = 0.9;
const BG_KILL_SPIKE_MULTIPLIER = 2;
const DAY_MS = 86_400_000;
/** Hands main rows are never flagged while this holds (see above). */
const BG_KILL_MAIN_SPIKE_HELD = true;

/** How a `main` build was distributed; null on other channels. */
export type BackgroundSystemKillDistribution = "hands" | "play" | "unconfirmed";

/** Classify a `main` version code from verifiable records; both or neither is unconfirmed. */
export function backgroundSystemKillDistribution(
  channel: string,
  versionCode: number | null,
  handsMainCodes: ReadonlySet<number>,
  playCodes: ReadonlySet<number>,
): BackgroundSystemKillDistribution | null {
  if (channel !== "main") return null;
  if (versionCode === null) return "unconfirmed";
  const hands = handsMainCodes.has(Number(versionCode));
  const play = playCodes.has(Number(versionCode));
  return hands && !play ? "hands" : play && !hands ? "play" : "unconfirmed";
}

export type BackgroundSystemKillBaselineUnavailableReason =
  | "no_ping_data"
  | "no_activity_for_version"
  | "no_previous_version"
  | "insufficient_history"
  | "low_coverage"
  | "distribution_not_comparable";

/** Reporting devices (outside user cleanup) and how many had an activity record on the row's channel and version that day. */
export interface BackgroundSystemKillCoverage {
  matched: number;
  reporters: number;
}

export interface BackgroundSystemKillDailySummaryBaseline {
  version_name: string;
  version_codes: number[];
  window_start_day: string;
  window_end_day: string;
  /** Reports outside user-started cleanup in the window. */
  count: number;
  /** Sum over the window of the devices active on the previous version each day. */
  active_device_days: number;
  /** count / active_device_days; null when there were no active device days. */
  rate: number | null;
  /** Reporting device-days in the window and how many had an activity record. */
  coverage: BackgroundSystemKillCoverage;
}

export interface BackgroundSystemKillDailySummaryVersionEntry {
  channel: string;
  /** On `main`: Hands main, Play or unconfirmed; null (or absent in older summaries) elsewhere. */
  distribution: BackgroundSystemKillDistribution | null;
  version_name: string;
  /** Highest version code in the row (one of version_codes), for older readers. */
  version_code: number | null;
  version_codes: number[];
  count: number;
  device_count: number;
  user_cleanup_count: number;
  count_excluding_cleanup: number;
  /** Devices with at least one report that is not user-started cleanup. */
  device_count_excluding_cleanup: number;
  /** Devices active on this channel and version that day; null when Hands has no complete activity records for the day. */
  active_devices: number | null;
  /** Null when there are no complete activity records for the day. */
  coverage: BackgroundSystemKillCoverage | null;
  /** Why kills_per_active_device is null although there are reports. */
  rate_unavailable_reason: "no_ping_data" | "no_activity_for_version" | "low_coverage" | "distribution_not_comparable" | null;
  /** count_excluding_cleanup / active_devices (reports per active device, not a device rate). */
  kills_per_active_device: number | null;
  /** device_count_excluding_cleanup / active_devices (share of active devices affected). */
  affected_device_share: number | null;
  baseline: BackgroundSystemKillDailySummaryBaseline | null;
  baseline_unavailable_reason: BackgroundSystemKillBaselineUnavailableReason | null;
  spike: boolean;
  /** Flagging is switched off for this row (Hands main until its baseline is checked). */
  spike_held: boolean;
}

export interface BackgroundSystemKillDailySummary {
  app_id: string;
  app_slug: string;
  signature: string;
  alert_reason: "background_system_kill_daily_summary";
  day: string;
  window_start_ms: number;
  window_end_ms: number;
  /** Every report, including user-started cleanup. */
  total_count: number;
  device_count: number;
  user_cleanup_count: number;
  total_count_excluding_cleanup: number;
  /** First UTC day with activity records for the app (a partial day); null when none. */
  ping_data_since: string | null;
  /** More reports than the summary reads: totals are exact, rows count only the first ones read. */
  rows_truncated: boolean;
  /** Rows past the row cap, summed so the rows always add up to the totals; null when none. */
  rows_omitted: { rows: number; count: number; count_excluding_cleanup: number } | null;
  by_version: BackgroundSystemKillDailySummaryVersionEntry[];
  top_devices: Array<{
    device_id: string;
    device_model: string | null;
    count: number;
    last_seen: number;
  }>;
}

function parseUtcDayWindow(day?: string, nowMs = Date.now()): { day: string; startMs: number; endMs: number } | null {
  const dayMs = 24 * 60 * 60 * 1000;
  if (day !== undefined) {
    const trimmed = day.trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return null;
    const parsed = Date.parse(`${trimmed}T00:00:00.000Z`);
    if (!Number.isFinite(parsed)) return null;
    const normalized = new Date(parsed).toISOString().slice(0, 10);
    if (normalized !== trimmed) return null;
    return { day: trimmed, startMs: parsed, endMs: parsed + dayMs };
  }
  const todayStart = Math.floor(nowMs / dayMs) * dayMs;
  const yesterdayStart = todayStart - dayMs;
  return {
    day: new Date(yesterdayStart).toISOString().slice(0, 10),
    startMs: yesterdayStart,
    endMs: todayStart,
  };
}

function isoDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function compareChannels(a: string, b: string): number {
  const rank = (c: string) => (c === "main" ? 0 : c === "unknown" ? 2 : 1);
  return rank(a) - rank(b) || a.localeCompare(b);
}

function compareDistributions(a: BackgroundSystemKillDistribution | null, b: BackgroundSystemKillDistribution | null): number {
  const rank = (d: BackgroundSystemKillDistribution | null) => (d === "play" ? 1 : d === "unconfirmed" ? 2 : 0);
  return rank(a) - rank(b);
}

/**
 * Whether today's rate warrants a flag against the baseline: both sides need
 * at least 10 active devices (the baseline as a daily average), today needs at
 * least 10 reports outside user cleanup, and the rate must be at least twice
 * the baseline's. A baseline with no reports gives no ratio, so it never flags;
 * the row still shows today's count and rate.
 */
export function backgroundSystemKillSpike(
  entry: Pick<BackgroundSystemKillDailySummaryVersionEntry, "active_devices" | "count_excluding_cleanup" | "kills_per_active_device">,
  baseline: BackgroundSystemKillDailySummaryBaseline | null,
): boolean {
  if (!baseline || baseline.rate === null || baseline.rate <= 0) return false;
  if (entry.active_devices === null || entry.active_devices < BG_KILL_MIN_ACTIVE_DEVICES) return false;
  if (baseline.active_device_days / BG_KILL_BASELINE_DAYS < BG_KILL_MIN_ACTIVE_DEVICES) return false;
  if (entry.count_excluding_cleanup < BG_KILL_MIN_COUNT || entry.kills_per_active_device === null) return false;
  return entry.kills_per_active_device >= baseline.rate * BG_KILL_SPIKE_MULTIPLIER;
}

export async function buildBackgroundSystemKillDailySummary(
  env: Env,
  appId: string,
  dayWindow: { day: string; startMs: number; endMs: number },
): Promise<{ orgId: string | null; summary: BackgroundSystemKillDailySummary } | null> {
  const app = await env.DB.prepare(
    `SELECT id, org_id, slug, platform FROM apps WHERE id = ?1`,
  )
    .bind(appId)
    .first<{ id: string; org_id: string | null; slug: string; platform: string | null }>();
  if (!app) return null;

  const { day, startMs, endMs } = dayWindow;
  const lookbackDay = isoDay(startMs - BG_KILL_FIRST_SEEN_LOOKBACK_DAYS * DAY_MS);
  const ruleRows = await env.DB.prepare(
    "SELECT * FROM feedback_rules WHERE app_id = ?1 AND category = 'user_cleanup' AND enabled = 1",
  )
    .bind(appId)
    .all<Parameters<typeof ruleFromRow>[0]>();
  // The app's own cleanup rules, then the default ones it has not switched off.
  const cleanupRules = [
    ...ruleRows.results.map(ruleFromRow),
    ...(await defaultRulesForApp(env.DB, appId, app.platform)).filter((r) => r.enabled && r.category === "user_cleanup"),
  ];
  // Report metadata is read only to match cleanup rules.
  const withMetadata = cleanupRules.length > 0 ? "t.metadata_json" : "NULL";
  const [totalsRow, ticketRows, deviceRows, buildRows, dayPings, firstSeenRows, pingStart, handsMainRows, playRows] = await Promise.all([
    env.DB.prepare(
      `SELECT COUNT(*) AS total_count, COUNT(DISTINCT COALESCE(t.device_id, 'unknown')) AS device_count
       FROM feedback_tickets t
       WHERE t.app_id = ?1 AND t.kind IN ('crash', 'error')
         AND ${BACKGROUND_SYSTEM_KILL_SQL}
         AND ${feedbackBuildScopeClause("standard")}
         AND ${EFFECTIVE_OCCURRED_AT_SQL} >= ?2 AND ${EFFECTIVE_OCCURRED_AT_SQL} < ?3`,
    )
      .bind(appId, startMs, endMs)
      .first<{ total_count: number; device_count: number }>(),
    env.DB.prepare(
      `SELECT
         t.kind AS kind,
         COALESCE(t.channel, 'unknown') AS channel,
         COALESCE(${EFFECTIVE_VERSION_NAME_SQL}, 'unknown') AS version_name,
         ${EFFECTIVE_VERSION_CODE_SQL} AS version_code,
         COALESCE(t.device_id, 'unknown') AS device_id,
         t.device_model AS device_model,
         ${withMetadata} AS metadata_json
       FROM feedback_tickets t
       WHERE t.app_id = ?1 AND t.kind IN ('crash', 'error')
         AND ${BACKGROUND_SYSTEM_KILL_SQL}
         AND ${feedbackBuildScopeClause("standard")}
         AND ${EFFECTIVE_OCCURRED_AT_SQL} >= ?2 AND ${EFFECTIVE_OCCURRED_AT_SQL} < ?3
       ORDER BY t.id
       LIMIT ${BG_KILL_SUMMARY_SCAN}`,
    )
      .bind(appId, startMs, endMs)
      .all<BgKillTicketRow>(),
    env.DB.prepare(
      `SELECT
         COALESCE(t.device_id, 'unknown') AS device_id,
         MAX(t.device_model) AS device_model,
         COUNT(*) AS count,
         MAX(${EFFECTIVE_OCCURRED_AT_SQL}) AS last_seen
       FROM feedback_tickets t
       WHERE t.app_id = ?1 AND t.kind IN ('crash', 'error')
         AND ${BACKGROUND_SYSTEM_KILL_SQL}
         AND ${feedbackBuildScopeClause("standard")}
         AND ${EFFECTIVE_OCCURRED_AT_SQL} >= ?2 AND ${EFFECTIVE_OCCURRED_AT_SQL} < ?3
       GROUP BY COALESCE(t.device_id, 'unknown')
       ORDER BY count DESC, last_seen DESC
       LIMIT 10`,
    )
      .bind(appId, startMs, endMs)
      .all<{ device_id: string; device_model: string | null; count: number; last_seen: number }>(),
    // Oldest first, so the latest build's name wins for a code.
    env.DB.prepare(
      `SELECT version_code, version_name FROM builds
       WHERE app_id = ?1 AND version_code IS NOT NULL AND version_name IS NOT NULL
       ORDER BY created_at, id`,
    )
      .bind(appId)
      .all<{ version_code: number; version_name: string }>(),
    env.DB.prepare(
      `SELECT channel, version_code, COUNT(*) AS n
       FROM device_version_days WHERE app_id = ?1 AND day = ?2
       GROUP BY channel, version_code`,
    )
      .bind(appId, day)
      .all<{ channel: string; version_code: number; n: number }>(),
    // First day at least a few devices used a code on a channel, so one early
    // test device does not move the comparison window.
    env.DB.prepare(
      `SELECT channel, version_code, MIN(day) AS first_day FROM (
         SELECT channel, version_code, day FROM device_version_days
         WHERE app_id = ?1 AND day >= ?2 AND day <= ?3
         GROUP BY channel, version_code, day
         HAVING COUNT(*) >= ${BG_KILL_FIRST_SEEN_MIN_DEVICES}
       )
       GROUP BY channel, version_code`,
    )
      .bind(appId, lookbackDay, day)
      .all<{ channel: string; version_code: number; first_day: string }>(),
    env.DB.prepare(`SELECT MIN(day) AS d FROM device_version_days WHERE app_id = ?1`)
      .bind(appId)
      .first<{ d: string | null }>(),
    // Hands main: a main release that was ever activated (Play builds get a
    // main release that stays a draft).
    env.DB.prepare(
      `SELECT DISTINCT b.version_code FROM releases r
       JOIN channels ch ON ch.id = r.channel_id
       JOIN builds b ON b.id = r.build_id
       WHERE r.app_id = ?1 AND ch.slug = 'main' AND r.activated_at IS NOT NULL AND b.version_code IS NOT NULL`,
    )
      .bind(appId)
      .all<{ version_code: number }>(),
    // Play: a version code Play showed published on any track.
    env.DB.prepare(
      `SELECT DISTINCT version_code FROM google_play_release_observations
       WHERE app_id = ?1 AND state GLOB '*_PUBLISHED' AND state NOT GLOB '*NOT_PUBLISHED'`,
    )
      .bind(appId)
      .all<{ version_code: number }>(),
  ]);
  const handsMainCodes = new Set(handsMainRows.results.map((r) => Number(r.version_code)));
  const playCodes = new Set(playRows.results.map((r) => Number(r.version_code)));
  const distOf = (channel: string, code: number | null) =>
    backgroundSystemKillDistribution(channel, code, handsMainCodes, playCodes);
  // Rows, activity and first-seen days are keyed by channel and distribution.
  const rowChannel = (channel: string, code: number | null): string => {
    const d = distOf(channel, code);
    return d === null ? channel : `${channel}\u0001${d}`;
  };

  // Version code -> version name: the app's builds, then what reports carried.
  const nameByCode = new Map<number, string>();
  for (const b of buildRows.results) nameByCode.set(Number(b.version_code), b.version_name);
  for (const t of ticketRows.results) {
    if (t.version_code !== null && t.version_name !== "unknown" && !nameByCode.has(Number(t.version_code))) {
      nameByCode.set(Number(t.version_code), t.version_name);
    }
  }
  const nameOf = (code: number | null): string | null => (code === null ? null : nameByCode.get(Number(code)) ?? null);

  type Group = {
    channel: string; distribution: BackgroundSystemKillDistribution | null; rowChannel: string;
    versionName: string; codes: Set<number>; count: number; cleanup: number;
    devices: Set<string>; devicesExcl: Set<string>;
  };
  const groups = new Map<string, Group>();
  let cleanupTotal = 0;
  for (const t of ticketRows.results) {
    // Named by the build for its code where Hands has one, as activity records are.
    const versionName = nameOf(t.version_code) ?? t.version_name;
    const rc = rowChannel(t.channel, t.version_code);
    const key = `${rc}\u0000${versionName}`;
    let g = groups.get(key);
    if (!g) {
      g = {
        channel: t.channel, distribution: distOf(t.channel, t.version_code), rowChannel: rc,
        versionName, codes: new Set(), count: 0, cleanup: 0, devices: new Set(), devicesExcl: new Set(),
      };
      groups.set(key, g);
    }
    if (t.version_code !== null) g.codes.add(Number(t.version_code));
    g.count++;
    g.devices.add(t.device_id);
    if (isBgKillUserCleanup(t, cleanupRules)) {
      g.cleanup++;
      cleanupTotal++;
    } else {
      g.devicesExcl.add(t.device_id);
    }
  }
  const rowsTruncated = ticketRows.results.length >= BG_KILL_SUMMARY_SCAN;
  const total = Number(totalsRow?.total_count ?? ticketRows.results.length);

  // The first recorded day is partial (recording started during it), so it
  // has no complete denominator; nor does a day with no rows.
  const pingSince = pingStart?.d ?? null;
  const pingDataToday = dayPings.results.length > 0 && pingSince !== null && day > pingSince;
  // Active devices per channel and version name. Counted per code, so a device
  // that used two codes of one name that day counts twice (rare).
  const activeCounts = new Map<string, number>(); // channel \0 version name -> devices
  for (const p of dayPings.results) {
    const name = nameOf(p.version_code);
    if (name === null) continue;
    const key = `${rowChannel(p.channel, p.version_code)}\u0000${name}`;
    activeCounts.set(key, (activeCounts.get(key) ?? 0) + Number(p.n));
  }
  // Which channel/version names each reporting device has activity records for that day.
  const reporterActivity = new Map<string, Set<string>>(); // device -> channel \0 version name
  const reporters = new Set<string>();
  for (const g of groups.values()) for (const d of g.devicesExcl) reporters.add(d);
  if (pingDataToday && reporters.size > 0) {
    const { results } = await env.DB.prepare(
      `SELECT device_id, channel, version_code FROM device_version_days
       WHERE app_id = ?1 AND day = ?2 AND device_id IN (SELECT value FROM json_each(?3))`,
    )
      .bind(appId, day, JSON.stringify([...reporters]))
      .all<{ device_id: string; channel: string; version_code: number }>();
    for (const r of results) {
      const name = nameOf(r.version_code);
      if (name === null) continue;
      let set = reporterActivity.get(r.device_id);
      if (!set) reporterActivity.set(r.device_id, (set = new Set()));
      set.add(`${rowChannel(r.channel, r.version_code)}\u0000${name}`);
    }
  }
  // Per channel: version name -> {codes seen in activity records, first day seen}.
  const pingVersions = new Map<string, Map<string, { codes: Set<number>; firstDay: string }>>();
  for (const r of firstSeenRows.results) {
    const name = nameOf(r.version_code);
    if (name === null) continue;
    const rc = rowChannel(r.channel, r.version_code);
    let byName = pingVersions.get(rc);
    if (!byName) pingVersions.set(rc, (byName = new Map()));
    const v = byName.get(name);
    if (!v) byName.set(name, { codes: new Set([Number(r.version_code)]), firstDay: r.first_day });
    else {
      v.codes.add(Number(r.version_code));
      if (r.first_day < v.firstDay) v.firstDay = r.first_day;
    }
  }

  // Newest first within a channel, so a version's Hands, Play and unconfirmed
  // rows sit together; rows past the cap are summed in rows_omitted.
  const versionMax = new Map<string, number>(); // channel \0 version name -> highest code in any of its rows
  for (const g of groups.values()) {
    const k = `${g.channel}\u0000${g.versionName}`;
    versionMax.set(k, Math.max(versionMax.get(k) ?? -1, ...g.codes));
  }
  const maxOf = (g: Group) => versionMax.get(`${g.channel}\u0000${g.versionName}`) ?? -1;
  const sorted = [...groups.values()].sort((a, b) =>
    compareChannels(a.channel, b.channel)
    || maxOf(b) - maxOf(a)
    || a.versionName.localeCompare(b.versionName)
    || compareDistributions(a.distribution, b.distribution)
    || b.count - a.count);
  const ordered = sorted.slice(0, BG_KILL_SUMMARY_MAX_ROWS);
  const omitted = sorted.slice(BG_KILL_SUMMARY_MAX_ROWS);
  const rowsOmitted = omitted.length === 0 ? null : {
    rows: omitted.length,
    count: omitted.reduce((n, g) => n + g.count, 0),
    count_excluding_cleanup: omitted.reduce((n, g) => n + g.count - g.cleanup, 0),
  };

  const byVersion: BackgroundSystemKillDailySummaryVersionEntry[] = [];
  for (const g of ordered) {
    const excl = g.count - g.cleanup;
    const channelVersions = pingVersions.get(g.rowChannel);
    const current = channelVersions?.get(g.versionName);
    const codes = new Set<number>([...g.codes, ...(current?.codes ?? [])]);
    const groupKey = `${g.rowChannel}\u0000${g.versionName}`;
    // Play and unconfirmed main rows: counts only.
    const countsOnly = g.distribution === "play" || g.distribution === "unconfirmed";
    const activeDevices = pingDataToday && !countsOnly ? (activeCounts.get(groupKey) ?? 0) : null;
    let coverage: BackgroundSystemKillCoverage | null = null;
    let rateReason: BackgroundSystemKillDailySummaryVersionEntry["rate_unavailable_reason"] = null;
    let kills: number | null = null;
    let share: number | null = null;
    if (countsOnly) {
      rateReason = "distribution_not_comparable";
    } else if (!pingDataToday) {
      rateReason = excl > 0 ? "no_ping_data" : null;
    } else {
      let matched = 0;
      for (const d of g.devicesExcl) if (reporterActivity.get(d)?.has(groupKey)) matched++;
      coverage = { matched, reporters: g.devicesExcl.size };
      if (!activeDevices) {
        rateReason = excl > 0 ? "no_activity_for_version" : null;
      } else if (!coverageOk(coverage)) {
        rateReason = "low_coverage";
      } else {
        kills = excl / activeDevices;
        share = g.devicesExcl.size / activeDevices;
      }
    }

    let baseline: BackgroundSystemKillDailySummaryBaseline | null = null;
    let reason: BackgroundSystemKillBaselineUnavailableReason | null = null;
    if (countsOnly) {
      reason = "distribution_not_comparable";
    } else if (pingSince === null) {
      reason = "no_ping_data";
    } else if (!current || !channelVersions) {
      reason = "no_activity_for_version";
    } else {
      const minCode = Math.min(...codes);
      let prev: { name: string; codes: Set<number>; max: number } | null = null;
      for (const [name, v] of channelVersions) {
        if (name === g.versionName) continue;
        const max = Math.max(...v.codes);
        if (max < minCode && (!prev || max > prev.max)) prev = { name, codes: v.codes, max };
      }
      if (!prev) {
        reason = "no_previous_version";
      } else {
        const firstMs = Date.parse(`${current.firstDay}T00:00:00.000Z`);
        const windowStartMs = firstMs - BG_KILL_BASELINE_DAYS * DAY_MS;
        const windowStart = isoDay(windowStartMs);
        const windowEnd = isoDay(firstMs - DAY_MS);
        // Strictly after the first (partial) recorded day, which also makes
        // current.firstDay the real first day rather than the start of data.
        if (windowStart <= pingSince || current.firstDay <= lookbackDay) {
          reason = "insufficient_history";
        } else {
          const prevCodes = JSON.stringify([...prev.codes]);
          const [deviceDays, prevKills] = await Promise.all([
            env.DB.prepare(
              `SELECT COUNT(*) AS n FROM (
                 SELECT DISTINCT day, device_id FROM device_version_days
                 WHERE app_id = ?1 AND channel = ?2 AND day >= ?3 AND day <= ?4
                   AND version_code IN (SELECT value FROM json_each(?5))
               )`,
            )
              .bind(appId, g.channel, windowStart, windowEnd, prevCodes)
              .first<{ n: number }>(),
            env.DB.prepare(
              `SELECT k.*, EXISTS (
                 SELECT 1 FROM device_version_days p
                 WHERE p.app_id = ?1 AND p.day = k.day AND p.device_id = k.device_id AND p.channel = ?2
                   AND p.version_code IN (SELECT value FROM json_each(?5))
               ) AS has_activity
               FROM (
                 SELECT
                   t.kind AS kind,
                   COALESCE(t.channel, 'unknown') AS channel,
                   COALESCE(${EFFECTIVE_VERSION_NAME_SQL}, 'unknown') AS version_name,
                   ${EFFECTIVE_VERSION_CODE_SQL} AS version_code,
                   COALESCE(t.device_id, 'unknown') AS device_id,
                   t.device_model AS device_model,
                   ${withMetadata} AS metadata_json,
                   strftime('%Y-%m-%d', ${EFFECTIVE_OCCURRED_AT_SQL} / 1000, 'unixepoch') AS day
                 FROM feedback_tickets t
                 WHERE t.app_id = ?1 AND t.kind IN ('crash', 'error')
                   AND ${BACKGROUND_SYSTEM_KILL_SQL}
                   AND ${feedbackBuildScopeClause("standard")}
                   AND COALESCE(t.channel, 'unknown') = ?2
                   AND ${EFFECTIVE_VERSION_CODE_SQL} IN (SELECT value FROM json_each(?5))
                   AND ${EFFECTIVE_OCCURRED_AT_SQL} >= ?3 AND ${EFFECTIVE_OCCURRED_AT_SQL} < ?4
                 LIMIT ${BG_KILL_SUMMARY_SCAN}
               ) k`,
            )
              .bind(appId, g.channel, windowStartMs, firstMs, prevCodes)
              .all<BgKillTicketRow & { day: string; has_activity: number }>(),
          ]);
          const activeDeviceDays = Number(deviceDays?.n ?? 0);
          let count = 0;
          const pairs = new Map<string, boolean>();
          for (const k of prevKills.results) {
            if (isBgKillUserCleanup(k, cleanupRules)) continue;
            count++;
            pairs.set(`${k.day}\u0000${k.device_id}`, Number(k.has_activity) === 1);
          }
          const baselineCoverage = { matched: [...pairs.values()].filter(Boolean).length, reporters: pairs.size };
          if (activeDeviceDays === 0) {
            reason = "no_ping_data";
          } else if (!coverageOk(baselineCoverage) || prevKills.results.length >= BG_KILL_SUMMARY_SCAN) {
            reason = "low_coverage";
          } else {
            baseline = {
              version_name: prev.name,
              version_codes: [...prev.codes].sort((a, b) => a - b),
              window_start_day: windowStart,
              window_end_day: windowEnd,
              count,
              active_device_days: activeDeviceDays,
              rate: count / activeDeviceDays,
              coverage: baselineCoverage,
            };
          }
        }
      }
    }

    const sortedCodes = [...codes].sort((a, b) => a - b);
    const spikeHeld = BG_KILL_MAIN_SPIKE_HELD && g.distribution === "hands";
    const entry: BackgroundSystemKillDailySummaryVersionEntry = {
      channel: g.channel,
      distribution: g.distribution,
      version_name: g.versionName,
      version_code: sortedCodes.length ? sortedCodes[sortedCodes.length - 1]! : null,
      version_codes: sortedCodes,
      count: g.count,
      device_count: g.devices.size,
      user_cleanup_count: g.cleanup,
      count_excluding_cleanup: excl,
      device_count_excluding_cleanup: g.devicesExcl.size,
      active_devices: activeDevices,
      coverage,
      rate_unavailable_reason: rateReason,
      kills_per_active_device: kills,
      affected_device_share: share,
      baseline,
      baseline_unavailable_reason: baseline ? null : reason,
      spike: false,
      spike_held: spikeHeld,
    };
    entry.spike = !rowsTruncated && !spikeHeld && backgroundSystemKillSpike(entry, baseline);
    byVersion.push(entry);
  }
  // Flagged rows first, so a message that shows only some rows keeps them.
  byVersion.sort((a, b) => Number(b.spike) - Number(a.spike));

  return {
    orgId: app.org_id,
    summary: {
      app_id: app.id,
      app_slug: app.slug,
      signature: BACKGROUND_SYSTEM_KILL_SIGNATURE,
      alert_reason: "background_system_kill_daily_summary",
      day,
      window_start_ms: startMs,
      window_end_ms: endMs,
      total_count: total,
      device_count: Number(totalsRow?.device_count ?? 0),
      user_cleanup_count: cleanupTotal,
      total_count_excluding_cleanup: total - cleanupTotal,
      ping_data_since: pingSince,
      rows_truncated: rowsTruncated,
      rows_omitted: rowsOmitted,
      by_version: byVersion,
      top_devices: deviceRows.results,
    },
  };
}

type BgKillTicketRow = {
  kind: string; channel: string; version_name: string; version_code: number | null;
  device_id: string; device_model: string | null; metadata_json: string | null;
};

function coverageOk(c: BackgroundSystemKillCoverage): boolean {
  return c.reporters === 0 || c.matched / c.reporters >= BG_KILL_MIN_COVERAGE;
}

/**
 * Whether a background kill report is cleanup the user started: closed at
 * ingest by a `user_cleanup` rule, or matching one now (rules are not applied
 * to background kills at ingest, and a rule may be marked after the fact).
 */
function isBgKillUserCleanup(t: BgKillTicketRow, rules: FeedbackRule[]): boolean {
  if (rules.length === 0) return false;
  let metadata: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(t.metadata_json ?? "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) metadata = parsed as Record<string, unknown>;
  } catch { /* not JSON */ }
  const stamped = metadata["hands_rule"];
  const stampedId = stamped && typeof stamped === "object" ? (stamped as Record<string, unknown>)["id"] : null;
  if (typeof stampedId === "string" && rules.some((r) => r.id === stampedId)) return true;
  const facts = {
    kind: t.kind,
    signature: BACKGROUND_SYSTEM_KILL_SIGNATURE,
    channel: t.channel === "unknown" ? null : t.channel,
    device_model: t.device_model,
    version_code: t.version_code === null ? null : Number(t.version_code),
    metadata,
  };
  return rules.some((r) => ruleMatches(r, facts));
}

export async function dispatchBackgroundSystemKillDailySummaries(
  env: Env,
  nowMs = Date.now(),
  explicitDay?: string,
): Promise<{ day: string; emitted: number }> {
  const dayWindow = parseUtcDayWindow(explicitDay, nowMs);
  if (!dayWindow) return { day: explicitDay ?? "", emitted: 0 };
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT t.app_id AS app_id
     FROM feedback_tickets t
     WHERE t.kind IN ('crash', 'error')
       AND ${BACKGROUND_SYSTEM_KILL_SQL}
       AND ${feedbackBuildScopeClause("standard")}
       AND ${EFFECTIVE_OCCURRED_AT_SQL} >= ?1 AND ${EFFECTIVE_OCCURRED_AT_SQL} < ?2`,
  )
    .bind(dayWindow.startMs, dayWindow.endMs)
    .all<{ app_id: string }>();

  let emitted = 0;
  for (const row of results) {
    const built = await buildBackgroundSystemKillDailySummary(env, row.app_id, dayWindow);
    if (!built?.orgId || built.summary.total_count <= 0) continue;
    await emitWebhookEvent(env, {
      orgId: built.orgId,
      appId: row.app_id,
      event: "crash:spike",
      eventId: `crash:spike:${row.app_id}:${BACKGROUND_SYSTEM_KILL_SIGNATURE}:daily:${dayWindow.day}`,
      body: {
        ...built.summary,
        crash_type: "system_kill",
      },
    });
    emitted++;
  }
  return { day: dayWindow.day, emitted };
}

/**
 * Crash flavour derived from SDK metadata (no column, no migration):
 * `anr` (Android ApplicationExitInfo REASON_ANR, `crash_type=anr`),
 * `system_kill` (Android ApplicationExitInfo silent system kill, `crash_type=system_kill`),
 * `native` (signal records, `crash_reason=native_signal`), else `exception`.
 */
const CRASH_TYPE_SQL = `CASE WHEN json_valid(metadata_json) THEN CASE
    WHEN json_extract(metadata_json, '$.crash_type') = 'anr' THEN 'anr'
    WHEN json_extract(metadata_json, '$.crash_type') = 'system_kill' THEN 'system_kill'
    WHEN json_extract(metadata_json, '$.crash_type') = 'webview_renderer_gone' THEN 'webview_renderer_gone'
    WHEN json_extract(metadata_json, '$.crash_reason') = 'native_signal' THEN 'native'
    ELSE 'exception'
  END ELSE 'exception' END`;
export const CRASH_TYPES = ["anr", "system_kill", "native", "exception", "webview_renderer_gone"] as const;
export type CrashType = (typeof CRASH_TYPES)[number];

/**
 * A crash ticket the app explicitly reports as non-fatal (`crash_fatal: false`),
 * such as a WebView renderer exit the app survived. It is still a crash ticket,
 * grouped and triaged like any other, but it is not counted as a crash and does
 * not raise spike alerts. A ticket without the field stays fatal.
 */
export function isNonFatalCrash(metadata: Record<string, unknown>): boolean {
  return metadata["crash_fatal"] === false;
}

/** Mirrors isNonFatalCrash for stored tickets (alias `t` or the bare table). */
// IFNULL: json_type is NULL when the field is absent, and NULL must read as
// "fatal", never as unknown (NOT NULL would drop the row from counts).
export const NON_FATAL_CRASH_SQL = `(json_valid(metadata_json) AND IFNULL(json_type(metadata_json, '$.crash_fatal') = 'false', 0))`;

export function crashTypeOf(metadata: Record<string, unknown>): CrashType {
  if (metadata["crash_type"] === "anr") return "anr";
  if (metadata["crash_type"] === "system_kill") return "system_kill";
  if (metadata["crash_type"] === "webview_renderer_gone") return "webview_renderer_gone";
  if (metadata["crash_reason"] === "native_signal") return "native";
  return "exception";
}

function crashTypeParam(raw: string | undefined): CrashType | null {
  const value = (raw ?? "").trim();
  return (CRASH_TYPES as readonly string[]).includes(value) ? (value as CrashType) : null;
}

export async function handleListCrashGroups(c: AdminContext) {
  const appId = c.req.param("appId");
  const kindFilter = (c.req.query("kind") ?? "").trim();
  const kindClause =
    kindFilter === "crash" ? "AND kind = 'crash'"
    : kindFilter === "error" ? "AND kind = 'error'"
    : "AND kind IN ('crash', 'error')";
  const crashType = crashTypeParam(c.req.query("crash_type"));
  const scope = feedbackBuildScope(c.req.query("build_scope"));
  if (!scope) return c.json({ error: "invalid build_scope" }, 400);
  const binds: unknown[] = [appId];
  let typeClause = "";
  if (crashType) {
    binds.push(crashType);
    typeClause = `AND ${CRASH_TYPE_SQL} = ?${binds.length}`;
  }
  const { results } = await c.env.DB.prepare(
    `SELECT
       ${EFFECTIVE_CRASH_SIGNATURE_SQL} AS signature,
       MAX(${CRASH_TYPE_SQL}) AS crash_type,
       MAX(CASE WHEN kind = 'crash' AND ${NON_FATAL_CRASH_SQL} THEN 0 ELSE 1 END) AS fatal,
       COUNT(*) AS count,
       COUNT(DISTINCT device_id) AS device_count,
       MIN(created_at) AS first_seen,
       MAX(created_at) AS last_seen,
       GROUP_CONCAT(DISTINCT ${EFFECTIVE_VERSION_NAME_SQL}) AS versions,
       SUM(CASE WHEN status IN ('open','in_progress') AND NOT ${BACKGROUND_SYSTEM_KILL_SQL} THEN 1 ELSE 0 END) AS open_count
     FROM feedback_tickets t
     WHERE app_id = ?1 ${kindClause} ${typeClause}
       AND ${feedbackBuildScopeClause(scope)}
     GROUP BY ${EFFECTIVE_CRASH_SIGNATURE_SQL}
     ORDER BY count DESC, last_seen DESC
     LIMIT 200`,
  )
    .bind(...binds)
    .all<{
      signature: string;
      crash_type: CrashType;
      fatal: number;
      count: number;
      device_count: number;
      first_seen: number;
      last_seen: number;
      versions: string | null;
      open_count: number;
      by_version?: Array<{ version_name: string; version_code: number | null; count: number; device_count: number }>;
      by_device?: Array<{ device_id: string; device_model: string | null; count: number; max_daily_count: number; last_seen: number }>;
    }>();

  if (results.some((group: { signature: string }) => group.signature === BACKGROUND_SYSTEM_KILL_SIGNATURE)) {
    const [byVersion, byDevice] = await Promise.all([
      c.env.DB.prepare(
        `SELECT
           COALESCE(${EFFECTIVE_VERSION_NAME_SQL}, 'unknown') AS version_name,
           ${EFFECTIVE_VERSION_CODE_SQL} AS version_code,
           COUNT(*) AS count,
           COUNT(DISTINCT t.device_id) AS device_count
         FROM feedback_tickets t
         WHERE t.app_id = ?1 ${kindClause}
           AND ${BACKGROUND_SYSTEM_KILL_SQL}
           AND ${feedbackBuildScopeClause(scope)}
         GROUP BY COALESCE(${EFFECTIVE_VERSION_NAME_SQL}, 'unknown'), ${EFFECTIVE_VERSION_CODE_SQL}
         ORDER BY COALESCE(${EFFECTIVE_VERSION_CODE_SQL}, 0) DESC, count DESC
         LIMIT 20`,
      )
        .bind(appId)
        .all<{ version_name: string; version_code: number | null; count: number; device_count: number }>(),
      c.env.DB.prepare(
        `SELECT
           device_id,
           MAX(device_model) AS device_model,
           SUM(daily_count) AS count,
           MAX(daily_count) AS max_daily_count,
           MAX(last_seen) AS last_seen
         FROM (
           SELECT
             COALESCE(t.device_id, 'unknown') AS device_id,
             MAX(t.device_model) AS device_model,
             strftime('%Y-%m-%d', ${EFFECTIVE_OCCURRED_AT_SQL} / 1000, 'unixepoch') AS day,
             COUNT(*) AS daily_count,
             MAX(${EFFECTIVE_OCCURRED_AT_SQL}) AS last_seen
           FROM feedback_tickets t
           WHERE t.app_id = ?1 ${kindClause}
             AND ${BACKGROUND_SYSTEM_KILL_SQL}
             AND ${feedbackBuildScopeClause(scope)}
           GROUP BY COALESCE(t.device_id, 'unknown'), day
         )
         GROUP BY device_id
         ORDER BY max_daily_count DESC, count DESC, last_seen DESC
         LIMIT 20`,
      )
        .bind(appId)
        .all<{ device_id: string; device_model: string | null; count: number; max_daily_count: number; last_seen: number }>(),
    ]);
    for (const group of results) {
      if (group.signature === BACKGROUND_SYSTEM_KILL_SIGNATURE) {
        group.by_version = byVersion.results;
        group.by_device = byDevice.results;
      }
    }
  }
  return c.json({ groups: results });
}

/** Daily ticket counts (30 days, by kind) + crash counts by version. */
export async function handleFeedbackStats(c: AdminContext) {
  const appId = c.req.param("appId");
  const scope = feedbackBuildScope(c.req.query("build_scope"));
  if (!scope) return c.json({ error: "invalid build_scope" }, 400);
  const since = Date.now() - 30 * 24 * 60 * 60 * 1000;
  const [daily, byVersion, bgByVersion, bgByDevice] = await Promise.all([
    c.env.DB.prepare(
      `SELECT strftime('%Y-%m-%d', created_at / 1000, 'unixepoch') AS day,
              kind, COUNT(*) AS n
       FROM feedback_tickets t
       WHERE app_id = ?1 AND created_at >= ?2
         AND ${feedbackBuildScopeClause(scope)}
       GROUP BY day, kind
       ORDER BY day ASC`,
    )
      .bind(appId, since)
      .all<{ day: string; kind: string; n: number }>(),
    c.env.DB.prepare(
      `SELECT COALESCE(${EFFECTIVE_VERSION_NAME_SQL}, 'unknown') AS version_name,
              ${EFFECTIVE_VERSION_CODE_SQL} AS version_code, COUNT(*) AS n
       FROM feedback_tickets t
       WHERE app_id = ?1 AND kind IN ('crash', 'error')
         AND NOT (kind = 'crash' AND ${NON_FATAL_CRASH_SQL})
         AND ${feedbackBuildScopeClause(scope)}
       GROUP BY COALESCE(${EFFECTIVE_VERSION_NAME_SQL}, 'unknown'), ${EFFECTIVE_VERSION_CODE_SQL}
       ORDER BY COALESCE(${EFFECTIVE_VERSION_CODE_SQL}, 0) DESC
       LIMIT 12`,
    )
      .bind(appId)
      .all<{ version_name: string; version_code: number | null; n: number }>(),
    c.env.DB.prepare(
      `SELECT COALESCE(${EFFECTIVE_VERSION_NAME_SQL}, 'unknown') AS version_name,
              ${EFFECTIVE_VERSION_CODE_SQL} AS version_code,
              COUNT(*) AS count,
              COUNT(DISTINCT t.device_id) AS device_count
       FROM feedback_tickets t
       WHERE app_id = ?1 AND kind IN ('crash', 'error')
         AND ${BACKGROUND_SYSTEM_KILL_SQL}
         AND ${feedbackBuildScopeClause(scope)}
       GROUP BY COALESCE(${EFFECTIVE_VERSION_NAME_SQL}, 'unknown'), ${EFFECTIVE_VERSION_CODE_SQL}
       ORDER BY COALESCE(${EFFECTIVE_VERSION_CODE_SQL}, 0) DESC
       LIMIT 12`,
    )
      .bind(appId)
      .all<{ version_name: string; version_code: number | null; count: number; device_count: number }>(),
    c.env.DB.prepare(
      `SELECT
         device_id,
         MAX(device_model) AS device_model,
         SUM(daily_count) AS count,
         MAX(daily_count) AS max_daily_count,
         MAX(last_seen) AS last_seen
       FROM (
         SELECT
           COALESCE(t.device_id, 'unknown') AS device_id,
           MAX(t.device_model) AS device_model,
           strftime('%Y-%m-%d', ${EFFECTIVE_OCCURRED_AT_SQL} / 1000, 'unixepoch') AS day,
           COUNT(*) AS daily_count,
           MAX(${EFFECTIVE_OCCURRED_AT_SQL}) AS last_seen
         FROM feedback_tickets t
         WHERE t.app_id = ?1 AND t.kind IN ('crash', 'error')
           AND ${BACKGROUND_SYSTEM_KILL_SQL}
           AND ${feedbackBuildScopeClause(scope)}
         GROUP BY COALESCE(t.device_id, 'unknown'), day
       )
       GROUP BY device_id
       ORDER BY max_daily_count DESC, count DESC, last_seen DESC
       LIMIT 20`,
    )
      .bind(appId)
      .all<{ device_id: string; device_model: string | null; count: number; max_daily_count: number; last_seen: number }>(),
  ]);
  return c.json({
    daily: daily.results,
    crashes_by_version: byVersion.results,
    background_system_kills: {
      signature: BACKGROUND_SYSTEM_KILL_SIGNATURE,
      by_version: bgByVersion.results,
      by_device: bgByDevice.results,
    },
  });
}

export async function handleSendBackgroundSystemKillDailySummary(c: AdminContext) {
  const appId = c.req.param("appId") ?? "";
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const requestedDay = typeof body.day === "string" ? body.day : undefined;
  const force = body.force === true;
  const dayWindow = parseUtcDayWindow(requestedDay, Date.now());
  if (!dayWindow) {
    return c.json({ error: "day must be a valid YYYY-MM-DD UTC date" }, 400);
  }
  const built = await buildBackgroundSystemKillDailySummary(c.env, appId, dayWindow);
  if (!built) return c.json({ error: "app not found" }, 404);
  let emitted = false;
  if (built.orgId && (built.summary.total_count > 0 || force)) {
    const suffix = force ? `:manual:${Date.now()}` : "";
    await emitWebhookEvent(c.env, {
      orgId: built.orgId,
      appId,
      event: "crash:spike",
      eventId: `crash:spike:${appId}:${BACKGROUND_SYSTEM_KILL_SIGNATURE}:daily:${dayWindow.day}${suffix}`,
      body: {
        ...built.summary,
        crash_type: "system_kill",
      },
    });
    emitted = true;
  }
  return c.json({
    emitted,
    summary: built.summary,
  });
}

/**
 * Who closed a ticket (closure_source) and, while a rule did, which one: its id,
 * whether it is a Hands default or the app's own rule, its version (defaults
 * only) and name, read from the ticket's `hands_rule` metadata. Stamps written
 * before default rules existed carry no source and are app rules.
 */
const CLOSURE_FIELDS_SQL = `t.closure_source,
            CASE WHEN t.closure_source = 'rule' AND json_valid(t.metadata_json)
              THEN json_extract(t.metadata_json, '$.hands_rule.id') END AS closure_rule_id,
            CASE WHEN t.closure_source = 'rule' AND json_valid(t.metadata_json)
              THEN COALESCE(json_extract(t.metadata_json, '$.hands_rule.source'), 'app') END AS closure_rule_source,
            CASE WHEN t.closure_source = 'rule' AND json_valid(t.metadata_json)
              THEN json_extract(t.metadata_json, '$.hands_rule.version') END AS closure_rule_version,
            CASE WHEN t.closure_source = 'rule' AND json_valid(t.metadata_json)
              THEN json_extract(t.metadata_json, '$.hands_rule.name') END AS closure_rule_name`;

export async function handleListFeedback(c: AdminContext) {
  const appId = c.req.param("appId");
  const status = c.req.query("status");
  const kind = c.req.query("kind");
  const scope = feedbackBuildScope(c.req.query("build_scope"));
  if (!scope) return c.json({ error: "invalid build_scope" }, 400);
  const binds: unknown[] = [appId];
  let where = `app_id = ?1 AND ${feedbackBuildScopeClause(scope)}`;
  if (status && (TICKET_STATUSES as readonly string[]).includes(status)) {
    binds.push(status);
    where += ` AND status = ?${binds.length}`;
  }
  if (kind) {
    const kinds = kind
      .split(",")
      .filter((k) => (TICKET_KINDS as readonly string[]).includes(k));
    if (kinds.length > 0) {
      const inList = kinds
        .map((k) => {
          binds.push(k);
          return `?${binds.length}`;
        })
        .join(", ");
      where += ` AND kind IN (${inList})`;
    }
  }
  const deviceId = c.req.query("device_id");
  if (deviceId) {
    binds.push(deviceId);
    where += ` AND device_id = ?${binds.length}`;
  }
  const versionCodeFilter = c.req.query("version_code");
  if (versionCodeFilter && /^\d+$/.test(versionCodeFilter)) {
    binds.push(Number(versionCodeFilter));
    where += ` AND ${EFFECTIVE_VERSION_CODE_SQL} = ?${binds.length}`;
  }
  const signatureFilter = c.req.query("signature");
  if (signatureFilter) {
    if (signatureFilter === BACKGROUND_SYSTEM_KILL_SIGNATURE) {
      where += ` AND kind IN ('crash', 'error') AND ${BACKGROUND_SYSTEM_KILL_SQL}`;
    } else {
      binds.push(signatureFilter);
      where += ` AND signature = ?${binds.length} AND NOT (kind IN ('crash', 'error') AND ${BACKGROUND_SYSTEM_KILL_SQL})`;
    }
  }
  const crashTypeFilter = crashTypeParam(c.req.query("crash_type"));
  if (crashTypeFilter) {
    binds.push(crashTypeFilter);
    where += ` AND kind IN ('crash', 'error') AND ${CRASH_TYPE_SQL} = ?${binds.length}`;
  }
  const { results } = await c.env.DB.prepare(
    `SELECT t.id, t.kind, t.status, t.closure_reason, t.duplicate_of_ticket_id,
            ${CLOSURE_FIELDS_SQL},
            t.assignee, t.message, t.contact,
            ${EFFECTIVE_VERSION_NAME_SQL} AS version_name,
            ${EFFECTIVE_VERSION_CODE_SQL} AS version_code,
            t.channel, t.device_id, t.device_model, t.os_version,
            t.created_at, t.updated_at,
            ${FEEDBACK_BUILD_ORIGIN_FIELD_SQL} AS build_origin,
            CASE WHEN t.kind IN ('crash', 'error') THEN ${CRASH_TYPE_SQL} END AS crash_type,
            CASE WHEN t.kind IN ('crash', 'error') AND ${BACKGROUND_SYSTEM_KILL_SQL} THEN 1 ELSE 0 END AS background_system_kill,
            (SELECT COUNT(*) FROM feedback_attachments fa WHERE fa.ticket_id = t.id) AS attachment_count,
            (SELECT COUNT(*) FROM feedback_comments fc WHERE fc.ticket_id = t.id) AS comment_count
     FROM feedback_tickets t
     WHERE ${where}
     ORDER BY t.created_at DESC
     LIMIT 200`,
  )
    .bind(...binds)
    .all();
  return c.json({ tickets: results });
}

export async function handleListFeedbackMaterialDelta(c: AdminContext) {
  const appId = c.req.param("appId") ?? "";
  const cursor = decodeMaterialCursor(c.req.query("cursor"), appId);
  if (cursor === null) return c.json({ error: "invalid cursor" }, 400);

  const rawLimit = c.req.query("limit");
  const limit = rawLimit === undefined ? MATERIAL_DELTA_DEFAULT_LIMIT : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > MATERIAL_DELTA_MAX_LIMIT) {
    return c.json({ error: `limit must be an integer between 1 and ${MATERIAL_DELTA_MAX_LIMIT}` }, 400);
  }

  const { results } = await c.env.DB.prepare(
    `SELECT t.id, t.kind, t.status, t.closure_reason, t.duplicate_of_ticket_id,
            ${CLOSURE_FIELDS_SQL},
            t.assignee, t.message, t.contact,
            ${EFFECTIVE_VERSION_NAME_SQL} AS version_name,
            ${EFFECTIVE_VERSION_CODE_SQL} AS version_code,
            t.channel, t.device_id, t.device_model, t.os_version,
            t.created_at, t.updated_at, t.material_sequence,
            ${FEEDBACK_BUILD_ORIGIN_FIELD_SQL} AS build_origin,
            CASE WHEN t.kind IN ('crash', 'error') THEN ${CRASH_TYPE_SQL} END AS crash_type,
            CASE WHEN t.kind IN ('crash', 'error') AND ${BACKGROUND_SYSTEM_KILL_SQL} THEN 1 ELSE 0 END AS background_system_kill,
            (SELECT COUNT(*) FROM feedback_attachments fa WHERE fa.ticket_id = t.id) AS attachment_count,
            (SELECT COUNT(*) FROM feedback_comments fc WHERE fc.ticket_id = t.id) AS comment_count
     FROM feedback_tickets t
     WHERE t.app_id = ?1 AND t.material_sequence > ?2
     ORDER BY t.material_sequence ASC
     LIMIT ?3`,
  )
    .bind(appId, cursor, limit + 1)
    .all<Record<string, unknown> & { material_sequence: number }>();

  const page = results.slice(0, limit);
  const lastSequence = page.at(-1)?.material_sequence ?? cursor;
  if (!Number.isSafeInteger(lastSequence) || lastSequence < 0) {
    return c.json({ error: "invalid material sequence state" }, 500);
  }
  const tickets = page.map(({ material_sequence: _sequence, ...ticket }) => ticket);
  return c.json({
    tickets,
    next_cursor: encodeMaterialCursor(appId, lastSequence),
    has_more: results.length > limit,
  });
}

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

type TicketResolution =
  | { id: string }
  | { error: "not_found" }
  | { error: "ambiguous"; count: number };

/**
 * Resolve a ticket id that may be a full UUID or a short **prefix** (e.g. the
 * 8-char id historically surfaced in references/UI). A full UUID takes the
 * exact-match fast path; anything else is matched as `id LIKE prefix%` within
 * the app and must hit exactly one ticket — 0 ⇒ not found, >1 ⇒ ambiguous.
 * This lets agents query with whatever id they copied without a manual expand.
 */
async function resolveTicketId(
  db: D1Database,
  appId: string | undefined,
  ticketId: string | undefined,
): Promise<TicketResolution> {
  if (!appId) return { error: "not_found" };
  const raw = (ticketId ?? "").trim();
  if (UUID_RE.test(raw)) {
    const row = await db
      .prepare("SELECT id FROM feedback_tickets WHERE app_id = ?1 AND id = ?2")
      .bind(appId, raw.toLowerCase())
      .first<{ id: string }>();
    return row ? { id: row.id } : { error: "not_found" };
  }
  // Prefix mode: require a reasonably specific, id-shaped prefix.
  if (raw.length < 4 || !/^[0-9a-fA-F-]+$/.test(raw)) return { error: "not_found" };
  const { results } = await db
    .prepare("SELECT id FROM feedback_tickets WHERE app_id = ?1 AND id LIKE ?2 ORDER BY id LIMIT 6")
    .bind(appId, raw.toLowerCase() + "%")
    .all<{ id: string }>();
  if (results.length === 0) return { error: "not_found" };
  if (results.length > 1) return { error: "ambiguous", count: results.length };
  return { id: results[0]!.id };
}

/**
 * PATCH /api/apps/:appId/feedback/:ticketId/comments/:commentId — makes a
 * staff reply internal ({"internal": true}), for a note posted publicly by
 * mistake. One way only: an internal note is never made public afterwards,
 * because that would send staff-only text to the reporter.
 *
 * The reporter's views and change feed read `internal` live, so the comment
 * disappears from them; a reporter app that already fetched it keeps its copy.
 */
export async function handleMakeFeedbackCommentInternal(c: AdminContext) {
  const appId = c.req.param("appId") ?? "";
  const resolved = await resolveTicketId(c.env.DB, appId, c.req.param("ticketId"));
  if ("error" in resolved) return ticketResolveError(c, resolved);
  const ticketId = resolved.id;
  const body = (await c.req.json().catch(() => ({}))) as { internal?: unknown };
  if (body.internal !== true) {
    return c.json({ error: "only {\"internal\": true} is supported: an internal note cannot be made public" }, 400);
  }
  const rawComment = (c.req.param("commentId") ?? "").trim().toLowerCase();
  if (rawComment.length < 4 || !/^[0-9a-f-]+$/.test(rawComment)) return c.json({ error: "comment not found" }, 404);
  const { results } = await c.env.DB.prepare(
    `SELECT id, author_type, internal FROM feedback_comments
     WHERE ticket_id = ?1 AND (id = ?2 OR id LIKE ?3) ORDER BY id LIMIT 6`,
  ).bind(ticketId, rawComment, `${rawComment}%`).all<{ id: string; author_type: string; internal: number }>();
  const exact = results.find((row) => row.id === rawComment);
  if (!exact && results.length > 1) {
    return c.json({ error: `comment id prefix matches ${results.length} comments; use the full UUID` }, 409);
  }
  const comment = exact ?? results[0];
  if (!comment) return c.json({ error: "comment not found" }, 404);
  if (comment.author_type === "reporter") {
    return c.json({ error: "a reporter's own comment cannot be made internal" }, 409);
  }
  if (comment.internal === 1) return c.json({ comment: { id: comment.id, internal: true }, changed: false });
  const now = Date.now();
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE feedback_comments SET internal = 1 WHERE id = ?1 AND ticket_id = ?2 AND internal = 0")
      .bind(comment.id, ticketId),
    c.env.DB.prepare(
      `INSERT INTO audit_logs (id, app_id, action, actor, payload, created_at)
       VALUES (?1, ?2, 'feedback.comment_made_internal', ?3, ?4, ?5)`,
    ).bind(crypto.randomUUID(), appId, currentActor(c), JSON.stringify({ ticket_id: ticketId, comment_id: comment.id }), now),
  ]);
  return c.json({ comment: { id: comment.id, internal: true }, changed: true });
}

/** Map a failed ticket resolution to a JSON response. */
function ticketResolveError(c: AdminContext, r: { error: "not_found" } | { error: "ambiguous"; count: number }) {
  if (r.error === "ambiguous") {
    return c.json(
      { error: `ticket id prefix matches ${r.count} tickets; use the full UUID` },
      409,
    );
  }
  return c.json({ error: "ticket not found" }, 404);
}

/**
 * DELETE /api/apps/:appId/feedback/:ticketId/attachments — permanently removes
 * every attachment of a ticket: the stored objects (including anything else
 * under the ticket's object prefix) and their rows. The ticket and its
 * comments stay. For uploads that should never have been kept (for example a
 * crash dump holding another program's memory).
 */
export async function handleDeleteFeedbackAttachments(c: AdminContext) {
  const appId = c.req.param("appId") ?? "";
  const resolved = await resolveTicketId(c.env.DB, appId, c.req.param("ticketId"));
  if ("error" in resolved) return ticketResolveError(c, resolved);
  const ticketId = resolved.id;

  const rows = (await c.env.DB.prepare(
    "SELECT id, r2_key, filename FROM feedback_attachments WHERE ticket_id = ?1",
  ).bind(ticketId).all<{ id: string; r2_key: string; filename: string }>()).results ?? [];

  const keys = new Set(rows.map((row) => row.r2_key));
  const prefix = `feedback/${appId}/${ticketId}/`;
  let cursor: string | undefined;
  do {
    const listed = await c.env.APK_BUCKET.list(cursor ? { prefix, cursor } : { prefix });
    for (const object of listed.objects) keys.add(object.key);
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);

  const objectKeys = [...keys];
  for (let i = 0; i < objectKeys.length; i += 1000) {
    await c.env.APK_BUCKET.delete(objectKeys.slice(i, i + 1000));
  }

  const now = Date.now();
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM feedback_attachments WHERE ticket_id = ?1").bind(ticketId),
    c.env.DB.prepare(
      `INSERT INTO audit_logs (id, app_id, action, actor, payload, created_at)
       VALUES (?1, ?2, 'feedback.attachments_deleted', ?3, ?4, ?5)`,
    ).bind(
      crypto.randomUUID(),
      appId,
      currentActor(c),
      JSON.stringify({
        ticket_id: ticketId,
        attachments: rows.map((row) => ({ id: row.id, filename: row.filename })),
        objects: objectKeys.length,
      }),
      now,
    ),
  ]);

  return c.json({
    ticket_id: ticketId,
    deleted_attachments: rows.map((row) => ({ id: row.id, filename: row.filename })),
    deleted_objects: objectKeys.length,
  });
}

export async function handleGetFeedback(c: AdminContext) {
  const appId = c.req.param("appId");
  const resolved = await resolveTicketId(c.env.DB, appId, c.req.param("ticketId"));
  if ("error" in resolved) return ticketResolveError(c, resolved);
  const ticketId = resolved.id;
  const ticket = await c.env.DB.prepare(
    `SELECT t.*, ${FEEDBACK_BUILD_ORIGIN_FIELD_SQL} AS build_origin, ${CLOSURE_FIELDS_SQL}
     FROM feedback_tickets t WHERE app_id = ?1 AND id = ?2`,
  )
    .bind(appId, ticketId)
    .first();
  if (!ticket) return c.json({ error: "ticket not found" }, 404);
  const { results: attachments } = await c.env.DB.prepare(
    `SELECT id, filename, content_type, size_bytes, created_at
     FROM feedback_attachments WHERE ticket_id = ?1 ORDER BY created_at`,
  )
    .bind(ticketId)
    .all();
  const { results: comments } = await c.env.DB.prepare(
    `SELECT id, author_actor, body, internal, created_at
     FROM feedback_comments WHERE ticket_id = ?1 ORDER BY created_at`,
  )
    .bind(ticketId)
    .all();
  return c.json({ ticket, attachments, comments });
}

/**
 * On-demand (re-)symbolication of a crash ticket — powers the detail panel's
 * one-click "Symbolicate / Re-run" button (#136). Reconstructs the crash frames
 * from the stored metadata + log attachment and runs dispatchSymbolication
 * synchronously, then returns the fresh symbolication fields.
 */
export async function handleResymbolicateFeedback(c: AdminContext) {
  const appId = c.req.param("appId");
  const resolved = await resolveTicketId(c.env.DB, appId, c.req.param("ticketId"));
  if ("error" in resolved) return ticketResolveError(c, resolved);
  const ticketId = resolved.id;
  const ticket = await c.env.DB.prepare(
    "SELECT id, kind, version_code, metadata_json FROM feedback_tickets WHERE app_id = ?1 AND id = ?2",
  )
    .bind(appId, ticketId)
    .first<{ id: string; kind: string; version_code: number | null; metadata_json: string }>();
  if (!ticket) return c.json({ error: "ticket not found" }, 404);
  if (ticket.kind !== "crash" && ticket.kind !== "error") {
    return c.json({ error: "only crash/error tickets can be symbolicated" }, 400);
  }
  const app = await c.env.DB.prepare("SELECT id, platform FROM apps WHERE id = ?1")
    .bind(appId)
    .first<{ id: string; platform: string | null }>();
  if (!app) return c.json({ error: "app not found" }, 404);

  let metadata: Record<string, unknown> = {};
  try {
    metadata = JSON.parse(ticket.metadata_json || "{}") as Record<string, unknown>;
  } catch {
    metadata = {};
  }
  const logRow = await c.env.DB.prepare(
    "SELECT r2_key FROM feedback_attachments WHERE ticket_id = ?1 ORDER BY created_at LIMIT 1",
  )
    .bind(ticketId)
    .first<{ r2_key: string }>();

  await dispatchSymbolication(
    c.env,
    { id: app.id, platform: app.platform },
    ticketId,
    ticket.version_code,
    metadata,
    logRow?.r2_key ?? null,
  );

  const updated = await c.env.DB.prepare(
    "SELECT symbolication_status, symbolicated_stack, symbolicated_at FROM feedback_tickets WHERE id = ?1",
  )
    .bind(ticketId)
    .first<{
      symbolication_status: string | null;
      symbolicated_stack: string | null;
      symbolicated_at: number | null;
    }>();
  return c.json({ id: ticketId, ...(updated ?? {}) });
}

export async function handleUpdateFeedback(c: AdminContext) {
  const appId = c.req.param("appId") ?? "";
  const resolved = await resolveTicketId(c.env.DB, appId, c.req.param("ticketId"));
  if ("error" in resolved) return ticketResolveError(c, resolved);
  const ticketId = resolved.id;
  const body = (await c.req.json().catch(() => ({}))) as {
    status?: string;
    assignee?: string | null;
    closure_reason?: string | null;
    duplicate_of_ticket_id?: string | null;
  };
  if (body.status !== undefined) {
    if (!(TICKET_STATUSES as readonly string[]).includes(body.status)) {
      return c.json({ error: `status must be one of ${TICKET_STATUSES.join(", ")}` }, 400);
    }
  }
  if (body.status === undefined && body.assignee === undefined) {
    return c.json({ error: "nothing to update (status or assignee required)" }, 400);
  }
  if (body.closure_reason !== undefined) {
    if (
      typeof body.closure_reason !== "string"
      || !(FEEDBACK_CLOSURE_REASONS as readonly string[]).includes(body.closure_reason)
    ) {
      return c.json({ error: `closure_reason must be one of ${FEEDBACK_CLOSURE_REASONS.join(", ")}` }, 400);
    }
    if (body.status !== "closed") {
      return c.json({ error: "closure_reason requires status closed" }, 400);
    }
  }
  const duplicateTargetInput = body.duplicate_of_ticket_id === undefined
    ? undefined
    : typeof body.duplicate_of_ticket_id === "string"
      ? body.duplicate_of_ticket_id.trim()
      : "";
  if (body.closure_reason === "duplicate" && !duplicateTargetInput) {
    return c.json({ error: "duplicate_of_ticket_id is required for duplicate closures" }, 400);
  }
  if (body.closure_reason !== "duplicate" && duplicateTargetInput) {
    return c.json({ error: "duplicate_of_ticket_id is only valid for duplicate closures" }, 400);
  }
  const requestedAssigneeInput = body.assignee === undefined
    ? undefined
    : (typeof body.assignee === "string" ? body.assignee.trim().slice(0, 120) : "") || null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const existing = await loadFeedbackMutationSnapshot(c.env.DB, appId, ticketId);
    if (!existing) return c.json({ error: "ticket not found" }, 404);
    const requestedStatus = body.status ?? existing.status;
    let requestedClosureReason = requestedStatus === "closed"
      ? body.closure_reason ?? existing.closure_reason
      : null;
    let requestedDuplicateOfTicketId = requestedStatus === "closed"
      ? duplicateTargetInput ?? existing.duplicate_of_ticket_id
      : null;
    if (
      existing.status !== "closed"
      && requestedStatus === "closed"
      && !requestedClosureReason
    ) {
      return c.json({ error: "closure_reason is required when closing a ticket" }, 400);
    }
    if (requestedClosureReason === "duplicate") {
      const duplicate = await resolveTicketId(c.env.DB, appId, requestedDuplicateOfTicketId ?? "");
      if ("error" in duplicate) {
        return c.json({ error: "duplicate_of_ticket_id must identify one ticket in this app" }, 400);
      }
      if (duplicate.id === ticketId) {
        return c.json({ error: "a ticket cannot be a duplicate of itself" }, 400);
      }
      requestedDuplicateOfTicketId = duplicate.id;
    } else {
      requestedDuplicateOfTicketId = null;
    }
    const requestedAssignee = requestedAssigneeInput === undefined
      ? existing.assignee
      : requestedAssigneeInput;
    const statusChanged = requestedStatus !== existing.status;
    const assigneeChanged = requestedAssignee !== existing.assignee;
    const closureChanged = requestedClosureReason !== existing.closure_reason
      || requestedDuplicateOfTicketId !== existing.duplicate_of_ticket_id;
    if (!statusChanged && !assigneeChanged && !closureChanged) {
      return c.json({
        id: ticketId,
        status: existing.status,
        assignee: existing.assignee,
        closure_reason: existing.closure_reason,
        duplicate_of_ticket_id: existing.duplicate_of_ticket_id,
        updated_at: null,
        changed: false,
      });
    }

    const now = Date.now();
    const auditId = crypto.randomUUID();
    const auditPayload = JSON.stringify({
      ticket_id: ticketId,
      previous_status: existing.status,
      status: requestedStatus,
      previous_assignee: existing.assignee,
      assignee: requestedAssignee,
      previous_closure_reason: existing.closure_reason,
      closure_reason: requestedClosureReason,
      previous_duplicate_of_ticket_id: existing.duplicate_of_ticket_id,
      duplicate_of_ticket_id: requestedDuplicateOfTicketId,
    });
    const statements: D1PreparedStatement[] = [
      c.env.DB.prepare(
        `INSERT INTO audit_logs (id, app_id, action, actor, payload, created_at)
         SELECT ?1, ?2, 'feedback.update', ?3, ?4, ?5
         FROM feedback_tickets
         WHERE app_id = ?2 AND id = ?6 AND status = ?7 AND assignee IS ?8
           AND closure_reason IS ?9 AND duplicate_of_ticket_id IS ?10`,
      ).bind(
        auditId,
        appId,
        currentActor(c),
        auditPayload,
        now,
        ticketId,
        existing.status,
        existing.assignee,
        existing.closure_reason,
        existing.duplicate_of_ticket_id,
      ),
      c.env.DB.prepare(
        `UPDATE feedback_tickets
         SET status = ?1, assignee = ?2, closure_reason = ?3,
             duplicate_of_ticket_id = ?4, updated_at = ?5,
             closure_source = CASE WHEN ?13 THEN 'manual' ELSE closure_source END
         WHERE app_id = ?6 AND id = ?7 AND status = ?8 AND assignee IS ?9
           AND closure_reason IS ?10 AND duplicate_of_ticket_id IS ?11
           AND EXISTS (SELECT 1 FROM audit_logs WHERE id = ?12)`,
      ).bind(
        requestedStatus,
        requestedAssignee,
        requestedClosureReason,
        requestedDuplicateOfTicketId,
        now,
        appId,
        ticketId,
        existing.status,
        existing.assignee,
        existing.closure_reason,
        existing.duplicate_of_ticket_id,
        auditId,
        statusChanged || closureChanged ? 1 : 0,
      ),
    ];
    if (
      statusChanged
      && existing.org_id
      && existing.reporter_integration_id
      && existing.reporter_id
      && existing.reporter_active === 1
    ) {
      statements.push(...feedbackReporterEventStatements(c.env.DB, {
        eventType: "feedback:status_changed",
        orgId: existing.org_id,
        appId,
        ticketId,
        reporterIntegrationId: existing.reporter_integration_id,
        reporterId: existing.reporter_id,
        createdAt: now,
        previousStatus: existing.status,
        status: requestedStatus,
        closureReason: requestedClosureReason,
        duplicateOfTicketId: requestedDuplicateOfTicketId,
        changedBy: { type: "staff", actor: currentActor(c) },
        claimAuditId: auditId,
      }));
    }
    await c.env.DB.batch(statements);
    triggerDeliveryNow(c, c.env, now);
    const won = await c.env.DB.prepare("SELECT id FROM audit_logs WHERE id = ?1")
      .bind(auditId)
      .first();
    if (won) {
      return c.json({
        id: ticketId,
        status: requestedStatus,
        assignee: requestedAssignee,
        closure_reason: requestedClosureReason,
        duplicate_of_ticket_id: requestedDuplicateOfTicketId,
        updated_at: now,
        changed: true,
      });
    }
  }
  return c.json({ error: "feedback ticket changed concurrently; retry" }, 409);
}

type FeedbackMutationSnapshot = {
  id: string;
  status: string;
  assignee: string | null;
  closure_reason: string | null;
  duplicate_of_ticket_id: string | null;
  reporter_integration_id: string | null;
  reporter_id: string | null;
  org_id: string | null;
  reporter_active: number;
};

async function loadFeedbackMutationSnapshot(
  db: D1Database,
  appId: string,
  ticketId: string,
): Promise<FeedbackMutationSnapshot | null> {
  return db.prepare(
    `SELECT t.id, t.status, t.assignee, t.closure_reason, t.duplicate_of_ticket_id,
            t.reporter_integration_id, t.reporter_id,
            a.org_id,
            CASE WHEN ri.id IS NOT NULL AND ri.archived_at IS NULL THEN 1 ELSE 0 END AS reporter_active
     FROM feedback_tickets t
     JOIN apps a ON a.id = t.app_id
     LEFT JOIN app_reporter_integrations ri
       ON ri.id = t.reporter_integration_id AND ri.app_id = t.app_id
     WHERE t.app_id = ?1 AND t.id = ?2`,
  ).bind(appId, ticketId).first<FeedbackMutationSnapshot>();
}

export async function handleAddFeedbackComment(c: AdminContext) {
  const startedAt = performance.now();
  const appId = c.req.param("appId") ?? "";
  const rawTicketId = (c.req.param("ticketId") ?? "").trim();
  let ticketId: string;
  if (UUID_RE.test(rawTicketId)) {
    // The mutation snapshot below is the authoritative existence/ownership
    // check, so a full UUID does not need a redundant preliminary SELECT.
    ticketId = rawTicketId.toLowerCase();
  } else {
    const resolved = await resolveTicketId(c.env.DB, appId, rawTicketId);
    if ("error" in resolved) return ticketResolveError(c, resolved);
    ticketId = resolved.id;
  }
  const body = (await c.req.json().catch(() => ({}))) as {
    body?: string;
    internal?: boolean;
  };
  const text = (body.body ?? "").trim();
  if (!text) return c.json({ error: "body is required" }, 400);
  // `internal` decides whether this reaches the reporter, so it is normalised
  // exactly once here and every later use reads `isInternal`. Three sites used
  // to re-interpret the raw field with three different coercions (truthy /
  // strict / falsy), which let a string "false" store an internal note while
  // the audit recorded a public reply.
  //
  // Non-booleans are rejected rather than coerced. Coercing is not the safe
  // option it looks like: under a strict reading, `"true"` and `1` — the usual
  // way a client mis-serialises a boolean — become *public*, sending a note the
  // author meant to keep internal straight to the customer. Guessing "internal"
  // is an inconvenience; guessing "public" cannot be taken back.
  if (body.internal !== undefined && typeof body.internal !== "boolean") {
    return c.json({ error: "internal must be a boolean" }, 400);
  }
  const isInternal = body.internal === true;
  // A role-free feedback token may reply to the reporter, not write staff-only
  // notes. Checked here rather than in middleware because it depends on the body.
  const tokenPermissions = c.get("feedback_token_permissions");
  if (tokenPermissions) {
    const needed: AppPermission = isInternal ? "feedback:triage" : "feedback:comment";
    if (!tokenPermissions.has(needed)) {
      return c.json(
        {
          error: isInternal
            ? "internal notes require feedback:triage or the publisher role"
            : "replying requires feedback:comment or the publisher role",
        },
        403,
      );
    }
  }
  const ticket = await c.env.DB.prepare(
    `SELECT t.id, t.reporter_integration_id, t.reporter_id, a.org_id,
            CASE WHEN ri.id IS NOT NULL AND ri.archived_at IS NULL THEN 1 ELSE 0 END AS reporter_active
     FROM feedback_tickets t
     JOIN apps a ON a.id = t.app_id
     LEFT JOIN app_reporter_integrations ri
       ON ri.id = t.reporter_integration_id AND ri.app_id = t.app_id
     WHERE t.app_id = ?1 AND t.id = ?2`,
  )
    .bind(appId, ticketId)
    .first<{
      id: string;
      reporter_integration_id: string | null;
      reporter_id: string | null;
      org_id: string | null;
      reporter_active: number;
    }>();
  if (!ticket) return c.json({ error: "ticket not found" }, 404);
  const preflightAt = performance.now();
  const now = Date.now();
  const id = crypto.randomUUID();
  const statements = [
    c.env.DB.prepare(
      `INSERT INTO feedback_comments
       (id, ticket_id, author_actor, author_type, body, internal, created_at)
       VALUES (?1, ?2, ?3, 'staff', ?4, ?5, ?6)`,
    ).bind(id, ticketId, currentActor(c), text, isInternal ? 1 : 0, now),
    c.env.DB.prepare(
      "UPDATE feedback_tickets SET updated_at = ?1 WHERE id = ?2",
    ).bind(now, ticketId),
    c.env.DB.prepare(
      `INSERT INTO audit_logs (id, app_id, action, actor, payload, created_at)
       VALUES (?1, ?2, 'feedback.comment', ?3, ?4, ?5)`,
    ).bind(
      crypto.randomUUID(),
      appId,
      currentActor(c),
      JSON.stringify({ ticket_id: ticketId, comment_id: id, internal: isInternal }),
      now,
    ),
  ];
  // Whether the reporter's app is told about this reply: only a ticket bound to
  // an active reporter integration has a channel back to the reporter. Said in
  // the answer so the person replying knows when nobody will be notified.
  const reporterEvent: "queued" | "internal" | "no_reporter_channel" | "reporter_inactive" = isInternal
    ? "internal"
    : !ticket.org_id || !ticket.reporter_integration_id || !ticket.reporter_id
      ? "no_reporter_channel"
      : ticket.reporter_active === 1 ? "queued" : "reporter_inactive";
  if (reporterEvent === "queued" && ticket.org_id && ticket.reporter_integration_id && ticket.reporter_id) {
    statements.push(...feedbackReporterEventStatements(c.env.DB, {
      eventType: "feedback:comment_created",
      orgId: ticket.org_id,
      appId,
      ticketId,
      reporterIntegrationId: ticket.reporter_integration_id,
      reporterId: ticket.reporter_id,
      createdAt: now,
      comment: { id, author_type: "staff", author_actor: currentActor(c), body: text, created_at: now },
    }));
  }
  await c.env.DB.batch(statements);
  triggerDeliveryNow(c, c.env, now);
  const committedAt = performance.now();
  setServerTiming(c, [
    `hands_comment_preflight;dur=${timingDuration(startedAt, preflightAt)}`,
    `hands_comment_commit;dur=${timingDuration(preflightAt, committedAt)}`,
  ].join(", "));
  return c.json({ id, ticket_id: ticketId, created_at: now, reporter_event: reporterEvent }, 201);
}

export function feedbackReporterEventStatements(
  db: D1Database,
  input: {
    eventType: "feedback:comment_created" | "feedback:status_changed";
    orgId: string;
    appId: string;
    ticketId: string;
    reporterIntegrationId: string;
    reporterId: string;
    createdAt: number;
    comment?: { id: string; author_type: "staff" | "reporter" | "system"; author_actor: string; body: string; created_at: number };
    previousStatus?: string;
    status?: string;
    closureReason?: string | null;
    duplicateOfTicketId?: string | null;
    changedBy?: { type: "reporter" | "staff" | "system"; actor: string };
    claimAuditId?: string;
  },
): D1PreparedStatement[] {
  const eventId = crypto.randomUUID();
  const base = {
    eventId,
    eventType: input.eventType,
    createdAt: input.createdAt,
    orgId: input.orgId,
    appId: input.appId,
    ticketId: input.ticketId,
    reporterIntegrationId: input.reporterIntegrationId,
    reporterId: input.reporterId,
  };
  const payloadJson = input.eventType === "feedback:comment_created"
    ? buildFeedbackCommentEvent({ ...base, comment: input.comment! })
    : buildFeedbackStatusEvent({
        ...base,
        previousStatus: input.previousStatus!,
        status: input.status!,
        ...(input.closureReason !== undefined
          ? { closureReason: input.closureReason }
          : {}),
        ...(input.duplicateOfTicketId !== undefined
          ? { duplicateOfTicketId: input.duplicateOfTicketId }
          : {}),
        ...(input.changedBy ? { changedBy: input.changedBy } : {}),
      });
  return [
    db.prepare(
      `INSERT INTO feedback_events
       (id, event_type, app_id, ticket_id, reporter_integration_id,
        reporter_id, payload_json, route_outcome, route_subject, created_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6,
              CASE WHEN r.route_subject IS NULL
                THEN json_set(?7, '$.payload.route_outcome', 'route_unbound')
                ELSE json_set(?7, '$.payload.route_outcome', 'route_bound',
                                   '$.payload.route_subject', r.route_subject)
              END,
              CASE WHEN r.route_subject IS NULL THEN 'route_unbound' ELSE 'route_bound' END,
              r.route_subject, ?8
       FROM feedback_tickets t
       JOIN apps a ON a.id = t.app_id AND a.archived = 0
       JOIN app_reporter_integrations ri
         ON ri.id = t.reporter_integration_id
        AND ri.app_id = t.app_id AND ri.archived_at IS NULL
       LEFT JOIN app_reporter_routes r
         ON r.app_id = t.app_id
        AND r.reporter_integration_id = t.reporter_integration_id
        AND r.reporter_id = t.reporter_id
       WHERE t.id = ?4 AND t.app_id = ?3
         AND t.reporter_integration_id = ?5 AND t.reporter_id = ?6
         AND (?9 IS NULL OR EXISTS (SELECT 1 FROM audit_logs WHERE id = ?9))`,
    ).bind(
      eventId,
      input.eventType,
      input.appId,
      input.ticketId,
      input.reporterIntegrationId,
      input.reporterId,
      payloadJson,
      input.createdAt,
      input.claimAuditId ?? null,
    ),
    db.prepare(
      `INSERT INTO webhook_deliveries
       (id, webhook_id, event_type, event_id, payload_json,
        signing_secret, signature_key_version, reporter_delivery, status,
        attempts, max_attempts, next_attempt_at, created_at, updated_at)
       SELECT ?1 || ':' || w.id, w.id, ?2, ?1, ?3,
              w.secret, w.signature_key_version, 0, 'pending', 0, 3,
              ?4, ?4, ?4
       FROM feedback_events fe
       JOIN feedback_tickets t ON t.id = fe.ticket_id AND t.app_id = fe.app_id
       JOIN webhooks w ON w.org_id = ?5
       JOIN apps a ON a.id = fe.app_id AND a.archived = 0
       WHERE fe.id = ?1
         AND ${feedbackBuildScopeClause("standard")}
         AND w.enabled = 1 AND w.archived_at IS NULL
         AND (w.app_id IS NULL OR w.app_id = ?6)
         AND CASE WHEN json_valid(w.events_json) THEN (
           json_array_length(w.events_json) = 0
           OR EXISTS (SELECT 1 FROM json_each(w.events_json) e
                      WHERE e.value IN (?2, '*'))
         ) ELSE 0 END
         AND NOT EXISTS (
           SELECT 1 FROM app_reporter_webhook_subscriptions s
           WHERE s.webhook_id = w.id AND s.app_id = ?6
             AND s.reporter_integration_id = fe.reporter_integration_id
         )
       ON CONFLICT(webhook_id, event_id) WHERE event_id IS NOT NULL DO NOTHING`,
    ).bind(eventId, input.eventType, payloadJson, input.createdAt, input.orgId, input.appId),
    db.prepare(
      `INSERT INTO webhook_deliveries
       (id, webhook_id, event_type, event_id, payload_json,
        signing_secret, signature_key_version, reporter_delivery, status,
        attempts, max_attempts, next_attempt_at, created_at, updated_at)
       SELECT ?1 || ':' || w.id, w.id, ?2, ?1, fe.payload_json,
              w.secret, w.signature_key_version, 1, 'pending', 0, 3,
              ?3, ?3, ?3
       FROM feedback_events fe
       JOIN app_reporter_webhook_subscriptions s
         ON s.app_id = fe.app_id
        AND s.reporter_integration_id = fe.reporter_integration_id
       JOIN webhooks w ON w.id = s.webhook_id
       JOIN app_reporter_integrations ri
         ON ri.id = s.reporter_integration_id AND ri.app_id = s.app_id
       JOIN apps a ON a.id = s.app_id AND a.archived = 0
       WHERE fe.id = ?1 AND fe.route_outcome = 'route_bound'
         AND fe.route_subject IS NOT NULL
         AND w.app_id = fe.app_id AND w.org_id = ?4
         AND w.enabled = 1 AND w.archived_at IS NULL
         AND ri.archived_at IS NULL
         AND CASE WHEN json_valid(w.events_json) THEN (
           json_array_length(w.events_json) = 0
           OR EXISTS (SELECT 1 FROM json_each(w.events_json) e
                      WHERE e.value IN (?2, '*'))
         ) ELSE 0 END
       ON CONFLICT(webhook_id, event_id) WHERE event_id IS NOT NULL DO NOTHING`,
    ).bind(eventId, input.eventType, input.createdAt, input.orgId),
  ];
}

export async function handleDownloadFeedbackAttachment(c: AdminContext) {
  const appId = c.req.param("appId");
  const resolved = await resolveTicketId(c.env.DB, appId, c.req.param("ticketId"));
  if ("error" in resolved) return ticketResolveError(c, resolved);
  const ticketId = resolved.id;
  const attachmentId = c.req.param("attachmentId");
  const row = await c.env.DB.prepare(
    `SELECT fa.r2_key, fa.filename, fa.content_type, fa.size_bytes
     FROM feedback_attachments fa
     JOIN feedback_tickets t ON t.id = fa.ticket_id
     WHERE t.app_id = ?1 AND t.id = ?2 AND fa.id = ?3`,
  )
    .bind(appId, ticketId, attachmentId)
    .first<{ r2_key: string; filename: string; content_type: string | null; size_bytes: number | null }>();
  if (!row) return c.json({ error: "attachment not found" }, 404);
  // ?presign=1 — return a short-lived signed URL instead of streaming bytes.
  // Agent transports (e.g. `raft integration invoke`) UTF-8-decode response
  // bodies and corrupt binaries; a URL survives any JSON channel and the
  // agent downloads the raw bytes itself.
  if (c.req.query("presign") === "1") {
    const ttl = Math.max(
      60,
      Math.min(Number(c.env.R2_PRESIGNED_DOWNLOAD_TTL_SECONDS ?? "3600"), 24 * 3600),
    );
    const downloadUrl = await generateSignedR2Url(
      c.env,
      row.r2_key,
      ttl,
      requestOrigin(c),
    );
    return c.json({
      download_url: downloadUrl,
      expires_in: ttl,
      filename: row.filename,
      content_type: row.content_type ?? "application/octet-stream",
      size_bytes: row.size_bytes,
    });
  }
  const contentType = row.content_type ?? "application/octet-stream";
  // Serve images inline (for the ticket UI's thumbnails/lightbox) when asked;
  // everything else, and the default, downloads as an attachment.
  const inline = c.req.query("inline") === "1" && contentType.startsWith("image/");
  const direct = await redirectToPrivateDownload(c.env, { key: row.r2_key, filetype: "bin", contentType,
    contentDisposition: `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(row.filename)}` });
  if (direct) return direct;
  const object = await c.env.APK_BUCKET.get(row.r2_key);
  if (!object) return c.json({ error: "attachment blob missing" }, 404);
  return new Response(object.body, {
    headers: {
      "content-type": contentType,
      "content-disposition": inline
        ? `inline; filename="${row.filename}"`
        : `attachment; filename="${row.filename}"`,
      "cache-control": "private, max-age=300",
    },
  });
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function sha256BufferHex(input: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", input);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}
