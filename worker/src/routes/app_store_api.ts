/**
 * Generic App Store Connect API passthrough for one app.
 *
 * POST /api/apps/:appId/app-store/api  { method, path, body? }
 *
 * Calls https://api.appstoreconnect.apple.com<path> with the app's stored ASC
 * key and returns Apple's status and body unchanged, so anything the ASC API
 * offers is reachable without a dedicated Hands route. The key itself never
 * leaves the Worker. App admins only; every non-GET call is audit-logged with
 * its method, path and Apple's status.
 */
import type { Context } from "hono";
import type { AdminEnv } from "../middleware/auth";
import { getAscCredentials } from "../lib/asc_credentials";
import { ASC_API_BASE, createAscJwt, parseAscRateLimit, type AscApiCredentials } from "../lib/asc_api";
import { insertAuditLog } from "../lib/permissions";

type AdminContext = Context<AdminEnv & { Bindings: Env }>;

export const ASC_PASSTHROUGH_METHODS = ["GET", "POST", "PATCH", "DELETE"] as const;
type Method = (typeof ASC_PASSTHROUGH_METHODS)[number];

/** Apple's response text beyond this is not returned (ASC JSON pages are far smaller). */
export const ASC_PASSTHROUGH_MAX_CHARS = 8 * 1024 * 1024;

/**
 * Accepts only an absolute ASC API path such as `/v1/apps/123/builds?limit=5`.
 * Returns the URL to call, or an error code. The resolved URL must stay on the
 * ASC API origin, so the JWT is never sent anywhere else.
 */
export function ascPassthroughUrl(path: unknown): { ok: true; url: URL } | { ok: false; code: string } {
  if (typeof path !== "string" || path.length === 0 || path.length > 4096) return { ok: false, code: "INVALID_PATH" };
  if (!/^\/v\d+\//.test(path)) return { ok: false, code: "INVALID_PATH" };
  // No control characters, whitespace, backslashes, fragments or dot segments.
  if (/[\s\\#\x00-\x1f\x7f]/.test(path) || /(^|\/)\.\.?(\/|\?|$)/.test(path) || path.includes("//")) {
    return { ok: false, code: "INVALID_PATH" };
  }
  let url: URL;
  try {
    url = new URL(path, ASC_API_BASE);
  } catch {
    return { ok: false, code: "INVALID_PATH" };
  }
  // Re-check after parsing: percent-encoded dot segments (%2e%2e) are resolved by the parser.
  if (url.origin !== new URL(ASC_API_BASE).origin || url.username || url.password || !/^\/v\d+\//.test(url.pathname)) {
    return { ok: false, code: "INVALID_PATH" };
  }
  return { ok: true, url };
}

export async function handleAscPassthrough(c: AdminContext) {
  const appId = c.req.param("appId") ?? "";
  const input = await c.req.json<{ method?: unknown; path?: unknown; body?: unknown }>().catch(() => null);
  if (!input || typeof input !== "object") {
    return c.json({ error: "body must be JSON: { method, path, body? }", code: "INVALID_REQUEST" }, 400);
  }
  const method = typeof input.method === "string" ? input.method.toUpperCase() : "";
  if (!(ASC_PASSTHROUGH_METHODS as readonly string[]).includes(method)) {
    return c.json({ error: `method must be one of ${ASC_PASSTHROUGH_METHODS.join(", ")}`, code: "INVALID_METHOD" }, 400);
  }
  const target = ascPassthroughUrl(input.path);
  if (!target.ok) {
    return c.json({ error: "path must be an App Store Connect API path starting with /v<N>/, e.g. /v1/apps", code: target.code }, 400);
  }
  if (method === "GET" && input.body !== undefined) {
    return c.json({ error: "a GET request takes no body", code: "INVALID_REQUEST" }, 400);
  }
  if (!c.env.ASC_CRED_ENC_KEY) {
    return c.json({ error: "App Store Connect credentials are not available on this server", code: "ASC_NOT_CONFIGURED" }, 503);
  }
  // Typed as the API view: getAscCredentials attaches the quota recorder (onRateLimit).
  const creds: AscApiCredentials | null = await getAscCredentials(c.env.DB, c.env.ASC_CRED_ENC_KEY, appId).catch(() => null);
  if (!creds) return c.json({ error: "this app has no App Store Connect API key", code: "ASC_NOT_CONFIGURED" }, 409);

  const path = `${target.url.pathname}${target.url.search}`;
  const jwt = await createAscJwt(creds);
  let res: Response;
  try {
    res = await fetch(target.url.toString(), {
      method: method as Method,
      redirect: "manual",
      headers: {
        authorization: `Bearer ${jwt}`,
        ...(input.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(input.body !== undefined ? { body: JSON.stringify(input.body) } : {}),
    });
  } catch {
    return c.json({ error: "App Store Connect could not be reached", code: "ASC_UNREACHABLE" }, 502);
  }
  const rateLimit = parseAscRateLimit(res.headers.get("x-rate-limit"));
  if (creds.onRateLimit && (rateLimit || res.status === 429)) {
    await Promise.resolve(creds.onRateLimit(rateLimit ?? { limit: 0, remaining: 0, observed_at: Date.now() }, res.status === 429))
      .catch(() => undefined);
  }
  const text = await res.text();
  const truncated = text.length > ASC_PASSTHROUGH_MAX_CHARS;
  let body: unknown = null;
  if (!truncated && text) {
    try { body = JSON.parse(text); } catch { body = text; }
  }
  if (method !== "GET") {
    await insertAuditLog(c.env.DB, c, {
      app_id: appId,
      action: "asc.api_passthrough",
      payload: { method, path: target.url.pathname, asc_status: res.status },
    });
  }
  return c.json({
    method,
    path,
    status: res.status,
    rate_limit: rateLimit ? { limit: rateLimit.limit, remaining: rateLimit.remaining } : null,
    body: truncated ? null : body,
    ...(truncated ? { truncated: true, error: `Apple's response is larger than ${ASC_PASSTHROUGH_MAX_CHARS} characters; narrow it with limit or fields[...]` } : {}),
  });
}
