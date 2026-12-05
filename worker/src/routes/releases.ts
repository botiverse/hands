import { DESKTOP_INSTALLER, LEGACY_ELECTRON_INSTALLER } from "../lib/release_resolver";
import type { Context } from "hono";
import { currentActor, type AdminEnv } from "../middleware/auth";
import { currentAccount, currentDeployToken } from "../lib/permissions";
import { appOwningOrgId, emitWebhookEvent } from "./webhooks";
import { generateDeltaPatchesForBuild } from "./delta";
import { requestOrigin } from "../lib/origin";
import { parseReleaseNotes, stringifyReleaseNotes, type ReleaseNotes } from "../lib/release_notes";
import { presignR2DownloadUrl } from "../lib/r2_presign";
import { enqueueReleasePrewarm } from "../lib/public_downloads";
import { generateSignedR2Url } from "./public_v2";

type AdminContext = Context<AdminEnv & { Bindings: Env }>;
import { getBuildForApp } from "./builds";

type ReleaseScopeInput = {
  scope_type: string;
  scope_value: string;
};

type ReleaseVersionIdentity = {
  id: string;
  build_id: string;
  status: string;
  version_name: string;
  version_code: number;
};

export class ReleaseVersionAlreadyExistsError extends Error {
  readonly code = "RELEASE_VERSION_ALREADY_EXISTS";

  constructor(
    readonly existing: ReleaseVersionIdentity | null,
    readonly attempted?: { version_name: string; version_code: number },
  ) {
    const versionName = existing?.version_name ?? attempted?.version_name ?? "unknown";
    const versionCode = existing?.version_code ?? attempted?.version_code ?? "unknown";
    super(
      existing
        ? `release version ${versionName} (${versionCode}) already exists as ${existing.id}`
        : `release version ${versionName} (${versionCode}) was claimed by another publisher`,
    );
    this.name = "ReleaseVersionAlreadyExistsError";
  }
}

const RELEASE_SCOPE_TYPES = new Set(["full", "platform", "user_cohort", "ip_range", "device_group"]);

export interface ReleaseInput {
  build_id: string;
  channel_id?: string;
  product_type?: string;
  release_type?: string;
  status?: "draft" | "active";
  changelog?: string | null;
  release_notes?: ReleaseNotes | null;
  should_force_update?: boolean;
  rollout_cohort_count?: number | null;
  rollout_target_cohorts_json?: unknown;
  availability_at?: number | null;
  provenance_json?: unknown;
  scopes?: ReleaseScopeInput[];
}

interface ReleaseUpdateInput {
  changelog?: string | null;
  release_notes?: ReleaseNotes | null;
  should_force_update?: boolean;
  rollout_cohort_count?: number | null;
  rollout_target_cohorts_json?: unknown;
  availability_at?: number | null;
  provenance_json?: unknown;
  scopes?: ReleaseScopeInput[];
  // Hide/show this release on the public history + release-notes surfaces
  // without deleting it. Editable even on locked (superseded/cancelled)
  // releases so junk/duplicate old entries can be cleaned from the changelog.
  hidden?: boolean;
  expected_revision?: number;
}

interface ReleaseRow {
  id: string;
  app_id: string;
  build_id: string;
  channel_id: string;
  product_type: string;
  release_type: string;
  status: string;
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
}

interface ExternalTargetGatePlan {
  buildId: string;
  expectedFreezeToken: string | null;
  expectedRequiredTargetsJson: string | null;
  nextFreezeToken: string;
  nextRequiredTargetsJson: string;
  requiredTargets: string[];
  freezesBuild: boolean;
}

function jsonString(value: unknown, fallback: Record<string, unknown> | unknown[] = {}): string {
  if (typeof value === "string") return value;
  return JSON.stringify(value ?? fallback);
}

function normalizeScopes(scopes: ReleaseScopeInput[] | undefined): ReleaseScopeInput[] {
  // An omitted scope keeps the generic release default. An explicitly supplied
  // scope list is an operator boundary: never filter invalid entries and then
  // silently widen an empty result to full rollout.
  if (scopes === undefined) return [{ scope_type: "full", scope_value: "all" }];
  if (!Array.isArray(scopes) || scopes.length === 0) {
    throw new Error("release scopes must be a non-empty array when provided");
  }
  const normalized = scopes.map((scope, index) => {
    if (!scope || typeof scope !== "object") {
      throw new Error(`release scope at index ${index} must be an object`);
    }
    const scopeType = typeof scope.scope_type === "string" ? scope.scope_type.trim() : "";
    const scopeValue = typeof scope.scope_value === "string" ? scope.scope_value.trim() : "";
    if (!scopeType || !scopeValue) {
      throw new Error(`release scope at index ${index} requires non-empty scope_type and scope_value`);
    }
    return { scope_type: scopeType, scope_value: scopeValue };
  });

  const seen = new Set<string>();
  for (const scope of normalized) {
    const key = `${scope.scope_type}\u0000${scope.scope_value}`;
    if (seen.has(key)) {
      throw new Error(`duplicate release scope: ${scope.scope_type}:${scope.scope_value}`);
    }
    seen.add(key);
  }
  return normalized.sort((left, right) => {
    const leftRank = left.scope_type === "full" ? 0 : left.scope_type === "device_group" ? 1 : 2;
    const rightRank = right.scope_type === "full" ? 0 : right.scope_type === "device_group" ? 1 : 2;
    return leftRank - rightRank || left.scope_type.localeCompare(right.scope_type) || left.scope_value.localeCompare(right.scope_value);
  });
}

function matchesPublishScopeExpectation(
  scopes: ReleaseScopeInput[],
  expectedScopes: ReleaseScopeInput[],
): boolean {
  let actual: ReleaseScopeInput[];
  try {
    actual = normalizeScopes(scopes);
  } catch {
    return false;
  }
  return actual.length === expectedScopes.length && actual.every((scope, index) =>
    scope.scope_type === expectedScopes[index]?.scope_type &&
    scope.scope_value === expectedScopes[index]?.scope_value
  );
}

function parseExpectedPublishScope(raw: unknown): ReleaseScopeInput | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const candidate = raw as Partial<ReleaseScopeInput>;
  const scopeType = typeof candidate.scope_type === "string" ? candidate.scope_type.trim() : "";
  const scopeValue = typeof candidate.scope_value === "string" ? candidate.scope_value.trim() : "";
  if (!scopeType || !scopeValue || !RELEASE_SCOPE_TYPES.has(scopeType)) return null;
  if (scopeType === "full" && scopeValue !== "all") return null;
  return { scope_type: scopeType, scope_value: scopeValue };
}

function validateScopeCombination(scopes: ReleaseScopeInput[]): void {
  const fullScopes = scopes.filter(
    (scope) => scope.scope_type === "full" && scope.scope_value === "all",
  );
  if (fullScopes.length > 1) {
    throw new Error("release scopes may contain full:all only once");
  }
  if (fullScopes.length === 1) {
    const incompatible = scopes.find(
      (scope) => scope.scope_type !== "full" && scope.scope_type !== "device_group",
    );
    if (incompatible) {
      throw new Error("full:all may be combined only with device_group scopes");
    }
  }
}

function parseExpectedPublishScopes(raw: unknown): ReleaseScopeInput[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  try {
    const scopes = normalizeScopes(raw as ReleaseScopeInput[]);
    for (const scope of scopes) {
      if (!RELEASE_SCOPE_TYPES.has(scope.scope_type)) return null;
      if (scope.scope_type === "full" && scope.scope_value !== "all") return null;
    }
    validateScopeCombination(scopes);
    return scopes;
  } catch {
    return null;
  }
}

async function validateScopes(
  db: D1Database,
  appId: string,
  scopes: ReleaseScopeInput[] | undefined,
): Promise<ReleaseScopeInput[]> {
  const normalized = normalizeScopes(scopes);
  validateScopeCombination(normalized);
  for (const scope of normalized) {
    if (!RELEASE_SCOPE_TYPES.has(scope.scope_type)) {
      throw new Error(`unsupported release scope type: ${scope.scope_type}`);
    }
    if (scope.scope_type === "full" && scope.scope_value !== "all") {
      throw new Error("full release scope value must be 'all'");
    }
    if (scope.scope_type === "device_group") {
      const group = await db.prepare(
        "SELECT id FROM device_groups WHERE id = ?1 AND app_id = ?2",
      ).bind(scope.scope_value, appId).first<{ id: string }>();
      if (!group) throw new Error(`device group not found for app: ${scope.scope_value}`);
    }
  }
  return normalized;
}

function isFullRelease(scopes: ReleaseScopeInput[]): number {
  return scopes.some((scope) => scope.scope_type === "full" && scope.scope_value === "all") ? 1 : 0;
}

function isFullCoverage(scopes: ReleaseScopeInput[], rolloutCohortCount: number | null | undefined): boolean {
  // A full scope may carry mandatory device-group overrides. It becomes full
  // coverage only when the percentage gate is also fully open.
  return scopes.some((scope) => scope.scope_type === "full" && scope.scope_value === "all") &&
    (rolloutCohortCount === null || rolloutCohortCount === undefined || rolloutCohortCount >= 100);
}

function validateRolloutCohortCount(value: number | null | undefined): void {
  if (value === null || value === undefined) return;
  if (!Number.isInteger(value) || value < 0 || value > 100) {
    throw new Error("rollout_cohort_count must be an integer from 0 to 100");
  }
}

function releaseStatus(inputStatus: ReleaseInput["status"] | undefined): "draft" | "active" {
  if (!inputStatus) return "active";
  if (inputStatus !== "draft" && inputStatus !== "active") {
    throw new Error("status must be 'draft' or 'active'");
  }
  return inputStatus;
}

function inputChangelog(input: {
  changelog?: string | null;
  release_notes?: ReleaseNotes | null;
}): string | null | undefined {
  if (input.release_notes !== undefined) return stringifyReleaseNotes(input.release_notes);
  return input.changelog;
}

function withReleaseNotes<T extends { changelog?: string | null }>(
  row: T,
): T & { release_notes: ReleaseNotes | null } {
  return {
    ...row,
    release_notes: parseReleaseNotes(row.changelog ?? null),
  };
}

class ReleaseRevisionConflictError extends Error {
  readonly code = "RELEASE_REVISION_CONFLICT";

  constructor(
    readonly expectedRevision: number,
    readonly currentRevision: number | null,
  ) {
    super(
      currentRevision === null
        ? "release disappeared during mutation"
        : `release revision changed: expected ${expectedRevision}, current ${currentRevision}`,
    );
    this.name = "ReleaseRevisionConflictError";
  }
}

function expectedReleaseRevision(raw: unknown, currentRevision: number): number {
  if (raw === undefined) return currentRevision;
  const parsed = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
  if (!Number.isInteger(parsed) || Number(parsed) < 0) {
    throw new Error("expected_revision must be a non-negative integer");
  }
  return Number(parsed);
}

function releaseRevisionConflictResponse(
  c: AdminContext,
  expectedRevision: number,
  currentRevision: number | null,
) {
  return c.json({
    error: currentRevision === null
      ? "release disappeared during mutation"
      : "release changed before the operation completed",
    code: "RELEASE_REVISION_CONFLICT",
    expected_revision: expectedRevision,
    current_revision: currentRevision,
  }, 409);
}

async function currentReleaseRevision(
  db: D1Database,
  appId: string,
  releaseId: string,
): Promise<number | null> {
  const row = await db.prepare(
    "SELECT revision FROM releases WHERE app_id = ?1 AND id = ?2",
  ).bind(appId, releaseId).first<{ revision: number }>();
  return row?.revision ?? null;
}

async function releaseScopesForMutation(
  db: D1Database,
  releaseId: string,
): Promise<ReleaseScopeInput[]> {
  const { results } = await db.prepare(
    "SELECT scope_type, scope_value FROM release_scopes WHERE release_id = ?1 ORDER BY created_at, id",
  ).bind(releaseId).all<ReleaseScopeInput>();
  return results;
}

function conditionalReleaseAuditStatement(
  db: D1Database,
  options: {
    auditId: string;
    appId: string;
    action: string;
    actor: string;
    payload: unknown;
    now: number;
    release: ReleaseRow;
    expectedRevision: number;
    expectedScopes: ReleaseScopeInput[];
    externalTargetGate?: ExternalTargetGatePlan | null;
    // Approval-driven publish (task #239): when set, the audit receipt — the
    // transactional gate for activation/supersede/freeze — is additionally
    // conditional on the approval request still being pending, so the decision
    // and the publish mutation commit atomically in the same D1 batch.
    approvalClaim?: { requestId: string } | null;
  },
): D1PreparedStatement {
  const binds: (string | number | null)[] = [];
  const bind = (value: string | number | null): string => {
    binds.push(value);
    return `?${binds.length}`;
  };
  const auditIdParam = bind(options.auditId);
  const appIdParam = bind(options.appId);
  const actionParam = bind(options.action);
  const actorParam = bind(options.actor);
  const payloadParam = bind(JSON.stringify(options.payload));
  const nowParam = bind(options.now);
  const releaseIdParam = bind(options.release.id);
  const revisionParam = bind(options.expectedRevision);
  const statusParam = bind(options.release.status);
  const rolloutPredicate = options.release.rollout_cohort_count === null
    ? "r.rollout_cohort_count IS NULL"
    : `r.rollout_cohort_count = ${bind(options.release.rollout_cohort_count)}`;
  const scopeCountParam = bind(options.expectedScopes.length);
  const scopePredicates = options.expectedScopes.map((scope) => {
    const typeParam = bind(scope.scope_type);
    const valueParam = bind(scope.scope_value);
    return `EXISTS (
      SELECT 1 FROM release_scopes s
      WHERE s.release_id = r.id AND s.scope_type = ${typeParam} AND s.scope_value = ${valueParam}
    )`;
  });
  let externalTargetPredicate = "";
  if (options.externalTargetGate) {
    const gate = options.externalTargetGate;
    const buildIdParam = bind(gate.buildId);
    const freezePredicate = gate.expectedFreezeToken === null
      ? "b.freeze_token IS NULL AND b.required_targets_json IS NULL AND b.targets_frozen_at IS NULL"
      : `b.freeze_token = ${bind(gate.expectedFreezeToken)} AND b.required_targets_json = ${bind(gate.expectedRequiredTargetsJson)}`;
    const targetCountParam = bind(gate.requiredTargets.length);
    const targetPredicates = gate.requiredTargets.map((target) => {
      const targetParam = bind(target);
      return `EXISTS (
        SELECT 1 FROM external_build_targets t
        WHERE t.build_id = b.id AND t.target = ${targetParam}
      )`;
    });
    externalTargetPredicate = `AND EXISTS (
         SELECT 1 FROM builds b
         WHERE b.id = r.build_id AND b.id = ${buildIdParam}
           AND ${freezePredicate}
           AND (SELECT COUNT(*) FROM external_build_targets t WHERE t.build_id = b.id) = ${targetCountParam}
           ${targetPredicates.map((predicate) => `AND ${predicate}`).join("\n           ")}
       )`;
  }
  // Approval-driven publishes only produce an audit receipt (and therefore any
  // publish effect) while the request is still pending. A concurrent reject makes
  // this SELECT return no rows, so the whole batch is a no-op.
  let approvalPredicate = "";
  if (options.approvalClaim) {
    const requestIdParam = bind(options.approvalClaim.requestId);
    approvalPredicate = `AND EXISTS (
         SELECT 1 FROM release_approval_requests q
         WHERE q.id = ${requestIdParam} AND q.status = 'pending'
       )`;
  }

  return db.prepare(
    `INSERT INTO audit_logs (id, app_id, action, actor, payload, created_at)
     SELECT ${auditIdParam}, ${appIdParam}, ${actionParam}, ${actorParam}, ${payloadParam}, ${nowParam}
     FROM releases r
     WHERE r.id = ${releaseIdParam} AND r.app_id = ${appIdParam}
       AND r.revision = ${revisionParam} AND r.status = ${statusParam}
       AND ${rolloutPredicate}
       AND (SELECT COUNT(*) FROM release_scopes s WHERE s.release_id = r.id) = ${scopeCountParam}
       ${scopePredicates.map((predicate) => `AND ${predicate}`).join("\n       ")}
       ${externalTargetPredicate}
       ${approvalPredicate}`,
  ).bind(...binds);
}

async function throwReleaseMutationConflict(
  db: D1Database,
  appId: string,
  releaseId: string,
  expectedRevision: number,
): Promise<never> {
  throw new ReleaseRevisionConflictError(
    expectedRevision,
    await currentReleaseRevision(db, appId, releaseId),
  );
}

export async function getReleaseForApp(
  db: D1Database,
  appId: string,
  releaseId: string,
): Promise<ReleaseRow | null> {
  return await db
    .prepare("SELECT * FROM releases WHERE app_id = ?1 AND id = ?2")
    .bind(appId, releaseId)
    .first<ReleaseRow>();
}

/**
 * The other name for the same product, for the supersede/identity queries.
 *
 * Activating a release must retire any active release of the SAME product, and a
 * version coordinate must stay unique within a product. Comparing product_type as a
 * string would treat `electron-installer` and `desktop-installer` as different
 * products, which lets two active releases of one product coexist on a channel --
 * the invariant every one of these statements exists to keep. The read paths already
 * accept both names; these write paths have to agree or the data drifts out of a
 * shape the read paths assume.
 */
function siblingProductType(productType: string): string {
  if (productType === DESKTOP_INSTALLER) return LEGACY_ELECTRON_INSTALLER;
  if (productType === LEGACY_ELECTRON_INSTALLER) return DESKTOP_INSTALLER;
  return productType;
}

async function findReleaseForVersionIdentity(
  db: D1Database,
  appId: string,
  channelId: string,
  productType: string,
  releaseType: string,
  versionCode: number,
): Promise<ReleaseVersionIdentity | null> {
  return await db.prepare(
    `SELECT r.id, r.build_id, r.status, b.version_name, b.version_code
     FROM releases r
     JOIN builds b ON b.id = r.build_id
     WHERE r.app_id = ?1 AND r.channel_id = ?2 AND r.product_type IN (?3, ?6)
       AND r.release_type = ?4 AND b.version_code = ?5
       AND (r.status <> 'cancelled' OR r.activated_at IS NOT NULL)
     ORDER BY CASE r.status
       WHEN 'active' THEN 0 WHEN 'draft' THEN 1 WHEN 'superseded' THEN 2 ELSE 3
     END, r.created_at ASC, r.id ASC
     LIMIT 1`,
  ).bind(appId, channelId, productType, releaseType, versionCode, siblingProductType(productType)).first<ReleaseVersionIdentity>();
}

function releaseVersionConflictResponse(c: AdminContext, error: ReleaseVersionAlreadyExistsError) {
  return c.json({
    error: error.message,
    code: error.code,
    release_id: error.existing?.id,
    build_id: error.existing?.build_id,
    release_status: error.existing?.status,
    version_name: error.existing?.version_name ?? error.attempted?.version_name,
    version_code: error.existing?.version_code ?? error.attempted?.version_code,
  }, 409);
}

export async function createRelease(
  db: D1Database,
  appId: string,
  input: ReleaseInput,
  actor: string,
  id = crypto.randomUUID(),
): Promise<string> {
  if (!input.build_id) throw new Error("build_id required");
  const build = await getBuildForApp(db, appId, input.build_id);
  if (!build) throw new Error("build not found");
  if (build.asset_ingest_protocol_version === 1 && build.status !== "succeeded") {
    throw new Error("direct asset ingest build is not complete");
  }
  // product_type 'ios-simulator-qa' can no longer be created (the QA artifact
  // route is gone), but release_type 'qa' rows may still exist, and attaching one
  // to a release would turn a QA fixture into something users can receive. Keep
  // the guard so legacy rows stay inert.
  if (build.release_type === "qa") {
    throw new Error("QA-only builds cannot be attached to releases");
  }

  const channelId = input.channel_id ?? build.channel_id;
  if (!channelId) throw new Error("channel_id required");
  const channel = await db
    .prepare("SELECT id FROM channels WHERE app_id = ?1 AND id = ?2")
    .bind(appId, channelId)
    .first<{ id: string }>();
  if (!channel) throw new Error("channel_id not found for app");

  const productType = input.product_type ?? build.product_type;
  const releaseType = input.release_type ?? build.release_type;
  const status = releaseStatus(input.status);
  const scopes = await validateScopes(db, appId, input.scopes);
  validateRolloutCohortCount(input.rollout_cohort_count);
  const existingVersion = await findReleaseForVersionIdentity(
    db,
    appId,
    channelId,
    productType,
    releaseType,
    build.version_code,
  );
  // A cancelled release that never activated does not appear in the lookup
  // (coordinate is free). A cancelled release that DID activate keeps its
  // coordinate permanently: restoring it means un-cancelling that release,
  // not creating a new one. There is no same-build exemption — a build row's
  // assets are mutable, so "same build" would not guarantee "same bytes".
  if (existingVersion) throw new ReleaseVersionAlreadyExistsError(existingVersion);
  const now = Date.now();
  const changelog = inputChangelog(input);

  const statements = [
    db
      .prepare(
        `INSERT INTO releases
         (id, app_id, build_id, channel_id, product_type, release_type, status,
          activated_at, is_full, rollout_cohort_count, rollout_target_cohorts_json,
          availability_at, should_force_update, changelog, provenance_json,
          created_by, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)`,
      )
      .bind(
        id,
        appId,
        input.build_id,
        channelId,
        productType,
        releaseType,
        status,
        status === "active" ? now : null,
        isFullRelease(scopes),
        input.rollout_cohort_count ?? null,
        jsonString(input.rollout_target_cohorts_json, []),
        input.availability_at ?? build.availability_at ?? null,
        input.should_force_update ?? Boolean(build.should_force_update) ? 1 : 0,
        changelog === undefined ? build.changelog ?? null : changelog,
        jsonString(input.provenance_json ?? build.provenance_json),
        actor,
        now,
        now,
      ),
    ...scopes.map((scope) =>
      db
        .prepare(
          "INSERT INTO release_scopes (id, release_id, scope_type, scope_value, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
        )
        .bind(crypto.randomUUID(), id, scope.scope_type, scope.scope_value, now),
    ),
    db
      .prepare(
        "INSERT INTO audit_logs (id, app_id, action, actor, payload, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
      )
      .bind(
        crypto.randomUUID(),
        appId,
        "release.create",
        actor,
        JSON.stringify({ id, ...input, status, channel_id: channelId, product_type: productType, release_type: releaseType, scopes }),
        now,
      ),
  ];

  if (status === "active" && isFullCoverage(scopes, input.rollout_cohort_count)) {
    statements.push(
      db
        .prepare(
          `UPDATE releases
           SET status = 'superseded', superseded_by_release_id = ?1,
               revision = revision + 1, updated_at = ?2
           WHERE app_id = ?3 AND channel_id = ?4 AND product_type IN (?5, ?8)
             AND release_type = ?6 AND status = 'active' AND id <> ?7`,
        )
        .bind(id, now, appId, channelId, productType, releaseType, id, siblingProductType(productType)),
    );
  }

  try {
    await db.batch(statements);
  } catch (error) {
    if ((error as Error).message.includes("release version already exists")) {
      const conflict = await findReleaseForVersionIdentity(
        db,
        appId,
        channelId,
        productType,
        releaseType,
        build.version_code,
      );
      throw new ReleaseVersionAlreadyExistsError(conflict, {
        version_name: build.version_name,
        version_code: build.version_code,
      });
    }
    throw error;
  }
  return id;
}

async function updateReleaseFields(
  db: D1Database,
  appId: string,
  release: ReleaseRow,
  input: ReleaseUpdateInput,
  actor: string,
): Promise<ReleaseRow> {
  if (release.status === "cancelled" || release.status === "superseded") {
    // Locked releases: allow editing only display/visibility fields — the
    // changelog (e.g. reformatting an old version's notes) and `hidden` (clean
    // junk/duplicate entries out of the public history) — never the fields with
    // live rollout/scope/availability semantics.
    const editsLiveFields =
      input.should_force_update !== undefined ||
      input.rollout_cohort_count !== undefined ||
      input.rollout_target_cohorts_json !== undefined ||
      input.availability_at !== undefined ||
      input.provenance_json !== undefined ||
      input.scopes !== undefined;
    if (editsLiveFields) {
      throw new Error(
        `cannot update ${release.status} release (only the changelog and visibility may be edited)`,
      );
    }
  }
  const expectedRevision = expectedReleaseRevision(input.expected_revision, release.revision);
  if (expectedRevision !== release.revision) {
    throw new ReleaseRevisionConflictError(expectedRevision, release.revision);
  }
  const now = Date.now();
  const sets: string[] = [];
  const binds: (string | number | null)[] = [];
  if (input.release_notes !== undefined) {
    sets.push(`changelog = ?${binds.length + 1}`);
    binds.push(inputChangelog(input) ?? null);
  } else if (input.changelog !== undefined) {
    sets.push(`changelog = ?${binds.length + 1}`);
    binds.push(input.changelog);
  }
  if (input.should_force_update !== undefined) {
    sets.push(`should_force_update = ?${binds.length + 1}`);
    binds.push(input.should_force_update ? 1 : 0);
  }
  if (input.rollout_cohort_count !== undefined) {
    const next = input.rollout_cohort_count;
    validateRolloutCohortCount(next);
    sets.push(`rollout_cohort_count = ?${binds.length + 1}`);
    binds.push(next);
  }
  if (input.rollout_target_cohorts_json !== undefined) {
    sets.push(`rollout_target_cohorts_json = ?${binds.length + 1}`);
    binds.push(jsonString(input.rollout_target_cohorts_json, []));
  }
  if (input.availability_at !== undefined) {
    sets.push(`availability_at = ?${binds.length + 1}`);
    binds.push(input.availability_at);
  }
  if (input.provenance_json !== undefined) {
    sets.push(`provenance_json = ?${binds.length + 1}`);
    binds.push(jsonString(input.provenance_json));
  }
  if (input.hidden !== undefined) {
    sets.push(`hidden = ?${binds.length + 1}`);
    binds.push(input.hidden ? 1 : 0);
  }

  let scopes: ReleaseScopeInput[] | undefined;
  if (input.scopes !== undefined) {
    scopes = await validateScopes(db, appId, input.scopes);
    sets.push(`is_full = ?${binds.length + 1}`);
    binds.push(isFullRelease(scopes));
  }

  const existingScopes = await releaseScopesForMutation(db, release.id);
  const nextScopes = scopes ?? existingScopes;
  const nextRollout = input.rollout_cohort_count !== undefined
    ? input.rollout_cohort_count
    : release.rollout_cohort_count;
  const auditId = crypto.randomUUID();
  const auditPayload = {
    release_id: release.id,
    expected_revision: expectedRevision,
    ...input,
    scopes,
  };
  const statements: D1PreparedStatement[] = [
    conditionalReleaseAuditStatement(db, {
      auditId,
      appId,
      action: "release.update",
      actor,
      payload: auditPayload,
      now,
      release,
      expectedRevision,
      expectedScopes: existingScopes,
    }),
  ];

  sets.push(`updated_at = ?${binds.length + 1}`);
  binds.push(now);
  sets.push("revision = revision + 1");
  const releaseIdPosition = binds.length + 1;
  const appIdPosition = releaseIdPosition + 1;
  const revisionPosition = appIdPosition + 1;
  const statusPosition = revisionPosition + 1;
  const auditIdPosition = statusPosition + 1;
  statements.push(
    db.prepare(
      `UPDATE releases SET ${sets.join(", ")}
       WHERE id = ?${releaseIdPosition} AND app_id = ?${appIdPosition}
         AND revision = ?${revisionPosition} AND status = ?${statusPosition}
         AND EXISTS (SELECT 1 FROM audit_logs WHERE id = ?${auditIdPosition})`,
    ).bind(
      ...binds,
      release.id,
      appId,
      expectedRevision,
      release.status,
      auditId,
    ),
  );

  if (scopes !== undefined) {
    statements.push(
      db.prepare(
        `DELETE FROM release_scopes
         WHERE release_id = ?1 AND EXISTS (SELECT 1 FROM audit_logs WHERE id = ?2)`,
      ).bind(release.id, auditId),
      ...scopes.map((scope) =>
        db.prepare(
          `INSERT INTO release_scopes (id, release_id, scope_type, scope_value, created_at)
           SELECT ?1, ?2, ?3, ?4, ?5
           WHERE EXISTS (SELECT 1 FROM audit_logs WHERE id = ?6)`,
        ).bind(
          crypto.randomUUID(),
          release.id,
          scope.scope_type,
          scope.scope_value,
          now,
          auditId,
        )
      ),
    );
  }

  if (release.status === "active" && (input.scopes !== undefined || input.rollout_cohort_count !== undefined)) {
    if (isFullCoverage(nextScopes, nextRollout)) {
      statements.push(
        db.prepare(
          `UPDATE releases
           SET status = 'superseded', superseded_by_release_id = ?1,
               revision = revision + 1, updated_at = ?2
           WHERE app_id = ?3 AND channel_id = ?4 AND product_type IN (?5, ?9)
             AND release_type = ?6 AND status = 'active' AND id <> ?7
             AND EXISTS (SELECT 1 FROM audit_logs WHERE id = ?8)`,
        ).bind(
          release.id,
          now,
          appId,
          release.channel_id,
          release.product_type,
          release.release_type,
          release.id,
          auditId,
          siblingProductType(release.product_type),
        ),
      );
    } else {
      // A full release may already have superseded the fallback releases when
      // it was activated. If operators narrow that active release later, put
      // only its direct victims back into the active candidate set so clients
      // outside the new scope/percentage still resolve a previous release.
      statements.push(
        db.prepare(
          `UPDATE releases
           SET status = 'active', superseded_by_release_id = NULL,
               revision = revision + 1, updated_at = ?1
           WHERE app_id = ?2 AND superseded_by_release_id = ?3 AND status = 'superseded'
             AND EXISTS (SELECT 1 FROM audit_logs WHERE id = ?4)`,
        ).bind(now, appId, release.id, auditId),
      );
    }
  }

  const batchResults = await db.batch(statements);
  if (Number(batchResults[0]?.meta?.changes ?? 0) !== 1 ||
      Number(batchResults[1]?.meta?.changes ?? 0) !== 1) {
    await throwReleaseMutationConflict(db, appId, release.id, expectedRevision);
  }
  const updated = await getReleaseForApp(db, appId, release.id);
  if (!updated) throw new Error("release not found after update");
  return updated;
}

export async function handleListReleases(c: Context<{ Bindings: Env }>) {
  const appId = c.req.param("appId") ?? "";
  const conditions = ["r.app_id = ?1"];
  const binds: (string | number)[] = [appId];
  const status = c.req.query("status");
  const channel = c.req.query("channel") ?? c.req.query("channel_id");
  const productType = c.req.query("product_type");
  const releaseType = c.req.query("release_type");
  const versionCodeRaw = c.req.query("version_code");

  if (status) {
    conditions.push(`r.status = ?${binds.length + 1}`);
    binds.push(status);
  }
  if (channel) {
    conditions.push(`(c.id = ?${binds.length + 1} OR c.slug = ?${binds.length + 2})`);
    binds.push(channel, channel);
  }
  if (productType) {
    conditions.push(`r.product_type = ?${binds.length + 1}`);
    binds.push(productType);
  }
  if (releaseType) {
    conditions.push(`r.release_type = ?${binds.length + 1}`);
    binds.push(releaseType);
  }
  if (versionCodeRaw !== undefined) {
    const versionCode = Number(versionCodeRaw);
    if (!Number.isSafeInteger(versionCode) || versionCode < 0) {
      return c.json({ error: "version_code must be a non-negative integer" }, 400);
    }
    conditions.push(`b.version_code = ?${binds.length + 1}`);
    binds.push(versionCode);
  }

  const { results } = await c.env.DB.prepare(
    `SELECT r.*, c.slug AS channel, b.version_name, b.version_code,
            rm.offered_count, rm.current_count, rm.last_checked_at,
            (SELECT COUNT(*) FROM release_metric_devices rmd
             WHERE rmd.release_id = r.id AND rmd.metric_kind = 'offered') AS offered_uv,
            (SELECT COUNT(*) FROM release_metric_devices rmd
             WHERE rmd.release_id = r.id AND rmd.metric_kind = 'current') AS current_uv
     FROM releases r
     JOIN builds b ON b.id = r.build_id
     LEFT JOIN channels c ON c.id = r.channel_id
     LEFT JOIN release_metrics rm ON rm.release_id = r.id
     WHERE ${conditions.join(" AND ")}
     ORDER BY r.created_at DESC
     LIMIT 200`,
  )
    .bind(...binds)
    .all();
  return c.json({ releases: results.map((release) => withReleaseNotes(release as { changelog?: string | null })) });
}

export async function handleGetRelease(c: Context<{ Bindings: Env }>) {
  const appId = c.req.param("appId") ?? "";
  const releaseId = c.req.param("releaseId") ?? "";
  const release = await c.env.DB.prepare(
    `SELECT r.*, c.slug AS channel,
            rm.offered_count, rm.current_count, rm.last_checked_at,
            (SELECT COUNT(*) FROM release_metric_devices rmd
             WHERE rmd.release_id = r.id AND rmd.metric_kind = 'offered') AS offered_uv,
            (SELECT COUNT(*) FROM release_metric_devices rmd
             WHERE rmd.release_id = r.id AND rmd.metric_kind = 'current') AS current_uv
     FROM releases r
     LEFT JOIN channels c ON c.id = r.channel_id
     LEFT JOIN release_metrics rm ON rm.release_id = r.id
     WHERE r.app_id = ?1 AND r.id = ?2`,
  )
    .bind(appId, releaseId)
    .first();
  if (!release) return c.json({ error: "not found" }, 404);

  const build = await c.env.DB.prepare(
    `SELECT b.*, c.slug AS channel
     FROM builds b
     LEFT JOIN channels c ON c.id = b.channel_id
     WHERE b.app_id = ?1 AND b.id = (SELECT build_id FROM releases WHERE id = ?2 AND app_id = ?3)`,
  )
    .bind(appId, releaseId, appId)
    .first();
  const { results: assets } = await c.env.DB.prepare(
    `SELECT ba.*
     FROM build_assets ba
     JOIN releases r ON r.build_id = ba.build_id
     WHERE r.app_id = ?1 AND r.id = ?2
     ORDER BY ba.created_at ASC`,
  )
    .bind(appId, releaseId)
    .all();
  const { results: scopes } = await c.env.DB.prepare(
    "SELECT id, release_id, scope_type, scope_value, created_at FROM release_scopes WHERE release_id = ?1 ORDER BY created_at ASC",
  )
    .bind(releaseId)
    .all();
  const { results: checks } = await c.env.DB.prepare(
    `SELECT id, source, run_id, run_url, verdict, cases_total, cases_passed,
            summary, reviewer, reviewed_at, sequence, decision_id, created_at, updated_at
     FROM release_checks WHERE release_id = ?1 ORDER BY updated_at DESC`,
  )
    .bind(releaseId)
    .all();

  // External target declarations (Computer-CLI-style builds): full readback so
  // a consumer can enumerate and assert required targets from the release
  // itself. gzip transport is always explicitly addressable — legacy rows
  // without a stored gzip_source_url are normalized here, never guessed by
  // the consumer.
  const { results: externalTargetRows } = await c.env.DB.prepare(
    `SELECT target, source_url, gzip_source_url, raw_sha256, raw_size_bytes,
            gzip_sha256, gzip_size_bytes, node_version, metadata_json, created_at
     FROM external_build_targets
     WHERE build_id = (SELECT build_id FROM releases WHERE id = ?1 AND app_id = ?2)
     ORDER BY target`,
  )
    .bind(releaseId, appId)
    .all<{
      target: string;
      source_url: string;
      gzip_source_url: string | null;
      raw_sha256: string;
      raw_size_bytes: number;
      gzip_sha256: string | null;
      gzip_size_bytes: number | null;
      node_version: string | null;
      metadata_json: string;
      created_at: number;
    }>();
  const externalTargets = (externalTargetRows || []).map((row) => {
    let metadata: unknown = {};
    try {
      metadata = JSON.parse(row.metadata_json || "{}");
    } catch {
      metadata = {};
    }
    return {
      target: row.target,
      raw_source_url: row.source_url,
      gzip_source_url: row.gzip_source_url ?? (row.gzip_sha256 ? `${row.source_url}.gz` : null),
      raw_sha256: row.raw_sha256,
      raw_size_bytes: row.raw_size_bytes,
      gzip_sha256: row.gzip_sha256,
      gzip_size_bytes: row.gzip_size_bytes,
      node_version: row.node_version,
      metadata,
      created_at: row.created_at,
    };
  });
  let provenance: unknown = null;
  try {
    provenance = build && (build as any).provenance_json ? JSON.parse((build as any).provenance_json) : null;
  } catch {
    provenance = null;
  }

  return c.json({
    release: withReleaseNotes(release as { changelog?: string | null }),
    build,
    assets,
    scopes,
    checks,
    external_targets: externalTargets,
    external_targets_count: externalTargets.length,
    external_targets_frozen: Boolean(build && (build as any).freeze_token),
    provenance,
  });
}

// ============================================================================
// Release checks — advisory QA write-back (task #153, Hands↔Stamp)
// ============================================================================

const CHECK_VERDICTS = ["passed", "failed", "warning", "skipped"] as const;
const CHECK_COLUMNS = `id, release_id, source, run_id, run_url, verdict, cases_total,
  cases_passed, summary, reviewer, reviewed_at, sequence, decision_id, created_at, updated_at`;

/**
 * Upsert an advisory verification result from an external system (one row per
 * release+source; re-posting replaces that source's verdict). Advisory only —
 * publish never consults this table.
 *
 * Ordering: `POST .../checks/sequenced` requires `sequence` (a positive safe
 * integer the caller assigns per release+source) and `decision_id`. The first
 * sequenced write takes over the row; from then on only a larger sequence with
 * another decision_id replaces it, a write without a sequence is refused, and
 * reviewed_at no longer orders it. Rows that never received a sequence keep the
 * reviewed_at rules. The sequenced write has its own path so a request sent to
 * a Worker that predates it gets 404 instead of being applied by the
 * reviewed_at rules; `POST .../checks` refuses sequence and decision_id.
 * Migration 0098 enforces the same rule on the row itself.
 */
export function handleUpsertReleaseCheck(c: AdminContext) {
  return upsertReleaseCheck(c, false);
}

export function handleUpsertSequencedReleaseCheck(c: AdminContext) {
  return upsertReleaseCheck(c, true);
}

async function upsertReleaseCheck(c: AdminContext, sequenced: boolean) {
  const appId = c.req.param("appId") ?? "";
  const releaseId = c.req.param("releaseId") ?? "";
  const release = await getReleaseForApp(c.env.DB, appId, releaseId);
  if (!release) return c.json({ error: "not found" }, 404);

  const body = (await c.req.json().catch(() => ({}))) as {
    source?: string;
    run_id?: string;
    run_url?: string;
    verdict?: string;
    cases_total?: number;
    cases_passed?: number;
    summary?: string;
    reviewer?: string;
    reviewed_at?: number;
    sequence?: unknown;
    decision_id?: unknown;
  };
  const source = (body.source ?? "").trim().slice(0, 100);
  if (!source) return c.json({ error: "source required" }, 400);
  if (!body.verdict || !(CHECK_VERDICTS as readonly string[]).includes(body.verdict)) {
    return c.json({ error: `verdict must be one of: ${CHECK_VERDICTS.join(", ")}` }, 400);
  }
  if (body.run_url !== undefined) {
    try {
      new URL(body.run_url);
    } catch {
      return c.json({ error: "run_url must be a valid URL" }, 400);
    }
  }
  const intOrNull = (v: unknown) =>
    typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : null;
  for (const key of ["run_id", "run_url", "summary", "reviewer"] as const) {
    if (body[key] !== undefined && body[key] !== null && typeof body[key] !== "string") {
      return c.json({ error: `${key} must be a string` }, 400);
    }
  }
  let sequence: number | null = null;
  let decisionId: string | null = null;
  if (!sequenced) {
    if ((body.sequence ?? null) !== null || (body.decision_id ?? null) !== null) {
      return c.json({
        error: "send sequenced checks to POST /api/apps/:appId/releases/:releaseId/checks/sequenced",
        code: "sequenced_endpoint_required",
      }, 400);
    }
  } else {
    // Never coerced.
    if (!(typeof body.sequence === "number" && Number.isSafeInteger(body.sequence) && body.sequence > 0)) {
      return c.json({ error: "sequence must be a positive safe integer" }, 400);
    }
    // Refused rather than clipped: a cut identifier could equal another one.
    if (!(typeof body.decision_id === "string" && body.decision_id.length > 0 && Array.from(body.decision_id).length <= 200)) {
      return c.json({ error: "decision_id must be a non-empty string of at most 200 characters" }, 400);
    }
    sequence = body.sequence;
    decisionId = body.decision_id;
  }
  // Cut on code points so a stored value reads back exactly as sent.
  const clip = (v: string | null | undefined, max: number) =>
    typeof v === "string" ? Array.from(v).slice(0, max).join("") : null;

  const now = Date.now();
  const id = crypto.randomUUID();
  const reviewedAt = intOrNull(body.reviewed_at);
  const values = {
    run_id: clip(body.run_id, 200),
    run_url: body.run_url ?? null,
    verdict: body.verdict,
    cases_total: intOrNull(body.cases_total),
    cases_passed: intOrNull(body.cases_passed),
    summary: clip(body.summary, 4000),
    reviewer: clip(body.reviewer, 200),
    reviewed_at: reviewedAt,
    sequence,
    decision_id: decisionId,
  };
  // Ordering per (release, source). A sequenced row is replaced only by a
  // larger sequence that does not reuse the stored decision_id. An unsequenced
  // row is taken over by any sequenced write; between unsequenced writes, a
  // result carrying reviewed_at replaces the stored one only when it is newer
  // (or the stored one has none), and once a row has reviewed_at a write
  // without it no longer replaces it. A write that changes nothing is not a write. The condition, the update and its audit
  // row commit together: the audit insert runs only when the upsert changed a row.
  const results = await c.env.DB.batch([
    c.env.DB
      .prepare(
        `INSERT INTO release_checks
         (id, release_id, app_id, source, run_id, run_url, verdict,
          cases_total, cases_passed, summary, reviewer, reviewed_at,
          created_at, updated_at, sequence, decision_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)
         ON CONFLICT (release_id, source) DO UPDATE SET
           run_id = excluded.run_id,
           run_url = excluded.run_url,
           verdict = excluded.verdict,
           cases_total = excluded.cases_total,
           cases_passed = excluded.cases_passed,
           summary = excluded.summary,
           reviewer = excluded.reviewer,
           reviewed_at = excluded.reviewed_at,
           updated_at = excluded.updated_at,
           sequence = excluded.sequence,
           decision_id = excluded.decision_id
         WHERE (
             (release_checks.sequence IS NOT NULL
               AND excluded.sequence IS NOT NULL
               AND excluded.sequence > release_checks.sequence
               AND excluded.decision_id IS NOT NULL
               AND excluded.decision_id IS NOT release_checks.decision_id)
             OR (release_checks.sequence IS NULL AND excluded.sequence IS NOT NULL)
             OR (release_checks.sequence IS NULL AND excluded.sequence IS NULL AND (
               (excluded.reviewed_at IS NULL AND release_checks.reviewed_at IS NULL)
               OR (excluded.reviewed_at IS NOT NULL
                   AND (release_checks.reviewed_at IS NULL OR excluded.reviewed_at > release_checks.reviewed_at))
             ))
           )
           AND (release_checks.run_id IS NOT excluded.run_id
             OR release_checks.run_url IS NOT excluded.run_url
             OR release_checks.verdict IS NOT excluded.verdict
             OR release_checks.cases_total IS NOT excluded.cases_total
             OR release_checks.cases_passed IS NOT excluded.cases_passed
             OR release_checks.summary IS NOT excluded.summary
             OR release_checks.reviewer IS NOT excluded.reviewer
             OR release_checks.reviewed_at IS NOT excluded.reviewed_at
             OR release_checks.sequence IS NOT excluded.sequence
             OR release_checks.decision_id IS NOT excluded.decision_id)
         RETURNING ${CHECK_COLUMNS}`,
      )
      .bind(
        id,
        releaseId,
        appId,
        source,
        values.run_id,
        values.run_url,
        values.verdict,
        values.cases_total,
        values.cases_passed,
        values.summary,
        values.reviewer,
        values.reviewed_at,
        now,
        now,
        values.sequence,
        values.decision_id,
      ),
    c.env.DB
      .prepare(
        `INSERT INTO audit_logs (id, app_id, action, actor, payload, created_at)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE changes() = 1`,
      )
      .bind(
        crypto.randomUUID(),
        appId,
        "release.check",
        currentActor(c),
        JSON.stringify({
          release_id: releaseId,
          source,
          verdict: body.verdict,
          run_id: body.run_id ?? null,
          reviewed_at: reviewedAt,
          sequence,
          decision_id: decisionId,
        }),
        now,
      ),
  ]);
  // The row this request wrote, from the write itself: a concurrent writer
  // that lands between the write and a read-back cannot appear in a 201.
  const writtenRow = (results[0]?.results?.[0] ?? null) as Record<string, unknown> | null;
  if (writtenRow) return c.json({ check: writtenRow }, 201);

  const saved = await c.env.DB.prepare(
    `SELECT ${CHECK_COLUMNS}
     FROM release_checks WHERE release_id = ?1 AND source = ?2`,
  )
    .bind(releaseId, source)
    .first<Record<string, unknown>>();
  if (!saved) return c.json({ error: "not found" }, 404);

  const same = (Object.keys(values) as Array<keyof typeof values>)
    .every((key) => (saved[key] ?? null) === values[key]);
  const storedReviewedAt = typeof saved.reviewed_at === "number" ? saved.reviewed_at : null;
  const storedSequence = typeof saved.sequence === "number" ? saved.sequence : null;
  if (same) return c.json({ check: saved, duplicate: true }, 200);
  if (storedSequence !== null) {
    if (sequence === null) {
      return c.json({
        error: "this check is ordered by sequence; send sequence to replace it",
        code: "sequence_required",
        check: saved,
      }, 409);
    }
    if (sequence === storedSequence) {
      return c.json({
        error: "a different result with the same sequence is already stored",
        code: "sequence_conflict",
        check: saved,
      }, 409);
    }
    if (sequence < storedSequence) return c.json({ check: saved, stale: true }, 200);
    if (decisionId === saved.decision_id) {
      return c.json({
        error: "the stored check already has this decision_id; a new sequence needs a new decision",
        code: "decision_id_reused",
        check: saved,
      }, 409);
    }
  }
  // A sequenced write that was not applied, yet would apply against the row
  // read back now: another write changed the row in between. `check` is that
  // current row, not this request's content.
  if (sequence !== null) return c.json({ check: saved, superseded: true }, 200);
  // Untimed over untimed only skips a write identical to what was stored; if
  // the stored row differs now, another write replaced it after that check.
  // `check` is that current row, not this request's content.
  if (reviewedAt === null && storedReviewedAt === null) {
    return c.json({ check: saved, superseded: true }, 200);
  }
  if (reviewedAt === null && storedReviewedAt !== null) {
    return c.json({
      error: "this check has a reviewed_at; send reviewed_at to replace it",
      code: "reviewed_at_required",
      check: saved,
    }, 409);
  }
  if (reviewedAt !== null && storedReviewedAt === reviewedAt) {
    return c.json({
      error: "a different result with the same reviewed_at is already stored",
      code: "reviewed_at_conflict",
      check: saved,
    }, 409);
  }
  // An older result: the newer stored one stays.
  return c.json({ check: saved, stale: true }, 200);
}

export async function handleListReleaseChecks(c: AdminContext) {
  const appId = c.req.param("appId") ?? "";
  const releaseId = c.req.param("releaseId") ?? "";
  const release = await getReleaseForApp(c.env.DB, appId, releaseId);
  if (!release) return c.json({ error: "not found" }, 404);
  const { results: checks } = await c.env.DB.prepare(
    `SELECT ${CHECK_COLUMNS}
     FROM release_checks WHERE release_id = ?1 ORDER BY updated_at DESC`,
  )
    .bind(releaseId)
    .all();
  return c.json({ checks });
}

/**
 * Emit `release:draft_created` for a freshly created draft — the QA/integration
 * trigger (e.g. Stamp picks it up, downloads the artifact, runs its suite, and
 * writes a release check back). The payload carries the human-stable
 * identifiers (app slug, channel slug, version) plus a presigned artifact URL
 * so a consumer can fetch the installable without a Hands credential; the
 * `download_api` path is the durable token-authenticated fallback once the
 * presigned URL expires. Best-effort: a payload-assembly failure never fails
 * the release creation.
 */
/**
 * Emit `release:new` with enough context for a consumer to link the release
 * without a follow-up API call: version (so it can build the pinned
 * `/notes/<app_slug>?version_code=<N>` URL) plus app/channel slugs. The four
 * identity fields are always present; the enrichment is additive and a lookup
 * failure falls back to the bare body rather than dropping the event.
 */
export async function emitReleaseNew(
  env: Env,
  orgId: string,
  appId: string,
  base: { release_id: string; app_id: string; build_id: unknown; channel_id: unknown },
): Promise<void> {
  let extra: Record<string, unknown> = {};
  try {
    const row = await env.DB.prepare(
      `SELECT b.version_name, b.version_code, a.slug AS app_slug, ch.slug AS channel
       FROM releases r
       JOIN apps a ON a.id = r.app_id
       JOIN builds b ON b.id = r.build_id
       LEFT JOIN channels ch ON ch.id = r.channel_id
       WHERE r.app_id = ?1 AND r.id = ?2`,
    )
      .bind(appId, base.release_id)
      .first<{ version_name: string | null; version_code: number | null; app_slug: string; channel: string | null }>();
    if (row) {
      extra = {
        version_name: row.version_name,
        version_code: row.version_code,
        app_slug: row.app_slug,
        channel: row.channel,
      };
    }
  } catch (err) {
    console.warn("[release:new] version lookup failed; emitting bare payload", err);
  }
  // A release is created once, so its id is the occurrence.
  await emitWebhookEvent(env, {
    orgId,
    appId,
    event: "release:new",
    eventId: `release:new:${base.release_id}`,
    body: { ...base, ...extra },
  });
}

/**
 * Emit `release:published` when a release actually goes live on a channel.
 *
 * Consumers need to tell a real rollover from a canary: a full-coverage publish
 * supersedes the previous release, so `previous_version_code` names the version
 * that was displaced. A partial rollout leaves the previous release ACTIVE, so
 * nothing was displaced and `previous_version_code` is null -- a consumer must
 * not render "1.15.4 -> 1.15.5" for a canary, because 1.15.4 never went away.
 *
 * `previous_version_code` is therefore defined as "the version this publish
 * displaced", not "the version that was live before". It is null whenever this
 * publish displaced nothing.
 *
 * Durable like every other event: the body is written to the delivery outbox,
 * and a lookup failure degrades to the bare identity rather than dropping it.
 */
export async function emitReleasePublished(
  env: Env,
  orgId: string,
  appId: string,
  base: {
    release_id: string;
    app_id: string;
    build_id: unknown;
    channel_id: unknown;
    product_type?: string;
    release_type?: string;
    rollout_cohort_count?: number | null;
    /** The revision this publish produced. Publishing increments it, so the pair
     *  (release, revision) identifies one activation: a replayed emit collides on
     *  the unique index, while a genuine re-publish after a cancel produces a new
     *  revision and therefore a new event. A fixed id would swallow the latter. */
    revision: number;
    /** The version this publish displaced, captured inside the publish
     *  transaction. It must be passed in rather than re-queried here: cancelling
     *  or narrowing the published release clears the predecessor's
     *  superseded_by_release_id, so a later lookup would read the post-cancel
     *  state and report null for a publish that did displace something.
     *
     *  Both parts travel together and are null together. The name is what a
     *  human reads ("1.15.4"), the code is what a machine matches on, and a
     *  notification showing only the code asks the reader to decode it. */
    displacedVersion: { code: number | null; name: string | null } | null;
  },
): Promise<void> {
  let extra: Record<string, unknown> = {};
  try {
    // Everything except the platform comes from one row. `previous_version_code`
    // is the release this publish just superseded -- read from the release whose
    // superseded_by_release_id points at us, which is only set when this publish
    // displaced it (full coverage). If nothing points at us, nothing was displaced.
    const row = await env.DB.prepare(
      `SELECT b.version_name, b.version_code, a.slug AS app_slug, a.platform AS platform,
              ch.slug AS channel
       FROM releases r
       JOIN apps a ON a.id = r.app_id
       JOIN builds b ON b.id = r.build_id
       LEFT JOIN channels ch ON ch.id = r.channel_id
       WHERE r.app_id = ?1 AND r.id = ?2`,
    )
      .bind(appId, base.release_id)
      .first<{
        version_name: string | null; version_code: number | null; app_slug: string;
        platform: string | null; channel: string | null;
      }>();
    // Who can get this release: a release scoped only to device groups is a
    // test build that ordinary devices never see, so channel notices skip it.
    const scopes = await releaseScopesForMutation(env.DB, base.release_id);
    const audience = scopes.length > 0 && scopes.every((s) => s.scope_type === "device_group") ? "device_group" : "general";
    if (row) {
      extra = {
        audience,
        app_slug: row.app_slug,
        platform: row.platform,
        version: row.version_name,
        version_code: row.version_code,
        channel: row.channel,
        rollout: base.rollout_cohort_count ?? 100,
        previous_version_code: base.displacedVersion?.code ?? null,
        previous_version: base.displacedVersion?.name ?? null,
        // Pre-composed so a consumer's template needs one line and no
        // conditionals: notification templates here collapse a line only when
        // it renders EMPTY, and a literal arrow is content -- so rendering
        // "<previous_version> -> <version>" directly would leave "-> 1.15.5"
        // behind on a canary, and a bare "->" on every event that lacks these
        // fields entirely (Apple/TestFlight). Null when nothing was displaced;
        // those events do not carry the key at all.
        version_transition: base.displacedVersion?.name && row.version_name
          ? `${base.displacedVersion.name} → ${row.version_name}`
          : null,
        // The same transition expressed in version codes. Repeated builds of one
        // release share a version NAME, so "1.17.0 -> 1.17.0" is arithmetically
        // true yet reads as no change at all; the codes distinguish them. Same
        // null discipline as the name line, so a template needs no comparison --
        // templates here cannot test field equality, only render and collapse.
        version_code_transition:
          base.displacedVersion?.code != null && row.version_code != null
            ? `${base.displacedVersion.code} → ${row.version_code}`
            : null,
      };
    }
  } catch (err) {
    console.warn("[release:published] enrichment lookup failed; emitting bare payload", err);
  }
  await emitWebhookEvent(env, {
    orgId,
    appId,
    event: "release:published",
    eventId: `release:published:${base.release_id}:${base.revision}`,
    body: { ...base, ...extra },
  });
}

/**
 * Emit the activation caused by a rollback. The restored release is the current
 * version; the release it displaced is the previous version. This is true both
 * for an explicit rollback and for cancelling an active release, whose fallback
 * is restored automatically.
 */
export async function emitReleaseRolledBack(
  env: Env,
  orgId: string,
  appId: string,
  base: {
    release_id: string;
    app_id: string;
    build_id: unknown;
    channel_id: unknown;
    product_type?: string;
    release_type?: string;
    rollout_cohort_count?: number | null;
    revision: number;
    displacedVersion: { code: number | null; name: string | null } | null;
  },
): Promise<void> {
  let extra: Record<string, unknown> = {};
  try {
    const row = await env.DB.prepare(
      `SELECT b.version_name, b.version_code, a.slug AS app_slug, a.platform AS platform,
              ch.slug AS channel
       FROM releases r
       JOIN apps a ON a.id = r.app_id
       JOIN builds b ON b.id = r.build_id
       LEFT JOIN channels ch ON ch.id = r.channel_id
       WHERE r.app_id = ?1 AND r.id = ?2`,
    )
      .bind(appId, base.release_id)
      .first<{
        version_name: string | null; version_code: number | null; app_slug: string;
        platform: string | null; channel: string | null;
      }>();
    // A later mutation may already have superseded the restored release; the
    // committed rollback is still a real event and must not be suppressed.
    if (!row) return;
    extra = {
      app_slug: row.app_slug,
      platform: row.platform,
      version: row.version_name,
      version_code: row.version_code,
      channel: row.channel,
      rollout: base.rollout_cohort_count ?? 100,
      previous_version_code: base.displacedVersion?.code ?? null,
      previous_version: base.displacedVersion?.name ?? null,
      version_transition: base.displacedVersion?.name && row.version_name
        ? `${base.displacedVersion.name} → ${row.version_name}`
        : null,
      version_code_transition:
        base.displacedVersion?.code != null && row.version_code != null
          ? `${base.displacedVersion.code} → ${row.version_code}`
          : null,
    };
  } catch (err) {
    console.warn("[release:rolled_back] enrichment lookup failed; emitting bare payload", err);
  }
  await emitWebhookEvent(env, {
    orgId,
    appId,
    event: "release:rolled_back",
    eventId: `release:rolled_back:${base.release_id}:${base.revision}`,
    body: { ...base, reactivated: true, ...extra },
  });
}

/** Notify that cancelling a release left its channel with no active release. */
export async function emitReleaseChannelEmptied(
  env: Env,
  orgId: string,
  appId: string,
  base: {
    release_id: string;
    app_id: string;
    build_id: unknown;
    channel_id: unknown;
    product_type?: string;
    release_type?: string;
    revision: number;
  },
): Promise<void> {
  let extra: Record<string, unknown> = {};
  try {
    const row = await env.DB.prepare(
      `SELECT b.version_name, b.version_code, a.slug AS app_slug, a.platform AS platform,
              ch.slug AS channel
       FROM releases r
       JOIN apps a ON a.id = r.app_id
       JOIN builds b ON b.id = r.build_id
       LEFT JOIN channels ch ON ch.id = r.channel_id
       WHERE r.app_id = ?1 AND r.id = ?2`,
    )
      .bind(appId, base.release_id)
      .first<{
        version_name: string | null; version_code: number | null; app_slug: string;
        platform: string | null; channel: string | null;
      }>();
    if (!row) return;
    extra = {
      app_slug: row.app_slug,
      platform: row.platform,
      version: row.version_name,
      version_code: row.version_code,
      channel: row.channel,
      rollout: 0,
    };
  } catch (err) {
    console.warn("[release:channel_emptied] enrichment lookup failed; emitting bare payload", err);
  }
  await emitWebhookEvent(env, {
    orgId,
    appId,
    event: "release:channel_emptied",
    eventId: `release:channel_emptied:${base.release_id}:${base.revision}`,
    body: { ...base, ...extra },
  });
}

async function emitReleaseDraftCreated(
  c: AdminContext,
  appId: string,
  releaseId: string,
): Promise<void> {
  try {
    const orgId = await appOwningOrgId(c.env.DB, appId);
    if (!orgId) return;
    const row = await c.env.DB.prepare(
      `SELECT r.build_id, r.channel_id, r.product_type, r.release_type,
              a.slug AS app_slug,
              b.version_name, b.version_code,
              c.slug AS channel
       FROM releases r
       JOIN apps a ON a.id = r.app_id
       JOIN builds b ON b.id = r.build_id
       LEFT JOIN channels c ON c.id = r.channel_id
       WHERE r.app_id = ?1 AND r.id = ?2`,
    )
      .bind(appId, releaseId)
      .first<{
        build_id: string;
        channel_id: string | null;
        product_type: string;
        release_type: string;
        app_slug: string;
        version_name: string;
        version_code: number;
        channel: string | null;
      }>();
    if (!row) return;

    const asset = await c.env.DB.prepare(
      `SELECT id, filetype, r2_key, size_bytes FROM build_assets
       WHERE build_id = ?1 AND artifact_kind = 'installable'
       ORDER BY created_at DESC LIMIT 1`,
    )
      .bind(row.build_id)
      .first<{ id: string; filetype: string; r2_key: string; size_bytes: number | null }>();

    // Presign long enough to cover the delivery retry window (5m/30m/2h) with
    // slack for the consumer's own queueing.
    const ttl = 24 * 60 * 60;
    let downloadUrl: string | null = null;
    if (asset) {
      const filename = `${row.app_slug}-${row.version_name}-${row.version_code}.${asset.filetype}`;
      downloadUrl = await presignR2DownloadUrl(
        c.env,
        {
          key: asset.r2_key,
          filetype: asset.filetype,
          contentDisposition: `attachment; filename="${filename.replace(/"/g, "")}"`,
        },
        ttl,
      );
      if (!downloadUrl) {
        downloadUrl = await generateSignedR2Url(c.env, asset.r2_key, ttl, requestOrigin(c));
      }
    }

    await emitWebhookEvent(c.env, {
      orgId,
      appId,
      event: "release:draft_created",
      eventId: `release:draft_created:${releaseId}`,
      body: {
        release_id: releaseId,
        app_id: appId,
        app_slug: row.app_slug,
        build_id: row.build_id,
        channel_id: row.channel_id,
        channel: row.channel,
        product_type: row.product_type,
        release_type: row.release_type,
        version_name: row.version_name,
        version_code: row.version_code,
        artifact: asset
          ? {
              asset_id: asset.id,
              filetype: asset.filetype,
              size_bytes: asset.size_bytes,
              download_url: downloadUrl,
              download_url_expires_at: downloadUrl ? Date.now() + ttl * 1000 : null,
              download_api: `/api/apps/${appId}/builds/${row.build_id}/assets/${asset.id}/download?presign=1`,
            }
          : null,
      },
    });
  } catch (err) {
    console.error(
      `[release:draft_created] emit failed for release ${releaseId}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Draft-only creation for the agent manifest path. The server enforces draft:
 * an explicit status other than 'draft' is rejected outright (activation has
 * exactly one path — the publish endpoint, behind explicit authorization).
 */
export async function handleCreateReleaseDraft(c: AdminContext) {
  const appId = c.req.param("appId") ?? "";
  const body = (await c.req.json()) as ReleaseInput;
  if (body.status !== undefined && body.status !== "draft") {
    return c.json(
      { error: "this endpoint creates drafts only; use the publish action (with explicit authorization) to activate" },
      400,
    );
  }
  try {
    const draftBody: ReleaseInput = { ...body, status: "draft" };
    const id = await createRelease(c.env.DB, appId, draftBody, currentActor(c));
    c.executionCtx?.waitUntil(emitReleaseDraftCreated(c, appId, id));
    const changelog = inputChangelog(draftBody) ?? null;
    return c.json(
      {
        id,
        app_id: appId,
        status: "draft",
        activated_at: null,
        revision: 0,
        ...draftBody,
        changelog,
        release_notes: parseReleaseNotes(changelog),
      },
      201,
    );
  } catch (e) {
    if (e instanceof ReleaseVersionAlreadyExistsError) {
      return releaseVersionConflictResponse(c, e);
    }
    return c.json({ error: (e as Error).message }, 400);
  }
}

export async function handleCreateRelease(c: AdminContext) {
  const appId = c.req.param("appId") ?? "";
  const body = (await c.req.json()) as ReleaseInput;
  try {
    // Agents (deploy tokens and agent-principal sessions) must not create an
    // already-active release here — that would skip the publish choke point and,
    // on gated apps, the human-approval gate (task #239). They create a draft and
    // publish it; on gated apps that publish is held for a human to approve.
    if (!isHumanCaller(c) && releaseStatus(body.status) === "active") {
      return c.json(
        {
          error: "agent_cannot_create_active_release",
          code: "AGENT_ACTIVE_RELEASE_FORBIDDEN",
          next_action:
            "Agents can only create draft releases. Create a draft, then publish it; " +
            "on apps that require human approval the publish is held for a human to approve.",
        },
        403,
      );
    }
    const id = await createRelease(c.env.DB, appId, body, currentActor(c));
    const status = releaseStatus(body.status);
    if (status === "active") c.executionCtx?.waitUntil(enqueueReleasePrewarm(c.env, id));
    // release:new fires only when the release is actually live; drafts get
    // their own QA-trigger event.
    const orgId = status === "active" ? await appOwningOrgId(c.env.DB, appId) : null;
    if (orgId) {
      c.executionCtx?.waitUntil(
        emitReleaseNew(c.env, orgId, appId, {
          release_id: id,
          app_id: appId,
          build_id: body.build_id,
          channel_id: body.channel_id,
        }),
      );
    } else if (status === "draft") {
      c.executionCtx?.waitUntil(emitReleaseDraftCreated(c, appId, id));
    }
    const changelog = inputChangelog(body) ?? null;
    return c.json({
      id,
      app_id: appId,
      status,
      activated_at: status === "active" ? Date.now() : null,
      revision: 0,
      ...body,
      changelog,
      release_notes: parseReleaseNotes(changelog),
    }, 201);
  } catch (e) {
    if (e instanceof ReleaseVersionAlreadyExistsError) {
      return releaseVersionConflictResponse(c, e);
    }
    return c.json({ error: (e as Error).message }, 400);
  }
}

/**
 * A release that was live only for device groups (a test build) becomes a real
 * release when it is widened to everyone: that is when it is announced. Its
 * device-group activation emitted `release:published` with audience
 * "device_group", which channel notices skip.
 */
async function emitPublishedOnWidening(
  c: AdminContext,
  appId: string,
  before: ReleaseRow,
  scopesBefore: ReleaseScopeInput[],
  after: ReleaseRow,
) {
  if (before.status !== "active" || after.status !== "active") return;
  const wasGroupOnly = scopesBefore.length > 0 && scopesBefore.every((s) => s.scope_type === "device_group");
  if (!wasGroupOnly) return;
  const scopesAfter = await releaseScopesForMutation(c.env.DB, after.id);
  if (scopesAfter.every((s) => s.scope_type === "device_group")) return;
  const orgId = await appOwningOrgId(c.env.DB, appId);
  if (!orgId) return;
  const displaced = isFullCoverage(scopesAfter, after.rollout_cohort_count)
    ? await c.env.DB.prepare(
      `SELECT b.version_code, b.version_name FROM releases r JOIN builds b ON b.id = r.build_id
       WHERE r.app_id = ?1 AND r.superseded_by_release_id = ?2 ORDER BY r.activated_at DESC LIMIT 1`,
    ).bind(appId, after.id).first<{ version_code: number | null; version_name: string | null }>()
    : null;
  c.executionCtx?.waitUntil(emitReleasePublished(c.env, orgId, appId, {
    release_id: after.id,
    app_id: appId,
    build_id: after.build_id,
    channel_id: after.channel_id,
    product_type: after.product_type,
    release_type: after.release_type,
    rollout_cohort_count: after.rollout_cohort_count ?? null,
    revision: after.revision,
    displacedVersion: displaced ? { code: displaced.version_code, name: displaced.version_name } : null,
  }));
}

export async function handleUpdateRelease(c: AdminContext) {
  const appId = c.req.param("appId") ?? "";
  const releaseId = c.req.param("releaseId") ?? "";
  const body = (await c.req.json().catch(() => ({}))) as ReleaseUpdateInput;
  const existing = await getReleaseForApp(c.env.DB, appId, releaseId);
  if (!existing) return c.json({ error: "not found" }, 404);
  try {
    const scopesBefore = await releaseScopesForMutation(c.env.DB, releaseId);
    const release = await updateReleaseFields(c.env.DB, appId, existing, body, currentActor(c));
    await emitPublishedOnWidening(c, appId, existing, scopesBefore, release);
    return c.json(withReleaseNotes(release));
  } catch (e) {
    if (e instanceof ReleaseRevisionConflictError) {
      return releaseRevisionConflictResponse(c, e.expectedRevision, e.currentRevision);
    }
    return c.json({ error: (e as Error).message }, 400);
  }
}

// ---- External-target publish gate (task #160, Computer CLI migration) ------

function canonicalizeRequiredTargets(raw: unknown): { set: string[] } | { error: string } {
  if (!Array.isArray(raw) || raw.some((t) => typeof t !== "string")) {
    return { error: "required_external_targets must be an array of target strings" };
  }
  const seen = new Set<string>();
  for (const t of raw as string[]) {
    const norm = t.trim();
    if (!/^[a-z0-9]+-[a-z0-9_]+$/.test(norm)) {
      return { error: `unknown target format: ${t} (expected e.g. darwin-arm64)` };
    }
    if (seen.has(norm)) return { error: `duplicate target: ${norm}` };
    seen.add(norm);
  }
  return { set: [...seen].sort() };
}

function targetSetDiff(required: string[], declared: string[]): { missing: string[]; unexpected: string[] } {
  const dec = new Set(declared);
  const req = new Set(required);
  return {
    missing: required.filter((t) => !dec.has(t)),
    unexpected: declared.filter((t) => !req.has(t)),
  };
}

/**
 * Build a read-only external-target plan. The caller must commit a new freeze
 * only inside the same D1 batch as the release revision/scope transition.
 */
async function prepareExternalTargetGate(
  c: AdminContext,
  release: { build_id: string },
  requiredRaw: unknown,
): Promise<{ plan: ExternalTargetGatePlan | null } | { response: Response }> {
  const build = await c.env.DB.prepare(
    `SELECT id, source, artifact_mode, product_type, freeze_token, required_targets_json FROM builds WHERE id = ?1`,
  )
    .bind(release.build_id)
    .first<{ id: string; source: string; artifact_mode: string; product_type: string; freeze_token: string | null; required_targets_json: string | null }>();
  if (!build) return { response: c.json({ error: "release build not found" }, 409) };

  // Placement is read from artifact_mode, which states it directly. It used to be inferred
  // from `source = 'external'` - a creation-path label that only coincidentally implied
  // placement, and would have missed a future writer storing bytes externally under a
  // different source value.
  if (build.artifact_mode !== "external") {
    if (requiredRaw !== undefined) {
      return { response: c.json({ error: "required_external_targets only applies to external builds" }, 400) };
    }
    return { plan: null };
  }

  let callerSet: string[] | undefined;
  if (requiredRaw !== undefined) {
    const canon = canonicalizeRequiredTargets(requiredRaw);
    if ("error" in canon) return { response: c.json({ error: canon.error }, 400) };
    callerSet = canon.set;
  }
  if (build.product_type === "cli-binary" && !callerSet && !build.freeze_token) {
    return {
      response: c.json(
        { error: "required_external_targets is required when publishing a cli-binary external build" },
        400,
      ),
    };
  }

  const { results } = await c.env.DB.prepare(
    `SELECT target FROM external_build_targets WHERE build_id = ?1 ORDER BY target`,
  )
    .bind(build.id)
    .all<{ target: string }>();
  const declared = (results || []).map((row) => row.target);

  let required: string[];
  if (build.freeze_token) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(build.required_targets_json ?? "null");
    } catch {
      parsed = null;
    }
    const canonical = canonicalizeRequiredTargets(parsed);
    if ("error" in canonical) {
      return {
        response: c.json({
          error: "frozen external target contract is invalid",
          code: "EXTERNAL_TARGETS_CONTRACT_MISMATCH",
        }, 409),
      };
    }
    required = canonical.set;
    if (callerSet && (callerSet.length !== required.length || callerSet.some((target, index) => target !== required[index]))) {
      return {
        response: c.json(
          { error: "required_external_targets differs from the frozen contract", code: "EXTERNAL_TARGETS_CONTRACT_MISMATCH", frozen: required },
          400,
        ),
      };
    }
  } else {
    required = callerSet ?? declared;
  }

  const diff = targetSetDiff(required, declared);
  if (diff.missing.length > 0 || diff.unexpected.length > 0) {
    return {
      response: c.json(
        {
          error: build.freeze_token
            ? "declared targets no longer match the frozen contract"
            : "external target set does not match the required set",
          code: "EXTERNAL_TARGETS_MISMATCH",
          missing: diff.missing,
          unexpected: diff.unexpected,
        },
        build.freeze_token ? 409 : 400,
      ),
    };
  }

  // An external build claims bytes hosted elsewhere; a publish over ZERO targets
  // would activate a release that no device can download and - more importantly -
  // violates the placement invariant 0073's backfill census asserts
  // (artifact_mode = 'external' <-> has external_build_targets and no R2 assets).
  // The generic POST /builds endpoint accepts artifact_mode: 'external' without
  // creating any target row, so an empty set is a real reachable state (it
  // produced the census over-applied failure on 2026-09-28). `[]` also slips past
  // the cli-binary requirement above because it is defined-but-empty. Reject at
  // this choke point so every publish path (direct, approval, retry) is covered.
  if (required.length === 0) {
    return {
      response: c.json(
        {
          error: "an external build cannot be published with zero declared targets",
          code: "EXTERNAL_TARGETS_EMPTY",
        },
        409,
      ),
    };
  }

  const nextFreezeToken = build.freeze_token ?? crypto.randomUUID();
  return {
    plan: {
      buildId: build.id,
      expectedFreezeToken: build.freeze_token,
      expectedRequiredTargetsJson: build.required_targets_json,
      nextFreezeToken,
      nextRequiredTargetsJson: build.freeze_token
        ? build.required_targets_json ?? "[]"
        : JSON.stringify(required),
      requiredTargets: required,
      freezesBuild: build.freeze_token === null,
    },
  };
}

function externalTargetFreezeStatement(
  db: D1Database,
  plan: ExternalTargetGatePlan,
  auditId: string,
  now: number,
): D1PreparedStatement {
  return db.prepare(
    `UPDATE builds
     SET freeze_token = ?1, targets_frozen_at = ?2, required_targets_json = ?3
     WHERE id = ?4 AND freeze_token IS NULL
       AND required_targets_json IS NULL AND targets_frozen_at IS NULL
       AND EXISTS (SELECT 1 FROM audit_logs WHERE id = ?5)`,
  ).bind(
    plan.nextFreezeToken,
    now,
    plan.nextRequiredTargetsJson,
    plan.buildId,
    auditId,
  );
}

// ---- Release human-approval gate (task #239) ----
//
// When apps.release_requires_human_approval is on, an agent-initiated publish
// (app deploy token, no human admin session) is held as a durable pending
// request instead of executing. A human (app admin / org admin) approves or
// rejects it from the admin console; approving re-runs the exact publish logic
// (executeReleasePublish) under the approver's identity and the preconditions
// the agent originally sent.

async function appRequiresHumanApproval(db: D1Database, appId: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT release_requires_human_approval FROM apps WHERE id = ?1")
    .bind(appId)
    .first<{ release_requires_human_approval: number }>();
  return row?.release_requires_human_approval === 1;
}

// A "human" caller is a Raft account whose principal is a human. Both an app
// deploy token (agent) and an agent-principal Raft session are NOT human
// (task #239): the approval gate, and the approve/reject decisions, must be
// exercised by a human. Checking only for a deploy token would let an
// agent-principal session (which authenticates as an account) slip through.
function isHumanCaller(c: AdminContext): boolean {
  if (currentDeployToken(c) !== null) return false;
  const account = currentAccount(c);
  return account !== null && account.principal_type === "human";
}

type PendingApprovalRequest = { id: string; created: boolean } | { conflict: "different_conditions" };

// Canonical forms for the pending-request idempotency key (task #239 review):
// a re-request only reuses an existing pending request when the publish INTENT
// is byte-for-byte the same (revision, scope set, target set). Order-insensitive
// so [a,b] == [b,a]; any difference is a conflict, never a silent overwrite.
function canonicalScopes(scopes: ReleaseScopeInput[]): string {
  return JSON.stringify(
    [...scopes]
      .map((s) => ({ scope_type: s.scope_type, scope_value: s.scope_value }))
      .sort((a, b) => {
        const ka = `${a.scope_type}\u0000${a.scope_value}`;
        const kb = `${b.scope_type}\u0000${b.scope_value}`;
        return ka < kb ? -1 : ka > kb ? 1 : 0;
      }),
  );
}

function normalizeDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(normalizeDeep).sort((a, b) => {
      const sa = JSON.stringify(a);
      const sb = JSON.stringify(b);
      return sa < sb ? -1 : sa > sb ? 1 : 0;
    });
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) out[key] = normalizeDeep(obj[key]);
    return out;
  }
  return value;
}

function canonicalTargets(raw: unknown): string {
  if (raw === undefined || raw === null) return "null";
  const canon = canonicalizeRequiredTargets(raw);
  if (!("error" in canon)) return JSON.stringify(canon.set);
  // Malformed shape: fall back to a deep-normalized JSON so identical-malformed
  // still compares equal and different-malformed compares different.
  return JSON.stringify(normalizeDeep(raw));
}

function sameApprovalIntent(
  existing: { expected_revision: number; expected_scopes: string; required_external_targets: string | null },
  incoming: { expectedRevision: number; expectedScopes: ReleaseScopeInput[]; requiredExternalTargets: unknown },
): boolean {
  if (existing.expected_revision !== incoming.expectedRevision) return false;
  let storedScopes: ReleaseScopeInput[] = [];
  try {
    storedScopes = JSON.parse(existing.expected_scopes) as ReleaseScopeInput[];
  } catch {
    return false;
  }
  if (canonicalScopes(storedScopes) !== canonicalScopes(incoming.expectedScopes)) return false;
  const storedTargets = existing.required_external_targets
    ? (JSON.parse(existing.required_external_targets) as unknown)
    : null;
  return canonicalTargets(storedTargets) === canonicalTargets(incoming.requiredExternalTargets);
}

async function createOrGetPendingApprovalRequest(
  c: AdminContext,
  args: {
    appId: string;
    releaseId: string;
    expectedRevision: number;
    expectedScopes: ReleaseScopeInput[];
    requiredExternalTargets: unknown;
  },
): Promise<PendingApprovalRequest> {
  const { appId, releaseId, expectedRevision, expectedScopes, requiredExternalTargets } = args;
  const token = currentDeployToken(c);
  const id = crypto.randomUUID();
  const now = Date.now();
  try {
    await c.env.DB.prepare(
      `INSERT INTO release_approval_requests
         (id, app_id, release_id, requested_by_actor, requested_by_token_id,
          expected_revision, expected_scopes, required_external_targets, status, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'pending', ?9)`,
    )
      .bind(
        id,
        appId,
        releaseId,
        currentActor(c),
        token?.id ?? null,
        expectedRevision,
        JSON.stringify(expectedScopes),
        requiredExternalTargets === undefined ? null : JSON.stringify(requiredExternalTargets),
        now,
      )
      .run();
    return { id, created: true };
  } catch {
    // A pending request for this release already exists (unique partial index).
    // Reuse it only when the publish intent is identical; a different intent is a
    // conflict so the approver never approves conditions the agent no longer wants
    // (task #239 review).
    const existing = await c.env.DB.prepare(
      `SELECT id, expected_revision, expected_scopes, required_external_targets
       FROM release_approval_requests WHERE release_id = ?1 AND status = 'pending'`,
    )
      .bind(releaseId)
      .first<{ id: string; expected_revision: number; expected_scopes: string; required_external_targets: string | null }>();
    if (!existing) throw new Error("failed to create or find pending release approval request");
    if (sameApprovalIntent(existing, { expectedRevision, expectedScopes, requiredExternalTargets })) {
      return { id: existing.id, created: false };
    }
    return { conflict: "different_conditions" };
  }
}

type ApprovalRequestRow = {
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
  // joined release/build context for the approval queue
  release_status: string | null;
  version_name: string | null;
  version_code: number | null;
  changelog: string | null;
  build_id: string | null;
  channel_slug: string | null;
};

function approvalRequestSelect(appIdParam: string) {
  return {
    sql: `SELECT r.id, r.app_id, r.release_id, r.requested_by_actor, r.requested_by_token_id,
            r.expected_revision, r.expected_scopes, r.required_external_targets,
            r.status, r.decided_by, r.decided_at, r.decision_note, r.created_at,
            rel.status AS release_status,
            b.version_name, b.version_code, b.changelog, rel.build_id,
            ch.slug AS channel_slug
     FROM release_approval_requests r
     LEFT JOIN releases rel ON rel.id = r.release_id
     LEFT JOIN builds b ON b.id = rel.build_id
     LEFT JOIN channels ch ON ch.id = rel.channel_id
     WHERE r.app_id = ${appIdParam}`,
  };
}

export async function handleListReleaseApprovals(c: AdminContext) {
  const appId = c.req.param("appId") ?? "";
  const status = c.req.query("status") ?? "pending";
  const sel = approvalRequestSelect("?1");
  let sql = sel.sql;
  const binds: (string)[] = [appId];
  if (status !== "all") {
    sql += " AND r.status = ?2";
    binds.push(status);
  }
  sql += " ORDER BY r.created_at DESC";
  const { results } = await c.env.DB.prepare(sql).bind(...binds).all<ApprovalRequestRow>();

  // Artifact identity for the approval surface (task #239 review item 5): the
  // approver must be able to confirm exactly what will be published, so each
  // request carries its build's assets (kind/platform/arch/variant/filetype,
  // hash, size, signature).
  const { results: assetRows } = await c.env.DB.prepare(
    `SELECT r.id AS release_id, ba.platform, ba.arch, ba.variant, ba.filetype,
            ba.file_hash, ba.size_bytes, ba.artifact_kind
     FROM build_assets ba
     JOIN releases r ON r.build_id = ba.build_id
     WHERE r.app_id = ?1
     ORDER BY ba.created_at ASC`,
  )
    .bind(appId)
    .all<{
      release_id: string;
      platform: string;
      arch: string | null;
      variant: string | null;
      filetype: string;
      file_hash: string;
      size_bytes: number;
      artifact_kind: string;
    }>();
  const assetsByRelease = new Map<string, typeof assetRows>();
  for (const row of assetRows) {
    const list = assetsByRelease.get(row.release_id) ?? [];
    list.push(row);
    assetsByRelease.set(row.release_id, list);
  }
  const approvals = results.map((r: ApprovalRequestRow) => ({ ...r, assets: assetsByRelease.get(r.release_id) ?? [] }));
  return c.json({ app_id: appId, status, approvals });
}

function humanOnlyApprovalError(c: AdminContext) {
  return c.json(
    {
      error: "human_approval_required",
      code: "HUMAN_APPROVAL_REQUIRED",
      next_action:
        "Only a human (app admin or org admin) can approve or reject a release. " +
        "Agent deploy tokens and agent-principal sessions cannot decide approvals.",
    },
    403,
  );
}

async function loadPendingApprovalRequest(c: AdminContext, appId: string, requestId: string) {
  const sel = approvalRequestSelect("?1");
  const row = await c.env.DB.prepare(`${sel.sql} AND r.id = ?2`)
    .bind(appId, requestId)
    .first<ApprovalRequestRow>();
  return row;
}

export async function handleApproveReleaseApproval(c: AdminContext) {
  const appId = c.req.param("appId") ?? "";
  const requestId = c.req.param("requestId") ?? "";
  if (!isHumanCaller(c)) return humanOnlyApprovalError(c);

  const request = await loadPendingApprovalRequest(c, appId, requestId);
  if (!request) return c.json({ error: "not found" }, 404);
  if (request.status !== "pending") {
    return c.json({ error: `approval request already ${request.status}`, code: "ALREADY_DECIDED" }, 409);
  }
  const release = await getReleaseForApp(c.env.DB, appId, request.release_id);
  if (!release) return c.json({ error: "release not found" }, 404);
  if (release.status !== "draft") {
    return c.json({ error: `cannot approve a ${release.status} release`, code: "RELEASE_NOT_DRAFT" }, 409);
  }

  let expectedScopes: ReleaseScopeInput[];
  try {
    expectedScopes = JSON.parse(request.expected_scopes) as ReleaseScopeInput[];
  } catch {
    return c.json({ error: "stored approval request has invalid scopes" }, 500);
  }
  const requiredExternalTargets = request.required_external_targets
    ? (JSON.parse(request.required_external_targets) as unknown)
    : undefined;

  const targetGateResult = await prepareExternalTargetGate(c, release, requiredExternalTargets);
  if ("response" in targetGateResult) return targetGateResult.response;

  // Re-execute the exact publish logic as the approving human, under the
  // preconditions the agent originally requested. The approval decision
  // (pending -> approved) is committed in the SAME D1 batch as the publish
  // mutation, gated by the same conditional audit receipt: either the request is
  // still pending and both the decision and the publish apply, or a precondition
  // fails and the whole batch is a no-op. No cross-transaction compensation, so
  // no approved-but-draft / active-but-unapproved intermediate state is possible
  // even across a crash (task #239 review, item 4).
  return executeReleasePublish(c, {
    existing: release,
    appId,
    releaseId: request.release_id,
    expectedRevision: request.expected_revision,
    expectedScopes,
    externalTargetGate: targetGateResult.plan,
    approvalClaim: { requestId, decidedBy: currentActor(c), decidedAt: Date.now() },
  });
}

export async function handleRejectReleaseApproval(c: AdminContext) {
  const appId = c.req.param("appId") ?? "";
  const requestId = c.req.param("requestId") ?? "";
  if (!isHumanCaller(c)) return humanOnlyApprovalError(c);

  const request = await loadPendingApprovalRequest(c, appId, requestId);
  if (!request) return c.json({ error: "not found" }, 404);
  if (request.status !== "pending") {
    return c.json({ error: `approval request already ${request.status}`, code: "ALREADY_DECIDED" }, 409);
  }
  const body = (await c.req.json().catch(() => ({}))) as { note?: string };
  const now = Date.now();
  const decided = await c.env.DB.prepare(
    `UPDATE release_approval_requests
     SET status = 'rejected', decided_by = ?1, decided_at = ?2, decision_note = ?3
     WHERE id = ?4 AND status = 'pending'`,
  )
    .bind(currentActor(c), now, body.note ?? null, requestId)
    .run();
  if (Number(decided.meta.changes ?? 0) !== 1) {
    return c.json({ error: "approval request changed before it could be recorded", code: "ALREADY_DECIDED" }, 409);
  }
  const updated = await loadPendingApprovalRequest(c, appId, requestId);
  return c.json({ ok: true, approval: updated });
}

export async function handlePublishRelease(c: AdminContext) {
  const appId = c.req.param("appId") ?? "";
  const releaseId = c.req.param("releaseId") ?? "";
  const existing = await getReleaseForApp(c.env.DB, appId, releaseId);
  if (!existing) return c.json({ error: "not found" }, 404);
  const publishBody = (await c.req.json().catch(() => ({}))) as {
    required_external_targets?: unknown;
    expected_scope?: unknown;
    expected_scopes?: unknown;
    expected_revision?: unknown;
  };
  let expectedRevision: number;
  try {
    expectedRevision = expectedReleaseRevision(publishBody.expected_revision, existing.revision);
  } catch (error) {
    return c.json({ error: (error as Error).message }, 400);
  }
  if (expectedRevision !== existing.revision) {
    return releaseRevisionConflictResponse(c, expectedRevision, existing.revision);
  }

  const hasExpectedScope = Object.prototype.hasOwnProperty.call(publishBody, "expected_scope");
  const hasExpectedScopes = Object.prototype.hasOwnProperty.call(publishBody, "expected_scopes");
  if (hasExpectedScope && hasExpectedScopes) {
    return c.json({
      error: "provide expected_scope or expected_scopes, not both",
      code: "RELEASE_SCOPE_PRECONDITION_FAILED",
    }, 409);
  }

  let expectedScopes: ReleaseScopeInput[];
  if (hasExpectedScopes) {
    const parsed = parseExpectedPublishScopes(publishBody.expected_scopes);
    if (!parsed) {
      return c.json({
        error: "expected_scopes must be a valid non-empty exact release scope set",
        code: "RELEASE_SCOPE_PRECONDITION_FAILED",
      }, 409);
    }
    expectedScopes = parsed;
  } else if (hasExpectedScope) {
    const parsed = parseExpectedPublishScope(publishBody.expected_scope);
    if (!parsed) {
      return c.json({
        error: "expected_scope must contain a supported non-empty scope_type and scope_value",
        code: "RELEASE_SCOPE_PRECONDITION_FAILED",
      }, 409);
    }
    expectedScopes = [parsed];
  } else {
    expectedScopes = [{ scope_type: "full", scope_value: "all" }];
  }

  const { results: releaseScopes } = await c.env.DB.prepare(
    "SELECT scope_type, scope_value FROM release_scopes WHERE release_id = ?1 ORDER BY created_at, id",
  ).bind(releaseId).all<ReleaseScopeInput>();
  if (!matchesPublishScopeExpectation(releaseScopes, expectedScopes)) {
    return c.json({
      error: hasExpectedScope || hasExpectedScopes
        ? "release scope set does not exactly match the publish precondition"
        : "publish without a scope precondition requires exactly one full:all scope",
      code: "RELEASE_SCOPE_PRECONDITION_FAILED",
    }, 409);
  }
  if (existing.status !== "draft" && existing.status !== "active") {
    return c.json({ error: `cannot publish ${existing.status} release` }, 409);
  }

  // Validate + plan the external-target contract BEFORE any approval hold,
  // running the same read-only check the direct publish runs (task #239 review):
  // an invalid intent returns the original 400/409 with zero pending rows, and a
  // valid intent persists only the canonical target set. prepareExternalTargetGate
  // is read-only (SELECTs only); the freeze write still happens inside
  // executeReleasePublish when the publish actually runs, so nothing freezes early.
  const targetGateResult = await prepareExternalTargetGate(
    c,
    existing,
    publishBody.required_external_targets,
  );
  if ("response" in targetGateResult) return targetGateResult.response;
  const externalTargetGate = targetGateResult.plan;

  // Per-app "must be approved by a human" gate (task #239). When the app has it
  // on and the caller is an agent (app deploy token, no human admin session), a
  // draft publish is NOT executed: a durable pending approval request is
  // recorded and the agent gets 202 pending_approval. Human-initiated publishes
  // (admin session) and publishes of already-active releases are unaffected.
  if (existing.status === "draft") {
    const requiresApproval = await appRequiresHumanApproval(c.env.DB, appId);
    const isAgent = !isHumanCaller(c);
    if (requiresApproval && isAgent) {
      const request = await createOrGetPendingApprovalRequest(c, {
        appId,
        releaseId,
        expectedRevision,
        expectedScopes,
        // persist the canonical target set the gate produced, not the raw body value
        requiredExternalTargets: externalTargetGate ? externalTargetGate.requiredTargets : undefined,
      });
      if ("conflict" in request) {
        return c.json(
          {
            error:
              "A pending approval request for this release already exists with different conditions. " +
              "Wait for it to be decided, or have an admin reject it before re-requesting.",
            code: "PENDING_WITH_DIFFERENT_CONDITIONS",
            release_id: releaseId,
          },
          409,
        );
      }
      return c.json(
        {
          status: "pending_approval",
          approval_request_id: request.id,
          release_id: releaseId,
          already_pending: !request.created,
          next_action:
            "This app requires a human to approve agent-initiated releases. " +
            "An app admin or org admin must approve it from the admin console.",
        },
        202,
      );
    }
  }

  if (existing.status === "active") {
    if (externalTargetGate?.freezesBuild) {
      const now = Date.now();
      const auditId = crypto.randomUUID();
      const batchResults = await c.env.DB.batch([
        conditionalReleaseAuditStatement(c.env.DB, {
          auditId,
          appId,
          action: "release.external_targets_freeze",
          actor: currentActor(c),
          payload: {
            release_id: releaseId,
            build_id: existing.build_id,
            expected_revision: expectedRevision,
            expected_scopes: expectedScopes,
          },
          now,
          release: existing,
          expectedRevision,
          expectedScopes,
          externalTargetGate,
        }),
        externalTargetFreezeStatement(c.env.DB, externalTargetGate, auditId, now),
      ]);
      if (Number(batchResults[0]?.meta?.changes ?? 0) !== 1 ||
          Number(batchResults[1]?.meta?.changes ?? 0) !== 1) {
        const currentRevision = await currentReleaseRevision(c.env.DB, appId, releaseId);
        if (currentRevision !== expectedRevision) {
          return releaseRevisionConflictResponse(c, expectedRevision, currentRevision);
        }
        return c.json({
          error: "external target contract changed before freeze",
          code: "EXTERNAL_TARGETS_CONTRACT_MISMATCH",
        }, 409);
      }
    }
    const active = await getReleaseForApp(c.env.DB, appId, releaseId);
    return c.json(withReleaseNotes(active ?? existing));
  }

  return executeReleasePublish(c, {
    existing,
    appId,
    releaseId,
    expectedRevision,
    expectedScopes,
    externalTargetGate,
  });
}

// Executes the publish (conditional audit + optional external-target freeze +
// supersede + activation, then webhook/delta side effects) and returns the
// response. Shared by the direct publish path (handlePublishRelease) and the
// human-approval path (handleApproveReleaseApproval) so an approved agent
// request re-runs the exact same, already-reviewed publish logic under the
// approving human's identity and the preconditions the agent originally sent.
async function executeReleasePublish(
  c: AdminContext,
  args: {
    existing: ReleaseRow;
    appId: string;
    releaseId: string;
    expectedRevision: number;
    expectedScopes: ReleaseScopeInput[];
    externalTargetGate: ExternalTargetGatePlan | null;
    // Approval-driven publish (task #239): when set, the approval decision
    // (pending -> approved) is committed in the SAME D1 batch as the publish
    // mutation, gated by the same conditional audit receipt. No cross-
    // transaction compensation.
    approvalClaim?: { requestId: string; decidedBy: string; decidedAt: number } | null;
  },
): Promise<Response> {
  const { existing, appId, releaseId, expectedRevision, expectedScopes, externalTargetGate, approvalClaim } = args;
  const now = Date.now();
  const auditId = crypto.randomUUID();
  const auditPayload = {
    release_id: releaseId,
    build_id: existing.build_id,
    expected_revision: expectedRevision,
    expected_scopes: expectedScopes,
    required_external_targets: externalTargetGate?.requiredTargets,
    ...(approvalClaim ? { approval_request_id: approvalClaim.requestId } : {}),
  };

  // D1 batch is transactional. Every side effect is gated by the conditional
  // audit insert, whose SELECT re-checks draft state, exact stored scopes, and
  // the external target/freeze precondition. A stale preflight read therefore
  // becomes a clean 409 with zero freeze, audit, fallback, or activation. For an
  // approval-driven publish the audit receipt is additionally conditional on the
  // approval request still being pending, and the pending -> approved decision is
  // a statement in this same batch — so the decision and the publish effect commit
  // atomically (no intermediate approved-but-draft / active-but-unapproved state).
  const statements: D1PreparedStatement[] = [
    conditionalReleaseAuditStatement(c.env.DB, {
      auditId,
      appId,
      action: "release.publish",
      actor: currentActor(c),
      payload: auditPayload,
      now,
      release: existing,
      expectedRevision,
      expectedScopes,
      externalTargetGate,
      approvalClaim: approvalClaim ? { requestId: approvalClaim.requestId } : null,
    }),
  ];
  let approvalResultIndex: number | null = null;
  if (approvalClaim) {
    approvalResultIndex = statements.length;
    // Gated on the same audit receipt as activation: the decision only lands if
    // the publish preconditions held (audit row inserted). Otherwise this is a
    // no-op and the request stays pending — never approved-but-draft.
    statements.push(
      c.env.DB
        .prepare(
          `UPDATE release_approval_requests
           SET status = 'approved', decided_by = ?1, decided_at = ?2
           WHERE id = ?3 AND status = 'pending'
             AND EXISTS (SELECT 1 FROM audit_logs WHERE id = ?4)`,
        )
        .bind(approvalClaim.decidedBy, approvalClaim.decidedAt, approvalClaim.requestId, auditId),
    );
  }
  let freezeResultIndex: number | null = null;
  if (externalTargetGate?.freezesBuild) {
    freezeResultIndex = statements.length;
    statements.push(externalTargetFreezeStatement(c.env.DB, externalTargetGate, auditId, now));
  }
  statements.push(
    c.env.DB
      .prepare(
        `UPDATE releases
         SET status = 'superseded', superseded_by_release_id = ?1,
             revision = revision + 1, updated_at = ?2
         WHERE app_id = ?3 AND channel_id = ?4 AND product_type IN (?5, ?8)
           AND release_type = ?6 AND status = 'active' AND id <> ?1
           AND EXISTS (
             SELECT 1 FROM releases next
             WHERE next.id = ?1 AND next.app_id = ?3 AND next.status = 'draft'
               AND (next.rollout_cohort_count IS NULL OR next.rollout_cohort_count >= 100)
               AND EXISTS (
                 SELECT 1 FROM release_scopes s
                 WHERE s.release_id = next.id AND s.scope_type = 'full' AND s.scope_value = 'all'
               )
               AND EXISTS (SELECT 1 FROM audit_logs a WHERE a.id = ?7)
           )`,
      )
      .bind(
        releaseId,
        now,
        appId,
        existing.channel_id,
        existing.product_type,
        existing.release_type,
        auditId,
        siblingProductType(existing.product_type),
      ),
  );
  // Read the displaced version BEFORE the batch. The supersede statement above
  // repoints the predecessor at this release, and a later cancel clears that
  // pointer again, so querying after commit could miss it entirely.
  // Mirrors the supersede statement's own condition, so the field describes
  // exactly what that statement is about to displace: the threshold is on THIS
  // release being full-scope, not on the predecessor's rollout.
  const coversWholeChannel = await c.env.DB.prepare(
    `SELECT 1 AS ok FROM releases next
      WHERE next.id = ?1 AND next.app_id = ?2
        AND (next.rollout_cohort_count IS NULL OR next.rollout_cohort_count >= 100)
        AND EXISTS (SELECT 1 FROM release_scopes s
                     WHERE s.release_id = next.id AND s.scope_type = 'full' AND s.scope_value = 'all')`,
  )
    .bind(releaseId, appId)
    .first<{ ok: number }>()
    .catch(() => null);
  const displaced = coversWholeChannel
    ? await c.env.DB.prepare(
      `SELECT pb.version_code, pb.version_name FROM releases prev
         JOIN builds pb ON pb.id = prev.build_id
        WHERE prev.app_id = ?1 AND prev.channel_id = ?2
          AND prev.release_type = ?4 AND prev.product_type IN (?5, ?6)
          AND prev.status = 'active' AND prev.id <> ?3
        ORDER BY prev.revision DESC LIMIT 1`,
    )
      .bind(appId, existing.channel_id, releaseId, existing.release_type,
        existing.product_type, siblingProductType(existing.product_type))
      .first<{ version_code: number | null; version_name: string | null }>()
      .catch(() => null)
    : null;

  const activationResultIndex = statements.length;
  statements.push(
    c.env.DB
      .prepare(
         `UPDATE releases
         SET status = 'active', activated_at = ?1,
             revision = revision + 1, updated_at = ?1
         WHERE id = ?2 AND app_id = ?3 AND status = 'draft' AND revision = ?4
           AND EXISTS (SELECT 1 FROM audit_logs WHERE id = ?5)`,
      )
      .bind(now, releaseId, appId, expectedRevision, auditId),
  );
  const batchResults = await c.env.DB.batch(statements);
  if (Number(batchResults[0]?.meta?.changes ?? 0) !== 1 ||
      Number(batchResults[activationResultIndex]?.meta?.changes ?? 0) !== 1 ||
      (approvalResultIndex !== null && Number(batchResults[approvalResultIndex]?.meta?.changes ?? 0) !== 1) ||
      (freezeResultIndex !== null && Number(batchResults[freezeResultIndex]?.meta?.changes ?? 0) !== 1)) {
    // Approval-driven conflict: if the request is no longer pending (a concurrent
    // reject / double-approve won the decision), report that specifically. The
    // batch was atomic, so nothing was published and the request keeps its
    // winner's decision.
    if (approvalClaim) {
      const req = await c.env.DB.prepare(
        "SELECT status FROM release_approval_requests WHERE id = ?1",
      )
        .bind(approvalClaim.requestId)
        .first<{ status: string }>();
      if (req && req.status !== "pending") {
        return c.json({ error: `approval request already ${req.status}`, code: "ALREADY_DECIDED" }, 409);
      }
    }
    const currentRevision = await currentReleaseRevision(c.env.DB, appId, releaseId);
    if (currentRevision !== expectedRevision) {
      return releaseRevisionConflictResponse(c, expectedRevision, currentRevision);
    }
    const currentScopes = await releaseScopesForMutation(c.env.DB, releaseId);
    if (!matchesPublishScopeExpectation(currentScopes, expectedScopes)) {
      return c.json({
        error: "release status or scope changed before publish",
        code: "RELEASE_SCOPE_PRECONDITION_FAILED",
      }, 409);
    }
    if (externalTargetGate) {
      return c.json({
        error: "external target contract changed before publish",
        code: "EXTERNAL_TARGETS_CONTRACT_MISMATCH",
      }, 409);
    }
    return releaseRevisionConflictResponse(c, expectedRevision, currentRevision);
  }

  // Copy the release's files to the CDN before its first download (lib/public_downloads.ts).
  c.executionCtx?.waitUntil(enqueueReleasePrewarm(c.env, releaseId));
  const orgId = await appOwningOrgId(c.env.DB, appId);
  if (orgId) {
    c.executionCtx?.waitUntil(
      emitReleaseNew(c.env, orgId, appId, {
        release_id: releaseId,
        app_id: appId,
        build_id: existing.build_id,
        channel_id: existing.channel_id,
      }),
    );
    // Publishing is what actually changes what clients receive, which is why it
    // gets its own event: `release:new` fires on creation and says nothing about
    // a release going live. Emitted only here, after the activating batch has
    // committed -- a draft that is merely created never reaches this point, and a
    // failed publish returns above, so no event escapes for a release that did
    // not activate.
    c.executionCtx?.waitUntil(
      emitReleasePublished(c.env, orgId, appId, {
        release_id: releaseId,
        app_id: appId,
        build_id: existing.build_id,
        channel_id: existing.channel_id,
        product_type: existing.product_type,
        release_type: existing.release_type,
        rollout_cohort_count: existing.rollout_cohort_count ?? null,
        revision: expectedRevision + 1,
        displacedVersion: displaced
          ? { code: displaced.version_code, name: displaced.version_name }
          : null,
      }),
    );
  }

  // Auto-generate Android delta/differential update patches for this new build
  // (task #246), gated by the per-app toggle. Runs in the background so it never
  // slows or fails the publish; the toggle is also the future paid-feature gate.
  // NOTE: waitUntil is cancelled ~seconds after the response, so for real (large)
  // APKs this won't finish — before enabling the toggle in production, move this
  // to a Cloudflare Queue (enqueue here, generate in the consumer). The manual
  // endpoint runs synchronously and is unaffected.
  const app = await c.env.DB.prepare(
    "SELECT platform, delta_updates_enabled FROM apps WHERE id = ?1",
  )
    .bind(appId)
    .first<{ platform: string; delta_updates_enabled: number }>();
  if (app?.delta_updates_enabled && app.platform === "android") {
    const actor = currentActor(c);
    const buildId = existing.build_id;
    const origin = requestOrigin(c);
    c.executionCtx?.waitUntil(
      generateDeltaPatchesForBuild(c.env, { appId, buildId, actor, origin }).then(
        (outcome) => {
          if (outcome.error) {
            console.error(`[delta] auto-generate failed for build ${buildId}: ${outcome.error}`);
          }
        },
        (e) => console.error(`[delta] auto-generate threw for build ${buildId}: ${String(e)}`),
      ),
    );
  }

  const published = await getReleaseForApp(c.env.DB, appId, releaseId);
  return c.json(published ? withReleaseNotes(published) : published);
}

export async function handleDeleteRelease(c: AdminContext) {
  const appId = c.req.param("appId") ?? "";
  const releaseId = c.req.param("releaseId") ?? "";
  const existing = await getReleaseForApp(c.env.DB, appId, releaseId);
  if (!existing) return c.json({ error: "not found" }, 404);
  let expectedRevision: number;
  try {
    expectedRevision = expectedReleaseRevision(
      c.req.query("expected_revision"),
      existing.revision,
    );
  } catch (error) {
    return c.json({ error: (error as Error).message }, 400);
  }
  if (expectedRevision !== existing.revision) {
    return releaseRevisionConflictResponse(c, expectedRevision, existing.revision);
  }
  if (existing.status === "cancelled") {
    return c.json({
      ok: true,
      id: releaseId,
      status: "cancelled",
      revision: existing.revision,
    });
  }
  if (existing.status === "superseded") {
    return c.json({ error: "cannot cancel superseded release" }, 409);
  }
  const now = Date.now();
  const auditId = crypto.randomUUID();
  const existingScopes = await releaseScopesForMutation(c.env.DB, releaseId);
  const rollbackCandidates = existing.status === "active"
    ? (await c.env.DB.prepare(
      `SELECT id, build_id, channel_id, product_type, release_type,
              rollout_cohort_count, revision
       FROM releases
       WHERE app_id = ?1 AND superseded_by_release_id = ?2 AND status = 'superseded'`,
    )
      .bind(appId, releaseId)
      .all<{
        id: string; build_id: string; channel_id: string | null; product_type: string;
        release_type: string; rollout_cohort_count: number | null; revision: number;
      }>()).results ?? []
    : [];
  // The restore clears superseded_by_release_id, so capture both sides before
  // the batch. The emitted arrow must run cancelled -> restored, not the reverse.
  const cancelledBuild = rollbackCandidates.length > 0
    ? await getBuildForApp(c.env.DB, appId, existing.build_id)
    : null;
  const statements: D1PreparedStatement[] = [
    conditionalReleaseAuditStatement(c.env.DB, {
      auditId,
      appId,
      action: "release.cancel",
      actor: currentActor(c),
      payload: {
        release_id: releaseId,
        previous_status: existing.status,
        expected_revision: expectedRevision,
      },
      now,
      release: existing,
      expectedRevision,
      expectedScopes: existingScopes,
    }),
    c.env.DB
      .prepare(
        `UPDATE releases
         SET status = 'cancelled', superseded_by_release_id = NULL,
             revision = revision + 1, updated_at = ?1
         WHERE id = ?2 AND app_id = ?3 AND revision = ?4 AND status = ?5
           AND EXISTS (SELECT 1 FROM audit_logs WHERE id = ?6)`,
      )
      .bind(now, releaseId, appId, expectedRevision, existing.status, auditId),
  ];
  if (existing.status === "active") {
    statements.push(
      c.env.DB.prepare(
        `UPDATE releases
         SET status = 'active', superseded_by_release_id = NULL,
             revision = revision + 1, updated_at = ?1
         WHERE app_id = ?2 AND superseded_by_release_id = ?3 AND status = 'superseded'
           AND EXISTS (SELECT 1 FROM audit_logs WHERE id = ?4)`,
      ).bind(now, appId, releaseId, auditId),
    );
  }
  const batchResults = await c.env.DB.batch(statements);
  if (Number(batchResults[0]?.meta?.changes ?? 0) !== 1 ||
      Number(batchResults[1]?.meta?.changes ?? 0) !== 1) {
    return releaseRevisionConflictResponse(
      c,
      expectedRevision,
      await currentReleaseRevision(c.env.DB, appId, releaseId),
    );
  }
  const orgId = await appOwningOrgId(c.env.DB, appId);
  if (orgId && existing.status === "active") {
    c.executionCtx?.waitUntil(
      emitWebhookEvent(c.env, {
        orgId,
        appId,
        event: "release:cancelled",
        // Cancelling bumps revision, and a release can be re-published and
        // cancelled again -- that second cancellation is a real event, so the
        // revision is part of the key. expectedRevision is the state this
        // transition moved FROM, which is what makes the pair unique.
        eventId: `release:cancelled:${releaseId}:${expectedRevision + 1}`,
        body: { release_id: releaseId, app_id: appId, build_id: existing.build_id },
      }),
    );
    if (Number(batchResults[2]?.meta?.changes ?? 0) === rollbackCandidates.length) {
      for (const restored of rollbackCandidates) {
        c.executionCtx?.waitUntil(emitReleaseRolledBack(c.env, orgId, appId, {
          release_id: restored.id,
          app_id: appId,
          build_id: restored.build_id,
          channel_id: restored.channel_id,
          product_type: restored.product_type,
          release_type: restored.release_type,
          rollout_cohort_count: restored.rollout_cohort_count,
          revision: restored.revision + 1,
          displacedVersion: cancelledBuild
            ? { code: cancelledBuild.version_code, name: cancelledBuild.version_name }
            : null,
        }));
      }
    }
    const hasActiveRelease = await c.env.DB.prepare(
      `SELECT 1 AS ok FROM releases
       WHERE app_id = ?1 AND channel_id = ?2 AND release_type = ?3
         AND product_type IN (?4, ?5) AND status = 'active' LIMIT 1`,
    )
      .bind(appId, existing.channel_id, existing.release_type,
        existing.product_type, siblingProductType(existing.product_type))
      .first<{ ok: number }>()
      // A read failure must not turn into a false "channel is empty" alert.
      .catch(() => ({ ok: 1 }));
    if (!hasActiveRelease) {
      c.executionCtx?.waitUntil(emitReleaseChannelEmptied(c.env, orgId, appId, {
        release_id: releaseId,
        app_id: appId,
        build_id: existing.build_id,
        channel_id: existing.channel_id,
        product_type: existing.product_type,
        release_type: existing.release_type,
        revision: expectedRevision + 1,
      }));
    }
  }
  return c.json({
    ok: true,
    id: releaseId,
    status: "cancelled",
    revision: expectedRevision + 1,
  });
}

export async function handleRollbackRelease(c: AdminContext) {
  const appId = c.req.param("appId") ?? "";
  const releaseId = c.req.param("releaseId") ?? "";
  const body = (await c.req.json().catch(() => ({}))) as Partial<ReleaseInput> & {
    expected_revision?: unknown;
  };
  const existing = await getReleaseForApp(c.env.DB, appId, releaseId);
  if (!existing) return c.json({ error: "not found" }, 404);
  let expectedRevision: number;
  try {
    expectedRevision = expectedReleaseRevision(body.expected_revision, existing.revision);
  } catch (error) {
    return c.json({ error: (error as Error).message }, 400);
  }
  if (expectedRevision !== existing.revision) {
    return releaseRevisionConflictResponse(c, expectedRevision, existing.revision);
  }
  if (existing.status === "draft") {
    return c.json({ error: "cannot restore a draft; publish the existing release instead" }, 409);
  }
  if (existing.status === "active") {
    return c.json({ error: "release is already active" }, 409);
  }

  const existingBuild = await getBuildForApp(c.env.DB, appId, existing.build_id);
  if (!existingBuild) {
    return c.json({ error: "release build not found" }, 409);
  }
  const currentVersionOwner = await findReleaseForVersionIdentity(
    c.env.DB,
    appId,
    existing.channel_id,
    existing.product_type,
    existing.release_type,
    existingBuild.version_code,
  );
  if (currentVersionOwner && currentVersionOwner.id !== existing.id) {
    return releaseVersionConflictResponse(
      c,
      new ReleaseVersionAlreadyExistsError(currentVersionOwner),
    );
  }

  const existingScopes = await releaseScopesForMutation(c.env.DB, releaseId);
  const requestedBuildId = body.build_id ?? c.req.query("build_id");
  if (requestedBuildId && requestedBuildId !== existing.build_id) {
    return c.json({
      error: "rollback reactivates one existing release; address the release for the requested build instead",
      code: "ROLLBACK_RELEASE_ID_REQUIRED",
      release_id: releaseId,
      build_id: existing.build_id,
    }, 409);
  }
  for (const [field, requested, stored] of [
    ["channel_id", body.channel_id, existing.channel_id],
    ["product_type", body.product_type, existing.product_type],
    ["release_type", body.release_type, existing.release_type],
  ] as const) {
    if (requested !== undefined && requested !== stored) {
      return c.json({ error: `rollback cannot change ${field} on an existing release` }, 400);
    }
  }

  try {
    const scopes = body.scopes !== undefined
      ? await validateScopes(c.env.DB, appId, body.scopes)
      : normalizeScopes(existingScopes);
    const rollout = body.rollout_cohort_count !== undefined
      ? body.rollout_cohort_count
      : existing.rollout_cohort_count;
    validateRolloutCohortCount(rollout);
    const changelog = inputChangelog(body);
    const now = Date.now();
    const restoresDraft = existing.status === "cancelled" && existing.activated_at === null;
    const nextStatus = restoresDraft ? "draft" : "active";
    const displaced = !restoresDraft && isFullCoverage(scopes, rollout)
      ? await c.env.DB.prepare(
        `SELECT pb.version_code, pb.version_name FROM releases prev
           JOIN builds pb ON pb.id = prev.build_id
          WHERE prev.app_id = ?1 AND prev.channel_id = ?2
            AND prev.release_type = ?4 AND prev.product_type IN (?5, ?6)
            AND prev.status = 'active' AND prev.id <> ?3
          ORDER BY prev.revision DESC LIMIT 1`,
      )
        .bind(appId, existing.channel_id, releaseId, existing.release_type,
          existing.product_type, siblingProductType(existing.product_type))
        .first<{ version_code: number | null; version_name: string | null }>()
        .catch(() => null)
      : null;
    const auditId = crypto.randomUUID();
    const statements: D1PreparedStatement[] = [
      conditionalReleaseAuditStatement(c.env.DB, {
        auditId,
        appId,
        action: "release.rollback",
        actor: currentActor(c),
        payload: {
          release_id: releaseId,
          build_id: existing.build_id,
          previous_status: existing.status,
          next_status: nextStatus,
          expected_revision: expectedRevision,
          scopes,
        },
        now,
        release: existing,
        expectedRevision,
        expectedScopes: existingScopes,
      }),
      c.env.DB.prepare(
        `UPDATE releases
         SET status = ?1, activated_at = ?2, is_full = ?3,
             rollout_cohort_count = ?4, availability_at = ?5,
             should_force_update = ?6, changelog = ?7, provenance_json = ?8,
             superseded_by_release_id = NULL, revision = revision + 1, updated_at = ?9
         WHERE id = ?10 AND app_id = ?11 AND revision = ?12 AND status = ?13
           AND EXISTS (SELECT 1 FROM audit_logs WHERE id = ?14)`,
      ).bind(
        nextStatus,
        restoresDraft ? null : now,
        isFullRelease(scopes),
        rollout,
        body.availability_at !== undefined ? body.availability_at : existing.availability_at,
        body.should_force_update !== undefined ? (body.should_force_update ? 1 : 0) : existing.should_force_update,
        changelog === undefined ? existing.changelog : changelog,
        jsonString(body.provenance_json ?? existing.provenance_json),
        now,
        releaseId,
        appId,
        expectedRevision,
        existing.status,
        auditId,
      ),
    ];

    if (!restoresDraft && isFullCoverage(scopes, rollout)) {
      statements.push(c.env.DB.prepare(
        `UPDATE releases
         SET status = 'superseded', superseded_by_release_id = ?1,
             revision = revision + 1, updated_at = ?2
         WHERE app_id = ?3 AND channel_id = ?4 AND product_type IN (?5, ?8)
           AND release_type = ?6 AND status = 'active' AND id <> ?1
           AND EXISTS (SELECT 1 FROM audit_logs WHERE id = ?7)`,
      ).bind(
        releaseId,
        now,
        appId,
        existing.channel_id,
        existing.product_type,
        existing.release_type,
        auditId,
        siblingProductType(existing.product_type),
      ));
    } else if (!restoresDraft) {
      statements.push(c.env.DB.prepare(
        `UPDATE releases
         SET status = 'active', superseded_by_release_id = NULL,
             revision = revision + 1, updated_at = ?1
         WHERE app_id = ?2 AND superseded_by_release_id = ?3 AND status = 'superseded'
           AND EXISTS (SELECT 1 FROM audit_logs WHERE id = ?4)`,
      ).bind(now, appId, releaseId, auditId));
    }

    if (body.scopes !== undefined) {
      statements.push(
        c.env.DB.prepare(
          `DELETE FROM release_scopes
           WHERE release_id = ?1 AND EXISTS (SELECT 1 FROM audit_logs WHERE id = ?2)`,
        ).bind(releaseId, auditId),
        ...scopes.map((scope) => c.env.DB.prepare(
          `INSERT INTO release_scopes (id, release_id, scope_type, scope_value, created_at)
           SELECT ?1, ?2, ?3, ?4, ?5
           WHERE EXISTS (SELECT 1 FROM audit_logs WHERE id = ?6)`,
        ).bind(crypto.randomUUID(), releaseId, scope.scope_type, scope.scope_value, now, auditId)),
      );
    }
    const batchResults = await c.env.DB.batch(statements);
    if (Number(batchResults[0]?.meta?.changes ?? 0) !== 1 ||
        Number(batchResults[1]?.meta?.changes ?? 0) !== 1) {
      return releaseRevisionConflictResponse(
        c,
        expectedRevision,
        await currentReleaseRevision(c.env.DB, appId, releaseId),
      );
    }

    const orgId = await appOwningOrgId(c.env.DB, appId);
    if (orgId && !restoresDraft) {
      c.executionCtx?.waitUntil(emitReleaseRolledBack(c.env, orgId, appId, {
        release_id: releaseId,
        app_id: appId,
        build_id: existing.build_id,
        channel_id: existing.channel_id,
        product_type: existing.product_type,
        release_type: existing.release_type,
        rollout_cohort_count: rollout,
        revision: expectedRevision + 1,
        displacedVersion: displaced
          ? { code: displaced.version_code, name: displaced.version_name }
          : null,
      }));
    }
    const release = await getReleaseForApp(c.env.DB, appId, releaseId);
    return c.json(release ? {
      ...withReleaseNotes(release),
      restored_to_draft: restoresDraft,
      reactivated: !restoresDraft,
    } : release);
  } catch (e) {
    if (e instanceof ReleaseRevisionConflictError) {
      return releaseRevisionConflictResponse(c, e.expectedRevision, e.currentRevision);
    }
    if (e instanceof Error && e.message.includes("release version already exists")) {
      const conflict = await findReleaseForVersionIdentity(
        c.env.DB,
        appId,
        existing.channel_id,
        existing.product_type,
        existing.release_type,
        existingBuild.version_code,
      );
      return releaseVersionConflictResponse(
        c,
        new ReleaseVersionAlreadyExistsError(
          conflict?.id !== existing.id ? conflict : null,
          {
            version_name: existingBuild.version_name,
            version_code: existingBuild.version_code,
          },
        ),
      );
    }
    return c.json({ error: (e as Error).message }, 400);
  }
}

export async function handleBumpRollout(c: AdminContext) {
  const appId = c.req.param("appId") ?? "";
  const releaseId = c.req.param("releaseId") ?? "";
  const body = (await c.req.json().catch(() => ({}))) as {
    to?: number;
    by?: number;
    delta?: number;
    expected_revision?: unknown;
  };
  const existing = await getReleaseForApp(c.env.DB, appId, releaseId);
  if (!existing) return c.json({ error: "not found" }, 404);
  let expectedRevision: number;
  try {
    expectedRevision = expectedReleaseRevision(body.expected_revision, existing.revision);
  } catch (error) {
    return c.json({ error: (error as Error).message }, 400);
  }
  if (expectedRevision !== existing.revision) {
    return releaseRevisionConflictResponse(c, expectedRevision, existing.revision);
  }
  if (existing.status !== "draft" && existing.status !== "active") {
    return c.json({ error: `cannot change rollout on ${existing.status} release` }, 409);
  }
  const next =
    body.to !== undefined
      ? Number(body.to)
      : (existing.rollout_cohort_count ?? 0) + Number(body.by ?? body.delta ?? 0);
  try {
    validateRolloutCohortCount(next);
  } catch (error) {
    return c.json({ error: (error as Error).message }, 400);
  }
  const now = Date.now();
  const scopes = await releaseScopesForMutation(c.env.DB, releaseId);
  const auditId = crypto.randomUUID();
  const statements: D1PreparedStatement[] = [
    conditionalReleaseAuditStatement(c.env.DB, {
      auditId,
      appId,
      action: "release.bump_rollout",
      actor: currentActor(c),
      payload: {
        release_id: releaseId,
        previous: existing.rollout_cohort_count,
        next,
        expected_revision: expectedRevision,
      },
      now,
      release: existing,
      expectedRevision,
      expectedScopes: scopes,
    }),
    c.env.DB.prepare(
      `UPDATE releases
       SET rollout_cohort_count = ?1, revision = revision + 1, updated_at = ?2
       WHERE id = ?3 AND app_id = ?4 AND revision = ?5 AND status = ?6
         AND EXISTS (SELECT 1 FROM audit_logs WHERE id = ?7)`,
    ).bind(next, now, releaseId, appId, expectedRevision, existing.status, auditId),
  ];
  if (existing.status === "active") {
    if (isFullCoverage(scopes, next)) {
      statements.push(c.env.DB.prepare(
        `UPDATE releases
         SET status = 'superseded', superseded_by_release_id = ?1,
             revision = revision + 1, updated_at = ?2
         WHERE app_id = ?3 AND channel_id = ?4 AND product_type IN (?5, ?8)
           AND release_type = ?6 AND status = 'active' AND id <> ?1
           AND EXISTS (SELECT 1 FROM audit_logs WHERE id = ?7)`,
      ).bind(
        releaseId,
        now,
        appId,
        existing.channel_id,
        existing.product_type,
        existing.release_type,
        auditId,
        siblingProductType(existing.product_type),
      ));
    } else {
      statements.push(c.env.DB.prepare(
        `UPDATE releases
         SET status = 'active', superseded_by_release_id = NULL,
             revision = revision + 1, updated_at = ?1
         WHERE app_id = ?2 AND superseded_by_release_id = ?3 AND status = 'superseded'
           AND EXISTS (SELECT 1 FROM audit_logs WHERE id = ?4)`,
      ).bind(now, appId, releaseId, auditId));
    }
  }
  const batchResults = await c.env.DB.batch(statements);
  if (Number(batchResults[0]?.meta?.changes ?? 0) !== 1 ||
      Number(batchResults[1]?.meta?.changes ?? 0) !== 1) {
    return releaseRevisionConflictResponse(
      c,
      expectedRevision,
      await currentReleaseRevision(c.env.DB, appId, releaseId),
    );
  }
  return c.json({
    ok: true,
    rollout_cohort_count: next,
    revision: expectedRevision + 1,
  });
}

export async function handleForceUpdate(c: AdminContext) {
  const appId = c.req.param("appId") ?? "";
  const releaseId = c.req.param("releaseId") ?? "";
  const body = (await c.req.json().catch(() => ({}))) as {
    enabled?: boolean;
    should_force_update?: boolean;
    expected_revision?: unknown;
  };
  const existing = await getReleaseForApp(c.env.DB, appId, releaseId);
  if (!existing) return c.json({ error: "not found" }, 404);
  let expectedRevision: number;
  try {
    expectedRevision = expectedReleaseRevision(body.expected_revision, existing.revision);
  } catch (error) {
    return c.json({ error: (error as Error).message }, 400);
  }
  if (expectedRevision !== existing.revision) {
    return releaseRevisionConflictResponse(c, expectedRevision, existing.revision);
  }
  const next =
    body.should_force_update !== undefined
      ? body.should_force_update
      : body.enabled !== undefined
        ? body.enabled
        : !Boolean(existing.should_force_update);
  const now = Date.now();
  const auditId = crypto.randomUUID();
  const scopes = await releaseScopesForMutation(c.env.DB, releaseId);
  const batchResults = await c.env.DB.batch([
    conditionalReleaseAuditStatement(c.env.DB, {
      auditId,
      appId,
      action: "release.force_update",
      actor: currentActor(c),
      payload: {
        release_id: releaseId,
        should_force_update: next,
        expected_revision: expectedRevision,
      },
      now,
      release: existing,
      expectedRevision,
      expectedScopes: scopes,
    }),
    c.env.DB.prepare(
      `UPDATE releases
       SET should_force_update = ?1, revision = revision + 1, updated_at = ?2
       WHERE id = ?3 AND app_id = ?4 AND revision = ?5 AND status = ?6
         AND EXISTS (SELECT 1 FROM audit_logs WHERE id = ?7)`,
    ).bind(
      next ? 1 : 0,
      now,
      releaseId,
      appId,
      expectedRevision,
      existing.status,
      auditId,
    ),
  ]);
  if (Number(batchResults[0]?.meta?.changes ?? 0) !== 1 ||
      Number(batchResults[1]?.meta?.changes ?? 0) !== 1) {
    return releaseRevisionConflictResponse(
      c,
      expectedRevision,
      await currentReleaseRevision(c.env.DB, appId, releaseId),
    );
  }
  return c.json({
    ok: true,
    should_force_update: next,
    revision: expectedRevision + 1,
  });
}
