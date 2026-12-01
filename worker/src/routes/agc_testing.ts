import { recordAgcTransition } from "../lib/agc_events";
import type { Context } from "hono";
import { currentActor, type AdminEnv } from "../middleware/auth";
import { ensureAppRole, insertAuditLog } from "../lib/permissions";
import { agcCredentialKind, getAgcCredentials, type AgcApiClientCredential, type AgcServiceAccountCredential } from "../lib/agc_credentials";
import { addAgcTestPackage, AgcApiError, bindAgcTestPackage, createAgcInvitationVersion, createAgcServiceAccountJwt, exchangeAgcApiClientToken, AGC_PACKAGE_FAILED, AGC_PACKAGE_OK, getAgcCompileStatus, getAgcReviewStatus, getAgcTestVersionStatus, assessAgcTestVersionStatus, agcTestVersionSnapshot, loadAgcBuildExpectation, listAgcTestGroups, getAgcAppInfo, createAgcTestGroup, deleteAgcTestGroup, listAgcTesters, addAgcTester, removeAgcTesters, AGC_TESTER_DELETE_MAX, type AgcAuth, type AgcTestGroupType, requestAgcUpload, resolveAgcAppId, submitAgcTestVersion, updateAgcOpenTest, uploadAgcObject } from "../lib/agc_api";

export type AdminContext = Context<AdminEnv & { Bindings: Env }>;
type Submission = { id: string; app_id: string; build_id: string; state: string; external_app_id: string; external_version_id: string; external_package_id: string; provider_state_json: string; error_message: string | null; created_at: number; updated_at: number };
function publicSubmission(sub: Submission) {
  return { ...sub, provider_state: JSON.parse(sub.provider_state_json || "{}"), provider_state_json: undefined };
}
export async function resolveAgcAuth(c: AdminContext) {
  return resolveAgcAppAuth(c.env, c.req.param("appId") ?? "");
}

export function agcRouteErrorStatus(error: unknown) {
  // Huawei's 401/403 is about the AGC credential, not the caller's Hands session.
  if (error instanceof AgcApiError && (error.status === 401 || error.status === 403)) return 502;
  if (error instanceof AgcApiError && error.status >= 400 && error.status < 600) return error.status;
  return 502;
}

/**
 * The AGC app for group/public-test routes: from the main channel's package
 * name, or, when that is unset, the AGC app this Hands app already uploaded to
 * (the latest invitation-test or market-package attempt).
 */
export async function resolveAgcExternalApp(c: AdminContext, opts: { unique?: boolean } = {}) {
  const appId = c.req.param("appId") ?? "";
  const packageRow = await c.env.DB.prepare(
    "SELECT bundle_id FROM channels WHERE app_id = ?1 AND slug = 'main' LIMIT 1",
  ).bind(appId).first<{ bundle_id: string | null }>();
  const packageName = (packageRow?.bundle_id ?? "").trim();
  if (!packageName) {
    // Distinct AGC apps this Hands app uploaded to, newest first. Changes
    // refuse when the history names more than one.
    const known = await c.env.DB.prepare(
      `SELECT external_app_id, MAX(created_at) AS last_created FROM (
         SELECT external_app_id, created_at FROM market_submissions WHERE app_id = ?1 AND external_app_id IS NOT NULL AND external_app_id <> ''
         UNION ALL
         SELECT external_app_id, created_at FROM agc_market_packages WHERE app_id = ?1 AND external_app_id IS NOT NULL AND external_app_id <> ''
       ) GROUP BY external_app_id ORDER BY last_created DESC LIMIT 2`,
    ).bind(appId).all<{ external_app_id: string }>();
    const ids = (known.results ?? []).map((row) => row.external_app_id);
    if (ids.length === 0) throw new AgcApiError(400, "No AppGallery package name is set on the main channel.");
    if (opts.unique && ids.length > 1) throw new AgcApiError(409, "Earlier AGC uploads of this app went to several AGC apps; set the AppGallery package name on the main channel.");
    return { auth: await resolveAgcAuth(c), externalAppId: ids[0]! };
  }
  const auth = await resolveAgcAuth(c);
  return { auth, externalAppId: await resolveAgcAppId(auth, packageName, fetch, opts) };
}

function assessPublicTestStatus(status: Awaited<ReturnType<typeof getAgcTestVersionStatus>>, versionId: string, appId: string) {
  // Public-test draft routes have no Hands build row, so the queried provider
  // version id is the only expected identity. A returned version number alone
  // cannot prove which provider version answered the query.
  return assessAgcTestVersionStatus(status, {
    version_name: null,
    version_id: versionId,
    app_id: appId,
  });
}
export async function resolveAgcAppAuth(env: Env, appId: string) {
  if (!env.AGC_CRED_ENC_KEY) throw new Error("server is missing AGC_CRED_ENC_KEY");
  const credential = await getAgcCredentials(env.DB, env.AGC_CRED_ENC_KEY, appId);
  if (!credential) throw new AgcApiError(409, "no AGC credentials configured for this app");
  if (agcCredentialKind(credential) === "service_account") {
    return { accessToken: await createAgcServiceAccountJwt(credential as AgcServiceAccountCredential) };
  }
  const api = credential as AgcApiClientCredential;
  const token = await exchangeAgcApiClientToken(api);
  return { clientId: api.client_id, accessToken: token.access_token };
}
/**
 * Record a transition from `from`. Returns false, writing nothing, when the
 * row has meanwhile left that state: e.g. `upload --fresh` stopped it while
 * this request was waiting on Huawei, and a stopped attempt must stay stopped.
 */
async function event(db: D1Database, submissionId: string, from: string, state: string, detail: Record<string, unknown> = {}) {
  const old = await db.prepare("SELECT * FROM market_submissions WHERE id=?1").bind(submissionId).first<Submission>();
  if (!old) throw new Error("AGC submission not found");
  if (old.state !== from) return false;
  return recordAgcTransition(db, old, state, detail);
}
/** Terminal states from which a new upload of the same build may start. */
const RETRYABLE_STATES = new Set(["failed", "rejected", "stopped"]);
/**
 * States an attempt can be replaced from with `fresh`: its test version exists
 * on Huawei but was never submitted for review. A test version keeps its own
 * copy of the store-listing metadata, and Huawei refuses metadata writes to it
 * (releaseType 6), so listing changes made later need a new test version.
 */
const REPLACEABLE_STATES = new Set(["processing", "ready"]);
/** States whose outcome is decided on Huawei's side and must be re-read. */
const TRACKED_REVIEW_STATES = new Set(["testing_review", "testing_scheduled", "testing_active"]);
async function failSubmission(db: D1Database, submissionId: string, message: string, detail: Record<string, unknown> = {}) {
  const old = await db.prepare("SELECT * FROM market_submissions WHERE id=?1").bind(submissionId).first<Submission>();
  if (!old) throw new Error("AGC submission not found");
  return recordAgcTransition(db, old, "failed", detail, message);
}
/**
 * Read-only AppGallery listing-review status. Mirrors the App Store review
 * panel: no submission is performed and nothing is written — the credential is
 * used strictly to read. Provider enum values are passed through unmapped so an
 * unrecognised state is visible instead of being silently relabelled.
 */
export async function handleAppGalleryReview(c: AdminContext) {
  const appId = c.req.param("appId") ?? "";
  if (!c.env.AGC_CRED_ENC_KEY) return c.json({ error: "server is missing AGC_CRED_ENC_KEY" }, 500);
  const app = await c.env.DB.prepare("SELECT platform FROM apps WHERE id = ?1")
    .bind(appId)
    .first<{ platform: string }>();
  if (!app) return c.json({ error: "app not found" }, 404);
  // AppGallery is the HarmonyOS store. The canonical platform value is "ohos"
  // (see lib/app_platform.ts); "harmony" is not one of them, so comparing
  // against it made this route inapplicable for every real app.
  if (app.platform !== "ohos") return c.json({ platform: app.platform, applicable: false });

  let packageName: string | null = null;
  try {
    // Credential load is inside the guard: decryption and key parsing can
    // throw, and those messages must never escape to the caller either.
    const credential = await getAgcCredentials(c.env.DB, c.env.AGC_CRED_ENC_KEY, appId);
    if (!credential) return c.json({ configured: false, applicable: true });

    const packageRow = await c.env.DB.prepare(
      "SELECT bundle_id FROM channels WHERE app_id = ?1 AND slug = 'main' LIMIT 1",
    ).bind(appId).first<{ bundle_id: string | null }>();
    packageName = (packageRow?.bundle_id ?? "").trim() || null;
    if (!packageName) {
      return c.json({
        configured: true,
        applicable: true,
        package_name: null,
        needs_package_name: true,
        error: "No AppGallery package name is set on the main channel.",
      });
    }

    const agcAuth = await resolveAgcAuth(c);
    const externalAppId = await resolveAgcAppId(agcAuth, packageName);
    const review = await getAgcReviewStatus(agcAuth, externalAppId);
    return c.json({
      configured: true,
      applicable: true,
      package_name: packageName,
      agc_app_id: externalAppId,
      review,
    });
  } catch (error) {
    // Only AgcApiError carries a message we construct and control (provider
    // text plus HTTP status). Anything else — credential decryption, private
    // key parsing — returns a fixed string so an unbounded internal message
    // can never reach a viewer, and only its error class is logged.
    if (!(error instanceof AgcApiError)) {
      // Only a stable category, never the raw message: these are credential
      // decryption and private-key parsing failures, whose text can embed the
      // key material itself. A log sink is persistent storage like any other.
      console.error(
        `[appgallery-review] app ${appId}: unexpected ${
          error instanceof Error ? error.constructor.name : typeof error
        }`,
      );
    }
    const message = error instanceof AgcApiError
      ? error.message
      : "AppGallery review status is unavailable";
    return c.json({
      configured: true,
      applicable: true,
      package_name: packageName,
      review: null,
      review_error: message,
    });
  }
}

export async function handleStartAgcInvitationTest(c: AdminContext) {
  const appId = c.req.param("appId") ?? ""; const buildId = c.req.param("buildId") ?? "";
  const body = await c.req.json().catch(() => ({})) as { package_name?: unknown; test_desc?: unknown; onshelf_self_detect?: unknown; fresh?: unknown };
  const packageName = typeof body.package_name === "string" ? body.package_name.trim() : "";
  const description = typeof body.test_desc === "string" ? body.test_desc.trim() : "Hands invitation test";
  if (!packageName) return c.json({ error: "package_name is required" }, 400);
  // The stored AGC credential may reach other apps of the Huawei team, so the
  // target is pinned to the main channel's package name (cf. TestFlight's
  // bundle id check). Without one, only an app admin may choose the target.
  const mainChannel = await c.env.DB.prepare("SELECT bundle_id FROM channels WHERE app_id = ?1 AND slug = 'main' LIMIT 1")
    .bind(appId).first<{ bundle_id: string | null }>();
  const configuredPackage = (mainChannel?.bundle_id ?? "").trim();
  if (configuredPackage && configuredPackage !== packageName) {
    return c.json({ error: `package_name does not match the main channel's package name (${configuredPackage})` }, 400);
  }
  if (!configuredPackage) {
    const admin = await ensureAppRole(c, appId, "admin");
    if (!admin.ok) return c.json({ error: "set the AppGallery package name (bundle_id) on the main channel before a publisher can upload" }, 403);
  }
  const row = await c.env.DB.prepare(`SELECT ba.r2_key, ba.file_hash, ba.size_bytes, ba.filetype
    FROM builds b JOIN build_assets ba ON ba.build_id=b.id
    WHERE b.id=?1 AND b.app_id=?2 AND ba.platform='ohos' AND ba.filetype='app'`).bind(buildId, appId).first<{ r2_key: string; file_hash: string; size_bytes: number; filetype: string }>();
  if (!row) return c.json({ error: "signed OHOS .app asset not found for build" }, 404);
  let existing = await c.env.DB.prepare("SELECT * FROM market_submissions WHERE idempotency_key=?1").bind(`agc-invitation:${buildId}`).first<Submission>();
  if (existing && body.fresh === true && !RETRYABLE_STATES.has(existing.state)) {
    if (!REPLACEABLE_STATES.has(existing.state)) {
      return c.json({ error: "this attempt cannot be replaced: it is still uploading or was already submitted for review", submission: publicSubmission(existing) }, 409);
    }
    // The old AGC test version stays on Huawei, unsubmitted; Hands stops tracking it.
    const stopped = await recordAgcTransition(c.env.DB, existing, "stopped", { stopped_reason: "replaced_by_fresh_attempt" });
    if (!stopped) return c.json({ error: "this attempt changed while being replaced; check its status and retry" }, 409);
    await insertAuditLog(c.env.DB, c, { app_id: appId, action: "agc_test.replace", payload: { build_id: buildId, submission_id: existing.id, previous_state: existing.state } });
    existing = { ...existing, state: "stopped" };
  }
  if (existing && !RETRYABLE_STATES.has(existing.state)) return c.json({ submission: publicSubmission(existing) });
  // Retry after failed / rejected / stopped: a fresh AGC test version is
  // created. The old row keeps its events for history; it only gives up the
  // per-build idempotency key so the new attempt can claim it.
  if (existing) {
    // Guarded on the key: a concurrent retry that superseded the row first wins.
    const superseded = await c.env.DB.prepare("UPDATE market_submissions SET idempotency_key=?1, updated_at=?2 WHERE id=?3 AND idempotency_key=?4")
      .bind(`agc-invitation:${buildId}:superseded:${existing.id}`, Date.now(), existing.id, `agc-invitation:${buildId}`).run();
    if (superseded?.meta?.changes === 0) return c.json({ error: "another upload of this build started at the same time; check its status" }, 409);
  }
  const id = crypto.randomUUID(); const now = Date.now();
  await c.env.DB.prepare(`INSERT INTO market_submissions (id,app_id,build_id,provider,lane,state,idempotency_key,created_by_actor,created_at,updated_at)
    VALUES (?1,?2,?3,'appgallery','invitation_test','uploading',?4,?5,?6,?6)`).bind(id, appId, buildId, `agc-invitation:${buildId}`, currentActor(c), now).run();
  try {
    const agcAuth = await resolveAgcAuth(c); const externalAppId = await resolveAgcAppId(agcAuth, packageName);
    const versionId = await createAgcInvitationVersion(agcAuth, externalAppId, description, body.onshelf_self_detect === true);
    const fileName = `${packageName}-${buildId}.app`;
    const upload = await requestAgcUpload(agcAuth, externalAppId, fileName, row.file_hash, row.size_bytes);
    const object = await c.env.APK_BUCKET.get(row.r2_key); if (!object?.body) throw new Error("build asset is missing from R2");
    // A buffered body gives the OBS PUT an exact content length. P0B targets
    // ordinary app-sized artifacts; multipart streaming is the follow-up for
    // packages too large to buffer safely in one Worker invocation.
    await uploadAgcObject(upload, await object.arrayBuffer());
    const packageId = await addAgcTestPackage(agcAuth, externalAppId, fileName, upload.objectId);
    await c.env.DB.prepare("UPDATE market_submissions SET external_app_id=?1, external_version_id=?2, external_package_id=?3 WHERE id=?4").bind(externalAppId, versionId, packageId, id).run();
    await event(c.env.DB, id, "uploading", "processing", { package_name: packageName, external_app_id: externalAppId, version_id: versionId, package_id: packageId });
    await insertAuditLog(c.env.DB, c, { app_id: appId, action: "agc_test.upload", payload: { build_id: buildId, submission_id: id, package_name: packageName } });
    return c.json({ submission_id: id, state: "processing", external_app_id: externalAppId, version_id: versionId, package_id: packageId }, 202);
  } catch (e) {
    await failSubmission(c.env.DB, id, "AppGallery invitation upload failed; inspect this attempt before retrying");
    return c.json({ error: "AppGallery invitation upload failed", submission_id: id }, 502);
  }
}
export async function handleGetAgcBuildSubmission(c: AdminContext) {
  const sub = await c.env.DB.prepare(`SELECT * FROM market_submissions
    WHERE app_id=?1 AND build_id=?2 AND provider='appgallery' AND lane='invitation_test'
    ORDER BY created_at DESC LIMIT 1`)
    .bind(c.req.param("appId") ?? "", c.req.param("buildId") ?? "")
    .first<Submission>();
  return c.json({ submission: sub ? publicSubmission(sub) : null });
}

type PublicTestBody = {
  version_id?: unknown;
  package_id?: unknown;
  start_time?: unknown;
  end_time?: unknown;
  install_limit?: unknown;
  group_ids?: unknown;
};

function parsePublicTestBody(body: PublicTestBody) {
  const versionId = typeof body.version_id === "string" ? body.version_id.trim() : "";
  if (!versionId) return { error: "version_id is required" } as const;
  const numberField = (value: unknown, name: string) => {
    if (value === undefined) return undefined;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new Error(`${name} must be a non-negative number`);
    return value;
  };
  const groups = body.group_ids === undefined ? undefined : Array.isArray(body.group_ids)
    ? body.group_ids.filter((id): id is string => typeof id === "string" && id.trim() !== "").map((id) => id.trim())
    : null;
  if (groups === null) return { error: "group_ids must be an array of strings" } as const;
  const packageId = typeof body.package_id === "string" && body.package_id.trim() ? body.package_id.trim() : undefined;
  const startTime = numberField(body.start_time, "start_time");
  const endTime = numberField(body.end_time, "end_time");
  const installLimit = numberField(body.install_limit, "install_limit");
  return {
    versionId,
    packageId,
    update: {
      versionId,
      ...(startTime === undefined ? {} : { startTime }),
      ...(endTime === undefined ? {} : { endTime }),
      ...(installLimit === undefined ? {} : { publicTestInstallLimit: installLimit }),
      ...(groups === undefined ? {} : { newBindGroupIds: groups }),
    },
  } as const;
}

/** Read an existing Huawei public/open-test draft and its live review state. */
export async function handleGetAgcPublicTest(c: AdminContext) {
  const versionId = (c.req.query("version_id") ?? "").trim();
  if (!versionId) return c.json({ error: "version_id is required" }, 400);
  try {
    const { auth, externalAppId } = await resolveAgcExternalApp(c);
    const status = await getAgcTestVersionStatus(auth, externalAppId, versionId);
    const assessment = assessPublicTestStatus(status, versionId, externalAppId);
    return c.json({ public_test: { version_id: versionId, agc_app_id: externalAppId, provider_query: { app_id: externalAppId, version_id: versionId, release_type: 6 }, state: assessment.next, provider_state: { ...status, ...agcTestVersionSnapshot(status, assessment, Date.now()) } } });
  } catch (error) {
    const message = error instanceof AgcApiError ? error.message : "AppGallery public-test status is unavailable";
    return c.json({ error: message }, agcRouteErrorStatus(error) as any);
  }
}

/** Edit an existing public-test draft. This never submits it for review. */
export async function handleUpdateAgcPublicTest(c: AdminContext) {
  const body = await c.req.json().catch(() => ({})) as PublicTestBody;
  let parsed: ReturnType<typeof parsePublicTestBody>;
  try { parsed = parsePublicTestBody(body); } catch (error) { return c.json({ error: error instanceof Error ? error.message : "invalid public-test configuration" }, 400); }
  if ("error" in parsed) return c.json(parsed, 400);
  try {
    const { auth, externalAppId } = await resolveAgcExternalApp(c);
    await updateAgcOpenTest(auth, externalAppId, parsed.update);
    const status = await getAgcTestVersionStatus(auth, externalAppId, parsed.versionId);
    await insertAuditLog(c.env.DB, c, { app_id: c.req.param("appId") ?? "", action: "agc_public_test.update", payload: { version_id: parsed.versionId, ...parsed.update } });
    const assessment = assessPublicTestStatus(status, parsed.versionId, externalAppId);
    return c.json({ public_test: { version_id: parsed.versionId, agc_app_id: externalAppId, provider_query: { app_id: externalAppId, version_id: parsed.versionId, release_type: 6 }, state: assessment.next, provider_state: { ...status, ...agcTestVersionSnapshot(status, assessment, Date.now()) } } });
  } catch (error) {
    const message = error instanceof AgcApiError ? error.message : "AppGallery public-test update failed";
    return c.json({ error: message }, agcRouteErrorStatus(error) as any);
  }
}

/** Bind a ready Hands market package to an existing public-test draft. */
export async function handleBindAgcPublicTestBuild(c: AdminContext) {
  const appId = c.req.param("appId") ?? "";
  const buildId = c.req.param("buildId") ?? "";
  const body = await c.req.json().catch(() => ({})) as PublicTestBody;
  let parsed: ReturnType<typeof parsePublicTestBody>;
  try { parsed = parsePublicTestBody(body); } catch (error) { return c.json({ error: error instanceof Error ? error.message : "invalid public-test configuration" }, 400); }
  if ("error" in parsed) return c.json(parsed, 400);
  const pkg = await c.env.DB.prepare("SELECT * FROM agc_market_packages WHERE app_id=?1 AND build_id=?2").bind(appId, buildId).first<{ state: string; external_app_id: string | null; external_package_id: string | null }>();
  if (!pkg) return c.json({ error: "no AGC market package exists for this build" }, 404);
  if (pkg.state !== "ready" || !pkg.external_app_id || !pkg.external_package_id) return c.json({ error: "AGC market package is not ready; reconcile it before binding", package: pkg }, 409);
  if (parsed.packageId && parsed.packageId !== pkg.external_package_id) {
    return c.json({ error: "package_id must match the ready Hands market package" }, 400);
  }
  try {
    const auth = await resolveAgcAuth(c);
    await bindAgcTestPackage(auth, pkg.external_app_id, parsed.versionId, parsed.packageId ?? pkg.external_package_id);
    if (Object.keys(parsed.update).length > 1) await updateAgcOpenTest(auth, pkg.external_app_id, parsed.update);
    const status = await getAgcTestVersionStatus(auth, pkg.external_app_id, parsed.versionId);
    await insertAuditLog(c.env.DB, c, { app_id: appId, action: "agc_public_test.bind", payload: { build_id: buildId, version_id: parsed.versionId, package_id: parsed.packageId ?? pkg.external_package_id } });
    const assessment = assessPublicTestStatus(status, parsed.versionId, pkg.external_app_id);
    return c.json({ public_test: { version_id: parsed.versionId, agc_app_id: pkg.external_app_id, provider_query: { app_id: pkg.external_app_id, version_id: parsed.versionId, release_type: 6 }, state: assessment.next, provider_state: { ...status, ...agcTestVersionSnapshot(status, assessment, Date.now()) } }, package_id: parsed.packageId ?? pkg.external_package_id });
  } catch (error) {
    const message = error instanceof AgcApiError ? error.message : "AppGallery public-test package binding failed";
    return c.json({ error: message }, agcRouteErrorStatus(error) as any);
  }
}
export async function handleGetAgcSubmission(c: AdminContext) {
  const id = c.req.param("submissionId") ?? "";
  const sub = await c.env.DB.prepare("SELECT * FROM market_submissions WHERE id=?1 AND app_id=?2").bind(id, c.req.param("appId") ?? "").first<Submission>();
  if (!sub) return c.json({ error: "submission not found" }, 404);
  let syncError: string | null = null;
  try {
    if (sub.state === "processing") {
      const agcAuth = await resolveAgcAuth(c); const status = await getAgcCompileStatus(agcAuth, sub.external_app_id, sub.external_package_id);
      const compile = status ? Number(status.successStatus) : NaN;
      if (compile === AGC_PACKAGE_OK) {
        await bindAgcTestPackage(agcAuth, sub.external_app_id, sub.external_version_id, sub.external_package_id);
        const moved = await event(c.env.DB, id, "processing", "ready", { compile_status: status, package_bound: true });
        if (moved) sub.state = "ready";
        else {
          const current = await c.env.DB.prepare("SELECT * FROM market_submissions WHERE id=?1").bind(id).first<Submission>();
          if (current) Object.assign(sub, current);
        }
      } else if (compile === AGC_PACKAGE_FAILED) {
        // Huawei marks the package unusable; without this the row stayed in
        // `processing` forever and the UI never offered a retry.
        const message = "AppGallery could not compile the uploaded package (successStatus 2)";
        await failSubmission(c.env.DB, id, message, { compile_status: status });
        sub.state = "failed"; sub.error_message = message;
      }
    } else if (TRACKED_REVIEW_STATES.has(sub.state) && sub.external_version_id) {
      // After submit Hands used to stop looking, so every invitation test sat
      // in `testing_review` regardless of what Huawei decided. Re-read the
      // test version and record a transition only when the state changes.
      const agcAuth = await resolveAgcAuth(c);
      const remote = await getAgcTestVersionStatus(agcAuth, sub.external_app_id, sub.external_version_id);
      const assessment = assessAgcTestVersionStatus(remote, await loadAgcBuildExpectation(c.env.DB, sub));
      const next = assessment.next;
      const previous = JSON.parse(sub.provider_state_json || "{}") as Record<string, unknown>;
      const snapshot = { ...previous, ...agcTestVersionSnapshot(remote, assessment, Date.now()) };
      if (next && next !== sub.state) {
        if (await recordAgcTransition(c.env.DB, sub, next, snapshot)) sub.state = next;
      } else {
        await c.env.DB.prepare("UPDATE market_submissions SET provider_state_json=?1, updated_at=?2 WHERE id=?3 AND state=?4 AND updated_at=?5").bind(JSON.stringify(snapshot), Date.now(), id, sub.state, sub.updated_at).run();
      }
      sub.provider_state_json = JSON.stringify(snapshot);
    }
  } catch (error) {
    // A provider read failure must not hide the stored submission.
    syncError = error instanceof AgcApiError ? error.message : "AppGallery status is unavailable";
  }
  const events = await c.env.DB.prepare("SELECT state, detail_json, created_at FROM market_submission_events WHERE submission_id=?1 ORDER BY created_at").bind(id).all();
  return c.json({ submission: publicSubmission(sub), events: events.results, ...(syncError ? { sync_error: syncError } : {}) });
}
function parseAgcGroupType(value: unknown): AgcTestGroupType | null {
  if (value === undefined || value === null || value === "" || value === "external" || value === 0) return 0;
  if (value === "internal" || value === 1) return 1;
  return null;
}

export function agcError(c: AdminContext, error: unknown, fallback: string) {
  const message = error instanceof AgcApiError ? error.message : fallback;
  return c.json({ error: message }, agcRouteErrorStatus(error) as any);
}

// Huawei documents String(32) ids; allow some slack, the value is always URL-encoded.
const AGC_GROUP_ID_RE = /^[^\s/?#]{1,128}$/;

/**
 * GET ?release_type=1|6&version_id=…|submission_id=… — Huawei's app/version
 * metadata as AGC holds it (read-only). `submission_id` reads the invitation
 * test version of that Hands submission.
 */
export async function handleGetAgcAppInfo(c: AdminContext) {
  const submissionId = (c.req.query("submission_id") ?? "").trim();
  const releaseTypeRaw = (c.req.query("release_type") ?? "").trim();
  let versionId = (c.req.query("version_id") ?? "").trim() || undefined;
  if (releaseTypeRaw && releaseTypeRaw !== "1" && releaseTypeRaw !== "6") return c.json({ error: "release_type must be 1 or 6" }, 400);
  if (submissionId && (versionId || releaseTypeRaw === "1")) return c.json({ error: "submission_id cannot be combined with version_id or release_type 1" }, 400);
  let releaseType = releaseTypeRaw ? Number(releaseTypeRaw) : submissionId ? 6 : 1;
  if (releaseType === 1 && versionId) return c.json({ error: "version_id applies to release_type 6 only" }, 400);
  if (releaseType === 6 && !versionId && !submissionId) return c.json({ error: "release_type 6 needs version_id or submission_id" }, 400);
  try {
    let externalAppId: string;
    let auth: AgcAuth;
    if (submissionId) {
      const sub = await c.env.DB.prepare("SELECT external_app_id, external_version_id FROM market_submissions WHERE id=?1 AND app_id=?2")
        .bind(submissionId, c.req.param("appId") ?? "").first<{ external_app_id: string | null; external_version_id: string | null }>();
      if (!sub?.external_app_id || !sub.external_version_id) return c.json({ error: "submission not found or has no AGC test version" }, 404);
      auth = await resolveAgcAuth(c);
      externalAppId = sub.external_app_id;
      versionId = sub.external_version_id;
      releaseType = 6;
    } else {
      ({ auth, externalAppId } = await resolveAgcExternalApp(c));
    }
    const info = await getAgcAppInfo(auth, externalAppId, releaseType, versionId);
    return c.json({ agc_app_id: externalAppId, release_type: releaseType, version_id: versionId ?? null, app_info: info });
  } catch (error) {
    return agcError(c, error, "AppGallery app information is unavailable");
  }
}

/** GET ?type=external|internal (default external). */
export async function handleListAgcTestGroups(c: AdminContext) {
  const groupType = parseAgcGroupType(c.req.query("type"));
  if (groupType === null) return c.json({ error: "type must be external or internal" }, 400);
  try {
    const { auth, externalAppId } = await resolveAgcExternalApp(c);
    const groups = await listAgcTestGroups(auth, externalAppId, fetch, groupType);
    return c.json({ agc_app_id: externalAppId, group_type: groupType === 1 ? "internal" : "external", groups });
  } catch (error) {
    return agcError(c, error, "AppGallery test groups are unavailable");
  }
}

/** POST { name, type?: "external"|"internal" } — creates an AGC App Testing group. */
export async function handleCreateAgcTestGroup(c: AdminContext) {
  const body = await c.req.json().catch(() => ({})) as { name?: unknown; type?: unknown };
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name || name.length > 50) return c.json({ error: "name is required (1-50 characters)" }, 400);
  const groupType = parseAgcGroupType(body.type);
  if (groupType === null) return c.json({ error: "type must be external or internal" }, 400);
  try {
    const { auth, externalAppId } = await resolveAgcExternalApp(c, { unique: true });
    const groupId = await createAgcTestGroup(auth, externalAppId, name, groupType);
    await insertAuditLog(c.env.DB, c, { app_id: c.req.param("appId") ?? "", action: "agc_test_group.create", payload: { agc_app_id: externalAppId, group_id: groupId, group_name: name, group_type: groupType } });
    return c.json({ agc_app_id: externalAppId, group: { groupId, groupName: name, groupType: groupType === 1 ? "internal" : "external" } }, 201);
  } catch (error) {
    return agcError(c, error, "AppGallery test group creation failed");
  }
}

export async function handleDeleteAgcTestGroup(c: AdminContext) {
  const groupId = c.req.param("groupId") ?? "";
  if (!AGC_GROUP_ID_RE.test(groupId)) return c.json({ error: "invalid group id" }, 400);
  try {
    const { auth, externalAppId } = await resolveAgcExternalApp(c, { unique: true });
    await deleteAgcTestGroup(auth, externalAppId, groupId);
    await insertAuditLog(c.env.DB, c, { app_id: c.req.param("appId") ?? "", action: "agc_test_group.delete", payload: { agc_app_id: externalAppId, group_id: groupId } });
    return c.json({ agc_app_id: externalAppId, deleted: groupId });
  } catch (error) {
    return agcError(c, error, "AppGallery test group deletion failed");
  }
}

export async function handleListAgcTesters(c: AdminContext) {
  const groupId = c.req.param("groupId") ?? "";
  if (!AGC_GROUP_ID_RE.test(groupId)) return c.json({ error: "invalid group id" }, 400);
  try {
    const { auth, externalAppId } = await resolveAgcExternalApp(c);
    const result = await listAgcTesters(auth, externalAppId, groupId);
    return c.json({ agc_app_id: externalAppId, group_id: groupId, ...result });
  } catch (error) {
    return agcError(c, error, "AppGallery testers are unavailable");
  }
}

type TesterInput = { account: string; nickname?: string | undefined; uid?: string | undefined };
export function parseAgcTesterInputs(value: unknown): TesterInput[] | { error: string } {
  if (!Array.isArray(value) || value.length === 0 || value.length > 100) return { error: "testers must be an array of 1-100 entries" };
  const out: TesterInput[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    const entry = (typeof raw === "string" ? { account: raw } : raw) as Record<string, unknown> | null;
    const account = typeof entry?.account === "string" ? entry.account.trim() : "";
    if (!account || account.length > 256) return { error: "each tester needs an account (Huawei account, email or phone; max 256 characters)" };
    const nickname = typeof entry?.nickname === "string" && entry.nickname.trim() ? entry.nickname.trim() : undefined;
    if (nickname && nickname.length > 64) return { error: "nickname must be at most 64 characters" };
    const uid = typeof entry?.uid === "string" && entry.uid.trim() ? entry.uid.trim() : undefined;
    if (uid && uid.length > 128) return { error: "uid must be at most 128 characters" };
    // Emails are case-insensitive at Huawei; keep the first spelling.
    const key = account.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ account, nickname, uid });
  }
  return out;
}

/**
 * POST { testers: [{ account, nickname?, uid? } | "account"] }. Huawei adds one
 * member per call, so each result is reported; earlier additions stay when a
 * later one fails. Accounts are not written to the audit log.
 */
export async function handleAddAgcTesters(c: AdminContext) {
  const groupId = c.req.param("groupId") ?? "";
  if (!AGC_GROUP_ID_RE.test(groupId)) return c.json({ error: "invalid group id" }, 400);
  const body = await c.req.json().catch(() => ({})) as { testers?: unknown };
  const testers = parseAgcTesterInputs(body.testers);
  if ("error" in testers) return c.json(testers, 400);
  let resolved: { auth: AgcAuth; externalAppId: string };
  try { resolved = await resolveAgcExternalApp(c, { unique: true }); } catch (error) { return agcError(c, error, "AppGallery is unavailable"); }
  const results: Array<{ account: string; ok: boolean; error?: string }> = [];
  for (const t of testers) {
    try {
      await addAgcTester(resolved.auth, resolved.externalAppId, { groupId, hwAccount: t.account, nickName: t.nickname, uid: t.uid });
      results.push({ account: t.account, ok: true });
    } catch (error) {
      results.push({ account: t.account, ok: false, error: error instanceof AgcApiError ? error.message : "AppGallery tester addition failed" });
    }
  }
  const added = results.filter((r) => r.ok).length;
  if (added > 0) await insertAuditLog(c.env.DB, c, { app_id: c.req.param("appId") ?? "", action: "agc_tester.add", payload: { agc_app_id: resolved.externalAppId, group_id: groupId, added, failed: results.length - added } });
  return c.json({ agc_app_id: resolved.externalAppId, group_id: groupId, added, failed: results.length - added, results }, added === 0 ? 502 : 200);
}

/** POST { tester_ids: string[] } — ids from the tester list, not accounts. */
export async function handleRemoveAgcTesters(c: AdminContext) {
  const groupId = c.req.param("groupId") ?? "";
  if (!AGC_GROUP_ID_RE.test(groupId)) return c.json({ error: "invalid group id" }, 400);
  const body = await c.req.json().catch(() => ({})) as { tester_ids?: unknown };
  const ids = Array.isArray(body.tester_ids) ? [...new Set(body.tester_ids.map((v) => typeof v === "string" || typeof v === "number" ? String(v).trim() : ""))] : [];
  if (ids.length === 0 || ids.length > AGC_TESTER_DELETE_MAX || ids.some((id) => !id || id.length > 100)) return c.json({ error: `tester_ids must be 1-${AGC_TESTER_DELETE_MAX} tester ids` }, 400);
  try {
    const { auth, externalAppId } = await resolveAgcExternalApp(c, { unique: true });
    await removeAgcTesters(auth, externalAppId, groupId, ids);
    await insertAuditLog(c.env.DB, c, { app_id: c.req.param("appId") ?? "", action: "agc_tester.remove", payload: { agc_app_id: externalAppId, group_id: groupId, tester_ids: ids } });
    return c.json({ agc_app_id: externalAppId, group_id: groupId, removed: ids.length });
  } catch (error) {
    return agcError(c, error, "AppGallery tester removal failed");
  }
}

export async function handleSubmitAgcInvitationTest(c: AdminContext) {
  const id = c.req.param("submissionId") ?? ""; const appId = c.req.param("appId") ?? "";
  const sub = await c.env.DB.prepare("SELECT * FROM market_submissions WHERE id=?1 AND app_id=?2").bind(id, appId).first<Submission>();
  if (!sub) return c.json({ error: "submission not found" }, 404);
  if (sub.state !== "ready") return c.json({ error: "package is not ready for testing review" }, 409);
  const body = await c.req.json().catch(() => ({})) as { group_id?: unknown; group_ids?: unknown };
  const requestedGroupIds: string[] = [];
  if (typeof body.group_id === "string" && body.group_id.trim()) {
    requestedGroupIds.push(body.group_id.trim());
  }
  if (Array.isArray(body.group_ids)) {
    for (const gid of body.group_ids) {
      if (typeof gid === "string" && gid.trim() && !requestedGroupIds.includes(gid.trim())) {
        requestedGroupIds.push(gid.trim());
      }
    }
  }

  try {
    return await submitInvitationTest(c, sub, requestedGroupIds);
  } catch (error) {
    // Huawei's own message (and code) is what the caller needs to act on; the
    // submission stays `ready`, so the request can be repeated once fixed.
    // Anything else (e.g. a D1 failure after Huawei accepted) keeps the
    // logged 500, which does not claim Huawei rejected the submit.
    if (!(error instanceof AgcApiError)) throw error;
    return agcError(c, error, "AppGallery invitation-test submission failed");
  }
}

async function submitInvitationTest(c: AdminContext, sub: Submission, requestedGroupIds: string[]) {
  const id = sub.id; const appId = sub.app_id;
  const agcAuth = await resolveAgcAuth(c);
  let effectiveGroupIds = requestedGroupIds;
  if (effectiveGroupIds.length === 0) {
    // Only default when there is exactly one group. With several groups the
    // old code silently used whichever Huawei listed first, which can send a
    // build to the wrong testers.
    const groups = (await listAgcTestGroups(agcAuth, sub.external_app_id)).filter((g) => g?.groupId);
    if (groups.length > 1) {
      return c.json({
        error: "Several AGC test groups exist; pass group_id or group_ids",
        groups: groups.map((g) => ({ group_id: g.groupId, group_name: g.groupName ?? null })),
      }, 400);
    }
    if (groups[0]) effectiveGroupIds = [groups[0].groupId];
  }
  if (effectiveGroupIds.length === 0) {
    return c.json({ error: "No AGC test group found or specified for invitation test" }, 400);
  }

  await submitAgcTestVersion(agcAuth, sub.external_app_id, sub.external_version_id, undefined, undefined, effectiveGroupIds);
  const moved = await event(c.env.DB, id, "ready", "testing_review", { submitted: true, group_ids: effectiveGroupIds, release_state: null });
  await insertAuditLog(c.env.DB, c, { app_id: appId, action: "agc_test.submit", payload: { submission_id: id, build_id: sub.build_id, group_ids: effectiveGroupIds, ...(moved ? {} : { attempt_changed: true }) } });
  if (!moved) {
    return c.json({ error: "Huawei accepted the submit, but this attempt was replaced or changed meanwhile; Hands is not tracking its review. Check it in AppGallery Connect.", submission_id: id }, 409);
  }
  return c.json({ ok: true, submission_id: id, state: "testing_review", group_ids: effectiveGroupIds });
}
