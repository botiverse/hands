/**
 * HTTP client for the Quiver Worker API.
 *
 * Mirrors the shape of admin/src/lib/api.ts and sends the saved Hands JWT as
 * Authorization: Bearer.
 *
 * Endpoints called by the CLI use `requireAppRole("viewer")` or
 * `requireOrgRole("member")` after the user has logged in via `hands login`.
 */

import { resolveApiBase, resolveAuthToken } from "./config.js";
import { admitAgent } from "./agent_env.js";
import { getFreshAgentAccessToken, forceRefreshAgentToken } from "./agent_refresh.js";
import { readEnv } from "./env.js";
import { Blob } from "node:buffer";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";

/**
 * Resolve the bearer for a request. In a managed agent this proactively refreshes the
 * stored Hands token when it is near expiry (single-flight); a broken agent env yields
 * no token (fail closed). Human/CI use the ordinary resolver.
 */
async function resolveBearer(): Promise<string | undefined> {
  const admission = admitAgent();
  if (admission.kind === "agent") {
    return (await getFreshAgentAccessToken(admission.env)) ?? undefined;
  }
  if (admission.kind === "fail_closed") {
    // Fail closed - do NOT fall back to human credentials - but fail LOUDLY. Returning
    // undefined here made the request go out unauthenticated and surface as a bare 401.
    throw new AgentEnvironmentError(admission.reason);
  }
  return resolveAuthToken();
}

/**
 * Run a bearer-parameterized request with agent-aware auth, shared by every CLI HTTP
 * path (`apiRequest`, `apiUploadFile`, and `hands api`): resolve the bearer (proactive
 * refresh in agent mode). Unless opted out, a 401 in agent mode forces ONE refresh
 * and retry. `doFetch` MUST build a fresh request each call — a request body stream
 * cannot be reused across attempts. Callers can disable the reactive 401 retry for
 * non-idempotent requests or reads with side effects; proactive refresh remains.
 */
export async function agentAwareFetch(
  doFetch: (bearer: string | undefined) => Promise<Response>,
  opts: { retryOnUnauthorized?: boolean } = {},
): Promise<Response> {
  let res = await doFetch(await resolveBearer());
  // A mutation without a provider idempotency key must be able to opt out: an
  // intermediary's 401 does not prove that the first request did not reach the server.
  // The proactive refresh in resolveBearer still happens before that first request.
  if (opts.retryOnUnauthorized !== false && res.status === 401) {
    const admission = admitAgent();
    if (admission.kind === "agent") {
      const refreshed = await forceRefreshAgentToken(admission.env);
      if (refreshed) res = await doFetch(refreshed);
    }
  }
  return res;
}

// Failures that happen before the request leaves this machine: nothing reached
// the server, so any request (a POST included) can be sent again.
const CONNECT_FAILURE_CODES = new Set([
  "ETIMEDOUT", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "EAI_AGAIN", "ENOTFOUND",
  "UND_ERR_CONNECT_TIMEOUT",
]);

function causeCodes(error: unknown): string[] {
  const codes: string[] = [];
  let current: unknown = error;
  for (let depth = 0; current && typeof current === "object" && depth < 4; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string") codes.push(code);
    // Happy-eyeballs connects report one error per address.
    const errors = (current as { errors?: unknown }).errors;
    if (Array.isArray(errors)) for (const e of errors) {
      const c = (e as { code?: unknown } | null)?.code;
      if (typeof c === "string") codes.push(c);
    }
    current = (current as { cause?: unknown }).cause;
  }
  return codes;
}

/** fetch() failed while connecting (timeout, refused, DNS), before sending anything. */
export function isConnectFailure(error: unknown): boolean {
  if (!(error instanceof TypeError)) return false;
  const codes = causeCodes(error);
  return codes.length > 0 && codes.every((c) => CONNECT_FAILURE_CODES.has(c));
}

/** fetch() failed without an HTTP answer (connect failure, reset, closed socket). */
export function isTransportFailure(error: unknown): boolean {
  return error instanceof TypeError && /fetch failed/i.test(error.message);
}

export let transportRetryDelayMs = 1000;
export function setTransportRetryDelayMs(ms: number) { transportRetryDelayMs = ms; }

/**
 * Runs `send` up to `attempts` times while it fails as `retryable` says; each
 * call must build a fresh request.
 */
export async function withTransportRetry<T>(
  send: () => Promise<T>,
  retryable: (error: unknown) => boolean = isConnectFailure,
  attempts = 3,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await send();
    } catch (error) {
      if (attempt >= attempts || !retryable(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, transportRetryDelayMs * attempt));
    }
  }
}

/** The id to quote when reporting a failed request: ours, else Cloudflare's ray. */
export function responseRequestId(res: Response): string | null {
  return res.headers.get("x-request-id") ?? res.headers.get("cf-ray");
}

export class QuiverApiError extends Error {
  readonly status: number;
  readonly body: unknown;
  readonly requestId: string | undefined;
  constructor(status: number, body: unknown, message: string, requestId?: string | null) {
    super(message);
    this.name = "QuiverApiError";
    this.status = status;
    this.body = body;
    this.requestId = requestId ?? undefined;
  }
}

/** A 401 can come from an intermediary after the request reached the server. */
export function warnNo401Retry(status: number): void {
  if (status === 401) {
    console.error("No automatic 401 retry was attempted. The outcome may be unknown; inspect current state before retrying.");
  }
}

/**
 * Raised when the process looks like a managed agent (some agent markers present) but
 * the agent environment is incomplete or invalid, so there is no credential to send.
 *
 * Without this, admission failure degraded into an unauthenticated request and the user
 * saw a bare 401 - indistinguishable from an expired or revoked token, which sent people
 * looking at token lifetimes instead of the environment. Carry the reason and say what to
 * do, so the failure names its own cause.
 */
export class AgentEnvironmentError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(
      `Not usable as an agent request: the agent environment is incomplete or invalid (${reason}). ` +
        "No credential was sent, so this is not an expired token. Either fix the agent " +
        "environment, or run `raft integration invoke` from the managed session.",
    );
    this.name = "AgentEnvironmentError";
    this.reason = reason;
  }
}

let currentApiBase: string | null = null;

export function setApiBase(url: string): void {
  currentApiBase = url;
}

export function getApiBase(): string {
  return currentApiBase ?? resolveApiBase();
}

export interface ApiRequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown;
  /** Send this text as the body instead of JSON, with `contentType`. */
  textBody?: string;
  contentType?: string;
  query?: Record<string, string | number | boolean | null | undefined>;
  raw?: boolean; // when true, return Response instead of parsed JSON
  signal?: AbortSignal;
  /** Set false when a 401 cannot safely be retried, including reads with side effects. */
  retryOnUnauthorized?: boolean;
}

export async function apiRequest<T = unknown>(
  path: string,
  opts: ApiRequestOptions = {},
): Promise<T> {
  const url = new URL(path.startsWith("/") ? path : `/${path}`, getApiBase());
  if (opts.query) {
    for (const [k, v] of Object.entries(opts.query)) {
      if (v === null || v === undefined) continue;
      url.searchParams.set(k, String(v));
    }
  }
  const baseHeaders: Record<string, string> = {
    accept: "application/json",
  };
  let body: string | undefined;
  if (opts.body !== undefined) {
    baseHeaders["content-type"] = "application/json";
    body = JSON.stringify(opts.body);
  } else if (opts.textBody !== undefined) {
    baseHeaders["content-type"] = opts.contentType ?? "text/plain; charset=utf-8";
    body = opts.textBody;
  }
  const doFetch = (bearer: string | undefined) => {
    const headers = { ...baseHeaders };
    if (bearer) headers.authorization = `Bearer ${bearer}`;
    return withTransportRetry(() => fetch(url.toString(), {
      method: opts.method ?? "GET",
      headers,
      ...(body !== undefined ? { body } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    }));
  };
  const res = await agentAwareFetch(doFetch, opts.retryOnUnauthorized === undefined ? {} : { retryOnUnauthorized: opts.retryOnUnauthorized });
  if (readEnv("VERBOSE") === "1") {
    console.error(`> ${opts.method ?? "GET"} ${url}`);
    console.error(`< ${res.status}`);
  }
  if (opts.retryOnUnauthorized === false) warnNo401Retry(res.status);
  if (opts.raw) return (res as unknown) as T;
  const text = await res.text();
  let data: unknown = text;
  if (text.length > 0) {
    try {
      data = JSON.parse(text);
    } catch {
      // keep as text
    }
  }
  if (!res.ok) {
    const msg =
      typeof data === "object" && data && "error" in data
        ? String((data as { error: unknown }).error)
        : `${res.status} ${res.statusText}`;
    throw new QuiverApiError(res.status, data, msg, responseRequestId(res));
  }
  return data as T;
}

export async function apiUploadFile<T = unknown>(
  path: string,
  filePath: string,
  fieldName = "apk",
): Promise<T> {
  const url = new URL(path.startsWith("/") ? path : `/${path}`, getApiBase());
  const bytes = await readFile(filePath);
  const name = basename(filePath);
  // Upload is a primary product path, so it uses the SAME agent-aware request + one-401
  // as every other call. The multipart body is rebuilt per attempt: a body stream can't
  // be reused, and agent mode may retry once after a 401.
  const res = await agentAwareFetch((bearer) => {
    const form = new FormData();
    form.append(fieldName, new Blob([bytes]), name);
    const headers: Record<string, string> = { accept: "application/json" };
    if (bearer) headers.authorization = `Bearer ${bearer}`;
    return fetch(url.toString(), { method: "POST", headers, body: form });
  });
  if (readEnv("VERBOSE") === "1") {
    console.error(`> POST ${url}`);
    console.error(`< ${res.status}`);
  }
  const text = await res.text();
  let data: unknown = text;
  if (text.length > 0) {
    try {
      data = JSON.parse(text);
    } catch {
      // keep as text
    }
  }
  if (!res.ok) {
    const msg =
      typeof data === "object" && data && "error" in data
        ? String((data as { error: unknown }).error)
        : `${res.status} ${res.statusText}`;
    throw new QuiverApiError(res.status, data, msg, responseRequestId(res));
  }
  return data as T;
}

/**
 * POST multipart/form-data: text fields plus files (all read up front, so the
 * body can be rebuilt if agent mode retries after a 401). Errors throw
 * QuiverApiError with the server's `error` message.
 */
export async function apiPostMultipart<T = unknown>(
  path: string,
  fields: Record<string, string>,
  files: Array<{ field: string; path: string }>,
  opts: { retryOnUnauthorized?: boolean } = {},
): Promise<T> {
  const url = new URL(path.startsWith("/") ? path : `/${path}`, getApiBase());
  const parts = await Promise.all(files.map(async (file) => ({ ...file, bytes: await readFile(file.path), name: basename(file.path) })));
  const res = await agentAwareFetch((bearer) => {
    const form = new FormData();
    for (const [name, value] of Object.entries(fields)) form.append(name, value);
    for (const part of parts) form.append(part.field, new Blob([part.bytes]), part.name);
    const headers: Record<string, string> = { accept: "application/json" };
    if (bearer) headers.authorization = `Bearer ${bearer}`;
    return fetch(url.toString(), { method: "POST", headers, body: form });
  }, { retryOnUnauthorized: opts.retryOnUnauthorized ?? true });
  if (opts.retryOnUnauthorized === false) warnNo401Retry(res.status);
  const text = await res.text();
  let data: unknown = text;
  if (text.length > 0) {
    try { data = JSON.parse(text); } catch { /* keep as text */ }
  }
  if (!res.ok) {
    const msg = typeof data === "object" && data && "error" in data ? String((data as { error: unknown }).error) : `${res.status} ${res.statusText}`;
    throw new QuiverApiError(res.status, data, msg, responseRequestId(res));
  }
  return data as T;
}
