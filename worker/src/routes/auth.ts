/**
 * Login with Raft routes.
 *
 * The Raft OAuth code and Raft access token never leave the Worker. The
 * browser receives a Hands-signed JWT for Authorization: Bearer requests.
 */

import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import {
  accountActor,
  accountForRequestedOrg,
  ACTIVE_ORG_HEADER,
  loadAccountFromAuthToken,
  SESSION_COOKIE,
  type AdminAccount,
} from "../middleware/auth";
import {
  businessOrigin,
  configuredProductionHost,
  dashboardOrigin,
  isSecureRequest,
  requestOrigin,
  sharedCookieDomain,
} from "../lib/origin";
import { encryptAdminRaftToken } from "../lib/admin_raft_token";
import { loadDeployToken, resolveDeployTokenPermissions } from "../lib/deploy_tokens";
import { SIGNED_IN_HINT_COOKIE, oauthErrorCode, raftHostAutoSignIn } from "../lib/raft_host_sign_in";
import { loginErrorResponse } from "../lib/login_error_page";

const LOGIN_PENDING_COOKIE = "quiver_raft_login_pending";
const LOGIN_RETURN_COOKIE = "quiver_raft_return";
const BROWSER_LOGIN_PROOF_COOKIE_PREFIX = "quiver_raft_login_proof_";
const BROWSER_LOGIN_STATE_TTL_MS = 10 * 60 * 1000;

type BrowserLoginState = {
  v: 2;
  purpose: "hands-browser-login";
  nonce: string;
  browser_proof_sha256: string;
  return_path: string;
  iat: number;
  exp: number;
};

export type RaftTokenResponse = {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  scope: string;
};

export type RaftUserinfo = {
  sub: string;
  type: "human" | "agent";
  scope: string;
  client_id: string;
  client_name: string;
  // Server-mode logins name the one Raft server the token is bound to. An
  // account-mode login (RFC 079) leaves all three out: its token stands for
  // the person on every server where Hands is installed, listed by
  // /api/oauth/servers.
  server_id?: string;
  server_slug?: string;
  server_role?: string;
  preferred_username?: string | null;
  name?: string | null;
  avatar_url?: string | null;
  picture?: string | null;
  description?: string | null;
};

/** A Raft identity bound to one server: a server-mode userinfo, or an
 *  account-mode userinfo paired with one entry of /api/oauth/servers. */
export type RaftServerIdentity = RaftUserinfo & { server_id: string; server_slug: string };

/** One server-bound identity of a login, with what the login said of it. */
export type RaftLoginIdentity = {
  identity: RaftServerIdentity;
  // The server's display name (account mode only).
  serverName: string | null;
  // From an account-mode login, where the person picked no server.
  accountMode: boolean;
};

/** One entry of GET /api/oauth/servers. */
export type RaftServer = { id: string; slug: string; name: string; role: string };

type LoginResult = {
  account: AdminAccount;
  authToken: { token: string; expiresAt: number };
};

function now() {
  return Date.now();
}

function appOrigin(c: Context<{ Bindings: Env }>): string {
  return requestOrigin(c);
}

function secureCookie(c: Context<{ Bindings: Env }>): boolean {
  return isSecureRequest(c);
}

function isHandsProductionHost(c: Context<{ Bindings: Env }>): boolean {
  const hostname = new URL(c.req.url).hostname;
  return configuredProductionHost(c.env, hostname);
}

function sharedCookieDomainOption(
  c: Context<{ Bindings: Env }>,
): { domain: string } | Record<string, never> {
  const domain = sharedCookieDomain(c.env);
  return isHandsProductionHost(c) && domain ? { domain } : {};
}

function callbackUrl(c: Context<{ Bindings: Env }>): string {
  const origin = isHandsProductionHost(c)
    ? businessOrigin(c.env, () => appOrigin(c))
    : appOrigin(c);
  return `${origin}/login/raft/callback`;
}

function browserReturnUrl(
  c: Context<{ Bindings: Env }>,
  returnPath: string,
): string {
  return isHandsProductionHost(c)
    ? `${dashboardOrigin(c.env, () => appOrigin(c))}${returnPath}`
    : returnPath;
}

export function requireRaftConfig(c: Context<{ Bindings: Env }>) {
  const clientId = c.env.RAFT_CLIENT_ID;
  const clientSecret = c.env.RAFT_CLIENT_SECRET;
  const raftOrigin = c.env.RAFT_ORIGIN;
  const raftApiOrigin = c.env.RAFT_API_ORIGIN;
  const business = c.env.BUSINESS_ORIGIN;
  const dashboard = c.env.DASHBOARD_ORIGIN;
  const missing = [
    clientId ? undefined : "RAFT_CLIENT_ID",
    clientSecret ? undefined : "RAFT_CLIENT_SECRET",
    raftOrigin ? undefined : "RAFT_ORIGIN",
    raftApiOrigin ? undefined : "RAFT_API_ORIGIN",
    business ? undefined : "BUSINESS_ORIGIN",
    dashboard ? undefined : "DASHBOARD_ORIGIN",
  ].filter((key): key is string => Boolean(key));
  if (missing.length > 0) {
    return {
      ok: false as const,
      response: c.json(
        {
          error: "Login with Raft is not configured",
          missing,
          detail: `Set ${missing.join(", ")} on the Worker before using Login with Raft.`,
        },
        503,
      ),
    };
  }
  return {
    ok: true as const,
    clientId: clientId!,
    clientSecret: clientSecret!,
    raftOrigin: raftOrigin!,
    raftApiOrigin: raftApiOrigin!,
  };
}

/**
 * Start Login with Raft at Raft's standard authorization endpoint. Raft owns
 * where it sends the browser next (its own login/consent pages) and validates
 * redirect_uri against the client's registered callbacks; Raft Desktop's
 * built-in browser only takes over this standard request, never Raft's own
 * setup page.
 */
export function raftAuthorizeUrl(
  config: { clientId: string; raftApiOrigin: string },
  redirectUri: string,
  state?: string,
): string {
  const url = new URL("/api/oauth/authorize", config.raftApiOrigin);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("scope", "openid profile");
  if (state) url.searchParams.set("state", state);
  return url.toString();
}

function normalizeReturnPath(raw: string | undefined): string {
  if (!raw || !raw.startsWith("/") || raw.startsWith("//")) return "/";
  if (raw.startsWith("/api/") || raw.startsWith("/login/")) return "/";
  return raw;
}

function randomToken(bytes = 32): string {
  const data = new Uint8Array(bytes);
  crypto.getRandomValues(data);
  return Array.from(data)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function sha256Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function base64UrlUtf8(input: string): string {
  return base64Utf8(input)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function base64UrlBytes(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function base64UrlToBytes(input: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) return null;
  const padded = input.replace(/-/g, "+").replace(/_/g, "/").padEnd(
    input.length + ((4 - (input.length % 4)) % 4),
    "=",
  );
  try {
    const binary = atob(padded);
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch {
    return null;
  }
}

async function browserLoginStateKey(clientSecret: string) {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(`hands-browser-login-state-v2:${clientSecret}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

async function createBrowserLoginState(
  clientSecret: string,
  returnPath: string,
  nonce: string,
  browserProofSha256: string,
): Promise<string> {
  const issuedAt = now();
  const payload: BrowserLoginState = {
    v: 2,
    purpose: "hands-browser-login",
    nonce,
    browser_proof_sha256: browserProofSha256,
    return_path: returnPath,
    iat: Math.floor(issuedAt / 1000),
    exp: Math.floor((issuedAt + BROWSER_LOGIN_STATE_TTL_MS) / 1000),
  };
  const encodedPayload = base64UrlUtf8(JSON.stringify(payload));
  const signature = await crypto.subtle.sign(
    "HMAC",
    await browserLoginStateKey(clientSecret),
    new TextEncoder().encode(encodedPayload),
  );
  return `${encodedPayload}.${base64UrlBytes(new Uint8Array(signature))}`;
}

async function verifyBrowserLoginState(
  clientSecret: string,
  state: string,
): Promise<BrowserLoginState | null> {
  const [encodedPayload, encodedSignature, ...extra] = state.split(".");
  if (!encodedPayload || !encodedSignature || extra.length > 0) return null;
  const signature = base64UrlToBytes(encodedSignature);
  const payloadBytes = base64UrlToBytes(encodedPayload);
  if (!signature || !payloadBytes) return null;
  const validSignature = await crypto.subtle.verify(
    "HMAC",
    await browserLoginStateKey(clientSecret),
    signature,
    new TextEncoder().encode(encodedPayload),
  );
  if (!validSignature) return null;

  try {
    const payload = JSON.parse(new TextDecoder().decode(payloadBytes)) as Partial<BrowserLoginState>;
    const currentTime = Math.floor(now() / 1000);
    if (
      payload.v !== 2 ||
      payload.purpose !== "hands-browser-login" ||
      typeof payload.nonce !== "string" ||
      !/^[a-f0-9]{32}$/.test(payload.nonce) ||
      typeof payload.browser_proof_sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(payload.browser_proof_sha256) ||
      typeof payload.return_path !== "string" ||
      normalizeReturnPath(payload.return_path) !== payload.return_path ||
      typeof payload.iat !== "number" ||
      typeof payload.exp !== "number" ||
      payload.iat > currentTime + 60 ||
      payload.exp <= currentTime ||
      payload.exp - payload.iat !== BROWSER_LOGIN_STATE_TTL_MS / 1000
    ) {
      return null;
    }
    return payload as BrowserLoginState;
  } catch {
    return null;
  }
}

function browserLoginProofCookieName(nonce: string): string {
  return `${BROWSER_LOGIN_PROOF_COOKIE_PREFIX}${nonce}`;
}

function timingSafeEqualText(left: string, right: string): boolean {
  const leftBytes = new TextEncoder().encode(left);
  const rightBytes = new TextEncoder().encode(right);
  if (leftBytes.byteLength !== rightBytes.byteLength) return false;
  if (typeof crypto.subtle.timingSafeEqual === "function") {
    return crypto.subtle.timingSafeEqual(leftBytes, rightBytes);
  }
  let difference = 0;
  for (let index = 0; index < leftBytes.byteLength; index += 1) {
    difference |= leftBytes[index]! ^ rightBytes[index]!;
  }
  return difference === 0;
}

export async function createSignedJwt(
  env: Env,
  accountId: string,
  issuedAt: number,
  expiresAt: number,
  jwtId: string,
): Promise<string> {
  const secret = env.SIGNED_URL_SECRET || env.RAFT_CLIENT_SECRET;
  if (!secret) throw new Error("SIGNED_URL_SECRET or RAFT_CLIENT_SECRET is required for auth JWTs");
  const header = base64UrlUtf8(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = base64UrlUtf8(JSON.stringify({
    iss: businessOrigin(env),
    aud: "hands-dashboard",
    sub: accountId,
    jti: jwtId,
    iat: Math.floor(issuedAt / 1000),
    exp: Math.floor(expiresAt / 1000),
  }));
  const signingInput = `${header}.${payload}`;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(`hands-auth-jwt-v1:${secret}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${base64UrlBytes(new Uint8Array(signature))}`;
}

function base64Utf8(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function safeJsonSlice(text: string): string {
  return text.replace(/code=[^&\s"]+/g, "code=<redacted>").slice(0, 500);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function slugifyOrgPart(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "raft"
  );
}

export function isUserAllowed(env: Env, userinfo: { server_id: string; server_slug: string }): boolean {
  const serverIds = (env.RAFT_ALLOWED_SERVER_IDS || "")
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
  const serverSlugs = (env.RAFT_ALLOWED_SERVER_SLUGS || "")
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
  if (serverIds.length === 0 && serverSlugs.length === 0) return true;
  return (
    serverIds.includes(userinfo.server_id) ||
    serverSlugs.includes(userinfo.server_slug)
  );
}

export async function exchangeRaftCode(
  apiOrigin: string,
  clientId: string,
  clientSecret: string,
  code: string,
  redirectUri?: string,
): Promise<RaftTokenResponse> {
  const response = await fetch(`${apiOrigin}/api/oauth/token`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Basic ${base64Utf8(`${clientId}:${clientSecret}`)}`,
    },
    body: JSON.stringify({
      grant_type: "authorization_code",
      code,
      ...(redirectUri ? { redirect_uri: redirectUri } : {}),
    }),
  });

  if (!response.ok) {
    const text = safeJsonSlice(await response.text());
    throw new Error(`Raft token exchange failed (${response.status}): ${text}`);
  }
  return response.json() as Promise<RaftTokenResponse>;
}

export async function fetchRaftUserinfo(
  apiOrigin: string,
  accessToken: string,
): Promise<RaftUserinfo> {
  const response = await fetch(`${apiOrigin}/api/oauth/userinfo`, {
    headers: {
      authorization: `Bearer ${accessToken}`,
    },
  });
  if (!response.ok) {
    const text = safeJsonSlice(await response.text());
    throw new Error(`Raft userinfo failed (${response.status}): ${text}`);
  }
  return response.json() as Promise<RaftUserinfo>;
}

export async function fetchRaftServers(
  apiOrigin: string,
  accessToken: string,
): Promise<RaftServer[]> {
  const response = await fetch(`${apiOrigin}/api/oauth/servers`, {
    headers: {
      authorization: `Bearer ${accessToken}`,
    },
  });
  if (!response.ok) {
    const text = safeJsonSlice(await response.text());
    throw new Error(`Raft servers failed (${response.status}): ${text}`);
  }
  const body = (await response.json()) as { servers?: RaftServer[] };
  return Array.isArray(body.servers) ? body.servers : [];
}

/**
 * The server-bound identities one Login with Raft stands for.
 *
 * Server mode: the userinfo's own server. Account mode (no server_id in the
 * userinfo): one identity per server /api/oauth/servers lists, carrying that
 * server's slug and the person's live role there. Servers outside
 * RAFT_ALLOWED_SERVER_IDS / _SLUGS are dropped either way.
 */
export async function raftLoginIdentities(
  env: Env,
  apiOrigin: string,
  accessToken: string,
  userinfo: RaftUserinfo,
): Promise<RaftLoginIdentity[]> {
  if (userinfo.server_id) {
    const identity = { ...userinfo, server_id: userinfo.server_id, server_slug: userinfo.server_slug ?? "" };
    return isUserAllowed(env, identity) ? [{ identity, serverName: null, accountMode: false }] : [];
  }
  const servers = await fetchRaftServers(apiOrigin, accessToken);
  return servers
    .filter((server) => typeof server.id === "string" && server.id !== "")
    .map((server) => ({
      identity: {
        ...userinfo,
        server_id: server.id,
        server_slug: server.slug ?? "",
        server_role: server.role,
      },
      serverName: server.name || null,
      accountMode: true,
    }))
    .filter(({ identity }) => isUserAllowed(env, identity));
}

/**
 * Upsert the Hands account and organization membership for every identity
 * of one login and return the account the session starts in: the one the
 * person signed in to most recently before, else the first. The others stay
 * reachable through the organization switcher (x-hands-org-id), which links
 * accounts of the same Raft subject.
 */
export async function signInRaftIdentities(
  db: D1Database,
  identities: RaftLoginIdentity[],
): Promise<AdminAccount | null> {
  let primary: { account: AdminAccount; lastLogin: number } | null = null;
  for (const { identity, serverName, accountMode } of identities) {
    const previous = await db
      .prepare(
        `SELECT last_login_at FROM raft_accounts
         WHERE provider = 'raft' AND provider_subject = ?1 AND server_id = ?2`,
      )
      .bind(identity.sub, identity.server_id)
      .first<{ last_login_at: number }>();
    const account = await upsertRaftAccount(db, identity);
    const membership = await upsertRaftOrgMembership(db, account, serverName, accountMode);
    account.org_id = membership.org_id;
    account.org_role = membership.org_role;
    const lastLogin = previous?.last_login_at ?? -1;
    if (!primary || lastLogin > primary.lastLogin) primary = { account, lastLogin };
  }
  return primary?.account ?? null;
}

export async function upsertRaftAccount(
  db: D1Database,
  userinfo: RaftServerIdentity,
): Promise<AdminAccount> {
  const timestamp = now();
  const displayName =
    userinfo.name || userinfo.preferred_username || "Raft user";
  const rawProfile = JSON.stringify(userinfo);

  await db
    .prepare(
      `INSERT INTO raft_accounts
       (id, provider, provider_subject, server_id, server_slug,
        principal_type, server_role, username, display_name, avatar_url,
        raw_profile, created_at, updated_at, last_login_at)
       VALUES (?1, 'raft', ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11, ?11)
       ON CONFLICT(provider, provider_subject, server_id) DO UPDATE SET
         server_slug = excluded.server_slug,
         principal_type = excluded.principal_type,
         server_role = excluded.server_role,
         username = excluded.username,
         display_name = excluded.display_name,
         avatar_url = excluded.avatar_url,
         raw_profile = excluded.raw_profile,
         updated_at = excluded.updated_at,
         last_login_at = excluded.last_login_at`,
    )
    .bind(
      crypto.randomUUID(),
      userinfo.sub,
      userinfo.server_id,
      userinfo.server_slug,
      userinfo.type,
      userinfo.server_role ?? null,
      userinfo.preferred_username ?? null,
      displayName,
      userinfo.picture ?? null,
      rawProfile,
      timestamp,
    )
    .run();

  const account = await db
    .prepare(
      `SELECT * FROM raft_accounts
       WHERE provider = 'raft' AND provider_subject = ?1 AND server_id = ?2`,
    )
    .bind(userinfo.sub, userinfo.server_id)
    .first<AdminAccount>();
  if (!account) throw new Error("Raft account upsert did not return an account");
  return account;
}

function roleFromRaftServerRole(role: string | null | undefined) {
  const normalized = (role || "").toLowerCase();
  if (normalized === "owner") return "owner";
  if (normalized === "admin") return "admin";
  return null;
}

async function isFirstHumanInServer(db: D1Database, serverId: string, accountId: string) {
  const row = await db
    .prepare(
      `SELECT id
       FROM raft_accounts
       WHERE server_id = ?1 AND principal_type = 'human'
       ORDER BY created_at ASC
       LIMIT 1`,
    )
    .bind(serverId)
    .first<{ id: string }>();
  return row?.id === accountId;
}

async function isFirstPrincipalInServer(db: D1Database, serverId: string, accountId: string) {
  const row = await db
    .prepare(
      `SELECT id
       FROM raft_accounts
       WHERE server_id = ?1
       ORDER BY created_at ASC
       LIMIT 1`,
    )
    .bind(serverId)
    .first<{ id: string }>();
  return row?.id === accountId;
}

async function defaultOrgRoleForAccount(
  db: D1Database,
  account: AdminAccount,
  accountMode: boolean,
): Promise<"owner" | "admin" | "member" | "viewer"> {
  const raftRole = roleFromRaftServerRole(account.server_role);
  if (raftRole) return raftRole;
  // An account-mode login joins every server Hands is installed on without
  // the person picking one, so being the first to sign in is no claim to own
  // that server's organization: a Raft member stays a member, and the
  // server's Raft owners and admins get their roles when they sign in.
  if (accountMode) return "member";
  if (account.principal_type === "human") {
    return (await isFirstHumanInServer(db, account.server_id, account.id))
      ? "owner"
      : "member";
  }
  return (await isFirstPrincipalInServer(db, account.server_id, account.id))
    ? "admin"
    : "member";
}

export async function upsertRaftOrgMembership(
  db: D1Database,
  account: AdminAccount,
  // The server's display name; only account-mode logins learn it
  // (/api/oauth/servers). Server mode names the org after the slug.
  serverName: string | null = null,
  accountMode = false,
): Promise<{ org_id: string; org_role: "owner" | "admin" | "member" | "viewer" }> {
  const timestamp = now();
  const orgId = `raft_${account.server_id}`;
  const slugBase = slugifyOrgPart(account.server_slug || account.server_id);
  const slug = `${slugBase}-${account.server_id.slice(0, 8)}`;
  const name = serverName || account.server_slug || `Raft server ${account.server_id.slice(0, 8)}`;
  const orgRole = await defaultOrgRoleForAccount(db, account, accountMode);

  await db.batch([
    db
      .prepare(
        // A name set in Hands (name_customized) survives sign-in; raft_name
        // always tracks the server so that name can be handed back.
        `INSERT INTO organizations
         (id, slug, name, raft_name, external_provider, external_id, created_at, archived)
         VALUES (?1, ?2, ?3, ?3, 'raft', ?4, ?5, 0)
         ON CONFLICT(external_provider, external_id) DO UPDATE SET
           slug = excluded.slug,
           raft_name = excluded.raft_name,
           name = CASE WHEN organizations.name_customized = 1 THEN organizations.name ELSE excluded.name END`,
      )
      .bind(orgId, slug, name, account.server_id, timestamp),
    db
      .prepare(
        `INSERT INTO org_members
         (id, org_id, account_id, org_role, invited_by, joined_at)
         VALUES (?1, ?2, ?3, ?4, NULL, ?5)
         ON CONFLICT(org_id, account_id) DO NOTHING`,
      )
      .bind(`orgmem_${account.id}`, orgId, account.id, orgRole, timestamp),
  ]);

  const membership = await db
    .prepare(
      `SELECT org_id, org_role
       FROM org_members
       WHERE org_id = ?1 AND account_id = ?2`,
    )
    .bind(orgId, account.id)
    .first<{ org_id: string; org_role: "owner" | "admin" | "member" | "viewer" }>();
  if (!membership) throw new Error("Raft org membership upsert did not return a row");
  return membership;
}

async function createAuthToken(
  env: Env,
  accountId: string,
  raftAccessToken: string,
): Promise<{ token: string; expiresAt: number }> {
  const timestamp = now();
  const ttlSeconds = 60 * 60 * 24 * 14;
  const expiresAt = timestamp + ttlSeconds * 1000;
  const sessionId = crypto.randomUUID();
  const token = await createSignedJwt(env, accountId, timestamp, expiresAt, sessionId);
  const tokenHash = await sha256Hex(token);
  const encryptionSecret = env.SIGNED_URL_SECRET || env.RAFT_CLIENT_SECRET;
  if (!encryptionSecret) throw new Error("SIGNED_URL_SECRET or RAFT_CLIENT_SECRET is required for admin token encryption");
  const encryptedRaftToken = await encryptAdminRaftToken(encryptionSecret, raftAccessToken);
  await env.DB
    .prepare(
      `INSERT INTO raft_sessions
       (id, account_id, token_hash, created_at, expires_at, last_seen_at, revoked_at,
        raft_access_token_ciphertext)
       VALUES (?1, ?2, ?3, ?4, ?5, ?4, NULL, ?6)`,
    )
    .bind(sessionId, accountId, tokenHash, timestamp, expiresAt, encryptedRaftToken)
    .run();
  return { token, expiresAt };
}

async function finalizeRaftLogin(
  c: Context<{ Bindings: Env }>,
  config: {
    raftApiOrigin: string;
    clientId: string;
    clientSecret: string;
  },
  code: string,
): Promise<LoginResult | Response> {
  const token = await exchangeRaftCode(
    config.raftApiOrigin,
    config.clientId,
    config.clientSecret,
    code,
    callbackUrl(c),
  );
  const userinfo = await fetchRaftUserinfo(
    config.raftApiOrigin,
    token.access_token,
  );
  const identities = await raftLoginIdentities(
    c.env,
    config.raftApiOrigin,
    token.access_token,
    userinfo,
  );
  const account = await signInRaftIdentities(c.env.DB, identities);
  if (!account) {
    return loginErrorResponse(c, 403, "This Raft server is not allowed for this Hands admin.", { en: "Your Raft server doesn't have access to this Hands.", zh: "你所在的 Raft 服务器没有这个 Hands 的访问权限。" });
  }
  const authToken = await createAuthToken(c.env, account.id, token.access_token);
  return { account, authToken };
}

function agentLoginJson(result: LoginResult) {
  return {
    ok: true,
    token_type: "Bearer",
    access_token: result.authToken.token,
    expires_at: result.authToken.expiresAt,
    account: {
      id: result.account.id,
      server_id: result.account.server_id,
      server_slug: result.account.server_slug,
      principal_type: result.account.principal_type,
      username: result.account.username,
      display_name: result.account.display_name,
      actor: accountActor(result.account),
      org_id: result.account.org_id ?? null,
      org_role: result.account.org_role ?? null,
    },
    usage: {
      authorization: "Authorization: Bearer <access_token>",
    },
  };
}

export async function handleAuthConfig(c: Context<{ Bindings: Env }>) {
  return c.json({
    provider: "raft",
    configured: Boolean(c.env.RAFT_CLIENT_ID && c.env.RAFT_CLIENT_SECRET),
    callback_url: callbackUrl(c),
  });
}

export async function handleDashboardRedirect(c: Context<{ Bindings: Env }>) {
  const rawReturn = c.req.query("return");
  const returnPath = normalizeReturnPath(rawReturn);
  const origin = dashboardOrigin(c.env, () => appOrigin(c));
  return c.redirect(`${origin}${returnPath}`, 302);
}

export async function handleAuthMe(c: Context<{ Bindings: Env }>) {
  const authHeader = c.req.header("authorization");
  const bearerToken = authHeader?.startsWith("Bearer ")
    ? authHeader.slice("Bearer ".length).trim()
    : undefined;
  // Accept the session cookie like every other authenticated route — agent
  // integration sessions are cookie-based, and this route (the manifest's
  // whoami/context_check) otherwise 401s for them.
  const sessionAccount = await loadAccountFromAuthToken(
    c.env,
    bearerToken ?? getCookie(c, SESSION_COOKIE),
  );
  if (!sessionAccount) {
    // A deploy token (CI) has no account. Say which token it is and what it
    // may do, so a pipeline can check its credential before acting with it.
    const deployToken = bearerToken ? await loadDeployToken(c.env, bearerToken) : null;
    if (deployToken) {
      return c.json({
        authenticated: true,
        account: null,
        deploy_token: {
          id: deployToken.id,
          name: deployToken.name,
          app_id: deployToken.app_id,
          app_slug: deployToken.app_slug,
          role: deployToken.app_role,
          permissions: [...resolveDeployTokenPermissions(deployToken)].sort(),
          expires_at: deployToken.expires_at,
        },
      });
    }
    return c.json(
      {
        authenticated: false,
        login_url: `/api/auth/login?return=${encodeURIComponent("/")}`,
      },
      401,
    );
  }
  const account = await accountForRequestedOrg(
    c.env,
    sessionAccount,
    c.req.header(ACTIVE_ORG_HEADER),
  );
  return c.json({
    authenticated: true,
    account: {
      id: account.id,
      provider: account.provider,
      server_id: account.server_id,
      server_slug: account.server_slug,
      principal_type: account.principal_type,
      server_role: account.server_role,
      org_id: account.org_id ?? null,
      org_role: account.org_role ?? null,
      username: account.username,
      display_name: account.display_name,
      avatar_url: account.avatar_url,
      actor: accountActor(account),
    },
    // Post-login orientation for agents/scripts: /api/auth/me is the manifest's
    // context_check, so it's the first thing a fresh login sees.
    help: {
      hint: "New here? GET /api/agent/help (the manifest's `help` action) for auth model, action list, crash-triage flow, and docs.",
      url: "/api/agent/help",
    },
  });
}

export async function handleAuthLogin(c: Context<{ Bindings: Env }>) {
  const config = requireRaftConfig(c);
  if (!config.ok) return config.response;

  const returnPath = normalizeReturnPath(c.req.query("return") ?? c.req.query("return_to"));
  const nonce = randomToken(16);
  const browserProof = randomToken(32);
  const state = await createBrowserLoginState(
    config.clientSecret,
    returnPath,
    nonce,
    await sha256Hex(browserProof),
  );
  // Clear pre-state-flow cookies so a stripped state cannot be mistaken for a
  // browser callback. Legacy callbacks intentionally restart: accepting a
  // pending-cookie-only callback would restore the login-CSRF gap.
  deleteCookie(c, LOGIN_PENDING_COOKIE, {
    ...sharedCookieDomainOption(c),
    path: "/",
  });
  deleteCookie(c, LOGIN_RETURN_COOKIE, {
    ...sharedCookieDomainOption(c),
    path: "/",
  });
  setCookie(c, browserLoginProofCookieName(nonce), browserProof, {
    httpOnly: true,
    secure: secureCookie(c),
    sameSite: "Lax",
    ...sharedCookieDomainOption(c),
    path: "/login/raft/callback",
    maxAge: BROWSER_LOGIN_STATE_TTL_MS / 1000,
  });

  const setupUrl = raftAuthorizeUrl(config, callbackUrl(c), state);
  const accept = c.req.header("accept") || "";
  if (accept.includes("text/html")) {
    c.header("cache-control", "no-store");
    return c.html(
      `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta http-equiv="refresh" content="0;url=${escapeHtml(setupUrl)}" />
    <title>Redirecting to Raft</title>
    <script>location.replace(${JSON.stringify(setupUrl)});</script>
  </head>
  <body>
    <a href="${escapeHtml(setupUrl)}">Continue to Raft</a>
  </body>
</html>`,
    );
  }
  return c.redirect(setupUrl, 302);
}

export async function handleRaftCallback(c: Context<{ Bindings: Env }>) {
  const config = requireRaftConfig(c);
  if (!config.ok) return config.response;

  const oauthError = oauthErrorCode(c.req.query("error"));
  if (oauthError) return handleRaftCallbackError(c, config.clientSecret, oauthError);

  const code = c.req.query("code") || "";
  if (!code) return loginErrorResponse(c, 400, "Missing Raft callback code", { en: "This sign-in link has expired. Please sign in again.", zh: "这次登录已过期，请重新登录。" });

  try {
    const state = c.req.query("state");
    let browserReturnPath: string | null = null;
    let browserProofCookie: string | null = null;
    if (state) {
      const verifiedState = await verifyBrowserLoginState(config.clientSecret, state);
      if (!verifiedState) {
        return loginErrorResponse(c, 400, "Invalid or expired local login state. Start again from /api/auth/login.", { en: "This sign-in link has expired. Please sign in again.", zh: "这次登录已过期，请重新登录。" });
      }
      browserProofCookie = browserLoginProofCookieName(verifiedState.nonce);
      const browserProof = getCookie(c, browserProofCookie);
      const browserProofSha256 = browserProof ? await sha256Hex(browserProof) : "";
      if (
        !browserProof ||
        !/^[a-f0-9]{64}$/.test(browserProof) ||
        !timingSafeEqualText(browserProofSha256, verifiedState.browser_proof_sha256)
      ) {
        return loginErrorResponse(c, 400, "Missing or invalid browser login proof. Start again from /api/auth/login.", { en: "Sign-in has to finish in the browser it started in. Please sign in again.", zh: "登录需要在发起登录的同一个浏览器里完成，请重新登录。" });
      }
      browserReturnPath = verifiedState.return_path;
    }

    const result = await finalizeRaftLogin(c, config, code);
    if (result instanceof Response) return result;

    if (browserReturnPath === null) {
      if (result.account.principal_type !== "agent") {
        return loginErrorResponse(c, 400, "Missing local login state. Start again from /api/auth/login.", { en: "This sign-in link has expired. Please sign in again.", zh: "这次登录已过期，请重新登录。" });
      }
      // Stateless agent login (e.g. raft CLI `integration login`). The CLI stores
      // and replays a Set-Cookie rather than the JSON token, so set the session
      // cookie in addition to returning the token in the body.
      setCookie(c, SESSION_COOKIE, result.authToken.token, {
        httpOnly: true,
        secure: secureCookie(c),
        sameSite: "Lax",
        ...sharedCookieDomainOption(c),
        path: "/",
        expires: new Date(result.authToken.expiresAt),
      });
      c.header("cache-control", "no-store");
      return c.json(agentLoginJson(result));
    }

    deleteCookie(c, LOGIN_PENDING_COOKIE, {
      ...sharedCookieDomainOption(c),
      path: "/",
    });
    deleteCookie(c, LOGIN_RETURN_COOKIE, {
      ...sharedCookieDomainOption(c),
      path: "/",
    });
    if (browserProofCookie) {
      deleteCookie(c, browserProofCookie, {
        ...sharedCookieDomainOption(c),
        path: "/login/raft/callback",
      });
    }
    // Let the server-rendered console know a login finished (no credential in
    // this cookie), and drop the Raft-Host auto sign-in guard so a later
    // logout -> open-from-Raft cycle starts clean.
    setCookie(c, SIGNED_IN_HINT_COOKIE, "1", {
      httpOnly: true,
      secure: secureCookie(c),
      sameSite: "Lax",
      ...sharedCookieDomainOption(c),
      path: "/",
      expires: new Date(result.authToken.expiresAt),
    });
    c.header("set-cookie", raftHostAutoSignIn.clearGuardCookie({ secure: secureCookie(c) }), { append: true });
    const destination = new URL(browserReturnUrl(c, browserReturnPath), requestOrigin(c));
    destination.hash = new URLSearchParams({
      access_token: result.authToken.token,
      expires_at: String(result.authToken.expiresAt),
    }).toString();
    return c.redirect(destination.toString(), 302);
  } catch (error) {
    console.error(
      `[raft-auth] callback failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return loginErrorResponse(c, 502, "Login with Raft failed. Check Worker logs for details.", { en: "Something went wrong while signing in with Raft. Please try again.", zh: "用 Raft 登录时出了问题，请重试。" });
  }
}

export async function handleAuthLogout(c: Context<{ Bindings: Env }>) {
  const authHeader = c.req.header("authorization");
  const bearerToken = authHeader?.startsWith("Bearer ")
    ? authHeader.slice("Bearer ".length).trim()
    : undefined;
  const token = bearerToken ?? getCookie(c, SESSION_COOKIE);
  if (token) {
    const tokenHash = await sha256Hex(token);
    await c.env.DB.prepare(
      "UPDATE raft_sessions SET revoked_at = ?1 WHERE token_hash = ?2",
    )
      .bind(now(), tokenHash)
      .run();
  }
  deleteCookie(c, SESSION_COOKIE, {
    ...sharedCookieDomainOption(c),
    path: "/",
  });
  deleteCookie(c, SIGNED_IN_HINT_COOKIE, {
    ...sharedCookieDomainOption(c),
    path: "/",
  });
  // Signing out stays signed out: opening Hands from Raft again shows the
  // sign-in screen instead of logging straight back in.
  c.header("set-cookie", raftHostAutoSignIn.logoutCookie({ secure: secureCookie(c) }), { append: true });
  return c.json({ ok: true });
}

/**
 * Raft returns `error=` (e.g. `access_denied` when the person cancels the
 * consent sheet). For a browser login whose state still verifies, go back to
 * the page the login started from with `?error=` so the console shows its
 * normal sign-in screen and Raft-Host auto sign-in does not retry.
 */
async function handleRaftCallbackError(
  c: Context<{ Bindings: Env }>,
  clientSecret: string,
  error: string,
) {
  const state = c.req.query("state");
  const verifiedState = state ? await verifyBrowserLoginState(clientSecret, state) : null;
  if (!verifiedState) return loginErrorResponse(c, 400, `Login with Raft was not completed (${error}).`, { en: `Login with Raft was not completed (${error}).`, zh: `Raft 登录没有完成（${error}）。` });
  deleteCookie(c, browserLoginProofCookieName(verifiedState.nonce), {
    ...sharedCookieDomainOption(c),
    path: "/login/raft/callback",
  });
  const destination = new URL(browserReturnUrl(c, verifiedState.return_path), requestOrigin(c));
  destination.searchParams.set("error", error);
  c.header("cache-control", "no-store");
  return c.redirect(destination.toString(), 302);
}

/**
 * Agent/API quick-start (the manifest's `help` action). Public by design —
 * this is how a caller learns to authenticate in the first place. Content
 * mirrors the CLI's --help recipes and /docs/agent-cli-feedback.
 */
export async function handleAgentHelp(c: Context<{ Bindings: Env }>) {
  const origin = appOrigin(c);
  c.header("Cache-Control", "no-store");
  return c.json({
    service: "hands",
    start_here: [
      "1. Authenticate (see `auth` below), then GET /api/apps to find your app_id.",
      "2. Crash triage: list-feedback (kind=crash) → get-feedback (device context + attachments) → presign-feedback-attachment, then curl the returned download_url yourself (raw-bytes endpoints get corrupted through agent transports).",
      "3. Triage as you work: update-feedback (change status/assignee, e.g. close a fixed ticket) and comment-feedback (attribution note, internal=true for staff-only). Requires org member (or app publisher).",
      "4. Release management (app publisher): create-release from an existing build (DRAFT by default) → update-release with bilingual release_notes → after explicit human authorization, publish-release. See docs.release_guide.",
      "5. TestFlight: get/update-testflight-beta-app-description manage app-level invitation copy (plus feedback email, marketing and privacy policy URLs) separately from build-level What to Test. For a public external beta, an app admin uses create-testflight-beta-group / update-testflight-beta-group (public link, limit, feedback) and update-testflight-beta-review-detail (reviewer contact, demo account, notes); list-testflight-beta-groups and get-testflight-beta-review-detail need app viewer. An app publisher runs upload-testflight-build and polls get-testflight-upload-status to COMPLETE; an app viewer lists beta groups, then an app publisher runs publish-testflight-build and polls distribution status. These actions never activate a Hands release or submit an App Store production release.",
    ],
    auth: {
      raft_agents:
        "Run `raft integration login --service <hands-service>` once; then call actions via `raft integration invoke --service <hands-service> --action <name>`. The stored session authenticates you automatically.",
      bearer_token:
        "CI/scripts: send `Authorization: Bearer <deploy token>` (create one in the console: App → Settings → Deploy Tokens; viewer role is enough for reads).",
      humans:
        "Use the CLI: `npm i -g @botiverse/hands-cli` then `hands login` (browser flow). `hands --help` lists common recipes.",
    },
    actions_list:
      "GET /.well-known/raft-agent-manifest.json — or `raft integration invoke --service <hands-service> --list-actions`.",
    write_endpoints: {
      update_ticket:
        "PATCH /api/apps/{app_id}/feedback/{ticket_id} — body: {status?: open|in_progress|resolved|closed, assignee?: string|null}",
      comment_ticket:
        "POST /api/apps/{app_id}/feedback/{ticket_id}/comments — body: {text: string}",
      create_release:
        "POST /api/apps/{app_id}/releases/draft — body: {build_id, changelog?, release_notes?: {en, zh-CN}} — publisher; server-enforced draft, activate only via publish",
      create_share:
        "POST /api/apps/{app_id}/releases/{release_id}/shares — body: {ttl_seconds?, password?} — publisher; no expiry unless set",
      update_release:
        "PATCH /api/apps/{app_id}/releases/{release_id} — body: {expected_revision?, changelog?, release_notes?, hidden?} — publisher; stale revision returns 409 without side effects",
      publish_release:
        "POST /api/apps/{app_id}/releases/{release_id}/publish — body: {expected_revision?, expected_scopes} — publisher; live-facing, needs explicit human authorization",
      upload_testflight_build:
        "POST /api/apps/{app_id}/builds/{build_id}/testflight-upload — publisher; streams the stored signed IPA to Apple's Build Upload API without distributing it",
      publish_testflight_build:
        "POST /api/apps/{app_id}/builds/{build_id}/testflight-publish — publisher; assigns processed builds to beta groups and optionally submits external Beta App Review",
      expire_testflight_build:
        "POST /api/apps/{app_id}/builds/{build_id}/testflight-expire — admin; exact ASC build id + immutable version/build confirmation; expires TestFlight availability only",
    },
    docs: {
      agent_guide: `${origin}/docs/agent-cli-feedback`,
      release_guide: `${origin}/docs/agent-guide/`,
      cli_reference: `${origin}/docs/cli-reference`,
      api_reference: `${origin}/docs/public-api-reference`,
      openapi: `${origin}/openapi.json`,
    },
  });
}

/**
 * `migration-help` action target. English guidance for agents/humans still calling
 * the deprecated `raft integration invoke` actions: how to install the Hands CLI,
 * authenticate once with `hands login`, and map each old action to its native command.
 */
export async function handleAgentMigrationHelp(c: Context<{ Bindings: Env }>) {
  const origin = appOrigin(c);
  c.header("Cache-Control", "no-store");
  return c.json({
    service: "hands",
    summary:
      "Install the Hands CLI and use its native commands. The manifest keeps only agent-login, migration-help, and the temporary feedback bridge; you authenticate once and subsequent CLI commands use the Hands token directly.",
    install: [
      "npm install -g @botiverse/hands-cli",
      "Then run `hands --help` for the full command list, or see the CLI reference below.",
    ],
    login: {
      agents:
        "Inside a managed Raft agent, run `hands login` — it detects the agent environment, exchanges a one-time grant via the `agent-login` action, stores a Hands token under $SLOCK_HOME, and auto-refreshes for later commands. No browser, no paste.",
      humans:
        "Run `hands login` (browser flow). The Hands token is stored at ~/.config/hands/auth.json (a legacy ~/.config/quiver/auth.json is migrated automatically on first use).",
      ci: "Set HANDS_AUTH_TOKEN=<deploy token> and call `hands` directly.",
    },
    migration: [
      "Replace `raft integration invoke --service hands-4cc7a2 --action <name>` with the matching `hands` command.",
      "e.g. whoami → `hands whoami`; list-apps → `hands apps list`; list-feedback → `hands feedback list <app>`; get-feedback → `hands feedback show <app> <ticket>`; comment-feedback → `hands feedback comment <app> <ticket> <text>`; presign-feedback-attachment → `hands feedback download-attachment <app> <ticket> <attachment>`. Run `hands --help` for the complete mapping.",
    ],
    docs: {
      cli_reference: `${origin}/docs/cli-reference`,
      agent_guide: `${origin}/docs/agent-guide/`,
    },
  });
}

const EXPOSED_MANIFEST_ACTIONS = new Set([
  "agent-login",
  "migration-help",
  // Temporary support-lane bridge: remove these only after the feedback
  // consumers have migrated to the CLI and verified their readback flow.
  "list-feedback",
  "get-feedback",
  "presign-feedback-attachment",
  "update-feedback",
  "comment-feedback",
]);

export async function handleAgentManifest(c: Context<{ Bindings: Env }>) {
  const origin = appOrigin(c);
  // Never edge-cache the manifest — the integration daemon must always see the
  // current action list (a stale cached copy makes schema changes invisible).
  c.header("Cache-Control", "no-store");
  const service = c.env.RAFT_CLIENT_ID || "hands-4cc7a2";
  const migrationHelpNotice =
    `Use the Hands CLI for operations; run \`raft integration invoke --service ${service} --action migration-help\` for install and login guidance. ` +
    `Feedback actions remain temporarily while support consumers complete their CLI migration.`;
  return c.json({
    schema: "raft-agent-manifest.v0",
    service: c.env.RAFT_CLIENT_ID || "quiver",
    docs_url: `${origin}/`,
    // Stated once for the whole service instead of once per deprecated action.
    //
    // This must live in `description`, NOT in a new bespoke field: raft-source's
    // validateAgentManifestV0 (packages/cli/src/commands/integration/manifest.ts)
    // rebuilds the object from a fixed allowlist and drops unknown keys, so a
    // custom `deprecation_notice` would never reach an agent. `description` IS in
    // that allowlist (optionalString(value.description)), so the notice survives
    // normalization and shows up in `raft integration invoke --list-actions`.
    description: migrationHelpNotice,
    execution: {
      mode: "http_api",
      base_url: origin,
    },
    context_check: {
      url: `${origin}/api/auth/me`,
      method: "GET",
    },
    // Only bootstrap, migration help, and the temporary support-lane feedback
    // bridge are exposed. The underlying HTTP routes are unchanged; the CLI is
    // the supported surface for every other operation.
    actions: [
      {
        // NOTE: kept as valid raft-agent-manifest.v0 (name/description/endpoint/parameters
        // only). The RFC 057 action semantics (authority.principal=agent_session,
        // effect=create, idempotency=non_idempotent, readback=not_supported,
        // rollback=not_applicable) and the response schema are documented in prose here
        // and ENFORCED by the handler; they are NOT structured fields because the landed
        // v0 manifest parser ignores them (and rejects a non-{type} `returns`). A full
        // v0→v1 manifest migration is tracked separately; until then CP3 strictly
        // validates the invoke outer success + exact service/action + grant result schema
        // client-side rather than relying on the manifest for output enforcement.
        name: "agent-login",
        description:
          "Agent CLI bootstrap (RFC 057). Send raft-cli-agent-login-request.v1 with PKCE S256 code_challenge; get a one-time <=5 min raft-cli-agent-login-grant.v1 bound to your agent identity; exchange it plus code_verifier at POST /api/auth/agent/exchange for raft-cli-agent-session.v1 (short access token + rotating refresh). Non-idempotent; no readback; not rollbackable. Requires an agent session.",
        endpoint: { method: "POST", path: "/api/auth/agent/login" },
        parameters: {
          schema: { type: "string", in: "body", required: true, description: "Must be \"raft-cli-agent-login-request.v1\". Closed input: extension fields are rejected." },
          code_challenge: { type: "string", in: "body", required: true, description: "Unpadded base64url SHA-256 (S256) of a locally-generated high-entropy code_verifier; must decode to exactly 32 bytes." },
          code_challenge_method: { type: "string", in: "body", required: true, description: "Must be \"S256\"." },
        },
      },
      {
        name: "help",
        description:
          "Start here — how to authenticate, what each action does, common crash/feedback flows, and docs links.",
        endpoint: { method: "GET", path: "/api/agent/help" },
      },
      {
        name: "whoami",
        description:
          "Return the caller's Hands account: account id, server identity, org and roles. Use the account id when asking an app admin for a membership grant.",
        endpoint: { method: "GET", path: "/api/auth/me" },
      },
      {
        name: "list-orgs",
        description:
          "List every organization the current Raft identity can access across linked servers, including role and server identity.",
        endpoint: { method: "GET", path: "/api/orgs" },
      },
      {
        name: "list-apps",
        description: "List apps the caller can access.",
        endpoint: { method: "GET", path: "/api/apps" },
      },
      {
        name: "list-app-members",
        description:
          "List direct members of an app, including Hands account id, Raft server identity, principal type, and app role. Requires app viewer.",
        endpoint: { method: "GET", path: "/api/apps/{app_id}/members" },
        parameters: {
          app_id: {
            type: "string",
            in: "path",
            required: true,
            description: "Hands app id.",
          },
        },
      },
      {
        name: "add-app-member",
        description:
          "Grant one existing Hands account direct app access by account id. This supports principals from another linked Raft server and adds missing org viewer membership automatically. Requires app admin.",
        endpoint: { method: "POST", path: "/api/apps/{app_id}/members" },
        parameters: {
          app_id: {
            type: "string",
            in: "path",
            required: true,
            description: "Hands app id.",
          },
          account_id: {
            type: "string",
            in: "body",
            required: true,
            description: "Existing Hands account id returned by the target principal's whoami action.",
          },
          app_role: {
            type: "string",
            in: "body",
            required: true,
            description: "Direct app role: admin, publisher, or viewer.",
          },
        },
      },
      {
        name: "update-app-member",
        description:
          "Change one direct app member's role by Hands account id. Requires app admin.",
        endpoint: { method: "PATCH", path: "/api/apps/{app_id}/members/{account_id}" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "Hands app id." },
          account_id: { type: "string", in: "path", required: true, description: "Hands account id." },
          app_role: {
            type: "string",
            in: "body",
            required: true,
            description: "Direct app role: admin, publisher, or viewer.",
          },
        },
      },
      {
        name: "remove-app-member",
        description:
          "Remove one direct app member by Hands account id. Inherited org or server access is unchanged. Requires app admin.",
        endpoint: { method: "DELETE", path: "/api/apps/{app_id}/members/{account_id}" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "Hands app id." },
          account_id: { type: "string", in: "path", required: true, description: "Hands account id." },
        },
      },
      {
        name: "create-app",
        description:
          "Create an app in the caller's current Hands organization. Requires org member or higher. This creates no release and activates nothing.",
        endpoint: { method: "POST", path: "/api/apps" },
        parameters: {
          slug: {
            type: "string",
            in: "body",
            required: true,
            description: "Stable unique app slug.",
          },
          name: {
            type: "string",
            in: "body",
            required: true,
            description: "Display name.",
          },
          platform: {
            type: "string",
            in: "body",
            required: true,
            description:
              "App platform, for example web, android, ios, ohos, node, or electron.",
          },
          description: {
            type: "string",
            in: "body",
            required: false,
            description: "Optional app description.",
          },
        },
      },
      {
        name: "archive-app",
        description:
          "Archive or unarchive an app without deleting it. Requires app admin. Archiving activates nothing and is required before purge-app.",
        endpoint: { method: "POST", path: "/api/apps/{app_id}/archive" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "App UUID." },
          archived: {
            type: "boolean",
            in: "body",
            required: false,
            description: "Archive when true or omitted; unarchive when false.",
          },
        },
      },
      {
        name: "purge-app",
        description:
          "Irreversibly delete an archived app, all child rows, and owned R2 objects. Requires app admin and an exact confirm_slug. This cannot be undone.",
        endpoint: { method: "POST", path: "/api/apps/{app_id}/purge" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "App UUID." },
          confirm_slug: {
            type: "string",
            in: "body",
            required: true,
            description: "Exact current app slug; a mismatch fails closed.",
          },
        },
      },
      {
        name: "get-client-key",
        description:
          "Read an app's public SDK client key. Requires app admin. This never returns deploy tokens or other secrets and does not rotate the key.",
        endpoint: { method: "GET", path: "/api/apps/{app_id}/client-key" },
        parameters: {
          app_id: {
            type: "string",
            in: "path",
            required: true,
            description: "App UUID.",
          },
        },
      },
      {
        name: "list-channels",
        endpoint: { method: "GET", path: "/api/apps/{app_id}/channels" },
        description: "List an app's release channels (id, slug, name). Requires app viewer.",
      },
      {
        name: "create-channel",
        endpoint: { method: "POST", path: "/api/apps/{app_id}/channels" },
        params: { slug: "string (lowercase channel slug)", name: "string (display name)" },
        description:
          "Create a release channel on an app (channels are never auto-created by publish). Requires app admin. Creating a channel activates nothing.",
      },
      {
        name: "list-device-groups",
        description: "List app-scoped rollout device groups and their installation device ids. (App publisher.)",
        endpoint: { method: "GET", path: "/api/apps/{app_id}/device-groups" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "App UUID." },
        },
      },
      {
        name: "create-device-group",
        description: "Create an app-scoped device group for exact release targeting. Requires app publisher.",
        endpoint: { method: "POST", path: "/api/apps/{app_id}/device-groups" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "App UUID." },
          name: { type: "string", in: "body", required: true, description: "Display name." },
          description: { type: "string", in: "body", required: false, description: "Optional operator note." },
        },
      },
      {
        name: "update-device-group",
        description: "Rename or update the operator note for an app-scoped device group. Requires app publisher.",
        endpoint: { method: "PATCH", path: "/api/apps/{app_id}/device-groups/{group_id}" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "App UUID." },
          group_id: { type: "string", in: "path", required: true, description: "Device-group UUID." },
          name: { type: "string", in: "body", required: false, description: "New display name." },
          description: { type: "string", in: "body", required: false, description: "New operator note; empty clears it." },
        },
      },
      {
        name: "add-device-group-member",
        description: "Add or relabel one stable Hands installation device id in a device group. Requires app publisher.",
        endpoint: { method: "POST", path: "/api/apps/{app_id}/device-groups/{group_id}/members" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "App UUID." },
          group_id: { type: "string", in: "path", required: true, description: "Device-group UUID." },
          device_id: { type: "string", in: "body", required: true, description: "Stable per-installation id reported by the Hands update SDK." },
          label: { type: "string", in: "body", required: false, description: "Human-readable member label." },
        },
      },
      {
        name: "remove-device-group-member",
        description: "Remove one installation device id from a device group. Requires app publisher.",
        endpoint: { method: "DELETE", path: "/api/apps/{app_id}/device-groups/{group_id}/members/{device_id}" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "App UUID." },
          group_id: { type: "string", in: "path", required: true, description: "Device-group UUID." },
          device_id: { type: "string", in: "path", required: true, description: "URL-encoded installation device id." },
        },
      },
      {
        name: "delete-device-group",
        description: "Delete an unused device group. Draft/active release references fail closed. Requires app publisher.",
        endpoint: { method: "DELETE", path: "/api/apps/{app_id}/device-groups/{group_id}" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "App UUID." },
          group_id: { type: "string", in: "path", required: true, description: "Device-group UUID." },
        },
      },
      {
        name: "list-releases",
        description: "List an app's releases (id, status, channel, version, rollout), optionally filtered to an exact release lane/version preflight. Requires app viewer.",
        endpoint: { method: "GET", path: "/api/apps/{app_id}/releases" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "App UUID." },
          status: { type: "string", in: "query", required: false, description: "Optional release status filter." },
          channel: { type: "string", in: "query", required: false, description: "Optional channel UUID or slug." },
          product_type: { type: "string", in: "query", required: false, description: "Optional product-type filter." },
          release_type: { type: "string", in: "query", required: false, description: "Optional release-type filter." },
          version_code: { type: "number", in: "query", required: false, description: "Optional exact non-negative version-code filter." },
        },
      },
      {
        name: "get-release",
        description: "Get one release with its changelog/release notes and rollout state. Requires app viewer.",
        endpoint: { method: "GET", path: "/api/apps/{app_id}/releases/{release_id}" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "App UUID." },
          release_id: { type: "string", in: "path", required: true, description: "Release UUID." },
        },
      },
      {
        name: "create-release",
        description:
          "Create a DRAFT release lifecycle for a build version. A non-cancelled release in the same app/channel/product/release-type/version lane fails with RELEASE_VERSION_ALREADY_EXISTS; cancelling disables the old lifecycle and releases that version for a corrected upload while preserving its audit history. Requires app publisher.",
        endpoint: { method: "POST", path: "/api/apps/{app_id}/releases/draft" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "App UUID." },
          build_id: { type: "string", in: "body", required: true, description: "Hands build UUID to release." },
          channel_id: { type: "string", in: "body", required: false, description: "Channel UUID (defaults to the build's channel)." },
          changelog: { type: "string", in: "body", required: false, description: "Changelog text (single-language fallback)." },
          release_notes: { type: "object", in: "body", required: false, description: "Bilingual notes, e.g. {\"en\": \"...\", \"zh-CN\": \"...\"}." },
          rollout_cohort_count: { type: "number", in: "body", required: false, description: "Stable full-scope rollout percentage, integer 0..100. Null/omitted means 100%." },
          scopes: { type: "array", in: "body", required: false, description: "Exact scope set. full:all may be combined with device_group entries so listed devices are always included while everyone else is percentage-gated." },
        },
      },
      {
        name: "update-release",
        description:
          "Update a release's changelog/bilingual release notes, rollout fields, or hidden flag. Pass the revision from fresh release detail; stale revisions fail with RELEASE_REVISION_CONFLICT. Requires app publisher.",
        endpoint: { method: "PATCH", path: "/api/apps/{app_id}/releases/{release_id}" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "App UUID." },
          release_id: { type: "string", in: "path", required: true, description: "Release UUID." },
          expected_revision: { type: "number", in: "body", required: false, description: "Revision from fresh release detail. A stale value returns 409 with zero mutation side effects." },
          changelog: { type: "string", in: "body", required: false, description: "Changelog text." },
          release_notes: { type: "object", in: "body", required: false, description: "Bilingual notes object." },
          hidden: { type: "boolean", in: "body", required: false, description: "Hide/show on public history without deleting." },
          rollout_cohort_count: { type: "number", in: "body", required: false, description: "Stable full-scope rollout percentage, integer 0..100. Null means 100%." },
          scopes: { type: "array", in: "body", required: false, description: "Replace the exact scope set. full:all plus device_group entries expresses mandatory groups over a percentage rollout." },
        },
      },
      {
        name: "publish-release",
        description:
          "Publish (activate) a draft release using exact scope and revision preconditions. Live-facing: only run with explicit human authorization. Requires app publisher.",
        endpoint: { method: "POST", path: "/api/apps/{app_id}/releases/{release_id}/publish" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "App UUID." },
          release_id: { type: "string", in: "path", required: true, description: "Release UUID." },
          expected_revision: { type: "number", in: "body", required: false, description: "Revision from the same fresh detail read used to derive expected_scopes." },
          expected_scope: { type: "object", in: "body", required: false, description: "Legacy single-scope precondition. New callers should send expected_scopes. Do not combine both fields." },
          expected_scopes: { type: "array", in: "body", required: false, description: "Canonical exact-set precondition. Every stored scope must match atomically, including full:all and mandatory device_group entries." },
        },
      },
      {
        name: "cancel-release",
        description: ("Disable a draft or active release; build/assets/audit are kept. Never-activated: the version is freed for a corrected build. Ever-activated: the version stays reserved, so corrected bits need a higher version code. Restore by un-cancelling (rollback), not by republishing that version. (App publisher.)"),
        endpoint: { method: "DELETE", path: "/api/apps/{app_id}/releases/{release_id}" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "App UUID." },
          release_id: { type: "string", in: "path", required: true, description: "Release UUID." },
          expected_revision: { type: "number", in: "query", required: false, description: "Revision from fresh release detail." },
        },
      },
      {
        name: "restore-release",
        description: "Restore the same release row only while no replacement owns its version. A never-published cancelled draft returns to draft and must pass normal publish gates; a previously active release returns to active. Requires app publisher.",
        endpoint: { method: "POST", path: "/api/apps/{app_id}/releases/{release_id}/rollback" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "App UUID." },
          release_id: { type: "string", in: "path", required: true, description: "Existing release UUID to restore." },
          expected_revision: { type: "number", in: "body", required: false, description: "Revision from fresh release detail." },
        },
      },
      {
        name: "list-release-shares",
        description: "List a release's share links (metadata + stats; URLs for shares created after tokens were stored). Requires app viewer.",
        endpoint: { method: "GET", path: "/api/apps/{app_id}/releases/{release_id}/shares" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "App UUID." },
          release_id: { type: "string", in: "path", required: true, description: "Release UUID." },
        },
      },
      {
        name: "create-release-share",
        description:
          "Create a public share/download page for a release (works for drafts — that's the review flow). No expiry unless ttl_seconds is passed; lives until revoked. Requires app publisher.",
        endpoint: { method: "POST", path: "/api/apps/{app_id}/releases/{release_id}/shares" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "App UUID." },
          release_id: { type: "string", in: "path", required: true, description: "Release UUID." },
          ttl_seconds: { type: "number", in: "body", required: false, description: "Optional expiry; omit for a link that lives until revoked." },
          password: { type: "string", in: "body", required: false, description: "Optional password protection." },
        },
      },
      {
        name: "update-release-share",
        description:
          "Update one unrevoked release share's expiry. Pass expires_at=null to make an existing link live until revoked, or ttl_seconds for a future expiry. Requires app publisher.",
        endpoint: { method: "PATCH", path: "/api/apps/{app_id}/releases/{release_id}/shares/{share_id}" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "App UUID." },
          release_id: { type: "string", in: "path", required: true, description: "Current release UUID from a fresh share list." },
          share_id: { type: "string", in: "path", required: true, description: "Share UUID." },
          expires_at: { type: "number", in: "body", required: false, nullable: true, description: "Unix millisecond expiry; pass null to make the share live until revoked." },
          ttl_seconds: { type: "number", in: "body", required: false, description: "Optional future expiry relative to now." },
        },
      },
      {
        name: "revoke-release-share",
        description: "Revoke a share link (the only way a no-expiry link dies). Requires app publisher.",
        endpoint: { method: "DELETE", path: "/api/apps/{app_id}/releases/{release_id}/shares/{share_id}" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "App UUID." },
          release_id: { type: "string", in: "path", required: true, description: "Release UUID." },
          share_id: { type: "string", in: "path", required: true, description: "Share UUID." },
        },
      },
      {
        name: "rebind-release-share",
        description:
          "Rebind one unrevoked public share URL to another active release in the same app and channel. The expected current release is a required concurrency precondition; update and audit commit atomically. Requires app publisher.",
        endpoint: { method: "POST", path: "/api/apps/{app_id}/shares/{share_id}/rebind" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "App UUID." },
          share_id: { type: "string", in: "path", required: true, description: "Share UUID." },
          expected_release_id: { type: "string", in: "body", required: true, description: "Current release UUID from a fresh share list." },
          target_release_id: { type: "string", in: "body", required: true, description: "Active target release UUID in the same app and channel." },
        },
      },
      {
        name: "create-deploy-token",
        description:
          "Create an app-scoped deploy token. Requires app admin. The raw token is returned exactly once; store it immediately in a secret manager and never post it to a public channel.",
        endpoint: { method: "POST", path: "/api/apps/{app_id}/deploy-tokens" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "App UUID." },
          name: { type: "string", in: "body", required: true, description: "Human-readable token name." },
          app_role: { type: "string", in: "body", required: false, description: "Optional role bundle: publisher or viewer." },
          scopes: { type: "array", in: "body", required: false, description: "Optional additional atomic permissions, unioned with the role bundle. At least one grant is required." },
          expires_in_days: { type: "number", in: "body", required: false, description: "Optional expiry in days, up to 3650." },
        },
      },
      {
        name: "list-deploy-tokens",
        description:
          "List app deploy-token metadata, including ids and revocation state. Requires app admin; raw token values are never returned.",
        endpoint: { method: "GET", path: "/api/apps/{app_id}/deploy-tokens" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "App UUID." },
          include_revoked: { type: "string", in: "query", required: false, description: "Set to 1 to include revoked tokens." },
        },
      },
      {
        name: "revoke-deploy-token",
        description: "Revoke an app-scoped deploy token by id. Requires app admin.",
        endpoint: { method: "DELETE", path: "/api/apps/{app_id}/deploy-tokens/{token_id}" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "App UUID." },
          token_id: { type: "string", in: "path", required: true, description: "Deploy-token UUID." },
        },
      },
      {
        name: "get-agc-credentials",
        description:
          "Get metadata for an OHOS app's encrypted AppGallery Connect Service Account or legacy API client credential. Never returns private credential material.",
        endpoint: { method: "GET", path: "/api/apps/{app_id}/agc-credentials" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "OHOS app UUID." },
        },
      },
      {
        name: "set-agc-credentials",
        description:
          "Upload or rotate an OHOS app's AGC Service Account private JSON or legacy API client JSON. Requires app admin; the entire document is encrypted and secret fields are never returned.",
        endpoint: { method: "PUT", path: "/api/apps/{app_id}/agc-credentials" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "OHOS app UUID." },
          credential_json: { type: "string", in: "body", required: true, description: "Contents of the AGC Service Account private JSON or legacy api_client JSON file." },
        },
      },
      {
        name: "verify-agc-credentials",
        description:
          "Validate the stored AGC credential by signing a Service Account PS256 JWT or exchanging a legacy API client token. Returns metadata and expiry only, never the token.",
        endpoint: { method: "POST", path: "/api/apps/{app_id}/agc-credentials/verify" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "OHOS app UUID." },
        },
      },
      {
        name: "upload-agc-market-package",
        description: "Upload an existing signed OHOS App Pack to Huawei market package management; never submits review.",
        endpoint: { method: "POST", path: "/api/apps/{app_id}/builds/{build_id}/agc-market-package" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "OHOS app UUID." },
          build_id: { type: "string", in: "path", required: true, description: "Hands build UUID." },
          package_name: { type: "string", in: "body", required: true, description: "HarmonyOS bundle name." },
        },
      },
      {
        name: "get-agc-market-package",
        description: "Read and refresh formal market package parsing status; ready does not mean published.",
        endpoint: { method: "GET", path: "/api/apps/{app_id}/builds/{build_id}/agc-market-package" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "OHOS app UUID." },
          build_id: { type: "string", in: "path", required: true, description: "Hands build UUID." },
        },
      },
      {
        name: "start-agc-invitation-test",
        description: "Upload a signed OHOS App Pack from a Hands build and wait for Huawei package processing. Creates an unsubmitted draft version; it does not enter testing or submit review. Requires app publisher; package_name must equal the main channel's bundle_id (app admin when none is set).",
        endpoint: { method: "POST", path: "/api/apps/{app_id}/builds/{build_id}/agc-invitation-test" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "OHOS app UUID." },
          build_id: { type: "string", in: "path", required: true, description: "Hands build UUID." },
          package_name: { type: "string", in: "body", required: true, description: "HarmonyOS bundle name, for example build.raft.mobile." },
          test_desc: { type: "string", in: "body", required: false, description: "Invitation-test description, up to 50 characters." },
          onshelf_self_detect: { type: "boolean", in: "body", required: false, description: "Run Huawei store self-check in addition to invitation-test review." },
        },
      },
      {
        name: "list-agc-test-groups",
        description: "List configured user test groups in Huawei AppGallery Connect. Requires app admin.",
        endpoint: { method: "GET", path: "/api/apps/{app_id}/agc-test-groups" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "OHOS app UUID." },
        },
      },
      {
        name: "get-agc-submission",
        description: "Refresh AGC package compilation state and bind the package when ready. Requires app publisher.",
        endpoint: { method: "GET", path: "/api/apps/{app_id}/agc-submissions/{submission_id}" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "OHOS app UUID." },
          submission_id: { type: "string", in: "path", required: true, description: "Hands market submission UUID." },
        },
      },
      {
        name: "submit-agc-invitation-test",
        description: "Explicitly submit a previously uploaded, ready build to AGC invitation testing review for existing test groups. Requires app publisher, so CI can run it; groups and testers are managed by an app admin.",
        endpoint: { method: "POST", path: "/api/apps/{app_id}/agc-submissions/{submission_id}/submit" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "OHOS app UUID." },
          submission_id: { type: "string", in: "path", required: true, description: "Hands market submission UUID." },
          group_id: { type: "string", in: "body", required: false, description: "Optional AGC user test group ID to bind. Defaults to the app's configured test group." },
        },
      },
      {
        name: "get-agc-public-test",
        description: "Read an existing Huawei AppGallery public-test draft and current review state. Read-only; does not submit review.",
        endpoint: { method: "GET", path: "/api/apps/{app_id}/agc-public-test" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "OHOS app UUID." },
          version_id: { type: "string", in: "query", required: true, description: "Huawei public-test draft version id." },
        },
      },
      {
        name: "update-agc-public-test",
        description: "Edit a Huawei AppGallery public-test draft's window, install limit, or tester groups. Never submits review.",
        endpoint: { method: "PUT", path: "/api/apps/{app_id}/agc-public-test" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "OHOS app UUID." },
          version_id: { type: "string", in: "body", required: true, description: "Huawei public-test draft version id." },
          start_time: { type: "number", in: "body", required: false, description: "Public-test start timestamp in milliseconds." },
          end_time: { type: "number", in: "body", required: false, description: "Public-test end timestamp in milliseconds." },
          install_limit: { type: "number", in: "body", required: false, description: "Maximum public-test installs." },
          group_ids: { type: "array", in: "body", required: false, description: "Huawei tester group ids." },
        },
      },
      {
        name: "bind-agc-public-test-build",
        description: "Bind a ready Hands market package to an existing Huawei public-test draft and optionally edit its metadata. Never submits review.",
        endpoint: { method: "POST", path: "/api/apps/{app_id}/builds/{build_id}/agc-public-test" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "OHOS app UUID." },
          build_id: { type: "string", in: "path", required: true, description: "Hands build UUID." },
          version_id: { type: "string", in: "body", required: true, description: "Huawei public-test draft version id." },
          package_id: { type: "string", in: "body", required: false, description: "Huawei package id; defaults to the ready Hands market package." },
          start_time: { type: "number", in: "body", required: false, description: "Public-test start timestamp in milliseconds." },
          end_time: { type: "number", in: "body", required: false, description: "Public-test end timestamp in milliseconds." },
          install_limit: { type: "number", in: "body", required: false, description: "Maximum public-test installs." },
          group_ids: { type: "array", in: "body", required: false, description: "Huawei tester group ids." },
        },
      },
      {
        name: "get-testflight-beta-app-description",
        description:
          "Read live app-level Beta App Description localizations (betaAppLocalizations.description) from App Store Connect. This is separate from every build's What to Test text. Read-only; requires app viewer.",
        endpoint: {
          method: "GET",
          path: "/api/apps/{app_id}/testflight-beta-app-description",
        },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "Hands iOS app UUID; its main-channel bundle id selects the ASC app." },
        },
      },
      {
        name: "update-testflight-beta-app-description",
        description:
          "Create or update supplied app-level Beta App Description localizations, preserve other locales, and require exact Apple readback. Does not touch build-level What to Test, upload or distribute a build, notify testers, or publish an App Store version. Requires app publisher and explicit authorization for the live metadata change.",
        endpoint: {
          method: "PUT",
          path: "/api/apps/{app_id}/testflight-beta-app-description",
        },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "Hands iOS app UUID; its main-channel bundle id selects the ASC app." },
          descriptions: { type: "object", in: "body", required: false, description: "Locale-to-description map, for example {\"en-US\":\"A private collaboration app\"}. Required for a locale that does not exist yet. At least one of descriptions or localizations is required." },
          localizations: { type: "object", in: "body", required: false, description: "Locale-to-fields map with optional feedback_email, marketing_url and privacy_policy_url (https), for example {\"en-US\":{\"feedback_email\":\"beta@example.com\"}}." },
        },
      },
      {
        name: "list-testflight-beta-groups",
        description:
          "List every App Store Connect beta group of the app (no build needed): id, name, is_internal, public_link_enabled, public_link, public_link_limit, public_link_limit_enabled, feedback_enabled. Read-only; requires app viewer.",
        endpoint: {
          method: "GET",
          path: "/api/apps/{app_id}/testflight-beta-groups",
        },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "Hands iOS app UUID; its main-channel bundle id selects the ASC app." },
        },
      },
      {
        name: "create-testflight-beta-group",
        description:
          "Create an EXTERNAL TestFlight beta group in App Store Connect, optionally with a public link, then re-read it from Apple and fail unless the settings match. Refuses a name already used by another group of the app (409). Does not add builds or testers. Requires app admin.",
        endpoint: {
          method: "POST",
          path: "/api/apps/{app_id}/testflight-beta-groups",
        },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "Hands iOS app UUID." },
          name: { type: "string", in: "body", required: true, description: "Group name, unique within the app." },
          public_link_enabled: { type: "boolean", in: "body", required: false, description: "Enable the public TestFlight link (https://testflight.apple.com/join/...)." },
          public_link_limit: { type: "number", in: "body", required: false, description: "Maximum testers through the public link, integer 1-10000; also enables the limit unless public_link_limit_enabled is given." },
          public_link_limit_enabled: { type: "boolean", in: "body", required: false, description: "Turn the public link tester limit on or off." },
          feedback_enabled: { type: "boolean", in: "body", required: false, description: "Allow testers in this group to send TestFlight feedback." },
        },
      },
      {
        name: "update-testflight-beta-group",
        description:
          "Update one beta group of this app (name, public link, limit, feedback), then re-read it from Apple and fail unless it matches. Refuses public link fields on internal groups and groups of other apps. Requires app admin.",
        endpoint: {
          method: "PATCH",
          path: "/api/apps/{app_id}/testflight-beta-groups/{group_id}",
        },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "Hands iOS app UUID." },
          group_id: { type: "string", in: "path", required: true, description: "Beta group id from list-testflight-beta-groups." },
          name: { type: "string", in: "body", required: false, description: "New group name, unique within the app." },
          public_link_enabled: { type: "boolean", in: "body", required: false, description: "Enable or disable the public link (external groups only)." },
          public_link_limit: { type: "number", in: "body", required: false, description: "Integer 1-10000 (external groups only)." },
          public_link_limit_enabled: { type: "boolean", in: "body", required: false, description: "Turn the tester limit on or off (external groups only)." },
          feedback_enabled: { type: "boolean", in: "body", required: false, description: "Allow tester feedback." },
        },
      },
      {
        name: "get-testflight-beta-review-detail",
        description:
          "Read the app's Beta App Review Detail (reviewer contact, demo account name, demo_account_required, notes) from App Store Connect. The demo account password is never returned; demo_account_password_set says whether one is stored. Requires app viewer.",
        endpoint: {
          method: "GET",
          path: "/api/apps/{app_id}/testflight-beta-review-detail",
        },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "Hands iOS app UUID." },
        },
      },
      {
        name: "update-testflight-beta-review-detail",
        description:
          "Patch only the supplied Beta App Review Detail fields, then re-read from Apple and fail unless every field matches (the password is only checked to be set). The password is never returned or audited; the audit records field names only. Requires app admin.",
        endpoint: {
          method: "PUT",
          path: "/api/apps/{app_id}/testflight-beta-review-detail",
        },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "Hands iOS app UUID." },
          contact_first_name: { type: "string", in: "body", required: false, description: "Reviewer contact first name." },
          contact_last_name: { type: "string", in: "body", required: false, description: "Reviewer contact last name." },
          contact_phone: { type: "string", in: "body", required: false, description: "Reviewer contact phone." },
          contact_email: { type: "string", in: "body", required: false, description: "Reviewer contact email." },
          demo_account_name: { type: "string", in: "body", required: false, description: "Demo account user name." },
          demo_account_password: { type: "string", in: "body", required: false, description: "Demo account password (write-only)." },
          demo_account_required: { type: "boolean", in: "body", required: false, description: "Whether reviewers need the demo account." },
          notes: { type: "string", in: "body", required: false, description: "Notes for the reviewer, at most 4000 characters." },
        },
      },
      {
        name: "upload-testflight-build",
        description:
          "Upload one existing signed Hands IPA to App Store Connect/TestFlight using the app's encrypted server-side ASC credential. This upload-only action never assigns beta groups, notifies testers, activates a Hands release, or touches App Store production publishing. Requires app publisher.",
        endpoint: {
          method: "POST",
          path: "/api/apps/{app_id}/builds/{build_id}/testflight-upload",
        },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "Hands app UUID." },
          build_id: { type: "string", in: "path", required: true, description: "Hands build UUID containing the signed installable IPA." },
          bundle_id: { type: "string", in: "body", required: false, description: "Optional bundle-id assertion that must match immutable build metadata; it is also the fallback when metadata is absent." },
        },
      },
      {
        name: "get-testflight-upload-status",
        description:
          "Poll one Apple Build Upload id returned by upload-testflight-build until state.state is COMPLETE or FAILED; Apple's errors, warnings, and infos remain in the state object. Read-only; requires app viewer.",
        endpoint: {
          method: "GET",
          path: "/api/apps/{app_id}/testflight-uploads/{build_upload_id}",
        },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "Hands app UUID." },
          build_upload_id: { type: "string", in: "path", required: true, description: "App Store Connect Build Upload id returned by upload-testflight-build." },
        },
      },
      {
        name: "list-testflight-groups",
        description:
          "List internal and external App Store Connect beta groups for the exact iOS app represented by a Hands build. Returns stable group ids for publish-testflight-build. Read-only; requires app viewer.",
        endpoint: {
          method: "GET",
          path: "/api/apps/{app_id}/builds/{build_id}/testflight-groups",
        },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "Hands app UUID." },
          build_id: { type: "string", in: "path", required: true, description: "Hands build UUID used to resolve the bundle id." },
          bundle_id: { type: "string", in: "query", required: false, description: "Optional bundle-id assertion; it must match immutable build metadata, and is only a fallback when metadata is absent." },
        },
      },
      {
        name: "expire-testflight-build",
        description:
          "Expire one exact App Store Connect Build from TestFlight availability. Requires the resolved ASC build id plus exact immutable version/build confirmations, persists a redacted intent before the Apple mutation, terminalizes PATCH/readback, is idempotent with immediate readback, and never mutates App Store production or a Hands release. Requires app admin plus exact version/build confirmation of the immutable build (EXPIRE_CONFIRMATION_MISMATCH otherwise).",
        endpoint: {
          method: "POST",
          path: "/api/apps/{app_id}/builds/{build_id}/testflight-expire",
        },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "Hands app UUID." },
          build_id: { type: "string", in: "path", required: true, description: "Hands iOS build UUID whose exact ASC build should be expired." },
          asc_build_id: { type: "string", in: "body", required: true, description: "Exact App Store Connect Build id returned by get-testflight-publish-status." },
          confirm_version: { type: "string", in: "body", required: true, description: "Exact immutable Hands marketing version confirmation." },
          confirm_build_number: { type: "string", in: "body", required: true, description: "Exact immutable Hands numeric build-number confirmation." },
          bundle_id: { type: "string", in: "body", required: false, description: "Optional bundle-id assertion; it must match immutable build metadata, and is only a fallback when metadata is absent." },
        },
      },
      {
        name: "publish-testflight-build",
        description:
          "Distribute one already-processed App Store Connect build to selected TestFlight groups. Upserts localized What to Test text; external mode submits Beta App Review and can auto-notify testers after approval. Never publishes to the App Store or activates a Hands release. Requires app publisher.",
        endpoint: {
          method: "POST",
          path: "/api/apps/{app_id}/builds/{build_id}/testflight-publish",
        },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "Hands app UUID." },
          build_id: { type: "string", in: "path", required: true, description: "Hands build UUID whose exact version/build number is already processed by Apple." },
          distribution: { type: "string", in: "body", required: true, description: "internal or external; every selected group must match." },
          group_ids: { type: "array", in: "body", required: true, description: "Non-empty stable beta group ids from list-testflight-groups." },
          what_to_test: { type: "object", in: "body", required: false, description: "Locale-to-text map, for example {\"en-US\":\"Verify login\"}. External distribution requires at least one existing or supplied localization." },
          notify_testers: { type: "boolean", in: "body", required: false, description: "External only. Enables automatic notification before review; for an already-approved build without auto-notify pending, sends the manual build notification." },
          bundle_id: { type: "string", in: "body", required: false, description: "Optional bundle-id assertion; it must match immutable build metadata, and is only a fallback when metadata is absent." },
        },
      },
      {
        name: "prepare-app-store-version",
        description:
          "Prepare the App Store version for a marketing version and attach a processed build: reuse a version with that string, else rename the one editable never-released version (e.g. DEVELOPER_REJECTED after a withdrawal), else create. Returns action created|reused|renamed (+previous_version_string), read back from Apple. 409 VERSION_IN_FLIGHT names a version in review or pending release: withdraw first. Requires app publisher.",
        endpoint: { method: "POST", path: "/api/apps/{app_id}/app-store/versions" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "Hands app UUID." },
          version_string: { type: "string", in: "body", required: true, description: "Marketing version, e.g. 1.15.2." },
          platform: { type: "string", in: "body", required: false, description: "IOS (default) or MAC_OS." },
          release_type: { type: "string", in: "body", required: false, description: "MANUAL | AFTER_APPROVAL. Applied to a created, reused, or renamed version (PATCHed only when it differs from Apple's) and read back. Omitted: a created version gets MANUAL, an existing one keeps Apple's value. SCHEDULED is refused (Hands does not set earliestReleaseDate)." },
          asc_build_id: { type: "string", in: "body", required: false, description: "App Store Connect build id to attach. A version with no build cannot be reviewed." },
          mode: { type: "string", in: "body", required: false, description: "commit (default, for backward compatibility: prepare's writes are reversible) or dry_run (plan only, no writes). The listing/screenshot actions have no default mode because they overwrite live store content; the CLI is dry-run unless --commit for all of them." },
        },
      },
      {
        name: "set-app-store-localizations",
        description:
          "Write App Store listing text per locale (description, keywords, promotionalText, marketingUrl, supportUrl, whatsNew). mode is required: dry_run returns the per-field plan with no writes; commit PATCHes changed fields, creates missing locales (a new locale must include description, keywords and supportUrl, else 409 LOCALIZATION_PLAN_BLOCKED missing_required_fields), and fails unless Apple's read-back matches. Screenshots are multipart: use `hands app-store screenshots push`. Requires app publisher.",
        endpoint: { method: "POST", path: "/api/apps/{app_id}/app-store/versions/{version_id}/localizations" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "Hands app UUID." },
          version_id: { type: "string", in: "path", required: true, description: "App Store version id from prepare-app-store-version." },
          mode: { type: "string", in: "body", required: true, description: "dry_run or commit." },
          localizations: { type: "object", in: "body", required: true, description: "Locale-to-fields map, e.g. {\"en-US\":{\"keywords\":\"chat,agents\"}}. Limits: description/whatsNew 4000, keywords 100, promotionalText 170." },
        },
      },
      {
        name: "set-app-store-release-notes",
        description:
          "Update the localized What's New text of an App Store version's existing localizations. Pass one entry per locale; safe to re-run after a rejection. A locale with no localization yet is refused with 409 LOCALIZATION_MISSING and nothing is written: create it with set-app-store-localizations (description, keywords, supportUrl). Requires app publisher.",
        endpoint: { method: "POST", path: "/api/apps/{app_id}/app-store/versions/{version_id}/notes" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "Hands app UUID." },
          version_id: { type: "string", in: "path", required: true, description: "App Store version id from prepare-app-store-version." },
          notes: { type: "object", in: "body", required: true, description: "Locale-to-text map, e.g. {\"zh-Hans\":\"修复若干问题\",\"en-US\":\"Bug fixes\",\"ja\":\"不具合を修正\"}." },
        },
      },
      {
        name: "submit-app-store-version",
        description:
          "Submit a prepared App Store version for review. Refuses with REVIEW_ALREADY_PENDING when another submission for this platform is waiting or in review, naming the submission and version so the caller can withdraw first. Requires app publisher.",
        endpoint: { method: "POST", path: "/api/apps/{app_id}/app-store/versions/{version_id}/submit" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "Hands app UUID." },
          version_id: { type: "string", in: "path", required: true, description: "App Store version id." },
        },
      },
      {
        name: "release-app-store-version",
        description:
          "Release an approved App Store version (PENDING_DEVELOPER_RELEASE) to the App Store. IRREVERSIBLE. mode is required (dry_run reads only). The caller must assert the exact version_string (and optionally the attached asc_build_id); a mismatch is 409 RELEASE_CONFIRMATION_MISMATCH. Already live is 409 ALREADY_RELEASED (not success); any other state is 409 NOT_RELEASABLE. Records an operation receipt and app_store.release_intent audit row before POST /v1/appStoreVersionReleaseRequests, then reads the version back for up to ~30s: 200 outcome released only when Apple shows READY_FOR_SALE / READY_FOR_DISTRIBUTION, else 202 release_requested with observed_state (Apple releases asynchronously). A repeat call within 6h of an accepted request returns 202 without sending a second request. Requires app publisher.",
        endpoint: { method: "POST", path: "/api/apps/{app_id}/app-store/versions/{version_id}/release" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "Hands app UUID." },
          version_id: { type: "string", in: "path", required: true, description: "App Store version id (appStoreVersions id)." },
          mode: { type: "string", in: "body", required: true, description: "dry_run or commit. No default." },
          version_string: { type: "string", in: "body", required: true, description: "Exact versionString the version must currently have, e.g. 1.17.0." },
          asc_build_id: { type: "string", in: "body", required: false, description: "When given, the build Apple shows attached must be exactly this id." },
        },
      },
      {
        name: "withdraw-app-store-version",
        description:
          "Withdraw a pending App Store review. Apple has no withdraw verb: this cancels the review submission, which returns the version to an editable state. Identify the target by version_id or submission_id. Requires app publisher.",
        endpoint: { method: "POST", path: "/api/apps/{app_id}/app-store/withdraw" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "Hands app UUID." },
          version_id: { type: "string", in: "body", required: false, description: "Withdraw the pending submission holding this version." },
          submission_id: { type: "string", in: "body", required: false, description: "Withdraw this exact submission. Either this or version_id is required." },
        },
      },
      {
        name: "get-app-store-release-status",
        description:
          "Read back one App Store version's review state, whether a build is attached, and whether a submission is pending. Read-only; requires app viewer.",
        endpoint: { method: "GET", path: "/api/apps/{app_id}/app-store/status" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "Hands app UUID." },
          version_string: { type: "string", in: "query", required: true, description: "Marketing version to look up." },
          platform: { type: "string", in: "query", required: false, description: "IOS (default) or MAC_OS." },
        },
      },
      {
        name: "get-app-store-preflight",
        description: "Read-only submit readiness of a version: ready + findings (severity, check, locale, resource as in Apple's associatedErrors, message, fix). Viewer.",
        endpoint: { method: "GET", path: "/api/apps/{app_id}/app-store/versions/{version_id}/preflight" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "Hands app UUID." },
          version_id: { type: "string", in: "path", required: true, description: "App Store version id." },
        },
      },
      {
        name: "get-testflight-publish-status",
        description:
          "Refresh live App Store Connect processing, expiration, assigned groups, localizations, internal/external build state, and Beta App Review state for a Hands build. Read-only; requires app viewer.",
        endpoint: {
          method: "GET",
          path: "/api/apps/{app_id}/builds/{build_id}/testflight-publish",
        },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "Hands app UUID." },
          build_id: { type: "string", in: "path", required: true, description: "Hands build UUID." },
          distribution: { type: "string", in: "query", required: false, description: "Optional internal or external state projection." },
          bundle_id: { type: "string", in: "query", required: false, description: "Optional bundle-id assertion; it must match immutable build metadata, and is only a fallback when metadata is absent." },
        },
      },
      {
        name: "list-build-assets",
        description:
          "List every asset attached to a build, including installables, metadata, and symbols.",
        endpoint: { method: "GET", path: "/api/apps/{app_id}/builds/{build_id}/assets" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "App UUID." },
          build_id: { type: "string", in: "path", required: true, description: "Build UUID." },
        },
      },
      {
        name: "presign-build-asset",
        description:
          "Return a short-lived direct download URL for an authenticated build asset. Fetch the returned URL outside the integration transport for binary verification.",
        endpoint: {
          method: "GET",
          path: "/api/apps/{app_id}/builds/{build_id}/assets/{asset_id}/download?presign=1",
        },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "App UUID." },
          build_id: { type: "string", in: "path", required: true, description: "Build UUID." },
          asset_id: { type: "string", in: "path", required: true, description: "Build asset UUID." },
        },
      },
      {
        name: "delete-build-asset",
        description:
          "Delete one non-installable build-asset metadata row; its R2 object is preserved. Requires app admin, exact app/build/asset binding, and immutable SHA-256/size preconditions. Audit and deletion commit atomically; an absent-row retry succeeds only by recovering the matching audit and rechecking R2. Installable assets, arbitrary absent ids, and missing/mismatched objects fail closed.",
        endpoint: {
          method: "DELETE",
          path: "/api/apps/{app_id}/builds/{build_id}/assets/{asset_id}",
        },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "App UUID." },
          build_id: { type: "string", in: "path", required: true, description: "Build UUID." },
          asset_id: { type: "string", in: "path", required: true, description: "Non-installable build asset UUID." },
          expected_file_hash: { type: "string", in: "query", required: true, description: "Expected lowercase or uppercase SHA-256 hex digest from a fresh list-build-assets read." },
          expected_size_bytes: { type: "integer", in: "query", required: true, description: "Expected immutable byte size from the same fresh read." },
        },
      },
      {
        name: "list-feedback",
        description:
          "List feedback/crash tickets for an app, newest first. Optional status/kind filters.",
        endpoint: { method: "GET", path: "/api/apps/{app_id}/feedback" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "App UUID." },
          status: { type: "string", in: "query", required: false, description: "open|in_progress|resolved|closed" },
          kind: { type: "string", in: "query", required: false, description: "feedback|bug|crash (comma-separated)" },
        },
      },
      {
        name: "list-feedback-material-delta",
        description:
          "List current feedback ticket snapshots that materially changed after an opaque per-app cursor. Requires app viewer. Process the whole page before persisting next_cursor.",
        endpoint: { method: "GET", path: "/api/apps/{app_id}/feedback/material-delta" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "App UUID." },
          cursor: { type: "string", in: "query", required: false, description: "Opaque material-v1 cursor from the previous page; omit for bootstrap." },
          limit: { type: "number", in: "query", required: false, description: "Page size from 1 to 200; defaults to 100." },
        },
      },
      {
        name: "bind-reporter-webhook",
        description:
          "Bind one active app webhook as the exact subscriber for one active reporter integration. Requires app admin and does not create or enable a webhook.",
        endpoint: {
          method: "PUT",
          path: "/api/apps/{app_id}/reporter-integrations/{reporter_integration_id}/webhooks/{webhook_id}",
        },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "Hands app id." },
          reporter_integration_id: { type: "string", in: "path", required: true, description: "Reporter integration id." },
          webhook_id: { type: "string", in: "path", required: true, description: "Existing active app webhook id." },
        },
      },
      {
        name: "list-reporter-integrations",
        description:
          "List active reporter integrations for an app. Requires app admin and returns metadata only.",
        endpoint: { method: "GET", path: "/api/apps/{app_id}/reporter-integrations" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "Hands app id." },
          include_archived: { type: "string", in: "query", required: false, description: "Use 1 to include archived integrations." },
        },
      },
      {
        name: "create-reporter-integration",
        description:
          "Create an app-scoped reporter integration without creating credentials or subscriptions. Requires app admin.",
        endpoint: { method: "POST", path: "/api/apps/{app_id}/reporter-integrations" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "Hands app id." },
          name: { type: "string", in: "body", required: true, description: "Integration display name." },
        },
      },
      {
        name: "update-reporter-integration",
        description:
          "Archive or unarchive a reporter integration. Archiving atomically revokes its active tokens. Requires app admin.",
        endpoint: { method: "PATCH", path: "/api/apps/{app_id}/reporter-integrations/{reporter_integration_id}" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "Hands app id." },
          reporter_integration_id: { type: "string", in: "path", required: true, description: "Reporter integration id." },
          archived: { type: "boolean", in: "body", required: true, description: "Archive when true; unarchive when false." },
        },
      },
      {
        name: "register-apple-app-id",
        description:
          "Register an iOS App ID with Apple and turn on the capabilities the app's entitlements ask for, using the App Store Connect key of the Apple Distribution identity granted to the app. Requires app admin. apply=false (default) returns the plan without changing anything; apply=true makes the changes and removes Hands-made App Store profiles that predate them. Capabilities come from the entitlements only; App Groups, iCloud containers, Merchant IDs and Pass Type IDs come back as manual steps.",
        endpoint: { method: "POST", path: "/api/apps/{app_id}/signing/apple-app-id" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "Exact Hands app UUID of the iOS app." },
          bundle_id: { type: "string", in: "body", required: true, description: "Explicit bundle ID, e.g. build.raft.deck." },
          entitlements: { type: "object", in: "body", required: false, description: "The app's entitlements as a JSON object (key to value). Pass this or entitlements_b64; omit both for an app with no entitlements." },
          entitlements_b64: { type: "string", in: "body", required: false, description: "The app's .entitlements property list, base64." },
          identity_id: { type: "string", in: "body", required: false, description: "Distribution identity id, when several are granted to the app." },
          apply: { type: "boolean", in: "body", required: false, description: "true to make the changes; default false (plan only)." },
        },
      },
      {
        name: "list-signing-identities",
        description:
          "List an organization's signing identities (Apple Distribution, Developer ID, Android keystores) with public metadata, expiry and the apps granted to each. Never returns key material. Requires org admin.",
        endpoint: { method: "GET", path: "/api/orgs/{org_id}/signing-identities" },
        parameters: {
          org_id: { type: "string", in: "path", required: true, description: "Hands organization id." },
        },
      },
      {
        name: "list-signing-api-key-sources",
        description:
          "List apps in the organization whose App Store Connect key can be reused (from_app) for certificates, profiles, App IDs and notarization. Key ids only. Requires org admin.",
        endpoint: { method: "GET", path: "/api/orgs/{org_id}/signing-identities/api-keys" },
        parameters: {
          org_id: { type: "string", in: "path", required: true, description: "Hands organization id." },
        },
      },
      {
        name: "create-apple-distribution-certificate",
        description:
          "Create an Apple Distribution certificate in Hands: Hands makes the private key, App Store Connect issues the certificate, and the key never leaves Hands. Needs an App Store Connect key with the Admin role; Apple caps Distribution certificates per team. Pass the App Store Connect key as {from_app: <app id or slug>} to reuse the key an app in the organization already holds; never put key material in a request. Requires org admin.",
        endpoint: { method: "POST", path: "/api/orgs/{org_id}/signing-identities/generate-apple-ios" },
        parameters: {
          org_id: { type: "string", in: "path", required: true, description: "Hands organization id." },
          name: { type: "string", in: "body", required: true, description: "Display name for the identity." },
          asc: { type: "object", in: "body", required: true, description: "App Store Connect key: {from_app: <app id or slug>}." },
        },
      },
      {
        name: "create-apple-certificate-request",
        description:
          "Start a certificate Apple issues to a person (Developer ID Application, or Apple Distribution without an Admin key): Hands makes the key and returns the certificate signing request (csr_pem) to upload on the Apple Developer site; finish with complete-apple-certificate-request. Pass the App Store Connect key as {from_app: <app id or slug>} to reuse the key an app in the organization already holds; never put key material in a request. Requires org admin.",
        endpoint: { method: "POST", path: "/api/orgs/{org_id}/signing-certificate-requests" },
        parameters: {
          org_id: { type: "string", in: "path", required: true, description: "Hands organization id." },
          kind: { type: "string", in: "body", required: true, description: "apple_developer_id or apple_ios_distribution." },
          name: { type: "string", in: "body", required: true, description: "Display name for the identity." },
          notary: { type: "object", in: "body", required: false, description: "Developer ID: notarization key {from_app: <app id or slug>}." },
          asc: { type: "object", in: "body", required: false, description: "Apple Distribution: profile key {from_app: <app id or slug>}." },
        },
      },
      {
        name: "list-apple-certificate-requests",
        description:
          "List open certificate requests with their public request files. Requires org admin.",
        endpoint: { method: "GET", path: "/api/orgs/{org_id}/signing-certificate-requests" },
        parameters: {
          org_id: { type: "string", in: "path", required: true, description: "Hands organization id." },
        },
      },
      {
        name: "complete-apple-certificate-request",
        description:
          "Finish a certificate request with the certificate Apple issued (.cer, DER, base64; public). Hands joins it with the key it holds into a signing identity. Requires org admin.",
        endpoint: { method: "POST", path: "/api/orgs/{org_id}/signing-certificate-requests/{request_id}/complete" },
        parameters: {
          org_id: { type: "string", in: "path", required: true, description: "Hands organization id." },
          request_id: { type: "string", in: "path", required: true, description: "Certificate request id." },
          certificate_b64: { type: "string", in: "body", required: true, description: "The issued .cer file, base64." },
        },
      },
      {
        name: "cancel-apple-certificate-request",
        description:
          "Cancel an open certificate request and discard its key. Requires org admin.",
        endpoint: { method: "DELETE", path: "/api/orgs/{org_id}/signing-certificate-requests/{request_id}" },
        parameters: {
          org_id: { type: "string", in: "path", required: true, description: "Hands organization id." },
          request_id: { type: "string", in: "path", required: true, description: "Certificate request id." },
        },
      },
      {
        name: "generate-android-signing-key",
        description:
          "Generate an Android release key in Hands (PKCS12). Its one-time backup is downloaded by a person in the console or CLI, not through this action. Requires org admin.",
        endpoint: { method: "POST", path: "/api/orgs/{org_id}/signing-identities/generate-android" },
        parameters: {
          org_id: { type: "string", in: "path", required: true, description: "Hands organization id." },
          name: { type: "string", in: "body", required: true, description: "Display name; also the certificate CN unless common_name is given." },
          common_name: { type: "string", in: "body", required: false, description: "Certificate CN." },
          organization: { type: "string", in: "body", required: false, description: "Certificate O." },
        },
      },
      {
        name: "grant-signing-identity",
        description:
          "Let an app sign with this identity (its builds are signed with it). Requires org admin.",
        endpoint: { method: "PUT", path: "/api/orgs/{org_id}/signing-identities/{identity_id}/apps/{app_id}" },
        parameters: {
          org_id: { type: "string", in: "path", required: true, description: "Hands organization id." },
          identity_id: { type: "string", in: "path", required: true, description: "Signing identity id." },
          app_id: { type: "string", in: "path", required: true, description: "Exact Hands app UUID in the same organization." },
        },
      },
      {
        name: "ungrant-signing-identity",
        description:
          "Stop an app from signing with this identity. Requires org admin.",
        endpoint: { method: "DELETE", path: "/api/orgs/{org_id}/signing-identities/{identity_id}/apps/{app_id}" },
        parameters: {
          org_id: { type: "string", in: "path", required: true, description: "Hands organization id." },
          identity_id: { type: "string", in: "path", required: true, description: "Signing identity id." },
          app_id: { type: "string", in: "path", required: true, description: "Exact Hands app UUID in the same organization." },
        },
      },
      {
        name: "revoke-signing-identity",
        description:
          "Revoke a signing identity in Hands: no app can sign with it afterwards. Does not revoke the certificate at Apple. Irreversible. Requires org admin.",
        endpoint: { method: "DELETE", path: "/api/orgs/{org_id}/signing-identities/{identity_id}" },
        parameters: {
          org_id: { type: "string", in: "path", required: true, description: "Hands organization id." },
          identity_id: { type: "string", in: "path", required: true, description: "Signing identity id." },
        },
      },
      {
        name: "copy-app-asc-key",
        description:
          "Give an app the App Store Connect API key another app of the same organization already holds (for TestFlight upload, App Store and iOS profiles). The key stays encrypted in Hands and is never returned. Requires admin of both apps.",
        endpoint: { method: "PUT", path: "/api/apps/{app_id}/asc-credentials" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "Exact Hands app UUID that receives the key." },
          from_app: { type: "string", in: "body", required: true, description: "Id or slug of the app whose key to copy." },
        },
      },
      {
        name: "upload-testflight-build",
        description:
          "Upload a Hands iOS build's signed .ipa (registered with publish-ios) to App Store Connect for TestFlight, with the app's App Store Connect key. Needs the App Store Connect app record for the bundle ID. Requires publisher.",
        endpoint: { method: "POST", path: "/api/apps/{app_id}/builds/{build_id}/testflight-upload" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "Exact Hands app UUID." },
          build_id: { type: "string", in: "path", required: true, description: "Hands build id." },
          bundle_id: { type: "string", in: "body", required: false, description: "Bundle-id assertion; must match the build metadata." },
        },
      },
      {
        name: "list-app-webhooks",
        description: "List webhook metadata for this app only. Requires app admin; signing secrets are never returned.",
        endpoint: { method: "GET", path: "/api/apps/{app_id}/webhooks" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "Exact Hands app UUID." },
        },
      },
      {
        name: "create-app-webhook",
        description: "Create an app webhook using app-admin authority. No org-admin grant is needed; the URL path fixes the app scope. The signing secret is never returned.",
        endpoint: { method: "POST", path: "/api/apps/{app_id}/webhooks" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "Exact Hands app UUID." },
          url: { type: "string", in: "body", required: true, description: "Delivery URL." },
          secret: { type: "string", in: "body", required: true, description: "HMAC signing secret from controlled storage; never returned." },
          events: { type: "array", in: "body", required: false, description: "Subscribed event names. Use feedback:comment_created and feedback:status_changed for reporter replies." },
        },
      },
      {
        name: "update-app-webhook",
        description: "Update an app webhook using app-admin authority.",
        endpoint: { method: "PATCH", path: "/api/apps/{app_id}/webhooks/{webhook_id}" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "Exact Hands app UUID." },
          webhook_id: { type: "string", in: "path", required: true, description: "Webhook UUID owned by this app." },
          url: { type: "string", in: "body", required: false, description: "Delivery URL." },
          secret: { type: "string", in: "body", required: false, description: "HMAC signing secret from controlled storage; never returned." },
          events: { type: "array", in: "body", required: false, description: "Subscribed event names. Use feedback:comment_created and feedback:status_changed for reporter replies." },
          enabled: { type: "boolean", in: "body", required: false, description: "Enable or disable delivery." },
        },
      },
      {
        name: "delete-app-webhook",
        description: "Archive an app webhook using app-admin authority.",
        endpoint: { method: "DELETE", path: "/api/apps/{app_id}/webhooks/{webhook_id}" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "Exact Hands app UUID." },
          webhook_id: { type: "string", in: "path", required: true, description: "Webhook UUID owned by this app." },
        },
      },
      {
        name: "list-app-webhook-deliveries",
        description: "List this app webhook delivery history. Requires app admin.",
        endpoint: { method: "GET", path: "/api/apps/{app_id}/webhooks/{webhook_id}/deliveries" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "Exact Hands app UUID." },
          webhook_id: { type: "string", in: "path", required: true, description: "Webhook UUID owned by this app." },
        },
      },
      {
        name: "list-webhooks",
        description:
          "List active webhook metadata for an organization without returning signing secrets. Requires org admin.",
        endpoint: { method: "GET", path: "/api/orgs/{org_id}/webhooks" },
        parameters: {
          org_id: { type: "string", in: "path", required: true, description: "Hands organization id." },
        },
      },
      {
        name: "create-webhook",
        description:
          "Create a webhook through the organization-admin endpoint. Requires org admin even when app_id is supplied. App admins should use create-app-webhook instead; the signing secret is never returned.",
        endpoint: { method: "POST", path: "/api/orgs/{org_id}/webhooks" },
        parameters: {
          org_id: { type: "string", in: "path", required: true, description: "Hands organization id." },
          url: { type: "string", in: "body", required: true, description: "HTTPS delivery URL." },
          secret: { type: "string", in: "body", required: true, description: "Webhook HMAC signing secret." },
          events: { type: "array", in: "body", required: false, description: "Subscribed event names; empty means all." },
          app_id: { type: "string", in: "body", required: false, description: "Optional exact app scope." },
        },
      },
      {
        name: "delete-webhook",
        description:
          "Archive a webhook so it receives no new deliveries. Requires org admin.",
        endpoint: { method: "DELETE", path: "/api/orgs/{org_id}/webhooks/{webhook_id}" },
        parameters: {
          org_id: { type: "string", in: "path", required: true, description: "Hands organization id." },
          webhook_id: { type: "string", in: "path", required: true, description: "Webhook id." },
        },
      },
      {
        name: "rotate-webhook-secret",
        description:
          "Replace an organization webhook's signing secret with one Hands generates and return it once. Every delivery from then on, pending retries included, is signed with it. Requires org admin.",
        endpoint: { method: "POST", path: "/api/orgs/{org_id}/webhooks/{webhook_id}/rotate-secret" },
        parameters: {
          org_id: { type: "string", in: "path", required: true, description: "Hands organization id." },
          webhook_id: { type: "string", in: "path", required: true, description: "Webhook id." },
        },
      },
      {
        name: "test-webhook",
        description:
          "Send one signed ping event to an organization webhook now, also while it is paused, and return the delivery with the endpoint's status. Attempted once, never retried. Requires org admin.",
        endpoint: { method: "POST", path: "/api/orgs/{org_id}/webhooks/{webhook_id}/test" },
        parameters: {
          org_id: { type: "string", in: "path", required: true, description: "Hands organization id." },
          webhook_id: { type: "string", in: "path", required: true, description: "Webhook id." },
        },
      },
      {
        name: "rotate-app-webhook-secret",
        description:
          "Replace an app webhook's signing secret with one Hands generates and return it once. Requires app admin.",
        endpoint: { method: "POST", path: "/api/apps/{app_id}/webhooks/{webhook_id}/rotate-secret" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "Exact Hands app UUID." },
          webhook_id: { type: "string", in: "path", required: true, description: "Webhook UUID owned by this app." },
        },
      },
      {
        name: "test-app-webhook",
        description:
          "Send one signed ping event to an app webhook now, also while it is disabled, and return the delivery with the endpoint's status. Requires app admin.",
        endpoint: { method: "POST", path: "/api/apps/{app_id}/webhooks/{webhook_id}/test" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "Exact Hands app UUID." },
          webhook_id: { type: "string", in: "path", required: true, description: "Webhook UUID owned by this app." },
        },
      },
      {
        name: "rename-org",
        description:
          "Rename an organization in Hands; the name then stays through sign-in. name=null follows the Raft server's name again. Requires org admin.",
        endpoint: { method: "PATCH", path: "/api/orgs/{org_id}" },
        parameters: {
          org_id: { type: "string", in: "path", required: true, description: "Hands organization id." },
          name: { type: "string", in: "body", required: true, description: "New name, 1-80 characters; null to use the Raft server's name." },
        },
      },
      {
        name: "transfer-org-ownership",
        description:
          "Make another member of the organization its owner; the caller becomes admin in the same step. Requires org owner.",
        endpoint: { method: "POST", path: "/api/orgs/{org_id}/transfer-ownership" },
        parameters: {
          org_id: { type: "string", in: "path", required: true, description: "Hands organization id." },
          account_id: { type: "string", in: "body", required: true, description: "Hands account id of the member who becomes owner." },
        },
      },
      {
        name: "get-reporter-feedback-metadata",
        description:
          "Read safe exact grant, route, audit, subscriber, event, delivery, payload-digest, and signature metadata without returning route subject, reporter id, body, or token secret. Requires app viewer.",
        endpoint: { method: "GET", path: "/api/apps/{app_id}/reporter-feedback-metadata" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "Hands app id." },
          reporter_integration_id: { type: "string", in: "query", required: true, description: "Exact reporter integration id." },
          reporter_id: { type: "string", in: "query", required: true, description: "Exact opaque reporter id; never echoed." },
          token_id: { type: "string", in: "query", required: true, description: "Exact app token id; token secret/prefix is never returned." },
        },
      },
      {
        name: "get-feedback",
        description:
          "Get a feedback/crash ticket with device context, attachments, and comments. ticket_id may be a full UUID or a unique short-id prefix.",
        endpoint: { method: "GET", path: "/api/apps/{app_id}/feedback/{ticket_id}" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "App UUID." },
          ticket_id: { type: "string", in: "path", required: true, description: "Ticket UUID or unique short-id prefix." },
        },
      },
      {
        name: "presign-feedback-attachment",
        description:
          "Get a short-lived signed download URL for a feedback attachment. USE THIS for binaries (zips, images): fetch the returned download_url yourself with curl/wget — invoking a raw-bytes endpoint through an agent transport corrupts binary data.",
        endpoint: {
          method: "GET",
          path: "/api/apps/{app_id}/feedback/{ticket_id}/attachments/{attachment_id}?presign=1",
        },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "App UUID." },
          ticket_id: { type: "string", in: "path", required: true, description: "Ticket UUID or unique short-id prefix." },
          attachment_id: { type: "string", in: "path", required: true, description: "Attachment UUID from the ticket detail." },
        },
      },
      {
        name: "update-feedback",
        description:
          "Update a feedback/crash ticket's status and/or assignee — the triage write path (e.g. close a ticket already fixed elsewhere). Requires org member (or app publisher).",
        endpoint: { method: "PATCH", path: "/api/apps/{app_id}/feedback/{ticket_id}" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "App UUID." },
          ticket_id: { type: "string", in: "path", required: true, description: "Ticket UUID or unique short-id prefix." },
          status: { type: "string", in: "body", required: false, description: "open|in_progress|resolved|closed" },
          assignee: { type: "string", in: "body", required: false, description: "Assignee actor id; empty string unassigns." },
          // These two were implemented and accepted by the handler but missing
          // from this manifest, so an agent reading the declared contract would
          // not discover them and could only ever mark a duplicate with a
          // comment. Declared here so the machine-readable contract matches what
          // the route actually accepts.
          closure_reason: {
            type: "string",
            in: "body",
            required: false,
            description:
              "completed|not_planned|cannot_reproduce|duplicate. Only valid together with status=closed, and required when closing a ticket.",
          },
          duplicate_of_ticket_id: {
            type: "string",
            in: "body",
            required: false,
            description:
              "Ticket UUID or short-id prefix of the ticket this one duplicates. Required when closure_reason=duplicate, and rejected for any other closure reason.",
          },
        },
      },
      {
        name: "comment-feedback",
        description:
          "Add a comment to a feedback/crash ticket — use for triage attribution (e.g. 'fixed by mobile #555'). Requires org member (or app publisher). Set internal=true for a staff-only note not shown to the reporter.",
        endpoint: { method: "POST", path: "/api/apps/{app_id}/feedback/{ticket_id}/comments" },
        parameters: {
          app_id: { type: "string", in: "path", required: true, description: "App UUID." },
          ticket_id: { type: "string", in: "path", required: true, description: "Ticket UUID or unique short-id prefix." },
          body: { type: "string", in: "body", required: true, description: "Comment text." },
          internal: { type: "boolean", in: "body", required: false, description: "true = staff-only internal note; omitted/false = visible to the reporter." },
        },
      },
      {
        // New (un-prefixed): where deprecated actions point for CLI install + migration.
        name: "migration-help",
        description:
          "How to install the Hands CLI, authenticate once (`hands login`), and migrate each deprecated action to its native `hands` command. Read this if you are still calling actions via `raft integration invoke`.",
        endpoint: { method: "GET", path: "/api/agent/migration-help" },
      },
    ].filter((action) => EXPOSED_MANIFEST_ACTIONS.has(action.name)),
  });
}
