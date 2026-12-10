/**
 * Unified app download, active-device, and store distribution statistics (`GET /api/apps/:appId/stats`).
 *
 * Aggregates:
 * 1. Hands direct-install & SDK telemetry (`device_pings`, `build_asset_download_events`,
 *    `build_assets.download_count`, `release_metrics`, `release_metric_devices`).
 * 2. Google Play distribution state & live track/release status via the app's stored
 *    Google Play binding (without exposing credentials).
 * 3. App Store Connect live versions, TestFlight builds, and Analytics Report Requests
 *    via the app's stored ASC credentials (without exposing credentials), plus the
 *    daily App Store metrics Hands ingested from Analytics Reports (D1, no live call).
 */
import { listReleaseStatesBudgeted } from "../lib/play_release_poll";
import { loadTrackSnapshots, saveTrackSnapshot, type TrackSnapshot } from "../lib/play_track_snapshots";
import type { Context } from "hono";
import type { AdminEnv } from "../middleware/auth";
import { getGooglePlayBinding, hasGooglePlayConfiguration } from "../lib/google_play_bindings";
import { getAscCredentials, getAscCredentialsMeta } from "../lib/asc_credentials";
import { ascRequest, resolveAscAppId, type AscApiCredentials } from "../lib/asc_api";
import {
  ASC_BREAKDOWN_GROUPS,
  ASC_BREAKDOWN_REPORTS,
  ASC_CAMPAIGN_GRANULARITY,
  ASC_GRANULARITIES,
  queryAscAnalyticsByCampaign,
  queryAscAnalyticsByTerritory,
  queryAscAnalyticsDaily,
  queryAscBreakdown,
  type AscBreakdownGroup,
  type AscBreakdownQuery,
  type AscGranularity,
} from "../lib/asc_analytics_ingest";
import { queryGooglePlayStatsDaily } from "../lib/play_stats_ingest";

type AdminContext = Context<AdminEnv & { Bindings: Env }>;

const WINDOW_DEFAULT_DAYS = 30;
const WINDOW_MAX_DAYS = 365;

const DAY_MS = 24 * 60 * 60 * 1000;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export type StatsWindow = {
  since: number;
  /** Exclusive end (ms). */
  until: number;
  windowDays: number;
  /** First and last UTC day, both inclusive. */
  fromDay: string;
  toDay: string;
  /** Whether from/to named the range (else the last window_days days). */
  explicit: boolean;
};

const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function parseDay(raw: string | undefined): number | null {
  if (!raw || !DAY_RE.test(raw)) return null;
  const ms = Date.parse(`${raw}T00:00:00Z`);
  return Number.isFinite(ms) && isoDay(ms) === raw ? ms : null;
}

/**
 * The stats window: `from`/`to` (YYYY-MM-DD, UTC, both inclusive; `to`
 * defaults to today) or the last `window_days` days. At most 365 days.
 */
export function parseStatsWindow(query: { from?: string | undefined; to?: string | undefined; window_days?: string | undefined }, now = Date.now()):
  StatsWindow | { error: string } {
  if (query.from !== undefined || query.to !== undefined) {
    const from = parseDay(query.from);
    if (from === null) return { error: "from must be a date YYYY-MM-DD" };
    const to = query.to === undefined ? parseDay(isoDay(now)) : parseDay(query.to);
    if (to === null) return { error: "to must be a date YYYY-MM-DD" };
    if (to < from) return { error: "to must not be before from" };
    const windowDays = Math.round((to - from) / DAY_MS) + 1;
    if (windowDays > WINDOW_MAX_DAYS) return { error: `a stats range is at most ${WINDOW_MAX_DAYS} days` };
    return { since: from, until: to + DAY_MS, windowDays, fromDay: isoDay(from), toDay: isoDay(to), explicit: true };
  }
  let days = query.window_days ? Number(query.window_days) : WINDOW_DEFAULT_DAYS;
  if (!Number.isFinite(days) || days <= 0) days = WINDOW_DEFAULT_DAYS;
  days = Math.min(Math.ceil(days), WINDOW_MAX_DAYS);
  const since = now - days * DAY_MS;
  return { since, until: now, windowDays: days, fromDay: isoDay(since), toDay: isoDay(now), explicit: false };
}

/**
 * Direct-install devices per UTC day and per country over the window, from
 * device_ping_days (one row per device per day it pinged). Recorded from
 * 2026-11-24; `recorded_since` is the first day with data.
 */
async function queryDirectDaily(db: D1Database, appId: string, window: StatsWindow, channelFilter: string | null) {
  const bind = [appId, window.fromDay, window.toDay, channelFilter] as const;
  const where = `app_id = ?1 AND day >= ?2 AND day <= ?3 AND (?4 IS NULL OR COALESCE(channel, 'unknown') = ?4)`;
  const [daily, byCountry, range, first] = await Promise.all([
    db.prepare(`SELECT day AS date, COUNT(*) AS active_devices FROM device_ping_days WHERE ${where} GROUP BY day ORDER BY day`)
      .bind(...bind).all<{ date: string; active_devices: number }>(),
    db.prepare(
      `SELECT COALESCE(country, 'unknown') AS country, COUNT(DISTINCT device_id) AS active_devices
       FROM device_ping_days WHERE ${where}
       GROUP BY COALESCE(country, 'unknown') ORDER BY active_devices DESC, country LIMIT 100`,
    ).bind(...bind).all<{ country: string; active_devices: number }>(),
    db.prepare(`SELECT COUNT(DISTINCT device_id) AS n FROM device_ping_days WHERE ${where}`)
      .bind(...bind).first<{ n: number | null }>(),
    db.prepare("SELECT MIN(day) AS d FROM device_ping_days WHERE app_id = ?1").bind(appId).first<{ d: string | null }>(),
  ]);
  return {
    recorded_since: first?.d ?? null,
    active_devices_range: Number(range?.n ?? 0),
    daily: daily.results.map((r) => ({ date: r.date, active_devices: Number(r.active_devices) })),
    by_country: byCountry.results.map((r) => ({ country: r.country, active_devices: Number(r.active_devices) })),
  };
}

async function queryDirectStats(
  db: D1Database,
  appId: string,
  since: number,
  channelFilter: string | null,
) {
  const dayStart7d = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const dayStart1d = Date.now() - 24 * 60 * 60 * 1000;

  const [
    deviceSummary,
    byVersion,
    byChannel,
    byPlatform,
    assetDownloads,
    publicDownloadsWindow,
    publicDownloadsAll,
    updateChecks,
  ] = await Promise.all([
    db
      .prepare(
        `SELECT
           COUNT(*) AS total_devices_all_time,
           SUM(CASE WHEN last_seen >= ?2 THEN 1 ELSE 0 END) AS active_devices_window,
           SUM(CASE WHEN last_seen >= ?3 THEN 1 ELSE 0 END) AS active_devices_7d,
           SUM(CASE WHEN last_seen >= ?4 THEN 1 ELSE 0 END) AS active_devices_24h,
           SUM(CASE WHEN first_seen >= ?2 THEN 1 ELSE 0 END) AS new_devices_window
         FROM device_pings
         WHERE app_id = ?1
           AND (?5 IS NULL OR COALESCE(channel, 'unknown') = ?5)`,
      )
      .bind(appId, since, dayStart7d, dayStart1d, channelFilter)
      .first<{
        total_devices_all_time: number | null;
        active_devices_window: number | null;
        active_devices_7d: number | null;
        active_devices_24h: number | null;
        new_devices_window: number | null;
      }>(),
    db
      .prepare(
        `SELECT
           COALESCE(version_name, 'unknown') AS version_name,
           version_code,
           COALESCE(channel, 'unknown') AS channel,
           COUNT(*) AS total_devices,
           SUM(CASE WHEN last_seen >= ?2 THEN 1 ELSE 0 END) AS active_devices
         FROM device_pings
         WHERE app_id = ?1
           AND (?3 IS NULL OR COALESCE(channel, 'unknown') = ?3)
         GROUP BY COALESCE(version_name, 'unknown'), version_code, COALESCE(channel, 'unknown')
         ORDER BY COALESCE(version_code, 0) DESC, active_devices DESC
         LIMIT 25`,
      )
      .bind(appId, since, channelFilter)
      .all<{
        version_name: string;
        version_code: number | null;
        channel: string;
        total_devices: number;
        active_devices: number;
      }>(),
    db
      .prepare(
        `SELECT
           COALESCE(channel, 'unknown') AS channel,
           COUNT(*) AS total_devices,
           SUM(CASE WHEN last_seen >= ?2 THEN 1 ELSE 0 END) AS active_devices
         FROM device_pings
         WHERE app_id = ?1
         GROUP BY COALESCE(channel, 'unknown')
         ORDER BY active_devices DESC, total_devices DESC`,
      )
      .bind(appId, since)
      .all<{ channel: string; total_devices: number; active_devices: number }>(),
    db
      .prepare(
        `SELECT
           COALESCE(platform, 'unknown') AS platform,
           COUNT(*) AS total_devices,
           SUM(CASE WHEN last_seen >= ?2 THEN 1 ELSE 0 END) AS active_devices
         FROM device_pings
         WHERE app_id = ?1
         GROUP BY COALESCE(platform, 'unknown')
         ORDER BY active_devices DESC, total_devices DESC`,
      )
      .bind(appId, since)
      .all<{ platform: string; total_devices: number; active_devices: number }>(),
    db
      .prepare(
        `SELECT
           COALESCE(SUM(ba.download_count), 0) AS admin_or_console_downloads,
           COUNT(DISTINCT b.id) AS builds_count
         FROM builds b
         LEFT JOIN build_assets ba ON ba.build_id = b.id
         WHERE b.app_id = ?1`,
      )
      .bind(appId)
      .first<{ admin_or_console_downloads: number | null; builds_count: number | null }>(),
    db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM build_asset_download_events bade
         JOIN builds b ON b.id = bade.build_id
         WHERE b.app_id = ?1 AND bade.created_at >= ?2`,
      )
      .bind(appId, since)
      .first<{ count: number | null }>()
      .catch(() => ({ count: 0 })),
    db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM build_asset_download_events bade
         JOIN builds b ON b.id = bade.build_id
         WHERE b.app_id = ?1`,
      )
      .bind(appId)
      .first<{ count: number | null }>()
      .catch(() => ({ count: 0 })),
    db
      .prepare(
        `SELECT
           COALESCE(SUM(rm.current_count), 0) AS current_count,
           COALESCE(SUM(rm.offered_count), 0) AS offered_count,
           MAX(rm.last_checked_at) AS last_checked_at
         FROM releases r
         LEFT JOIN channels c ON c.id = r.channel_id
         LEFT JOIN release_metrics rm ON rm.release_id = r.id
         WHERE r.app_id = ?1
           AND (?2 IS NULL OR COALESCE(c.slug, 'unknown') = ?2)`,
      )
      .bind(appId, channelFilter)
      .first<{
        current_count: number | null;
        offered_count: number | null;
        last_checked_at: number | null;
      }>(),
  ]);

  let updateCheckUniqueDevices = 0;
  try {
    const uvRow = await db
      .prepare(
        `SELECT COUNT(DISTINCT rmd.device_id) AS uv
         FROM release_metric_devices rmd
         JOIN releases r ON r.id = rmd.release_id
         LEFT JOIN channels c ON c.id = r.channel_id
         WHERE r.app_id = ?1
           AND (?2 IS NULL OR COALESCE(c.slug, 'unknown') = ?2)`,
      )
      .bind(appId, channelFilter)
      .first<{ uv: number | null }>();
    updateCheckUniqueDevices = Number(uvRow?.uv ?? 0);
  } catch {
    updateCheckUniqueDevices = 0;
  }

  return {
    devices: {
      active_window: Number(deviceSummary?.active_devices_window ?? 0),
      active_7d: Number(deviceSummary?.active_devices_7d ?? 0),
      active_24h: Number(deviceSummary?.active_devices_24h ?? 0),
      new_window: Number(deviceSummary?.new_devices_window ?? 0),
      total_all_time: Number(deviceSummary?.total_devices_all_time ?? 0),
    },
    downloads: {
      public_unique_window: Number(publicDownloadsWindow?.count ?? 0),
      public_unique_all_time: Number(publicDownloadsAll?.count ?? 0),
      console_asset_downloads: Number(assetDownloads?.admin_or_console_downloads ?? 0),
      update_checks_current: Number(updateChecks?.current_count ?? 0),
      update_checks_offered: Number(updateChecks?.offered_count ?? 0),
      update_checks_unique_devices: updateCheckUniqueDevices,
      last_update_check_at: updateChecks?.last_checked_at ?? null,
    },
    by_version: byVersion.results.map((r) => ({
      version_name: r.version_name,
      version_code: r.version_code,
      channel: r.channel,
      active_devices: Number(r.active_devices ?? 0),
      total_devices: Number(r.total_devices ?? 0),
    })),
    by_channel: byChannel.results.map((r) => ({
      channel: r.channel,
      active_devices: Number(r.active_devices ?? 0),
      total_devices: Number(r.total_devices ?? 0),
    })),
    by_platform: byPlatform.results.map((r) => ({
      platform: r.platform,
      active_devices: Number(r.active_devices ?? 0),
      total_devices: Number(r.total_devices ?? 0),
    })),
  };
}

async function queryGooglePlayStats(
  c: AdminContext,
  appId: string,
  appPlatform: string | null,
  includeStoreLive: boolean,
  window: StatsWindow,
) {
  const localDistributions = await c.env.DB.prepare(
    `SELECT
       pds.release_id,
       pds.package_name,
       pds.track AS play_track,
       pds.version_code,
       pds.state AS rollout_state,
       CASE
         WHEN pds.rollout_percent IS NULL THEN NULL
         ELSE CAST(pds.rollout_percent AS REAL) / 100.0
       END AS rollout_fraction,
       pds.last_receipt_id,
       pds.updated_at,
       b.version_name
     FROM play_distribution_state pds
     LEFT JOIN releases r ON r.id = pds.release_id AND r.app_id = pds.app_id
     LEFT JOIN builds b ON b.id = r.build_id
     WHERE pds.app_id = ?1
     ORDER BY pds.version_code DESC, pds.updated_at DESC
     LIMIT 20`,
  )
    .bind(appId)
    .all<{
      release_id: string;
      package_name: string;
      play_track: string;
      version_code: number;
      rollout_state: string;
      rollout_fraction: number | null;
      last_receipt_id: string | null;
      updated_at: number;
      version_name: string | null;
    }>()
    .catch(() => ({ results: [] }));

  let binding = null;
  try {
    binding = await getGooglePlayBinding(c.env.DB, appId, c.env.PLAY_CRED_ENC_KEYS);
  } catch {
    binding = null;
  }

  const configured = Boolean(
    binding &&
      hasGooglePlayConfiguration(binding) &&
      binding.enabled === 1 &&
      binding.verification_state === "verified" &&
      binding.package_name,
  );

  if (!configured && localDistributions.results.length === 0 && appPlatform !== "android") {
    return null;
  }

  let liveTracks: Array<{
    hands_track: string;
    play_track: string;
    /** When Google Play gave this answer. */
    read_at: number;
    releases: Array<{
      release_name: string;
      version_codes: number[];
      lifecycle_state: string;
    }>;
  }> | null = null;
  let liveError: string | null = null;

  if (configured && includeStoreLive && c.env.PLAY_RELEASE_SERVICE && binding && binding.tracks && binding.package_name) {
    const tracks = binding.tracks;
    const pkgName = binding.package_name;
    liveTracks = [];
    // Google allows tracks.releases.list about 12 times per app per hour: a page
    // view serves the last answer Hands has, and reads live only for a track it
    // has never read.
    const snapshots: Map<string, TrackSnapshot> = await loadTrackSnapshots(c.env.DB, appId, pkgName).catch(() => new Map());
    for (const handsTrack of ["production", "open", "closed", "internal"] as const) {
      const snapshot = snapshots.get(tracks[handsTrack]);
      if (snapshot) {
        liveTracks.push({
          hands_track: handsTrack,
          play_track: tracks[handsTrack],
          read_at: snapshot.read_at,
          releases: snapshot.releases.map((rel) => ({
            release_name: rel.releaseName,
            version_codes: rel.activeArtifacts.map((a) => a.versionCode),
            lifecycle_state: rel.releaseLifecycleState,
          })),
        });
        continue;
      }
      try {
        // Paid for from the interactive tier of the shared quota ledger. With no
        // room left the track stays unread (as if Hands had no data for it).
        const { reply: res, quota } = await listReleaseStatesBudgeted(c.env.DB, c.env.PLAY_RELEASE_SERVICE, {
          credential: binding.credential,
          packageName: pkgName,
          tracks,
          handsTrack,
        }, "interactive");
        if (quota?.source === "hands_budget") continue;
        if (res.ok) {
          const readAt = Date.now();
          await saveTrackSnapshot(c.env.DB, appId, pkgName, tracks[handsTrack], res.value, readAt).catch(() => undefined);
          liveTracks.push({
            hands_track: handsTrack,
            play_track: tracks[handsTrack],
            read_at: readAt,
            releases: res.value.map((rel) => ({
              release_name: rel.releaseName,
              version_codes: rel.activeArtifacts.map((a) => a.versionCode),
              lifecycle_state: rel.releaseLifecycleState,
            })),
          });
        } else {
          liveError = res.error.message;
        }
      } catch (err) {
        liveError = err instanceof Error ? err.message : "Failed to query Google Play track state";
      }
    }
  }

  // Ingested Play Console statistics come from D1, so they are shown with or without `live`.
  const reports = await queryGooglePlayStatsDaily(c.env.DB, appId, window.fromDay, window.toDay)
    .catch(() => null);

  return {
    configured,
    package_name: binding?.package_name ?? localDistributions.results[0]?.package_name ?? null,
    verification_state: binding?.verification_state ?? null,
    tracks_configured: binding?.tracks ?? null,
    promoted_releases: localDistributions.results,
    live_tracks: liveTracks,
    live_error: liveError,
    daily: reports?.daily ?? [],
    totals: reports?.totals ?? null,
    reports_ingest: reports?.ingest ?? null,
    reports_note: reports?.note ?? null,
    download_reports: {
      available: (reports?.daily.length ?? 0) > 0,
      source: "google_play_androidpublisher_v3",
      note:
        "Google Play Android Publisher v3 API exposes track, release, bundle, and rollout states. " +
        "Aggregate store install/acquisition CSV exports live in Play Console Cloud Storage (gs://pubsite_prod_rev_*); " +
        "Hands ingests the monthly installs and store performance overview files into `daily` once the app's reports bucket is set " +
        "(PUT /api/apps/:appId/google-play/stats-bucket). Active installed devices across all channels (including Play installs) are tracked in `direct.devices` via Hands SDK telemetry (`device_pings`).",
    },
  };
}

async function queryAppStoreStats(
  c: AdminContext,
  appId: string,
  appPlatform: string | null,
  includeStoreLive: boolean,
  window: StatsWindow,
) {
  const live = await queryAppStoreLiveStats(c, appId, appPlatform, includeStoreLive);
  if (!live) return null;
  // Ingested daily metrics come from D1, so they are shown with or without `live`.
  const [analytics, byTerritory, byCampaign] = await Promise.all([
    queryAscAnalyticsDaily(c.env.DB, appId, window.fromDay, window.toDay).catch(() => null),
    queryAscAnalyticsByTerritory(c.env.DB, appId, window.fromDay, window.toDay).catch(() => []),
    queryAscAnalyticsByCampaign(c.env.DB, appId, window.fromDay, window.toDay).catch(() => []),
  ]);
  return {
    ...live,
    daily: analytics?.daily ?? [],
    by_territory: byTerritory,
    by_campaign: byCampaign,
    /** by_campaign counts weeks starting within from..to (Apple's weekly Detailed report). */
    by_campaign_granularity: ASC_CAMPAIGN_GRANULARITY.toLowerCase(),
    totals: analytics?.totals ?? null,
    analytics_ingest: analytics?.ingest ?? null,
    analytics_note: analytics?.note ?? null,
  };
}

async function queryAppStoreLiveStats(
  c: AdminContext,
  appId: string,
  appPlatform: string | null,
  includeStoreLive: boolean,
) {
  const meta = await getAscCredentialsMeta(c.env.DB, appId).catch(() => null);
  const mainChannel = await c.env.DB.prepare(
    "SELECT bundle_id FROM channels WHERE app_id = ?1 AND slug = 'main' LIMIT 1",
  )
    .bind(appId)
    .first<{ bundle_id: string | null }>()
    .catch(() => null);

  if (!meta && appPlatform !== "ios" && appPlatform !== "macos") {
    return null;
  }

  if (!meta || !c.env.ASC_CRED_ENC_KEY) {
    return {
      configured: false,
      bundle_id: mainChannel?.bundle_id ?? null,
      key_id: meta?.key_id ?? null,
      versions: null,
      builds: null,
      analytics_reports: null,
    };
  }

  if (!includeStoreLive) {
    return {
      configured: true,
      bundle_id: mainChannel?.bundle_id ?? null,
      key_id: meta.key_id,
      versions: null,
      builds: null,
      analytics_reports: null,
    };
  }

  let creds: AscApiCredentials | null = null;
  try {
    creds = await getAscCredentials(c.env.DB, c.env.ASC_CRED_ENC_KEY, appId);
  } catch {
    creds = null;
  }
  if (!creds) {
    return {
      configured: false,
      bundle_id: mainChannel?.bundle_id ?? null,
      key_id: meta.key_id,
      versions: null,
      builds: null,
      analytics_reports: null,
    };
  }

  let ascAppId: string | null = null;
  let liveError: string | null = null;
  try {
    if (mainChannel?.bundle_id) {
      ascAppId = await resolveAscAppId(creds, mainChannel.bundle_id);
    }
    if (!ascAppId) {
      const appsRes = await ascRequest<{
        data?: Array<{ id: string; attributes?: { bundleId?: string; name?: string } }>;
      }>(creds, "GET", "/v1/apps?limit=10");
      const first = appsRes.data?.[0];
      if (first) ascAppId = first.id;
    }
  } catch (err) {
    liveError = err instanceof Error ? err.message : String(err);
  }

  if (!ascAppId) {
    return {
      configured: true,
      bundle_id: mainChannel?.bundle_id ?? null,
      key_id: meta.key_id,
      asc_app_id: null,
      versions: null,
      builds: null,
      analytics_reports: null,
      live_error: liveError ?? "Could not resolve App Store Connect app ID",
    };
  }

  const [versionsRes, buildsRes, analyticsReqRes] = await Promise.all([
    ascRequest<{
      data?: Array<{
        id: string;
        attributes?: {
          versionString?: string;
          platform?: string;
          appVersionState?: string;
          appStoreState?: string;
          releaseType?: string;
          createdDate?: string;
        };
      }>;
    }>(
      creds,
      "GET",
      `/v1/apps/${encodeURIComponent(ascAppId)}/appStoreVersions?limit=10`,
    ).catch((err: unknown) => ({
      data: undefined,
      error: err instanceof Error ? err.message : String(err),
    })),
    ascRequest<{
      data?: Array<{
        id: string;
        attributes?: {
          version?: string;
          uploadedDate?: string;
          processingState?: string;
          expired?: boolean;
        };
      }>;
    }>(
      creds,
      "GET",
      `/v1/builds?filter[app]=${encodeURIComponent(ascAppId)}&sort=-uploadedDate&limit=10`,
    ).catch((err: unknown) => ({
      data: undefined,
      error: err instanceof Error ? err.message : String(err),
    })),
    ascRequest<{
      data?: Array<{
        id: string;
        attributes?: {
          accessType?: string;
          stoppedDueToInactivity?: boolean;
        };
      }>;
    }>(
      creds,
      "GET",
      `/v1/apps/${encodeURIComponent(ascAppId)}/analyticsReportRequests?limit=10`,
    ).catch((err: unknown) => ({
      data: undefined,
      error: err instanceof Error ? err.message : String(err),
    })),
  ]);

  const versions = (versionsRes.data ?? []).map((v) => ({
    id: v.id,
    version_string: v.attributes?.versionString ?? null,
    platform: v.attributes?.platform ?? null,
    state: v.attributes?.appVersionState ?? v.attributes?.appStoreState ?? null,
    release_type: v.attributes?.releaseType ?? null,
    created_date: v.attributes?.createdDate ?? null,
  }));

  const builds = (buildsRes.data ?? []).map((b) => ({
    id: b.id,
    build_number: b.attributes?.version ?? null,
    uploaded_date: b.attributes?.uploadedDate ?? null,
    processing_state: b.attributes?.processingState ?? null,
    expired: Boolean(b.attributes?.expired),
  }));

  const reportRequests = (analyticsReqRes.data ?? []).map((r) => ({
    id: r.id,
    access_type: r.attributes?.accessType ?? null,
    stopped_due_to_inactivity: Boolean(r.attributes?.stoppedDueToInactivity),
  }));

  // If there is an active analyticsReportRequest, fetch its APP_USAGE / APP_STORE_ENGAGEMENT reports summary
  let downloadAndUsageInstances: Array<{
    report_id: string;
    name: string | null;
    category: string | null;
    granularity: string | null;
    latest_instance_date: string | null;
  }> = [];

  const activeReq = reportRequests.find((r) => !r.stopped_due_to_inactivity) ?? reportRequests[0];
  if (activeReq) {
    try {
      const reportsRes = await ascRequest<{
        data?: Array<{
          id: string;
          attributes?: {
            name?: string;
            category?: string;
          };
        }>;
      }>(
        creds,
        "GET",
        `/v1/analyticsReportRequests/${encodeURIComponent(activeReq.id)}/reports?filter[category]=APP_USAGE,APP_STORE_ENGAGEMENT&limit=20`,
      );
      for (const rep of (reportsRes.data ?? []).slice(0, 8)) {
        downloadAndUsageInstances.push({
          report_id: rep.id,
          name: rep.attributes?.name ?? null,
          category: rep.attributes?.category ?? null,
          granularity: null,
          latest_instance_date: null,
        });
      }
    } catch {
      // Optional enrichment; ignore if key lacks analytics report read scope
    }
  }

  return {
    configured: true,
    bundle_id: mainChannel?.bundle_id ?? null,
    key_id: meta.key_id,
    asc_app_id: ascAppId,
    versions,
    builds,
    analytics_reports: {
      requests: reportRequests,
      reports: downloadAndUsageInstances,
      error: "error" in analyticsReqRes ? analyticsReqRes.error : null,
      note:
        reportRequests.length === 0
          ? "No App Store Connect Analytics Report Request is active yet for this app (or the API key does not have Analytics/Sales report scope). Active iOS devices are tracked in `direct.devices` via Hands SDK telemetry (`device_pings`)."
          : null,
    },
    live_error:
      ("error" in versionsRes ? versionsRes.error : null) ??
      ("error" in buildsRes ? buildsRes.error : null),
  };
}

export async function handleAppStats(c: AdminContext) {
  const appId = c.req.param("appId") ?? "";
  const app = await c.env.DB.prepare(
    "SELECT id, slug, name, platform, org_id FROM apps WHERE id = ?1 AND archived = 0",
  )
    .bind(appId)
    .first<{
      id: string;
      slug: string;
      name: string;
      platform: string | null;
      org_id: string | null;
    }>();
  if (!app) return c.json({ error: "app not found" }, 404);

  const window = parseStatsWindow({ from: c.req.query("from"), to: c.req.query("to"), window_days: c.req.query("window_days") });
  if ("error" in window) return c.json({ error: window.error, code: "INVALID_STATS_RANGE" }, 400);
  const { since, windowDays } = window;
  const channelFilter = c.req.query("channel")?.trim() || null;
  const includeStoreLive = c.req.query("live") !== "false" && c.req.query("live") !== "0";

  const [direct, directDaily, googlePlay, appStore] = await Promise.all([
    queryDirectStats(c.env.DB, appId, since, channelFilter),
    queryDirectDaily(c.env.DB, appId, window, channelFilter).catch(() => null),
    queryGooglePlayStats(c, appId, app.platform, includeStoreLive, window),
    queryAppStoreStats(c, appId, app.platform, includeStoreLive, window),
  ]);

  return c.json({
    app: {
      id: app.id,
      slug: app.slug,
      name: app.name,
      platform: app.platform,
    },
    window_days: windowDays,
    window_start: since,
    window_end: window.until,
    from: window.fromDay,
    to: window.toDay,
    channel_filter: channelFilter,
    // device_pings keeps each device's latest ping only, so the summary
    // counts (devices, by_version, ...) look back from now; `daily`,
    // `by_country` and `active_devices_range` follow from/to exactly.
    direct: { ...direct, ...(directDaily ?? { recorded_since: null, active_devices_range: null, daily: [], by_country: [] }) },
    stores: {
      google_play: googlePlay,
      app_store: appStore,
    },
  });
}

const BREAKDOWN_DEFAULT_DAYS = 90;
const BREAKDOWN_MAX_LIMIT = 1000;
/** Filter values across all columns (each is one bound parameter; D1 allows 100 per statement). */
const BREAKDOWN_MAX_FILTER_VALUES = 50;

/**
 * Parse `GET /api/apps/:appId/stats/app-store/breakdown` query parameters:
 * report, granularity, from/to (period start dates, default the last 90 days),
 * by (comma-separated columns), one repeatable parameter per column to filter
 * on (e.g. campaign=website_download&event=redownload; repeat it for several
 * values), and limit.
 */
export function parseBreakdownQuery(
  get: (name: string) => string | undefined,
  all: (name: string) => string[] | undefined,
  now = Date.now(),
): AscBreakdownQuery | { error: string } {
  const report = (get("report") ?? "downloads").toLowerCase();
  if (!ASC_BREAKDOWN_REPORTS.some((r) => r.key === report)) {
    return { error: `report must be one of ${ASC_BREAKDOWN_REPORTS.map((r) => r.key).join(", ")}` };
  }
  const granularity = (get("granularity") ?? "weekly").toUpperCase() as AscGranularity;
  if (!ASC_GRANULARITIES.includes(granularity)) return { error: "granularity must be daily, weekly or monthly" };
  const window = parseStatsWindow(
    get("from") !== undefined || get("to") !== undefined
      ? { from: get("from") ?? isoDay((parseDay(get("to")) ?? now) - BREAKDOWN_DEFAULT_DAYS * DAY_MS), to: get("to") }
      : { window_days: String(BREAKDOWN_DEFAULT_DAYS) },
    now,
  );
  if ("error" in window) return window;
  const byRaw = (get("by") ?? "campaign").split(",").map((v) => v.trim().toLowerCase()).filter(Boolean);
  const unknown = byRaw.filter((g) => !(ASC_BREAKDOWN_GROUPS as readonly string[]).includes(g));
  if (unknown.length) return { error: `by: unknown column ${unknown.join(", ")}; use ${ASC_BREAKDOWN_GROUPS.join(", ")}` };
  const where: Partial<Record<AscBreakdownGroup, string[]>> = {};
  for (const g of ASC_BREAKDOWN_GROUPS) {
    // `(none)` stands for Apple's empty value, which a query string cannot tell from an absent one.
    // Repeat the parameter for several values; a value may itself contain commas.
    const values = (all(g) ?? []).map((v) => v.trim()).filter(Boolean)
      .map((v) => (v === "(none)" ? "" : v));
    if (values.length) where[g] = values;
  }
  if (Object.values(where).reduce((n, v) => n + v.length, 0) > BREAKDOWN_MAX_FILTER_VALUES) {
    return { error: `at most ${BREAKDOWN_MAX_FILTER_VALUES} filter values` };
  }
  const by = byRaw as AscBreakdownGroup[];
  // Without an event filter or grouping, Download Types (first-time, redownload,
  // auto-update, ...) or Events (impression, page view, tap, ...) would be added
  // together: default downloads to first-time downloads and group the others by event.
  if (!where.event && !by.includes("event")) {
    if (report === "downloads") where.event = ["first-time download"];
    else by.push("event");
  }
  const limitRaw = get("limit");
  const limit = limitRaw === undefined ? 100 : Number(limitRaw);
  if (!Number.isInteger(limit) || limit < 1 || limit > BREAKDOWN_MAX_LIMIT) return { error: `limit must be 1-${BREAKDOWN_MAX_LIMIT}` };
  return {
    report: report as AscBreakdownQuery["report"],
    granularity,
    from: window.fromDay,
    to: window.toDay,
    by,
    where,
    limit,
  };
}

/** App Store Detailed report rows (campaign, source, page type, device, territory) grouped as asked. */
export async function handleAppStoreBreakdown(c: AdminContext) {
  const appId = c.req.param("appId") ?? "";
  const app = await c.env.DB.prepare("SELECT id FROM apps WHERE id = ?1 AND archived = 0").bind(appId).first<{ id: string }>();
  if (!app) return c.json({ error: "app not found" }, 404);
  const query = parseBreakdownQuery((n) => c.req.query(n), (n) => c.req.queries(n));
  if ("error" in query) return c.json({ error: query.error, code: "INVALID_BREAKDOWN_QUERY" }, 400);
  const result = await queryAscBreakdown(c.env.DB, appId, query);
  return c.json({ ...result, granularity: result.granularity.toLowerCase() });
}
