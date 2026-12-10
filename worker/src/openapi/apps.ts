import { z } from "@hono/zod-openapi";
import {
  AppIdParam,
  GenericObject,
  OkResponse,
  auth,
  binary,
  error,
  json,
  success,
  type RouteConfigDef,
  type RouteConfigList,
} from "./common";

const AppInput = z
  .object({
    slug: z.string().min(1).optional(),
    name: z.string().min(1).optional(),
    platform: z.string().optional(),
    runtime: z.enum(["jvm", "electron", "native", "tauri", "other"]).nullable().optional(),
    description: z.string().nullable().optional(),
    public_history: z.boolean().optional(),
    public_testflight_latest: z.boolean().optional(),
    history_channels: z.array(z.string().min(1)).nullable().optional(),
    history_show_downloads: z.boolean().optional(),
    delta_updates_enabled: z.boolean().optional(),
    release_requires_human_approval: z.boolean().optional(),
    default_channel_id: z.string().nullable().optional(),
  })
  .catchall(z.unknown())
  .openapi("AppInput");

const ClientKeyResponse = z
  .object({
    client_key: z.string().nullable(),
  })
  .catchall(z.unknown())
  .openapi("ClientKeyResponse");

const WindowDaysQuery = z.object({
  window_days: z.coerce.number().int().positive().max(365).optional().openapi({
    param: { name: "window_days", in: "query" },
    example: 30,
  }),
  window_minutes: z.coerce.number().int().positive().max(525600).optional().openapi({
    param: { name: "window_minutes", in: "query" },
    example: 15,
  }),
});

const VersionMetricsResponse = z
  .object({
    window_start: z.number().int(),
    window_days: z.number().int(),
    window_minutes: z.number().int(),
    versions: z.array(
      z.object({
        release_id: z.string().nullable(),
        build_id: z.string().nullable(),
        channel: z.string(),
        product_type: z.string().nullable(),
        release_type: z.string().nullable(),
        release_status: z.string().nullable(),
        rollout_cohort_count: z.number().int().nullable(),
        version_name: z.string(),
        version_code: z.number().int().nullable(),
        released_at: z.number().int().nullable(),
        release_updated_at: z.number().int().nullable(),
        active_devices: z.number().int(),
        total_devices: z.number().int(),
        update_current_count: z.number().int(),
        update_offered_count: z.number().int(),
        last_checked_at: z.number().int().nullable(),
        feedback_count: z.number().int(),
        crash_count: z.number().int(),
        download_count: z.number().int(),
        telemetry_only: z.boolean(),
      }),
    ),
  })
  .openapi("VersionMetricsResponse");

/** A breakdown filter column: repeat the parameter for several values (a value may contain commas). */
const repeatableFilter = (name: string, example: string) =>
  z.union([z.string(), z.array(z.string())]).optional().openapi({ param: { name, in: "query" }, example });

export function registerAppRoutes(): RouteConfigList {
  const routes: RouteConfigDef[] = [];
  routes.push({
    method: "get",
    path: "/api/apps",
    tags: ["Apps"],
    summary: "List apps visible to the current principal",
    security: auth,
    responses: {
      200: success("App list.", z.object({ apps: z.array(GenericObject) })),
      401: error("Missing or invalid authentication."),
    },
  });

  routes.push({
    method: "post",
    path: "/api/apps",
    tags: ["Apps"],
    summary: "Create an app",
    security: auth,
    request: { body: { content: json(AppInput), required: true } },
    responses: {
      201: success("Created app.", GenericObject),
      400: error("Invalid app payload."),
      403: error("Current principal cannot create apps."),
      409: error("App slug already exists."),
    },
  });

  routes.push({
    method: "get",
    path: "/api/apps/{appId}",
    tags: ["Apps"],
    summary: "Get app details",
    security: auth,
    request: { params: AppIdParam },
    responses: {
      200: success("App details.", GenericObject),
      403: error("Current principal cannot view the app."),
      404: error("App was not found."),
    },
  });

  routes.push({
    method: "patch",
    path: "/api/apps/{appId}",
    tags: ["Apps"],
    summary: "Update app details",
    security: auth,
    request: {
      params: AppIdParam,
      body: { content: json(AppInput), required: true },
    },
    responses: {
      200: success("Updated app.", GenericObject),
      400: error("Invalid app payload."),
      403: error("Current principal cannot update the app."),
      404: error("App was not found."),
    },
  });

  routes.push({
    method: "post",
    path: "/api/apps/{appId}/archive",
    tags: ["Apps"],
    summary: "Archive or restore an app",
    security: auth,
    request: {
      params: AppIdParam,
      body: {
        content: json(z.object({ archived: z.boolean().optional() }).catchall(z.unknown())),
        required: false,
      },
    },
    responses: {
      200: success("Archive state updated.", GenericObject),
      403: error("Current principal cannot archive the app."),
      404: error("App was not found."),
    },
  });

  routes.push({
    method: "post",
    path: "/api/apps/{appId}/purge",
    tags: ["Apps"],
    summary: "Permanently purge an archived app",
    security: auth,
    request: {
      params: AppIdParam,
      body: {
        content: json(z.object({ confirm_slug: z.string().optional() }).catchall(z.unknown())),
        required: true,
      },
    },
    responses: {
      200: success("App purged.", OkResponse),
      400: error("App must be archived and confirmed before purge."),
      403: error("Current principal cannot purge the app."),
      404: error("App was not found."),
    },
  });

  routes.push({
    method: "put",
    path: "/api/apps/{appId}/icon",
    tags: ["Apps"],
    summary: "Upload app-level fallback icon",
    security: auth,
    request: {
      params: AppIdParam,
      body: {
        content: binary(),
        required: true,
      },
    },
    responses: {
      200: success("Icon uploaded.", GenericObject),
      400: error("Icon upload failed."),
      403: error("Current principal cannot upload app icon."),
    },
  });

  routes.push({
    method: "get",
    path: "/api/apps/{appId}/analytics/versions",
    tags: ["Analytics"],
    summary: "List per-version usage metrics",
    description:
      "Aggregates release update-check counters, active device pings, feedback/crash volume, and artifact download counts by app version.",
    security: auth,
    request: { params: AppIdParam, query: WindowDaysQuery },
    responses: {
      200: success("Version metrics.", VersionMetricsResponse),
      403: error("Current principal cannot view analytics for the app."),
      404: error("App was not found."),
    },
  });

  routes.push({
    method: "get",
    path: "/api/apps/{appId}/stats",
    tags: ["Analytics"],
    summary: "Get unified app download, active-device, and store distribution statistics",
    description:
      "Aggregates Hands direct-install downloads and active device telemetry (`device_pings`, `build_asset_download_events`, `release_metrics`) together with Google Play and App Store Connect release/analytics state using stored credentials.",
    security: auth,
    request: {
      params: AppIdParam,
      query: z.object({
        window_days: z.coerce.number().int().positive().max(365).optional().openapi({
          param: { name: "window_days", in: "query" },
          example: 30,
        }),
        channel: z.string().optional().openapi({
          param: { name: "channel", in: "query" },
          example: "main",
        }),
        live: z.string().optional().openapi({
          param: { name: "live", in: "query" },
          example: "true",
        }),
      }),
    },
    responses: {
      200: success("Unified app statistics.", GenericObject),
      403: error("Current principal cannot view analytics for the app."),
      404: error("App was not found."),
    },
  });

  routes.push({
    method: "get",
    path: "/api/apps/{appId}/stats/app-store/breakdown",
    tags: ["Analytics"],
    summary: "Break down App Store Detailed analytics reports by campaign, source, device or territory",
    description:
      "Groups the App Store Connect Detailed reports Hands ingested (downloads, discovery and engagement, installation and deletion) by any of date, event, detail, campaign, source_type, source_info, page_type, device and territory, one winning report instance per period. Filter a column by repeating it as a query parameter (`(none)` matches Apple's empty value). Without an event filter, downloads counts first-time downloads and the other reports group by event. Apple drops rows below its privacy thresholds, most in daily instances, so every figure is a lower bound.",
    security: auth,
    request: {
      params: AppIdParam,
      query: z.object({
        report: z.enum(["downloads", "engagement", "installs"]).optional().openapi({ param: { name: "report", in: "query" }, example: "downloads" }),
        granularity: z.enum(["daily", "weekly", "monthly"]).optional().openapi({ param: { name: "granularity", in: "query" }, example: "weekly" }),
        from: z.string().optional().openapi({ param: { name: "from", in: "query" }, example: "2026-11-01" }),
        to: z.string().optional().openapi({ param: { name: "to", in: "query" }, example: "2026-11-30" }),
        by: z.string().optional().openapi({ param: { name: "by", in: "query" }, example: "campaign,device" }),
        date: repeatableFilter("date", "2026-11-09"),
        event: repeatableFilter("event", "first-time download"),
        detail: repeatableFilter("detail", "get"),
        campaign: repeatableFilter("campaign", "website_download"),
        source_type: repeatableFilter("source_type", "Web referrer"),
        source_info: repeatableFilter("source_info", "raft.build"),
        page_type: repeatableFilter("page_type", "Product page"),
        device: repeatableFilter("device", "iPhone"),
        territory: repeatableFilter("territory", "US"),
        limit: z.coerce.number().int().min(1).max(1000).optional().openapi({ param: { name: "limit", in: "query" }, example: 100 }),
      }),
    },
    responses: {
      200: success("Grouped Detailed report rows with the periods that have data.", GenericObject),
      400: error("Unknown report, granularity, column or an invalid range."),
      403: error("Current principal cannot view analytics for the app."),
      404: error("App was not found."),
    },
  });

  routes.push({
    method: "get",
    path: "/api/apps/{appId}/client-key",
    tags: ["Apps"],
    summary: "Read the app public client key",
    description: "Client keys identify public SDK feedback/crash submissions. They are not admin secrets.",
    security: auth,
    request: { params: AppIdParam },
    responses: {
      200: success("Client key.", ClientKeyResponse),
      403: error("Current principal cannot read the client key."),
      404: error("App was not found."),
    },
  });

  routes.push({
    method: "post",
    path: "/api/apps/{appId}/rotate-client-key",
    tags: ["Apps"],
    summary: "Rotate the app public client key",
    security: auth,
    request: { params: AppIdParam },
    responses: {
      200: success("Rotated client key.", ClientKeyResponse),
      403: error("Current principal cannot rotate the client key."),
      404: error("App was not found."),
    },
  });
  return routes;
}
