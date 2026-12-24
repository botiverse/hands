/**
 * /public/v2/* routes — client-facing endpoints with scope resolution.
 *
 * Implements publish-architecture.md §5.4:
 *   GET /public/v2/apps/:slug/latest?channel=&product_type=&cohort=
 *   Headers: X-Quiver-Client-Platform, X-Quiver-Cohort, (cf.clientIp for ip_range)
 *
 * Server picks the most specific matching scope:
 *   1. device_group (priority 5) — server-owned membership keyed by device id
 *   2. ip_range     (priority 4) — CIDR match on cf.clientIp
 *   3. user_cohort  (priority 3) — exact match on X-Quiver-Cohort header
 *   4. platform     (priority 2) — CSV match on X-Quiver-Client-Platform
 *   5. full         (priority 1) — catch-all
 *
 * Within a priority level, ties break by latest activation, then release_id.
 *
 * `/public/apps/:slug/latest` is also wired to this resolver so Quiver has
 * a single release-backed public lookup path.
 */

import type { Context } from "hono";
import { findHostedAsset, parseFile } from "./external_dl";
import { PUBLIC_RELEASE_PREDICATE } from "../lib/public_downloads";
import { requestOrigin } from "../lib/origin";
import { downloadLocation, redirectTo, redirectToDownload, waitUntilOf } from "../lib/downloads";
import { parseReleaseNotes, resolveReleaseNote, type ReleaseNotes } from "../lib/release_notes";
import { isFeatureEnabled } from "../lib/feature_flags";
import {
  PUBLIC_CHANNEL_ALIASES,
  canonicalPublicChannel,
  resolvePublicChannelSlug,
} from "../lib/public_channel";
export { canonicalPublicChannel } from "../lib/public_channel";
import {
  fnv1a32,
  loadActiveReleaseCandidates,
  rolloutBucket,
  rolloutIncludes,
  selectBestAsset,
  usesHostedAssets,
} from "../lib/release_resolver";

export { fnv1a32, rolloutBucket, rolloutIncludes, selectBestAsset };

interface ScopedResolution {
  release_id: string;
  scope_type: "full" | "platform" | "user_cohort" | "ip_range" | "device_group";
  scope_value: string;
  priority: number;
  release_activated_at: number;
}

type PublicAssetResponse = {
  platform: string;
  arch: string | null;
  variant: string | null;
  filetype: string;
  size_bytes: number;
  sha256: string;
  download_url: string;
};

type PublicLatestResponse = {
  app: { slug: string; platform: string };
  channel: string;
  build: {
    id: string;
    version: string;
    version_code: number;
    release_type: string;
    changelog: string | null;
    release_notes: ReleaseNotes | null;
    force_update: boolean;
    released_at: number;
  };
  assets: PublicAssetResponse[];
  scoped: {
    scope_type: "full" | "platform" | "user_cohort" | "ip_range" | "device_group";
    scope_value: string;
    release_id: string;
    rollout_cohort_count?: number | null;
  };
  fallback_release: unknown | null;
  expires_in: number;
};

const PUBLIC_DOWNLOAD_PREFIX = "/public/r2";

export const SCOPE_PRIORITY = {
  ip_range: 4,
  device_group: 5,
  user_cohort: 3,
  platform: 2,
  full: 1,
} as const;
const PRIORITY = SCOPE_PRIORITY;

/**
 * Public channel aliases (inbound only).
 *
 * The Raft installer and Computer runtime call the stable channel `latest`;
 * Hands stores it as `main`. An alias is resolved before the channel lookup
 * and everything downstream — DB lookup, receipts, and the `channel` field in
 * response bodies — uses the canonical slug, so clients that validate the
 * echoed channel name (the Computer updater does) see exactly what they see
 * today when they ask for `main`. Aliases never create channels: an alias
 * answers exactly as its canonical channel would, so an alias whose canonical
 * channel has no active release answers `no_active_release`, and one whose
 * canonical channel does not exist answers `channel_not_found`.
 *
 * A real channel always wins over an alias of the same name: channel slugs are
 * not validated at creation, so an app owner can create a genuine `latest`
 * channel and it must never be shadowed. The mapping itself lives in
 * `lib/public_channel`, which all public channel readers share.
 * Raft task #proj-hands #204 (alias) and #206 (shadowing + consistency).
 */
/**
 * Resolve the installable artifacts of one build, whichever way the bytes are hosted.
 *
 * Hosted builds carry R2-backed `build_assets` rows; externally-hosted builds (source
 * 'external', e.g. Node SEA binaries) have no assets and declare their per-target identity
 * in `external_build_targets` instead. Both paths must answer with the same asset shape so a
 * client never has to know which mode a build uses — and so `/latest`, `/updates/check` and
 * `/versions` cannot drift apart. This function is the single place that decides:
 *
 *   1. hosted assets win when the build has any (matching the precedence `/latest` has used
 *      since external targets were folded in);
 *   2. otherwise the declared external targets are projected into the same shape.
 *
 * `download_url` is always the immutable release-bound `/dl/{slug}/releases/{releaseId}/{target}`
 * route, in both modes: for hosted builds `target` addresses the R2 object, for external ones
 * the route 302s to the declared source URL. Callers must not hand out expiring signed URLs
 * for the pinned surface, because a client may pin a release and refetch it later.
 */
type BuildAssetIdentity = {
  platform: string;
  arch: string | null;
  variant: string | null;
  filetype: string;
  size_bytes: number;
  sha256: string;
  target: string;
  /** Bucket key for hosted assets; null for externally-declared targets. */
  r2_key: string | null;
};

/**
 * Resolve ONE optional sidecar representation of a hosted build, by its variant name.
 *
 * #229 adds two optional companions to the raw binary of the same target:
 *   variant='gzip'        filetype='gz'   -> the compressed stream (sha256/size describe the
 *                                            COMPRESSED bytes, addressed as `<target>.gz`)
 *   variant='photon-wasm' filetype='wasm' -> a WASM sidecar the installer requires when present
 *
 * These are optional by contract: an app without them must still answer updates/check, so a miss
 * returns null and the caller omits the field. That is deliberately NOT the download surface's
 * rule, where a `.gz` request for a missing gzip must 4xx rather than silently serve the raw
 * bytes (see serveHostedAsset / handleExternalReleaseDl).
 */
async function resolveHostedSidecar(
  env: Env,
  buildId: string,
  target: string,
  variant: string,
): Promise<{ sha256: string; size_bytes: number } | null> {
  const row = await env.DB.prepare(
    `SELECT file_hash, size_bytes
       FROM build_assets
      WHERE build_id = ?1
        AND variant = ?2
        AND artifact_kind = 'installable'
        AND (platform || '-' || COALESCE(arch, '')) = ?3
      ORDER BY created_at ASC LIMIT 1`,
  ).bind(buildId, variant, target).first<{ file_hash: string; size_bytes: number }>();
  if (!row) return null;
  if (!/^[a-f0-9]{64}$/u.test(row.file_hash) || !Number.isSafeInteger(row.size_bytes) || row.size_bytes < 0) {
    return null;
  }
  return { sha256: row.file_hash, size_bytes: row.size_bytes };
}

async function resolveBuildAssetIdentities(
  env: Env,
  appSlug: string,
  buildId: string,
  placement: { artifactMode: string | null; hasHostedAssets: boolean },
  opts: { primaryOnly: boolean },
): Promise<BuildAssetIdentity[]> {
  // `primaryOnly` selects the rule the caller actually needs, because the two public
  // surfaces ask different questions of the same build:
  //
  //   - The pinned surfaces (`/updates/check?version=`, `/versions`) hand out the immutable
  //     `/dl/{slug}/releases/{releaseId}/{target}` URL. With no `?kind=`, that route serves
  //     the asset whose variant IS NULL (see serveHostedAsset). So they must resolve the
  //     SAME asset: anything else makes the reported sha256/size describe a different object
  //     than the one the URL returns. Sibling representations (a HAP beside an App Pack; the
  //     gzip and photon-wasm sidecars added by #229) are addressed explicitly via `?kind=`
  //     or the `.gz` suffix, never by being "first in the list".
  //   - `/latest` answers "what may this client fetch right now" and has always listed every
  //     installable representation, so it keeps that behaviour.
  //
  // Without this, the pinned choice fell out of an ORDER BY filetype and therefore depended
  // on alphabetical accident: `apk` sorts before `aab`, `app` before `hap`.
  // Placement comes from the caller, which already selects it in the query it used to get here.
  // Deciding it in this function would add a round trip per call - and, worse, could disagree
  // with what the caller selected on. The rule lives in one pure function; the facts come from
  // the caller's own read (see usesHostedAssets).
  const servedFromHosted = usesHostedAssets(placement.artifactMode, placement.hasHostedAssets);

  const hosted = servedFromHosted ? await env.DB.prepare(
    `SELECT platform, arch, variant, filetype, file_hash, size_bytes, r2_key
     FROM build_assets
     WHERE build_id = ?1
       AND artifact_kind = 'installable'
       ${opts.primaryOnly ? "AND variant IS NULL" : ""}
     ORDER BY platform ASC, arch ASC, filetype ASC`,
  )
    .bind(buildId)
    .all<{
      platform: string;
      arch: string | null;
      variant: string | null;
      filetype: string;
      file_hash: string;
      size_bytes: number;
      r2_key: string;
    }>() : { results: [] as Array<{ platform: string; arch: string | null; variant: string | null; filetype: string; file_hash: string; size_bytes: number; r2_key: string }> };

  if (hosted.results.length > 0) {
    return hosted.results.map((a) => ({
      platform: a.platform,
      arch: a.arch,
      variant: a.variant,
      filetype: a.filetype,
      size_bytes: a.size_bytes,
      sha256: a.file_hash,
      r2_key: a.r2_key,
      // The release-bound /dl route addresses a hosted asset by its platform-arch
      // selector, not by its bucket key (see serveHostedAsset: it matches
      // `platform || '-' || COALESCE(arch, '')` and, for a non-primary asset,
      // carries the variant/filetype through `?kind=`). So the URL we hand out here
      // must use that same selector or the download would 404.
      target: a.arch === null ? `${a.platform}-` : `${a.platform}-${a.arch}`,
    }));
  }

  const external = await env.DB.prepare(
    `SELECT target, raw_sha256, raw_size_bytes
     FROM external_build_targets
     WHERE build_id = ?1
     ORDER BY target ASC`,
  )
    .bind(buildId)
    .all<{ target: string; raw_sha256: string; raw_size_bytes: number }>();

  return external.results.map((t) => {
    const separator = t.target.indexOf("-");
    const platform = separator > 0 ? t.target.slice(0, separator) : t.target;
    const arch = separator > 0 ? t.target.slice(separator + 1) : null;
    return {
      platform,
      arch,
      variant: null,
      filetype: "binary",
      size_bytes: t.raw_size_bytes,
      sha256: t.raw_sha256,
      target: t.target,
      r2_key: null,
    };
  });
}

/**
 * Download URL policy for `/latest` and `/updates/check` without `version=`.
 *
 * These answer "what should this client fetch right now", but clients do not always fetch
 * right away: Android's DownloadManager queues the URL and retries it after the device was
 * offline or waiting for Wi-Fi, sometimes a day later. A one-hour signed URL then fails with
 * 403 and the update never installs. So a hosted asset gets the release-bound
 * `/dl/{slug}/releases/{releaseId}/{target}` URL, the same one the pinned surfaces
 * (`/updates/check?version=`, `/versions`) use. It never expires: `/dl` resolves the bytes at
 * request time (the CDN copy, or a fresh signed redirect) and keeps serving a superseded
 * release, so a URL already handed out keeps working.
 *
 * `/latest` lists every installable representation, and `/dl` addresses one per target and
 * kind (no kind: variant IS NULL; `?kind=<variant>`; the `.gz` suffix for the gzip
 * transport), first by created_at. The stable URL is used only when `/dl` would serve this
 * exact object (same bucket key); any other representation keeps a signed URL, so the
 * reported sha256/size always describe the bytes the URL returns.
 */
async function latestAssetDownloadUrl(
  env: Env,
  origin: string,
  appSlug: string,
  releaseId: string,
  buildId: string,
  asset: BuildAssetIdentity,
  ttl: number,
): Promise<string> {
  if (asset.r2_key === null) return releaseBoundUrl(origin, appSlug, releaseId, asset.target);
  const stable = await stableAssetDownloadUrl(env, origin, appSlug, releaseId, buildId, asset);
  return stable ?? generateSignedR2Url(env, asset.r2_key, ttl, origin);
}

/** The release-bound `/dl` URL for a hosted asset, or null when `/dl` would serve other bytes. */
async function stableAssetDownloadUrl(
  env: Env,
  origin: string,
  appSlug: string,
  releaseId: string,
  buildId: string,
  asset: BuildAssetIdentity,
): Promise<string | null> {
  const gzip = asset.variant === "gzip";
  let kind: { variant: string | null; filetype: string | null } = { variant: null, filetype: null };
  let query = "";
  if (!gzip && asset.variant !== null) {
    // Same bound as /dl's parseAssetKind; "sha256sums" means a filetype there.
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(asset.variant) || asset.variant === "sha256sums") return null;
    kind = { variant: asset.variant, filetype: null };
    query = `?kind=${encodeURIComponent(asset.variant)}`;
  }
  // Only a target `/dl` accepts in its path.
  if (parseFile(asset.target)?.target !== asset.target) return null;
  let served;
  try {
    served = await findHostedAsset(env, buildId, asset.target, kind, gzip);
  } catch (error) {
    console.warn("stable download url lookup failed", { error: error instanceof Error ? error.name : typeof error });
    return null;
  }
  if (!served || served.r2_key !== asset.r2_key) return null;
  return `${releaseBoundUrl(origin, appSlug, releaseId, asset.target)}${gzip ? ".gz" : ""}${query}`;
}

/**
 * Does a resolved asset identity correspond to the caller's requested machine target?
 *
 * Externally-declared targets are opaque strings that must match exactly; a hosted asset is
 * addressed by its platform-arch selector, which is what `resolveBuildAssetIdentities`
 * returns for it. The same comparison therefore covers both modes with no branching — which
 * is the point: a caller must not have to know how a build's bytes are hosted.
 */
function targetMatches(platform: string, arch: string | null, target: string): boolean {
  return (arch === null ? `${platform}-` : `${platform}-${arch}`) === target;
}

/** The immutable release-bound `/dl` URL, used by the pinned surfaces for both modes. */
function releaseBoundUrl(origin: string, appSlug: string, releaseId: string, target: string): string {
  return `${origin}/dl/${encodeURIComponent(appSlug)}/releases/${encodeURIComponent(releaseId)}/${encodeURIComponent(target)}`;
}

export async function handlePublicV2Latest(c: Context<{ Bindings: Env }>) {
  const slug = c.req.param("slug");
  const requestedChannel = c.req.query("channel") ?? "main";
  const productType = c.req.query("product_type"); // optional; if null, picks most recent across all
  const cohort = c.req.header("X-Hands-Cohort") ?? c.req.header("X-Quiver-Cohort") ?? null;
  const deviceId =
    c.req.header("X-Hands-Device-Id") ?? c.req.header("X-Quiver-Device-Id") ?? c.req.query("device_id") ?? null;
  const clientPlatform = effectiveClientPlatform(c);
  // Cloudflare overwrites CF-Connecting-IP at the Worker edge. Request.cf does
  // not expose a clientIp field in production. Never fall back to the
  // client-controlled X-Forwarded-For header.
  const clientIp = c.req.header("CF-Connecting-IP") ?? null;

  if (!slug) return c.json({ error: "slug required", code: "slug_required" }, 400);

  const app = await c.env.DB.prepare(
    "SELECT id, slug, platform FROM apps WHERE slug = ?",
  )
    .bind(slug)
    .first<{ id: string; slug: string; platform: string }>();
  if (!app) return c.json({ error: `app '${slug}' not found`, code: "app_not_found" }, 404);

  // Channel lookup. A real channel named like an alias wins; only otherwise do
  // we fall back to the canonical target, so an app-owned `latest` channel is
  // never shadowed. The response echoes whichever slug was resolved.
  const channelRow = await c.env.DB.prepare(
    `SELECT id, slug FROM channels WHERE app_id = ?1 AND slug IN (?2, ?3)
     ORDER BY slug = ?2 DESC LIMIT 1`,
  )
    .bind(
      app.id,
      requestedChannel,
      PUBLIC_CHANNEL_ALIASES[requestedChannel] ?? requestedChannel,
    )
    .first<{ id: string; slug: string }>();
  if (!channelRow) {
    return c.json(
      { error: `channel '${requestedChannel}' not found for app '${slug}'`, code: "channel_not_found" },
      404,
    );
  }
  const channel = channelRow.slug;

  // Candidates: active releases on (channel, [product_type]). No time window:
  // an active release must stay resolvable no matter how old it is.
  const allCandidates = { results: await loadActiveReleaseCandidates(c.env.DB, {
    appId: app.id,
    channelId: channelRow.id,
    productType,
  }) };

  if (allCandidates.results.length === 0) {
    return c.json(
      {
        error: `no active release for this client on channel '${channel}'`,
        code: "no_active_release",
        app: { slug: app.slug, platform: app.platform },
        channel,
      },
      404,
    );
  }

  // Pull all scopes for those releases in one query.
  const candidateIds = allCandidates.results.map((r) => r.id);
  if (candidateIds.length === 0) {
    return c.json({ error: "no candidates", code: "no_active_release" }, 404);
  }
  const placeholders = candidateIds.map(() => "?").join(",");
  const { results: scopes } = await c.env.DB.prepare(
    `SELECT release_id, scope_type, scope_value
     FROM release_scopes
     WHERE release_id IN (${placeholders})`,
  )
    .bind(...candidateIds)
    .all<{ release_id: string; scope_type: string; scope_value: string }>();

  const deviceGroupIds = new Set<string>();
  if (deviceId) {
    const { results: memberships } = await c.env.DB.prepare(
      `SELECT m.group_id
       FROM device_group_members m
       JOIN device_groups g ON g.id = m.group_id
       WHERE g.app_id = ?1 AND m.device_id = ?2`,
    ).bind(app.id, deviceId).all<{ group_id: string }>();
    for (const membership of memberships) deviceGroupIds.add(membership.group_id);
  }

  // Build match list (release, scope, priority).
  const matched: ScopedResolution[] = [];
  const rolloutEligibleReleaseIds = new Set(
    allCandidates.results
      .filter((release) => rolloutIncludes(release.id, release.rollout_cohort_count, deviceId))
      .map((release) => release.id),
  );
  for (const release of allCandidates.results) {
    for (const s of scopes) {
      if (s.release_id !== release.id) continue;
      const ok = matchesScope(
        s.scope_type,
        s.scope_value,
        cohort,
        clientPlatform,
        clientIp,
        deviceGroupIds,
      );
      if (!ok) continue;
      // Device groups are mandatory overrides on a staged release: a listed QA
      // or customer device always receives the release, while its full:all
      // scope remains percentage-gated for everybody else.
      if (s.scope_type !== "device_group" && !rolloutEligibleReleaseIds.has(release.id)) continue;
      const prio =
        PRIORITY[s.scope_type as keyof typeof PRIORITY] ?? 0;
      matched.push({
        release_id: release.id,
        scope_type: s.scope_type as ScopedResolution["scope_type"],
        scope_value: s.scope_value,
        priority: prio,
        release_activated_at: release.activated_at,
      });
    }
  }

  if (matched.length === 0) {
    return c.json(
      {
        error: "no active release matches this client",
        code: "no_active_release",
        app: { slug: app.slug, platform: app.platform },
        channel,
        client: { platform: clientPlatform, ip: clientIp, cohort },
      },
      404,
    );
  }

  // Sort by priority DESC, latest activation DESC, release_id ASC.
  matched.sort((a, b) => {
    if (a.priority !== b.priority) return b.priority - a.priority;
    if (a.release_activated_at !== b.release_activated_at) {
      return b.release_activated_at - a.release_activated_at;
    }
    return a.release_id < b.release_id ? -1 : 1;
  });

  const winner = matched[0]!;

  // Build the response: build + assets + scoped block + fallback release.
  const build = await c.env.DB.prepare(
    `SELECT id, version_name, version_code, status,
            changelog, should_force_update, created_at, completed_at,
            artifact_mode,
            EXISTS (SELECT 1 FROM build_assets ba
                     WHERE ba.build_id = builds.id AND ba.artifact_kind = 'installable') AS has_hosted_assets
     FROM builds
     WHERE id = ?1`,
  )
    .bind(
      allCandidates.results.find((r) => r.id === winner.release_id)?.build_id ??
        null,
    )
    .first<{
      id: string;
      version_name: string;
      version_code: number;
      status: string;
      changelog: string | null;
      should_force_update: number;
      created_at: number;
      completed_at: number | null;
        artifact_mode: string | null;
        has_hosted_assets: number;
    }>();
  if (!build) {
    return c.json({ error: "matched release has no build row" }, 500);
  }

    // Resolve this build's installable artifacts through the shared resolver, so
    // /latest, /updates/check and /versions cannot disagree about where bytes live.
    const identities = await resolveBuildAssetIdentities(c.env, app.slug, build.id,
      { artifactMode: build.artifact_mode, hasHostedAssets: build.has_hosted_assets === 1 },
      { primaryOnly: false });
    const ttl = Number(c.env.SIGNED_URL_TTL_SECONDS ?? "3600");
    const origin = publicRequestOrigin(c);
    const requested = splitPlatformArch(clientPlatform);
    // Filter first, so only the assets this client can use get a URL (each is a D1 lookup).
    const usable = identities.filter((a) => {
      if (!requested.platform) return true;
      if (a.platform !== requested.platform) return false;
      // Keep generic assets available to ABI-reporting clients. The shared
      // selector prefers an exact architecture and falls back to arch=null.
      return requested.arch === null || a.arch === requested.arch || a.arch === null;
    });
    const assetsWithUrls: PublicAssetResponse[] = await Promise.all(
      usable.map(async (a) => ({
        platform: a.platform,
        arch: a.arch,
        variant: a.variant,
        filetype: a.filetype,
        size_bytes: a.size_bytes,
        sha256: a.sha256,
        download_url: await latestAssetDownloadUrl(c.env, origin, app.slug, winner.release_id, build.id, a, ttl),
      })),
    );


  // Optional fallback_release: if the winner is NOT `full`, look for the
  // next-most-specific `full` match for the same client so we can warn
  // users on old versions.
  let fallbackRelease: Awaited<
    ReturnType<typeof buildFallbackRelease>
  > | null = null;
  if (winner.scope_type !== "full") {
    fallbackRelease = await buildFallbackRelease(
      c,
      app.slug,
      candidateIds.filter((id) => rolloutEligibleReleaseIds.has(id)),
      winner,
      productType ?? null,
    );
  }

  const rawChangelog =
    allCandidates.results.find((r) => r.id === winner.release_id)?.changelog ??
      build.changelog;

  return c.json({
    app: { slug: app.slug, platform: app.platform },
    channel,
    build: {
      id: build.id,
      version: build.version_name,
      version_code: build.version_code,
      release_type: "stable",
      // The reviewed (release-level, possibly bilingual) changelog wins over
      // the raw build changelog generated by CI — same precedence as the
      // public history page.
      changelog: resolveChangelog(rawChangelog, requestedLang(c)),
      release_notes: parseReleaseNotes(rawChangelog),
      force_update: Boolean(build.should_force_update),
      released_at: build.completed_at ?? build.created_at,
    },
    assets: assetsWithUrls,
    scoped: {
      scope_type: winner.scope_type,
      scope_value: winner.scope_value,
      release_id: winner.release_id,
      rollout_cohort_count:
        allCandidates.results.find((r) => r.id === winner.release_id)
          ?.rollout_cohort_count ?? null,
    },
    fallback_release: fallbackRelease,
    expires_in: ttl,
  });
}

/**
 * Best-effort per-release counter: `current` when the client is already on
 * this release, `offered` when it is being offered an update to it. Runs in
 * the background; never affects the response.
 */
export function bumpReleaseMetric(
  c: Context<{ Bindings: Env }>,
  releaseId: string | undefined,
  kind: "offered" | "current",
  deviceId: string | null,
): void {
  if (!releaseId) return;
  const column = kind === "offered" ? "offered_count" : "current_count";
  const now = Date.now();
  const statements = [c.env.DB.prepare(
    `INSERT INTO release_metrics (release_id, ${column}, last_checked_at)
     VALUES (?1, 1, ?2)
     ON CONFLICT(release_id) DO UPDATE SET
       ${column} = ${column} + 1,
       last_checked_at = ?3`,
  )
    .bind(releaseId, now, now)];
  if (deviceId) {
    statements.push(c.env.DB.prepare(
      `INSERT INTO release_metric_devices
       (release_id, metric_kind, device_id, first_checked_at, last_checked_at)
       VALUES (?1, ?2, ?3, ?4, ?4)
       ON CONFLICT(release_id, metric_kind, device_id) DO UPDATE SET
         last_checked_at = excluded.last_checked_at`,
    ).bind(releaseId, kind, deviceId, now));
  }
  const run = statements.length === 1
    ? statements[0]!.run()
    : c.env.DB.batch(statements);
  try {
    c.executionCtx.waitUntil(run.catch(() => {}));
  } catch {
    void run.catch(() => {});
  }
}

/**
 * An update check also shows the device is in use on its channel and installed
 * version that day: recorded in device_version_days (the background kill
 * summary's denominator) alongside analytics pings, which the Android SDK
 * sends at most once a day. Off the response path.
 */
function recordDeviceVersionDay(
  c: Context<{ Bindings: Env }>,
  appSlug: string,
  channel: string,
  versionCode: number,
  deviceId: string | null,
): void {
  // Same id limit as analytics pings, so one device is one row in both.
  if (!deviceId || deviceId.length > 200 || !Number.isSafeInteger(versionCode) || versionCode <= 0) return;
  const run = c.env.DB.prepare(
    `INSERT OR IGNORE INTO device_version_days (app_id, day, channel, version_code, device_id)
     SELECT id, ?2, ?3, ?4, ?5 FROM apps WHERE slug = ?1`,
  )
    .bind(appSlug, new Date().toISOString().slice(0, 10), channel || "unknown", versionCode, deviceId)
    .run();
  try {
    c.executionCtx.waitUntil(run.catch(() => {}));
  } catch {
    void run.catch(() => {});
  }
}

export async function handlePublicV2UpdateCheck(c: Context<{ Bindings: Env }>) {
  if (c.req.query("product_type") === "cli-binary" || c.req.query("current_version")) {
    return handlePublicCliBinaryUpdateCheck(c);
  }
  const currentVersionCodeRaw =
    c.req.query("current_version_code") ??
    c.req.query("currentVersionCode") ??
    c.req.header("X-Hands-Current-Version-Code") ?? c.req.header("X-Quiver-Current-Version-Code");
  const currentVersionCode = Number(currentVersionCodeRaw);
  if (
    !currentVersionCodeRaw ||
    !Number.isFinite(currentVersionCode) ||
    currentVersionCode < 0
  ) {
    return c.json(
      { error: "current_version_code must be a non-negative number" },
      400,
    );
  }

  const rawDeviceId =
    c.req.header("X-Hands-Device-Id") ?? c.req.header("X-Quiver-Device-Id") ?? c.req.query("device_id") ?? null;
  const trimmedDeviceId = rawDeviceId?.trim() ?? "";
  // Stable SDK ids are bounded per-install identifiers. Missing/blank/oversize
  // legacy values still contribute to PV but must not fabricate a UV row.
  const metricDeviceId = trimmedDeviceId.length > 0 && trimmedDeviceId.length <= 256
    ? trimmedDeviceId
    : null;

  const latestResponse = await handlePublicV2Latest(c);
  if (latestResponse.status !== 200) return latestResponse;
  const latest = (await latestResponse.json()) as PublicLatestResponse;
  // The channel as the app sent it (before alias resolution), which is how
  // analytics pings and reports store it.
  recordDeviceVersionDay(c, latest.app.slug, c.req.query("channel")?.trim() || latest.channel, currentVersionCode, metricDeviceId);

  if (latest.build.version_code <= currentVersionCode) {
    if (latest.build.version_code === currentVersionCode) {
      bumpReleaseMetric(c, latest.scoped?.release_id, "current", metricDeviceId);
    }
    return c.json({
      update_available: false,
      app: latest.app,
      channel: latest.channel,
      current_version_code: currentVersionCode,
      latest_version_code: latest.build.version_code,
      scoped: latest.scoped,
      checked_at: Date.now(),
    });
  }

  const requestedPlatform =
    c.req.query("platform") ??
    c.req.query("client_platform") ??
    c.req.header("X-Hands-Client-Platform") ?? c.req.header("X-Quiver-Client-Platform") ??
    latest.app.platform;
  const requestedArch =
    c.req.query("arch") ??
    c.req.header("X-Hands-Client-Arch") ?? c.req.header("X-Quiver-Client-Arch") ??
    splitPlatformArch(requestedPlatform).arch;
  const requestedFiletype = c.req.query("filetype") ?? "apk";
  const asset = selectBestAsset(latest.assets, {
    platform: requestedPlatform,
    arch: requestedArch,
    filetype: requestedFiletype,
  });
  if (!asset) {
    return c.json(
      {
        error: "matched release has no compatible asset",
        app: latest.app,
        channel: latest.channel,
        build: latest.build,
        requested: {
          platform: requestedPlatform,
          arch: requestedArch,
          filetype: requestedFiletype,
        },
      },
      404,
    );
  }

  bumpReleaseMetric(c, latest.scoped?.release_id, "offered", metricDeviceId);
  // Delta (differential) download offer: if the client's installed version has
  // a patch to the latest build for its arch, and that patch is meaningfully
  // smaller than the full APK, offer it. The full `asset` stays the fallback;
  // old SDKs ignore the extra `patch` field. See docs/delta-download-design.md.
  const deviceId = rawDeviceId;
  const patch =
    currentVersionCode > 0
      ? await findDeltaPatch(c, {
          buildId: latest.build.id,
          appSlug: latest.app.slug,
          releaseId: latest.scoped?.release_id ?? null,
          fromVersionCode: currentVersionCode,
          // The patch must rebuild the APK actually offered. A client that sends
          // no arch still gets an ABI-specific APK when that is all the build
          // has, so match on the offered asset's arch, not the requested one.
          arch: asset.arch,
          fullSizeBytes: asset.size_bytes,
          origin: publicRequestOrigin(c),
          ttl: latest.expires_in,
          deviceId,
          platform: requestedPlatform,
          channel: latest.channel,
          algorithms: parseDeltaAlgorithms(
            c.req.header("X-Hands-Delta-Algorithms") ?? c.req.query("delta_algorithms"),
          ),
          installedSha256: parseInstalledSha256(
            c.req.header("X-Hands-Installed-Sha256") ?? c.req.query("installed_sha256"),
          ),
        })
      : null;

  const dexMetadata = asset.filetype === "apk" && asset.sha256
    ? await findDexMetadata(c, {
        buildId: latest.build.id,
        appSlug: latest.app.slug,
        releaseId: latest.scoped?.release_id ?? null,
        apkSha256: asset.sha256,
        origin: publicRequestOrigin(c),
        ttl: latest.expires_in,
      })
    : [];

  return c.json({
    update_available: true,
    app: latest.app,
    channel: latest.channel,
    current_version_code: currentVersionCode,
    latest: {
      build_id: latest.build.id,
      version: latest.build.version,
      version_code: latest.build.version_code,
      changelog: latest.build.changelog,
      release_notes: latest.build.release_notes,
      force_update: latest.build.force_update,
      released_at: latest.build.released_at,
      // Canonical public "what's new" page for this version.
      page_url: `${publicRequestOrigin(c)}/apps/${encodeURIComponent(latest.app.slug)}/v/${encodeURIComponent(latest.build.version)}`,
    },
    asset,
    ...(patch ? { patch } : {}),
    ...(dexMetadata.length > 0 ? { dex_metadata: dexMetadata } : {}),
    scoped: latest.scoped,
    expires_in: latest.expires_in,
  });
}

function parseStrictSemver(value: string): [number, number, number, string | null] | null {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u.exec(value);
  if (!match) return null;
  const parts = [Number(match[1]), Number(match[2]), Number(match[3])] as const;
  if (parts.some((part) => !Number.isSafeInteger(part))) return null;
  return [parts[0], parts[1], parts[2], match[4] ?? null];
}

function compareStrictSemver(left: string, right: string): number | null {
  const a = parseStrictSemver(left);
  const b = parseStrictSemver(right);
  if (!a || !b) return null;
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index]! < b[index]! ? -1 : 1;
  }
  if (a[3] === b[3]) return 0;
  if (a[3] === null) return 1;
  if (b[3] === null) return -1;
  return a[3].localeCompare(b[3]);
}

export async function handlePublicCliBinaryUpdateCheck(c: Context<{ Bindings: Env }>) {
  const slug = c.req.param("slug") ?? "";
  const requestedChannel = c.req.query("channel") ?? "main";
  const currentVersion = c.req.query("current_version") ?? "";
  const platform = c.req.query("platform") ?? "";
  const arch = c.req.query("arch") ?? "";
  const requestedVersion = c.req.query("version") ?? null;
  const target = `${platform}-${arch}`;
  const deviceId = c.req.query("device_id") ?? c.req.header("X-Hands-Device-Id") ?? null;
  if (!parseStrictSemver(currentVersion) || !/^[a-z0-9]+$/u.test(platform) || !/^[a-z0-9_]+$/u.test(arch)) {
    return c.json({ error: "current_version semver, platform, and arch are required", code: "UPDATE_RESPONSE_INVALID" }, 400);
  }
  if (requestedVersion && !parseStrictSemver(requestedVersion)) {
    return c.json({ error: "version must be semver", code: "UPDATE_RESPONSE_INVALID" }, 400);
  }
  // A real channel named like an alias wins over the alias. Resolving it needs
  // the app row, so it happens before the candidate query below.
  const appRow = await c.env.DB.prepare(
    "SELECT id FROM apps WHERE slug = ?1",
  ).bind(slug).first<{ id: string }>();
  const channel = appRow
    ? await resolvePublicChannelSlug(c.env.DB, appRow.id, requestedChannel)
    : canonicalPublicChannel(requestedChannel);
  const { results: rows } = await c.env.DB.prepare(
    `SELECT a.id AS app_id, a.slug, ch.slug AS channel,
            r.id AS release_id, r.revision, r.rollout_cohort_count,
            r.activated_at, r.channel_id,
            b.id AS build_id, b.artifact_mode, b.version_name, b.version_code,
            EXISTS (SELECT 1 FROM build_assets ba
                     WHERE ba.build_id = b.id AND ba.artifact_kind = 'installable') AS has_hosted_assets,
            e.id AS artifact_id, e.raw_sha256, e.raw_size_bytes,
            e.gzip_sha256, e.gzip_size_bytes
     FROM apps a
     JOIN channels ch ON ch.app_id = a.id
     JOIN releases r ON r.app_id = a.id AND r.channel_id = ch.id
       AND r.product_type = 'cli-binary' AND r.hidden = 0
       AND ((?5 IS NULL AND r.status = 'active')
        OR (?5 IS NOT NULL AND r.status IN ('active', 'superseded')))
     JOIN release_scopes s ON s.release_id = r.id
       AND s.scope_type = 'full' AND s.scope_value = 'all'
     JOIN builds b ON b.id = r.build_id AND b.status = 'succeeded'
     LEFT JOIN external_build_targets e ON e.build_id = b.id AND e.target = ?3
     WHERE a.slug = ?1
       AND (r.availability_at IS NULL OR r.availability_at <= ?4)
       AND ((?5 IS NULL AND ch.slug = ?2) OR ?5 IS NOT NULL)
       AND (?5 IS NULL OR b.version_name = ?5)
     ORDER BY CASE WHEN ch.slug = 'main' THEN 0 ELSE 1 END,
              CASE WHEN r.status = 'active' THEN 0 ELSE 1 END,
              r.activated_at DESC, r.id ASC`,
  ).bind(slug, channel, target, Date.now(), requestedVersion).all<{
    app_id: string; slug: string; channel: string;
    release_id: string; revision: number; rollout_cohort_count: number | null;
    activated_at: number; channel_id: string;
      build_id: string;
      artifact_mode: string | null;
      has_hosted_assets: number;
    version_name: string; version_code: number; artifact_id: string;
    raw_sha256: string | null; raw_size_bytes: number | null;
    gzip_sha256: string | null; gzip_size_bytes: number | null;
  }>();
  if (rows.length === 0) return c.json({ error: "no active release for target", code: "UPDATE_NO_COMPATIBLE_ARTIFACT" }, 404);
  // Contract for pinned requests (`?version=`).
  //
  // The channel filter is intentionally not applied: the predicate above
  // (`((?5 IS NULL AND ch.slug = ?2) OR ?5 IS NOT NULL)`) drops it, and the CASE
  // ordering prefers `main`. Pinning asks about a version, not about a channel,
  // so the lookup collects candidates by version/target across every eligible
  // channel and then decides between them here. Do not "fix" this by re-adding a
  // channel filter: that would narrow this contract and break pinning a build
  // that lives on another channel (for example a feature-channel build).
  //
  // Resolution, given the collected candidates:
  //   - more than one row: the artifact identity set (version_name, target,
  //     raw size, raw sha256) must collapse to exactly one member, otherwise
  //     divergent bytes are reachable for one version and the request fails
  //     closed with UPDATE_IDENTITY_CONFLICT. Byte-identical duplicates are
  //     fine and resolve to the first row by the ordering above.
  //   - exactly one row: it is used as-is. There is nothing to compare against,
  //     so no cross-row identity check runs. (This is an implementation
  //     precondition rather than an observable response shape: the query still
  //     enumerates every eligible channel, it just happens to match one.)
  // The per-row integrity checks below (sha256 shape, size bounds, rollout) are
  // separate from that comparison and always run.
  if (requestedVersion && rows.length > 1) {
    const identities = new Set(rows.map((row) =>
      `${row.version_name}:${target}:${row.raw_size_bytes}:${row.raw_sha256}`
    ));
    if (identities.size > 1) {
      return c.json({ error: "pinned version has divergent artifact identities across channels", code: "UPDATE_IDENTITY_CONFLICT" }, 409);
    }
  }
  const row = rows[0]!;
    // A hosted build has no external_build_targets row, so the LEFT JOIN above leaves the
    // declared identity null. Resolve it through the shared resolver — the same function
    // /latest uses — which is what keeps the two surfaces from disagreeing about where a
    // build's bytes live. External builds keep their declared identity verbatim.
    if (row.raw_sha256 === null || row.raw_size_bytes === null) {
      const resolved = (await resolveBuildAssetIdentities(c.env, row.slug, row.build_id,
        { artifactMode: row.artifact_mode, hasHostedAssets: row.has_hosted_assets === 1 },
        { primaryOnly: true }))
        .filter((a) => targetMatches(a.platform, a.arch, target));
      if (resolved.length === 0) {
        return c.json({ error: "no active release for target", code: "UPDATE_NO_COMPATIBLE_ARTIFACT" }, 404);
      }
      row.raw_sha256 = resolved[0]!.sha256;
      row.raw_size_bytes = resolved[0]!.size_bytes;
      row.artifact_id = resolved[0]!.target;
    }
  if (!/^[a-f0-9]{64}$/u.test(row.raw_sha256) || !Number.isSafeInteger(row.raw_size_bytes) || row.raw_size_bytes < 0) {
    return c.json({ error: "active artifact integrity metadata is invalid", code: "UPDATE_IDENTITY_DRIFT" }, 409);
  }
  if (!rolloutIncludes(row.release_id, row.rollout_cohort_count, deviceId)) {
    return c.json({ update_available: false, current_version: currentVersion, checked_at: Date.now() });
  }
  const relation = compareStrictSemver(row.version_name, currentVersion);
  if (relation === null) return c.json({ error: "published version is not semver", code: "UPDATE_RESPONSE_INVALID" }, 500);
  if (relation === 0) return c.json({ update_available: false, current_version: currentVersion, latest_version: row.version_name, checked_at: Date.now() });
  const origin = requestOrigin(c);
  // Advertise only a complete attested representation of this same build target.
  // An absent/incomplete optional representation leaves the canonical raw route usable.
  // Advertise only complete attested representations of this same target. Both are OPTIONAL
  // by contract: an app that has neither must still get a normal answer, so a miss omits the
  // field rather than failing the check. (The download surface is stricter: a `.gz` request
  // for a missing gzip is a 4xx, never a silent raw body - see external_dl.ts.)
  //
  // External builds declare these on external_build_targets; hosted builds carry them as
  // sibling rows in build_assets (variant=gzip / photon-wasm). Both must answer with the
  // same shape, so prefer the declared columns and fall back to the hosted rows.
  let gzipSidecar = typeof row.gzip_sha256 === "string" && /^[a-f0-9]{64}$/u.test(row.gzip_sha256)
    && typeof row.gzip_size_bytes === "number" && Number.isSafeInteger(row.gzip_size_bytes) && row.gzip_size_bytes > 0
    ? { sha256: row.gzip_sha256, size_bytes: row.gzip_size_bytes }
    : undefined;
  // Hosted sidecars are advertised only when the build DECLARES hosted placement. Reading the
  // mode rather than the presence of rows matters while a build is being migrated: rows for it
  // can exist before the placement flips, and advertising them early would tell a client to
  // fetch a representation the download path is (correctly) still serving as external. The
  // download 302 and this response must agree about which representation exists, so both read
  // the same declared column.
  const hostedSidecars = usesHostedAssets(row.artifact_mode, row.has_hosted_assets === 1);
  if (!gzipSidecar && hostedSidecars && row.build_id) {
    gzipSidecar = (await resolveHostedSidecar(c.env, row.build_id, target, "gzip")) ?? undefined;
  }
  // The pinned `.gz` suffix is the addressing form the external branch has always used, so a
  // hosted gzip is published the same way rather than through a new entry point.
  const gzip = gzipSidecar
    ? { ...gzipSidecar,
      download_url: `${origin}/dl/${encodeURIComponent(slug)}/releases/${encodeURIComponent(row.release_id)}/${encodeURIComponent(target)}.gz` }
    : undefined;
  // A sidecar is reachable only through `?kind=`. The URL must carry it, or a caller following
  // the link would hit the no-kind branch and receive the primary binary instead.
  const wasmSidecar = hostedSidecars && row.build_id
    ? await resolveHostedSidecar(c.env, row.build_id, target, "photon-wasm")
    : null;
  const photonWasm = wasmSidecar
    ? { ...wasmSidecar,
      download_url: `${origin}/dl/${encodeURIComponent(slug)}/releases/${encodeURIComponent(row.release_id)}/${encodeURIComponent(target)}?kind=photon-wasm` }
    : undefined;
  return c.json({
    update_available: true,
    app: { id: row.app_id, slug: row.slug },
    release: {
      id: row.release_id, revision: row.revision, channel: row.channel,
      channel_id: row.channel_id, version: row.version_name,
      version_code: row.version_code,
      version_relation: relation > 0 ? "upgrade" : "downgrade",
      published_at: row.activated_at,
      // Canonical public "what's new" page for this version.
      page_url: `${origin}/apps/${encodeURIComponent(slug)}/v/${encodeURIComponent(row.version_name)}`,
    },
    artifact: {
      id: row.artifact_id, platform, arch,
      size_bytes: row.raw_size_bytes, sha256: row.raw_sha256,
      download_url: `${origin}/dl/${encodeURIComponent(slug)}/releases/${encodeURIComponent(row.release_id)}/${encodeURIComponent(target)}`,
      ...(gzip ? { gzip } : {}),
      ...(photonWasm ? { photon_wasm: photonWasm } : {}),
    },
  });
}

type PublicCliVersionRow = {
  app_id: string;
  slug: string;
  app_platform: string;
  release_id: string;
  release_status: "active" | "superseded";
  activated_at: number;
  build_id: string;
  version_name: string;
  version_code: number;
  raw_sha256: string | null;
  raw_size_bytes: number | null;
  artifact_mode: string | null;
  has_hosted_assets: number;
};

const CLI_VERSION_INDEX_ROW_CAP = 1000;
const CLI_VERSION_INDEX_DEFAULT_LIMIT = 20;
const CLI_VERSION_INDEX_MAX_LIMIT = 100;

/**
 * List exact CLI-binary versions that remain installable for one public
 * channel and machine target. This is the authoritative counterpart to the
 * single-result `/updates/check` selector: active and superseded releases are
 * admitted only at universal rollout, while partial-rollout and
 * draft/cancelled/hidden/future rows stay invisible.
 *
 * The response is intentionally release-metadata only. Exact downloads still
 * resolve through `/updates/check?...&version=<semver>`, which applies the same
 * status and artifact-identity gates before returning a release-bound URL.
 */
export async function handlePublicCliBinaryVersions(c: Context<{ Bindings: Env }>) {
  const slug = c.req.param("slug") ?? "";
  const requestedChannel = c.req.query("channel") ?? "main";
  const platform = c.req.query("platform") ?? "";
  const arch = c.req.query("arch") ?? "";
  const target = `${platform}-${arch}`;
  const rawLimit = c.req.query("limit");
  const limit = rawLimit === undefined ? CLI_VERSION_INDEX_DEFAULT_LIMIT : Number(rawLimit);

  if (!slug) {
    return c.json({ error: "slug required", code: "slug_required" }, 400);
  }
  if (!/^[a-z0-9]+$/u.test(platform) || !/^[a-z0-9_]+$/u.test(arch)) {
    return c.json(
      { error: "platform and arch are required", code: "VERSIONS_TARGET_INVALID" },
      400,
    );
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > CLI_VERSION_INDEX_MAX_LIMIT) {
    return c.json(
      {
        error: `limit must be an integer from 1 to ${CLI_VERSION_INDEX_MAX_LIMIT}`,
        code: "VERSIONS_LIMIT_INVALID",
      },
      400,
    );
  }

  const app = await c.env.DB.prepare(
    "SELECT id, slug, platform FROM apps WHERE slug = ?1",
  ).bind(slug).first<{ id: string; slug: string; platform: string }>();
  if (!app) {
    return c.json({ error: `app '${slug}' not found`, code: "app_not_found" }, 404);
  }
  const channelRow = await c.env.DB.prepare(
    `SELECT id, slug FROM channels WHERE app_id = ?1 AND slug IN (?2, ?3)
     ORDER BY slug = ?2 DESC LIMIT 1`,
  ).bind(
    app.id,
    requestedChannel,
    PUBLIC_CHANNEL_ALIASES[requestedChannel] ?? requestedChannel,
  ).first<{ id: string; slug: string }>();
  if (!channelRow) {
    return c.json(
      { error: `channel '${requestedChannel}' not found for app '${slug}'`, code: "channel_not_found" },
      404,
    );
  }

  const { results: rows } = await c.env.DB.prepare(
    `SELECT a.id AS app_id, a.slug, a.platform AS app_platform,
            r.id AS release_id, r.status AS release_status,
            r.activated_at,
            b.id AS build_id, b.version_name, b.version_code, b.artifact_mode,
            EXISTS (SELECT 1 FROM build_assets ba
                     WHERE ba.build_id = b.id AND ba.artifact_kind = 'installable') AS has_hosted_assets,
            e.raw_sha256, e.raw_size_bytes
     FROM apps a
     JOIN channels ch ON ch.app_id = a.id
     JOIN releases r ON r.app_id = a.id AND r.channel_id = ch.id
       AND r.product_type = 'cli-binary'
       AND r.status IN ('active', 'superseded')
       AND r.hidden = 0
       AND (r.rollout_cohort_count IS NULL OR r.rollout_cohort_count >= 100)
     JOIN builds b ON b.id = r.build_id AND b.status = 'succeeded'
     LEFT JOIN external_build_targets e ON e.build_id = b.id AND e.target = ?3
     WHERE a.id = ?1 AND ch.id = ?2
       AND (r.availability_at IS NULL OR r.availability_at <= ?4)
       AND EXISTS (
         SELECT 1 FROM release_scopes s
         WHERE s.release_id = r.id
           AND s.scope_type = 'full' AND s.scope_value = 'all'
       )
     ORDER BY r.activated_at DESC, r.id ASC
     LIMIT ?5`,
  ).bind(app.id, channelRow.id, target, Date.now(), CLI_VERSION_INDEX_ROW_CAP + 1)
    .all<PublicCliVersionRow>();

  if (rows.length > CLI_VERSION_INDEX_ROW_CAP) {
    return c.json(
      { error: "version index exceeds the bounded public read", code: "VERSION_INDEX_TOO_LARGE" },
      409,
    );
  }

  const byVersion = new Map<string, PublicCliVersionRow>();
  for (const row of rows) {
      // Hosted builds arrive with a null declared identity: they have no
      // external_build_targets row. Resolve them through the same shared resolver the other
      // public surfaces use, so this index cannot disagree with /latest or /updates/check.
      if (row.raw_sha256 === null || row.raw_size_bytes === null) {
        const resolved = (await resolveBuildAssetIdentities(c.env, row.slug, row.build_id,
        { artifactMode: row.artifact_mode, hasHostedAssets: row.has_hosted_assets === 1 },
        { primaryOnly: true }))
          .filter((a) => targetMatches(a.platform, a.arch, target));
        if (resolved.length === 0) continue;
        row.raw_sha256 = resolved[0]!.sha256;
        row.raw_size_bytes = resolved[0]!.size_bytes;
      }
    if (
      !parseStrictSemver(row.version_name)
      || !Number.isSafeInteger(row.version_code)
      || row.version_code < 0
      || !/^[a-f0-9]{64}$/u.test(row.raw_sha256)
      || !Number.isSafeInteger(row.raw_size_bytes)
      || row.raw_size_bytes < 0
      || !Number.isSafeInteger(row.activated_at)
      || row.activated_at < 0
      || !Number.isFinite(new Date(row.activated_at).valueOf())
    ) {
      return c.json(
        { error: `published ${row.version_name} has invalid release identity`, code: "VERSION_IDENTITY_DRIFT" },
        409,
      );
    }
    const prior = byVersion.get(row.version_name);
    if (prior) {
      if (
        prior.raw_sha256 !== row.raw_sha256
        || prior.raw_size_bytes !== row.raw_size_bytes
        || prior.version_code !== row.version_code
      ) {
        return c.json(
          { error: `published ${row.version_name} has divergent target identities`, code: "VERSION_IDENTITY_CONFLICT" },
          409,
        );
      }
      if (prior.release_status === "superseded" && row.release_status === "active") {
        byVersion.set(row.version_name, row);
      }
      continue;
    }
    byVersion.set(row.version_name, row);
  }

  const versions = [...byVersion.values()]
    .sort((left, right) => {
      if (left.activated_at !== right.activated_at) return right.activated_at - left.activated_at;
      return left.release_id.localeCompare(right.release_id);
    });
  const selected = versions.slice(0, limit);

  return c.json({
    schema_version: 1,
    app: { id: app.id, slug: app.slug, platform: app.platform },
    channel: channelRow.slug,
    target: { platform, arch },
    truncated: versions.length > selected.length,
    versions: selected.map((row) => ({
      version: row.version_name,
      version_code: row.version_code,
      status: row.release_status,
      published_at: row.activated_at,
      release_id: row.release_id,
      sha256: row.raw_sha256,
      size_bytes: row.raw_size_bytes,
    })),
  });
}

/** Fraction of the full APK a patch must beat to be worth offering. */
const DELTA_MAX_SIZE_RATIO = 0.7;

/** Patch algorithms the server knows how to offer. */
const KNOWN_DELTA_ALGORITHMS = new Set([
  "archive-patcher-v1",
  "archive-patcher-v1+gzip",
  "archive-patcher-v1+xz",
  // archive-patcher container with a Zucchini delta inside (Android SDK 0.16.0+).
  "archive-patcher-zucchini-v1+xz",
]);

/**
 * What a client that sends no X-Hands-Delta-Algorithms understands: SDKs up to
 * 0.14.x gunzip a `+gzip` patch and apply anything else as raw, so an xz patch
 * must never reach them.
 */
const LEGACY_DELTA_ALGORITHMS: ReadonlySet<string> = new Set([
  "archive-patcher-v1",
  "archive-patcher-v1+gzip",
]);

/**
 * Delta algorithms the client declared (X-Hands-Delta-Algorithms header or
 * `delta_algorithms` query, comma-separated). Absent or blank means a legacy
 * client; unknown values are ignored.
 */
export function parseDeltaAlgorithms(raw: string | null | undefined): ReadonlySet<string> {
  const declared = (raw ?? "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter((value) => value.length > 0);
  if (declared.length === 0) return LEGACY_DELTA_ALGORITHMS;
  return new Set(declared.filter((value) => KNOWN_DELTA_ALGORITHMS.has(value)));
}

/**
 * SHA-256 of the client's installed APK (X-Hands-Installed-Sha256 header or
 * `installed_sha256` query, Android SDK 0.16.2+), lower-cased; null when absent
 * or not 64 hex characters.
 */
export function parseInstalledSha256(raw: string | null | undefined): string | null {
  const value = (raw ?? "").trim();
  return /^[0-9a-fA-F]{64}$/u.test(value) ? value.toLowerCase() : null;
}

/** Universal APKs carry no arch; older uploads spelled it `universal`, `any` or "". */
function normalizedPatchArch(arch: string | null | undefined): string | null {
  const trimmed = arch?.trim() ?? "";
  return trimmed === "" || trimmed === "universal" || trimmed === "any" ? null : trimmed;
}

export interface DeltaPatchCandidate {
  /** build_assets.id; addresses the patch through the release-bound assets route. */
  id?: string;
  r2_key: string;
  size_bytes: number;
  arch: string | null;
  algorithm: string | null;
  target_sha256: string | null;
  /** Source APK hash (lower-case), null on patches stored before it was recorded. */
  from_sha256: string | null;
  /** Source APK arch (null = universal); meaningful only when from_arch_known. */
  from_arch: string | null;
  from_arch_known: number;
}

/**
 * The patch to offer among a build's patches from the client's version code.
 *
 * One version code can ship as several APKs (universal and arm64-v8a), and a
 * patch applies only to the exact APK it was made from (metadata from_sha256).
 *  - With the installed APK's hash: a patch from that APK first; a patch from
 *    a different APK never; a patch with no recorded source after those.
 *  - Without it (SDKs before 0.16.2): a patch from an APK of the offered
 *    asset's arch first (a device usually stays on one ABI type), then patches
 *    with no recorded source, then the rest. A wrong guess costs one patch
 *    download: the SDK verifies the result and falls back to the full APK.
 * Then, as before, an exact-arch patch over a universal one, then the smallest.
 */
export function chooseDeltaPatch(
  rows: DeltaPatchCandidate[],
  args: { arch: string | null; algorithms: ReadonlySet<string>; installedSha256: string | null },
): DeltaPatchCandidate | null {
  const offeredArch = normalizedPatchArch(args.arch);
  const sourceRank = (row: DeltaPatchCandidate): number => {
    if (args.installedSha256) {
      if (row.from_sha256 === args.installedSha256) return 0;
      return row.from_sha256 === null ? 1 : -1;
    }
    if (row.from_arch_known !== 1) return 1;
    return normalizedPatchArch(row.from_arch) === offeredArch ? 0 : 2;
  };
  const eligible = rows
    .filter((row) => args.algorithms.has(row.algorithm ?? "archive-patcher-v1"))
    .map((row) => ({ row, rank: sourceRank(row) }))
    .filter(({ rank }) => rank >= 0);
  eligible.sort((left, right) =>
    left.rank - right.rank
    || Number(right.row.arch === args.arch) - Number(left.row.arch === args.arch)
    || left.row.size_bytes - right.row.size_bytes);
  return eligible[0]?.row ?? null;
}

/** Android versions that read each compiled-profile format; a `.dm` in another format is ignored by Android. */
const DEX_METADATA_SDK_RANGE: Record<string, { min_sdk: number; max_sdk: number | null }> = {
  v0_1_5_s: { min_sdk: 31, max_sdk: null },
  v0_1_0_p: { min_sdk: 28, max_sdk: 30 },
};

/**
 * The dex metadata (`.dm`) files made from the offered APK, one per profile format. Matched by the
 * APK's hash: Android installs one made from another APK but compiles nothing.
 */
async function findDexMetadata(
  c: Context<{ Bindings: Env }>,
  args: { buildId: string; appSlug: string; releaseId: string | null; apkSha256: string; origin: string; ttl: number },
) {
  const rows = (await c.env.DB.prepare(
    `SELECT id, r2_key, variant, size_bytes, lower(file_hash) AS sha256
     FROM build_assets
     WHERE build_id = ?1
       AND artifact_kind = 'dex-metadata' AND filetype = 'dm'
       AND file_hash IS NOT NULL
       AND lower(json_extract(metadata_json, '$.apk_sha256')) = lower(?2)
     ORDER BY variant DESC`,
  )
    .bind(args.buildId, args.apkSha256)
    .all<{ id: string; r2_key: string; variant: string | null; size_bytes: number; sha256: string }>()).results ?? [];
  const offers = [];
  for (const row of rows) {
    const range = DEX_METADATA_SDK_RANGE[row.variant ?? ""];
    if (!range) continue;
    offers.push({
      profile_format: row.variant!,
      ...range,
      download_url: args.releaseId
        ? releaseAssetUrl(args.origin, args.appSlug, args.releaseId, row.id)
        : await generateSignedR2Url(c.env, row.r2_key, args.ttl, args.origin),
      size_bytes: row.size_bytes,
      sha256: row.sha256,
    });
  }
  return offers;
}

/**
 * Find a delta-patch asset on the target build that upgrades the client's
 * installed version for its arch, returning a signed offer only when the patch
 * is small enough to be a win. Patch assets carry
 * metadata_json = {from_version_code, to_version_code, algorithm, target_sha256,
 * from_sha256?, from_arch?}. A build may hold one patch per algorithm and
 * source APK; chooseDeltaPatch picks the one offered.
 */
async function findDeltaPatch(
  c: Context<{ Bindings: Env }>,
  args: {
    buildId: string;
    appSlug: string;
    releaseId: string | null;
    fromVersionCode: number;
    arch: string | null;
    fullSizeBytes: number;
    origin: string;
    ttl: number;
    deviceId: string | null;
    platform: string | null;
    channel: string | null;
    algorithms: ReadonlySet<string>;
    installedSha256: string | null;
  },
): Promise<{
  from_version_code: number;
  algorithm: string;
  download_url: string;
  size_bytes: number;
  target_sha256: string | null;
  from_sha256: string | null;
} | null> {
  // Server-side feature gate for the delta *offer*: only offer deltas when the
  // `delta_updates` feature flag is enabled for this app + device. This allows
  // per-device targeting (enable delta for one test device before an app-wide
  // rollout). Delta *generation* stays gated by apps.delta_updates_enabled
  // (routes/delta.ts) — generation has no device context. When the gate is off,
  // no `patch` field is returned at all, so the client just gets the full APK.
  const app = await c.env.DB.prepare(
    `SELECT a.id AS app_id
     FROM builds b JOIN apps a ON a.id = b.app_id
     WHERE b.id = ?1`,
  )
    .bind(args.buildId)
    .first<{ app_id: string }>();
  if (!app) return null;
  const enabled = await isFeatureEnabled(c.env.DB, "delta_updates", {
    appId: app.app_id,
    deviceId: args.deviceId,
    platform: args.platform,
    channel: args.channel,
  });
  if (!enabled) return null;

  if (args.algorithms.size === 0) return null;

  const rows = (await c.env.DB.prepare(
    `SELECT id, r2_key, size_bytes, arch,
            json_extract(metadata_json, '$.algorithm') AS algorithm,
            json_extract(metadata_json, '$.target_sha256') AS target_sha256,
            lower(json_extract(metadata_json, '$.from_sha256')) AS from_sha256,
            json_extract(metadata_json, '$.from_arch') AS from_arch,
            CASE WHEN json_type(metadata_json, '$.from_arch') IS NULL THEN 0 ELSE 1 END AS from_arch_known
     FROM build_assets
     WHERE build_id = ?1
       AND artifact_kind = 'delta-patch'
       AND CAST(json_extract(metadata_json, '$.from_version_code') AS INTEGER) = ?2
       AND (arch = ?3 OR arch IS NULL)
     ORDER BY (arch = ?4) DESC, size_bytes ASC`,
  )
    .bind(args.buildId, args.fromVersionCode, args.arch, args.arch)
    .all<DeltaPatchCandidate>()).results ?? [];
  const row = chooseDeltaPatch(rows, args);
  if (!row) return null;
  // Only a win if it's meaningfully smaller than the full download.
  if (row.size_bytes > args.fullSizeBytes * DELTA_MAX_SIZE_RATIO) return null;
  return {
    from_version_code: args.fromVersionCode,
    algorithm: row.algorithm ?? "archive-patcher-v1",
    // Release-bound and non-expiring, like the full asset; signed only without a release id.
    download_url: row.id && args.releaseId
      ? releaseAssetUrl(args.origin, args.appSlug, args.releaseId, row.id)
      : await generateSignedR2Url(c.env, row.r2_key, args.ttl, args.origin),
    size_bytes: row.size_bytes,
    target_sha256: row.target_sha256,
    from_sha256: row.from_sha256,
  };
}

/**
 * Changelog may be plain text (legacy, treated as en) or a JSON object of
 * BCP-47-ish keys ({"en": "...", "zh-CN": "..."}). Resolve to the closest
 * language, falling back en -> first available.
 */
/**
 * Minimal, safe markdown for changelogs on public pages: escapes HTML first,
 * then supports "- " bullet lists, **bold**, `code`, and paragraphs. No raw
 * HTML, images, or links pass through.
 */
export function changelogToHtml(raw: string): string {
  const escape = (t: string) =>
    t
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;");
  // Code spans first, so a `*` inside one (`policy/*.hcl`) can't end a bold
  // run; bold may then wrap code and other text.
  const inline = (t: string) => {
    const codes: string[] = [];
    const held = t.replaceAll("\u0000", "").replace(/`([^`]+)`/g, (_m, code: string) => `\u0000${codes.push(code) - 1}\u0000`);
    return escape(held)
      .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
      .replace(/\u0000(\d+)\u0000/g, (_m, i: string) => `<code>${escape(codes[Number(i)] ?? "")}</code>`);
  };
  const lines = raw.split(/\r?\n/);
  const out: string[] = [];
  let list: string[] = [];
  const flushList = () => {
    if (list.length > 0) {
      out.push(`<ul>${list.map((li) => `<li>${li}</li>`).join("")}</ul>`);
      list = [];
    }
  };
  for (const line of lines) {
    const trimmed = line.trim();
    const heading = /^#{1,6}\s+(.+)$/.exec(trimmed);
    if (heading) {
      // Release notes sit under the version heading: every level renders as
      // one small section heading.
      flushList();
      out.push(`<h4>${inline((heading[1] ?? "").replace(/\s+#+$/, ""))}</h4>`);
    } else if (trimmed.startsWith("- ") || trimmed.startsWith("* ")) {
      list.push(inline(trimmed.slice(2)));
    } else if (trimmed.length === 0) {
      flushList();
    } else {
      flushList();
      out.push(`<p>${inline(trimmed)}</p>`);
    }
  }
  flushList();
  return out.join("");
}

export function resolveChangelog(raw: string | null, lang: string | null): string | null {
  return resolveReleaseNote(raw, lang);
}

export function requestedLang(c: Context<{ Bindings: Env }>): string | null {
  // `query` is guarded because requestedLang is now called from several public
  // handlers (share/history) whose contexts may not expose the query accessor.
  const fromQuery = typeof c.req.query === "function" ? c.req.query("lang") : null;
  const explicit = fromQuery ?? c.req.header("X-Hands-Lang") ?? c.req.header("X-Quiver-Lang");
  if (explicit) return explicit;
  const accept = c.req.header("accept-language");
  if (!accept) return null;
  return accept.split(",")[0]?.trim().split(";")[0] ?? null;
}

function splitPlatformArch(value: string | null): {
  platform: string | null;
  arch: string | null;
} {
  if (!value) return { platform: null, arch: null };
  const knownPlatforms = ["android", "darwin", "win32", "linux", "ios"];
  for (const platform of knownPlatforms) {
    if (value === platform) return { platform, arch: null };
    const prefix = `${platform}-`;
    if (value.startsWith(prefix)) {
      return { platform, arch: value.slice(prefix.length) || null };
    }
  }
  return { platform: value, arch: null };
}

function effectiveClientPlatform(c: Context<{ Bindings: Env }>): string | null {
  const explicit =
    c.req.header("X-Hands-Client-Platform") ?? c.req.header("X-Quiver-Client-Platform") ??
    c.req.query("client_platform");
  if (explicit) return explicit;
  const platform = c.req.query("platform");
  const arch = c.req.query("arch") ?? c.req.header("X-Hands-Client-Arch") ?? c.req.header("X-Quiver-Client-Arch");
  if (platform && arch) return `${platform}-${arch}`;
  return platform ?? null;
}

export function matchesScope(
  scopeType: string,
  scopeValue: string,
  cohort: string | null,
  clientPlatform: string | null,
  clientIp: string | null,
  deviceGroupIds: ReadonlySet<string>,
): boolean {
  switch (scopeType) {
    case "full":
      return true;
    case "user_cohort":
      return !!cohort && scopeValue === cohort;
    case "device_group":
      return deviceGroupIds.has(scopeValue);
    case "platform": {
      if (!clientPlatform) return false;
      const tokens = scopeValue.split(",").map((s) => s.trim());
      return tokens.includes(clientPlatform);
    }
    case "ip_range": {
      if (!clientIp) return false;
      return cidrContains(scopeValue, clientIp);
    }
    default:
      return false;
  }
}

/**
 * Lightweight CIDR containment check (IPv4 only for v1).
 * Returns true if `clientIp` falls inside `cidr` (e.g. "10.0.0.0/8").
 */
function cidrContains(cidr: string, clientIp: string): boolean {
  const [base, maskStr] = cidr.split("/");
  if (!base || !maskStr) return false;
  const mask = Number(maskStr);
  if (!Number.isFinite(mask) || mask < 0 || mask > 32) return false;
  const baseNum = ipToInt(base);
  const ipNum = ipToInt(clientIp);
  if (baseNum === null || ipNum === null) return false;
  if (mask === 0) return true;
  const maskBits = (~0 << (32 - mask)) >>> 0;
  return (baseNum & maskBits) === (ipNum & maskBits);
}

function ipToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let acc = 0;
  for (const p of parts) {
    const n = Number(p);
    if (!Number.isFinite(n) || n < 0 || n > 255) return null;
    acc = (acc << 8) | n;
  }
  return acc >>> 0;
}

async function buildFallbackRelease(
  c: Context<{ Bindings: Env }>,
  appSlug: string,
  candidateIds: string[],
  winner: ScopedResolution,
  productType: string | null,
): Promise<{
  build: { version: string; version_code: number; platform: string };
  assets: Array<{ platform: string; download_url: string }>;
} | null> {
  if (candidateIds.length === 0) return null;
  // Look for a `full` match in the same candidate set, excluding the winner.
  const fallbackSql = productType
    ? `SELECT r.id AS release_id, r.build_id, r.product_type,
              s.scope_type, s.scope_value
       FROM releases r
       JOIN release_scopes s ON s.release_id = r.id
       WHERE r.id IN (${candidateIds.map(() => "?").join(",")})
         AND r.id != ?
         AND s.scope_type = 'full' AND s.scope_value = 'all'
       ORDER BY COALESCE(r.activated_at, r.created_at) DESC, r.id ASC
       LIMIT 1`
    : `SELECT r.id AS release_id, r.build_id, r.product_type,
              s.scope_type, s.scope_value
       FROM releases r
       JOIN release_scopes s ON s.release_id = r.id
       WHERE r.id IN (${candidateIds.map(() => "?").join(",")})
         AND r.id != ?
         AND s.scope_type = 'full' AND s.scope_value = 'all'
       ORDER BY COALESCE(r.activated_at, r.created_at) DESC, r.id ASC
       LIMIT 1`;
  const stmt = c.env.DB.prepare(fallbackSql);
  const params = productType
    ? [...candidateIds, winner.release_id]
    : [...candidateIds, winner.release_id];
  const fb = await stmt.bind(...params).first<{
    release_id: string;
    build_id: string;
    product_type: string;
  }>();
  if (!fb) return null;
  const fbBuild = await c.env.DB.prepare(
    `SELECT version_name, version_code, artifact_mode,
            EXISTS (SELECT 1 FROM build_assets ba
                     WHERE ba.build_id = builds.id AND ba.artifact_kind = 'installable') AS has_hosted_assets
       FROM builds WHERE id = ?1`,
  )
    .bind(fb.build_id)
    .first<{ version_name: string; version_code: number; artifact_mode: string | null; has_hosted_assets: number }>();
  if (!fbBuild) return null;
  const fbAssets = await c.env.DB.prepare(
    `SELECT platform, arch, variant, filetype, size_bytes, file_hash, r2_key
     FROM build_assets
     WHERE build_id = ?1 AND artifact_kind = 'installable'
     LIMIT 5`,
  )
    .bind(fb.build_id)
    .all<{
      platform: string;
      arch: string | null;
      variant: string | null;
      filetype: string;
      size_bytes: number;
      file_hash: string;
      r2_key: string;
    }>();
  const ttl = Number(c.env.SIGNED_URL_TTL_SECONDS ?? "3600");
  const origin = publicRequestOrigin(c);
  const fbHosted = usesHostedAssets(fbBuild.artifact_mode, fbBuild.has_hosted_assets === 1);
  const urls = await Promise.all(
    fbAssets.results.map(async (a) => ({
      platform: a.platform,
      // Same policy as the winner's assets: a URL that does not expire when `/dl` serves it.
      // Only for a build /dl treats as hosted; otherwise /dl takes its external branch.
      download_url: fbHosted
        ? await latestAssetDownloadUrl(c.env, origin, appSlug, fb.release_id, fb.build_id, {
        platform: a.platform,
        arch: a.arch,
        variant: a.variant,
        filetype: a.filetype,
        size_bytes: a.size_bytes,
        sha256: a.file_hash,
        target: a.arch === null ? `${a.platform}-` : `${a.platform}-${a.arch}`,
        r2_key: a.r2_key,
      }, ttl)
        : await generateSignedR2Url(c.env, a.r2_key, ttl, origin),
    })),
  );
  return {
    build: {
      version: fbBuild.version_name,
      version_code: fbBuild.version_code,
      platform: fb.product_type,
    },
    assets: urls,
  };
}

export async function generateSignedR2Url(
  env: Env,
  key: string,
  ttlSeconds: number,
  origin?: string,
): Promise<string> {
  const expires = Math.floor(Date.now() / 1000) + ttlSeconds;
  const sig = await signDownloadUrl(env, key, expires);
  const path = `${PUBLIC_DOWNLOAD_PREFIX}/${encodeURIComponent(key)}?expires=${expires}&sig=${sig}`;
  return origin ? new URL(path, origin).toString() : path;
}

const INTERNAL_DOWNLOAD_PREFIX = "/internal/r2";

/**
 * Sign an internal R2 fetch URL (same HMAC scheme as the public one, different
 * path + no release-status gate). Used by the delta-patch container to fetch
 * source APKs from R2 by key — the request body to the container stays tiny
 * (two URLs) instead of pushing tens of MB of APK bytes through container.fetch.
 */
export async function generateInternalR2Url(
  env: Env,
  key: string,
  ttlSeconds: number,
  origin?: string,
): Promise<string> {
  const expires = Math.floor(Date.now() / 1000) + ttlSeconds;
  const sig = await signDownloadUrl(env, key, expires);
  const path = `${INTERNAL_DOWNLOAD_PREFIX}/${encodeURIComponent(key)}?expires=${expires}&sig=${sig}`;
  return origin ? new URL(path, origin).toString() : path;
}

/**
 * Serve an R2 object by key given a valid HMAC signature. The signature (over
 * key+expiry with SIGNED_URL_SECRET) is the authorization — only the Worker can
 * mint one — so this serves any object regardless of release status, unlike the
 * public download. Internal use: the delta-patch container fetches source APKs.
 */
export async function handleInternalR2Download(c: Context<{ Bindings: Env }>) {
  const key = c.req.param("key");
  const expires = Number(c.req.query("expires"));
  const sig = c.req.query("sig") ?? "";
  if (!key) return c.json({ error: "key required" }, 400);
  if (!Number.isFinite(expires)) {
    return c.json({ error: "expires must be a unix timestamp" }, 400);
  }
  if (expires < Math.floor(Date.now() / 1000)) {
    return c.json({ error: "download URL expired" }, 403);
  }
  const expectedSig = await signDownloadUrl(c.env, key, expires);
  if (!sig || !constantTimeEqual(sig, expectedSig)) {
    return c.json({ error: "invalid download signature" }, 403);
  }
  const direct = await redirectToDownload(
    { env: c.env, ttlSeconds: Math.max(60, expires - Math.floor(Date.now() / 1000)) },
    { key, filetype: "bin", contentType: "application/octet-stream", contentDisposition: "attachment", size: 0, sha256: null },
    { audience: "private" },
  );
  if (direct) return direct;
  const object = await c.env.APK_BUCKET.get(key);
  if (!object) return c.json({ error: "object not found" }, 404);
  const headers = new Headers();
  headers.set("content-type", "application/octet-stream");
  headers.set("content-length", String(object.size));
  headers.set("cache-control", "private, max-age=0, no-store");
  return new Response(object.body, { headers });
}

function publicRequestOrigin(c: Context<{ Bindings: Env }>): string {
  return requestOrigin(c);
}

export async function handlePublicR2Download(c: Context<{ Bindings: Env }>) {
  const key = c.req.param("key");
  const expires = Number(c.req.query("expires"));
  const sig = c.req.query("sig") ?? "";
  if (!key) return c.json({ error: "key required", code: "key_required" }, 400);
  if (!Number.isFinite(expires)) {
    return c.json({ error: "expires must be a unix timestamp", code: "expires_invalid" }, 400);
  }
  if (expires < Math.floor(Date.now() / 1000)) {
    return c.json({ error: "download URL expired", code: "url_expired" }, 403);
  }
  const expectedSig = await signDownloadUrl(c.env, key, expires);
  if (!sig || !constantTimeEqual(sig, expectedSig)) {
    return c.json({ error: "invalid download signature", code: "invalid_signature" }, 403);
  }

  // `superseded` is included on purpose. The HMAC check above already proves this URL was
  // issued by us, so the signature IS the authorisation, and what it authorises is this
  // exact key. Excluding superseded releases made every share link 404 the moment a newer
  // version published, even though the object was still in R2: the share route checks the
  // object exists, then redirects here, and only this query rejected it. A historical
  // build staying downloadable is intended. Taking bytes down is a separate act -- cancelling
  // the release or deleting the object -- and rollback does neither: it only re-marks status.
  const asset = await c.env.DB.prepare(
    `SELECT ba.filetype, ba.size_bytes, ba.variant, ba.file_hash,
            b.version_name, b.version_code,
            a.slug AS app_slug
     FROM build_assets ba
     JOIN builds b ON b.id = ba.build_id
     JOIN apps a ON a.id = b.app_id
     JOIN releases r ON r.build_id = b.id
     WHERE ba.r2_key = ?1
       AND (
         ba.artifact_kind IN ('installable', 'desktop-manifest', 'desktop-archive')
         OR (ba.artifact_kind = 'delta-patch' AND ba.filetype IN ('patch', 'patch.xz', 'zpatch.xz'))
         OR (ba.artifact_kind = 'dex-metadata' AND ba.filetype = 'dm')
       )
       AND b.product_type != 'ios-simulator-qa' AND b.release_type != 'qa'
       AND r.product_type != 'ios-simulator-qa' AND r.release_type != 'qa'
       AND r.status IN ('active', 'draft', 'superseded')
     LIMIT 1`,
  )
    .bind(key)
    .first<{
      filetype: string;
      size_bytes: number;
      variant: string | null;
      file_hash: string | null;
      version_name: string;
      version_code: number;
      app_slug: string;
    }>();
  if (!asset) {
    // A content-addressed desktop bundle file. The signature proves this URL was minted
    // by the file route, which already checked the file belongs to a published manifest.
    const desktopFile = await serveSignedDesktopFile(c, key, expires);
    if (desktopFile) return desktopFile;
    // Not a build asset — the HMAC signature (key + expiry) already proves
    // this URL came from an authenticated presign call, so also serve
    // feedback attachments (task #123: agents fetch binaries via signed URL
    // because agent transports corrupt raw bytes).
    const attachment = await c.env.DB.prepare(
      `SELECT filename, content_type, size_bytes FROM feedback_attachments WHERE r2_key = ?1 LIMIT 1`,
    )
      .bind(key)
      .first<{ filename: string; content_type: string | null; size_bytes: number | null }>();
    if (!attachment) return c.json({ error: "asset not found", code: "object_not_found" }, 404);
    const direct = await redirectToDownload({ env: c.env }, { key, filetype: "bin",
      contentType: attachment.content_type ?? "application/octet-stream",
      contentDisposition: `attachment; filename*=UTF-8''${encodeURIComponent(attachment.filename)}`,
      size: attachment.size_bytes ?? 0, sha256: null }, { audience: "private" });
    if (direct) return direct;
    const object = await c.env.APK_BUCKET.get(key);
    if (!object) return c.json({ error: "object not found", code: "object_not_found" }, 404);
    const headers = new Headers();
    object.writeHttpMetadata(headers);
    headers.set("etag", object.httpEtag);
    headers.set("cache-control", "private, max-age=0, no-store");
    headers.set("content-type", attachment.content_type ?? "application/octet-stream");
    if (attachment.size_bytes != null) headers.set("content-length", String(attachment.size_bytes));
    headers.set(
      "content-disposition",
      `attachment; filename*=UTF-8''${encodeURIComponent(attachment.filename)}`,
    );
    return new Response(object.body, { headers });
  }

  const contentDisposition = contentDispositionForAsset(asset);
  // A file of a release `/dl` serves goes to its CDN copy (lib/downloads.ts); drafts, hidden
  // releases and QA builds keep the signed R2 redirect.
  const location = await downloadLocation(
    {
      env: c.env,
      method: c.req.method === "HEAD" ? "HEAD" : "GET",
      waitUntil: waitUntilOf(c),
      ttlSeconds: signedUrlTtlWithin(c.env, expires),
    },
    { key, filetype: asset.filetype, contentDisposition, size: asset.size_bytes, sha256: asset.file_hash },
    { audience: "release", surface: "signed-url" },
  );
  if (location?.via === "cdn") return c.redirect(location.url, 302);
  if (location) {
    const objectHead = await c.env.APK_BUCKET.head(key);
    if (!objectHead) return c.json({ error: "object not found", code: "object_not_found" }, 404);
    return c.redirect(location.url, 302);
  }

  const object = await c.env.APK_BUCKET.get(key);
  if (!object) return c.json({ error: "object not found", code: "object_not_found" }, 404);

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("etag", object.httpEtag);
  headers.set("cache-control", "private, max-age=0, no-store");
  headers.set("content-type", contentTypeForAsset(asset.filetype));
  headers.set("content-length", String(asset.size_bytes));
  headers.set("content-disposition", contentDisposition);
  return new Response(object.body, { headers });
}

/**
 * The release-bound URL of one stored file of a release's build:
 * `/dl/{slug}/releases/{releaseId}/assets/{assetId}`. It never expires: handleReleaseAssetDownload
 * decides at request time where the bytes come from (the CDN copy or a fresh signed R2 URL),
 * so a client may queue it or retry it hours later. Used for files `/dl/.../{target}` cannot
 * address: delta patches, dex metadata, desktop update manifests and archives, and installer downloads.
 */
export function releaseAssetUrl(origin: string, appSlug: string, releaseId: string, assetId: string): string {
  return `${origin}/dl/${encodeURIComponent(appSlug)}/releases/${encodeURIComponent(releaseId)}/assets/${encodeURIComponent(assetId)}`;
}

/**
 * GET /dl/:slug/releases/:releaseId/assets/:assetId — one file of a release `/dl` serves by id
 * (PUBLIC_RELEASE_PREDICATE: active, or superseded and neither hidden nor QA; never a QA
 * build or release, as on `/public/r2`), limited to the kinds `/public/r2` serves for releases: installables, desktop manifests and archives,
 * delta patches and dex metadata. Answers with a redirect made now, so the URL itself never expires.
 */
export async function handleReleaseAssetDownload(c: Context<{ Bindings: Env }>) {
  const slug = c.req.param("slug") ?? "";
  const releaseId = c.req.param("releaseId") ?? "";
  const assetId = c.req.param("assetId") ?? "";
  if (!slug || !releaseId || !assetId) return c.json({ error: "invalid download parameters" }, 400);
  const asset = await c.env.DB.prepare(
    `SELECT ba.r2_key, ba.filetype, ba.size_bytes, ba.variant, ba.file_hash,
            b.version_name, b.version_code, a.slug AS app_slug, ch.slug AS channel_slug
       FROM releases r
       JOIN apps a ON a.id = r.app_id
       JOIN builds b ON b.id = r.build_id
       JOIN build_assets ba ON ba.build_id = b.id
       LEFT JOIN channels ch ON ch.id = r.channel_id
      WHERE a.slug = ?1 AND r.id = ?2 AND ba.id = ?3
        AND ${PUBLIC_RELEASE_PREDICATE}
        AND b.product_type != 'ios-simulator-qa' AND b.release_type != 'qa'
        AND r.product_type != 'ios-simulator-qa' AND r.release_type != 'qa'
        AND (
          ba.artifact_kind = 'installable'
          OR (ba.artifact_kind = 'delta-patch' AND ba.filetype IN ('patch', 'patch.xz', 'zpatch.xz'))
          OR (ba.artifact_kind = 'dex-metadata' AND ba.filetype = 'dm')
          -- Desktop files only once sealed by the direct upload protocol, as /desktop/update offers them.
          OR (ba.artifact_kind IN ('desktop-manifest', 'desktop-archive') AND EXISTS (
            SELECT 1 FROM build_asset_ingest_attempt i
             WHERE i.asset_id = ba.id AND i.state = 'ready' AND i.committed_final_key = ba.r2_key))
        )
      LIMIT 1`,
  )
    .bind(slug, releaseId, assetId)
    .first<{
      r2_key: string;
      filetype: string;
      size_bytes: number;
      variant: string | null;
      file_hash: string | null;
      version_name: string;
      version_code: number;
      app_slug: string;
      channel_slug: string | null;
    }>();
  if (!asset) return c.json({ error: "asset not found", code: "object_not_found" }, 404);

  const contentDisposition = contentDispositionForAsset(asset);
  const method = c.req.method === "HEAD" ? "HEAD" : "GET";
  const location = await downloadLocation(
    { env: c.env, method, waitUntil: waitUntilOf(c) },
    {
      key: asset.r2_key,
      filetype: asset.filetype,
      contentDisposition,
      size: asset.size_bytes,
      sha256: asset.file_hash,
    },
    asset.channel_slug !== null
      ? { audience: "release", surface: "dl", releases: [{ appSlug: asset.app_slug, channelSlug: asset.channel_slug }] }
      : { audience: "private" },
  );
  if (location?.via === "cdn") return redirectTo(location.url);
  if (location) {
    const objectHead = await c.env.APK_BUCKET.head(asset.r2_key);
    if (!objectHead) return c.json({ error: "object not found", code: "object_not_found" }, 404);
    return redirectTo(location.url);
  }

  const object = await c.env.APK_BUCKET.get(asset.r2_key);
  if (!object) return c.json({ error: "object not found", code: "object_not_found" }, 404);
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("etag", object.httpEtag);
  headers.set("cache-control", "private, max-age=0, no-store");
  headers.set("content-type", contentTypeForAsset(asset.filetype));
  headers.set("content-length", String(asset.size_bytes));
  headers.set("content-disposition", contentDisposition);
  return new Response(object.body, { headers });
}

/** A signed R2 URL's lifetime: the configured one, but never past the Hands URL's own expiry. */
function signedUrlTtlWithin(env: Env, expires: number): number {
  return Math.min(
    Number(env.R2_PRESIGNED_DOWNLOAD_TTL_SECONDS ?? env.SIGNED_URL_TTL_SECONDS ?? "3600"),
    Math.max(1, expires - Math.floor(Date.now() / 1000)),
  );
}

const DESKTOP_FILE_KEY_RE = /^apps\/([^/]+)\/files\/sha256\/([0-9a-f]{64})$/;

async function serveSignedDesktopFile(
  c: Context<{ Bindings: Env }>,
  key: string,
  expires: number,
): Promise<Response | null> {
  const match = DESKTOP_FILE_KEY_RE.exec(key);
  if (!match) return null;
  const row = await c.env.DB.prepare(
    "SELECT size_bytes FROM desktop_files WHERE app_id = ?1 AND sha256 = ?2",
  ).bind(match[1], match[2]).first<{ size_bytes: number }>();
  if (!row) return null;
  const contentDisposition = `attachment; filename="${match[2]}"`;
  // Content-addressed and shared across releases, so outside the release-file CDN copies.
  const location = await downloadLocation(
    { env: c.env, ttlSeconds: signedUrlTtlWithin(c.env, expires) },
    { key, filetype: "bin", contentDisposition, size: row.size_bytes, sha256: match[2] ?? null },
    { audience: "private" },
  );
  if (location) return c.redirect(location.url, 302);
  const object = await c.env.APK_BUCKET.get(key);
  if (!object) return c.json({ error: "object not found", code: "object_not_found" }, 404);
  const headers = new Headers();
  headers.set("etag", object.httpEtag);
  headers.set("cache-control", "private, max-age=0, no-store");
  headers.set("content-type", "application/octet-stream");
  headers.set("content-length", String(row.size_bytes));
  headers.set("content-disposition", contentDisposition);
  return new Response(object.body, { headers });
}

function contentDispositionForAsset(asset: {
  app_slug: string;
  version_name: string;
  version_code: number;
  variant: string | null;
  filetype: string;
}): string {
  const variant =
    asset.variant && asset.variant !== "release"
      ? `-${safeFilenameSegment(asset.variant)}`
      : "";
  const extension = safeFilenameSegment(asset.filetype || "bin");
  const filename = `${safeFilenameSegment(asset.app_slug)}-${safeFilenameSegment(asset.version_name)}-${asset.version_code}${variant}.${extension}`;
  return `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

function safeFilenameSegment(value: string): string {
  const normalized = value
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return normalized || "artifact";
}

function contentTypeForAsset(filetype: string): string {
  switch (filetype) {
    case "apk":
      return "application/vnd.android.package-archive";
    case "aab":
      return "application/octet-stream";
    case "zip":
      return "application/zip";
    case "json":
      return "application/json";
    default:
      return "application/octet-stream";
  }
}

async function signDownloadUrl(
  env: Env,
  key: string,
  expires: number,
): Promise<string> {
  const secret = env.SIGNED_URL_SECRET || env.ADMIN_API_TOKEN || env.RAFT_CLIENT_SECRET;
  if (!secret) {
    throw new Error("SIGNED_URL_SECRET, ADMIN_API_TOKEN, or RAFT_CLIENT_SECRET must be configured");
  }
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    cryptoKey,
    new TextEncoder().encode(`${key}:${expires}`),
  );
  return Array.from(new Uint8Array(signature))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let result = 0;
  for (let i = 0; i < a.length; i += 1) {
    result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return result === 0;
}
