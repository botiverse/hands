import { importPKCS8, SignJWT } from "jose";
import type { AgcApiClientCredential, AgcServiceAccountCredential } from "./agc_credentials";

export class AgcApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

/**
 * AGC API client tokens by client id, in this isolate's memory only (never
 * stored). Huawei issues them for 48 hours, and every Hands call used to
 * exchange a new one, spending the token endpoint's allowance on each poll.
 * Reused until 10 minutes before expiry; a different secret for the same
 * client id is a different entry.
 */
const tokenCache = new Map<string, { access_token: string; expires_in: number; until: number }>();
const TOKEN_EARLY_MS = 10 * 60_000;

export function resetAgcTokenCache() {
  tokenCache.clear();
}

export async function exchangeAgcApiClientToken(credential: AgcApiClientCredential, fetchImpl: typeof fetch = fetch, now = Date.now()) {
  const key = `${credential.client_id}\u0000${credential.client_secret}`;
  const cached = tokenCache.get(key);
  if (cached && cached.until > now) return { access_token: cached.access_token, expires_in: Math.floor((cached.until + TOKEN_EARLY_MS - now) / 1000) };
  const fresh = await exchangeAgcApiClientTokenUncached(credential, fetchImpl);
  const until = now + fresh.expires_in * 1000 - TOKEN_EARLY_MS;
  if (until > now) {
    if (tokenCache.size >= 200) tokenCache.delete(tokenCache.keys().next().value!);
    tokenCache.set(key, { ...fresh, until });
  }
  return fresh;
}

/** Drop every cached token of a client AGC refused (e.g. revoked before expiry). */
export function forgetAgcTokens(clientId: string) {
  for (const key of [...tokenCache.keys()]) if (key.startsWith(`${clientId}\u0000`)) tokenCache.delete(key);
}

/** A new token every time: for checking credentials someone just entered. */
export async function exchangeAgcApiClientTokenUncached(credential: AgcApiClientCredential, fetchImpl: typeof fetch = fetch) {
  const response = await fetchImpl("https://connect-api.cloud.huawei.com/api/oauth2/v1/token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_id: credential.client_id, client_secret: credential.client_secret, grant_type: "client_credentials" }),
  });
  let body: unknown;
  try { body = await response.json(); } catch { body = null; }
  if (!response.ok) throw new AgcApiError(response.status, "AGC rejected the API client credentials");
  const obj = body as Record<string, unknown> | null;
  if (!obj || typeof obj.access_token !== "string" || !obj.access_token || typeof obj.expires_in !== "number") {
    throw new AgcApiError(502, "AGC returned a malformed token response");
  }
  return { access_token: obj.access_token, expires_in: obj.expires_in };
}

export async function createAgcServiceAccountJwt(credential: AgcServiceAccountCredential, nowSeconds = Math.floor(Date.now() / 1000)) {
  const key = await importPKCS8(credential.private_key, "PS256");
  return new SignJWT({})
    .setProtectedHeader({ alg: "PS256", typ: "JWT", kid: credential.key_id })
    .setIssuer(credential.sub_account)
    .setAudience("https://oauth-login.cloud.huawei.com/oauth2/v3/token")
    .setIssuedAt(nowSeconds)
    .setExpirationTime(nowSeconds + 3600)
    .sign(key);
}

export type AgcAuth = { clientId?: string; accessToken: string };
export async function agcJson(auth: AgcAuth, path: string, init: RequestInit = {}, fetchImpl: typeof fetch = fetch) {
  const response = await fetchImpl(`https://connect-api.cloud.huawei.com${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...(auth.clientId ? { client_id: auth.clientId } : {}), authorization: `Bearer ${auth.accessToken}`, ...(init.headers ?? {}) },
  });
  const body = await response.json().catch(() => null) as any;
  // Publishing APIs answer `ret.code`; App Testing member APIs answer `ret.rtnCode`;
  // App Testing group APIs answer a top-level `rtnCode`.
  const providerCode = body?.ret?.code ?? body?.ret?.rtnCode ?? body?.rtnCode;
  if (response.status === 401 && auth.clientId) forgetAgcTokens(auth.clientId);
  if (!response.ok || (providerCode !== undefined && String(providerCode) !== "0")) {
    const providerMessage = body?.ret?.msg || body?.ret?.rtnDesc || body?.rtnDesc || body?.error_description || body?.error;
    const businessCode = body?.ret?.businessCode ?? body?.businessCode;
    const business = businessCode !== undefined && businessCode !== null && String(businessCode) !== "0" ? `, business code ${String(businessCode)}` : "";
    const suffix = providerCode !== undefined ? `, code ${String(providerCode)}${business}` : "";
    throw new AgcApiError(response.status, `${providerMessage || "AGC API request failed"} (HTTP ${response.status}${suffix})`);
  }
  return body;
}
/**
 * Huawei answers `appids: [{ key: <app name>, value: <app id> }]` for the
 * queried package. `key` is the display name, not the package, so it rarely
 * matches. `unique` (use it before changing AGC state) refuses an ambiguous
 * answer: several entries and none keyed by the package name.
 */
export async function resolveAgcAppId(auth: AgcAuth, packageName: string, fetchImpl: typeof fetch = fetch, opts: { unique?: boolean } = {}) {
  const body = await agcJson(auth, `/api/publish/v2/appid-list?packageName=${encodeURIComponent(packageName)}&packageTypes=7`, {}, fetchImpl);
  const entries: any[] = Array.isArray(body?.appids) ? body.appids.filter((item: any) => item?.value) : [];
  const keyed = entries.find((item) => item?.key === packageName);
  if (opts.unique && !keyed && entries.length > 1) throw new AgcApiError(409, `AGC returned ${entries.length} apps for package ${packageName}`);
  const match = keyed ?? entries[0];
  if (!match?.value) throw new AgcApiError(404, `No AGC app found for package ${packageName}`);
  return String(match.value);
}
const AGC_SECRET_KEY_RE = /passw|pwd|secret|token|credential|private|signature/i;
/** Deep copy with non-empty string/number values under secret-named keys replaced by "[redacted]" (only whether they are set stays visible). */
export function redactAgcSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactAgcSecrets);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [
      k,
      AGC_SECRET_KEY_RE.test(k) && ((typeof v === "string" && v !== "") || typeof v === "number") ? "[redacted]" : redactAgcSecrets(v),
    ]));
  }
  return value;
}

/**
 * Huawei's full v3 app-info answer (app, language, device and audit info) for
 * one release lane: 1 = store listing, 6 = invitation test (needs versionId).
 * Read-only; values under secret-named keys (e.g. the reviewer test-account
 * password) are redacted. Other fields, including contact details, are returned.
 * https://developer.huawei.com/consumer/cn/doc/app/agc-help-publish-api-appinfo-query-0000002236041422
 */
export async function getAgcAppInfo(auth: AgcAuth, appId: string, releaseType: number, versionId?: string, fetchImpl: typeof fetch = fetch) {
  const query = new URLSearchParams({ appId, releaseType: String(releaseType) });
  if (versionId) query.set("versionId", versionId);
  const body = await agcJson(auth, `/api/publish/v3/app-info?${query}`, {}, fetchImpl) as Record<string, unknown>;
  const { ret: _ret, ...rest } = body ?? {};
  return redactAgcSecrets(rest) as Record<string, unknown>;
}

export type AgcReviewStatus = {
  release_state: number | null;
  audit_opinion: string | null;
  copyright_audit_result: string | null;
  copyright_audit_opinion: string | null;
  copyright_code_audit_result: string | null;
  copyright_code_audit_opinion: string | null;
  record_audit_result: string | null;
  record_audit_opinion: string | null;
};

/**
 * Read-only listing-review status for an AGC app. `releaseType` selects the
 * lifecycle AGC reports on (1 = the on-sale/listing lane; the invitation-test
 * lane this file otherwise drives uses 6). Returns the raw provider values
 * without interpretation: AGC's enums are provider-owned and are surfaced as
 * received so an unexpected value is visible rather than silently remapped.
 */
export async function getAgcReviewStatus(
  auth: AgcAuth,
  appId: string,
  releaseType = 1,
  fetchImpl: typeof fetch = fetch,
): Promise<AgcReviewStatus> {
  const body = await agcJson(
    auth,
    `/api/publish/v2/app-info?appId=${encodeURIComponent(appId)}&releaseType=${encodeURIComponent(String(releaseType))}`,
    {},
    fetchImpl,
  );
  const appInfo = body?.appInfo ?? null;
  const auditInfo = body?.auditInfo ?? null;
  const text = (value: unknown): string | null => {
    if (typeof value === "string") return value.trim() ? value : null;
    if (typeof value === "number") return String(value);
    return null;
  };
  // Number(null) is 0 and Number("") is 0, so coercing first would report a
  // missing state as provider enum 0 — inventing a value the provider never
  // sent. Absent stays absent; the enum itself is passed through unmapped, and
  // a non-numeric value is reported as absent rather than silently reshaped.
  const enumValue = (value: unknown): number | null => {
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    if (typeof value === "string" && value.trim() !== "") {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
  };
  return {
    release_state: enumValue(appInfo?.releaseState),
    audit_opinion: text(auditInfo?.auditOpinion),
    copyright_audit_result: text(auditInfo?.copyRightAuditResult),
    copyright_audit_opinion: text(auditInfo?.copyRightAuditOpinion),
    copyright_code_audit_result: text(auditInfo?.copyRightCodeAuditResult),
    copyright_code_audit_opinion: text(auditInfo?.copyRightCodeAuditOpinion),
    record_audit_result: text(auditInfo?.recordAuditResult),
    record_audit_opinion: text(auditInfo?.recordAuditOpinion),
  };
}

export type AgcTestVersionStatus = {
  release_state: number | null;
  audit_opinion: string | null;
  open_test_info: { start_time: number | null; end_time: number | null } | null;
  /**
   * Version identity Huawei echoed for the queried version, or null when the
   * response named none. `version_number` is the human version (e.g. 1.13.0);
   * `identity_keys` lists which `appInfo` keys mentioning "version" were
   * present (names only) so an unexpected response shape is diagnosable
   * without storing the whole provider payload.
   */
  version_number: string | null;
  version_id: string | null;
  app_id: string | null;
  release_type: number | null;
  update_time: string | null;
  identity_keys: string[];
};

/**
 * Read-only status of one HarmonyOS test version (invitation/public testing).
 * Huawei's Testing API has no dedicated "query test version" call; the
 * documented way is the Publishing app-info query with `releaseType=6`, where
 * `versionId` becomes mandatory. The provider enum is returned unmapped;
 * `mapAgcTestReleaseState` is the only place that interprets it.
 */
export async function getAgcTestVersionStatus(
  auth: AgcAuth,
  appId: string,
  versionId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<AgcTestVersionStatus> {
  const query = new URLSearchParams({ appId, releaseType: "6", versionId });
  const body = await agcJson(auth, `/api/publish/v3/app-info?${query}`, {}, fetchImpl);
  const releaseState = body?.appInfo?.releaseState;
  const numeric = typeof releaseState === "number"
    ? releaseState
    : typeof releaseState === "string" && releaseState.trim() !== "" ? Number(releaseState) : NaN;
  const opinion = body?.auditInfo?.auditOpinion;
  const openTest = body?.openTestInfo;
  const ms = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);
  const appInfo = body?.appInfo && typeof body.appInfo === "object" ? body.appInfo as Record<string, unknown> : {};
  const text = (value: unknown): string | null => {
    if (typeof value === "string") return value.trim() ? value.trim() : null;
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
    return null;
  };
  const releaseTypeRaw = appInfo.releaseType;
  const releaseType = typeof releaseTypeRaw === "number" ? releaseTypeRaw
    : typeof releaseTypeRaw === "string" && releaseTypeRaw.trim() !== "" ? Number(releaseTypeRaw) : NaN;
  return {
    release_state: Number.isFinite(numeric) ? numeric : null,
    audit_opinion: typeof opinion === "string" && opinion.trim() ? opinion : null,
    open_test_info: openTest ? { start_time: ms(openTest.startTime), end_time: ms(openTest.endTime) } : null,
    version_number: text(appInfo.versionNumber),
    version_id: text(appInfo.versionId ?? body?.versionId),
    app_id: text(appInfo.appId ?? body?.appId),
    release_type: Number.isFinite(releaseType) ? releaseType : null,
    update_time: text(appInfo.updateTime),
    identity_keys: Object.keys(appInfo).filter((key) => /version/iu.test(key)).sort(),
  };
}

export type AgcTestVersionExpectation = { version_name: string | null; version_id?: string | null; app_id?: string | null };

export type AgcTestVersionAssessment = {
  /** Next Hands state when the provider reading is confirmed to be about this version, else null. */
  next: string | null;
  /** "confirmed" only when every reason check passed; the snapshot records the rest verbatim. */
  identity_status: "confirmed" | "unconfirmed";
  identity_reasons: string[];
};

/**
 * Decide whether a releaseType=6 reading may move a Hands submission.
 *
 * Observed in production: a test-lane query returned `releaseState=0` with
 * the listing-review opinion "应用上架审核通过" while the AppGallery console
 * still showed the invitation test under review. Reading `releaseState` alone
 * therefore advanced the submission to `testing_active` on a response that may
 * describe another version or another lane. This stays fail-closed: a
 * transition needs the response to name the version Hands asked about, every
 * identity field the response does carry must agree with it, and the opinion
 * must not read as the listing (上架) lane. Anything else keeps the current
 * state and records why.
 */
export function assessAgcTestVersionStatus(
  remote: AgcTestVersionStatus,
  expected: AgcTestVersionExpectation,
): AgcTestVersionAssessment {
  const reasons: string[] = [];
  const expectedVersion = expected.version_name?.trim() || null;
  const expectedVersionId = expected.version_id?.trim() || null;
  const expectedAppId = expected.app_id?.trim() || null;
  // Identity: every field the response carries must agree with what Hands
  // asked about (a contradiction rejects on its own), and at least one of the
  // echoed versionId or the human version number must positively match.
  if (remote.version_id !== null && expectedVersionId !== null && remote.version_id !== expectedVersionId) reasons.push("version_id_mismatch");
  if (remote.app_id !== null && expectedAppId !== null && remote.app_id !== expectedAppId) reasons.push("app_id_mismatch");
  if (remote.version_number !== null && expectedVersion !== null && remote.version_number !== expectedVersion) reasons.push("version_mismatch");
  const versionIdConfirms = remote.version_id !== null && expectedVersionId !== null && remote.version_id === expectedVersionId;
  const versionNumberConfirms = remote.version_number !== null && expectedVersion !== null && remote.version_number === expectedVersion;
  if (!versionIdConfirms && !versionNumberConfirms) {
    if (remote.version_number === null && remote.version_id === null) reasons.push("no_version_identity_in_response");
    else if (remote.version_number !== null && expectedVersion === null) reasons.push("no_expected_version_on_build");
    else if (remote.version_id !== null && expectedVersionId === null) reasons.push("no_expected_version_id_on_submission");
  }
  if (remote.release_type !== null && remote.release_type !== 6) reasons.push("response_release_type_not_test_lane");
  if (remote.audit_opinion && /上架|listing/iu.test(remote.audit_opinion)) reasons.push("listing_review_opinion_in_test_lane");
  const mapped = mapAgcTestReleaseState(remote.release_state);
  if (reasons.length > 0) return { next: null, identity_status: "unconfirmed", identity_reasons: reasons };
  return { next: mapped, identity_status: "confirmed", identity_reasons: [] };
}

/** The version Hands expects Huawei to echo for this submission's build. */
export async function loadAgcBuildExpectation(
  db: D1Database,
  sub: { build_id: string; app_id: string; external_app_id: string | null; external_version_id: string | null },
): Promise<AgcTestVersionExpectation> {
  const build = await db.prepare("SELECT version_name FROM builds WHERE id=?1 AND app_id=?2")
    .bind(sub.build_id, sub.app_id).first<{ version_name: string | null }>().catch(() => null);
  return { version_name: build?.version_name ?? null, version_id: sub.external_version_id, app_id: sub.external_app_id };
}

/** Provider snapshot fields shared by the poll loop and the admin refresh route. */
export function agcTestVersionSnapshot(remote: AgcTestVersionStatus, assessment: AgcTestVersionAssessment, syncedAt: number) {
  return {
    release_state: remote.release_state,
    audit_opinion: remote.audit_opinion,
    open_test_info: remote.open_test_info,
    version_number: remote.version_number,
    response_version_id: remote.version_id,
    response_app_id: remote.app_id,
    response_release_type: remote.release_type,
    response_update_time: remote.update_time,
    response_identity_keys: remote.identity_keys,
    identity_status: assessment.identity_status,
    identity_reasons: assessment.identity_reasons,
    synced_at: syncedAt,
  };
}

/**
 * Huawei test-release `releaseState` (releaseType=6) → Hands submission state.
 * Source: AppInfo data model, "releaseType 为6时" table.
 *   0 正在测试 → testing_active      1 审核不通过 → rejected
 *   2 已失效（运营停止）→ stopped     3 待生效 → testing_scheduled
 *   4 正在审核 / 12 预审中 → testing_review
 *   7 准备提交 → ready (submit did not take; can be resubmitted)
 *   10 已失效（开发者停止）→ stopped   11 撤销审核 → ready
 *   13 预审不通过 → rejected
 * Unknown values return null so the caller keeps its state and surfaces the
 * raw provider value instead of guessing.
 */
export function mapAgcTestReleaseState(releaseState: number | null): string | null {
  switch (releaseState) {
    case 0: return "testing_active";
    case 1: case 13: return "rejected";
    case 2: case 10: return "stopped";
    case 3: return "testing_scheduled";
    case 4: case 12: return "testing_review";
    case 7: case 11: return "ready";
    default: return null;
  }
}

/** PackageStates.successStatus: 0 normal, 1 parsing, 2 failed (unusable). */
export const AGC_PACKAGE_OK = 0;
export const AGC_PACKAGE_FAILED = 2;

/** Huawei invitation-test windows may not exceed 90 days. */
export const AGC_INVITATION_TEST_MAX_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * Huawei invite-test PUT example (`openTestInfo.testTaskInfo`):
 * `displayArea: "1"` = 测试专区, `needShareLink: 0`, `needNotify: 0`.
 * Submit 204144692 ("displayArea is necessary for invite test") is the live
 * proof that the whole TestTaskInfo object is required at submit, not just
 * startTime/endTime. Do not send groupInfos without a real groupId.
 */
export const AGC_INVITE_TEST_DISPLAY_AREA = "1";
export const AGC_INVITE_TEST_NEED_SHARE_LINK = 0;
export const AGC_INVITE_TEST_NEED_NOTIFY = 0;

export type AgcTestGroup = {
  groupId: string;
  groupName?: string;
  addedTestersNum?: number;
};

/** AGC group type: 0 external (default, any Huawei account), 1 internal (AppTest-only). */
export type AgcTestGroupType = 0 | 1;

export async function listAgcTestGroups(auth: AgcAuth, appId: string, fetchImpl: typeof fetch = fetch, groupType: AgcTestGroupType = 0): Promise<AgcTestGroup[]> {
  const body = await agcJson(auth, `/api/app-test/v1/test-group/list?groupType=${groupType}&current=1&pageSize=100`, {
    headers: { appId },
  }, fetchImpl);
  return (body?.groups ?? []) as AgcTestGroup[];
}

/** https://developer.huawei.com/consumer/cn/doc/app/agc-help-test-api-add-test-group-0000002271160661 */
export async function createAgcTestGroup(auth: AgcAuth, appId: string, groupName: string, groupType: AgcTestGroupType, fetchImpl: typeof fetch = fetch): Promise<string> {
  const body = await agcJson(auth, `/api/app-test/v1/test-group`, {
    method: "POST",
    headers: { appId },
    body: JSON.stringify({ groupName, groupType }),
  }, fetchImpl);
  const groupId = typeof body?.groupId === "string" ? body.groupId : body?.groupId != null ? String(body.groupId) : "";
  if (!groupId) throw new AgcApiError(502, "AGC did not return a test group id");
  return groupId;
}

/** https://developer.huawei.com/consumer/cn/doc/app/agc-help-test-api-delete-test-group-0000002236041534 */
export async function deleteAgcTestGroup(auth: AgcAuth, appId: string, groupId: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  await agcJson(auth, `/api/app-test/v1/publish-api/test-group?groupId=${encodeURIComponent(groupId)}`, {
    method: "DELETE",
    headers: { appId },
  }, fetchImpl);
}

export type AgcTester = {
  id: string;
  hwAccount?: string;
  nickName?: string;
  joinType?: number;
  joinTime?: number | string;
  latestInstallTime?: number | string;
  versionName?: string;
  versionCode?: number | string;
};

export const AGC_TESTER_PAGE_SIZE = 100;
export const AGC_TESTER_MAX_PAGES = 50;

/** https://developer.huawei.com/consumer/cn/doc/app/agc-help-test-api-query-test-group-user-0000002271160665 */
export async function listAgcTesters(auth: AgcAuth, appId: string, groupId: string, fetchImpl: typeof fetch = fetch): Promise<{ group: AgcTestGroup | null; testers: AgcTester[]; truncated: boolean }> {
  const testers: AgcTester[] = [];
  let group: AgcTestGroup | null = null;
  for (let current = 1; current <= AGC_TESTER_MAX_PAGES; current++) {
    const query = new URLSearchParams({ groupId, current: String(current), pageSize: String(AGC_TESTER_PAGE_SIZE), orderByAddTime: "1" });
    const body = await agcJson(auth, `/api/publish/v2/test/group?${query}`, { headers: { appId } }, fetchImpl);
    group ??= body?.groupInfo ?? null;
    const page = Array.isArray(body?.testerInfo) ? body.testerInfo as AgcTester[] : [];
    testers.push(...page.map((t) => ({ ...t, id: String(t.id) })));
    const totalPage = Number(body?.pageInfo?.totalPage ?? 0);
    if (page.length === 0 || !Number.isFinite(totalPage) || current >= totalPage) return { group, testers, truncated: false };
  }
  return { group, testers, truncated: true };
}

/** https://developer.huawei.com/consumer/cn/doc/app/agc-help-test-api-add-test-group-user-0000002236201338 — one account per call. */
export async function addAgcTester(auth: AgcAuth, appId: string, input: { groupId: string; hwAccount: string; nickName?: string | undefined; uid?: string | undefined }, fetchImpl: typeof fetch = fetch): Promise<void> {
  await agcJson(auth, `/api/publish/v2/test/user`, {
    method: "POST",
    headers: { appId },
    body: JSON.stringify({
      groupId: input.groupId,
      hwAccount: input.hwAccount,
      ...(input.nickName ? { nickName: input.nickName } : {}),
      ...(input.uid ? { uid: input.uid } : {}),
    }),
  }, fetchImpl);
}

export const AGC_TESTER_DELETE_MAX = 100;

/** https://developer.huawei.com/consumer/cn/doc/app/agc-help-test-api-delete-test-group-user-0000002271000721 */
export async function removeAgcTesters(auth: AgcAuth, appId: string, groupId: string, testerIds: string[], fetchImpl: typeof fetch = fetch): Promise<void> {
  if (testerIds.length === 0 || testerIds.length > AGC_TESTER_DELETE_MAX) throw new AgcApiError(400, `Pass 1-${AGC_TESTER_DELETE_MAX} tester ids`);
  await agcJson(auth, `/api/publish/v2/test/user`, {
    method: "DELETE",
    headers: { appId },
    body: JSON.stringify({ deleteTesterIds: testerIds, groupId }),
  }, fetchImpl);
}

export function invitationTestWindow(now = Date.now(), groupIds: string[] = []) {
  return {
    startTime: now,
    endTime: now + AGC_INVITATION_TEST_MAX_MS - 60_000,
    testTaskInfo: {
      displayArea: AGC_INVITE_TEST_DISPLAY_AREA,
      needShareLink: AGC_INVITE_TEST_NEED_SHARE_LINK,
      needNotify: AGC_INVITE_TEST_NEED_NOTIFY,
      ...(groupIds.length > 0 ? { groupInfos: groupIds.map((groupId) => ({ groupId })) } : {}),
    },
  };
}

export async function createAgcInvitationVersion(auth: AgcAuth, appId: string, description: string, selfDetect: boolean, fetchImpl: typeof fetch = fetch) {
  const body = await agcJson(auth, `/api/publish/v2/test/app/version?appId=${encodeURIComponent(appId)}`, { method: "POST", body: JSON.stringify({ releaseType: 6, testType: 3, testDesc: description.slice(0, 50), onshelfSelfDetect: selfDetect ? 1 : 0 }) }, fetchImpl);
  if (!body?.versionId) throw new AgcApiError(502, "AGC did not return a test version id");
  return String(body.versionId);
}
export async function requestAgcUpload(auth: AgcAuth, appId: string, fileName: string, sha256: string, size: number, fetchImpl: typeof fetch = fetch) {
  const query = new URLSearchParams({ appId, fileName, sha256, contentLength: String(size) });
  const body = await agcJson(auth, `/api/publish/v2/upload-url/for-obs?${query}`, {}, fetchImpl);
  if (!body?.urlInfo?.url || !body?.urlInfo?.objectId) throw new AgcApiError(502, "AGC did not return an upload URL");
  return body.urlInfo as { objectId: string; url: string; method: string; headers?: Record<string, string> };
}
export async function uploadAgcObject(info: { url: string; headers?: Record<string, string> }, body: BodyInit, fetchImpl: typeof fetch = fetch, what: "package" | "image" = "package") {
  const response = await fetchImpl(info.url, { method: "PUT", headers: info.headers ?? {}, body });
  if (!response.ok) throw new AgcApiError(response.status, `AGC ${what} upload failed`);
}
export async function addAgcTestPackage(auth: AgcAuth, appId: string, fileName: string, objectId: string, fetchImpl: typeof fetch = fetch) {
  const body = await agcJson(auth, `/api/publish/v2/test/version/pkg?appId=${encodeURIComponent(appId)}`, { method: "POST", body: JSON.stringify({ distributeMode: 1, file: { fileName, objectId } }) }, fetchImpl);
  const packageId = body?.pkgVersion?.[0];
  if (!packageId) throw new AgcApiError(502, "AGC did not return a package id");
  return String(packageId);
}
/** Huawei package API: distributeMode 2 places the package in AppGallery,
 * without creating a test version or submitting any review.
 * https://developer.huawei.com/consumer/cn/doc/app/agc-help-test-api-add-test-package-0000002236201330
 */
export async function addAgcMarketPackage(auth: AgcAuth, appId: string, fileName: string, objectId: string, fetchImpl: typeof fetch = fetch) {
  const body = await agcJson(auth, `/api/publish/v2/test/version/pkg?appId=${encodeURIComponent(appId)}`, {
    method: "POST", body: JSON.stringify({ distributeMode: 2, file: { fileName, objectId } }),
  }, fetchImpl);
  const packageId = body?.pkgVersion?.[0];
  if (!packageId) throw new AgcApiError(502, "AGC did not return a package id");
  return String(packageId);
}
export async function getAgcCompileStatus(auth: AgcAuth, appId: string, packageId: string, fetchImpl: typeof fetch = fetch) {
  const body = await agcJson(auth, `/api/publish/v3/package/compile/status?appId=${encodeURIComponent(appId)}&pkgIds=${encodeURIComponent(packageId)}`, {}, fetchImpl);
  return body?.pkgStateList?.[0] ?? null;
}
export async function bindAgcTestPackage(auth: AgcAuth, appId: string, versionId: string, packageId: string, fetchImpl: typeof fetch = fetch) {
  await agcJson(auth, `/api/publish/v2/test/app/version?appId=${encodeURIComponent(appId)}`, { method: "PUT", body: JSON.stringify({ versionId, pkgId: packageId }) }, fetchImpl);
}
export type AgcOpenTestUpdate = {
  versionId: string;
  startTime?: number;
  endTime?: number;
  publicTestInstallLimit?: number;
  newBindGroupIds?: string[];
};

/** Update the open/public-testing configuration on an existing AGC draft. */
export async function updateAgcOpenTest(auth: AgcAuth, appId: string, body: AgcOpenTestUpdate, fetchImpl: typeof fetch = fetch) {
  return agcJson(auth, `/api/publish/v2/test/version/open-test?appId=${encodeURIComponent(appId)}`, {
    method: "PUT",
    body: JSON.stringify(body),
  }, fetchImpl);
}
export async function setAgcInvitationTestWindow(auth: AgcAuth, appId: string, versionId: string, fetchImpl: typeof fetch = fetch, now = Date.now(), groupIds: string[] = []) {
  const window = invitationTestWindow(now, groupIds);
  await agcJson(auth, `/api/publish/v2/test/app/version?appId=${encodeURIComponent(appId)}`, { method: "PUT", body: JSON.stringify({ versionId, openTestInfo: window }) }, fetchImpl);
  return window;
}

export async function submitAgcTestVersion(auth: AgcAuth, appId: string, versionId: string, fetchImpl: typeof fetch = fetch, now = Date.now(), groupIds: string[] = []) {
  const step = async (name: string, run: () => Promise<unknown>) => {
    try { await run(); } catch (error) {
      if (error instanceof AgcApiError) throw new AgcApiError(error.status, `${name}: ${error.message}`);
      throw error;
    }
  };
  await step("Setting the invitation-test window and groups failed", () => setAgcInvitationTestWindow(auth, appId, versionId, fetchImpl, now, groupIds));
  await step("Submitting the test version for review failed", () => agcJson(auth, `/api/publish/v2/test/app/version/submit?appId=${encodeURIComponent(appId)}`, { method: "POST", body: JSON.stringify({ versionId }) }, fetchImpl));
}

/** Store text for one language of the store-listing draft (releaseType 1). */
export type AgcLanguageInfo = { lang: string; appName?: string | undefined; appDesc?: string | undefined; briefInfo?: string | undefined; newFeatures?: string | undefined };
/**
 * PUT v3 app-language-info: name, description, one-line summary and what's new
 * for one language of the listing draft. Omitted fields are left as they are.
 */
export async function updateAgcLanguageInfo(auth: AgcAuth, appId: string, info: AgcLanguageInfo, fetchImpl: typeof fetch = fetch): Promise<void> {
  const body = Object.fromEntries(Object.entries(info).filter(([, v]) => v !== undefined));
  await agcJson(auth, `/api/publish/v3/app-language-info?appId=${encodeURIComponent(appId)}`, { method: "PUT", body: JSON.stringify(body) }, fetchImpl);
}

export type AgcLangFileInfo = { lang: string; fileInfoList: Array<{ deviceType: number; objectIdList: string[]; showType?: number }> };
/**
 * PUT v3 app-file-info: icons and screenshots of the listing draft, per
 * language and device type. objectIds come from requestAgcUpload + uploadAgcObject.
 * https://developer.huawei.com/consumer/cn/doc/app/agc-help-publish-api-app-file-info-update-0000002236041430
 */
export async function updateAgcFileInfo(auth: AgcAuth, appId: string, files: { appIconList?: AgcLangFileInfo[]; screenShotList?: AgcLangFileInfo[] }, fetchImpl: typeof fetch = fetch): Promise<void> {
  await agcJson(auth, `/api/publish/v3/app-file-info?appId=${encodeURIComponent(appId)}`, { method: "PUT", body: JSON.stringify(files) }, fetchImpl);
}

/** AGC answers materials as short-lived signed OBS URLs; writes take the object path ("CN/2026120106/….png"). */
export function agcObjectPath(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  let url: URL;
  try { url = new URL(value); } catch { return value.trim(); }
  let path = url.pathname;
  // A malformed escape keeps the raw path; never fall back to the signed URL.
  try { path = decodeURIComponent(path); } catch { /* keep raw */ }
  path = path.replace(/^\/+/, "");
  return path || null;
}

export type AgcTestVersionLanguage = {
  language: string; appName?: string; appDesc?: string; briefInfo?: string; newFeatures?: string;
  deviceMaterials?: Array<{ deviceType: number; showType?: number; appIcon?: string; screenShots?: string[] }>;
};
export type AgcDeviceTypeInfo = { deviceType: number; appAdapters?: string };
/** Version-level privacy links; Huawei checks privacyPolicy on the test version itself. */
export type AgcVersionExtInfo = { privacyPolicy?: string; privacyRightsUrl?: string };

/**
 * The store-listing draft's per-language text and per-device icon/screenshots,
 * and its device types, shaped for the test-version update. A test version
 * keeps its own copy and does not inherit from a draft that was never released.
 */
export function testVersionListingFromDraft(draft: Record<string, unknown>): { languages: AgcTestVersionLanguage[]; deviceTypes: AgcDeviceTypeInfo[]; extInfo: AgcVersionExtInfo; distCountryList?: string } {
  const text = (v: unknown) => (typeof v === "string" && v.trim() ? v : undefined);
  const languages: AgcTestVersionLanguage[] = [];
  for (const raw of Array.isArray(draft.languages) ? draft.languages as Array<Record<string, unknown>> : []) {
    const language = text(raw?.lang);
    if (!language) continue;
    const deviceMaterials: NonNullable<AgcTestVersionLanguage["deviceMaterials"]> = [];
    for (const m of Array.isArray(raw.deviceMaterials) ? raw.deviceMaterials as Array<Record<string, unknown>> : []) {
      if (typeof m?.deviceType !== "number") continue;
      const appIcon = agcObjectPath(m.appIcon);
      const screenShots = (Array.isArray(m.screenShots) ? m.screenShots : []).map(agcObjectPath).filter((p): p is string => p !== null);
      if (!appIcon && screenShots.length === 0) continue;
      deviceMaterials.push({
        deviceType: m.deviceType,
        ...(typeof m.showType === "number" ? { showType: m.showType } : {}),
        ...(appIcon ? { appIcon } : {}),
        ...(screenShots.length ? { screenShots } : {}),
      });
    }
    // An empty list is left out: it could read as "clear this language's materials".
    const entry: AgcTestVersionLanguage = { language, ...(deviceMaterials.length ? { deviceMaterials } : {}) };
    for (const key of ["appName", "appDesc", "briefInfo", "newFeatures"] as const) {
      const value = text(raw[key]);
      if (value) entry[key] = value;
    }
    languages.push(entry);
  }
  const appInfo = (draft.appInfo && typeof draft.appInfo === "object" ? draft.appInfo : {}) as Record<string, unknown>;
  const deviceTypes = (Array.isArray(appInfo.deviceTypes) ? appInfo.deviceTypes as Array<Record<string, unknown>> : [])
    .filter((d) => typeof d?.deviceType === "number")
    .map((d) => ({ deviceType: d.deviceType as number, ...(typeof d.appAdapters === "string" ? { appAdapters: d.appAdapters } : {}) }));
  const extInfo: AgcVersionExtInfo = {};
  for (const key of ["privacyPolicy", "privacyRightsUrl"] as const) {
    const value = text(appInfo[key]);
    if (value) extInfo[key] = value;
  }
  // The test version checks its own release countries ("version distCountryList can not be null").
  const countries = text(appInfo.publishCountry);
  return { languages, deviceTypes, extInfo, ...(countries ? { distCountryList: countries } : {}) };
}

/**
 * PUT v2 test/app/version: a test version's languages (text + device
 * materials), device types, privacy links (extInfo) and release countries
 * (distCountryList). Huawei refuses v3 listing writes with
 * releaseType 6, so this is the only way to fill in a test version.
 * https://developer.huawei.com/consumer/cn/doc/App/agc-help-test-api-modify-test-version-0000002271160657
 */
export async function updateAgcTestVersionListing(auth: AgcAuth, appId: string, versionId: string, packageId: string | null, listing: { languages: AgcTestVersionLanguage[]; deviceTypes: AgcDeviceTypeInfo[]; extInfo?: AgcVersionExtInfo; distCountryList?: string }, fetchImpl: typeof fetch = fetch): Promise<void> {
  // The package already bound to the version is sent again so the update cannot leave the version without it.
  const body: Record<string, unknown> = { versionId, ...(packageId ? { pkgId: packageId } : {}), languages: listing.languages };
  if (listing.deviceTypes.length) body.deviceTypes = listing.deviceTypes;
  // The draft's privacy links (set with hands agc listing info) are not inherited by a test version.
  if (listing.extInfo && Object.keys(listing.extInfo).length) body.extInfo = listing.extInfo;
  if (listing.distCountryList) body.distCountryList = listing.distCountryList;
  await agcJson(auth, `/api/publish/v2/test/app/version?appId=${encodeURIComponent(appId)}`, { method: "PUT", body: JSON.stringify(body) }, fetchImpl);
}

/**
 * App-level fields of the v3 app-info update that Hands lets a caller set.
 * The review test account (testUserName/testUserPassword) is deliberately
 * not here: it is a credential.
 */
export const AGC_APP_INFO_FIELD_TYPES = {
  defaultLang: "string", deviceTypes: "array", harmonyChildType: "integer", kindMainTag: "integer", kindSubTags: "array",
  appNetType: "integer", contentRate: "string", publishCountry: "string", encrypted: "integer",
  developerNameCn: "string", developerNameEn: "string", developerWebsite: "string", customInfo: "object",
  privacyPolicy: "string", privacyRightsUrl: "string", userAgreementUrl: "string",
  registeredDclType: "integer", registeredIdType: "integer", registeredIdNumber: "string", registeredEntity: "integer", registeredEntityName: "string",
  isAiGenerate: "integer", aiTypes: "array", appRemark: "string", appReviewName: "string", appReviewPhoneInfo: "object", appReviewEmailInfo: "object",
} as const;
export const AGC_APP_INFO_FIELDS = Object.keys(AGC_APP_INFO_FIELD_TYPES) as Array<keyof typeof AGC_APP_INFO_FIELD_TYPES>;
/** The value's type matches the field's; null when it does. */
export function agcAppInfoTypeError(field: string, value: unknown): string | null {
  const type = (AGC_APP_INFO_FIELD_TYPES as Record<string, string>)[field];
  const ok = type === "string" ? typeof value === "string"
    : type === "integer" ? Number.isSafeInteger(value)
    : type === "array" ? Array.isArray(value)
    : type === "object" ? value !== null && typeof value === "object" && !Array.isArray(value)
    : false;
  return ok ? null : `${field} must be ${type === "integer" ? "an integer" : `a${type === "array" || type === "object" ? "n" : ""} ${type}`}`;
}
/** True when a "[redacted]" placeholder from a redacted read appears anywhere in the value. */
export function containsRedactedPlaceholder(value: unknown): boolean {
  if (value === "[redacted]") return true;
  if (Array.isArray(value)) return value.some(containsRedactedPlaceholder);
  if (value && typeof value === "object") return Object.values(value).some(containsRedactedPlaceholder);
  return false;
}
export type AgcAppInfoField = keyof typeof AGC_APP_INFO_FIELD_TYPES;

/**
 * PUT v3 app-info for the store-listing draft. Huawei requires publishCountry
 * and encrypted on every update, so the caller passes the merged values.
 * https://developer.huawei.com/consumer/cn/doc/app/agc-help-publish-api-appinfo-update-0000002236201246
 */
export async function updateAgcAppInfo(auth: AgcAuth, appId: string, fields: Partial<Record<AgcAppInfoField, unknown>>, fetchImpl: typeof fetch = fetch): Promise<void> {
  await agcJson(auth, `/api/publish/v3/app-info?appId=${encodeURIComponent(appId)}`, { method: "PUT", body: JSON.stringify(fields) }, fetchImpl);
}
