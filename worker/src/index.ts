import { handleGetPlayReviewStatus } from "./routes/play_review_status";
import { handlePublicDownloadsQueue, prewarmPublicDownloads, sweepPublicDownloads } from "./lib/public_downloads";
import { handleDeleteHarmonyAgcCertificates, handleListHarmonyAgcCertificates, handleCreateHarmonySigningJob, handleGetHarmonySigningJob, handleRunHarmonySigningJob, handleAddHarmonyDevices, handleCreateHarmonyIdentity, handleCreateHarmonyProfile, handleEnsureHarmonyAgcApp, handleListHarmonyDevices, handleListHarmonyIdentities, handleListHarmonyProfiles } from "./routes/harmony_signing";
import { handleCreateFeedbackRule, handleDeleteFeedbackRule, handleListFeedbackRules, handlePreviewFeedbackRule, handleUpdateFeedbackRule } from "./routes/feedback_rules";
import { jsonBodyLimit } from "./middleware/json_body_limit";
import { handleGetAppQuota } from "./routes/upstream_quota";
import { serveConsolePage } from "./lib/raft_host_sign_in";
import { handleApplyStoreProduct } from "./routes/store_products";
import { pollAgcInvitations } from "./lib/agc_poll";
import { pollGooglePlayReleases } from "./lib/play_release_poll";
import { storeReportsIngest } from "./lib/store_reports_schedule";
import { handleGetPlayStatsBucket, handlePutPlayStatsBucket, handleIngestPlayStats } from "./routes/play_stats";
import { handleAppleWebhook, handleCreateAppleWebhook, handleGetAppleWebhook, handleDeleteAppleWebhook, handleRegisterAppleWebhook } from "./routes/apple_webhooks";
import { handleStartGooglePlayOAuth, handleGooglePlayOAuthCallback } from "./routes/google_play_oauth";
import { handleUploadAgcMarketPackage, handleGetAgcMarketPackage } from "./routes/agc_market_packages";
import { handleCopyAgcListingToTest, handleUpdateAgcListingInfo, handleUpdateAgcListingLanguage, handleUploadAgcListingImages } from "./routes/agc_listing";
/**
 * quiver Worker entry
 *
 * Adapted from cloudflare/templates/containers-template (Hono + Containers pattern).
 * Extends with D1 (apps / builds / releases / channels / audit_logs) and R2 (APK binaries + icons).
 *
 * The ApkParserContainer class is bundled into the container image and runs
 * inside it. Class methods (onStart, parseApk) can use `(this.ctx as any).container.exec.bind((this.ctx as any).container)()`
 * to spawn processes within the container — see
 * https://developers.cloudflare.com/containers/execute-commands/
 */

import { Container, getRandom } from "@cloudflare/containers";
import { Hono } from "hono";
import { OpenAPIHono } from "@hono/zod-openapi";
import type { Context } from "hono";
import { cors } from "hono/cors";
import { httpResponseTelemetry, reporterErrorHandler } from "./middleware/http_response_telemetry";
import { publicDocAssetPaths, publicDocStaticAssetPath } from "./lib/public_docs";

import { authMiddleware, currentActor } from "./middleware/auth";
import { channelScopeGuard } from "./middleware/channel_scope";
import { requireHandsAdmin } from "./middleware/hands_admin";
import {
  handleAgentLoginAction,
  handleAgentExchange,
  handleAgentRefresh,
} from "./routes/agent_login";
import {
  handleAgentManifest,
  handleAgentHelp,
  handleAgentMigrationHelp,
  handleAuthConfig,
  handleDashboardRedirect,
  handleAuthLogin,
  handleAuthLogout,
  handleAuthMe,
  handleRaftCallback,
} from "./routes/auth";
import {
  handleInstallerLogin,
  handleInstallerLogout,
  handleInstallerRaftCallback,
  handleInstallerToken,
} from "./routes/installer_auth";
import { installerAuthMiddleware, type InstallerVariables } from "./lib/installer_auth";
import {
  handleDeleteInstallerSubscription,
  handleInstallerCatalog,
  handleInstallerManifest,
  handleInstallerSubscriptions,
  handlePutInstallerSubscription,
} from "./routes/installer";
import { handleHandsAdminOverview } from "./routes/hands_admin";
import {
  handleDeleteAgcCredentials,
  handleGetAgcCredentials,
  handleSetAgcCredentials,
  handleVerifyAgcCredentials,
} from "./routes/agc_credentials";
import { handleAppGalleryReview, handleGetAgcBuildSubmission, handleGetAgcSubmission, handleListAgcTestGroups, handleGetAgcAppInfo, handleCreateAgcTestGroup, handleDeleteAgcTestGroup, handleListAgcTesters, handleAddAgcTesters, handleRemoveAgcTesters, handleStartAgcInvitationTest, handleSubmitAgcInvitationTest, handleGetAgcPublicTest, handleUpdateAgcPublicTest, handleBindAgcPublicTestBuild } from "./routes/agc_testing";
import {
  handleListApps,
  handleCreateApp,
  handleTransferApp,
  handleGetApp,
  handleArchiveApp,
  handlePurgeApp,
  handleUpdateApp,
  handleUploadAppIcon,
  handlePublicAppIcon,
  handleGetClientKey,
  handleRotateClientKey,
  handleGetFeatureFlag,
  handleUpdateFeatureFlag,
} from "./routes/apps";
import {
  handlePublicListChannels,
} from "./routes/public";
import {
  handlePublicR2Download,
  handleReleaseAssetDownload,
  handleInternalR2Download,
  handlePublicCliBinaryVersions,
  handlePublicV2Latest,
  handlePublicV2UpdateCheck,
} from "./routes/public_v2";
import { handleElectronGenericAsset } from "./routes/electron";
import { handleVelopackAsset } from "./routes/velopack";
import {
  handleGetElectronMetadata,
  handleListElectronMetadata,
  handlePutElectronMetadata,
  handleRevertElectronMetadata,
} from "./routes/electron_metadata";
import { handleExternalLatestDl, handleExternalReleaseDl } from "./routes/external_dl";
import { handleCliInstaller, handleCliInstallerMetadata, handlePowerShellInstaller } from "./routes/cli_installer";
import {
  handleCreateReleaseShare,
  handleListReleaseShares,
  handlePublicReleaseShareDownload,
  handlePublicReleaseShare,
  handleRevokeReleaseShare,
  handleUpdateReleaseShare,
  handleRebindReleaseShare,
  handleListAppShares,
  handlePublicReleaseShareUnlock,
  handlePublicReleaseShareIcon,
} from "./routes/shares";
import {
  handlePublicFeedbackSubmit,
  handlePublicMinidumpSubmit,
  handleListFeedback,
  handleListFeedbackMaterialDelta,
  handleGetFeedback,
  handleUpdateFeedback,
  handleAddFeedbackComment,
  handleMakeFeedbackCommentInternal,
  handleResymbolicateFeedback,
  handleDeleteFeedbackAttachments,
  sweepPendingCrashAlerts,
  sweepStuckSymbolication,
  handleDownloadFeedbackAttachment,
  handleListCrashGroups,
  handleFeedbackStats,
  handleSendBackgroundSystemKillDailySummary,
  dispatchBackgroundSystemKillDailySummaries,
  handlePresignFeedbackAttachments,
  handleFeedbackMultipartPart,
  handleCompleteFeedbackMultipart,
  handleAbortFeedbackMultipart,
} from "./routes/feedback";
import { handleDeviceRegister, handleDeviceAnalytics, handleDeviceDetail, handleVersionAnalytics } from "./routes/analytics";
import { handleAppStats, handleAppStoreBreakdown } from "./routes/stats";
import { handleElectronDownloadStats } from "./routes/electron_download_stats";
import { handleEnableAscAnalyticsReports, handleIngestAscAnalytics } from "./routes/asc_analytics_requests";
import { handleAscPassthrough } from "./routes/app_store_api";
import { handleSessionEvent, handleReleaseHealth } from "./routes/sessions";
import {
  handlePublicAppHistory,
  handlePublicAppHistoryDownload,
  handlePublicLatestReleaseDownload,
  handlePublicLatestReleaseLanding,
  handlePublicVersionLanding,
  handlePublicReleaseNotes,
  handlePublicReleaseNotesJson,
} from "./routes/history";
import { handlePublicTestflightLatest } from "./routes/public_testflight";
import {
  handleCreateAppDeployToken,
  handleGetAppPermissionModel,
  handleListAppDeployTokens,
  handleRevokeAppDeployToken,
} from "./routes/deploy_tokens";
import {
  handleCreateTrustedPublisher,
  handleGithubOidcExchange,
  handleListTrustedPublishers,
  handleRevokeTrustedPublisher,
} from "./routes/trusted_publishers";
import {
  handleAppleAppId,
  handleCreateSigningJob,
  handleExportSigningIdentityBackup,
  handleGenerateAndroidSigningIdentity,
  handleGenerateAppleIosSigningIdentity,
  handleListSigningCertificateRequests,
  handleCreateSigningCertificateRequest,
  handleCompleteSigningCertificateRequest,
  handleCancelSigningCertificateRequest,
  handleGetSigningJob,
  handleGrantSigningIdentity,
  handleListSigningIdentities,
  handleListSigningApiKeySources,
  handleRevokeSigningIdentity,
  handleRunSigningJob,
  handleUngrantSigningIdentity,
  handleUploadSigningIdentity,
} from "./routes/signing";
import {
  handleCreateOrgAccessToken,
  handleListOrgAccessTokens,
  handleRevokeOrgAccessToken,
} from "./routes/org_access_tokens";
import {
  handleCreateReporterIntegration,
  handleListReporterIntegrations,
  handleUpdateReporterIntegration,
} from "./routes/reporter_integrations";
import {
  handleAddReporterComment,
  handleCloseReporterFeedback,
  handleDownloadReporterAttachment,
  handleGetReporterFeedback,
  handleListReporterFeedback,
  cleanupReporterFeedbackData,
} from "./routes/reporter_feedback";
import { handleReporterChanges } from "./routes/reporter_changes";
import { handleMintReporterSession } from "./routes/reporter_sessions";
import {
  handleBindReporterRouteSubject,
  handleBindReporterWebhook,
  handleGetReporterRouteMetadata,
} from "./routes/reporter_routes";
import {
  handleGetAscCredentials,
  handleSetAscCredentials,
  handleDeleteAscCredentials,
  handleVerifyAscCredentials,
} from "./routes/asc_credentials";
import {
  handleListTestflightGroups,
  handleTestflightExpire,
  handleTestflightPublish,
  handleTestflightPublishStatus,
  handleTestflightUpload,
  handleTestflightUploadStatus,
} from "./routes/testflight";
import {
  handleGetAppStoreReleaseStatus,
  handlePrepareAppStoreVersion,
  handleReleaseAppStoreVersion,
  handleSetAppStoreReleaseNotes,
  handleSubmitAppStoreVersion,
  handleWithdrawAppStoreVersion,
  handleAppStorePhasedRelease,
} from "./routes/app_store_release";
import { handlePushAppStoreLocalizations, handlePushAppStoreScreenshots } from "./routes/app_store_metadata";
import { handlePushAppInfo } from "./routes/app_store_app_info";
import { handleGetAppStorePreflight } from "./routes/app_store_preflight";
import { handleInspectAppStoreScreenshots } from "./routes/app_store_screenshot_inspection";
import { handleAppStoreReview } from "./routes/appstore_review";
import {
  handleGetBetaAppDescription,
  handleUpdateBetaAppDescription,
} from "./routes/testflight_beta_app_description";
import {
  handleCreateBetaGroup,
  handleListBetaGroups,
  handleUpdateBetaGroup,
} from "./routes/testflight_beta_groups";
import {
  handleGetBetaReviewDetail,
  handleUpdateBetaReviewDetail,
} from "./routes/testflight_beta_review_detail";
import {
  handleCloseTestflightCrash,
  handleCloseTestflightFeedback,
  handleGetTestflightCrashLog,
  handleBackfillTestflightCrashes,
  handleListTestflightCrashes,
  handleListTestflightFeedback,
} from "./routes/testflight_crashes";
import { handleGenerateDeltaPatches, handleDeltaSources } from "./routes/delta";
import { handleUploadApk } from "./routes/upload";
import {
  cleanupExpiredBuildAssetUploads,
  handleAbortBuildAssetUpload,
  handleBeginHostedBuildMigration,
  handleCompleteBuildAssetUpload,
  handleCompleteHostedBuildMigration,
  handleDeclareBuildAssetUpload,
  handleGetBuildAssetUpload,
} from "./routes/build_asset_uploads";
import { handleDesktopFilesComplete, handleDesktopFilesMissing, sweepAbandonedDesktopStaging } from "./routes/desktop_files";
import { handlePublicDesktopFile, handlePublicDesktopUpdate } from "./routes/desktop_public";
import {
  handleListOperations,
  handleGetOperation,
  handleRetryOperation,
  handleDeleteOperation,
  handleStreamOperations,
  createOperation,
  updateOperation,
} from "./routes/operations";
import {
  handleCreateBuild,
  handleCreateBuildAsset,
  handleDeleteBuild,
  handleDeleteBuildAsset,
  handleDownloadBuildAsset,
  handleGetBuild,
  handleListExternalBuildTargets,
  handleListBuildAssets,
  handleListBuilds,
  handlePublishExternalBuildVersion,
  handleUpdateBuild,
} from "./routes/builds";
import {
  handleBuildInventoryDiff,
  handleGetBuildInventory,
  handleRefreshBuildInventory,
} from "./routes/build_inventory";
import {
  handleCompleteAndroidReleaseArtifact,
  handleCreateAndroidReleaseArtifacts,
  handleGetAndroidReleaseArtifacts,
} from "./routes/android_release_artifacts";
import {
  handleCreateAcceptanceReceipt,
  handleGetPlayDistribution,
  handleHaltPlayDistribution,
  handleListDistributions,
  handleListReleaseReceipts,
  handlePromotePlayDistribution,
  handleSendPlayDistributionForReview,
  handleUpdatePlayReleaseNotes,
  handleUploadPlaySymbols,
  handleResumePlayDistribution,
} from "./routes/play_distribution";
import {
  handleGetPlayStoreListing,
  handleListPlayStoreListingReceipts,
  handlePushPlayStoreListing,
} from "./routes/play_store_listing";
import { handleProxyPlayApi } from "./routes/play_api_proxy";
import {
  handleDeleteGooglePlayBinding,
  handleDeleteGooglePlayReportsGrant,
  handleDisableGooglePlayBinding,
  handleEnableGooglePlayBinding,
  handleGetGooglePlayBinding,
  handleListGooglePlayTracks,
  handlePutGooglePlayBinding,
  handleVerifyGooglePlayBinding,
} from "./routes/google_play_bindings";
import {
  handleBumpRollout,
  handleCreateRelease,
  handleCreateReleaseDraft,
  handleDeleteRelease,
  handleForceUpdate,
  handleGetRelease,
  handleListReleases,
  handlePublishRelease,
  handleRollbackRelease,
  handleUpdateRelease,
  handleUpsertReleaseCheck,
  handleUpsertSequencedReleaseCheck,
  handleListReleaseChecks,
  handleListReleaseApprovals,
  handleApproveReleaseApproval,
  handleRejectReleaseApproval,
} from "./routes/releases";
import { handleListChannels, handleCreateChannel, handleUpdateChannel, handleDeleteChannel } from "./routes/channels";
import {
  handleAddDeviceGroupMember,
  handleCreateDeviceGroup,
  handleDeleteDeviceGroup,
  handleListDeviceGroups,
  handleRemoveDeviceGroupMember,
  handleUpdateDeviceGroup,
} from "./routes/device_groups";
import { handleListProductTypes, handleCreateProductType, handleUpdateProductType, handleDeleteProductType } from "./routes/product_types";
import { handleListReleaseTypes, handleCreateReleaseType, handleUpdateReleaseType, handleDeleteReleaseType } from "./routes/release_types";
import { handleListAuditLogs, handleListUserAudit } from "./routes/audit";
import {
  handleCreateAppWebhook,
  handleDeleteAppWebhook,
  handleListAppWebhookDeliveries,
  handleListAppWebhooks,
  handleUpdateAppWebhook,
  handleCreateWebhook,
  handleDeleteWebhook,
  handleListDeliveries,
  handleListWebhooks,
  handleWebhookQueue,
  reapWebhookDeliveries,
  handleUpdateWebhook,
  handleRotateWebhookSecret,
  handleTestWebhook,
  handleRotateAppWebhookSecret,
  handleTestAppWebhook,
} from "./routes/webhooks";
import {
  handleConnectRaftBot,
  handleCreateRaftNotification,
  handleDeleteRaftNotification,
  handleGetRaftNotifications,
  handleListRaftNotificationFailures,
  handleRaftNotificationWebhook,
  handleRetryRaftNotificationFailure,
  handleTestRaftNotification,
  handleUpdateRaftNotification,
} from "./routes/raft_notifications";
import { handleHealth } from "./routes/health";
import {
  handleAcceptInvite,
  handleAddAppMember,
  handleAddAppServerGrant,
  handleCreateOrgInvite,
  handleGetInvite,
  handleListAppMembers,
  handleListAppServerGrants,
  handleListOrgAuditLogs,
  handleListOrgInvites,
  handleListOrgMembers,
  handleListOrgs,
  handleRemoveAppMember,
  handleRemoveAppServerGrant,
  handleRemoveOrgMember,
  handleResendOrgInvite,
  handleRevokeOrgInvite,
  handleUpdateAppMember,
  handleUpdateAppServerGrant,
  handleUpdateOrgMember,
  handleUpdateOrg,
  handleTransferOrgOwnership,
} from "./routes/orgs";
import {
  requireAppRole,
  requireAppRoleOrFeedbackPermission,
  requireCurrentOrgRole,
  requireFeedbackTriageRole,
  requireOrgRole,
} from "./lib/permissions";
import { openApiDocument } from "./openapi";
import { localizeOpenApi } from "./openapi_locale";
import { publicPageLanguage, publicLanguageMenu } from "./lib/public_locale";
import { RAFT_PAGE_FONTS } from "./lib/raft_page_style";
import { scalarChineseLabels } from "./lib/scalar_locale";
import { feedbackRoutes } from "./openapi/feedback";
import { registerAppRoutes } from "./openapi/apps";
import { registerAndroidDistributionRoutes } from "./openapi/android_distribution";
import { registerAuthRoutes } from "./openapi/auth";
import { registerBuildRoutes } from "./openapi/builds";
import { registerOrgRoutes } from "./openapi/orgs";
import { registerPublicRoutes } from "./openapi/public";
import { registerReleaseRoutes } from "./openapi/releases";
import { registerSettingsRoutes } from "./openapi/settings";
import { registerAppStoreRoutes } from "./openapi/app_store";
import type { RouteConfigDef } from "./openapi/common";

// Single source of truth for request schemas: every documented route is bound
// through .openapi() so the handler can never drift from the spec again.
// Index keyed "METHOD {openapi-path}"; register*() producers keep loop
// generation, so paths only exist at runtime — this map is built here once.
const specIndex = new Map<string, RouteConfigDef>();
for (const cfg of [
  ...Object.values(feedbackRoutes),
  ...registerAuthRoutes(),
  ...registerPublicRoutes(),
  ...registerAppRoutes(),
  ...registerAndroidDistributionRoutes(),
  ...registerBuildRoutes(),
  ...registerReleaseRoutes(),
  ...registerOrgRoutes(),
  ...registerSettingsRoutes(),
  ...registerAppStoreRoutes(),
]) {
  specIndex.set(`${cfg.method.toUpperCase()} ${cfg.path}`, cfg);
}

// Look up a RouteConfig from a named domain map; throws at startup if the
// (method, path) isn't documented, so a spec↔route drift fails fast here
// instead of silently serving an unvalidated route.
const openapiLookup = (map: Record<string, RouteConfigDef>, key: string): RouteConfigDef => {
  const cfg = map[key];
  if (!cfg) throw new Error(`openapi route missing: ${key}`);
  return cfg;
};

const honoPathToSpecPath = (p: string) => p.replace(/:([A-Za-z0-9_]+)(\{[^}]*\})?/g, "{$1}");

// Routes whose request body isn't JSON (file uploads, streams, multipart)
// must stay raw — the zod-openapi validator would otherwise reject them.
const isJsonBoundRoute = (cfg: RouteConfigDef): boolean => {
  const content = cfg.request?.body?.content as Record<string, unknown> | undefined;
  if (!content) return true;
  return Object.keys(content).every((k) => k === "application/json" || k.endsWith("+json"));
};

// Route/middleware signatures differ across Hono generics; the binding layer
// accepts both and only preserves ordering.
type HandlerOrMw = (c: any, next?: any) => unknown;
const bindRoute = (
  target: any,
  method: string,
  path: string,
  handlers: HandlerOrMw[],
) => {
  const cfg = specIndex.get(`${method.toUpperCase()} ${honoPathToSpecPath(path)}`);
  // This route must consume its own bounded stream before parsing JSON.
  if (cfg && cfg.path !== "/api/apps/{appId}/store-products" && isJsonBoundRoute(cfg)) {
    const mw = handlers.slice(0, -1);
    target.openapi({ ...cfg, middleware: mw }, handlers[handlers.length - 1]);
  } else {
    target[method](path, ...handlers);
  }
};
const bindApp = (method: string, path: string, ...handlers: HandlerOrMw[]) =>
  bindRoute(app, method, path, handlers);
const bindAdmin = (method: string, path: string, ...handlers: HandlerOrMw[]) =>
  bindRoute(admin, method, path, handlers);
import {
  httpsRedirectUrl,
  requestOrigin,
} from "./lib/origin";

// ---------- Container binding (APK parser) ----------
//
// This class is compiled by wrangler and bundled into the container image.
// At runtime its methods run *inside* the container and have access to
// `(this.ctx as any).container.exec.bind((this.ctx as any).container)()` for spawning processes.

export interface ApkMetadata {
  package_name: string;
  version_name: string;
  version_code: number;
  min_sdk: number | null;
  target_sdk: number | null;
  app_label: string | null;
  signature_sha256: string;
  size_bytes: number;
  file_hash_sha256: string;
}

// Absolute paths inside the container image (Android SDK build-tools 34.0.0).
const AAPT_BIN = "/opt/android-sdk/build-tools/34.0.0/aapt";
const APKSIGNER_BIN = "/opt/android-sdk/build-tools/34.0.0/apksigner";
const TMP_DIR = "/tmp/quiver-apk";

export class ApkParserContainer extends Container<Env> {
  defaultPort = 8080;
  sleepAfter = "2m";
  // The library renews the idle timer only when a request starts, so a request
  // that runs longer than sleepAfter (a delta patch of a 34 MB APK takes more
  // than two minutes) had the container stopped under it mid-request
  // ("Container suddenly disconnected"). Requests in flight keep it awake.
  private inFlight = 0;

  override async containerFetch(
    requestOrUrl: Request | string | URL, portOrInit?: number | RequestInit, portParam?: number,
  ): Promise<Response> {
    this.inFlight += 1;
    try {
      return await super.containerFetch(requestOrUrl, portOrInit, portParam);
    } finally {
      this.inFlight -= 1;
      this.renewActivityTimeout();
    }
  }

  override async onActivityExpired() {
    if (this.inFlight > 0) return;
    await super.onActivityExpired();
  }

  override async onStart() {
    // Sanity check + PATH/env diagnostics so we can see exactly what's wrong.
    const decoder = new TextDecoder();

    const whereProc = await (this.ctx as any).container.exec.bind((this.ctx as any).container)(["which", "aapt"]);
    const whereOut = await whereProc.output();
    console.log(
      `[apk-parser] which aapt: exit=${whereOut.exitCode ?? "?"} stdout="${decoder.decode(whereOut.stdout ?? new Uint8Array()).trim()}" stderr="${decoder.decode(whereOut.stderr ?? new Uint8Array()).trim()}"`,
    );

    const directProc = await (this.ctx as any).container.exec.bind((this.ctx as any).container)([AAPT_BIN, "version"]);
    const directOut = await directProc.output();
    console.log(
      `[apk-parser] direct ${AAPT_BIN} version: exit=${directOut.exitCode ?? "?"} stdout="${decoder.decode(directOut.stdout ?? new Uint8Array()).trim()}" stderr="${decoder.decode(directOut.stderr ?? new Uint8Array()).trim()}"`,
    );

    const pathProc = await (this.ctx as any).container.exec.bind((this.ctx as any).container)(["sh", "-c", "echo $PATH && ls /opt/android-sdk/build-tools/ 2>&1 | head -5"]);
    const pathOut = await pathProc.output();
    console.log(
      `[apk-parser] PATH + ls: ${decoder.decode(pathOut.stdout ?? new Uint8Array()).trim()}`,
    );
  }

  override onStop() {
    console.log("[apk-parser] container stopped");
  }
  override onError(error: unknown) {
    console.log("[apk-parser] container error:", error);
  }

  /**
   * Parse an APK and return its metadata.
   *
   * Called by the Worker via `container.fetch(...)` after writing the APK
   * bytes to a known in-container path. This method runs in the container
   * and uses `(this.ctx as any).container.exec.bind((this.ctx as any).container)()` to spawn aapt / apksigner.
   *
   * Path convention: the worker writes the APK to /tmp/quiver-apk/<id>.apk
   * first, then calls this method with the id.
   */
  async parseApk(id: string): Promise<ApkMetadata> {
    const apkPath = `${TMP_DIR}/${id}.apk`;

    // 1. aapt dump badging
    const aaptProc = await (this.ctx as any).container.exec.bind((this.ctx as any).container)([
      AAPT_BIN,
      "dump",
      "badging",
      apkPath,
    ]);
    const aaptOut = await aaptProc.output();
    if (aaptOut.exitCode !== 0) {
      const err = new TextDecoder().decode(aaptOut.stderr);
      throw new Error(`aapt dump badging failed (exit ${aaptOut.exitCode}): ${err}`);
    }
    const badging = new TextDecoder().decode(aaptOut.stdout);

    // 2. apksigner verify --print-certs
    const sigProc = await (this.ctx as any).container.exec.bind((this.ctx as any).container)([
      APKSIGNER_BIN,
      "verify",
      "--print-certs",
      apkPath,
    ]);
    const sigOut = await sigProc.output();
    if (sigOut.exitCode !== 0) {
      const err = new TextDecoder().decode(sigOut.stderr);
      throw new Error(
        `apksigner verify failed (exit ${sigOut.exitCode}): ${err}`,
      );
    }
    const certsOut = new TextDecoder().decode(sigOut.stdout);

    // 3. parse
    return parseBadgingAndCerts(badging, certsOut, id);
  }
}

function parseBadgingAndCerts(
  badging: string,
  certsOut: string,
  id: string,
): ApkMetadata {
  const packageName = badging.match(/^package: name='([^']+)'/m)?.[1] ?? "";
  const versionMatch = badging.match(
    /^package: name='[^']+'\s+versionCode='(\d+)'\s+versionName='([^']+)'/m,
  );
  const versionCode = Number(versionMatch?.[1] ?? "0");
  const versionName = versionMatch?.[2] ?? "";
  const sdkLine = badging.match(/sdkVersion:'(\d+)'/);
  const targetSdkLine = badging.match(/targetSdkVersion:'(\d+)'/);
  const labelLine = badging.match(
    /^application-label(?:-[a-z]+)?:'([^']+)'/m,
  );
  const minSdk = sdkLine ? Number(sdkLine[1]) : null;
  const targetSdk = targetSdkLine ? Number(targetSdkLine[1]) : null;
  const appLabel = labelLine?.[1] ?? null;

  const sha256Match = certsOut.match(/SHA-256 digest:\s*([0-9a-fA-F:]+)/);
  const signatureSha256 = sha256Match?.[1]?.replace(/:/g, "").toLowerCase() ?? "";

  // We don't compute file_hash_sha256 in the container anymore — the
  // Worker computes it from the bytes it uploaded (in the upload endpoint).
  // The container is invoked *after* the upload, so the Worker passes the
  // hash in via the parse-apk endpoint as a separate field. To keep the
  // method signature minimal we just store it client-side and the Worker
  // merges it back in.
  return {
    package_name: packageName,
    version_name: versionName,
    version_code: versionCode,
    min_sdk: minSdk,
    target_sdk: targetSdk,
    app_label: appLabel,
    signature_sha256: signatureSha256,
    size_bytes: 0, // populated by Worker from the upload request
    file_hash_sha256: id, // placeholder; Worker overwrites with real hash
  };
}

// ---------- Hono app ----------

const app = new OpenAPIHono<{ Bindings: Env }>({
  // Validation failures keep our plain `{error}` shape rather than zod-openapi's
  // default {success,error:{issues}} so callers that already parse `error`
  // see a consistent payload.
  defaultHook: (result, c) => {
    if (!result.success) {
      // ZodError#message is a serialized JSON array of issues; surface a
      // human-readable path:message summary instead.
      const detail = result.error.issues
        .slice(0, 5)
        .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
        .join("; ");
      return c.json({ error: "invalid request", detail }, 400);
    }
  },
});

app.onError(reporterErrorHandler);
app.use("*", httpResponseTelemetry);
app.use("*", jsonBodyLimit);

app.use("*", async (c, next) => {
  const redirectUrl = httpsRedirectUrl(c);
  if (redirectUrl) {
    return c.redirect(redirectUrl, 308);
  }
  return next();
});

function allowedCorsOrigin(origin: string, env: Env): string | null {
  if (!origin) return "*";

  const allowed = (env.CORS_ALLOWED_ORIGINS || "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);

  for (const entry of allowed) {
    if (entry === "*") return origin;
    if (entry === origin) return origin;
    if (entry.includes("*")) {
      const pattern = new RegExp(
        `^${entry
          .split("*")
          .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
          .join(".*")}$`,
      );
      if (pattern.test(origin)) return origin;
    }
  }

  return null;
}

// CORS is intentionally driven by environment config so deployment-specific
// admin/dev origins are not hardcoded in server code.
app.use(
  "*",
  cors({
    origin: (origin, c) => allowedCorsOrigin(origin, c.env),
    allowMethods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
    allowHeaders: ["content-type", "authorization"],
    credentials: false,
  }),
);

bindApp("post", "/api/apple/webhooks/:configId", handleAppleWebhook);
// Internal callback for Hands-owned Raft App Bot destinations. The callback is
// public at the router level but accepts only an HMAC signed generic webhook.
bindApp("post", "/api/internal/raft-notifications/:subscriptionId", handleRaftNotificationWebhook);

// Public — health check (no auth)
bindApp("get", "/health", handleHealth);
bindApp("get", "/.well-known/raft-agent-manifest.json", handleAgentManifest);
// The default machine-readable contract remains English. The browser requests
// the translated reference explicitly; neither cookies nor Accept-Language alter
// the API contract returned by /openapi.json without a query parameter.
const openApiDocumentZh = localizeOpenApi(openApiDocument);
bindApp("get", "/openapi.json", (c) => {
  const zh = (c.req.query("lang") ?? "").toLowerCase().startsWith("zh");
  return c.json({
    ...(zh ? openApiDocumentZh : openApiDocument),
    servers: [
      { url: requestOrigin(c), description: zh ? "当前请求来源" : "Current request origin" },
      { url: "http://localhost:8787", description: zh ? "本地 Wrangler 开发环境" : "Local wrangler dev" },
    ],
  });
});
bindApp("get", "/api-docs", (c) => {
  const zh = (publicPageLanguage(c) ?? "").toLowerCase().startsWith("zh");
  return c.html(`<!doctype html>
<html lang="${zh ? "zh-CN" : "en"}">
  <head>
    <title>${zh ? "Hands API 参考" : "Hands API Reference"}</title>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
    ${RAFT_PAGE_FONTS}
    <style>
      /* Raft Design type and header; colours follow Scalar's own light/dark mode. */
      body { margin: 0; font-family: "Space Grotesk", Arial, "PingFang SC", "Noto Sans SC", system-ui, sans-serif; }
      .quiver-api-header {
        min-height: 56px;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 0 18px;
        border-bottom: 1px solid var(--scalar-border-color, oklch(0.1813 0.005 17.62 / 0.149));
        background: var(--scalar-background-1, #fff);
        color: var(--scalar-color-1, oklch(0.1813 0.005 17.62));
      }
      .quiver-api-header > a {
        display: inline-flex;
        align-items: center;
        gap: 10px;
        color: inherit;
        font-size: 18px;
        font-weight: 700;
        letter-spacing: -0.01em;
        text-decoration: none;
      }
      .quiver-api-header img { width: 32px; height: 32px; border-radius: 8px; }
      .quiver-api-header .hands-language { display: inline-flex; gap: 2px; padding: 2px; margin: 0 !important; white-space: nowrap; border: 1px solid var(--scalar-border-color, oklch(0.1813 0.005 17.62 / 0.149)); border-radius: 8px; font-size: 0 !important; }
      .quiver-api-header .hands-language a { color: var(--scalar-color-2, oklch(0.1813 0.005 17.62 / 0.678)) !important; text-decoration: none; padding: 4px 10px; border-radius: 6px; font-size: 13px; line-height: 18px; font-weight: 500; }
      .quiver-api-header .hands-language a[aria-current="page"] { color: var(--scalar-color-1, oklch(0.1813 0.005 17.62)) !important; background: var(--scalar-background-2, oklch(0.9642 0 0)); }
      #app { min-height: calc(100vh - 57px); }
    </style>
  </head>
  <body>
    <header class="quiver-api-header">
      <a href="/" aria-label="${zh ? "Hands 首页" : "Hands home"}">
        <img src="/favicon.svg" alt="" />
        <span>Hands</span>
      </a>
      ${publicLanguageMenu(c, zh ? "zh-CN" : "en")}
    </header>
    <div id="app"></div>
    ${zh ? `<script>${scalarChineseLabels}</script>` : ""}
    <script src="https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.76.4/dist/browser/standalone.js"></script>
    <script>
      Scalar.createApiReference('#app', {
        url: '${zh ? "/openapi.json?lang=zh-CN" : "/openapi.json"}',
        localization: { locale: '${zh ? "zh-CN" : "en"}' },
        ${zh ? "modelsSectionLabel: '模型'," : ""}
        theme: 'default',
        customCss: '#references { min-height: calc(100vh - 57px); } .scalar-app, .light-mode, .dark-mode { --scalar-font: "Space Grotesk", Arial, "PingFang SC", "Noto Sans SC", system-ui, sans-serif; --scalar-font-code: "Space Mono", ui-monospace, "SF Mono", Menlo, monospace; }'
      })
    </script>
  </body>
</html>`, 200, { "cache-control": "private, no-store", "vary": "*" });
});
async function handlePublicDocs(c: Context<{ Bindings: Env }>) {
  const path = new URL(c.req.url).pathname;
  // VitePress emits CSS, scripts, fonts and search chunks without Markdown
  // twins. Fetch only the generated static namespace, retaining SPA fallback
  // rejection so an absent asset cannot become an HTML success response.
  const staticPath = publicDocStaticAssetPath(path);
  if (staticPath) {
    const asset = await c.env.ASSETS.fetch(new Request(new URL(staticPath, c.req.url), c.req.raw));
    if (asset.status === 404 || (asset.headers.get("content-type") ?? "").includes("text/html")) {
      return c.text("Not found", 404);
    }
    return asset;
  }
  // Raw-markdown twins: /docs.md (machine index) and /docs/<slug>.md. The build
  // (admin/scripts/build-docs.mjs) emits these from the same source as the HTML,
  // so they stay in lockstep. Serve the asset as-is (ASSETS 404s for unknown
  // files) with a markdown content type — no trailing-slash normalization.
  if (path.endsWith(".md")) {
    const asset = await c.env.ASSETS.fetch(new Request(new URL(path, c.req.url), c.req.raw));
    // ASSETS runs in single-page-app mode: unknown paths fall back to
    // index.html (200, text/html). Treat that HTML fallback as not-found for a
    // .md request — only a real markdown asset should be served here.
    const assetType = asset.headers.get("content-type") ?? "";
    if (asset.status === 404 || assetType.includes("text/html")) {
      return c.text("Not found", 404);
    }
    const headers = new Headers(asset.headers);
    headers.set("content-type", "text/markdown; charset=utf-8");
    return new Response(asset.body, { status: asset.status, headers });
  }
  const assetPaths = publicDocAssetPaths(path);
  if (!assetPaths) return c.text("Not found", 404);

  // Cloudflare Assets uses SPA fallback for the admin app, so an unknown docs
  // URL would otherwise return the root index.html with status 200. Generated
  // articles always have a Markdown twin; use that file as the automatic docs
  // manifest before serving the article HTML.
  if (assetPaths.markdownTwinPath) {
    const twin = await c.env.ASSETS.fetch(
      new Request(new URL(assetPaths.markdownTwinPath, c.req.url), c.req.raw),
    );
    const twinType = twin.headers.get("content-type") ?? "";
    if (twin.status === 404 || twinType.includes("text/html")) {
      return c.text("Not found", 404);
    }
  }
  return c.env.ASSETS.fetch(new Request(new URL(assetPaths.htmlPath, c.req.url), c.req.raw));
}

bindApp("get", "/docs", handlePublicDocs);
bindApp("get", "/docs.md", handlePublicDocs);
bindApp("get", "/docs/*", handlePublicDocs);

bindApp("get", "/api/auth/config", handleAuthConfig);
bindApp("get", "/api/auth/dashboard", handleDashboardRedirect);
bindApp("get", "/api/auth/login", handleAuthLogin);
bindApp("get", "/login/raft/callback", handleRaftCallback);
bindApp("get", "/api/auth/me", handleAuthMe);
bindApp("get", "/api/agent/help", handleAgentHelp);
bindApp("get", "/api/agent/migration-help", handleAgentMigrationHelp);
bindApp("post", "/api/auth/logout", handleAuthLogout);
// Agent CLI login token endpoints (RFC 057) — PUBLIC: the grant+verifier / refresh
// token is itself the credential (OAuth-token-endpoint style), so no prior session.
bindApp("post", "/api/auth/agent/exchange", handleAgentExchange);
bindApp("post", "/api/auth/agent/refresh", handleAgentRefresh);

bindApp("get", "/api/installer/v1/auth/login", handleInstallerLogin);
bindApp("get", "/login/raft/installer/callback", handleInstallerRaftCallback);
bindApp("post", "/api/installer/v1/auth/token", handleInstallerToken);
bindApp("post", "/api/installer/v1/auth/logout", handleInstallerLogout);

const installer = new Hono<{ Bindings: Env; Variables: InstallerVariables }>();
installer.use("/api/installer/v1/*", installerAuthMiddleware);
installer.get("/api/installer/v1/catalog", handleInstallerCatalog);
installer.get("/api/installer/v1/subscriptions", handleInstallerSubscriptions);
installer.put("/api/installer/v1/subscriptions/:appId/:channel", handlePutInstallerSubscription);
installer.delete("/api/installer/v1/subscriptions/:appId/:channel", handleDeleteInstallerSubscription);
installer.get("/api/installer/v1/apps/:appId/channels/:channel/manifest", handleInstallerManifest);
app.route("/", installer);

bindApp("get", "/public/apps/:slug/latest", handlePublicV2Latest);
bindApp("get", "/public/apps/:slug/channels", handlePublicListChannels);

// v2 endpoints with scope resolution (publish-architecture §5.4).
bindApp("get", "/public/v2/apps/:slug/latest", handlePublicV2Latest);
bindApp("get", "/public/v2/apps/:slug/updates/check", handlePublicV2UpdateCheck);
bindApp("get", "/public/v2/apps/:slug/versions", handlePublicCliBinaryVersions);
bindApp("get", "/public/v2/apps/:slug/installer/:channel/:target", handleCliInstallerMetadata);
bindApp("get", "/public/v2/apps/:slug/release-notes", handlePublicReleaseNotesJson);
// iOS apps opted in via public_testflight_latest: newest external TestFlight build.
bindApp("get", "/public/v2/apps/:slug/testflight/latest", handlePublicTestflightLatest);
// Desktop apps: per-target update check and content-addressed bundle files.
bindApp("get", "/public/v2/apps/:slug/desktop/update", handlePublicDesktopUpdate);
bindApp("get", "/public/v2/apps/:slug/files/:sha256", handlePublicDesktopFile);
bindApp("get", "/public/r2/:key", handlePublicR2Download);
// Internal signed R2 fetch (delta-patch container pulls source APKs by key).
bindApp("get", "/internal/r2/:key", handleInternalR2Download);
bindApp("get", "/electron/:slug/:channel/:file", handleElectronGenericAsset);
bindApp("get", "/velopack/:slug/:channel/:file", handleVelopackAsset);
// One stored file of a release (delta patches, desktop manifests/archives, installer downloads).
bindApp("get", "/dl/:slug/releases/:releaseId/assets/:assetId", handleReleaseAssetDownload);
bindApp("get", "/dl/:slug/releases/:releaseId/:file", handleExternalReleaseDl);
bindApp("get", "/dl/:slug/:channel/install.sh", handleCliInstaller);
bindApp("get", "/dl/:slug/:channel/install.ps1", handlePowerShellInstaller);
bindApp("get", "/dl/:slug/:channel/:file", handleExternalLatestDl);
bindApp("get", "/share/:token/download", handlePublicReleaseShareDownload);
bindApp("get", "/share/:token", handlePublicReleaseShare);
bindApp("post", "/share/:token/unlock", handlePublicReleaseShareUnlock);
bindApp("get", "/share/:token/icon", handlePublicReleaseShareIcon);
bindApp("post", "/public/v2/apps/:slug/feedback", handlePublicFeedbackSubmit);
bindApp("post", "/public/v2/oidc/github/token", handleGithubOidcExchange);
bindApp("post", "/public/v2/apps/:slug/minidump", handlePublicMinidumpSubmit);
bindApp("post", "/public/v2/apps/:slug/devices", handleDeviceRegister);
bindApp("post", "/public/v2/apps/:slug/metrics", handleDeviceRegister);
bindApp("post", "/public/v2/apps/:slug/sessions", handleSessionEvent);
bindApp("post", "/public/v2/apps/:slug/feedback/presign", handlePresignFeedbackAttachments);
bindApp("put", "/public/v2/apps/:slug/feedback/multipart/part", handleFeedbackMultipartPart);
bindApp("post", "/public/v2/apps/:slug/feedback/multipart/complete", handleCompleteFeedbackMultipart);
bindApp("post", "/public/v2/apps/:slug/feedback/multipart/abort", handleAbortFeedbackMultipart);
app.openapi(openapiLookup(feedbackRoutes, "listReporter"), handleListReporterFeedback as any);
app.openapi(openapiLookup(feedbackRoutes, "mintReporterSession"), handleMintReporterSession as any);
app.openapi(openapiLookup(feedbackRoutes, "bindReporterRouteSubject"), handleBindReporterRouteSubject as any);
// Register the static path before :ticketId so it cannot be captured as an id.
app.openapi(openapiLookup(feedbackRoutes, "listReporterChanges"), handleReporterChanges as any);
app.openapi(openapiLookup(feedbackRoutes, "getReporter"), handleGetReporterFeedback as any);
// This route accepts both JSON and multipart. Use the shared mixed-body
// dispatcher so JSON validators do not run against multipart input. The
// handler authenticates and validates either representation itself.
bindApp("post", "/api/apps/:appId/reporter-feedback/:ticketId/comments", handleAddReporterComment);
app.openapi(openapiLookup(feedbackRoutes, "closeReporter"), handleCloseReporterFeedback as any);
app.openapi(openapiLookup(feedbackRoutes, "downloadReporterAttachment"), handleDownloadReporterAttachment as any);

bindApp("get", "/public/apps/:slug/icon", handlePublicAppIcon);
bindApp("get", "/apps/:slug/history", handlePublicAppHistory);
bindApp("get", "/apps/:slug/history/:releaseId/download", handlePublicAppHistoryDownload);
bindApp("get", "/apps/:slug/latest", handlePublicLatestReleaseLanding);
bindApp("get", "/apps/:slug/latest/download", handlePublicLatestReleaseDownload);
// Version-pinned landing (`/apps/raft-android/v/1.12.0`). The fixed `v`
// segment keeps it clear of console SPA routes (`/apps/:appId/<tab>`).
bindApp("get", "/apps/:slug/v/:version{[0-9A-Za-z._+-]{1,64}}", handlePublicVersionLanding);
bindApp("get", "/notes/:slug", handlePublicReleaseNotes);
bindApp("get", "/api/invites/:token", handleGetInvite);

function isWorkerRoute(pathname: string): boolean {
  return pathname === "/health" ||
    pathname === "/openapi.json" ||
    pathname === "/api-docs" ||
    pathname === "/docs" ||
    pathname === "/login/raft/callback" ||
    pathname === "/login/raft/installer/callback" ||
    pathname.startsWith("/api/") ||
    pathname.startsWith("/electron/") ||
    pathname.startsWith("/velopack/") ||
    pathname.startsWith("/public/") ||
    pathname.startsWith("/share/") ||
    pathname.startsWith("/docs/") ||
    pathname.startsWith("/.well-known/");
}

app.use("*", async (c, next) => {
  if ((c.req.method === "GET" || c.req.method === "HEAD") && !isWorkerRoute(new URL(c.req.url).pathname)) {
    return serveConsolePage(c.req.raw, (request) => c.env.ASSETS.fetch(request));
  }
  return next();
});

// Admin — protected by a Hands JWT or scoped deploy-token bearer auth.
// Exported so tests can enumerate the real route table rather than pattern-match
// the source: coverage should be decided by the router, not by whether a regex
// recognises a particular registration style.
export const admin = new OpenAPIHono<{
  Bindings: Env;
  Variables: {
    admin_account?: import("./middleware/auth").AdminAccount;
    admin_deploy_token?: import("./lib/deploy_tokens").AppDeployToken;
    admin_org_token_id?: string;
    admin_actor?: string;
    org_id?: string;
    org_role?: "owner" | "admin" | "member" | "viewer";
  };
}>({
  defaultHook: (result, c) => {
    if (!result.success) {
      // ZodError#message is a serialized JSON array of issues; surface a
      // human-readable path:message summary instead.
      const detail = result.error.issues
        .slice(0, 5)
        .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
        .join("; ");
      return c.json({ error: "invalid request", detail }, 400);
    }
  },
});
admin.use("*", authMiddleware);
// A channel-limited deploy token may only publish to its channels.
admin.use("*", channelScopeGuard());

// Agent CLI login (RFC 057) action — needs the authenticated agent session so it
// binds the grant to the pre-org-switch identity. Exchange/refresh are public.
bindAdmin("post", "/api/auth/agent/login", handleAgentLoginAction);

// Global Hands observability is server-admin scoped, not app-role scoped.
admin.use("/api/admin/observability/*", requireHandsAdmin);
bindAdmin("get", "/api/admin/observability/overview", handleHandsAdminOverview);

// Global error handler: surface unhandled exceptions as JSON instead of
// Hono's default empty "Internal Server Error" body. This makes every
// admin endpoint behave consistently when something downstream (D1 / R2 /
// Container / Access) throws, instead of forcing operators to read
// wrangler tail to figure out what went wrong.
admin.onError((err, c) => {
  console.error(
    `[admin ${c.req.method} ${c.req.path}] unhandled error: ${err instanceof Error ? err.stack ?? err.message : String(err)}`,
  );
  return c.json(
    {
      error: "internal server error",
      detail: err instanceof Error ? err.message : String(err),
    },
    500,
  );
});

// Container build readback. The deploy pipeline has no container probe at all: it passes
// --containers-rollout and prints the value, so "the workflow went green" has been the
// only evidence that a rebuilt image is serving. This route is the instrument for the
// container-side criterion - read it before and after a rollout.
//
// `build` comes from the container's own /health. On the image running today that key
// does not exist, so *key absent* means the old image is still serving and *key present*
// means the new one is - the old image cannot fabricate a key its code never emits, which
// rules out "the probe passed but hit the old image".
//
// Admin-gated on purpose. The exact deployed commit narrows a public repository's tree to
// one revision for anyone asking which known issues currently apply, and this readback is
// run by operators, not by clients. The gate is requireHandsAdmin, the same one the
// observability console uses: a session whose login-time server role is owner/admin on an
// allowed server. Before it was attached, any session, unscoped deploy token or dev token
// could read the commit.
bindAdmin("get", "/api/admin/container/build", requireHandsAdmin, async (c) => {
  const container = await getRandom(c.env.APK_PARSER, 1);
  const res = await container.fetch(new Request("http://container/health"));
  const body = await res.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    // Surface the raw body rather than a parse error: a container that answers with
    // something unparseable is a different failure from one that does not answer, and
    // collapsing them is how "no result" starts reading like "clean result".
    return c.json({ ok: false, status: res.status, raw: body.slice(0, 512) }, 502);
  }
  const build =
    typeof parsed === "object" && parsed !== null && "build" in parsed
      ? (parsed as { build?: unknown }).build
      : undefined;
  // How to read the response. `stamped` alone does not answer "is the old image still
  // serving", and the shorthand is what people quote:
  //
  //   ok:true   status:200  stamped:false  -> the old image is serving
  //   ok:false  status:5xx  stamped:false  -> the container answered but is unhealthy;
  //                                           NOT MEASURED, not a statement about which
  //                                           image is up
  //   (unreachable container throws, so there is no `stamped` field at all)
  //
  // Anything other than the first line is "not measured". Separating "could not read"
  // from "read an unstamped image" is the entire reason this endpoint exists, and the
  // separation is undone the moment someone reads one field instead of three.
  //
  // `stamped:true` needs no such qualification, and deliberately does not get one for
  // symmetry: the running image has no code that emits `build`, so a true cannot be
  // produced by anything except a rebuilt image.
  return c.json({
    ok: res.ok,
    status: res.status,
    // null, not omitted: an absent key here would be indistinguishable from this route
    // having failed to read one, which is the exact confusion the stamp exists to end.
    build: typeof build === "string" ? build : null,
    stamped: typeof build === "string",
  });
});

bindAdmin("get", "/api/orgs", handleListOrgs);
bindAdmin("patch", "/api/orgs/:orgId", requireOrgRole("orgId", "admin"), handleUpdateOrg);
bindAdmin("post", "/api/orgs/:orgId/transfer-ownership", requireOrgRole("orgId", "owner"), handleTransferOrgOwnership);
bindAdmin("get", "/api/orgs/:orgId/members", requireOrgRole("orgId", "viewer"), handleListOrgMembers);
bindAdmin("patch", "/api/orgs/:orgId/members/:accountId", requireOrgRole("orgId", "admin"), handleUpdateOrgMember);
bindAdmin("delete", "/api/orgs/:orgId/members/:accountId", requireOrgRole("orgId", "admin"), handleRemoveOrgMember);
bindAdmin("get", "/api/orgs/:orgId/invites", requireOrgRole("orgId", "admin"), handleListOrgInvites);
bindAdmin("post", "/api/orgs/:orgId/invites", requireOrgRole("orgId", "admin"), handleCreateOrgInvite);
bindAdmin("post", "/api/orgs/:orgId/invites/:inviteId/resend", requireOrgRole("orgId", "admin"), handleResendOrgInvite);
bindAdmin("delete", "/api/orgs/:orgId/invites/:inviteId", requireOrgRole("orgId", "admin"), handleRevokeOrgInvite);
bindAdmin("get", "/api/orgs/:orgId/audit-logs", requireOrgRole("orgId", "member"), handleListOrgAuditLogs);
// Org-level fine-grained access tokens. Org admin, session principals only.
bindAdmin("get", "/api/orgs/:orgId/access-tokens", requireOrgRole("orgId", "admin"), handleListOrgAccessTokens);
bindAdmin("post", "/api/orgs/:orgId/access-tokens", requireOrgRole("orgId", "admin"), handleCreateOrgAccessToken);
bindAdmin("delete", "/api/orgs/:orgId/access-tokens/:tokenId", requireOrgRole("orgId", "admin"), handleRevokeOrgAccessToken);

// Webhooks (P2.5.8)
bindAdmin("get", "/api/orgs/:orgId/webhooks", requireOrgRole("orgId", "admin"), handleListWebhooks);
bindAdmin("post", "/api/orgs/:orgId/webhooks", requireOrgRole("orgId", "admin"), handleCreateWebhook);
bindAdmin("patch", "/api/orgs/:orgId/webhooks/:webhookId", requireOrgRole("orgId", "admin"), handleUpdateWebhook);
bindAdmin("delete", "/api/orgs/:orgId/webhooks/:webhookId", requireOrgRole("orgId", "admin"), handleDeleteWebhook);
bindAdmin("get", "/api/orgs/:orgId/webhooks/:webhookId/deliveries", requireOrgRole("orgId", "admin"), handleListDeliveries);
bindAdmin("post", "/api/orgs/:orgId/webhooks/:webhookId/rotate-secret", requireOrgRole("orgId", "admin"), handleRotateWebhookSecret);
bindAdmin("post", "/api/orgs/:orgId/webhooks/:webhookId/test", requireOrgRole("orgId", "admin"), handleTestWebhook);
bindAdmin("get", "/api/apps/:appId/webhooks", requireAppRole("admin"), handleListAppWebhooks);
bindAdmin("post", "/api/apps/:appId/webhooks", requireAppRole("admin"), handleCreateAppWebhook);
bindAdmin("patch", "/api/apps/:appId/webhooks/:webhookId", requireAppRole("admin"), handleUpdateAppWebhook);
bindAdmin("delete", "/api/apps/:appId/webhooks/:webhookId", requireAppRole("admin"), handleDeleteAppWebhook);
bindAdmin("get", "/api/apps/:appId/webhooks/:webhookId/deliveries", requireAppRole("admin"), handleListAppWebhookDeliveries);
bindAdmin("post", "/api/apps/:appId/webhooks/:webhookId/rotate-secret", requireAppRole("admin"), handleRotateAppWebhookSecret);
bindAdmin("post", "/api/apps/:appId/webhooks/:webhookId/test", requireAppRole("admin"), handleTestAppWebhook);

// Hands-managed Raft App Bot notification destinations.
bindAdmin("get", "/api/apps/:appId/raft-notifications", requireAppRole("admin"), handleGetRaftNotifications);
bindAdmin("post", "/api/apps/:appId/raft-notifications/connect", requireAppRole("admin"), handleConnectRaftBot);
bindAdmin("post", "/api/apps/:appId/raft-notifications", requireAppRole("admin"), handleCreateRaftNotification);
bindAdmin("patch", "/api/apps/:appId/raft-notifications/:subscriptionId", requireAppRole("admin"), handleUpdateRaftNotification);
bindAdmin("delete", "/api/apps/:appId/raft-notifications/:subscriptionId", requireAppRole("admin"), handleDeleteRaftNotification);
bindAdmin("post", "/api/apps/:appId/raft-notifications/:subscriptionId/test", requireAppRole("admin"), handleTestRaftNotification);
bindAdmin("get", "/api/apps/:appId/raft-notifications/:subscriptionId/failures", requireAppRole("admin"), handleListRaftNotificationFailures);
bindAdmin("post", "/api/apps/:appId/raft-notifications/:subscriptionId/failures/:deliveryId/retry", requireAppRole("admin"), handleRetryRaftNotificationFailure);

// Scheduled reaper (no auth — Worker Cron Trigger schedules `scheduled()` in exports)
// bindApp("get", "/api/webhook-reaper", handleReapDeliveries);  // removed; use scheduled() instead

bindAdmin("post", "/api/invites/:token/accept", handleAcceptInvite);

bindAdmin("get", "/api/apps", requireCurrentOrgRole("viewer"), handleListApps);
bindAdmin("post", "/api/apps", requireCurrentOrgRole("member"), handleCreateApp);
bindAdmin("post", "/api/apps/:appId/transfer", requireAppRole("admin"), handleTransferApp);
bindAdmin("get", "/api/apps/:appId", requireAppRole("viewer"), handleGetApp);
bindAdmin("patch", "/api/apps/:appId", requireAppRole("admin"), handleUpdateApp);
bindAdmin("post", "/api/apps/:appId/archive", requireAppRole("admin"), handleArchiveApp);
bindAdmin("post", "/api/apps/:appId/purge", requireAppRole("admin"), handlePurgeApp);
bindAdmin("get", "/api/apps/:appId/feature-flags/:key", requireAppRole("viewer"), handleGetFeatureFlag);
bindAdmin("get", "/api/apps/:appId/reporter-feedback-metadata", requireAppRole("viewer"), handleGetReporterRouteMetadata);
bindAdmin("put", "/api/apps/:appId/reporter-integrations/:integrationId/webhooks/:webhookId",
  requireAppRole("admin"),
  handleBindReporterWebhook,
);
// Feature flags are rollout controls (like bump-rollout / force-update), so they
// sit at the publisher (ship) tier rather than admin.
bindAdmin("put", "/api/apps/:appId/feature-flags/:key", requireAppRole("publisher"), handleUpdateFeatureFlag);

bindAdmin("post", "/api/apps/:appId/store-products", requireAppRole("admin"), handleApplyStoreProduct);
bindAdmin("get", "/api/apps/:appId/builds", requireAppRole("viewer"), handleListBuilds);
bindAdmin("post", "/api/apps/:appId/builds", requireAppRole("publisher"), handleCreateBuild);
bindAdmin("post", "/api/apps/:appId/builds/publish-version",
  requireAppRole("publisher"),
  handlePublishExternalBuildVersion,
);
bindAdmin("get", "/api/apps/:appId/builds/:buildId", requireAppRole("viewer"), handleGetBuild);
bindAdmin("patch", "/api/apps/:appId/builds/:buildId", requireAppRole("publisher"), handleUpdateBuild);
bindAdmin("delete", "/api/apps/:appId/builds/:buildId", requireAppRole("admin"), handleDeleteBuild);
bindAdmin("get", "/api/apps/:appId/builds/:buildId/assets", requireAppRole("viewer"), handleListBuildAssets);
bindAdmin("get", "/api/apps/:appId/builds/:buildId/inventory", requireAppRole("viewer"), handleGetBuildInventory);
bindAdmin("get", "/api/apps/:appId/builds/:buildId/inventory/diff", requireAppRole("viewer"), handleBuildInventoryDiff);
bindAdmin("post", "/api/apps/:appId/builds/:buildId/inventory", requireAppRole("publisher"), handleRefreshBuildInventory);
bindAdmin("get", "/api/apps/:appId/builds/:buildId/external-targets",
  requireAppRole("viewer"),
  handleListExternalBuildTargets,
);
bindAdmin("post", "/api/apps/:appId/builds/:buildId/assets", requireAppRole("publisher"), handleCreateBuildAsset);
bindAdmin("post", "/api/apps/:appId/builds/:buildId/assets/uploads",
  requireAppRole("publisher"),
  handleDeclareBuildAssetUpload,
  handleGetBuildAssetUpload,
);
bindAdmin("get", "/api/apps/:appId/builds/:buildId/assets/:assetId/upload", requireAppRole("publisher"), handleGetBuildAssetUpload);
bindAdmin("post", "/api/apps/:appId/builds/:buildId/assets/:assetId/upload/complete",
  requireAppRole("publisher"),
  handleCompleteBuildAssetUpload,
);
bindAdmin("post", "/api/apps/:appId/builds/:buildId/assets/:assetId/upload/abort",
  requireAppRole("publisher"),
  handleAbortBuildAssetUpload,
);
// Desktop bundle files, content-addressed per app. Same authorization as the
// build-asset direct uploads above: publisher role or a deploy token.
bindAdmin("post", "/api/apps/:appId/desktop/files/missing", requireAppRole("publisher"), handleDesktopFilesMissing);
bindAdmin("post", "/api/apps/:appId/desktop/files/complete", requireAppRole("publisher"), handleDesktopFilesComplete);
bindAdmin("post", "/api/apps/:appId/builds/:buildId/hosted-migration",
  requireAppRole("publisher"),
  handleBeginHostedBuildMigration,
);
bindAdmin("post", "/api/apps/:appId/builds/:buildId/hosted-migration/complete",
  requireAppRole("publisher"),
  handleCompleteHostedBuildMigration,
);
bindAdmin("get", "/api/apps/:appId/builds/:buildId/assets/:assetId/download",
  requireAppRole("viewer"),
  handleDownloadBuildAsset,
);
bindAdmin("delete", "/api/apps/:appId/builds/:buildId/assets/:assetId",
  requireAppRole("admin"),
  handleDeleteBuildAsset,
);

// Mobile CI declares one Android release build with exactly one AAB and one
// APK. The pair is sealed independently but becomes ready only as one bundle.
bindAdmin("post", "/api/apps/:appId/android-release-artifacts",
  requireAppRole("publisher"),
  handleCreateAndroidReleaseArtifacts,
);
bindAdmin("get", "/api/apps/:appId/android-release-artifacts/:buildId",
  requireAppRole("viewer"),
  handleGetAndroidReleaseArtifacts,
);
bindAdmin("post", "/api/apps/:appId/android-release-artifacts/:buildId/assets/:assetId/complete",
  requireAppRole("publisher"),
  handleCompleteAndroidReleaseArtifact,
);

bindAdmin("get", "/api/apps/:appId/releases", requireAppRole("viewer"), handleListReleases);
bindAdmin("post", "/api/apps/:appId/releases", requireAppRole("publisher"), handleCreateRelease);
bindAdmin("post", "/api/apps/:appId/releases/draft", requireAppRole("publisher"), handleCreateReleaseDraft);
bindAdmin("get", "/api/apps/:appId/releases/:releaseId", requireAppRole("viewer"), handleGetRelease);
bindAdmin("patch", "/api/apps/:appId/releases/:releaseId", requireAppRole("publisher"), handleUpdateRelease);
bindAdmin("post", "/api/apps/:appId/releases/:releaseId/publish", requireAppRole("publisher"), handlePublishRelease);
// Release human-approval queue (task #239): list pending approvals, and approve /
// reject them. approve/reject additionally enforce human-only inside the handler.
bindAdmin("get", "/api/apps/:appId/release-approvals", requireAppRole("admin"), handleListReleaseApprovals);
bindAdmin("post", "/api/apps/:appId/release-approvals/:requestId/approve", requireAppRole("admin"), handleApproveReleaseApproval);
bindAdmin("post", "/api/apps/:appId/release-approvals/:requestId/reject", requireAppRole("admin"), handleRejectReleaseApproval);
bindAdmin("delete", "/api/apps/:appId/releases/:releaseId", requireAppRole("publisher"), handleDeleteRelease);
bindAdmin("post", "/api/apps/:appId/releases/:releaseId/rollback", requireAppRole("publisher"), handleRollbackRelease);
bindAdmin("get", "/api/apps/:appId/releases/:releaseId/electron-metadata", requireAppRole("viewer"), handleListElectronMetadata);
bindAdmin("get", "/api/apps/:appId/releases/:releaseId/electron-metadata/:file", requireAppRole("viewer"), handleGetElectronMetadata);
bindAdmin("put", "/api/apps/:appId/releases/:releaseId/electron-metadata/:file", requireAppRole("admin"), handlePutElectronMetadata);
bindAdmin("post", "/api/apps/:appId/releases/:releaseId/electron-metadata/:file/revert", requireAppRole("admin"), handleRevertElectronMetadata);
bindAdmin("post", "/api/apps/:appId/releases/:releaseId/bump-rollout", requireAppRole("publisher"), handleBumpRollout);
bindAdmin("post", "/api/apps/:appId/releases/:releaseId/force-update", requireAppRole("publisher"), handleForceUpdate);
bindAdmin("get", "/api/apps/:appId/releases/:releaseId/checks", requireAppRole("viewer"), handleListReleaseChecks);
bindAdmin("post", "/api/apps/:appId/releases/:releaseId/checks", requireAppRole("publisher"), handleUpsertReleaseCheck);
bindAdmin("post", "/api/apps/:appId/releases/:releaseId/checks/sequenced", requireAppRole("publisher"), handleUpsertSequencedReleaseCheck);
bindAdmin("get", "/api/apps/:appId/releases/:releaseId/distributions",
  requireAppRole("viewer"),
  handleListDistributions,
);
bindAdmin("get", "/api/apps/:appId/releases/:releaseId/distributions/play",
  requireAppRole("viewer"),
  handleGetPlayDistribution,
);
bindAdmin("post", "/api/apps/:appId/releases/:releaseId/distributions/play/promote",
  requireAppRole("publisher"),
  handlePromotePlayDistribution,
);
// Step two after promote with changes_not_sent_for_review: commit without the flag
// (ERROR_IF_IN_REVIEW; never cancels a review in progress). Same lock as promote.
bindAdmin("post", "/api/apps/:appId/releases/:releaseId/distributions/play/send-for-review",
  requireAppRole("publisher"),
  handleSendPlayDistributionForReview,
);
// Replace the Play release notes of a release already on a track, from its changelog.
// Never changes versionCodes, status or rollout. Same lock as promote.
bindAdmin("post", "/api/apps/:appId/releases/:releaseId/distributions/play/release-notes",
  requireAppRole("publisher"),
  handleUpdatePlayReleaseNotes,
);
// Backfill R8/ProGuard mapping / native symbols for a versionCode already on Play
// (dry run by default). Never touches a track or rollout. Same lock as promote.
bindAdmin("post", "/api/apps/:appId/releases/:releaseId/distributions/play/upload-symbols",
  requireAppRole("publisher"),
  handleUploadPlaySymbols,
);
bindAdmin("post", "/api/apps/:appId/releases/:releaseId/distributions/play/halt",
  requireAppRole("publisher"),
  handleHaltPlayDistribution,
);
bindAdmin("post", "/api/apps/:appId/releases/:releaseId/distributions/play/resume",
  requireAppRole("publisher"),
  handleResumePlayDistribution,
);
bindAdmin("get", "/api/apps/:appId/releases/:releaseId/receipts",
  requireAppRole("viewer"),
  handleListReleaseReceipts,
);
bindAdmin("post", "/api/apps/:appId/releases/:releaseId/receipts/acceptance",
  requireAppRole("publisher"),
  handleCreateAcceptanceReceipt,
);
// App-wide Play release states (what is in review, per track) and the
// production versionCode: live tracks.releases.list, else the poll's last states.
bindAdmin("get", "/api/apps/:appId/distributions/play/review-status", requireAppRole("viewer"), handleGetPlayReviewStatus);
// Rationed upstream calls (Google Play tracks.releases.list): spent and left per tier.
bindAdmin("get", "/api/apps/:appId/quota", requireAppRole("viewer"), handleGetAppQuota);
// Store listing text (edits.listings). App-scoped, not release-scoped.
// Reading opens (and deletes) a Play edit with the app's credential: publisher, like the push.
bindAdmin("get", "/api/apps/:appId/distributions/play/store-listing",
  requireAppRole("publisher"),
  handleGetPlayStoreListing,
);
bindAdmin("post", "/api/apps/:appId/distributions/play/store-listing",
  requireAppRole("publisher"),
  handlePushPlayStoreListing,
);
bindAdmin("get", "/api/apps/:appId/distributions/play/store-listing/receipts",
  requireAppRole("viewer"),
  handleListPlayStoreListingReceipts,
);
bindAdmin("post", "/api/apps/:appId/distributions/play/api",
  requireAppRole("viewer"),
  handleProxyPlayApi,
);
bindAdmin("post", "/api/apps/:appId/google-play-oauth/start", requireAppRole("admin"), handleStartGooglePlayOAuth);
bindAdmin("get", "/api/google-play/oauth/callback", handleGooglePlayOAuthCallback);
bindAdmin("get", "/api/apps/:appId/google-play-binding", requireAppRole("admin"), handleGetGooglePlayBinding);
bindAdmin("put", "/api/apps/:appId/google-play-binding", requireAppRole("admin"), handlePutGooglePlayBinding);
bindAdmin("post", "/api/apps/:appId/google-play-binding/tracks", requireAppRole("admin"), handleListGooglePlayTracks);
bindAdmin("post", "/api/apps/:appId/google-play-binding/verify", requireAppRole("admin"), handleVerifyGooglePlayBinding);
bindAdmin("post", "/api/apps/:appId/google-play-binding/enable", requireAppRole("admin"), handleEnableGooglePlayBinding);
bindAdmin("post", "/api/apps/:appId/google-play-binding/disable", requireAppRole("admin"), handleDisableGooglePlayBinding);
bindAdmin("delete", "/api/apps/:appId/google-play-binding", requireAppRole("admin"), handleDeleteGooglePlayBinding);
bindAdmin("delete", "/api/apps/:appId/google-play-reports-grant", requireAppRole("admin"), handleDeleteGooglePlayReportsGrant);
bindAdmin("get", "/api/apps/:appId/shares", requireAppRole("viewer"), handleListAppShares);
bindAdmin("post", "/api/apps/:appId/shares/:shareId/rebind", requireAppRole("publisher"), handleRebindReleaseShare);
bindAdmin("put", "/api/apps/:appId/icon", requireAppRole("publisher"), handleUploadAppIcon);
bindAdmin("get", "/api/apps/:appId/client-key", requireAppRole("admin"), handleGetClientKey);
bindAdmin("post", "/api/apps/:appId/rotate-client-key", requireAppRole("admin"), handleRotateClientKey);
bindAdmin("get", "/api/apps/:appId/feedback/crash-groups", requireAppRole("viewer"), handleListCrashGroups);
// Noise rules for crash and error reports (routes/feedback_rules.ts): viewers
// can list them; previewing and changing them needs the role that triages tickets.
bindAdmin("get", "/api/apps/:appId/feedback/rules", requireAppRole("viewer"), handleListFeedbackRules);
bindAdmin("post", "/api/apps/:appId/feedback/rules/preview", requireAppRoleOrFeedbackPermission("publisher", { orgMinimum: "member" }, "feedback:triage"), handlePreviewFeedbackRule);
bindAdmin("post", "/api/apps/:appId/feedback/rules", requireAppRoleOrFeedbackPermission("publisher", { orgMinimum: "member" }, "feedback:triage"), handleCreateFeedbackRule);
bindAdmin("patch", "/api/apps/:appId/feedback/rules/:ruleId", requireAppRoleOrFeedbackPermission("publisher", { orgMinimum: "member" }, "feedback:triage"), handleUpdateFeedbackRule);
bindAdmin("delete", "/api/apps/:appId/feedback/rules/:ruleId", requireAppRoleOrFeedbackPermission("publisher", { orgMinimum: "member" }, "feedback:triage"), handleDeleteFeedbackRule);
bindAdmin("get", "/api/apps/:appId/feedback/stats", requireAppRole("viewer"), handleFeedbackStats);
bindAdmin("post", "/api/apps/:appId/feedback/background-system-kills/daily-summary", requireAppRole("admin"), handleSendBackgroundSystemKillDailySummary);
bindAdmin("get", "/api/apps/:appId/analytics/devices", requireAppRole("viewer"), handleDeviceAnalytics);
bindAdmin("get", "/api/apps/:appId/analytics/versions", requireAppRole("viewer"), handleVersionAnalytics);
bindAdmin("get", "/api/apps/:appId/analytics/devices/:deviceId", requireAppRole("viewer"), handleDeviceDetail);
bindAdmin("get", "/api/apps/:appId/stats", requireAppRole("viewer"), handleAppStats);
bindAdmin("get", "/api/apps/:appId/stats/electron-downloads", requireAppRole("viewer"), handleElectronDownloadStats);
bindAdmin("get", "/api/apps/:appId/stats/app-store/breakdown", requireAppRole("viewer"), handleAppStoreBreakdown);
bindAdmin("post", "/api/apps/:appId/stats/app-store/analytics-report-requests", requireAppRole("admin"), handleEnableAscAnalyticsReports);
bindAdmin("post", "/api/apps/:appId/stats/app-store/ingest", requireAppRole("admin"), handleIngestAscAnalytics);
bindAdmin("post", "/api/apps/:appId/stats/google-play/ingest", requireAppRole("admin"), handleIngestPlayStats);
bindAdmin("get", "/api/apps/:appId/google-play/stats-bucket", requireAppRole("admin"), handleGetPlayStatsBucket);
bindAdmin("put", "/api/apps/:appId/google-play/stats-bucket", requireAppRole("admin"), handlePutPlayStatsBucket);
bindAdmin("get", "/api/apps/:appId/release-health", requireAppRole("viewer"), handleReleaseHealth);
bindAdmin("get", "/api/apps/:appId/feedback", requireAppRoleOrFeedbackPermission("viewer", {}, "feedback:read"), handleListFeedback);
bindAdmin("get", "/api/apps/:appId/feedback/material-delta", requireAppRoleOrFeedbackPermission("viewer", {}, "feedback:read"), handleListFeedbackMaterialDelta);
bindAdmin("get", "/api/apps/:appId/feedback/:ticketId", requireAppRoleOrFeedbackPermission("viewer", {}, "feedback:read"), handleGetFeedback);
bindAdmin("patch", "/api/apps/:appId/feedback/:ticketId", requireAppRoleOrFeedbackPermission("publisher", { orgMinimum: "member" }, "feedback:triage"), handleUpdateFeedback);
// Both actions share this endpoint; handleAddFeedbackComment splits them on `internal`.
bindAdmin("post", "/api/apps/:appId/feedback/:ticketId/comments", requireAppRoleOrFeedbackPermission("publisher", { orgMinimum: "member" }, "feedback:comment", "feedback:triage"), handleAddFeedbackComment);
// Making a reply internal is a triage action, like writing an internal note.
bindAdmin("patch", "/api/apps/:appId/feedback/:ticketId/comments/:commentId", requireAppRoleOrFeedbackPermission("publisher", { orgMinimum: "member" }, "feedback:triage"), handleMakeFeedbackCommentInternal);
bindAdmin("post", "/api/apps/:appId/feedback/:ticketId/symbolicate", requireFeedbackTriageRole(), handleResymbolicateFeedback);
bindAdmin("delete", "/api/apps/:appId/feedback/:ticketId/attachments", requireAppRole("admin"), handleDeleteFeedbackAttachments);
bindAdmin("get", "/api/apps/:appId/feedback/:ticketId/attachments/:attachmentId",
  // An attachment is the substance of most crash reports; reading a ticket
  // without being able to fetch its screenshot is not "read feedback".
  requireAppRoleOrFeedbackPermission("viewer", {}, "feedback:read"),
  handleDownloadFeedbackAttachment,
);
bindAdmin("get", "/api/apps/:appId/releases/:releaseId/shares", requireAppRole("viewer"), handleListReleaseShares);
bindAdmin("post", "/api/apps/:appId/releases/:releaseId/shares", requireAppRole("publisher"), handleCreateReleaseShare);
bindAdmin("patch", "/api/apps/:appId/releases/:releaseId/shares/:shareId", requireAppRole("publisher"), handleUpdateReleaseShare);
bindAdmin("delete", "/api/apps/:appId/releases/:releaseId/shares/:shareId", requireAppRole("publisher"), handleRevokeReleaseShare);

// Multipart APK upload → R2 (admin only, validates + audits)
bindAdmin("post", "/api/apps/:appId/upload", requireAppRole("publisher"), handleUploadApk);

// Operation log + SSE stream (admin)
bindAdmin("get", "/api/apps/:appId/operations", requireAppRole("viewer"), handleListOperations);
bindAdmin("get", "/api/apps/:appId/operations/stream", requireAppRole("viewer"), handleStreamOperations);
bindAdmin("get", "/api/apps/:appId/operations/:opId", requireAppRole("viewer"), handleGetOperation);
bindAdmin("post", "/api/apps/:appId/operations/:opId/retry", requireAppRole("publisher"), handleRetryOperation);
bindAdmin("delete", "/api/apps/:appId/operations/:opId", requireAppRole("admin"), handleDeleteOperation);

// Parse APK: write to R2, ask container to parse via exec(), return metadata
bindAdmin("post", "/api/parse-apk", requireCurrentOrgRole("member"), async (c) => {
  const ab = await c.req.arrayBuffer();
  if (ab.byteLength === 0) return c.json({ error: "empty body" }, 400);
  if (ab.byteLength > 200 * 1024 * 1024) {
    return c.json({ error: "APK too large (>200MB)" }, 413);
  }

  // Record operation log entry (start as in_progress).
  // NOTE: app_id is NULL for parse — parse runs before the user picks an app
  // (it's the very first step in the Upload dialog flow). operation_logs
  // app_id is nullable (migration 0003).
  const op = await createOperation(c.env.DB, {
    app_id: null,
    kind: "parse",
    actor: currentActor(c),
    input: JSON.stringify({ size_bytes: ab.byteLength }),
  });
  await updateOperation(c.env.DB, op.id, {
    status: "in_progress",
    progress: 0.1,
  });

  // 1. Compute hash and upload to a temp location in R2
  const bytes = new Uint8Array(ab);
  const hashBuffer = await crypto.subtle.digest("SHA-256", bytes);
  const fileHash = Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const tmpKey = `tmp/parse/${fileHash}.apk`;
  await c.env.APK_BUCKET.put(tmpKey, bytes, {
    httpMetadata: {
      contentType: "application/vnd.android.package-archive",
    },
  });

  await updateOperation(c.env.DB, op.id, { progress: 0.4 });

  // 2. Forward to container
  const container = await getRandom(c.env.APK_PARSER, 1);
  const fakeRequest = new Request("http://container/parse", {
    method: "POST",
    body: ab,
    headers: { "content-type": "application/octet-stream" },
  });
  try {
    const res = await container.fetch(fakeRequest);
    const text = await res.text();
    if (!res.ok) {
      console.error(
        `[parse-apk] container returned ${res.status}: ${text.slice(0, 500)}`,
      );
      await updateOperation(c.env.DB, op.id, {
        status: "failed",
        error: text.slice(0, 500),
        progress: 1,
        completed_at: Date.now(),
      });
      return c.json(
        {
          error: "parse failed",
          container_status: res.status,
          detail: text.slice(0, 500),
        },
        500,
      );
    }
    const metadata = JSON.parse(text);
    metadata.size_bytes = ab.byteLength;
    metadata.file_hash_sha256 = fileHash;
    c.env.APK_BUCKET.delete(tmpKey).catch(() => {});

    await updateOperation(c.env.DB, op.id, {
      status: "success",
      progress: 1,
      output: JSON.stringify(metadata),
      completed_at: Date.now(),
    });

    return c.json(metadata);
  } catch (err) {
    console.error(
      `[parse-apk] unexpected error: ${err instanceof Error ? err.stack ?? err.message : String(err)}`,
    );
    await updateOperation(c.env.DB, op.id, {
      status: "failed",
      error: (err as Error).message,
      progress: 1,
      completed_at: Date.now(),
    });
    // Return JSON error instead of letting Hono's default handler return
    // empty "Internal Server Error" — this is what masked the real cause
    // of the upload-500 bug for hours.
    return c.json(
      {
        error: "parse failed",
        detail: (err as Error).message,
      },
      500,
    );
  }
});

bindAdmin("get", "/api/apps/:appId/channels", requireAppRole("viewer"), handleListChannels);
bindAdmin("post", "/api/apps/:appId/channels", requireAppRole("admin"), handleCreateChannel);
bindAdmin("patch", "/api/apps/:appId/channels/:channelId", requireAppRole("admin"), handleUpdateChannel);
bindAdmin("delete", "/api/apps/:appId/channels/:channelId", requireAppRole("admin"), handleDeleteChannel);

bindAdmin("get", "/api/apps/:appId/device-groups", requireAppRole("publisher"), handleListDeviceGroups);
bindAdmin("post", "/api/apps/:appId/device-groups", requireAppRole("publisher"), handleCreateDeviceGroup);
bindAdmin("patch", "/api/apps/:appId/device-groups/:groupId", requireAppRole("publisher"), handleUpdateDeviceGroup);
bindAdmin("delete", "/api/apps/:appId/device-groups/:groupId", requireAppRole("publisher"), handleDeleteDeviceGroup);
bindAdmin("post", "/api/apps/:appId/device-groups/:groupId/members",
  requireAppRole("publisher"),
  handleAddDeviceGroupMember,
);
bindAdmin("delete", "/api/apps/:appId/device-groups/:groupId/members/:deviceId",
  requireAppRole("publisher"),
  handleRemoveDeviceGroupMember,
);

bindAdmin("get", "/api/apps/:appId/product-types", requireAppRole("viewer"), handleListProductTypes);
bindAdmin("post", "/api/apps/:appId/product-types", requireAppRole("admin"), handleCreateProductType);
bindAdmin("patch", "/api/apps/:appId/product-types/:ptId", requireAppRole("admin"), handleUpdateProductType);
bindAdmin("delete", "/api/apps/:appId/product-types/:ptId", requireAppRole("admin"), handleDeleteProductType);

bindAdmin("get", "/api/apps/:appId/release-types", requireAppRole("viewer"), handleListReleaseTypes);
bindAdmin("post", "/api/apps/:appId/release-types", requireAppRole("admin"), handleCreateReleaseType);
bindAdmin("patch", "/api/apps/:appId/release-types/:rtId", requireAppRole("admin"), handleUpdateReleaseType);
bindAdmin("delete", "/api/apps/:appId/release-types/:rtId", requireAppRole("admin"), handleDeleteReleaseType);

bindAdmin("get", "/api/apps/:appId/audit-logs", requireAppRole("viewer"), handleListAuditLogs);

// Per-user scoped audit (cross-app within orgs the caller is in).
bindAdmin("get", "/api/users/:accountId/audit", handleListUserAudit);
bindAdmin("get", "/api/apps/:appId/members", requireAppRole("viewer"), handleListAppMembers);
bindAdmin("post", "/api/apps/:appId/members", requireAppRole("admin"), handleAddAppMember);
bindAdmin("patch", "/api/apps/:appId/members/:accountId", requireAppRole("admin"), handleUpdateAppMember);
bindAdmin("delete", "/api/apps/:appId/members/:accountId", requireAppRole("admin"), handleRemoveAppMember);
bindAdmin("get", "/api/apps/:appId/server-grants", requireAppRole("viewer"), handleListAppServerGrants);
bindAdmin("post", "/api/apps/:appId/server-grants", requireAppRole("admin"), handleAddAppServerGrant);
bindAdmin("patch", "/api/apps/:appId/server-grants/:serverId", requireAppRole("admin"), handleUpdateAppServerGrant);
bindAdmin("delete", "/api/apps/:appId/server-grants/:serverId", requireAppRole("admin"), handleRemoveAppServerGrant);
bindAdmin("get", "/api/apps/:appId/deploy-tokens", requireAppRole("admin"), handleListAppDeployTokens);
bindAdmin("get", "/api/app-permissions", handleGetAppPermissionModel);
bindAdmin("post", "/api/apps/:appId/deploy-tokens", requireAppRole("admin"), handleCreateAppDeployToken);
bindAdmin("delete", "/api/apps/:appId/deploy-tokens/:tokenId", requireAppRole("admin"), handleRevokeAppDeployToken);
bindAdmin("get", "/api/apps/:appId/trusted-publishers", requireAppRole("admin"), handleListTrustedPublishers);
bindAdmin("post", "/api/apps/:appId/trusted-publishers", requireAppRole("admin"), handleCreateTrustedPublisher);
bindAdmin("delete", "/api/apps/:appId/trusted-publishers/:publisherId", requireAppRole("admin"), handleRevokeTrustedPublisher);
bindAdmin("get", "/api/orgs/:orgId/signing-identities", requireOrgRole("orgId", "admin"), handleListSigningIdentities);
bindAdmin("post", "/api/orgs/:orgId/signing-identities", requireOrgRole("orgId", "admin"), handleUploadSigningIdentity);
bindAdmin("get", "/api/orgs/:orgId/signing-identities/api-keys", requireOrgRole("orgId", "admin"), handleListSigningApiKeySources);
bindAdmin("post", "/api/orgs/:orgId/signing-identities/generate-android", requireOrgRole("orgId", "admin"), handleGenerateAndroidSigningIdentity);
bindAdmin("post", "/api/orgs/:orgId/signing-identities/generate-apple-ios", requireOrgRole("orgId", "admin"), handleGenerateAppleIosSigningIdentity);
bindAdmin("get", "/api/orgs/:orgId/signing-certificate-requests", requireOrgRole("orgId", "admin"), handleListSigningCertificateRequests);
bindAdmin("post", "/api/orgs/:orgId/signing-certificate-requests", requireOrgRole("orgId", "admin"), handleCreateSigningCertificateRequest);
bindAdmin("post", "/api/orgs/:orgId/signing-certificate-requests/:requestId/complete", requireOrgRole("orgId", "admin"), handleCompleteSigningCertificateRequest);
bindAdmin("delete", "/api/orgs/:orgId/signing-certificate-requests/:requestId", requireOrgRole("orgId", "admin"), handleCancelSigningCertificateRequest);
bindAdmin("post", "/api/orgs/:orgId/signing-identities/:identityId/backup", requireOrgRole("orgId", "admin"), handleExportSigningIdentityBackup);
bindAdmin("delete", "/api/orgs/:orgId/signing-identities/:identityId", requireOrgRole("orgId", "admin"), handleRevokeSigningIdentity);
bindAdmin("put", "/api/orgs/:orgId/signing-identities/:identityId/apps/:appId", requireOrgRole("orgId", "admin"), handleGrantSigningIdentity);
bindAdmin("delete", "/api/orgs/:orgId/signing-identities/:identityId/apps/:appId", requireOrgRole("orgId", "admin"), handleUngrantSigningIdentity);
bindAdmin("post", "/api/apps/:appId/signing/jobs", requireAppRole("publisher"), handleCreateSigningJob);
bindAdmin("post", "/api/apps/:appId/signing/jobs/:jobId/sign", requireAppRole("publisher"), handleRunSigningJob);
bindAdmin("get", "/api/apps/:appId/signing/jobs/:jobId", requireAppRole("publisher"), handleGetSigningJob);
bindAdmin("post", "/api/apps/:appId/signing/apple-app-id", requireAppRole("admin"), handleAppleAppId);
// HarmonyOS signing managed through AGC (routes/harmony_signing.ts).
bindAdmin("get", "/api/orgs/:orgId/harmony-signing/identities", requireOrgRole("orgId", "admin"), handleListHarmonyIdentities);
bindAdmin("post", "/api/orgs/:orgId/harmony-signing/identities", requireOrgRole("orgId", "admin"), handleCreateHarmonyIdentity);
bindAdmin("post", "/api/orgs/:orgId/harmony-signing/agc-certificates/list", requireOrgRole("orgId", "admin"), handleListHarmonyAgcCertificates);
bindAdmin("post", "/api/orgs/:orgId/harmony-signing/agc-certificates/delete", requireOrgRole("orgId", "admin"), handleDeleteHarmonyAgcCertificates);
bindAdmin("post", "/api/apps/:appId/harmony-signing/agc-app", requireAppRole("admin"), handleEnsureHarmonyAgcApp);
bindAdmin("get", "/api/apps/:appId/harmony-signing/devices", requireAppRole("admin"), handleListHarmonyDevices);
bindAdmin("post", "/api/apps/:appId/harmony-signing/devices", requireAppRole("admin"), handleAddHarmonyDevices);
bindAdmin("get", "/api/apps/:appId/harmony-signing/profiles", requireAppRole("admin"), handleListHarmonyProfiles);
bindAdmin("post", "/api/apps/:appId/harmony-signing/profiles", requireAppRole("admin"), handleCreateHarmonyProfile);
bindAdmin("post", "/api/apps/:appId/harmony-signing/jobs", requireAppRole("publisher"), handleCreateHarmonySigningJob);
bindAdmin("post", "/api/apps/:appId/harmony-signing/jobs/:jobId/sign", requireAppRole("publisher"), handleRunHarmonySigningJob);
bindAdmin("get", "/api/apps/:appId/harmony-signing/jobs/:jobId", requireAppRole("publisher"), handleGetHarmonySigningJob);
bindAdmin("get", "/api/apps/:appId/reporter-integrations", requireAppRole("admin"), handleListReporterIntegrations);
bindAdmin("post", "/api/apps/:appId/reporter-integrations", requireAppRole("admin"), handleCreateReporterIntegration);
bindAdmin("patch", "/api/apps/:appId/reporter-integrations/:integrationId",
  requireAppRole("admin"),
  handleUpdateReporterIntegration,
);

// App Store Connect API credentials (for Hands-orchestrated TestFlight uploads).
bindAdmin("get", "/api/apps/:appId/asc-credentials", requireAppRole("admin"), handleGetAscCredentials);
bindAdmin("post", "/api/apps/:appId/asc-credentials/verify", requireAppRole("admin"), handleVerifyAscCredentials);
// Uploading a build to TestFlight is a publishing action on your own app, the
  // same class as testflight-publish (already publisher). It was gated at admin,
  // which no deploy token can hold — publisher|viewer only — so a CI token could
  // never drive it and releases needed a human in the loop. The upload-only
  // action still cannot assign beta groups, notify testers, activate a Hands
  // release, or touch App Store production publishing.
  bindAdmin("post", "/api/apps/:appId/builds/:buildId/testflight-upload", requireAppRole("publisher"), handleTestflightUpload);

// App Store release: create version -> attach build -> localized notes -> submit.
// Publisher-gated throughout; submit is the only step with an external, hard-to-undo
// effect, and it refuses while another submission is already pending.
bindAdmin("post", "/api/apps/:appId/app-store/versions", requireAppRole("publisher"), handlePrepareAppStoreVersion);
bindAdmin("post", "/api/apps/:appId/app-store/versions/:versionId/notes", requireAppRole("publisher"), handleSetAppStoreReleaseNotes);
// Listing text and screenshots: explicit mode (dry_run | commit), no default.
bindAdmin("post", "/api/apps/:appId/app-store/versions/:versionId/localizations", requireAppRole("publisher"), handlePushAppStoreLocalizations);
bindAdmin("post", "/api/apps/:appId/app-store/versions/:versionId/app-info", requireAppRole("publisher"), handlePushAppInfo);
bindAdmin("post", "/api/apps/:appId/app-store/versions/:versionId/screenshots", requireAppRole("publisher"), handlePushAppStoreScreenshots);
bindAdmin("get", "/api/apps/:appId/app-store/versions/:versionId/screenshots", requireAppRole("viewer"), handleInspectAppStoreScreenshots);
bindAdmin("post", "/api/apps/:appId/app-store/versions/:versionId/submit", requireAppRole("publisher"), handleSubmitAppStoreVersion);
bindAdmin("post", "/api/apps/:appId/app-store/versions/:versionId/release", requireAppRole("publisher"), handleReleaseAppStoreVersion);
bindAdmin("post", "/api/apps/:appId/app-store/withdraw", requireAppRole("publisher"), handleWithdrawAppStoreVersion);
bindAdmin("post", "/api/apps/:appId/app-store/phased-release", requireAppRole("publisher"), handleAppStorePhasedRelease);
bindAdmin("get", "/api/apps/:appId/app-store/status", requireAppRole("viewer"), handleGetAppStoreReleaseStatus);
// Raw App Store Connect API call with the app's stored key; admins only, non-GET audited.
bindAdmin("post", "/api/apps/:appId/app-store/api", requireAppRole("admin"), handleAscPassthrough);
bindAdmin("get", "/api/apps/:appId/app-store/versions/:versionId/preflight", requireAppRole("viewer"), handleGetAppStorePreflight);
bindAdmin("get", "/api/apps/:appId/testflight-uploads/:buildUploadId", requireAppRole("viewer"), handleTestflightUploadStatus);
bindAdmin("get", "/api/apps/:appId/builds/:buildId/testflight-groups", requireAppRole("viewer"), handleListTestflightGroups);
bindAdmin("post", "/api/apps/:appId/builds/:buildId/testflight-expire", requireAppRole("admin"), handleTestflightExpire);
bindAdmin("post", "/api/apps/:appId/builds/:buildId/testflight-publish", requireAppRole("publisher"), handleTestflightPublish);
bindAdmin("get", "/api/apps/:appId/builds/:buildId/testflight-publish", requireAppRole("viewer"), handleTestflightPublishStatus);
bindAdmin("get", "/api/apps/:appId/appstore-review", requireAppRole("viewer"), handleAppStoreReview);
bindAdmin("get", "/api/apps/:appId/testflight-beta-app-description",
  requireAppRole("viewer"),
  handleGetBetaAppDescription,
);
bindAdmin("put", "/api/apps/:appId/testflight-beta-app-description",
  requireAppRole("publisher"),
  handleUpdateBetaAppDescription,
);
// App-level beta groups and Beta App Review Detail: reads for viewers, writes for app admins.
bindAdmin("get", "/api/apps/:appId/testflight-beta-groups", requireAppRole("viewer"), handleListBetaGroups);
bindAdmin("post", "/api/apps/:appId/testflight-beta-groups", requireAppRole("admin"), handleCreateBetaGroup);
bindAdmin("patch", "/api/apps/:appId/testflight-beta-groups/:groupId", requireAppRole("admin"), handleUpdateBetaGroup);
bindAdmin("get", "/api/apps/:appId/testflight-beta-review-detail", requireAppRole("viewer"), handleGetBetaReviewDetail);
bindAdmin("put", "/api/apps/:appId/testflight-beta-review-detail", requireAppRole("admin"), handleUpdateBetaReviewDetail);
bindAdmin("get", "/api/apps/:appId/testflight-feedback", requireAppRole("viewer"), handleListTestflightFeedback);
// Closing deletes the submission in App Store Connect: same bar as feedback triage.
bindAdmin("delete", "/api/apps/:appId/testflight-crashes/:submissionId",
  requireAppRoleOrFeedbackPermission("publisher", { orgMinimum: "member" }, "feedback:triage"),
  handleCloseTestflightCrash,
);
bindAdmin("delete", "/api/apps/:appId/testflight-feedback/:submissionId",
  requireAppRoleOrFeedbackPermission("publisher", { orgMinimum: "member" }, "feedback:triage"),
  handleCloseTestflightFeedback,
);
bindAdmin("post", "/api/apps/:appId/testflight-crashes/backfill", requireAppRole("admin"), handleBackfillTestflightCrashes);
bindAdmin("get", "/api/apps/:appId/testflight-crashes", requireAppRole("viewer"), handleListTestflightCrashes);
bindAdmin("get", "/api/apps/:appId/testflight-crashes/:submissionId/log",
  requireAppRole("viewer"),
  handleGetTestflightCrashLog,
);
bindAdmin("get", "/api/apps/:appId/appgallery-review", requireAppRole("viewer"), handleAppGalleryReview);
bindAdmin("put", "/api/apps/:appId/asc-credentials", requireAppRole("admin"), handleSetAscCredentials);
bindAdmin("delete", "/api/apps/:appId/asc-credentials", requireAppRole("admin"), handleDeleteAscCredentials);
// AppGallery Connect Service Account and legacy API client credentials for OHOS publishing.
bindAdmin("get", "/api/apps/:appId/agc-credentials", requireAppRole("admin"), handleGetAgcCredentials);
bindAdmin("put", "/api/apps/:appId/agc-credentials", requireAppRole("admin"), handleSetAgcCredentials);
bindAdmin("delete", "/api/apps/:appId/agc-credentials", requireAppRole("admin"), handleDeleteAgcCredentials);
bindAdmin("post", "/api/apps/:appId/agc-credentials/verify", requireAppRole("admin"), handleVerifyAgcCredentials);
bindAdmin("get", "/api/apps/:appId/agc-test-groups", requireAppRole("admin"), handleListAgcTestGroups);
bindAdmin("get", "/api/apps/:appId/agc-app-info", requireAppRole("admin"), handleGetAgcAppInfo);
bindAdmin("put", "/api/apps/:appId/agc-listing/languages/:lang", requireAppRole("admin"), handleUpdateAgcListingLanguage);
bindAdmin("post", "/api/apps/:appId/agc-listing/images", requireAppRole("admin"), handleUploadAgcListingImages);
bindAdmin("put", "/api/apps/:appId/agc-listing/info", requireAppRole("admin"), handleUpdateAgcListingInfo);
bindAdmin("post", "/api/apps/:appId/agc-test-groups", requireAppRole("admin"), handleCreateAgcTestGroup);
bindAdmin("delete", "/api/apps/:appId/agc-test-groups/:groupId", requireAppRole("admin"), handleDeleteAgcTestGroup);
bindAdmin("get", "/api/apps/:appId/agc-test-groups/:groupId/testers", requireAppRole("admin"), handleListAgcTesters);
bindAdmin("post", "/api/apps/:appId/agc-test-groups/:groupId/testers", requireAppRole("admin"), handleAddAgcTesters);
bindAdmin("post", "/api/apps/:appId/agc-test-groups/:groupId/testers/remove", requireAppRole("admin"), handleRemoveAgcTesters);
bindAdmin("post", "/api/apps/:appId/builds/:buildId/agc-market-package", requireAppRole("admin"), handleUploadAgcMarketPackage);
bindAdmin("get", "/api/apps/:appId/builds/:buildId/agc-market-package", requireAppRole("admin"), handleGetAgcMarketPackage);
// AppGallery invitation test from CI: upload, status, copy-to-test and submit
// are publishing actions on your own app, like testflight-upload/-publish, so a
// publisher deploy token (OIDC trusted publisher) can drive them. Test groups,
// testers, listing edits, credentials and formal packages stay admin.
bindAdmin("get", "/api/apps/:appId/builds/:buildId/agc-invitation-test", requireAppRole("publisher"), handleGetAgcBuildSubmission);
bindAdmin("post", "/api/apps/:appId/builds/:buildId/agc-invitation-test", requireAppRole("publisher"), handleStartAgcInvitationTest);
bindAdmin("get", "/api/apps/:appId/agc-public-test", requireAppRole("admin"), handleGetAgcPublicTest);
bindAdmin("put", "/api/apps/:appId/agc-public-test", requireAppRole("admin"), handleUpdateAgcPublicTest);
bindAdmin("post", "/api/apps/:appId/builds/:buildId/agc-public-test", requireAppRole("admin"), handleBindAgcPublicTestBuild);
bindAdmin("get", "/api/apps/:appId/agc-submissions/:submissionId", requireAppRole("publisher"), handleGetAgcSubmission);
bindAdmin("post", "/api/apps/:appId/agc-submissions/:submissionId/submit", requireAppRole("publisher"), handleSubmitAgcInvitationTest);
bindAdmin("post", "/api/apps/:appId/agc-submissions/:submissionId/copy-listing", requireAppRole("publisher"), handleCopyAgcListingToTest);
bindAdmin("post", "/api/apps/:appId/builds/:buildId/generate-delta-patches",
  requireAppRole("publisher"),
  handleGenerateDeltaPatches,
);
// delta-sources is a read-only listing; align it with every other GET at viewer.
bindAdmin("get", "/api/apps/:appId/delta-sources", requireAppRole("viewer"), handleDeltaSources);

bindAdmin("post", "/api/apps/:appId/apple-webhook", requireAppRole("admin"), handleCreateAppleWebhook);
bindAdmin("get", "/api/apps/:appId/apple-webhook", requireAppRole("admin"), handleGetAppleWebhook);
bindAdmin("delete", "/api/apps/:appId/apple-webhook", requireAppRole("admin"), handleDeleteAppleWebhook);
bindAdmin("post", "/api/apps/:appId/apple-webhook/register", requireAppRole("admin"), handleRegisterAppleWebhook);
app.route("/", admin);

// ============================================================================
// Scheduled handler — Worker Cron Trigger (every 5 min)
// Reaps pending webhook deliveries and POSTs them to subscriber URLs.
// ============================================================================

export interface ScheduledController {
  scheduledTime: number;
  cron: string;
}

export async function scheduled(
  controller: ScheduledController,
  env: Env,
  ctx: ExecutionContext,
): Promise<void> {
  const reaperStartedAt = Date.now();
  const reaper = reapWebhookDeliveries(env, {
    scheduledTime: controller.scheduledTime,
  }).then((summary) => {
    // Deliberately metadata-only: never log a subscriber URL, request body,
    // response body, signing secret, event id, or delivery id.
    console.info("hands_webhook_reaper_summary", JSON.stringify(summary));
  }).catch((error) => {
    console.error("hands_webhook_reaper_summary", JSON.stringify({
      scheduledTime: controller.scheduledTime,
      selected: 0,
      succeeded: 0,
      retried: 0,
      terminalized: 0,
      durationMs: Math.max(0, Date.now() - reaperStartedAt),
      errorCodes: { reaper_unhandled: 1 },
    }));
    throw error;
  });
  const scheduledTime = controller.scheduledTime || Date.now();
  const minuteOfDay = Math.floor(scheduledTime / 60_000) % 1440;
  const dailyBgKillSummary = minuteOfDay < 15
    ? dispatchBackgroundSystemKillDailySummaries(env, scheduledTime).catch(() => undefined)
    : Promise.resolve();
  ctx.waitUntil(Promise.all([
    reaper,
    dailyBgKillSummary,
    pollGooglePlayReleases(env),
    pollAgcInvitations(env),
    storeReportsIngest(env, scheduledTime),
    cleanupReporterFeedbackData(env),
    cleanupExpiredBuildAssetUploads(env),
    sweepAbandonedDesktopStaging(env).catch(() => undefined),
    // In sequence: the alert sweep clears a pending alert before it re-runs
    // symbolication, and the stuck-symbolication sweep must not pick that
    // ticket up in between and run it twice at once.
    sweepPendingCrashAlerts(env, scheduledTime).catch(() => undefined)
      .then(() => sweepStuckSymbolication(env, scheduledTime))
      .catch(() => undefined),
    sweepPublicDownloads(env).catch((error) => {
      console.warn("public download sweep failed", { error: error instanceof Error ? error.message : String(error) });
    }),
    prewarmPublicDownloads(env).catch((error) => {
      console.warn("public download prewarm failed", { error: error instanceof Error ? error.name : typeof error });
    }),
  ]).then(() => undefined));
}

/** Must match the public downloads queue in wrangler.hands.jsonc. */
const PUBLIC_DOWNLOADS_QUEUE_NAME = "hands-public-downloads";

// The Workers runtime only looks at the default export for handlers: a bare
// Hono app provides fetch but silently drops the cron trigger and queue
// consumer (`scheduled`/`queue` as named exports are never invoked). Export
// all three explicitly.
export default {
  fetch: app.fetch,
  scheduled,
  queue: (batch: MessageBatch<unknown>, env: Env) =>
    batch.queue === PUBLIC_DOWNLOADS_QUEUE_NAME
      ? handlePublicDownloadsQueue(batch as MessageBatch<any>, env)
      : handleWebhookQueue(batch as MessageBatch<any>, env),
};
