import { z } from "@hono/zod-openapi";
import {
  ErrorResponse,
  GenericObject,
  InviteTokenParam,
  R2KeyParam,
  SlugParam,
  SubmissionConflictResponse,
  auth,
  binary,
  error,
  html,
  json,
  multipart,
  success,
  type RouteConfigDef,
  type RouteConfigList,
} from "./common";

const PublicApp = z
  .object({
    slug: z.string(),
    platform: z.string(),
  })
  .openapi("PublicApp");

const PublicScope = z
  .object({
    scope_type: z.enum(["full", "platform", "user_cohort", "ip_range", "device_group"]),
    scope_value: z.string(),
    release_id: z.string(),
    rollout_cohort_count: z.number().int().nullable().optional(),
  })
  .openapi("PublicScope");

const PublicAsset = z
  .object({
    platform: z.string(),
    arch: z.string().nullable().optional(),
    variant: z.string().nullable().optional(),
    filetype: z.string().openapi({
      description: "Artifact kind, e.g. `apk`. Externally-hosted builds report `binary`.",
    }),
    size_bytes: z.number().int(),
    sha256: z.string().openapi({
      description:
        "Lowercase hex SHA-256 of the artifact bytes as registered at release time. " +
        "Clients should verify downloaded bytes against it.",
    }),
    download_url: z.string().url().openapi({
      description:
        "For uploaded assets a signed, time-limited URL; for externally-hosted builds the " +
        "immutable release-bound `/dl/{slug}/releases/{releaseId}/{target}` route " +
        "(302 to the declared source URL).",
    }),
  })
  .openapi("PublicAsset");

const ReleaseNotes = z.record(z.string(), z.string()).nullable().openapi("ReleaseNotes");

const PublicLatestResponse = z
  .object({
    app: PublicApp,
    channel: z.string(),
    build: z.object({
      id: z.string(),
      version: z.string(),
      version_code: z.number().int(),
      release_type: z.string().optional(),
      changelog: z.string().nullable().optional(),
      release_notes: ReleaseNotes.optional(),
      force_update: z.boolean().optional(),
      released_at: z.number().int(),
    }),
    assets: z.array(PublicAsset),
    scoped: PublicScope,
    fallback_release: z.record(z.string(), z.unknown()).nullable(),
    expires_in: z.number().int(),
  })
  .openapi("PublicLatestResponse");

const PublicUpdateAvailableResponse = z
  .object({
    update_available: z.literal(true),
    app: PublicApp,
    channel: z.string(),
    current_version_code: z.number().int(),
    latest: z.object({
      build_id: z.string(),
      version: z.string(),
      version_code: z.number().int(),
      changelog: z.string().nullable().optional(),
      release_notes: ReleaseNotes.optional(),
      force_update: z.boolean(),
      released_at: z.number().int(),
      // Canonical public "what's new" page for this version.
      page_url: z.string().optional(),
    }),
    asset: PublicAsset,
    patch: z
      .object({
        from_version_code: z.number().int(),
        algorithm: z.string().openapi({
          description: "`archive-patcher-v1+gzip` (gzip-wrapped), `archive-patcher-v1+xz` (xz, LZMA2 dictionary at most 16 MiB), `archive-patcher-zucchini-v1+xz` (Zucchini delta inside the archive-patcher container, xz-compressed; Android SDK 0.16.0+) or `archive-patcher-v1` (uncompressed).",
        }),
        download_url: z.string().url(),
        size_bytes: z.number().int(),
        target_sha256: z.string().nullable(),
        from_sha256: z.string().nullable().openapi({
          description: "SHA-256 (lower-case hex) of the exact installed APK the patch applies to, or null for a patch stored without it. One version code can ship as several APKs (universal and per-ABI); a client whose installed APK has a different hash must not use the patch.",
        }),
      })
      .optional()
      .openapi({
        description: "Delta patch from the installed version, present only when one exists for a supported algorithm and is much smaller than the full APK. With `X-Hands-Installed-Sha256` (or `installed_sha256`), only a patch from that exact APK or one without `from_sha256` is offered; without it, a patch from an APK of the offered asset's arch is preferred. Then the smallest supported patch is offered; `asset` stays the fallback.",
      }),
    dex_metadata: z
      .array(z.object({
        profile_format: z.string().openapi({ description: "Compiled-profile format, as profgen names it: `v0_1_5_s` or `v0_1_0_p`." }),
        min_sdk: z.number().int(),
        max_sdk: z.number().int().nullable().openapi({ description: "Last Android API level that reads this format; null for no upper limit." }),
        download_url: z.string().url(),
        size_bytes: z.number().int(),
        sha256: z.string(),
      }))
      .optional()
      .openapi({
        description: "Dex metadata (`.dm`) files made from exactly the offered `asset` APK, present only when the build has them. Written as `base.dm` in the same install session as `base.apk` (also when the APK was rebuilt from a patch), Android compiles the app at install time. Verify `sha256` first: a damaged file makes the whole install fail.",
      }),
    scoped: PublicScope,
    expires_in: z.number().int(),
  })
  .openapi("PublicUpdateAvailableResponse");

const PublicNoUpdateResponse = z
  .object({
    update_available: z.literal(false),
    app: PublicApp,
    channel: z.string(),
    current_version_code: z.number().int(),
    latest_version_code: z.number().int(),
    scoped: PublicScope,
    checked_at: z.number().int(),
  })
  .openapi("PublicNoUpdateResponse");

const PublicUpdateCheckResponse = z
  .union([PublicUpdateAvailableResponse, PublicNoUpdateResponse])
  .openapi("PublicUpdateCheckResponse");

const PublicCliVersionsResponse = z
  .object({
    schema_version: z.literal(1),
    app: z.object({
      id: z.string(),
      slug: z.string(),
      platform: z.string(),
    }),
    channel: z.string(),
    target: z.object({ platform: z.string(), arch: z.string() }),
    truncated: z.boolean(),
    versions: z.array(z.object({
      version: z.string(),
      version_code: z.number().int(),
      status: z.enum(["active", "superseded"]),
      published_at: z.number().int(),
      release_id: z.string(),
      sha256: z.string(),
      size_bytes: z.number().int(),
    })),
  })
  .openapi("PublicCliVersionsResponse");

const PublicChannelsResponse = z
  .object({
    app: PublicApp,
    channels: z.array(GenericObject),
  })
  .openapi("PublicChannelsResponse");

const PublicReleaseNotesResponse = z
  .object({
    app: z.object({
      slug: z.string(),
      name: z.string(),
      platform: z.string(),
    }),
    requested_version_code: z.number().int().nullable(),
    lang: z.string().nullable(),
    releases: z.array(z.object({
      release_id: z.string(),
      status: z.string(),
      channel: z.string(),
      version: z.string(),
      version_code: z.number().int(),
      released_at: z.number().int(),
      changelog: z.string().nullable(),
      release_notes: ReleaseNotes,
    })),
  })
  .openapi("PublicReleaseNotesResponse");

const PublicTestflightLatestResponse = z
  .object({
    version_name: z.string(),
    version_code: z.number().int(),
    external_build_state: z.literal("IN_BETA_TESTING"),
    updated_at: z.number().int(),
  })
  .openapi("PublicTestflightLatestResponse");

const FeedbackSubmitResponse = z
  .object({
    id: z.string(),
    status: z.string(),
    attachments: z.number().int().optional(),
    attachment_names: z.array(z.string()).optional(),
    attachment_refs: z.array(z.object({
      id: z.string().uuid(),
      filename: z.string(),
    })).optional(),
    reference: z.string().optional(),
    ticket_url: z.string().nullable().optional(),
    idempotent_replay: z.boolean().optional(),
  })
  .openapi("FeedbackSubmitResponse");

const MetricsIngestRequest = z
  .object({
    version_name: z.string().optional(),
    version_code: z.number().int().optional(),
    channel: z.string().optional(),
    platform: z.string().optional(),
    arch: z.string().optional(),
    os_version: z.string().optional(),
    device_model: z.string().optional(),
    locale: z.string().optional(),
  })
  .catchall(z.unknown())
  .openapi("MetricsIngestRequest");

const MetricsIngestResponse = z.object({ ok: z.boolean() }).openapi("MetricsIngestResponse");

const InviteResponse = GenericObject.openapi("InviteResponse");

export function registerPublicRoutes(): RouteConfigList {
  const routes: RouteConfigDef[] = [];
  routes.push({
    method: "get",
    path: "/public/v2/apps/{slug}/latest",
    tags: ["Public update"],
    summary: "Check latest release for an app",
    description:
      "Resolves the best active release for a client on a channel, optionally filtered by product type and scoped by platform/cohort/IP. " +
      "`assets` has one unified shape regardless of where the bytes live: uploaded build assets are served via signed URLs, while " +
      "externally-hosted builds (e.g. `cli-binary` Node SEA, whose bytes stay on the declaring CDN) are projected from their registered " +
      "targets with `platform`/`arch` derived from the target name and `download_url` pointing at the immutable release-bound `/dl` route. " +
      "Every entry carries the `sha256` registered at release time so installers can verify downloaded bytes against the identity Hands resolved.",
    request: {
      params: SlugParam,
      query: z.object({
        channel: z.string().default("main").optional(),
        product_type: z.string().optional(),
        lang: z.string().optional(),
        device_id: z.string().optional(),
      }),
      headers: z.object({
        "X-Hands-Client-Platform": z.string().optional(),
        "X-Hands-Cohort": z.string().optional(),
        "X-Hands-Lang": z.string().optional(),
        "X-Hands-Device-Id": z.string().optional(),
      }),
    },
    responses: {
      200: success("Resolved release and downloadable assets.", PublicLatestResponse),
      404: error("App, channel, active release, or matching scoped release was not found. `code` distinguishes the cases: `app_not_found` | `channel_not_found` | `no_active_release` (the last covers every legitimately-empty state: new channel, all releases revoked, or nothing matching this client's scopes)."),
      500: error("Matched release data is inconsistent or signing failed."),
    },
  });

  routes.push({
    method: "get",
    path: "/public/apps/{slug}/latest",
    tags: ["Public update"],
    summary: "Legacy latest endpoint backed by the release resolver",
    request: {
      params: SlugParam,
      query: z.object({
        channel: z.string().default("main").optional(),
        product_type: z.string().optional(),
      }),
    },
    responses: {
      200: success("Resolved release and downloadable assets.", PublicLatestResponse),
      404: error("No matching release was found. Same `code` values as /latest: `app_not_found` | `channel_not_found` | `no_active_release` (this endpoint resolves through the same release lookup)."),
    },
  });

  routes.push({
    method: "get",
    path: "/public/v2/apps/{slug}/updates/check",
    tags: ["Public update"],
    summary: "Check whether a client should update",
    description:
      "SDK-friendly update check. Resolves the active release, compares version code, chooses one compatible asset, and returns update/no-update.",
    request: {
      params: SlugParam,
      query: z.object({
        // Optional at the schema level: cli-binary callers send `current_version`
        // (string) instead, and the android path's handler produces its own 400
        // ("current_version_code must be a non-negative number") — the validator
        // must not pre-empt either contract.
        current_version_code: z.coerce.number().int().min(0).optional(),
        current_version: z.string().optional(),
        channel: z.string().default("main").optional(),
        product_type: z.string().default("android-apk").optional(),
        platform: z.string().optional(),
        arch: z.string().optional(),
        filetype: z.string().default("apk").optional(),
        lang: z.string().optional(),
        device_id: z.string().optional(),
        delta_algorithms: z.string().optional().openapi({
          description: "Same as the X-Hands-Delta-Algorithms header.",
        }),
        installed_sha256: z.string().optional().openapi({
          description: "Same as the X-Hands-Installed-Sha256 header.",
        }),
      }),
      headers: z.object({
        "X-Hands-Client-Platform": z.string().optional(),
        "X-Hands-Client-Arch": z.string().optional(),
        "X-Hands-Cohort": z.string().optional(),
        "X-Hands-Lang": z.string().optional(),
        "X-Hands-Device-Id": z.string().optional(),
        "X-Hands-Delta-Algorithms": z.string().optional().openapi({
          description: "Delta patch algorithms the client can apply, comma-separated, e.g. `archive-patcher-v1+xz,archive-patcher-v1+gzip`. Unknown values are ignored. Without it the server offers only patches older SDKs understand (`archive-patcher-v1+gzip`, `archive-patcher-v1`).",
        }),
        "X-Hands-Installed-Sha256": z.string().optional().openapi({
          description: "SHA-256 (hex) of the installed APK (Android SDK 0.16.2+). A patch made from a different APK of the same version code is then never offered. Ignored unless it is 64 hex characters.",
        }),
      }),
    },
    responses: {
      200: success("Update decision.", PublicUpdateCheckResponse),
      400: error("current_version_code is missing or invalid."),
      404: error("No matching app, channel, release, or compatible asset was found."),
      500: error("Matched release data is inconsistent or signing failed."),
    },
  });

  routes.push({
    method: "get",
    path: "/public/v2/apps/{slug}/versions",
    tags: ["Public update"],
    summary: "List installable CLI-binary versions for a channel and target",
    description:
      "Returns universally rolled out active and superseded full-scope CLI releases whose exact target remains installable. " +
      "Draft, cancelled, hidden, future, incompatible, or malformed releases are never represented as available. " +
      "Partial-rollout releases remain available only through the device-aware update resolver and are excluded here. " +
      "Duplicate version identities must agree or the endpoint fails closed.",
    request: {
      params: SlugParam,
      query: z.object({
        channel: z.string().default("main").optional(),
        platform: z.string(),
        arch: z.string(),
        limit: z.coerce.number().int().min(1).max(100).default(20).optional(),
      }),
    },
    responses: {
      200: success("Installable version index for the requested target.", PublicCliVersionsResponse),
      400: error("Target or limit is invalid."),
      404: error("App or channel was not found."),
      409: error("The release ledger is too large or carries malformed/divergent exact-version identity."),
    },
  });

  routes.push({
    method: "get",
    path: "/public/v2/apps/{slug}/release-notes",
    tags: ["Public update"],
    summary: "Get structured public release notes",
    description:
      "Returns public release notes as structured per-language objects for consumers that need JSON instead of the HTML /notes page.",
    request: {
      params: SlugParam,
      query: z.object({
        version_code: z.coerce.number().int().optional(),
        channel: z.string().optional(),
        lang: z.string().optional(),
      }),
      headers: z.object({
        "Accept-Language": z.string().optional(),
      }),
    },
    responses: {
      200: success("Structured release notes.", PublicReleaseNotesResponse),
      404: error("App was not found or public history/release notes are disabled."),
    },
  });

  routes.push({
    method: "get",
    path: "/public/v2/apps/{slug}/testflight/latest",
    tags: ["Public update"],
    summary: "Get the newest external TestFlight build",
    description:
      "For iOS apps that opted in with public_testflight_latest. Returns the marketing version and integer build number of the newest build Hands last observed in external TestFlight testing (IN_BETA_TESTING), so a TestFlight build can compare its own CFBundleVersion and prompt the user to update in TestFlight. updated_at is in Unix milliseconds. Never includes download URLs, App Store Connect ids, beta group ids or TestFlight links.",
    request: { params: SlugParam },
    responses: {
      200: success("Newest build in external TestFlight testing.", PublicTestflightLatestResponse),
      404: error("App was not found or has not opted in (error: not found), or no build is currently stored as being in external testing (code: no_external_build)."),
    },
  });

  routes.push({
    method: "get",
    path: "/public/apps/{slug}/channels",
    tags: ["Public update"],
    summary: "List public channels for an app",
    request: { params: SlugParam },
    responses: {
      200: success("Channel list.", PublicChannelsResponse),
      404: error("App was not found."),
    },
  });

  routes.push({
    method: "post",
    path: "/public/v2/apps/{slug}/metrics",
    tags: ["Public metrics"],
    summary: "Report SDK runtime metrics",
    description:
      "Canonical SDK metrics ingest endpoint. Clients send a throttled launch/install ping with a stable per-install X-Hands-Device-Id and build/runtime metadata. This powers active-device and version-distribution analytics; it is not an unthrottled online heartbeat.",
    request: {
      params: SlugParam,
      query: z.object({ client_key: z.string().optional(), device_id: z.string().optional() }),
      headers: z.object({
        "X-Hands-Client-Key": z.string().optional(),
        "X-Hands-Device-Id": z.string().optional(),
      }),
      body: { content: json(MetricsIngestRequest), required: false },
    },
    responses: {
      202: success("Metrics accepted.", MetricsIngestResponse),
      400: error("Device id is missing or invalid."),
      401: error("Missing or invalid client key."),
      404: error("App was not found."),
    },
  });

  routes.push({
    method: "post",
    path: "/public/v2/apps/{slug}/devices",
    tags: ["Public metrics"],
    summary: "Compatibility alias for SDK runtime metrics",
    description:
      "Legacy alias for /public/v2/apps/{slug}/metrics. New SDKs should use /metrics.",
    request: {
      params: SlugParam,
      query: z.object({ client_key: z.string().optional(), device_id: z.string().optional() }),
      headers: z.object({
        "X-Hands-Client-Key": z.string().optional(),
        "X-Hands-Device-Id": z.string().optional(),
      }),
      body: { content: json(MetricsIngestRequest), required: false },
    },
    responses: {
      202: success("Metrics accepted.", MetricsIngestResponse),
      400: error("Device id is missing or invalid."),
      401: error("Missing or invalid client key."),
      404: error("App was not found."),
    },
  });

  routes.push({
    method: "post",
    path: "/public/v2/apps/{slug}/feedback",
    tags: ["Public feedback"],
    summary: "Submit feedback or crash report",
    description:
      "Accepts SDK/client feedback, bug reports, and crash reports. Requires the app client key in X-Hands-Client-Key or client_key. An optional multipart submission_id UUID makes retries idempotent: an exact replay returns the existing ticket, while reusing the UUID for a different payload returns 409. Trusted server proxies may send an optional opaque, integration-scoped X-Hands-Reporter-Id together with an app-scoped bearer token granted feedback:write; Hands persists the external subject as the pseudonymous ticket owner and rate-limits by reporter instead of the proxy's shared IP.",
    request: {
      params: SlugParam,
      query: z.object({ client_key: z.string().optional() }),
      headers: z.object({
        "X-Hands-Client-Key": z.string().optional(),
        "X-Hands-Reporter-Id": z.string().optional(),
        Authorization: z.string().optional(),
      }),
      body: {
        content: multipart(),
        required: true,
      },
    },
    responses: {
      200: success("Returned an existing ticket for an idempotent replay.", FeedbackSubmitResponse),
      201: success("Created feedback ticket.", FeedbackSubmitResponse),
      400: error("Invalid feedback payload."),
      401: error("Missing or invalid client key."),
      409: {
        description: "Submission id was already used. code is submission_reporter_mismatch (another reporter owns it) or submission_payload_mismatch (different payload; id is the existing ticket UUID only for the same trusted reporter).",
        content: json(SubmissionConflictResponse),
      },
      413: error("Attachment is too large."),
      429: error("Rate limit exceeded."),
    },
  });

  routes.push({
    method: "get",
    path: "/public/apps/{slug}/icon",
    tags: ["Public pages"],
    summary: "Download app icon",
    request: { params: SlugParam },
    responses: {
      200: { description: "Icon image.", content: binary() },
      404: error("App or icon was not found."),
    },
  });

  routes.push({
    method: "get",
    path: "/electron/{slug}/{channel}/{file}",
    tags: ["Public update"],
    summary: "Serve Electron generic-provider update metadata or artifacts",
    description:
      "Hosts electron-builder generated files as-is for electron-updater's generic provider. Store latest*.yml, installers, and .blockmap files as build assets on an active electron-installer release.",
    request: {
      params: z.object({
        slug: z.string().openapi({ param: { name: "slug", in: "path" } }),
        channel: z.string().openapi({ param: { name: "channel", in: "path" } }),
        file: z.string().openapi({
          param: { name: "file", in: "path" },
          example: "latest.yml",
        }),
      }),
      query: z.object({
        // The documented default is the current name; the resolver treats the legacy
        // `electron-installer` as equivalent, so an older client is not broken by it.
        product_type: z.string().default("desktop-installer").optional(),
      }),
    },
    responses: {
      200: { description: "Electron updater metadata or binary artifact.", content: binary() },
      404: error("No active Electron release or matching asset was found."),
    },
  });

  routes.push({
    method: "get",
    path: "/velopack/{slug}/{channel}/{file}",
    tags: ["Public update"],
    summary: "Serve a Velopack update feed or package",
    description:
      "Base URL for a Velopack app's UpdateManager (HTTP source) and for `vpk download http`. " +
      "`releases.<velopack channel>.json` lists the newest full package of the channel's active " +
      "`velopack` release and the delta packages of it and its predecessors; any other file is a " +
      "package or installer of one of those releases. Publish with `hands builds publish-velopack`.",
    request: {
      params: z.object({
        slug: z.string().openapi({ param: { name: "slug", in: "path" } }),
        channel: z.string().openapi({ param: { name: "channel", in: "path" } }),
        file: z.string().openapi({
          param: { name: "file", in: "path" },
          example: "releases.osx.json",
        }),
      }),
    },
    responses: {
      200: { description: "Velopack feed JSON, or the file itself when R2 signing is not configured.", content: binary() },
      302: { description: "Redirect to a short-lived signed URL for a package or installer." },
      404: error("No such file in the channel's Velopack releases."),
    },
  });

  routes.push({
    method: "get",
    path: "/public/r2/{key}",
    tags: ["Public downloads"],
    summary: "Download a signed public release artifact",
    description:
      "Serves an object whose `key` + `expires` were signed by a public resolution " +
      "endpoint (e.g. /public/v2/apps/{slug}/latest). The signature is the authorization: " +
      "this route accepts a matching row in either `active` or `draft` status, but no " +
      "public endpoint ever SIGNS a URL for a non-active release, so a draft key is never " +
      "reachable here in practice. Draft isolation is enforced by (1) resolution endpoints " +
      "filtering to `status = 'active'` before signing and (2) the HMAC signature gating " +
      "this route — NOT by the key path. Note: an active artifact's key is " +
      "`apps/{appId}/pending/{hash}` — `pending/` is content-addressed storage layout that " +
      "never moves on finalize, not a draft marker. Draft *metadata* (changelog, size) is " +
      "separately and intentionally discoverable via /notes by exact version_code on " +
      "public_history apps (a monotonic, unauthenticated integer — do not treat it as a " +
      "gate); the *artifact* is not. Do not assume 'drafts are invisible' or " +
      "'version_code protects them'.",
    request: {
      params: R2KeyParam,
      // Optional in the schema so the HANDLER (not the validator) produces the
      // machine-coded 400/403 (`expires_invalid` / `invalid_signature`) that
      // clients re-resolve against; making them required would surface a generic
      // validator 400 without `code` — a contract break.
      query: z.object({
        expires: z.coerce.number().int().optional(),
        sig: z.string().optional(),
      }),
    },
    responses: {
      200: { description: "Artifact stream.", content: binary() },
      302: { description: "Redirect to presigned object storage URL." },
      400: error("Malformed request. `code`: `key_required` | `expires_invalid`."),
      403: error("Signature check failed. `code`: `url_expired` (re-resolve from /latest for a fresh URL) | `invalid_signature`."),
      404: error("Object not downloadable at this key. `code`: `object_not_found` (no matching build asset / feedback attachment, or the R2 object is gone)."),
    },
  });

  routes.push({
    method: "get",
    path: "/share/{token}",
    tags: ["Public pages"],
    summary: "Render a public release share page",
    request: { params: InviteTokenParam },
    responses: {
      200: { description: "Share page HTML.", content: html() },
      404: error("Share link is expired, revoked, or unavailable."),
    },
  });

  routes.push({
    method: "post",
    path: "/share/{token}/unlock",
    tags: ["Public pages"],
    summary: "Unlock a password-protected share page",
    request: {
      params: InviteTokenParam,
      body: {
        content: {
          "application/x-www-form-urlencoded": {
            schema: z.object({ password: z.string() }),
          },
        },
        required: true,
      },
    },
    responses: {
      302: { description: "Redirects back to the share page after successful unlock." },
      401: error("Password is invalid."),
      404: error("Share link is expired, revoked, or unavailable."),
    },
  });

  routes.push({
    method: "get",
    path: "/share/{token}/download",
    tags: ["Public downloads"],
    summary: "Download a release share artifact",
    request: { params: InviteTokenParam },
    responses: {
      302: { description: "Redirects to a signed artifact URL." },
      401: error("Password unlock is required."),
      404: error("Share link is expired, revoked, or unavailable."),
    },
  });

  routes.push({
    method: "get",
    path: "/share/{token}/icon",
    tags: ["Public pages"],
    summary: "Download icon for a share page",
    request: { params: InviteTokenParam },
    responses: {
      200: { description: "Icon image.", content: binary() },
      404: error("Share or icon was not found."),
    },
  });

  routes.push({
    method: "get",
    path: "/apps/{slug}/latest",
    tags: ["Public pages"],
    summary: "Render the latest active release landing page",
    request: {
      params: SlugParam,
      query: z.object({ channel: z.string().optional(), lang: z.string().optional() }),
    },
    responses: {
      200: { description: "Latest release landing page HTML.", content: html() },
      404: error("App history is private or no active release exists."),
    },
  });

  routes.push({
    method: "get",
    path: "/apps/{slug}/latest/download",
    tags: ["Public downloads"],
    summary: "Download the latest active release artifact",
    request: {
      params: SlugParam,
      query: z.object({ channel: z.string().optional() }),
    },
    responses: {
      302: { description: "Redirects to a signed latest-release artifact URL." },
      404: error("App history is private or no active release exists."),
    },
  });

  routes.push({
    method: "get",
    path: "/apps/{slug}/history",
    tags: ["Public pages"],
    summary: "Render public version history",
    request: { params: SlugParam },
    responses: {
      200: { description: "Version history HTML.", content: html() },
      404: error("App history is disabled or unavailable."),
    },
  });

  routes.push({
    method: "get",
    path: "/apps/{slug}/history/{releaseId}/download",
    tags: ["Public downloads"],
    summary: "Download a version history release artifact",
    request: { params: SlugParam.merge(z.object({
      releaseId: z.string().openapi({
        param: { name: "releaseId", in: "path" },
        example: "rel_123",
      }),
    })) },
    responses: {
      302: { description: "Redirects to a signed artifact URL." },
      404: error("Release or public history page was not found."),
    },
  });

  routes.push({
    method: "get",
    path: "/api/invites/{token}",
    tags: ["Invites"],
    summary: "Read invite details before accepting",
    request: { params: InviteTokenParam },
    responses: {
      200: success("Invite details.", InviteResponse),
      404: error("Invite was not found."),
    },
  });
  return routes;
}

export { ErrorResponse };
