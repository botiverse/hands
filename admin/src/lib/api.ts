/**
 * Minimal fetch client for the quiver Worker API.
 *
 * In dev: Vite proxies /api → http://127.0.0.1:8787 (wrangler dev).
 * In prod: Vite-built static assets are served by the Worker; /api calls are
 * same-origin.
 *
 * Admin auth is Login with Raft. The callback returns a Hands JWT in the URL
 * fragment; the SPA stores it locally and sends it as Authorization: Bearer.
 * Raft codes and client secrets never enter browser storage.
 */

// API base URL: in production, the Worker serves both admin UI + API under
// the same origin (via wrangler [assets] binding), so API_BASE is empty
// and requests go to the same host. In dev, Vite proxies /api → wrangler dev.
const API_BASE = (import.meta as any).env?.VITE_API_BASE_URL ?? "";
export const ACTIVE_ORG_STORAGE_KEY = "hands:active-org-id";
export const AUTH_TOKEN_STORAGE_KEY = "hands:auth-token";

export function getAuthToken(): string | null {
  try {
    return window.localStorage.getItem(AUTH_TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function clearAuthToken(): void {
  try {
    window.localStorage.removeItem(AUTH_TOKEN_STORAGE_KEY);
  } catch {
    // Storage can be unavailable in private/restricted browser contexts.
  }
}

export function consumeAuthTokenFromUrl(): string | null {
  if (typeof window === "undefined" || !window.location.hash) return null;
  const params = new URLSearchParams(window.location.hash.slice(1));
  const token = params.get("access_token");
  if (!token) return null;
  try {
    window.localStorage.setItem(AUTH_TOKEN_STORAGE_KEY, token);
  } catch {
    return null;
  }
  const query = new URLSearchParams(window.location.search);
  const connectedServer = query.get("hands_connect_server") === "1";
  if (connectedServer) {
    // The new session belongs to the server just selected at Raft. Do not let
    // a previously selected organization override that identity on return.
    clearActiveOrgId();
    query.delete("hands_connect_server");
  }
  params.delete("access_token");
  params.delete("expires_at");
  const remainingHash = params.toString();
  const remainingQuery = query.toString();
  window.history.replaceState(
    null,
    "",
    `${window.location.pathname}${connectedServer ? (remainingQuery ? `?${remainingQuery}` : "") : window.location.search}${remainingHash ? `#${remainingHash}` : ""}`,
  );
  return token;
}

function addAuthHeader(headers: Headers): void {
  const token = getAuthToken();
  if (token && !headers.has("authorization")) {
    headers.set("authorization", `Bearer ${token}`);
  }
}

consumeAuthTokenFromUrl();

export function getActiveOrgId(): string | null {
  try {
    return window.localStorage.getItem(ACTIVE_ORG_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function setActiveOrgId(orgId: string): void {
  try {
    window.localStorage.setItem(ACTIVE_ORG_STORAGE_KEY, orgId);
  } catch {
    // Storage can be unavailable in private/restricted browser contexts.
  }
}

export function clearActiveOrgId(): void {
  try {
    window.localStorage.removeItem(ACTIVE_ORG_STORAGE_KEY);
  } catch {
    // Storage can be unavailable in private/restricted browser contexts.
  }
}

export class ApiError extends Error {
  constructor(public status: number, public body: unknown, message: string) {
    super(message);
    this.name = "ApiError";
  }
}

export interface HandsAdminOverview {
  measured_at: number;
  summary: { users: number; organizations: number; apps: number; active_apps: number; builds: number; releases: number };
  users_by_type: Array<{ type: string; count: number }>;
  apps_by_platform: Array<{ type: string; count: number }>;
  builds_by_product_type: Array<{ type: string; count: number }>;
  releases_by_status: Array<{ status: string; count: number }>;
  storage: {
    r2: { object_count: number; size_bytes: number };
    registered: { object_count: number; size_bytes: number };
    note: string;
  };
}

export interface App {
  id: string;
  org_id: string | null;
  slug: string;
  name: string;
  platform: string;
  description: string | null;
  archived: number;       // 0 = active, 1 = archived (soft-delete)
  public_history?: number; // 1 = public /apps/:slug/history page enabled
  public_testflight_latest?: number; // 1 = public /public/v2/apps/:slug/testflight/latest enabled (iOS)
  history_channels?: string | null; // JSON array of channel slugs allowed on the public history surface; null = all
  history_show_downloads?: number; // 0 = hide download CTAs and 404 the public download endpoints
  delta_updates_enabled?: number; // 1 = auto-generate Android delta patches on publish
  release_requires_human_approval?: number; // 1 = agent-initiated releases need a human approval (task #239)
  archived_at: number | null;
  created_at: number;
  // Default release channel (P2.5.9 / migration 0018). pre-fills the
  // NewReleaseDialog channel dropdown so onboarding is one fewer click.
  default_channel_id?: string | null;
  default_channel_slug?: string | null;
  default_channel_name?: string | null;
}

export interface ProductType {
  id: string;
  app_id: string;
  name: string;
  display_name: string;
  description: string | null;
  icon: string | null;
  supported_platforms_json: string;  // '[]' or '["darwin-arm64", ...]'
  default_assets_json: string;
  parser_kind: string;
  schema_json: string;
  parent_product_type_id: string | null;
  created_at: number;
  updated_at: number;
}

export interface ReleaseType {
  id: string;
  app_id: string;
  name: string;
  display_name: string;
  color: string | null;
  description: string | null;
  created_at: number;
  updated_at: number;
}

export interface Version {
  id: string;
  app_id: string;
  channel: string;
  version_name: string;
  version_code: number;
  package_name: string;
  signature_sha256: string;
  min_sdk: number | null;
  target_sdk: number | null;
  size_bytes: number;
  file_hash: string;
  enabled: number;
  changelog: string | null;
  should_force_update: number;
  availability_at: number | null;
  provenance_json: string;
  created_at: number;
  download_url?: string;
  // Kept for historical rows that were backfilled into the release model.
  build_id?: string;
  release_id?: string;
  release_status?: string;
}

export interface Build {
  id: string;
  app_id: string;
  channel_id: string | null;
  product_type: string;
  release_type: string;
  version_name: string;
  version_code: number;
  changelog: string | null;
  source: string;
  status: string;            // 'pending' | 'building' | 'succeeded' | 'failed' | ...
  build_metadata_json: string;
  parsed_metadata_json: string;
  should_force_update: number;
  availability_at: number | null;
  provenance_json: string;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
}

export interface BuildAsset {
  id: string;
  build_id: string;
  artifact_kind: string;
  platform: string;
  arch: string | null;
  variant: string | null;
  filetype: string;            // 'apk' | 'dmg' | 'exe' | 'deb' | 'bundle' | ...
  r2_key: string;
  file_hash: string;
  size_bytes: number;
  signature: string | null;
  signing_credential_id: string | null;
  metadata_json: string;
  download_count: number;
  created_at: number;
}

export interface Release {
  id: string;
  app_id: string;
  build_id: string;
  channel_id: string;
  product_type: string;
  release_type: string;
  status: string;            // 'draft' | 'active' | 'superseded' | 'cancelled'
  activated_at: number | null;
  revision: number;
  is_full: number;
  superseded_by_release_id: string | null;
  rollout_cohort_count: number | null;
  rollout_target_cohorts_json: string;
  availability_at: number | null;
  should_force_update: number;
  changelog: string | null;
  provenance_json: string;
  created_by: string;
  created_at: number;
  updated_at: number;
  // Flattened build/channel fields returned by the release list endpoint.
  version_name?: string;
  version_code?: number;
  channel?: string;
  // release_metrics (nullable when never checked)
  offered_count?: number | null;
  current_count?: number | null;
  offered_uv?: number | null;
  current_uv?: number | null;
  last_checked_at?: number | null;
}

export interface ReleaseScope {
  id: string;
  release_id: string;
  scope_type: string;         // 'full' | 'platform' | 'ip_range' | 'user_cohort' | 'device_group'
  scope_value: string;
  created_at: number;
}

export interface DeviceGroupMember {
  group_id: string;
  device_id: string;
  label: string | null;
  created_at: number;
}

export interface DeviceGroup {
  id: string;
  app_id: string;
  name: string;
  description: string | null;
  member_count: number;
  members: DeviceGroupMember[];
  created_at: number;
  updated_at: number;
}

export interface Channel {
  id: string;
  app_id: string;
  slug: string;
  name: string;
  bundle_id: string | null;
  password: string | null;
  git_url: string | null;
  enabled_product_types_json: string;
  metadata_json: string;
  created_at: number;
}

export interface AuditLogEntry {
  id: string;
  app_id: string;
  app_slug?: string;
  app_name?: string;
  action: string;
  actor: string;
  actor_id?: string | null;
  actor_type?: "human" | "agent" | "system" | null;
  actor_display_name?: string | null;
  actor_username?: string | null;
  actor_avatar_url?: string | null;
  /** Raft server the actor belongs to; distinguishes same-named principals. */
  actor_server_slug?: string | null;
  payload: string;
  created_at: number;
}

export interface Operation {
  id: string;
  app_id: string;
  kind:
    | "parse"
    | "upload"
    | "publish"
    | "signed_url"
    | "testflight-upload"
    | "testflight-publish";
  status: "pending" | "in_progress" | "success" | "failed" | "cancelled";
  parent_op_id: string | null;
  step_number: number | null;
  actor: string;
  input: string;
  output: string;
  error: string | null;
  progress: number;
  retry_count: number;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
}

export interface AuthAccount {
  id: string;
  provider: "raft";
  server_id: string;
  server_slug: string | null;
  principal_type: "human" | "agent";
  server_role: string | null;
  org_id: string | null;
  org_role: "owner" | "admin" | "member" | "viewer" | null;
  username: string | null;
  display_name: string;
  avatar_url: string | null;
  actor: string;
}

export interface Org {
  id: string;
  slug: string;
  name: string;
  /** The Raft server's name; `name` differs from it only when renamed in Hands. */
  raft_name?: string | null;
  /** 1 when the name was set in Hands and no longer follows the Raft server. */
  name_customized?: number;
  external_provider: string;
  external_id: string;
  created_at: number;
  archived: number;
  org_role?: "owner" | "admin" | "member" | "viewer";
}

export interface OrgMember {
  id: string;
  org_id: string;
  account_id: string;
  org_role: "owner" | "admin" | "member" | "viewer";
  invited_by: string | null;
  joined_at: number;
  provider: "raft";
  provider_subject: string;
  server_id: string;
  server_slug: string | null;
  principal_type: "human" | "agent";
  server_role: string | null;
  username: string | null;
  display_name: string;
  avatar_url: string | null;
  last_login_at: number;
}

export interface AppMember {
  id: string;
  app_id: string;
  account_id: string;
  app_role: "admin" | "publisher" | "viewer";
  invited_by: string | null;
  joined_at: number;
  provider: "raft";
  provider_subject: string;
  server_id: string;
  server_slug: string | null;
  principal_type: "human" | "agent";
  server_role: string | null;
  username: string | null;
  display_name: string;
  avatar_url: string | null;
  last_login_at: number;
}

export interface AppServerGrant {
  id: string;
  app_id: string;
  server_id: string | null;
  server_slug: string | null;
  app_role: "admin" | "publisher" | "viewer";
  access_model: "legacy_role" | "owner_server";
  granted_by: string | null;
  created_at: number;
  updated_at: number;
}

export interface AppDeployToken {
  id: string;
  app_id: string;
  name: string;
  token_prefix: string;
  app_role: "publisher" | "viewer" | null;
  scopes: AppPermission[] | null;
  grant_valid: boolean;
  effective_permissions: AppPermission[];
  created_by: string | null;
  created_by_actor: string;
  created_at: number;
  expires_at: number | null;
  last_used_at: number | null;
  revoked_at: number | null;
  reporter_integration_id: string | null;
}

export interface ReporterIntegration {
  id: string;
  app_id: string;
  name: string;
  created_at: number;
  updated_at: number;
  archived_at: number | null;
}

export type AppPermission =
  | "app:read"
  | "app:publish"
  | "app:admin"
  | "feedback:write"
  | "feedback:read"
  | "feedback:comment"
  | "feedback:route"
  | "feedback:triage";

export interface AppPermissionModel {
  permissions: Array<{ permission: AppPermission; label: string; description: string }>;
  roles: Array<{
    role: "admin" | "publisher" | "viewer";
    permissions: AppPermission[];
  }>;
}

export interface Invite {
  id: string;
  org_id: string;
  app_id: string | null;
  email: string;
  role: string;
  status: "pending" | "accepted" | "revoked" | "expired";
  message: string | null;
  created_at: number;
  expires_at: number;
  accepted_at?: number | null;
  accepted_by?: string | null;
  revoked_at?: number | null;
  revoked_by?: string | null;
  invited_by?: string | null;
  invited_by_display_name?: string | null;
  org_name?: string;
  app_name?: string | null;
  app_slug?: string | null;
  invite_url?: string;
}

async function request<T>(
  path: string,
  init: RequestInit & { admin?: boolean } = {},
): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set("content-type", "application/json");
  addAuthHeader(headers);
  const activeOrgId = getActiveOrgId();
  if (activeOrgId) headers.set("x-hands-org-id", activeOrgId);
  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers,
  });
  const text = await res.text();
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    // non-JSON body; leave as text
  }
  if (!res.ok) {
    const msg =
      typeof body === "object" && body && "error" in body
        ? String((body as any).error)
        : `${res.status} ${res.statusText}`;
    throw new ApiError(res.status, body, msg);
  }
  return body as T;
}

// ---------- Auth ----------

export const getAuthMe = () =>
  request<{ authenticated: true; account: AuthAccount }>(`/api/auth/me`);

export const logout = async () => {
  try {
    return await request<{ ok: boolean }>(`/api/auth/logout`, {
      method: "POST",
    });
  } finally {
    clearAuthToken();
  }
};

export const normalizeLoginReturnPath = (returnTo = window.location.pathname) => {
  if (!returnTo.startsWith("/") || returnTo.startsWith("//")) return "/";
  if (returnTo.startsWith("/api/") || returnTo.startsWith("/login/")) return "/";
  return returnTo;
};

export const loginUrl = (returnTo = window.location.pathname) =>
  `${API_BASE}/api/auth/login?return=${encodeURIComponent(normalizeLoginReturnPath(returnTo))}`;

export const getHandsAdminOverview = () =>
  request<HandsAdminOverview>(`/api/admin/observability/overview`, { admin: true });

// ---------- Admin API (requires Login with Raft bearer JWT in prod) ----------

export const listApps = () =>
  request<{ apps: App[] }>(`/api/apps`, { admin: true });

export const updateApp = (
  appId: string,
  input: {
    name?: string;
    description?: string | null;
    default_channel_id?: string | null;
  },
) =>
  request<{ ok: true }>(`/api/apps/${appId}`, {
    method: "PATCH",
    admin: true,
    body: JSON.stringify(input),
  });

export const listOrgs = () =>
  request<{ orgs: Org[] }>(`/api/orgs`, { admin: true });

/** Rename the organization in Hands; `null` follows the Raft server's name again. */
export const updateOrg = (orgId: string, input: { name: string | null }) =>
  request<{ ok: true }>(`/api/orgs/${orgId}`, { method: "PATCH", admin: true, body: JSON.stringify(input) });

/** Make another member the owner; the caller becomes admin. Owner only. */
export const transferOrgOwnership = (orgId: string, accountId: string) =>
  request<{ ok: true }>(`/api/orgs/${orgId}/transfer-ownership`, {
    method: "POST", admin: true, body: JSON.stringify({ account_id: accountId }),
  });

export const transferApp = (appId: string, input: { target_org_id: string; expected_source_org_id: string; idempotency_key: string }) =>
  request<{ ok: true; app_id: string; from_org_id: string; target_org_id: string }>(`/api/apps/${appId}/transfer`, {
    method: "POST", admin: true, body: JSON.stringify(input),
  });

export const listOrgMembers = (orgId: string) =>
  request<{ members: OrgMember[] }>(`/api/orgs/${orgId}/members`, { admin: true });

export const updateOrgMember = (
  orgId: string,
  accountId: string,
  orgRole: OrgMember["org_role"],
) =>
  request<{ ok: boolean }>(`/api/orgs/${orgId}/members/${accountId}`, {
    method: "PATCH",
    admin: true,
    body: JSON.stringify({ org_role: orgRole }),
  });

export const removeOrgMember = (orgId: string, accountId: string) =>
  request<{ ok: boolean }>(`/api/orgs/${orgId}/members/${accountId}`, {
    method: "DELETE",
    admin: true,
  });

export const listOrgInvites = (orgId: string, status?: string) =>
  request<{ invites: Invite[] }>(
    `/api/orgs/${orgId}/invites${status ? `?status=${encodeURIComponent(status)}` : ""}`,
    { admin: true },
  );

export const createOrgInvite = (
  orgId: string,
  input: {
    email: string;
    role: string;
    app_id?: string | null;
    message?: string | null;
  },
) =>
  request<Invite & { invite_url: string }>(`/api/orgs/${orgId}/invites`, {
    method: "POST",
    admin: true,
    body: JSON.stringify(input),
  });

export const resendOrgInvite = (orgId: string, inviteId: string) =>
  request<{ ok: boolean; invite_url: string; expires_at: number }>(
    `/api/orgs/${orgId}/invites/${inviteId}/resend`,
    { method: "POST", admin: true },
  );

export const revokeOrgInvite = (orgId: string, inviteId: string) =>
  request<{ ok: boolean }>(`/api/orgs/${orgId}/invites/${inviteId}`, {
    method: "DELETE",
    admin: true,
  });

export const listOrgAuditLogs = (orgId: string, limit = 100) =>
  request<{ logs: AuditLogEntry[] }>(
    `/api/orgs/${orgId}/audit-logs?limit=${limit}`,
    { admin: true },
  );

export const createApp = (input: {
  slug: string;
  name: string;
  platform: string;
  description?: string | undefined;
}) =>
  request<App>(`/api/apps`, {
    method: "POST",
    admin: true,
    body: JSON.stringify(input),
  });

export const archiveApp = (appId: string, patch: { archived: boolean }) =>
  request<{ ok: boolean; archived: boolean }>(
    `/api/apps/${appId}/archive`,
    { method: "POST", admin: true, body: JSON.stringify(patch) },
  );

export const createChannel = (
  appId: string,
  input: {
    slug: string;
    name: string;
    bundle_id?: string | undefined;
    password?: string | undefined;
    git_url?: string | undefined;
    enabled_product_types?: string[] | undefined;
  },
) =>
  request<Channel>(`/api/apps/${appId}/channels`, {
    method: "POST",
    admin: true,
    body: JSON.stringify(input),
  });

export const listProductTypes = (appId: string) =>
  request<{ product_types: ProductType[] }>(
    `/api/apps/${appId}/product-types`,
    { admin: true },
  );

export const listReleaseTypes = (appId: string) =>
  request<{ release_types: ReleaseType[] }>(
    `/api/apps/${appId}/release-types`,
    { admin: true },
  );

export const updateChannel = (
  appId: string,
  channelId: string,
  patch: {
    name?: string;
    bundle_id?: string | null;
    password?: string | null;
    git_url?: string | null;
    enabled_product_types?: string[];
  },
) =>
  request<{ ok: boolean }>(`/api/apps/${appId}/channels/${channelId}`, {
    method: "PATCH",
    admin: true,
    body: JSON.stringify(patch),
  });

export const deleteChannel = (appId: string, channelId: string) =>
  request<{ ok: boolean }>(`/api/apps/${appId}/channels/${channelId}`, {
    method: "DELETE",
    admin: true,
  });

export const listChannels = (appId: string) =>
  request<{ channels: Channel[] }>(`/api/apps/${appId}/channels`, { admin: true });

export const listAuditLogs = (appId: string, filters?: { actorId?: string; actionPrefix?: string; since?: number }) => {
  const q = new URLSearchParams();
  if (filters?.actorId) q.set("actor_id", filters.actorId);
  if (filters?.actionPrefix) q.set("action_prefix", filters.actionPrefix);
  if (filters?.since != null) q.set("since", String(filters.since));
  const qs = q.toString();
  return request<{ logs: AuditLogEntry[] }>(
    `/api/apps/${appId}/audit-logs${qs ? `?${qs}` : ""}`,
    { admin: true },
  );
};

export const listUserAudit = (accountId: string, limit = 100) =>
  request<{ logs: AuditLogEntry[]; total: number }>(
    `/api/users/${accountId}/audit?limit=${limit}`,
    { admin: true },
  );

export const listAppMembers = (appId: string) =>
  request<{ members: AppMember[] }>(`/api/apps/${appId}/members`, { admin: true });

export const addAppMember = (
  appId: string,
  input: { account_id: string; app_role: AppMember["app_role"] },
) =>
  request<{ ok: boolean }>(`/api/apps/${appId}/members`, {
    method: "POST",
    admin: true,
    body: JSON.stringify(input),
  });

export const updateAppMember = (
  appId: string,
  accountId: string,
  appRole: AppMember["app_role"],
) =>
  request<{ ok: boolean }>(`/api/apps/${appId}/members/${accountId}`, {
    method: "PATCH",
    admin: true,
    body: JSON.stringify({ app_role: appRole }),
  });

export const removeAppMember = (appId: string, accountId: string) =>
  request<{ ok: boolean }>(`/api/apps/${appId}/members/${accountId}`, {
    method: "DELETE",
    admin: true,
  });

export const listAppServerGrants = (appId: string) =>
  request<{ server_grants: AppServerGrant[] }>(`/api/apps/${appId}/server-grants`, {
    admin: true,
  });

export const addAppServerGrant = (
  appId: string,
  input: {
    server_id?: string | null;
    server_slug?: string | null;
  },
) =>
  request<{ ok: boolean }>(`/api/apps/${appId}/server-grants`, {
    method: "POST",
    admin: true,
    body: JSON.stringify(input),
  });

export const removeAppServerGrant = (appId: string, serverId: string) =>
  request<{ ok: boolean }>(
    `/api/apps/${appId}/server-grants/${encodeURIComponent(serverId)}`,
    {
      method: "DELETE",
      admin: true,
    },
  );

// ---------- App Store Connect credentials (TestFlight) ----------

export interface AscCredentialsMeta {
  id: string;
  app_id: string;
  key_id: string;
  issuer_id: string;
  created_by_actor: string | null;
  created_at: number;
  updated_at: number;
}

export const getAscCredentials = (appId: string) =>
  request<{ asc_credentials: AscCredentialsMeta | null }>(
    `/api/apps/${appId}/asc-credentials`,
    { admin: true },
  );

export const setAscCredentials = (
  appId: string,
  input: { key_id: string; issuer_id: string; p8: string },
) =>
  request<{ asc_credentials: AscCredentialsMeta }>(
    `/api/apps/${appId}/asc-credentials`,
    { method: "PUT", admin: true, body: JSON.stringify(input) },
  );

export const deleteAscCredentials = (appId: string) =>
  request<{ ok: boolean }>(`/api/apps/${appId}/asc-credentials`, {
    method: "DELETE",
    admin: true,
  });

export const verifyAscCredentials = (appId: string, bundleId: string) =>
  request<{
    ok: boolean;
    key_id?: string;
    bundle_id?: string;
    asc_app_id?: string | null;
    detail?: string;
    error?: string;
    status?: number;
  }>(`/api/apps/${appId}/asc-credentials/verify`, {
    method: "POST",
    admin: true,
    body: JSON.stringify({ bundle_id: bundleId }),
  });

export interface BetaAppDescriptionLocalization {
  id: string;
  locale: string | null;
  description: string | null;
}

export const getTestflightBetaAppDescription = (appId: string) =>
  request<{
    bundle_id: string;
    asc_app_id: string;
    localizations: BetaAppDescriptionLocalization[];
  }>(`/api/apps/${appId}/testflight-beta-app-description`, { admin: true });

export const updateTestflightBetaAppDescription = (
  appId: string,
  descriptions: Record<string, string>,
) =>
  request<{
    ok: boolean;
    bundle_id: string;
    asc_app_id: string;
    updated_locales: string[];
    readback_exact: boolean;
    localizations: BetaAppDescriptionLocalization[];
  }>(`/api/apps/${appId}/testflight-beta-app-description`, {
    method: "PUT",
    admin: true,
    body: JSON.stringify({ descriptions }),
  });

// ---------- AppGallery Connect credentials (HarmonyOS) ----------

export interface AgcCredentialsMeta {
  id: string;
  app_id: string;
  credential_kind: "api_client" | "service_account";
  developer_id: string | null;
  project_id: string | null;
  client_id: string | null;
  key_id: string | null;
  sub_account: string | null;
  configuration_version: string | null;
  region: string | null;
  credential_fingerprint: string;
  created_by_actor: string | null;
  created_at: number;
  updated_at: number;
}
export const getAgcCredentials = (appId: string) =>
  request<{ agc_credentials: AgcCredentialsMeta | null }>(`/api/apps/${appId}/agc-credentials`, { admin: true });
export const setAgcCredentials = (appId: string, credential_json: string) =>
  request<{ agc_credentials: AgcCredentialsMeta }>(`/api/apps/${appId}/agc-credentials`, {
    method: "PUT", admin: true, body: JSON.stringify({ credential_json }),
  });
export const deleteAgcCredentials = (appId: string) =>
  request<{ ok: boolean }>(`/api/apps/${appId}/agc-credentials`, { method: "DELETE", admin: true });
export const verifyAgcCredentials = (appId: string) =>
  request<{ ok: boolean; credential_kind?: string; developer_id?: string; project_id?: string; client_id?: string; key_id?: string; sub_account?: string; region?: string | null; expires_in?: number; error?: string; status?: number }>(
    `/api/apps/${appId}/agc-credentials/verify`, { method: "POST", admin: true },
  );

// ---------- Google Play app binding (Android) ----------

export interface GooglePlayBindingMeta {
  credential_kind: "service_account" | "authorized_user";
  id: string;
  app_id: string;
  enabled: boolean;
  /** Null until the connection is configured (package + tracks). */
  package_name: string | null;
  internal_track: string | null;
  closed_track: string | null;
  production_track: string | null;
  service_account_email: string;
  service_account_project_id: string | null;
  private_key_id: string | null;
  credential_fingerprint: string;
  credential_key_version: string;
  verification_state: "verified" | "stale";
  verified_at: number | null;
  updated_at: number;
}

export const getGooglePlayBinding = (appId: string) =>
  request<{ google_play: GooglePlayBindingMeta | null; reports_grant?: GooglePlayReportsGrant | null; oauth_available: boolean }>(`/api/apps/${appId}/google-play-binding`, { admin: true });

/** The separate Google authorization used only to read Play Console statistics reports. */
export interface GooglePlayReportsGrant { account_email: string; updated_at: number }

export const deleteGooglePlayReportsGrant = (appId: string) =>
  request<{ ok: boolean }>(`/api/apps/${appId}/google-play-reports-grant`, { method: "DELETE", admin: true });

export const setGooglePlayBinding = (
  appId: string,
  input: {
    /** Omitted when configuring an existing OAuth connection — the saved
     *  credential is reused and validated instead. */
    service_account_json?: string;
    package_name: string;
    tracks: { internal: string; closed: string; production: string };
  },
) => request<{ google_play: GooglePlayBindingMeta }>(`/api/apps/${appId}/google-play-binding`, {
  method: "PUT",
  admin: true,
  body: JSON.stringify(input),
});

export const verifyGooglePlayBinding = (appId: string) =>
  request<{ ok: boolean }>(`/api/apps/${appId}/google-play-binding/verify`, { method: "POST", admin: true });

export const setGooglePlayBindingEnabled = (appId: string, enabled: boolean) =>
  request<{ ok: boolean; enabled: boolean }>(`/api/apps/${appId}/google-play-binding/${enabled ? "enable" : "disable"}`, {
    method: "POST",
    admin: true,
  });

export const deleteGooglePlayBinding = (appId: string) =>
  request<{ ok: boolean }>(`/api/apps/${appId}/google-play-binding`, { method: "DELETE", admin: true });

export interface AgcSubmission {
  id: string;
  app_id: string;
  build_id: string;
  provider: "appgallery";
  lane: "invitation_test";
  state: "uploading" | "processing" | "ready" | "testing_review" | "testing_scheduled" | "testing_active" | "rejected" | "stopped" | "failed";
  external_app_id: string | null;
  external_version_id: string | null;
  external_package_id: string | null;
  error_message: string | null;
  provider_state: Record<string, unknown>;
  created_at: number;
  updated_at: number;
}

export const getAgcBuildSubmission = (appId: string, buildId: string) =>
  request<{ submission: AgcSubmission | null }>(
    `/api/apps/${appId}/builds/${buildId}/agc-invitation-test`,
    { admin: true },
  );

export const startAgcInvitationTest = (appId: string, buildId: string, packageName: string) =>
  request<{ submission_id?: string; state?: string; submission?: AgcSubmission }>(
    `/api/apps/${appId}/builds/${buildId}/agc-invitation-test`,
    {
      method: "POST",
      admin: true,
      body: JSON.stringify({ package_name: packageName }),
    },
  );

export const getAgcSubmission = (appId: string, submissionId: string) =>
  request<{ submission: AgcSubmission; events: Array<{ state: string; detail_json: string; created_at: number }>; sync_error?: string }>(
    `/api/apps/${appId}/agc-submissions/${submissionId}`,
    { admin: true },
  );

export const submitAgcInvitationTest = (appId: string, submissionId: string) =>
  request<{ ok: boolean; submission_id: string; state: string }>(
    `/api/apps/${appId}/agc-submissions/${submissionId}/submit`,
    { method: "POST", admin: true },
  );

// ---------- TestFlight upload (Hands → Apple) ----------

/** Apple's build-upload state is an object, not a bare string. */
export interface AscUploadState {
  state: "AWAITING_UPLOAD" | "PROCESSING" | "FAILED" | "COMPLETE" | string;
  errors?: Array<{ code?: string; description?: string }>;
  warnings?: Array<{ code?: string; description?: string }>;
  infos?: Array<{ code?: string; description?: string }>;
}

export const uploadBuildToTestflight = (
  appId: string,
  buildId: string,
  bundleId?: string,
) =>
  request<{
    operation_id: string;
    ok: boolean;
    asc_app_id?: string;
    build_upload_id?: string;
    parts_uploaded?: number;
    state?: AscUploadState;
    error?: string;
    detail?: string | null;
  }>(`/api/apps/${appId}/builds/${buildId}/testflight-upload`, {
    method: "POST",
    admin: true,
    body: JSON.stringify(bundleId ? { bundle_id: bundleId } : {}),
  });

export const getTestflightUploadStatus = (appId: string, buildUploadId: string) =>
  request<{
    build_upload_id: string;
    state: AscUploadState | null;
    version: string | null;
    build_number: string | null;
    uploaded_at: string | null;
  }>(`/api/apps/${appId}/testflight-uploads/${buildUploadId}`, { admin: true });

export interface TestflightGroupState {
  id: string;
  name: string | null;
  is_internal: boolean | null;
  has_access_to_all_builds: boolean | null;
  public_link_enabled: boolean | null;
}

export interface TestflightPublishState {
  hands_build_id: string;
  bundle_id: string;
  asc_app_id: string;
  asc_build_id: string | null;
  version: string;
  build_number: string;
  processing_state?: string | null;
  build_audience_type?: string | null;
  expiration_date?: string | null;
  expired?: boolean | null;
  state: string;
  distribution: "internal" | "external" | null;
  assigned_groups?: TestflightGroupState[];
  localizations?: Array<{
    id: string;
    locale: string | null;
    whats_new: string | null;
  }>;
  beta_review?: {
    id: string;
    state: string | null;
    submitted_at: string | null;
  } | null;
  beta_detail?: {
    id: string;
    auto_notify_enabled: boolean | null;
    internal_build_state: string | null;
    external_build_state: string | null;
  } | null;
  notification?: string;
}

export const getTestflightPublishStatus = (
  appId: string,
  buildId: string,
  options: {
    distribution?: "internal" | "external";
    bundleId?: string;
  } = {},
) => {
  const query = new URLSearchParams();
  if (options.distribution) query.set("distribution", options.distribution);
  if (options.bundleId) query.set("bundle_id", options.bundleId);
  const queryString = query.toString();
  const suffix = queryString ? `?${queryString}` : "";
  return request<TestflightPublishState>(
    `/api/apps/${appId}/builds/${buildId}/testflight-publish${suffix}`,
    { admin: true },
  );
};

// ---------- App Store review status (read-only) ----------

export interface AppStoreVersionSummary {
  versionString: string | null;
  appStoreState: string | null;
  platform: string | null;
  createdDate: string | null;
}

export interface BetaReviewSummary {
  version: string | null;
  processingState: string | null;
  uploadedDate: string | null;
  betaReviewState: string | null;
}

/**
 * Read-only App Store / TestFlight review status for an iOS app. The worker
 * returns one of a few shapes; the optional fields distinguish them:
 *  - { applicable: false }                          → non-iOS, hide the panel
 *  - { configured: false }                          → no ASC credentials
 *  - { configured: true, bundle_id: null, error }   → no iOS bundle id
 *  - { configured: true, error }                    → Apple/ASC call failed
 *  - { configured: true, applicable: true, … }      → data present
 */
export interface AppStoreReview {
  applicable?: boolean;
  configured?: boolean;
  platform?: string;
  bundle_id?: string | null;
  asc_app_id?: string;
  app_store_versions?: AppStoreVersionSummary[];
  testflight_builds?: BetaReviewSummary[];
  error?: string;
}

export const getAppStoreReview = (appId: string) =>
  request<AppStoreReview>(`/api/apps/${appId}/appstore-review`, {
    admin: true,
  });

export const listAppDeployTokens = (appId: string) =>
  request<{ deploy_tokens: AppDeployToken[] }>(
    `/api/apps/${appId}/deploy-tokens`,
    { admin: true },
  );

export const getAppPermissionModel = () =>
  request<AppPermissionModel>("/api/app-permissions", { admin: true });

export const createAppDeployToken = (
  appId: string,
  input: {
    name: string;
    app_role?: Exclude<AppDeployToken["app_role"], null>;
    scopes?: AppPermission[];
    reporter_integration_id?: string;
    expires_at?: number | null;
  },
) =>
  request<{ token: string; deploy_token: AppDeployToken }>(
    `/api/apps/${appId}/deploy-tokens`,
    {
      method: "POST",
      admin: true,
      body: JSON.stringify(input),
    },
  );

export const revokeAppDeployToken = (appId: string, tokenId: string) =>
  request<{ ok: boolean; id: string; revoked_at: number }>(
    `/api/apps/${appId}/deploy-tokens/${encodeURIComponent(tokenId)}`,
    {
      method: "DELETE",
      admin: true,
    },
  );

export interface TrustedPublisher {
  id: string;
  app_id: string;
  provider: "github";
  repository: string;
  repository_id: string | null;
  repository_owner_id: string | null;
  workflow_path: string;
  ref_patterns: string[];
  environment: string | null;
  app_role: "publisher" | "viewer";
  created_by_actor: string;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
}

export const listTrustedPublishers = (appId: string) =>
  request<{ trusted_publishers: TrustedPublisher[] }>(
    `/api/apps/${appId}/trusted-publishers`,
    { admin: true },
  );

export const createTrustedPublisher = (
  appId: string,
  input: { repository: string; workflow_path: string; ref_patterns: string[]; environment?: string },
) =>
  request<{ trusted_publisher: TrustedPublisher }>(
    `/api/apps/${appId}/trusted-publishers`,
    { method: "POST", admin: true, body: JSON.stringify(input) },
  );

export const revokeTrustedPublisher = (appId: string, publisherId: string) =>
  request<{ revoked: boolean }>(
    `/api/apps/${appId}/trusted-publishers/${encodeURIComponent(publisherId)}`,
    { method: "DELETE", admin: true },
  );

export const listReporterIntegrations = (appId: string, includeArchived = false) =>
  request<{ reporter_integrations: ReporterIntegration[] }>(
    `/api/apps/${appId}/reporter-integrations${includeArchived ? "?include_archived=1" : ""}`,
    { admin: true },
  );

export const createReporterIntegration = (appId: string, name: string) =>
  request<ReporterIntegration>(`/api/apps/${appId}/reporter-integrations`, {
    method: "POST",
    admin: true,
    body: JSON.stringify({ name }),
  });

export const updateReporterIntegration = (
  appId: string,
  integrationId: string,
  archived: boolean,
) => request<{ id: string; archived: boolean; changed: boolean }>(
  `/api/apps/${appId}/reporter-integrations/${encodeURIComponent(integrationId)}`,
  { method: "PATCH", admin: true, body: JSON.stringify({ archived }) },
);

export const getInvite = (token: string) =>
  request<Invite>(`/api/invites/${token}`);

export const acceptInvite = (token: string) =>
  request<{ ok: boolean; org_id: string; app_id: string | null }>(
    `/api/invites/${token}/accept`,
    { method: "POST", admin: true },
  );

// ---------- Operations (SSE + log) ----------

export const listOperations = (appId: string, limit = 50) =>
  request<{ operations: Operation[] }>(
    `/api/apps/${appId}/operations?limit=${limit}`,
    { admin: true },
  );

export const retryOperation = (appId: string, opId: string) =>
  request<Operation>(`/api/apps/${appId}/operations/${opId}/retry`, {
    method: "POST",
    admin: true,
  });

/**
 * Open a bearer-authenticated SSE subscription for operation updates.
 */
export function streamOperations(
  appId: string,
  onOp: (op: Operation) => void,
  onError?: (e: unknown) => void,
): { close: () => void } {
  const url = `${API_BASE}/api/apps/${appId}/operations/stream`;
  const controller = new AbortController();
  void (async () => {
    try {
      const headers = new Headers({ accept: "text/event-stream" });
      addAuthHeader(headers);
      const response = await fetch(url, { headers, signal: controller.signal });
      if (!response.ok || !response.body) throw new Error(`operation stream ${response.status}`);
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const events = buffer.split("\n\n");
        buffer = events.pop() ?? "";
        for (const event of events) {
          const eventName = event.split("\n").find((line) => line.startsWith("event:"))?.slice(6).trim();
          const data = event.split("\n").filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trimStart()).join("\n");
          if (eventName === "op" && data) onOp(JSON.parse(data) as Operation);
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) onError?.(error);
    }
  })();
  return { close: () => controller.abort() };
}

// Multipart upload to the Worker, which stores in R2 and returns file_hash + r2_key.
export const uploadApk = async (
  appId: string,
  file: File,
): Promise<{ file_hash: string; r2_key: string; size_bytes: number; original_filename: string }> => {
  const fd = new FormData();
  fd.append("apk", file);
  const headers = new Headers();
  addAuthHeader(headers);
  const res = await fetch(`${API_BASE}/api/apps/${appId}/upload`, {
    method: "POST",
    headers,
    body: fd,
  });
  if (!res.ok) {
    throw new ApiError(res.status, await readErrorBody(res), `upload failed ${res.status}`);
  }
  return res.json();
};

async function readErrorBody(res: Response): Promise<unknown> {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return text;
  }
}

// ---------- Phase 2: builds + releases + build_assets ----------

export const listBuilds = (appId: string) =>
  request<{ builds: Build[] }>(`/api/apps/${appId}/builds`, { admin: true });

export const getBuild = (appId: string, buildId: string) =>
  request<{ build: Build }>(`/api/apps/${appId}/builds/${buildId}`, { admin: true });

export const createBuild = (
  appId: string,
  input: {
    channel_id?: string | undefined;
    channel_slug?: string | undefined;
    product_type: string;
    release_type?: string | undefined;
    version_name: string;
    version_code: number;
    changelog?: string | undefined;
    source?: string | undefined;
    status?: string | undefined;
    build_metadata_json?: unknown;
    parsed_metadata_json?: unknown;
    provenance_json?: unknown;
    should_force_update?: boolean | undefined;
    availability_at?: number | undefined;
  },
) =>
  request<Build>(`/api/apps/${appId}/builds`, {
    method: "POST",
    admin: true,
    body: JSON.stringify(input),
  });

export const updateBuild = (
  appId: string,
  buildId: string,
  patch: {
    changelog?: string | undefined;
    should_force_update?: boolean | undefined;
    availability_at?: number | undefined;
    provenance_json?: unknown;
    status?: string | undefined;
  },
) =>
  request<{ ok: boolean }>(`/api/apps/${appId}/builds/${buildId}`, {
    method: "PATCH",
    admin: true,
    body: JSON.stringify(patch),
  });

export const deleteBuild = (appId: string, buildId: string) =>
  request<{ ok: boolean }>(`/api/apps/${appId}/builds/${buildId}`, {
    method: "DELETE",
    admin: true,
  });

export const listBuildAssets = (appId: string, buildId: string) =>
  request<{ assets: BuildAsset[] }>(
    `/api/apps/${appId}/builds/${buildId}/assets`,
    { admin: true },
  );

// ---------- Build content inventory ----------

export interface InventoryCategory { key: string; label: string; bytes: number; compressed_bytes: number; files: number }
export interface InventoryFile { path: string; bytes: number; compressed_bytes: number; category: string }
export interface InventoryLibrary {
  name: string;
  kind: "dex-package" | "native" | "framework" | "extension" | string;
  bytes: number;
  compressed_bytes?: number;
  version?: string | null;
  sdk?: string | null;
  classes?: number;
  methods?: number;
  estimated?: boolean;
  abis?: string[];
  bundle_id?: string | null;
}
export interface InventorySdk { name: string; bytes: number; compressed_bytes: number; kinds: string[] }
export interface BuildInventory {
  schema: 1;
  platform: "android" | "ios";
  generator?: string;
  total_bytes: number;
  uncompressed_bytes: number;
  file_count: number;
  app: Record<string, string | number | null>;
  categories: InventoryCategory[];
  largest_files: InventoryFile[];
  components: Record<string, string[]>;
  libraries: InventoryLibrary[];
  sdks: InventorySdk[];
  /** `obfuscated`: the dex class names look R8-minified (judged before any mapping). */
  dex?: { files: number; classes: number; methods: number; size_estimate: string; obfuscated?: boolean };
  /** Android: present when the build's R8 mapping restored class names. */
  mapping?: { used: true; classes_mapped: number; classes_unmapped: number };
  notes: string[];
  truncated: boolean;
}
export interface InventoryBuildRef { build_id: string; version_name: string; version_code: number; product_type: string; computed_at?: number }
export interface BuildInventoryResponse {
  build: InventoryBuildRef;
  computed_at: number;
  source_asset_id: string | null;
  source_file_hash: string | null;
  inventory: BuildInventory;
}
export interface InventoryLibraryChange {
  name: string; kind: string; sdk: string | null; before: number; after: number; delta: number; compressed_delta: number;
  version_before: string | null; version_after: string | null;
}
export interface InventoryFileDelta { path: string; category: string; before: number; after: number; delta: number }
export interface InventoryDiff {
  schema: 1;
  platform: "android" | "ios";
  total: { before: number; after: number; delta: number; uncompressed_before: number; uncompressed_after: number; uncompressed_delta: number };
  categories: Array<{ key: string; label: string; before: number; after: number; delta: number; compressed_before: number; compressed_after: number; compressed_delta: number }>;
  components: Record<string, { added: string[]; removed: string[] }>;
  libraries: { added: InventoryLibrary[]; removed: InventoryLibrary[]; changed: InventoryLibraryChange[] };
  sdks: { added: InventorySdk[]; removed: InventorySdk[]; changed: Array<{ name: string; before: number; after: number; delta: number }> };
  files: { grown: InventoryFileDelta[]; shrunk: InventoryFileDelta[]; added: InventoryFileDelta[]; removed: InventoryFileDelta[] };
  notes: string[];
}
export interface BuildInventoryDiffResponse { base: InventoryBuildRef; head: InventoryBuildRef; diff: InventoryDiff }

export const getBuildInventory = (appId: string, buildId: string) =>
  request<BuildInventoryResponse>(`/api/apps/${appId}/builds/${buildId}/inventory`, { admin: true });

export const refreshBuildInventory = (appId: string, buildId: string) =>
  request<BuildInventoryResponse>(`/api/apps/${appId}/builds/${buildId}/inventory`, { method: "POST", admin: true });

export const getBuildInventoryDiff = (appId: string, buildId: string, against = "previous") =>
  request<BuildInventoryDiffResponse>(
    `/api/apps/${appId}/builds/${buildId}/inventory/diff?against=${encodeURIComponent(against)}`,
    { admin: true },
  );

export const createBuildAsset = (
  appId: string,
  buildId: string,
  input: {
    platform: string;
    arch?: string | null | undefined;
    variant?: string | null | undefined;
    filetype: string;
    r2_key: string;
    file_hash: string;
    size_bytes: number;
    signature?: string | null | undefined;
    metadata_json?: unknown;
  },
) =>
  request<BuildAsset>(`/api/apps/${appId}/builds/${buildId}/assets`, {
    method: "POST",
    admin: true,
    body: JSON.stringify(input),
  });

export const deleteBuildAsset = (
  appId: string,
  buildId: string,
  assetId: string,
) =>
  request<{ ok: boolean }>(
    `/api/apps/${appId}/builds/${buildId}/assets/${assetId}`,
    { method: "DELETE", admin: true },
  );

export const buildAssetDownloadUrl = (
  appId: string,
  buildId: string,
  assetId: string,
) =>
  `${API_BASE}/api/apps/${encodeURIComponent(appId)}/builds/${encodeURIComponent(buildId)}/assets/${encodeURIComponent(assetId)}/download`;

/**
 * Fetch a browser-navigable signed download URL for a build asset. The raw
 * /download endpoint is Bearer-gated, so a direct <a href> would 401 in the
 * browser; this authenticated call returns a short-lived signed URL the browser
 * can open directly.
 */
export const getBuildAssetDownloadUrl = (
  appId: string,
  buildId: string,
  assetId: string,
) =>
  request<{ download_url: string }>(
    `/api/apps/${appId}/builds/${buildId}/assets/${assetId}/download?presign=1`,
    { admin: true },
  );

export const listReleases = (appId: string) =>
  request<{ releases: Release[] }>(`/api/apps/${appId}/releases`, { admin: true });

export const listDeviceGroups = (appId: string) =>
  request<{ groups: DeviceGroup[] }>(`/api/apps/${appId}/device-groups`, { admin: true });

export const createDeviceGroup = (appId: string, input: { name: string; description?: string }) =>
  request<DeviceGroup>(`/api/apps/${appId}/device-groups`, {
    method: "POST",
    admin: true,
    body: JSON.stringify(input),
  });

export const updateDeviceGroup = (
  appId: string,
  groupId: string,
  input: { name?: string; description?: string | null },
) => request<DeviceGroup>(`/api/apps/${appId}/device-groups/${groupId}`, {
  method: "PATCH",
  admin: true,
  body: JSON.stringify(input),
});

export const deleteDeviceGroup = (appId: string, groupId: string) =>
  request<{ ok: boolean; id: string }>(`/api/apps/${appId}/device-groups/${groupId}`, {
    method: "DELETE",
    admin: true,
  });

export const addDeviceGroupMember = (
  appId: string,
  groupId: string,
  input: { device_id: string; label?: string },
) => request<DeviceGroupMember>(`/api/apps/${appId}/device-groups/${groupId}/members`, {
  method: "POST",
  admin: true,
  body: JSON.stringify(input),
});

export const removeDeviceGroupMember = (appId: string, groupId: string, deviceId: string) =>
  request<{ ok: boolean }>(
    `/api/apps/${appId}/device-groups/${groupId}/members/${encodeURIComponent(deviceId)}`,
    { method: "DELETE", admin: true },
  );

export interface ReleaseCheck {
  id: string;
  source: string;
  run_id: string | null;
  run_url: string | null;
  verdict: "passed" | "failed" | "warning" | "skipped";
  cases_total: number | null;
  cases_passed: number | null;
  summary: string | null;
  reviewer: string | null;
  reviewed_at: number | null;
  sequence: number | null;
  decision_id: string | null;
  created_at: number;
  updated_at: number;
}

export const getRelease = (appId: string, releaseId: string) =>
  request<{
    release: Release;
    build: Build;
    assets: BuildAsset[];
    scopes: ReleaseScope[];
    checks: ReleaseCheck[];
  }>(
    `/api/apps/${appId}/releases/${releaseId}`,
    { admin: true },
  );

export const createRelease = (
  appId: string,
  input: {
    build_id: string;
    channel_id?: string | undefined;
    channel_slug?: string | undefined;
    product_type?: string | undefined;
    release_type?: string | undefined;
    status?: "draft" | "active" | undefined;
    changelog?: string | undefined;
    should_force_update?: boolean | undefined;
    rollout_cohort_count?: number | undefined;
    rollout_target_cohorts_json?: unknown;
    availability_at?: number | undefined;
    provenance_json?: unknown;
    scopes?: { scope_type: string; scope_value: string }[];
  },
) =>
  request<Release>(`/api/apps/${appId}/releases`, {
    method: "POST",
    admin: true,
    body: JSON.stringify(input),
  });

export const updateRelease = (
  appId: string,
  releaseId: string,
  input: {
    changelog?: string | null | undefined;
    should_force_update?: boolean | undefined;
    rollout_cohort_count?: number | null | undefined;
    rollout_target_cohorts_json?: unknown;
    availability_at?: number | null | undefined;
    provenance_json?: unknown;
    scopes?: { scope_type: string; scope_value: string }[];
    expected_revision: number;
  },
) =>
  request<Release>(`/api/apps/${appId}/releases/${releaseId}`, {
    method: "PATCH",
    admin: true,
    body: JSON.stringify(input),
  });

export const publishRelease = (
  appId: string,
  releaseId: string,
  expectedScopes: { scope_type: string; scope_value: string }[],
  expectedRevision: number,
) =>
  request<Release>(`/api/apps/${appId}/releases/${releaseId}/publish`, {
    method: "POST",
    admin: true,
    body: JSON.stringify({
      expected_scopes: expectedScopes,
      expected_revision: expectedRevision,
    }),
  });

export const deleteRelease = (appId: string, releaseId: string, expectedRevision: number) =>
  request<{ ok: boolean; id: string; status: "cancelled"; revision: number }>(
    `/api/apps/${appId}/releases/${releaseId}?expected_revision=${expectedRevision}`,
    { method: "DELETE", admin: true },
  );

export const rollbackRelease = (
  appId: string,
  releaseId: string,
  input?: {
    build_id?: string | undefined;
    scopes?: { scope_type: string; scope_value: string }[];
    expected_revision: number;
  },
) =>
  request<Release & { restored_to_draft: boolean; reactivated: boolean }>(`/api/apps/${appId}/releases/${releaseId}/rollback`, {
    method: "POST",
    admin: true,
    body: JSON.stringify(input ?? {}),
  });

export const bumpRollout = (
  appId: string,
  releaseId: string,
  input: { to?: number; by?: number; expected_revision: number },
) =>
  request<{ ok: boolean; rollout_cohort_count: number | null; revision: number }>(
    `/api/apps/${appId}/releases/${releaseId}/bump-rollout`,
    { method: "POST", admin: true, body: JSON.stringify(input) },
  );

export const forceUpdate = (
  appId: string,
  releaseId: string,
  input?: { enabled?: boolean; expected_revision: number },
) =>
  request<{ ok: boolean; should_force_update: number; revision: number }>(
    `/api/apps/${appId}/releases/${releaseId}/force-update`,
    { method: "POST", admin: true, body: JSON.stringify(input ?? {}) },
  );

// =============================================================================
// Webhooks (P2.5.8)
// =============================================================================

export type WebhookEventType =
  | "testflight:upload_processing"
  | "testflight:internal_distribution_ready"
  | "testflight:crash_submission_created"
  | "app_store:version_state_changed"
  | "testflight:external_state_changed"
  | "app_store:build_upload_state_changed"
  | "feedback:new"
  | "feedback:comment_created"
  | "feedback:status_changed"
  | "crash:new_group"
  | "crash:new_in_version"
  | "crash:spike"
  | "error:new_group"
  | "error:spike"
  | "appgallery:invitation_state_changed"
  | "appgallery:package_state_changed"
  | "google_play:submission_succeeded"
  | "google_play:submission_failed"
  | "google_play:release_state_changed"
  | "google_play:access_failed"
  | "google_play:access_restored"
  | "release:new"
  | "release:draft_created"
  | "release:superseded"
  | "release:rolled_back"
  | "release:channel_emptied"
  | "release:cancelled"
  | "release:published"
  | "build:succeeded"
  | "build:failed";

export const WEBHOOK_EVENT_TYPES: WebhookEventType[] = [
  "testflight:upload_processing",
  "testflight:internal_distribution_ready",
  "testflight:crash_submission_created",
  "app_store:version_state_changed",
  "testflight:external_state_changed",
  "app_store:build_upload_state_changed",
  "feedback:new",
  "feedback:comment_created",
  "feedback:status_changed",
  "crash:new_group",
  "crash:new_in_version",
  "crash:spike",
  "error:new_group",
  "error:spike",
  "appgallery:invitation_state_changed",
  "appgallery:package_state_changed",
  "google_play:submission_succeeded",
  "google_play:submission_failed",
  "google_play:release_state_changed",
  "google_play:access_failed",
  "google_play:access_restored",
  "release:new",
  "release:draft_created",
  "release:superseded",
  "release:rolled_back",
  "release:channel_emptied",
  "release:cancelled",
  "release:published",
  "build:succeeded",
  "build:failed",
];

export interface Webhook {
  id: string;
  org_id: string;
  app_id: string | null;
  url: string;
  secret_set: boolean;
  events_json: string;
  enabled: number;
  created_at: number;
  updated_at: number;
  archived_at: number | null;
}

export interface WebhookDelivery {
  id: string;
  webhook_id: string;
  event_type: string;
  status: "pending" | "succeeded" | "failed";
  attempts: number;
  max_attempts: number;
  last_attempt_at: number | null;
  next_attempt_at: number | null;
  last_response_status: number | null;
  last_response_body: string | null;
  last_error: string | null;
  created_at: number;
  completed_at: number | null;
}

export interface SigningIdentity {
  id: string;
  org_id: string;
  kind: "android_keystore" | "apple_developer_id" | "apple_ios_distribution";
  name: string;
  origin: "generated" | "uploaded";
  metadata: {
    subject?: string;
    sha256_fingerprint?: string;
    not_after?: string;
    key_alias?: string;
    team_id?: string;
    notary_key_id?: string | null;
    asc_key_id?: string | null;
    api_key_from_app?: string | null;
    provisioning_profile_count?: number;
    apple_certificate_id?: string;
  };
  backup_exported_at: number | null;
  created_by_actor: string;
  created_at: number;
  revoked_at: number | null;
  apps: Array<{ app_id: string; slug: string }>;
}

export const listSigningIdentities = (orgId: string) =>
  request<{ signing_identities: SigningIdentity[] }>(`/api/orgs/${orgId}/signing-identities`, { admin: true });

export interface SigningApiKeySource {
  app_id: string;
  slug: string;
  name: string;
  key_id: string;
  issuer_id: string;
  updated_at: number;
}

/** Apps of the org that already hold an App Store Connect API key (ids only). */
export const listSigningApiKeySources = (orgId: string) =>
  request<{ api_keys: SigningApiKeySource[] }>(`/api/orgs/${orgId}/signing-identities/api-keys`, { admin: true });

export const uploadSigningIdentity = (orgId: string, input: Record<string, unknown>) =>
  request<{ signing_identity: SigningIdentity }>(`/api/orgs/${orgId}/signing-identities`, {
    method: "POST", admin: true, body: JSON.stringify(input),
  });

export const generateAndroidSigningIdentity = (orgId: string, input: { name: string; common_name?: string; organization?: string }) =>
  request<{ signing_identity: SigningIdentity }>(`/api/orgs/${orgId}/signing-identities/generate-android`, {
    method: "POST", admin: true, body: JSON.stringify(input),
  });

/** iOS: Hands makes the key and App Store Connect issues the certificate (Admin API key). */
export const generateAppleIosSigningIdentity = (orgId: string, input: { name: string; asc: Record<string, unknown> }) =>
  request<{ signing_identity: SigningIdentity }>(`/api/orgs/${orgId}/signing-identities/generate-apple-ios`, {
    method: "POST", admin: true, body: JSON.stringify(input),
  });

/** A key made in Hands waiting for the certificate Apple issues for its request. */
export interface SigningCertificateRequest {
  id: string;
  kind: "apple_developer_id" | "apple_ios_distribution";
  name: string;
  csr_pem: string;
  metadata: SigningIdentity["metadata"];
  identity_id: string | null;
  created_by_actor: string;
  created_at: number;
  completed_at: number | null;
  cancelled_at: number | null;
}

export const listSigningCertificateRequests = (orgId: string) =>
  request<{ certificate_requests: SigningCertificateRequest[] }>(`/api/orgs/${orgId}/signing-certificate-requests`, { admin: true });

export const createSigningCertificateRequest = (orgId: string, input: Record<string, unknown>) =>
  request<{ certificate_request: SigningCertificateRequest }>(`/api/orgs/${orgId}/signing-certificate-requests`, {
    method: "POST", admin: true, body: JSON.stringify(input),
  });

export const completeSigningCertificateRequest = (orgId: string, requestId: string, certificateB64: string) =>
  request<{ signing_identity: SigningIdentity }>(`/api/orgs/${orgId}/signing-certificate-requests/${encodeURIComponent(requestId)}/complete`, {
    method: "POST", admin: true, body: JSON.stringify({ certificate_b64: certificateB64 }),
  });

export const cancelSigningCertificateRequest = (orgId: string, requestId: string) =>
  request<{ cancelled: boolean }>(`/api/orgs/${orgId}/signing-certificate-requests/${encodeURIComponent(requestId)}`, { method: "DELETE", admin: true });

export const exportSigningIdentityBackup = (orgId: string, identityId: string) =>
  request<{ keystore_b64: string; store_password: string; key_alias: string; key_password: string }>(
    `/api/orgs/${orgId}/signing-identities/${encodeURIComponent(identityId)}/backup`, { method: "POST", admin: true },
  );

export const revokeSigningIdentity = (orgId: string, identityId: string) =>
  request<{ revoked: boolean }>(`/api/orgs/${orgId}/signing-identities/${encodeURIComponent(identityId)}`, { method: "DELETE", admin: true });

export const grantSigningIdentity = (orgId: string, identityId: string, appId: string) =>
  request<{ signing_identity: SigningIdentity }>(
    `/api/orgs/${orgId}/signing-identities/${encodeURIComponent(identityId)}/apps/${encodeURIComponent(appId)}`,
    { method: "PUT", admin: true },
  );

export const ungrantSigningIdentity = (orgId: string, identityId: string, appId: string) =>
  request<{ signing_identity: SigningIdentity }>(
    `/api/orgs/${orgId}/signing-identities/${encodeURIComponent(identityId)}/apps/${encodeURIComponent(appId)}`,
    { method: "DELETE", admin: true },
  );

export type AppleCapabilityNeed = { capability: string; entitlements: string[] };
export type AppleManualStep = { capability: string; entitlement: string; values: string[]; step: string };
export interface AppleAppIdPlan {
  bundle_id: string;
  app_id_resource_id: string | null;
  create_app_id: boolean;
  enable: AppleCapabilityNeed[];
  already_enabled: string[];
  manual: AppleManualStep[];
  unknown_entitlements: string[];
}
export interface AppleAppIdResult {
  bundle_id: string;
  app_id_resource_id: string;
  created_app_id: boolean;
  enabled: string[];
  profiles_removed: string[];
  manual: AppleManualStep[];
  unknown_entitlements: string[];
}

/** Check (apply false) or register (apply true) an app's App ID with Apple, turning on the capabilities its entitlements need. */
export const registerAppleAppId = (
  appId: string,
  input: { bundle_id: string; identity_id: string; entitlements_b64?: string | undefined; apply: boolean },
) =>
  request<{ plan: AppleAppIdPlan; applied: AppleAppIdResult | null }>(`/api/apps/${encodeURIComponent(appId)}/signing/apple-app-id`, {
    method: "POST",
    body: JSON.stringify(input),
    admin: true,
  });

export const listOrgWebhooks = (orgId: string) =>
  request<{ webhooks: Webhook[] }>(`/api/orgs/${orgId}/webhooks`, { admin: true });

export const createOrgWebhook = (
  orgId: string,
  input: { url: string; secret: string; events: WebhookEventType[]; app_id?: string | null },
) =>
  request<Webhook>(`/api/orgs/${orgId}/webhooks`, {
    method: "POST",
    admin: true,
    body: JSON.stringify(input),
  });

export const updateOrgWebhook = (
  orgId: string,
  webhookId: string,
  input: { url?: string; events?: WebhookEventType[]; enabled?: boolean },
) =>
  request<{ ok: true }>(`/api/orgs/${orgId}/webhooks/${webhookId}`, {
    method: "PATCH",
    admin: true,
    body: JSON.stringify(input),
  });

export const deleteOrgWebhook = (orgId: string, webhookId: string) =>
  request<{ ok: true }>(`/api/orgs/${orgId}/webhooks/${webhookId}`, {
    method: "DELETE",
    admin: true,
  });

/** Replace the secret with one Hands generates; it is returned only here. */
export const rotateOrgWebhookSecret = (orgId: string, webhookId: string) =>
  request<{ id: string; secret: string }>(`/api/orgs/${orgId}/webhooks/${webhookId}/rotate-secret`, {
    method: "POST", admin: true,
  });

/** Send one signed `ping` now (also to a paused webhook) and return how it went. */
export const testOrgWebhook = (orgId: string, webhookId: string) =>
  request<{ delivery: WebhookDelivery }>(`/api/orgs/${orgId}/webhooks/${webhookId}/test`, {
    method: "POST", admin: true,
  });

export const listWebhookDeliveries = (orgId: string, webhookId: string) =>
  request<{ deliveries: WebhookDelivery[] }>(
    `/api/orgs/${orgId}/webhooks/${webhookId}/deliveries`,
    { admin: true },
  );

// Hands-managed Raft App Bot notifications.

export interface RaftNotificationBot {
  connected: boolean;
  state: string;
  installation_id: string | null;
  agent_id: string | null;
  handle: string | null;
  updated_at: number | null;
}

export interface RaftNotificationSubscription {
  id: string;
  app_id: string;
  server_id: string;
  channel_target: string;
  events: WebhookEventType[];
  enabled: boolean;
  card_updates: boolean;
  created_at: number;
  updated_at: number;
}

export interface RaftNotificationConfig {
  bot: RaftNotificationBot;
  events: WebhookEventType[];
  subscriptions: RaftNotificationSubscription[];
}

export const getRaftNotificationConfig = (appId: string) =>
  request<RaftNotificationConfig>(`/api/apps/${appId}/raft-notifications`, { admin: true });

export const connectRaftBot = (appId: string, rotate = false) =>
  request<{ bot: RaftNotificationBot }>(`/api/apps/${appId}/raft-notifications/connect`, {
    method: "POST",
    admin: true,
    body: JSON.stringify({ rotate }),
  });

export const createRaftNotification = (
  appId: string,
  input: { channel_target: string; events: WebhookEventType[] },
) =>
  request<{ subscription: RaftNotificationSubscription }>(`/api/apps/${appId}/raft-notifications`, {
    method: "POST",
    admin: true,
    body: JSON.stringify(input),
  });

export const updateRaftNotification = (
  appId: string,
  subscriptionId: string,
  input: { events?: WebhookEventType[]; enabled?: boolean; card_updates?: boolean },
) =>
  request<{ ok: true }>(`/api/apps/${appId}/raft-notifications/${encodeURIComponent(subscriptionId)}`, {
    method: "PATCH",
    admin: true,
    body: JSON.stringify(input),
  });

export const deleteRaftNotification = (appId: string, subscriptionId: string) =>
  request<{ ok: true }>(`/api/apps/${appId}/raft-notifications/${encodeURIComponent(subscriptionId)}`, {
    method: "DELETE",
    admin: true,
  });

export const testRaftNotification = (appId: string, subscriptionId: string) =>
  request<{ ok: true; message_id: string }>(
    `/api/apps/${appId}/raft-notifications/${encodeURIComponent(subscriptionId)}/test`,
    { method: "POST", admin: true },
  );

export interface RaftNotificationFailure {
  id: string;
  event_type: WebhookEventType;
  created_at: number;
  last_attempt_at: number | null;
  last_response_status: number | null;
}

export const listRaftNotificationFailures = (appId: string, subscriptionId: string) =>
  request<{ failures: RaftNotificationFailure[] }>(
    `/api/apps/${appId}/raft-notifications/${encodeURIComponent(subscriptionId)}/failures`,
    { admin: true },
  );

export const retryRaftNotificationFailure = (appId: string, subscriptionId: string, deliveryId: string) =>
  request<{ ok: true; delivery_id: string }>(
    `/api/apps/${appId}/raft-notifications/${encodeURIComponent(subscriptionId)}/failures/${encodeURIComponent(deliveryId)}/retry`,
    { method: "POST", admin: true },
  );

// ---- Release shares (P1: share management tab) ----

export interface AppShare {
  id: string;
  release_id: string;
  channel_id: string;
  // Copyable URL; null for legacy shares created before tokens were stored.
  share_url: string | null;
  created_by: string;
  created_at: number;
  expires_at: number | null;
  revoked_at: number | null;
  has_password: number; // 0 | 1 from SQLite
  release_status: string;
  channel_slug: string;
  version_name: string;
  version_code: number;
  view_count: number;
  unique_view_count: number;
  download_count: number;
  unique_download_count: number;
}

export const listAppShares = (appId: string) =>
  request<{ shares: AppShare[] }>(`/api/apps/${appId}/shares`, { admin: true });

export const createReleaseShare = (
  appId: string,
  releaseId: string,
  body: { ttl_seconds?: number; expires_at?: number; password?: string },
) =>
  request<{ id: string; share_url: string; expires_at: number | null; has_password: boolean }>(
    `/api/apps/${appId}/releases/${releaseId}/shares`,
    { method: "POST", body: JSON.stringify(body), admin: true },
  );

export const renewReleaseShare = (
  appId: string,
  releaseId: string,
  shareId: string,
  body: { ttl_seconds?: number; expires_at?: number | null; password?: string | null },
) =>
  request<{ id: string; expires_at: number | null }>(
    `/api/apps/${appId}/releases/${releaseId}/shares/${shareId}`,
    { method: "PATCH", body: JSON.stringify(body), admin: true },
  );

export const revokeReleaseShare = (appId: string, releaseId: string, shareId: string) =>
  request<{ id: string }>(
    `/api/apps/${appId}/releases/${releaseId}/shares/${shareId}`,
    { method: "DELETE", admin: true },
  );

export const rebindReleaseShare = (
  appId: string,
  shareId: string,
  body: { expected_release_id: string; target_release_id: string },
) =>
  request<{
    id: string;
    previous_release_id: string;
    release_id: string;
    target: { status: string; version_name: string; version_code: number; file_hash: string | null; size_bytes: number | null };
  }>(`/api/apps/${appId}/shares/${shareId}/rebind`, {
    method: "POST",
    body: JSON.stringify(body),
    admin: true,
  });

// ---- Feedback tickets (task #66) ----

export type FeedbackBuildOrigin = "configured" | "external" | "unknown" | null;
export type FeedbackBuildScope = "standard" | "external" | "all";

export const getFeedbackBuildFilter = (appId: string) =>
  request<{ default_enabled: number }>(`/api/apps/${appId}/feature-flags/feedback_build_origin_filter`, { admin: true });

export const setFeedbackBuildFilter = (appId: string, enabled: boolean) =>
  request<{ ok: boolean }>(`/api/apps/${appId}/feature-flags/feedback_build_origin_filter`, {
    method: "PUT", admin: true, body: JSON.stringify({ default_enabled: enabled }),
  });

export interface FeedbackTicket {
  id: string;
  kind: "feedback" | "bug" | "crash" | "error";
  status: "open" | "in_progress" | "resolved" | "closed";
  closure_reason:
    | "completed"
    | "no_longer_needed"
    | "not_planned"
    | "cannot_reproduce"
    | "duplicate"
    | null;
  duplicate_of_ticket_id: string | null;
  assignee: string | null;
  message: string;
  contact: string | null;
  version_name: string | null;
  version_code: number | null;
  channel: string | null;
  device_id: string | null;
  device_model: string | null;
  os_version: string | null;
  created_at: number;
  updated_at: number;
  attachment_count: number;
  comment_count: number;
  /** Client-reported bundle classification, or null when separation is disabled. */
  build_origin?: FeedbackBuildOrigin;
  /** Crash flavour for crash/error tickets (derived server-side); null otherwise. */
  crash_type?: CrashType | null;
  /** Non-zero when classified into the aggregated background system kill bucket ("后台被系统结束"). */
  background_system_kill?: number;
  /** Who closed it: a noise rule or the background kill bucket at intake, the reporter, or staff. Null when unknown. */
  closure_source?: "rule" | "system" | "reporter" | "manual" | null;
  /** While a rule closed it: the rule, whether it is a Hands default or the app's own, and a default rule's version. */
  closure_rule_id?: string | null;
  closure_rule_source?: "default" | "app" | null;
  closure_rule_version?: number | null;
  closure_rule_name?: string | null;
}

export type CrashType = "anr" | "system_kill" | "native" | "exception" | "webview_renderer_gone";

export interface FeedbackDetail {
  ticket: FeedbackTicket & {
    arch: string | null;
    locale: string | null;
    metadata_json: string;
    symbolication_status: string | null;
    symbolicated_stack: string | null;
    symbolicated_at: number | null;
  };
  attachments: Array<{
    id: string;
    filename: string;
    content_type: string | null;
    size_bytes: number;
    created_at: number;
  }>;
  comments: Array<{
    id: string;
    author_actor: string;
    body: string;
    internal: number;
    created_at: number;
  }>;
}

export const listFeedback = (
  appId: string,
  filters?: {
    status?: string | undefined;
    kind?: string | undefined;
    deviceId?: string | undefined;
    versionCode?: number | undefined;
    signature?: string | undefined;
    crashType?: CrashType | undefined;
    buildScope?: FeedbackBuildScope | undefined;
  },
) => {
  const params = new URLSearchParams();
  if (filters?.status) params.set("status", filters.status);
  if (filters?.kind) params.set("kind", filters.kind);
  if (filters?.deviceId) params.set("device_id", filters.deviceId);
  if (filters?.versionCode != null) params.set("version_code", String(filters.versionCode));
  if (filters?.signature) params.set("signature", filters.signature);
  if (filters?.crashType) params.set("crash_type", filters.crashType);
  if (filters?.buildScope) params.set("build_scope", filters.buildScope);
  const qs = params.toString();
  return request<{ tickets: FeedbackTicket[] }>(
    `/api/apps/${appId}/feedback${qs ? `?${qs}` : ""}`,
    { admin: true },
  );
};

export const getFeedback = (appId: string, ticketId: string) =>
  request<FeedbackDetail>(`/api/apps/${appId}/feedback/${ticketId}`, { admin: true });

export const resymbolicateFeedback = (appId: string, ticketId: string) =>
  request<{
    id: string;
    symbolication_status: string | null;
    symbolicated_stack: string | null;
    symbolicated_at: number | null;
  }>(`/api/apps/${appId}/feedback/${ticketId}/symbolicate`, { method: "POST", admin: true });

export const updateFeedbackTicket = (
  appId: string,
  ticketId: string,
  body: {
    status?: string;
    assignee?: string | null;
    closure_reason?: FeedbackTicket["closure_reason"];
    duplicate_of_ticket_id?: string | null;
  },
) =>
  request<{
    id: string;
    status: string | null;
    assignee: string | null;
    closure_reason: FeedbackTicket["closure_reason"];
    duplicate_of_ticket_id: string | null;
  }>(
    `/api/apps/${appId}/feedback/${ticketId}`,
    {
      method: "PATCH",
      body: JSON.stringify(body),
      admin: true,
    },
  );

export const addFeedbackComment = (
  appId: string,
  ticketId: string,
  body: string,
  internal: boolean,
) =>
  request<{ id: string; reporter_event?: "queued" | "internal" | "no_reporter_channel" | "reporter_inactive" }>(`/api/apps/${appId}/feedback/${ticketId}/comments`, {
    method: "POST",
    body: JSON.stringify({ body, internal }),
    admin: true,
  });

export const feedbackAttachmentUrl = (appId: string, ticketId: string, attachmentId: string) =>
  `/api/apps/${appId}/feedback/${ticketId}/attachments/${attachmentId}`;

export const feedbackAttachmentInlineUrl = (appId: string, ticketId: string, attachmentId: string) =>
  `/api/apps/${appId}/feedback/${ticketId}/attachments/${attachmentId}?inline=1`;

export const getFeedbackAttachmentBlob = async (
  appId: string,
  ticketId: string,
  attachmentId: string,
  inline = false,
): Promise<Blob> => {
  const headers = new Headers();
  addAuthHeader(headers);
  const url = inline
    ? feedbackAttachmentInlineUrl(appId, ticketId, attachmentId)
    : feedbackAttachmentUrl(appId, ticketId, attachmentId);
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`attachment ${res.status}`);
  return res.blob();
};

export const downloadFeedbackAttachment = async (
  appId: string,
  ticketId: string,
  attachmentId: string,
  filename: string,
): Promise<void> => {
  const blob = await getFeedbackAttachmentBlob(appId, ticketId, attachmentId);
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    anchor.click();
  } finally {
    URL.revokeObjectURL(url);
  }
};

export const getFeedbackAttachmentText = async (
  appId: string,
  ticketId: string,
  attachmentId: string,
  maxBytes = 200_000,
): Promise<string> => {
  const res = await fetch(feedbackAttachmentUrl(appId, ticketId, attachmentId), {
    headers: (() => {
      const headers = new Headers();
      addAuthHeader(headers);
      return headers;
    })(),
  });
  if (!res.ok) throw new Error(`attachment ${res.status}`);
  const text = await res.text();
  return text.length > maxBytes ? text.slice(0, maxBytes) + "\n…(truncated)" : text;
};

export const updateAppPublicHistory = (appId: string, enabled: boolean) =>
  request<{ ok: boolean }>(`/api/apps/${appId}`, {
    method: "PATCH",
    body: JSON.stringify({ public_history: enabled }),
    admin: true,
  });

export const updateAppPublicTestflightLatest = (appId: string, enabled: boolean) =>
  request<{ ok: boolean }>(`/api/apps/${appId}`, {
    method: "PATCH",
    body: JSON.stringify({ public_testflight_latest: enabled }),
    admin: true,
  });

export const updateAppHistoryChannels = (appId: string, channels: string[] | null) =>
  request<{ ok: boolean }>(`/api/apps/${appId}`, {
    method: "PATCH",
    body: JSON.stringify({ history_channels: channels }),
    admin: true,
  });

export const updateAppHistoryDownloads = (appId: string, enabled: boolean) =>
  request<{ ok: boolean }>(`/api/apps/${appId}`, {
    method: "PATCH",
    body: JSON.stringify({ history_show_downloads: enabled }),
    admin: true,
  });

export const updateAppDeltaUpdates = (appId: string, enabled: boolean) =>
  request<{ ok: boolean }>(`/api/apps/${appId}`, {
    method: "PATCH",
    body: JSON.stringify({ delta_updates_enabled: enabled }),
    admin: true,
  });

export const updateAppReleaseApproval = (appId: string, enabled: boolean) =>
  request<{ ok: boolean }>(`/api/apps/${appId}`, {
    method: "PATCH",
    body: JSON.stringify({ release_requires_human_approval: enabled }),
    admin: true,
  });

export interface ReleaseApproval {
  id: string;
  app_id: string;
  release_id: string;
  requested_by_actor: string;
  requested_by_token_id: string | null;
  expected_revision: number;
  expected_scopes: string;
  required_external_targets: string | null;
  status: string;
  decided_by: string | null;
  decided_at: number | null;
  decision_note: string | null;
  created_at: number;
  release_status: string | null;
  version_name: string | null;
  version_code: number | null;
  changelog: string | null;
  build_id: string | null;
  channel_slug: string | null;
  assets: {
    platform: string;
    arch: string | null;
    variant: string | null;
    filetype: string;
    file_hash: string;
    size_bytes: number;
    artifact_kind: string;
  }[];
}

export const listReleaseApprovals = (appId: string, status = "pending") =>
  request<{ app_id: string; status: string; approvals: ReleaseApproval[] }>(
    `/api/apps/${appId}/release-approvals?status=${encodeURIComponent(status)}`,
    { admin: true },
  );

export const approveReleaseApproval = (appId: string, requestId: string) =>
  request<unknown>(`/api/apps/${appId}/release-approvals/${requestId}/approve`, {
    method: "POST",
    body: JSON.stringify({}),
    admin: true,
  });

export const rejectReleaseApproval = (appId: string, requestId: string, note?: string) =>
  request<{ ok: boolean; approval: ReleaseApproval }>(`/api/apps/${appId}/release-approvals/${requestId}/reject`, {
    method: "POST",
    body: JSON.stringify(note ? { note } : {}),
    admin: true,
  });

export const uploadAppIcon = async (appId: string, file: File) => {
  const headers = new Headers({ "content-type": file.type || "image/png" });
  addAuthHeader(headers);
  const res = await fetch(`${API_BASE}/api/apps/${appId}/icon`, {
    method: "PUT",
    headers,
    body: file,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new ApiError(res.status, text, text || `${res.status} ${res.statusText}`);
  }
  return res.json() as Promise<{ ok: boolean; icon_r2_key: string }>;
};

export const publicAppIconUrl = (slug: string) => `${API_BASE}/public/apps/${slug}/icon`;

export interface CrashGroup {
  signature: string;
  crash_type: CrashType;
  /** 0 when every ticket in the group is an explicitly non-fatal crash. */
  fatal?: number;
  count: number;
  device_count: number;
  first_seen: number;
  last_seen: number;
  versions: string | null;
  open_count: number;
  by_version?: Array<{
    version_name: string;
    version_code: number | null;
    count: number;
    device_count: number;
  }>;
  by_device?: Array<{
    device_id: string;
    device_model: string | null;
    count: number;
    max_daily_count: number;
    last_seen: number;
  }>;
}

export interface DeviceAnalytics {
  active_devices: number;
  window_start: number;
  by_version: Array<{ version_name: string; version_code: number | null; devices: number }>;
  by_platform: Array<{ platform: string; devices: number }>;
  by_channel: Array<{ channel: string; devices: number }>;
}

export interface ReleaseHealthVersion {
  version_name: string | null;
  version_code: number | null;
  channel: string | null;
  sessions: number;
  crashed_sessions: number;
  crash_free_sessions_pct: number | null;
  devices: number;
  crashed_devices: number;
  crash_free_devices_pct: number | null;
}

export interface ReleaseHealth {
  window_days: number;
  since: number;
  totals: {
    sessions: number;
    crashed_sessions: number;
    crash_free_sessions_pct: number | null;
    devices: number;
    crashed_devices: number;
    crash_free_devices_pct: number | null;
  };
  versions: ReleaseHealthVersion[];
}

export interface VersionMetric {
  release_id: string | null;
  build_id: string | null;
  channel: string;
  product_type: string | null;
  release_type: string | null;
  release_status: string | null;
  rollout_cohort_count: number | null;
  version_name: string;
  version_code: number | null;
  released_at: number | null;
  release_updated_at: number | null;
  active_devices: number;
  total_devices: number;
  update_current_count: number;
  update_offered_count: number;
  last_checked_at: number | null;
  feedback_count: number;
  crash_count: number;
  download_count: number;
  telemetry_only: boolean;
}

export interface VersionMetrics {
  window_start: number;
  window_days: number;
  window_minutes: number;
  versions: VersionMetric[];
}

export interface DeviceDetail {
  device_id: string;
  version_name: string | null;
  version_code: number | null;
  channel: string | null;
  platform: string | null;
  arch: string | null;
  os_version: string | null;
  device_model: string | null;
  locale: string | null;
  first_seen: number;
  last_seen: number;
  ping_count: number;
}

export const getDeviceDetail = (appId: string, deviceId: string) =>
  request<{ device: DeviceDetail | null }>(
    `/api/apps/${appId}/analytics/devices/${encodeURIComponent(deviceId)}`,
    { admin: true },
  );

export const getDeviceAnalytics = (appId: string, windowDays = 30) =>
  request<DeviceAnalytics>(
    `/api/apps/${appId}/analytics/devices?window_days=${windowDays}`,
    { admin: true },
  );

export const getReleaseHealth = (appId: string, windowDays = 30) =>
  request<ReleaseHealth>(
    `/api/apps/${appId}/release-health?window_days=${windowDays}`,
    { admin: true },
  );

export const getVersionMetrics = (appId: string, windowDays = 30) =>
  request<VersionMetrics>(
    `/api/apps/${appId}/analytics/versions?window_days=${windowDays}`,
    { admin: true },
  );

export interface FeedbackStats {
  daily: Array<{ day: string; kind: string; n: number }>;
  crashes_by_version: Array<{ version_name: string; version_code: number | null; n: number }>;
  background_system_kills?: {
    signature: string;
    by_version: Array<{ version_name: string; version_code: number | null; count: number; device_count: number }>;
    by_device: Array<{ device_id: string; device_model: string | null; count: number; max_daily_count: number; last_seen: number }>;
  };
}

export const getFeedbackStats = (appId: string, buildScope?: FeedbackBuildScope) => {
  const query = buildScope ? `?build_scope=${buildScope}` : "";
  return request<FeedbackStats>(`/api/apps/${appId}/feedback/stats${query}`, { admin: true });
};

export const listCrashGroups = (appId: string, kind?: string, crashType?: CrashType, buildScope?: FeedbackBuildScope) => {
  const params = new URLSearchParams();
  if (kind) params.set("kind", kind);
  if (crashType) params.set("crash_type", crashType);
  if (buildScope) params.set("build_scope", buildScope);
  const qs = params.toString();
  return request<{ groups: CrashGroup[] }>(
    `/api/apps/${appId}/feedback/crash-groups${qs ? `?${qs}` : ""}`,
    { admin: true },
  );
};

export const purgeApp = (appId: string, confirmSlug: string) =>
  request<{ ok: true; purged_app_id: string; r2_objects_deleted: number }>(
    `/api/apps/${appId}/purge`,
    { method: "POST", admin: true, body: JSON.stringify({ confirm_slug: confirmSlug }) },
  );

export const getAppClientKey = (appId: string) =>
  request<{ app_id: string; client_key: string | null }>(
    `/api/apps/${appId}/client-key`,
    { admin: true },
  );

export const rotateAppClientKey = (appId: string) =>
  request<{ app_id: string; client_key: string; rotated_at: number }>(
    `/api/apps/${appId}/rotate-client-key`,
    { method: "POST", body: "{}", admin: true },
  );

export const startGooglePlayOAuth = (appId: string, purpose: "publishing" | "reports" = "publishing") =>
  request<{ authorization_url: string }>(`/api/apps/${appId}/google-play-oauth/start`, {
    method: "POST", admin: true, body: purpose === "reports" ? JSON.stringify({ purpose }) : "{}",
  });

export function listGooglePlayTracks(appId: string, body: { package_name: string; service_account_json?: string }): Promise<{ package_name: string; tracks: string[] }> {
  return request<{ package_name: string; tracks: string[] }>(`/api/apps/${appId}/google-play-binding/tracks`, { method: "POST", body: JSON.stringify(body) });
}
