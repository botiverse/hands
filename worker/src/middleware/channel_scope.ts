import type { MiddlewareHandler } from "hono";
import type { AppDeployToken } from "../lib/deploy_tokens";
import { decideChannelScope, type ScopedRoute } from "../lib/channel_scope";

const A = "/api/apps/:appId";

/**
 * The only writes a channel-limited credential may make, with where each one's
 * channel comes from. Any write not listed here is refused for such a
 * credential, whichever role or scope it holds.
 */
export const CHANNEL_SCOPED_ROUTES: readonly ScopedRoute[] = [
  // Add-only, content-addressed storage; tied to no channel until a build refers to it.
  { method: "POST", path: `${A}/upload`, source: { kind: "none" } },
  { method: "POST", path: `${A}/desktop/files/missing`, source: { kind: "none" } },
  { method: "POST", path: `${A}/desktop/files/complete`, source: { kind: "none" } },

  { method: "POST", path: `${A}/builds`, source: { kind: "body", fields: ["channel_id"] } },
  { method: "POST", path: `${A}/builds/publish-version`, source: { kind: "body", fields: ["channel_id"] } },
  { method: "PATCH", path: `${A}/builds/:buildId`, source: { kind: "build" } },
  { method: "POST", path: `${A}/builds/:buildId/inventory`, source: { kind: "build" } },
  { method: "POST", path: `${A}/builds/:buildId/assets`, source: { kind: "build" } },
  { method: "POST", path: `${A}/builds/:buildId/assets/uploads`, source: { kind: "build" } },
  { method: "POST", path: `${A}/builds/:buildId/assets/:assetId/upload/complete`, source: { kind: "build" } },
  { method: "POST", path: `${A}/builds/:buildId/assets/:assetId/upload/abort`, source: { kind: "build" } },
  { method: "POST", path: `${A}/builds/:buildId/generate-delta-patches`, source: { kind: "build" } },

  { method: "POST", path: `${A}/releases`, source: { kind: "release_create", channel_field: "channel_id", build_field: "build_id" } },
  { method: "POST", path: `${A}/releases/draft`, source: { kind: "release_create", channel_field: "channel_id", build_field: "build_id" } },
  { method: "PATCH", path: `${A}/releases/:releaseId`, source: { kind: "release" } },
  { method: "DELETE", path: `${A}/releases/:releaseId`, source: { kind: "release" } },
  { method: "POST", path: `${A}/releases/:releaseId/publish`, source: { kind: "release" } },
  { method: "POST", path: `${A}/releases/:releaseId/rollback`, source: { kind: "release" } },
  { method: "POST", path: `${A}/releases/:releaseId/bump-rollout`, source: { kind: "release" } },
  { method: "POST", path: `${A}/releases/:releaseId/force-update`, source: { kind: "release" } },
  { method: "POST", path: `${A}/releases/:releaseId/checks`, source: { kind: "release" } },
  { method: "POST", path: `${A}/releases/:releaseId/checks/sequenced`, source: { kind: "release" } },
];

/**
 * Refuses, for a channel-limited deploy token, every write that is not a
 * publish to one of its channels. Runs after authentication, before any route.
 */
export function channelScopeGuard(routes: readonly ScopedRoute[] = CHANNEL_SCOPED_ROUTES): MiddlewareHandler<{
  Bindings: Env;
  Variables: { admin_deploy_token?: AppDeployToken };
}> {
  return async (c, next) => {
    const token = c.get("admin_deploy_token");
    if (!token || token.channel_ids === null) return next();
    const decision = await decideChannelScope({
      db: c.env.DB,
      method: c.req.method,
      pathname: new URL(c.req.url).pathname,
      appId: token.app_id,
      channelIds: token.channel_ids,
      routes,
      readJson: () => c.req.json(),
    });
    if (!decision.allow) return c.json(decision.body, decision.status);
    return next();
  };
}
