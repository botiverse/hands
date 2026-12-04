import { recoverIdempotentD1Lookup } from "./d1_lookup_recovery";
import {
  APP_ROLE_PERMISSIONS,
  isAppPermission,
  type AppPermission,
  type AppRole,
} from "./app_permissions";

const TOKEN_PREFIX = "qvdt";

export type DeployTokenRole = Extract<AppRole, "publisher" | "viewer">;
export type AppDeployToken = {
  id: string;
  app_id: string;
  app_slug: string;
  name: string;
  token_prefix: string;
  app_role: DeployTokenRole | null;
  scopes: AppPermission[] | null;
  /**
   * Channel ids this token may publish to; null for every channel. An empty
   * array (a corrupt or empty stored list) allows no write at all.
   */
  channel_ids: string[] | null;
  created_by: string | null;
  created_by_actor: string;
  created_at: number;
  expires_at: number | null;
  last_used_at: number | null;
  revoked_at: number | null;
  reporter_integration_id: string | null;
  reporter_integration_active: number | null;
};

export function isDeployTokenRole(value: unknown): value is DeployTokenRole {
  return value === "publisher" || value === "viewer";
}

export function resolveAppGrantPermissions(
  appRole: DeployTokenRole | null,
  scopes: readonly AppPermission[] | null,
): ReadonlySet<AppPermission> {
  const permissions = new Set<AppPermission>();
  if (appRole) {
    for (const permission of APP_ROLE_PERMISSIONS[appRole]) permissions.add(permission);
  }
  if (scopes) {
    for (const permission of scopes) permissions.add(permission);
  }
  return permissions;
}

export function resolveDeployTokenPermissions(token: AppDeployToken): ReadonlySet<AppPermission> {
  // A non-null empty array is the fail-closed sentinel for corrupt, empty, or
  // unknown stored scopes. An invalid explicit grant invalidates the entire
  // token grant; a role must not remain usable beside corrupt scope data.
  if (token.scopes !== null && token.scopes.length === 0) return new Set();
  return resolveAppGrantPermissions(token.app_role, token.scopes);
}

export function hasDeployTokenPermission(token: AppDeployToken, permission: AppPermission): boolean {
  return resolveDeployTokenPermissions(token).has(permission);
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

export async function sha256Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function generateDeployToken(): { token: string; token_prefix: string } {
  const prefixBytes = new Uint8Array(8);
  const secretBytes = new Uint8Array(32);
  crypto.getRandomValues(prefixBytes);
  crypto.getRandomValues(secretBytes);
  const token_prefix = `${TOKEN_PREFIX}_${base64Url(prefixBytes)}`;
  return {
    token_prefix,
    token: `${token_prefix}_${base64Url(secretBytes)}`,
  };
}

export async function hashDeployToken(token: string): Promise<string> {
  return sha256Hex(token);
}

export async function loadDeployToken(
  env: Env,
  token: string | undefined,
  recoverTransientLookup = false,
  options: { deadline?: number } = {},
): Promise<AppDeployToken | null> {
  if (!token?.startsWith(`${TOKEN_PREFIX}_`)) return null;
  const tokenHash = await hashDeployToken(token);
  const now = Date.now();
  const lookup = env.DB.prepare(
    `SELECT dt.id, dt.app_id, a.slug AS app_slug, dt.name, dt.token_prefix,
            dt.app_role, dt.scopes_json, dt.channel_ids_json, dt.created_by, dt.created_by_actor, dt.created_at,
            dt.expires_at, dt.last_used_at, dt.revoked_at,
            dt.reporter_integration_id,
            CASE
              WHEN dt.reporter_integration_id IS NULL THEN NULL
              WHEN ri.id IS NOT NULL THEN 1 ELSE 0
            END AS reporter_integration_active
     FROM app_deploy_tokens dt
     JOIN apps a ON a.id = dt.app_id
     -- Fold reporter-integration liveness into the authoritative token lookup.
     -- Reporter auth can reject an archived integration without a second D1
     -- round trip, while ordinary app tokens retain the same null sentinel.
     LEFT JOIN app_reporter_integrations ri
       ON ri.id = dt.reporter_integration_id
      AND ri.app_id = dt.app_id
      AND ri.archived_at IS NULL
     WHERE dt.token_hash = ?1
       AND dt.revoked_at IS NULL
       AND (dt.expires_at IS NULL OR dt.expires_at > ?2)
     LIMIT 1`,
  )
    .bind(tokenHash, now);
  const touch = env.DB.prepare(
    `UPDATE app_deploy_tokens SET last_used_at = ?1
     WHERE token_hash = ?2 AND revoked_at IS NULL
       AND (expires_at IS NULL OR expires_at > ?1)`,
  ).bind(now, tokenHash);
  // Both statements are safe to replay with these same bindings: the SELECT
  // rechecks revocation, and last_used_at is set to the same fixed timestamp.
  const execute = () => env.DB.batch([lookup, touch]);
  const [lookupResult] = await (recoverTransientLookup ? recoverIdempotentD1Lookup(execute, options) : execute());
  const row = lookupResult?.results[0] as
    | (Omit<AppDeployToken, "scopes" | "channel_ids"> & { scopes_json: string | null; channel_ids_json: string | null })
    | undefined;

  if (!row) return null;
  let scopes: AppPermission[] | null = null;
  if (row.scopes_json !== null) {
    try {
      const parsed = JSON.parse(row.scopes_json);
      scopes = Array.isArray(parsed) && parsed.every(isAppPermission) ? parsed : [];
    } catch {
      scopes = [];
    }
  }
  const { scopes_json: _scopesJson, channel_ids_json: channelIdsJson, ...tokenRow } = row;
  return { ...tokenRow, scopes, channel_ids: parseChannelIds(channelIdsJson), last_used_at: now };
}

/**
 * A stored channel list: null when unrestricted; an empty array (no write
 * allowed) when the stored value is not a non-empty list of channel ids.
 */
export function parseChannelIds(json: string | null | undefined): string[] | null {
  if (json === null || json === undefined) return null;
  try {
    const parsed = JSON.parse(json);
    if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((id) => typeof id === "string" && id.length > 0)) {
      return parsed as string[];
    }
  } catch {
    // fall through: fail closed
  }
  return [];
}
