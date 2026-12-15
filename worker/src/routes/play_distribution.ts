import { HANDS_PLAY_TRACKS, PLAY_TRACK_CHOICES, normalizeHandsPlayTrack, supportsPartialRollout, type HandsPlayTrack } from "../lib/play_tracks";
import { enqueueRecentDeliveries } from "./webhooks";
import { playDeliveryStatement } from "../lib/play_notifications";
import type { Context } from "hono";
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex } from "@noble/hashes/utils";
import { currentActor, currentActorInfo, type AdminEnv } from "../middleware/auth";
import { currentDeployToken } from "../lib/permissions";
import { reclaimStalePlayEditLock } from "../lib/play_edit_lock";
import { getGooglePlayBinding, hasGooglePlayConfiguration } from "../lib/google_play_bindings";
import { playFailureNotificationFields } from "../lib/play_failure_notification";
import { upstreamFromPlayCause, withPlayUpstream, type UpstreamDetail } from "../lib/upstream_error";
import { playAdapterFailureBody } from "../lib/play_adapter_failure";
import { PLAY_RELEASES_LIST, markExhausted, record, take } from "../lib/upstream_quota";
import { PlayReleaseNotesError, playCharCount, playReleaseNotesFromChangelog, type PlayReleaseNotesResult } from "../lib/play_release_notes";

type AdminContext = Context<AdminEnv & { Bindings: Env }>;
type PlayTrack = HandsPlayTrack;

export interface PlayPromotionInput {
  track: PlayTrack;
  rollout_percent?: number;
  expected_revision: number;
  approval: { note: string };
  /**
   * Commit with Google's changesNotSentForReview=true: bundle, track release, notes
   * and deobfuscation files are saved on Play but not sent for review. Send them
   * later with the send-for-review action (or Play Console). Default false.
   */
  changes_not_sent_for_review?: boolean;
  /**
   * Withdraw what is in review and submit this promotion instead
   * (changesInReviewBehavior=CANCEL_IN_REVIEW_AND_SUBMIT). The caller names every
   * versionCode currently in review on the bound tracks; Hands reads the tracks
   * right before the edit and refuses unless the sets are equal.
   */
  cancel_in_review_version_codes?: number[];
}

export interface PlaySendForReviewInput {
  track: PlayTrack;
  expected_revision: number;
  approval: { note: string };
}

interface ReleaseArtifactRow {
  release_id: string;
  release_revision: number;
  release_status: string;
  /** The release's changelog (plain text or a JSON language -> text object). */
  release_changelog?: string | null;
  build_id: string;
  package_name: string;
  version_name: string;
  version_code: number;
  source_repository: string;
  source_commit: string;
  ci_run_id: string;
  upload_key_cert_sha256: string;
  bundle_state: string;
  asset_id: string;
  filetype: string;
  r2_key: string;
  file_hash: string;
  size_bytes: number;
  metadata_json: string;
}

interface PlayReadback {
  edit_id: string;
  package_name: string;
  version_code: number;
  track: PlayTrack;
  sha256: string;
  rollout_percent?: number | null;
}

interface GateFailure {
  code: "gate_failed" | "edit_conflict" | "version_conflict" | "play_api_error" | "hold_active" | "forbidden"
    | "edit_in_review" | "edit_state_unknown" | "rollout_state_conflict";
  gate: "immutable_binding" | "acceptance_receipt" | "channel" | "version_code" | "edit_lock" | "live_hold" | "permission" | "release_notes" | "review_state"
    | "deobfuscation_files" | "rollout" | null;
  message: string;
  receipt_id?: string | null;
  /** Specific, stable reason within the gate (e.g. play_release_notes_too_long). */
  failure_code?: string;
  /** What Google said, when the failure came from Google (lib/upstream_error.ts). */
  upstream?: UpstreamDetail;
  /** A read quota was used up: when it resets (epoch ms). */
  reset_at?: number;
}

function fail(c: Context<any>, status: 400 | 403 | 409 | 502, failure: GateFailure) {
  return c.json({ error: { receipt_id: null, ...failure } }, status);
}

function jsonObject(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function positiveRevision(value: unknown): number | null {
  const revision = Number(value);
  return Number.isSafeInteger(revision) && revision >= 0 ? revision : null;
}

export function normalizePlayPromotionInput(input: PlayPromotionInput): PlayPromotionInput {
  if (!input || typeof input !== "object") throw new Error("request body required");
  const track = normalizeHandsPlayTrack(input.track);
  if (!track) throw new Error(`track must be ${PLAY_TRACK_CHOICES}`);
  const expectedRevision = positiveRevision(input.expected_revision);
  if (expectedRevision === null) throw new Error("expected_revision must be a non-negative integer");
  const note = typeof input.approval?.note === "string" ? input.approval.note.trim() : "";
  if (!note) throw new Error("approval.note required");
  const rollout = input.rollout_percent;
  if (rollout !== undefined && (!Number.isInteger(rollout) || rollout < 1 || rollout > 100)) {
    throw new Error("rollout_percent must be an integer from 1 to 100");
  }
  if (!supportsPartialRollout(track) && rollout !== undefined && rollout !== 100) {
    throw new Error("partial rollout is supported only for production and open testing (beta)");
  }
  const notSent = input.changes_not_sent_for_review;
  if (notSent !== undefined && typeof notSent !== "boolean") {
    throw new Error("changes_not_sent_for_review must be a boolean");
  }
  const cancel = input.cancel_in_review_version_codes;
  let cancelCodes: number[] | undefined;
  if (cancel !== undefined) {
    if (!Array.isArray(cancel) || cancel.length === 0 || cancel.length > 20
      || cancel.some((code) => !Number.isSafeInteger(code) || code < 1 || code > 2_100_000_000)) {
      throw new Error("cancel_in_review_version_codes must be a non-empty list of versionCodes");
    }
    if (notSent === true) throw new Error("cancel_in_review_version_codes cannot be combined with changes_not_sent_for_review");
    cancelCodes = [...new Set(cancel)].sort((a, b) => a - b);
  }
  return {
    track,
    expected_revision: expectedRevision,
    approval: { note },
    ...(rollout === undefined ? {} : { rollout_percent: rollout }),
    // Only carried when true: a request without it is normalized exactly as before.
    ...(notSent === true ? { changes_not_sent_for_review: true } : {}),
    ...(cancelCodes ? { cancel_in_review_version_codes: cancelCodes } : {}),
  };
}

export type InReviewRead =
  | { ok: true; releases: Array<{ track: string; release_name: string; version_codes: number[] }> }
  | { ok: false; failed_tracks: string[]; quota?: { reset_at: number; source: "hands_budget" | "google" } };

/**
 * Every release currently IN_REVIEW on the bound tracks. tracks.releases.list
 * answers 403 intermittently, so each track is tried up to four times; a track
 * that never answers makes the whole read fail (never a partial "nothing in review").
 *
 * With `ledger`, every attempt is paid for from the gate tier of the shared
 * quota ledger (lib/upstream_quota.ts). When the ledger has no room, or Google
 * says the quota is used up, the read stops there and fails, carrying when the
 * quota resets; the remaining tracks count as unread.
 */
export async function readInReviewReleases(
  service: Pick<NonNullable<Env["PLAY_RELEASE_SERVICE"]>, "listReleaseStates">,
  binding: { credential: unknown; package_name: string; tracks: Record<HandsPlayTrack, string> },
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ledger?: { db: D1Database; now?: () => number },
): Promise<InReviewRead> {
  const releases: Array<{ track: string; release_name: string; version_codes: number[] }> = [];
  const failed: string[] = [];
  const seen = new Set<string>();
  const clock = ledger?.now ?? Date.now;
  let quota: { reset_at: number; source: "hands_budget" | "google" } | undefined;
  for (const handsTrack of HANDS_PLAY_TRACKS) {
    const playTrack = binding.tracks[handsTrack];
    if (seen.has(playTrack)) continue;
    seen.add(playTrack);
    if (quota) { failed.push(playTrack); continue; }
    let answered = false;
    for (let attempt = 0; attempt < 4 && !answered; attempt += 1) {
      if (attempt > 0) await sleep(500 * 2 ** (attempt - 1));
      if (ledger) {
        const budget = await take(ledger.db, PLAY_RELEASES_LIST, binding.package_name, "gate", 1, clock());
        if (!budget.ok) { quota = { reset_at: budget.reset_at, source: "hands_budget" }; break; }
      }
      try {
        const reply = await service.listReleaseStates({
          credential: binding.credential as never,
          packageName: binding.package_name,
          tracks: binding.tracks,
          handsTrack,
        });
        // An exhausted quota does not come back within these retries; each one spends more.
        if (!reply.ok) {
          if (reply.error.code === "play_quota_exceeded") {
            const resetAt = ledger
              ? await markExhausted(ledger.db, PLAY_RELEASES_LIST, binding.package_name, clock()).catch(() => null)
              : null;
            if (resetAt !== null) quota = { reset_at: resetAt, source: "google" };
            break;
          }
          continue;
        }
        answered = true;
        for (const release of reply.value) {
          if (release.releaseLifecycleState !== "RELEASE_LIFECYCLE_STATE_IN_REVIEW") continue;
          releases.push({
            track: playTrack,
            release_name: typeof release.releaseName === "string" ? release.releaseName : "",
            version_codes: release.activeArtifacts.map((artifact) => artifact.versionCode).filter(Number.isSafeInteger),
          });
        }
      } catch {
        // retried
      }
    }
    if (!answered) failed.push(playTrack);
  }
  if (failed.length > 0) return { ok: false, failed_tracks: failed, ...(quota ? { quota } : {}) };
  return { ok: true, releases };
}

export function normalizePlaySendForReviewInput(input: PlaySendForReviewInput): PlaySendForReviewInput {
  if (!input || typeof input !== "object") throw new Error("request body required");
  const track = normalizeHandsPlayTrack(input.track);
  if (!track) throw new Error(`track must be ${PLAY_TRACK_CHOICES}`);
  const expectedRevision = positiveRevision(input.expected_revision);
  if (expectedRevision === null) throw new Error("expected_revision must be a non-negative integer");
  const note = typeof input.approval?.note === "string" ? input.approval.note.trim() : "";
  if (!note) throw new Error("approval.note required");
  return { track, expected_revision: expectedRevision, approval: { note } };
}

/**
 * Receipt `review` block for a promotion: whether this operation's commit asks
 * Google to review (the commit mode, independent of the outcome in `result`).
 *   no flag                      {requested:true,  changes_not_sent_for_review:false}
 *   flag, adapter acknowledged   {requested:false, changes_not_sent_for_review:true}
 *   flag, adapter did not echo   {requested:null,  changes_not_sent_for_review:true, reason:"not_acknowledged"}
 *     (an adapter older than the flag ignores it and commits WITHOUT it -- i.e. it
 *     may have sent the release for review; the receipt does not pretend otherwise).
 */
function promotionReview(input: PlayPromotionInput, acknowledged?: unknown) {
  if (input.changes_not_sent_for_review !== true) return { requested: true, changes_not_sent_for_review: false };
  if (acknowledged === undefined) return { requested: false, changes_not_sent_for_review: true };
  return acknowledged === true
    ? { requested: false, changes_not_sent_for_review: true }
    : { requested: null, changes_not_sent_for_review: true, reason: "not_acknowledged" };
}

/** Google release lifecycle identifiers only (RELEASE_LIFECYCLE_STATE_*); anything else is dropped. */
function lifecycleState(value: unknown): string | null {
  return typeof value === "string" && /^[A-Z][A-Z0-9_]{0,80}$/.test(value) ? value : null;
}

export function playReadbackMatches(
  artifact: Pick<ReleaseArtifactRow, "package_name" | "version_code" | "file_hash">,
  requestedTrack: PlayTrack,
  readback: PlayReadback,
): boolean {
  return typeof readback?.sha256 === "string"
    && readback.package_name === artifact.package_name
    && readback.version_code === artifact.version_code
    && readback.track === requestedTrack
    && readback.sha256.toLowerCase() === artifact.file_hash.toLowerCase();
}

interface ReleaseSymbolsRow {
  asset_id: string;
  bundle_state: string;
  r2_key: string;
  file_hash: string;
  size_bytes: number;
  metadata_json: string;
}

/**
 * Google Play mediaUpload.maxSize for edits.deobfuscationfiles.upload (v3
 * discovery document), for either symbolType. Mirrors the adapter's bound so an
 * oversized mapping fails before the edit lock is taken.
 */
const PLAY_DEOBFUSCATION_MAX_BYTES = 2_097_152_000;

/**
 * Optional sealed R8/ProGuard mapping attached to the release's build (via
 * `hands builds publish-android --mapping` or `hands builds attach-symbols`).
 * It is a different asset kind from the native symbols zip below, which is why
 * the native-only query never found it and receipts said `symbols: null`.
 */
async function getReleaseMapping(db: D1Database, appId: string, releaseId: string): Promise<ReleaseSymbolsRow | null> {
  return db.prepare(
    `SELECT ba.id AS asset_id, 'ready' AS bundle_state,
            ba.r2_key, ba.file_hash, ba.size_bytes, ba.metadata_json
     FROM releases r
     JOIN builds b ON b.id = r.build_id AND b.app_id = r.app_id
     JOIN build_assets ba ON ba.build_id = b.id
     WHERE r.app_id = ?1 AND r.id = ?2
       AND ba.artifact_kind = 'proguard-mapping' AND ba.platform = 'android' AND ba.filetype = 'mapping.txt'
     ORDER BY ba.created_at DESC LIMIT 1`,
  ).bind(appId, releaseId).first<ReleaseSymbolsRow>();
}

function sealed(asset: ReleaseSymbolsRow): boolean {
  const metadata = jsonObject(asset.metadata_json);
  return asset.bundle_state === "ready"
    && metadata.upload_state === "ready"
    && metadata.verified_sha256 === asset.file_hash
    && metadata.verified_size_bytes === asset.size_bytes;
}

interface AdapterDeobfuscationFile {
  symbol_type?: string;
  sha256?: string;
  size_bytes?: number;
  uploaded?: boolean;
  edit?: string;
  attempt?: string;
  stage?: string;
  error_code?: string;
  http_status?: number;
  provider_reason?: string;
  provider_cause?: string;
  /** Whether provider_cause was read from a Google identifier or inferred from prose. */
  cause_source?: "structured" | "message";
}

/** Adapter-derived identifiers only; anything else is dropped, never persisted. */
const REJECTION_FIELD_RE = /^[A-Za-z][A-Za-z0-9._,]{0,120}$/;

/**
 * Receipt entry for one declared deobfuscation file, from what the adapter
 * reported -- never assumed. Exactly one of:
 *   uploaded:true                       Google acknowledged the symbolType;
 *   uploaded:false, attempt:"rejected"  Hands tried, Google refused (bundle was
 *                                       already on Play, so the promote went on);
 *   uploaded:false, attempt:"not_acknowledged"  the adapter reported nothing
 *                                       usable (e.g. an older adapter deploy).
 * An absent asset is recorded by the caller as skipped_reason.
 */
function receiptDeobfuscationFile(
  asset: ReleaseSymbolsRow,
  symbolType: "nativeCode" | "proguard",
  reported: AdapterDeobfuscationFile[] | undefined,
) {
  const entry = (reported ?? []).find((item) => item?.symbol_type === symbolType);
  const uploaded = entry?.uploaded === true && entry.sha256 === asset.file_hash && entry.size_bytes === asset.size_bytes;
  const edit = entry?.edit === "promotion" || entry?.edit === "existing_bundle" ? { edit: entry.edit } : {};
  const base = { present: true, sha256: asset.file_hash, size_bytes: asset.size_bytes, ...edit };
  if (uploaded) {
    return { ...base, uploaded: true, provider_ack: `deobfuscationFile.symbolType=${symbolType}`, post_commit_get: false };
  }
  if (entry?.attempt === "rejected") {
    const pick = (value: unknown) => typeof value === "string" && REJECTION_FIELD_RE.test(value) ? value : undefined;
    const httpStatus = Number.isInteger(entry.http_status) && entry.http_status! >= 100 && entry.http_status! <= 599
      ? entry.http_status : undefined;
    const fields = {
      stage: pick(entry.stage),
      error_code: pick(entry.error_code),
      http_status: httpStatus,
      provider_reason: pick(entry.provider_reason),
      provider_cause: pick(entry.provider_cause),
      // Bounded to the two values the adapter emits: whether the cause was read from a
      // Google identifier or inferred from the message. A receipt without it presents a
      // guess and a statement identically.
      cause_source: entry.cause_source === "structured" || entry.cause_source === "message"
        ? entry.cause_source : undefined,
    };
    return {
      ...base,
      uploaded: false,
      attempt: "rejected",
      ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)),
      provider_ack: null,
      post_commit_get: false,
    };
  }
  return { ...base, uploaded: false, attempt: "not_acknowledged", provider_ack: null, post_commit_get: false };
}

function receiptReleaseNotes(result: PlayReleaseNotesResult, acknowledged: unknown) {
  if (!result.present) return { present: false, reason: result.reason };
  const acked = Array.isArray(acknowledged) ? acknowledged.filter((item): item is string => typeof item === "string") : [];
  const requested = result.notes.map((note) => note.language);
  // `sent` is what the adapter confirms it put on the track release, never assumed.
  const sent = requested.filter((language) => acked.includes(language));
  return {
    present: true,
    sent,
    // Original changelog keys with no Play language mapping: not sent, not fatal.
    skipped: result.skipped,
    requested,
    ...(sent.length === requested.length ? {} : { reason: "not_acknowledged" }),
    chars: Object.fromEntries(result.notes.map((note) => [note.language, playCharCount(note.text)])),
    format: "plain_text_markdown_bold_stripped",
  };
}

type ReleaseSymbolsSelection =
  | { status: "missing"; attachedPresent: boolean }
  | { status: "unsealed" | "ambiguous" }
  | { status: "found"; asset: ReleaseSymbolsRow };

/** Attached native symbols can cover only one library; use them for Play only on explicit selection. */
async function getReleaseSymbols(
  db: D1Database, appId: string, releaseId: string, includeAttached: boolean,
): Promise<ReleaseSymbolsSelection> {
  const result = await db.prepare(
    `SELECT ba.id AS asset_id, ba.artifact_kind, arb.state AS bundle_state,
            ba.r2_key, ba.file_hash, ba.size_bytes, ba.metadata_json
     FROM releases r
     JOIN builds b ON b.id = r.build_id AND b.app_id = r.app_id
     JOIN android_release_artifact_bundles arb ON arb.build_id = b.id AND arb.app_id = r.app_id
     JOIN build_assets ba ON ba.build_id = b.id
     WHERE r.app_id = ?1 AND r.id = ?2 AND ba.platform = 'android'
       AND ((ba.artifact_kind = 'debug-symbols' AND ba.filetype = 'symbols')
         OR (ba.artifact_kind = 'native-symbols' AND ba.filetype = 'symbols.zip'))
     ORDER BY ba.created_at, ba.id`,
  ).bind(appId, releaseId).all<ReleaseSymbolsRow & { artifact_kind: string }>();
  const attachedPresent = result.results.some((asset) => asset.artifact_kind === "native-symbols");
  const assets = includeAttached ? result.results : result.results.filter((asset) => asset.artifact_kind === "debug-symbols");
  if (assets.length === 0) return { status: "missing", attachedPresent };
  const asset = assets[0]!;
  // A build can contain multiple slots. Never silently pick different archives;
  // identical copies are safe only when each is sealed to the same bytes.
  if (assets.some((other) => other.file_hash !== asset.file_hash || other.size_bytes !== asset.size_bytes)) {
    return { status: "ambiguous" };
  }
  if (assets.some((candidate) => !sealed(candidate))) return { status: "unsealed" };
  return { status: "found", asset };
}

async function getReleaseArtifact(db: D1Database, appId: string, releaseId: string): Promise<ReleaseArtifactRow | null> {
  return db.prepare(
    `SELECT r.id AS release_id, r.revision AS release_revision, r.status AS release_status,
            r.changelog AS release_changelog,
            b.id AS build_id, arb.package_name, arb.version_name, arb.version_code,
            arb.source_repository, arb.source_commit, arb.ci_run_id,
            arb.upload_key_cert_sha256,
            arb.state AS bundle_state, ba.id AS asset_id, ba.filetype,
            ba.r2_key, ba.file_hash, ba.size_bytes, ba.metadata_json
     FROM releases r
     JOIN builds b ON b.id = r.build_id AND b.app_id = r.app_id
     JOIN android_release_artifact_bundles arb ON arb.build_id = b.id AND arb.app_id = r.app_id
     JOIN build_assets ba ON ba.build_id = b.id
     WHERE r.app_id = ?1 AND r.id = ?2
       AND ba.artifact_kind = 'installable' AND ba.platform = 'android' AND ba.filetype = 'aab'
     LIMIT 1`,
  ).bind(appId, releaseId).first<ReleaseArtifactRow>();
}

async function getReleaseArtifactById(
  db: D1Database,
  appId: string,
  releaseId: string,
  assetId: string,
): Promise<ReleaseArtifactRow | null> {
  return db.prepare(
    `SELECT r.id AS release_id, r.revision AS release_revision, r.status AS release_status,
            b.id AS build_id, arb.package_name, arb.version_name, arb.version_code,
            arb.source_repository, arb.source_commit, arb.ci_run_id,
            arb.upload_key_cert_sha256, arb.state AS bundle_state,
            ba.id AS asset_id, ba.filetype, ba.r2_key, ba.file_hash,
            ba.size_bytes, ba.metadata_json
     FROM releases r
     JOIN builds b ON b.id = r.build_id AND b.app_id = r.app_id
     JOIN android_release_artifact_bundles arb ON arb.build_id = b.id AND arb.app_id = r.app_id
     JOIN build_assets ba ON ba.build_id = b.id
     WHERE r.app_id = ?1 AND r.id = ?2 AND ba.id = ?3
       AND ba.artifact_kind = 'installable' AND ba.platform = 'android'
       AND ba.filetype IN ('aab', 'apk')
     LIMIT 1`,
  ).bind(appId, releaseId, assetId).first<ReleaseArtifactRow>();
}

function receiptArtifact(artifact: ReleaseArtifactRow) {
  return {
    type: artifact.filetype,
    sha256: artifact.file_hash,
    size_bytes: artifact.size_bytes,
    package: artifact.package_name,
    version_name: artifact.version_name,
    version_code: artifact.version_code,
  };
}

function receiptSource(artifact: ReleaseArtifactRow) {
  return {
    repo: artifact.source_repository,
    sha: artifact.source_commit,
    ci_run_id: artifact.ci_run_id,
  };
}

async function latestAcceptance(db: D1Database, appId: string, releaseId: string, assetId: string) {
  return db.prepare(
    `SELECT id, verdict, artifact_sha256, artifact_size, package_name, source_commit, version_code
     FROM release_receipts
     WHERE app_id = ?1 AND release_id = ?2 AND kind = 'acceptance' AND artifact_id = ?3
     ORDER BY created_at DESC, rowid DESC LIMIT 1`,
  ).bind(appId, releaseId, assetId).first<{
    id: string;
    verdict: string;
    artifact_sha256: string;
    artifact_size: number;
    package_name: string;
    source_commit: string;
    version_code: number;
  }>();
}

function acceptanceMatches(row: ReleaseArtifactRow, receipt: Awaited<ReturnType<typeof latestAcceptance>>): boolean {
  return Boolean(receipt
    && receipt.verdict === "pass"
    && receipt.artifact_sha256 === row.file_hash
    && receipt.artifact_size === row.size_bytes
    && receipt.package_name === row.package_name
    && receipt.source_commit === row.source_commit
    && receipt.version_code === row.version_code);
}

/** A historical upload acknowledgement for this exact release and exact files. */
async function priorMappingReceipt(
  db: D1Database, appId: string, artifact: ReleaseArtifactRow, mapping: ReleaseSymbolsRow,
): Promise<{ id: string } | null> {
  return db.prepare(
    `SELECT id FROM release_receipts
     WHERE app_id = ?1 AND release_id = ?2 AND artifact_id = ?3
       AND kind = 'play-promotion' AND verdict = 'success' AND action = 'promote'
       AND artifact_sha256 = ?4 AND artifact_size = ?5 AND package_name = ?6
       AND source_commit = ?7 AND version_code = ?8
       AND json_extract(payload_json, '$.result.status') = 'success'
       AND json_extract(payload_json, '$.mapping.present') = 1
       AND json_extract(payload_json, '$.mapping.uploaded') = 1
       AND json_extract(payload_json, '$.mapping.provider_ack') = 'deobfuscationFile.symbolType=proguard'
       AND json_extract(payload_json, '$.mapping.sha256') = ?9
       AND json_extract(payload_json, '$.mapping.size_bytes') = ?10
     ORDER BY created_at DESC, rowid DESC LIMIT 1`,
  ).bind(appId, artifact.release_id, artifact.asset_id, artifact.file_hash, artifact.size_bytes,
    artifact.package_name, artifact.source_commit, artifact.version_code, mapping.file_hash, mapping.size_bytes)
    .first<{ id: string }>();
}

/**
 * A successful earlier upload of this exact file for this exact release:
 * a promote (its `mapping`/`symbols` entry) or an upload-symbols receipt.
 * Google keeps the deobfuscation files attached when a version code's bundle
 * was added and refuses to change them, so uploading the same file again
 * fails with VERSION_CODE_CONFLICT; such a file is skipped instead.
 */
async function priorDeobfuscationUpload(
  db: D1Database, appId: string, artifact: ReleaseArtifactRow,
  type: PlayDeobfuscationKind, asset: ReleaseSymbolsRow,
): Promise<{ id: string } | null> {
  const field = type === "proguard" ? "$.mapping" : "$.symbols";
  return db.prepare(
    `SELECT id FROM release_receipts
     WHERE app_id = ?1 AND release_id = ?2 AND artifact_id = ?3
       AND kind = 'play-promotion' AND verdict = 'success'
       AND artifact_sha256 = ?4 AND artifact_size = ?5 AND package_name = ?6
       AND source_commit = ?7 AND version_code = ?8
       AND json_extract(payload_json, '$.result.status') = 'success'
       AND (
         (action = 'promote'
           AND json_extract(payload_json, ?9 || '.uploaded') = 1
           AND json_extract(payload_json, ?9 || '.provider_ack') = ?10
           AND json_extract(payload_json, ?9 || '.sha256') = ?11
           AND json_extract(payload_json, ?9 || '.size_bytes') = ?12)
         OR (action = 'upload-symbols' AND EXISTS (
           SELECT 1 FROM json_each(payload_json, '$.files') f
           WHERE json_extract(f.value, '$.type') = ?13
             AND json_extract(f.value, '$.uploaded') = 1
             AND json_extract(f.value, '$.sha256') = ?11
             AND json_extract(f.value, '$.size_bytes') = ?12))
       )
     ORDER BY created_at DESC, rowid DESC LIMIT 1`,
  ).bind(appId, artifact.release_id, artifact.asset_id, artifact.file_hash, artifact.size_bytes,
    artifact.package_name, artifact.source_commit, artifact.version_code,
    field, `deobfuscationFile.symbolType=${type}`, asset.file_hash, asset.size_bytes, type)
    .first<{ id: string }>();
}

async function insertReceipt(
  db: D1Database,
  args: {
    id: string;
    appId: string;
    releaseId: string;
    kind: "acceptance" | "play-promotion";
    verdict: "pass" | "fail" | "success" | "failed-closed";
    artifact: ReleaseArtifactRow;
    action?: string | null;
    track?: PlayTrack | null;
    editId?: string | null;
    payload: unknown;
    actor: string;
    /** Extra webhook payload fields; only set for non-default operations, so default promote events are unchanged. */
    notification?: Record<string, unknown> | undefined;
  },
) {
  const now = Date.now();
  const statement = db.prepare(
    `INSERT INTO release_receipts
     (id, app_id, release_id, kind, verdict, artifact_id, artifact_sha256,
      artifact_size, package_name, source_commit, version_code, action, track,
      play_edit_id, payload_json, created_by, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)`,
  ).bind(
    args.id, args.appId, args.releaseId, args.kind, args.verdict,
    args.artifact.asset_id, args.artifact.file_hash, args.artifact.size_bytes,
    args.artifact.package_name, args.artifact.source_commit, args.artifact.version_code,
    args.action ?? null, args.track ?? null, args.editId ?? null,
    JSON.stringify(args.payload), args.actor, now,
  );
  if (args.kind !== "play-promotion") { await statement.run(); return; }
  const success = args.verdict === "success";
  const event = success ? "google_play:submission_succeeded" : "google_play:submission_failed";
  const raw = args.payload as { result?: { failure_code?: string }; play?: { rollout_percent?: number } };
  await db.batch([statement, playDeliveryStatement(db, args.appId, event,
    `hands-play-receipt:${args.id}`, {
      receipt_id: args.id, release_id: args.releaseId,
      source: "hands_operation_receipt", platform: "ANDROID",
      version: args.artifact.version_name, version_code: args.artifact.version_code,
      package_name: args.artifact.package_name, track: args.track,
      state: success ? "SUBMISSION_SUCCEEDED" : "SUBMISSION_FAILED",
      state_label: success ? "提交到 Google Play 成功（非审核结论）" : "提交失败或被安全检查阻止",
      reason: raw.result?.failure_code ?? null,
      rollout_percent: raw.play?.rollout_percent ?? null,
      occurred_at: new Date(now).toISOString(),
      ...(args.notification ?? {}),
    }, now, "SELECT 1 FROM release_receipts WHERE id=?6 AND app_id=?5 AND kind='play-promotion'", [args.id])]);
}

export async function handleCreateAcceptanceReceipt(c: AdminContext) {
  const appId = c.req.param("appId") ?? "";
  const releaseId = c.req.param("releaseId") ?? "";
  let body: {
    artifact_id: string;
    verdict: "pass" | "fail";
    matrix_ref: string;
    note?: string;
    expected_revision: number;
  };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "valid JSON body required", code: "INVALID_ACCEPTANCE_RECEIPT" }, 400);
  }
  const expectedRevision = positiveRevision(body.expected_revision);
  if (!body.artifact_id || (body.verdict !== "pass" && body.verdict !== "fail") || !body.matrix_ref?.trim() || expectedRevision === null) {
    return c.json({ error: "artifact_id, verdict, matrix_ref, expected_revision required", code: "INVALID_ACCEPTANCE_RECEIPT" }, 400);
  }
  const artifact = await getReleaseArtifactById(c.env.DB, appId, releaseId, body.artifact_id);
  if (!artifact) {
    return c.json({ error: "release artifact not found", code: "ARTIFACT_NOT_FOUND" }, 404);
  }
  const metadata = jsonObject(artifact.metadata_json);
  if (artifact.bundle_state !== "ready" || metadata.upload_state !== "ready") {
    return c.json({ error: "artifact is not sealed and ready", code: "STATE_CONFLICT" }, 409);
  }
  if (artifact.release_revision !== expectedRevision) {
    return c.json({ error: "release revision conflict", code: "VERSION_CONFLICT", current_revision: artifact.release_revision }, 409);
  }
  const receiptId = crypto.randomUUID();
  const actor = currentActor(c);
  const createdAt = Date.now();
  const receipt = {
    schema_version: 1,
    kind: "acceptance",
    receipt_id: receiptId,
    created_at: new Date(createdAt).toISOString(),
    artifact: receiptArtifact(artifact),
    source: receiptSource(artifact),
    signing: { upload_key_cert_sha256: artifact.upload_key_cert_sha256 },
    hands_acceptance: {
      verdict: body.verdict,
      matrix_ref: body.matrix_ref.trim(),
      verifier: actor,
    },
    actor,
    action: "accept",
    result: {
      status: body.verdict === "pass" ? "success" : "failed-closed",
      ...(body.verdict === "fail" ? { failure_reason: body.note?.trim() || "acceptance failed" } : {}),
    },
  };
  const inserted = await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO release_receipts
       (id, app_id, release_id, kind, verdict, artifact_id, artifact_sha256,
        artifact_size, package_name, source_commit, version_code, payload_json,
        created_by, created_at)
       SELECT ?1, ?2, ?3, 'acceptance', ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13
       FROM releases WHERE app_id = ?2 AND id = ?3 AND revision = ?14`,
    ).bind(
      receiptId, appId, releaseId, body.verdict, artifact.asset_id, artifact.file_hash,
      artifact.size_bytes, artifact.package_name, artifact.source_commit, artifact.version_code,
      JSON.stringify(receipt), actor, createdAt, expectedRevision,
    ),
    c.env.DB.prepare(
      `UPDATE releases SET revision = revision + 1, updated_at = ?1
       WHERE app_id = ?2 AND id = ?3 AND revision = ?4
         AND EXISTS (SELECT 1 FROM release_receipts WHERE id = ?5)`,
    ).bind(Date.now(), appId, releaseId, expectedRevision, receiptId),
  ]);
  if (Number(inserted[0]?.meta?.changes ?? 0) !== 1 || Number(inserted[1]?.meta?.changes ?? 0) !== 1) {
    return c.json({ error: "release revision conflict", code: "VERSION_CONFLICT" }, 409);
  }
  return c.json({ receipt_id: receiptId, kind: "acceptance", verdict: body.verdict, release_id: releaseId, artifact_id: artifact.asset_id }, 201);
}

export async function handleListReleaseReceipts(c: Context<{ Bindings: Env }>) {
  const appId = c.req.param("appId") ?? "";
  const releaseId = c.req.param("releaseId") ?? "";
  const result = await c.env.DB.prepare(
    `SELECT id, kind, verdict, artifact_id, artifact_sha256, artifact_size,
            package_name, source_commit, version_code, action, track,
            play_edit_id, payload_json, created_by, created_at
     FROM release_receipts WHERE app_id = ?1 AND release_id = ?2
     ORDER BY created_at ASC, rowid ASC`,
  ).bind(appId, releaseId).all();
  return c.json({ receipts: result.results.map((row) => ({ ...row, payload: jsonObject(String(row.payload_json)), payload_json: undefined })) });
}

async function hashStream(body: ReadableStream<Uint8Array>) {
  const hasher = sha256.create();
  let size = 0;
  const reader = body.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    size += value.byteLength;
    hasher.update(value);
  }
  return { size, sha256: bytesToHex(hasher.digest()) };
}

async function takeLock(db: D1Database, appId: string, row: ReleaseArtifactRow, operationId: string, actor: string) {
  await reclaimStalePlayEditLock(db, appId, row.package_name);
  try {
    // A store listing push holds its own package-scoped lock row
    // (play_store_listing_locks); one Hands-held Play edit per package at a time.
    const result = await db.prepare(
      `INSERT INTO play_edit_locks
       (app_id, package_name, release_id, operation_id, acquired_by, acquired_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6
       WHERE NOT EXISTS (SELECT 1 FROM play_store_listing_locks WHERE app_id = ?1 AND package_name = ?2)`,
    ).bind(appId, row.package_name, row.release_id, operationId, actor, Date.now()).run();
    return (result.meta?.changes ?? 0) === 1;
  } catch {
    return false;
  }
}

async function releaseLock(db: D1Database, operationId: string) {
  await db.prepare("DELETE FROM play_edit_locks WHERE operation_id = ?1").bind(operationId).run();
}

/**
 * Run the lock-holding part of a Play write, then release the lock.
 *
 * Workers cancel a request's outstanding work when the client disconnects. A Play
 * write that is still in flight when the CLI gives up can nonetheless commit on
 * Google's side; if this Worker is cancelled at that point, the receipt, the
 * distribution state, and the lock release are all lost. Registering the work with
 * waitUntil keeps it running past the disconnect (for the platform's grace period),
 * so a commit that lands shortly after the client left is still recorded and the
 * lock is still released.
 */
async function withPlayEditLock(c: AdminContext, operationId: string, run: () => Promise<Response>): Promise<Response> {
  const work = (async () => {
    try {
      return await run();
    } finally {
      await releaseLock(c.env.DB, operationId);
    }
  })();
  c.executionCtx.waitUntil(work.then(() => undefined, () => undefined));
  return work;
}

/**
 * Narrow an adapter-supplied cause to the fields a receipt may carry: identifiers,
 * each validated, plus Google's redacted message as `upstream`. Anything else is dropped rather than persisted: a
 * receipt is durable and outward-facing, so an unexpected key must not survive just
 * because some upstream chose to include it.
 */
type ReceiptProviderIdentifiers = {
  status?: string;
  http_code?: number;
  errors_reasons?: string[];
  details?: Array<{ type?: string; reason?: string; domain?: string }>;
};

function receiptCause(value: unknown): { stage: string; provider_cause: string; cause_source?: "structured" | "message"; provider_identifiers?: ReceiptProviderIdentifiers; upstream?: UpstreamDetail } | null {
  if (!value || typeof value !== "object") return null;
  const source = value as Record<string, unknown>;
  const pick = (field: string): string | null => {
    const raw = source[field];
    return typeof raw === "string" && IDENTIFIER_RE.test(raw) ? raw : null;
  };
  const stage = pick("stage");
  const provider_cause = pick("provider_cause");
  // Whether provider_cause came from a Google identifier or was inferred from the
  // message text. Without it a receipt cannot vouch for its own classification: a
  // guessed cause reads exactly like one Google stated. Bounded to the two values the
  // adapter emits rather than passed through as free text.
  const cause_source = source.cause_source === "structured" || source.cause_source === "message"
    ? source.cause_source
    : undefined;
  const provider_identifiers = receiptProviderIdentifiers(source.provider_identifiers);
  // Google's own words, re-redacted at this durable boundary (lib/upstream_error.ts).
  const upstream = upstreamFromPlayCause(source);
  if (!stage && !provider_cause && !provider_identifiers && !upstream) return null;
  return {
    ...(stage ? { stage } : {}),
    ...(provider_cause ? { provider_cause } : {}),
    ...(cause_source ? { cause_source } : {}),
    ...(provider_identifiers ? { provider_identifiers } : {}),
    ...(upstream ? { upstream } : {}),
  } as { stage: string; provider_cause: string; cause_source?: "structured" | "message"; provider_identifiers?: ReceiptProviderIdentifiers; upstream?: UpstreamDetail };
}

/** A google.rpc @type URL, e.g. type.googleapis.com/google.rpc.ErrorInfo. */
const PROVIDER_TYPE_RE = /^type\.googleapis\.com\/[A-Za-z][A-Za-z0-9._]{0,79}$/;
/** Same rule as the adapter: camelCase or UPPER_SNAKE only (no dots, hyphens, slashes). */
const PROVIDER_IDENTIFIER_RE = /^(?:[a-z][A-Za-z0-9]{0,63}|[A-Z][A-Z0-9_]{0,63})$/;
const PROVIDER_DOMAIN_RE = /^[a-z][a-z0-9-]{0,62}\.googleapis\.com$/;

/**
 * Re-validate the adapter's per-field Google identifiers before they are persisted:
 * the same "identifier, never prose" rule as stage/provider_cause, applied per field
 * so the receipt says where Google named the condition. Anything off-shape is dropped.
 */
function receiptProviderIdentifiers(value: unknown): ReceiptProviderIdentifiers | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const id = (raw: unknown, re = PROVIDER_IDENTIFIER_RE): string | undefined =>
    typeof raw === "string" && re.test(raw) ? raw : undefined;
  const out: ReceiptProviderIdentifiers = {};
  const status = id(v.status);
  if (status) out.status = status;
  if (typeof v.http_code === "number" && Number.isInteger(v.http_code) && v.http_code >= 100 && v.http_code <= 599) out.http_code = v.http_code;
  if (Array.isArray(v.errors_reasons)) {
    const reasons = v.errors_reasons.flatMap((r) => { const ok = id(r); return ok ? [ok] : []; }).slice(0, 8);
    if (reasons.length > 0) out.errors_reasons = reasons;
  }
  if (Array.isArray(v.details)) {
    const details = v.details.slice(0, 8).flatMap((item) => {
      if (!item || typeof item !== "object") return [];
      const d = item as Record<string, unknown>;
      const entry: { type?: string; reason?: string; domain?: string } = {};
      const type = id(d.type, PROVIDER_TYPE_RE);
      const reason = id(d.reason);
      const domain = id(d.domain, PROVIDER_DOMAIN_RE);
      if (type) entry.type = type;
      if (reason) entry.reason = reason;
      if (domain) entry.domain = domain;
      return Object.keys(entry).length > 0 ? [entry] : [];
    });
    if (details.length > 0) out.details = details;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** Google's identifiers: camelCase or UPPER_SNAKE, bounded length. */
const IDENTIFIER_RE = /^[A-Za-z][A-Za-z0-9._]{0,60}$/;
/** A Play language tag as Google returns it (en-US, fil, es-419); anything else is not recorded. */
const PLAY_LANGUAGE_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}$/;

async function failedPromotionReceipt(
  c: AdminContext,
  artifact: ReleaseArtifactRow,
  actor: string,
  track: PlayTrack,
  approvalNote: string,
  reason: string,
  details: unknown,
  options: {
    action?: "promote" | "send-for-review" | "release-notes" | "halt" | "resume";
    review?: Record<string, unknown>;
    releaseNotes?: Record<string, unknown>;
    notification?: Record<string, unknown>;
  } = {},
) {
  const id = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  const action = options.action ?? "promote";
  await insertReceipt(c.env.DB, {
    id, appId: c.req.param("appId") ?? "", releaseId: artifact.release_id,
    kind: "play-promotion", verdict: "failed-closed", artifact,
    action, track, notification: { ...options.notification, ...playFailureNotificationFields(details) }, payload: {
      schema_version: 1,
      kind: "play-promotion",
      receipt_id: id,
      created_at: createdAt,
      artifact: receiptArtifact(artifact),
      source: receiptSource(artifact),
      signing: { upload_key_cert_sha256: artifact.upload_key_cert_sha256 },
      actor,
      action,
      approvals: [{ approver: actor, at: createdAt, scope: `${track}: ${approvalNote}` }],
      ...(options.review ? { review: options.review } : {}),
      ...(options.releaseNotes ? { release_notes: options.releaseNotes } : {}),
      play: {
        edit_id: "failed-closed",
        track,
        play_version_code: artifact.version_code,
        api_readback: {
          package: artifact.package_name,
          version_code: artifact.version_code,
          track,
          sha256_match: false,
        },
      },
      result: {
        status: "failed-closed",
        failure_code: reason,
        failure_reason: `${reason}: ${JSON.stringify(details)}`,
      },
    }, actor,
  });
  c.executionCtx.waitUntil(enqueueRecentDeliveries(c.env).catch(() => 0));
  return id;
}

export async function handlePromotePlayDistribution(c: AdminContext) {
  const appId = c.req.param("appId") ?? "";
  const releaseId = c.req.param("releaseId") ?? "";
  let input: PlayPromotionInput;
  try {
    input = normalizePlayPromotionInput(await c.req.json<PlayPromotionInput>());
  } catch (error) {
    return fail(c, 400, { code: "gate_failed", gate: "permission", message: (error as Error).message });
  }
  const actorType = currentActorInfo(c).type;
  if (actorType !== "human" && actorType !== "agent") {
    return fail(c, 403, { code: "forbidden", gate: "permission", message: "Play promotion requires an authenticated human or agent publisher" });
  }
  const artifact = await getReleaseArtifact(c.env.DB, appId, releaseId);
  if (!artifact) return fail(c, 400, { code: "gate_failed", gate: "channel", message: "release does not contain an Android AAB" });
  if (artifact.release_revision !== input.expected_revision) {
    return fail(c, 409, { code: "version_conflict", gate: null, message: `release revision is ${artifact.release_revision}, not ${input.expected_revision}` });
  }
  const metadata = jsonObject(artifact.metadata_json);
  if (artifact.filetype !== "aab") return fail(c, 400, { code: "gate_failed", gate: "channel", message: "Google Play promotion accepts AAB only" });
  if (artifact.bundle_state !== "ready" || metadata.upload_state !== "ready" || metadata.verified_sha256 !== artifact.file_hash || metadata.verified_size_bytes !== artifact.size_bytes) {
    return fail(c, 400, { code: "gate_failed", gate: "immutable_binding", message: "AAB is not sealed to its declared exact bytes" });
  }
  const acceptance = await latestAcceptance(c.env.DB, appId, releaseId, artifact.asset_id);
  if (!acceptanceMatches(artifact, acceptance)) {
    return fail(c, 400, { code: "gate_failed", gate: "acceptance_receipt", message: "latest Hands acceptance receipt does not pass for the exact AAB" });
  }
  // Declared native debug symbols must be sealed to their exact bytes too; a
  // declared-but-unsealed zip fails closed instead of being silently skipped.
  const symbols = await getReleaseSymbols(c.env.DB, appId, releaseId, false);
  if (symbols.status === "ambiguous") {
    return fail(c, 400, { code: "gate_failed", gate: "deobfuscation_files", failure_code: "symbols_ambiguous", message: "release's build has multiple different native debug symbol archives" });
  }
  if (symbols.status === "unsealed") {
    return fail(c, 400, { code: "gate_failed", gate: "immutable_binding", failure_code: "symbols_not_sealed", message: "native debug symbols are not sealed to their declared exact bytes" });
  }
  const symbolsAsset = symbols.status === "found" ? symbols.asset : null;
  // Same rule for an attached R8/ProGuard mapping: present-but-unsealed fails closed.
  const mappingAsset = await getReleaseMapping(c.env.DB, appId, releaseId);
  if (mappingAsset && !sealed(mappingAsset)) {
    return fail(c, 400, { code: "gate_failed", gate: "immutable_binding", failure_code: "mapping_not_sealed", message: "R8/ProGuard mapping is not sealed to its declared exact bytes" });
  }
  if (mappingAsset && mappingAsset.size_bytes > PLAY_DEOBFUSCATION_MAX_BYTES) {
    return fail(c, 400, { code: "gate_failed", gate: "immutable_binding", failure_code: "mapping_too_large", message: `R8/ProGuard mapping is ${mappingAsset.size_bytes} bytes; Google Play accepts at most ${PLAY_DEOBFUSCATION_MAX_BYTES}` });
  }
  // Changelog -> Play releaseNotes, validated before any Play call or lock.
  let releaseNotes: PlayReleaseNotesResult;
  try {
    releaseNotes = playReleaseNotesFromChangelog(artifact.release_changelog);
  } catch (error) {
    if (!(error instanceof PlayReleaseNotesError)) throw error;
    return fail(c, 400, { code: "gate_failed", gate: "release_notes", failure_code: error.code, message: error.message });
  }
  const hold = await c.env.DB.prepare(
    "SELECT id FROM release_distribution_holds WHERE app_id = ?1 AND release_id = ?2 AND closed_at IS NULL LIMIT 1",
  ).bind(appId, releaseId).first();
  if (hold) return fail(c, 403, { code: "hold_active", gate: "live_hold", message: "release has an active distribution hold" });
  if (!c.env.PLAY_RELEASE_SERVICE) {
    return fail(c, 502, { code: "play_api_error", gate: null, message: "Google Play release service is not configured" });
  }
  const playService = c.env.PLAY_RELEASE_SERVICE;
  let binding;
  try {
    binding = await getGooglePlayBinding(c.env.DB, appId, c.env.PLAY_CRED_ENC_KEYS);
  } catch {
    return fail(c, 502, { code: "play_api_error", gate: "permission", message: "Google Play credentials are unavailable for this app" });
  }
  if (!binding || !hasGooglePlayConfiguration(binding) || binding.enabled !== 1 || binding.verification_state !== "verified") {
    return fail(c, 403, { code: "forbidden", gate: "permission", message: "Google Play must be bound, verified, and enabled for this app" });
  }
  if (binding.package_name !== artifact.package_name) {
    return fail(c, 400, { code: "gate_failed", gate: "immutable_binding", message: "AAB package does not match this app's Google Play binding" });
  }

  // This evidence is historical, not a current Play mapping readback. The separate
  // adapter RPC also requires the exact AAB to exist on the current binding.
  const priorMapping = mappingAsset ? await priorMappingReceipt(c.env.DB, appId, artifact, mappingAsset) : null;

  const actor = currentActor(c);
  const operationId = crypto.randomUUID();
  const notSentForReview = input.changes_not_sent_for_review === true;
  const cancelCodes = input.cancel_in_review_version_codes ?? null;
  // Failed receipts carry the requested review mode too; the webhook gains
  // action/review_requested only for the non-default mode.
  const promoteReceipt: { review: Record<string, unknown>; notification?: { action: string; review_requested: boolean } } = {
    review: { ...promotionReview(input), ...(cancelCodes ? { cancel_in_review_requested: cancelCodes } : {}) },
    ...(notSentForReview ? { notification: { action: "promote", review_requested: false } } : {}),
  };
  if (!(await takeLock(c.env.DB, appId, artifact, operationId, actor))) {
    return fail(c, 409, { code: "edit_conflict", gate: "edit_lock", message: "another Play edit is active for this package" });
  }
  return withPlayEditLock(c, operationId, async () => {
    let trackResult;
    try {
      trackResult = await playService.readTrackMaximum({
        credential: binding.credential,
        packageName: binding.package_name,
        tracks: binding.tracks,
        handsTrack: input.track,
      });
    } catch (error) {
      return fail(c, 502, { code: "play_api_error", gate: null, ...playAdapterFailureBody("Play track read request failed", error) });
    }
    if (!trackResult?.ok) {
      return fail(c, 502, { code: "play_api_error", gate: null, message: trackResult?.error?.message ?? "Play track read failed" });
    }
    const maxVersionCode = Number(trackResult.value.max_version_code);
    if (!Number.isSafeInteger(maxVersionCode) || maxVersionCode < 0) {
      return fail(c, 502, { code: "play_api_error", gate: null, message: "Play track read returned an invalid max_version_code" });
    }
    if (artifact.version_code <= maxVersionCode || artifact.version_code > 2_100_000_000) {
      return fail(c, 409, { code: "version_conflict", gate: "version_code", message: `artifact versionCode ${artifact.version_code} must be greater than Play ${input.track} max (${maxVersionCode}) and no greater than 2100000000` });
    }
    // Withdrawing a review is only done when the caller named exactly what is in
    // review now: a fresh read of every bound track, inside the edit lock.
    let inReviewBefore: Array<{ track: string; release_name: string; version_codes: number[] }> | null = null;
    if (cancelCodes) {
      const read = await readInReviewReleases(playService, binding, undefined, { db: c.env.DB });
      if (!read.ok && read.quota) {
        const resets = new Date(read.quota.reset_at).toISOString();
        return fail(c, 502, { code: "play_api_error", gate: "review_state", failure_code: "review_state_unreadable",
          reset_at: read.quota.reset_at,
          message: `Hands could not read which releases are in review: ${read.quota.source === "google"
            ? "Google Play says this app's hourly release-read quota is used up"
            : "this app's hourly Google Play release-read quota is used up in Hands' budget"}; it resets at ${resets}. Nothing was withdrawn. Try again after the reset.` });
      }
      if (!read.ok) {
        return fail(c, 502, { code: "play_api_error", gate: "review_state", failure_code: "review_state_unreadable",
          message: `Hands could not read which releases are in review (tracks: ${read.failed_tracks.join(", ")}); nothing was withdrawn. Try again in a minute.` });
      }
      // A release in review without versionCodes cannot be named, so it cannot be
      // withdrawn knowingly: refuse rather than withdraw it alongside the named one.
      const unnamed = read.releases.filter((release) => release.version_codes.length === 0);
      if (unnamed.length > 0) {
        return fail(c, 409, { code: "gate_failed", gate: "review_state", failure_code: "in_review_unnamed",
          message: `A release in review has no versionCode (${unnamed.map((r) => `${r.track} ${r.release_name}`.trim()).join("; ")}); withdraw it in Play Console. Nothing was withdrawn.` });
      }
      const actual = [...new Set(read.releases.flatMap((release) => release.version_codes))].sort((a, b) => a - b);
      const describe = (codes: number[]) => codes.length ? codes.join(", ") : "none";
      if (actual.length === 0) {
        return fail(c, 409, { code: "gate_failed", gate: "review_state", failure_code: "nothing_in_review",
          message: "No release is in review on the bound tracks; promote without --cancel-in-review. Store listing or form reviews are not visible to Hands." });
      }
      if (actual.join(",") !== cancelCodes.join(",")) {
        return fail(c, 409, { code: "gate_failed", gate: "review_state", failure_code: "in_review_mismatch",
          message: `In review now: ${describe(actual)} (${read.releases.map((r) => `${r.track} ${r.release_name}`.trim()).join("; ")}); requested to withdraw: ${describe(cancelCodes)}. Nothing was withdrawn.` });
      }
      inReviewBefore = read.releases;
      // Failed receipts written after this point (including a commit that failed
      // or timed out after Google may have applied it) record what was in review.
      promoteReceipt.review = { ...promoteReceipt.review, in_review_before: inReviewBefore };
    }
    const reserved = await c.env.DB.prepare(
      `UPDATE releases SET revision = revision + 1, updated_at = ?1
       WHERE app_id = ?2 AND id = ?3 AND revision = ?4`,
    ).bind(Date.now(), appId, releaseId, input.expected_revision).run();
    if (Number(reserved.meta?.changes ?? 0) !== 1) {
      return fail(c, 409, { code: "version_conflict", gate: null, message: "release changed before the Play edit was reserved" });
    }
    let object: R2ObjectBody | null;
    try {
      object = await c.env.APK_BUCKET.get(artifact.r2_key);
    } catch {
      const receiptId = await failedPromotionReceipt(c, artifact, actor, input.track, input.approval.note, "immutable_binding", { object_read: "failed" }, promoteReceipt);
      return fail(c, 400, { code: "gate_failed", gate: "immutable_binding", message: "stored AAB could not be read", receipt_id: receiptId });
    }
    if (!object || object.size !== artifact.size_bytes) {
      const receiptId = await failedPromotionReceipt(c, artifact, actor, input.track, input.approval.note, "immutable_binding", { object_size: object?.size ?? null }, promoteReceipt);
      return fail(c, 400, { code: "gate_failed", gate: "immutable_binding", message: "stored AAB size changed", receipt_id: receiptId });
    }
    let symbolsObject: R2ObjectBody | null = null;
    if (symbolsAsset) {
      try {
        symbolsObject = await c.env.APK_BUCKET.get(symbolsAsset.r2_key);
      } catch {
        const receiptId = await failedPromotionReceipt(c, artifact, actor, input.track, input.approval.note, "immutable_binding", { symbols_object_read: "failed" }, promoteReceipt);
        return fail(c, 400, { code: "gate_failed", gate: "immutable_binding", message: "stored native debug symbols could not be read", receipt_id: receiptId });
      }
      if (!symbolsObject || symbolsObject.size !== symbolsAsset.size_bytes) {
        const receiptId = await failedPromotionReceipt(c, artifact, actor, input.track, input.approval.note, "immutable_binding", { symbols_object_size: symbolsObject?.size ?? null }, promoteReceipt);
        return fail(c, 400, { code: "gate_failed", gate: "immutable_binding", message: "stored native debug symbols size changed", receipt_id: receiptId });
      }
    }
    let mappingObject: R2ObjectBody | null = null;
    if (mappingAsset && !priorMapping) {
      try {
        mappingObject = await c.env.APK_BUCKET.get(mappingAsset.r2_key);
      } catch {
        const receiptId = await failedPromotionReceipt(c, artifact, actor, input.track, input.approval.note, "immutable_binding", { mapping_object_read: "failed" }, promoteReceipt);
        return fail(c, 400, { code: "gate_failed", gate: "immutable_binding", message: "stored R8/ProGuard mapping could not be read", receipt_id: receiptId });
      }
      if (!mappingObject || mappingObject.size !== mappingAsset.size_bytes) {
        const receiptId = await failedPromotionReceipt(c, artifact, actor, input.track, input.approval.note, "immutable_binding", { mapping_object_size: mappingObject?.size ?? null }, promoteReceipt);
        return fail(c, 400, { code: "gate_failed", gate: "immutable_binding", message: "stored R8/ProGuard mapping size changed", receipt_id: receiptId });
      }
    }
    // This RPC does not consume the AAB, so verify the local bytes before the
    // adapter can commit any Play edit. The regular upload path hashes in parallel.
    let verifiedAab: { sha256: string; size: number } | null = null;
    if (priorMapping) {
      try {
        verifiedAab = await hashStream(object.body);
      } catch {
        const receiptId = await failedPromotionReceipt(c, artifact, actor, input.track, input.approval.note, "immutable_binding", { stream_read: "failed" }, promoteReceipt);
        return fail(c, 400, { code: "gate_failed", gate: "immutable_binding", message: "stored AAB stream could not be verified", receipt_id: receiptId });
      }
      if (verifiedAab.sha256 !== artifact.file_hash || verifiedAab.size !== artifact.size_bytes) {
        const receiptId = await failedPromotionReceipt(c, artifact, actor, input.track, input.approval.note, "immutable_binding", { actual: verifiedAab }, promoteReceipt);
        return fail(c, 400, { code: "gate_failed", gate: "immutable_binding", message: "streamed AAB did not match the accepted artifact", receipt_id: receiptId });
      }
    }
    const [hashBranch, uploadBranch]: [ReadableStream<Uint8Array> | null, ReadableStream<Uint8Array> | null] =
      priorMapping ? [null, null] : object.body.tee();
    const [symbolsHashBranch, symbolsUploadBranch] = symbolsObject ? symbolsObject.body.tee() : [null, null];
    const [mappingHashBranch, mappingUploadBranch] = mappingObject ? mappingObject.body.tee() : [null, null];
    const promoteInput = {
      credential: binding.credential,
      packageName: binding.package_name,
      tracks: binding.tracks,
      handsTrack: input.track,
      versionCode: artifact.version_code,
      expectedSha256: artifact.file_hash,
      expectedSize: artifact.size_bytes,
      rolloutPercent: input.rollout_percent ?? 100,
      operationId,
      symbols: symbolsAsset ? { expectedSha256: symbolsAsset.file_hash, expectedSize: symbolsAsset.size_bytes } : null,
      mapping: mappingAsset && !priorMapping ? { expectedSha256: mappingAsset.file_hash, expectedSize: mappingAsset.size_bytes } : null,
      releaseNotes: releaseNotes.present && releaseNotes.notes.length > 0 ? releaseNotes.notes : null,
      // Sent only when requested, so the default RPC input is unchanged.
      ...(notSentForReview ? { changesNotSentForReview: true } : {}),
      ...(cancelCodes ? { cancelInReview: true } : {}),
    };
    const uploadResponsePromise = Promise.resolve().then(() => {
      const adapter = c.env.PLAY_RELEASE_SERVICE!;
      if (priorMapping) {
        if (!adapter.promoteWithPriorMapping) throw new Error("adapter does not support verified prior mapping");
        return adapter.promoteWithPriorMapping(promoteInput, symbolsUploadBranch);
      }
      return adapter.promote(promoteInput, uploadBranch!, symbolsUploadBranch, mappingUploadBranch);
    });
    const [localResult, symbolsLocalResult, mappingLocalResult, uploadResult] = await Promise.allSettled([
      verifiedAab ? Promise.resolve(verifiedAab) : hashStream(hashBranch!),
      symbolsHashBranch ? hashStream(symbolsHashBranch) : null,
      mappingHashBranch ? hashStream(mappingHashBranch) : null,
      uploadResponsePromise,
    ]);
    if (localResult.status === "rejected") {
      const receiptId = await failedPromotionReceipt(c, artifact, actor, input.track, input.approval.note, "immutable_binding", { stream_read: "failed" }, promoteReceipt);
      return fail(c, 400, { code: "gate_failed", gate: "immutable_binding", message: "stored AAB stream could not be verified", receipt_id: receiptId });
    }
    if (symbolsAsset && symbolsLocalResult.status === "rejected") {
      const receiptId = await failedPromotionReceipt(c, artifact, actor, input.track, input.approval.note, "immutable_binding", { symbols_stream_read: "failed" }, promoteReceipt);
      return fail(c, 400, { code: "gate_failed", gate: "immutable_binding", message: "stored native debug symbols stream could not be verified", receipt_id: receiptId });
    }
    if (mappingAsset && mappingLocalResult.status === "rejected") {
      const receiptId = await failedPromotionReceipt(c, artifact, actor, input.track, input.approval.note, "immutable_binding", { mapping_stream_read: "failed" }, promoteReceipt);
      return fail(c, 400, { code: "gate_failed", gate: "immutable_binding", message: "stored R8/ProGuard mapping stream could not be verified", receipt_id: receiptId });
    }
    if (uploadResult.status === "rejected") {
      const failure = playAdapterFailureBody("Play edit request failed", uploadResult.reason);
      const receiptId = await failedPromotionReceipt(c, artifact, actor, input.track, input.approval.note, "play_api_error", { request: "failed", failure_code: failure.failure_code }, promoteReceipt);
      return fail(c, 502, { code: "play_api_error", gate: null, ...failure, receipt_id: receiptId });
    }
    const local = localResult.value;
    const uploadResponse = uploadResult.value;
    if (local.sha256 !== artifact.file_hash || local.size !== artifact.size_bytes) {
      const receiptId = await failedPromotionReceipt(c, artifact, actor, input.track, input.approval.note, "immutable_binding", { actual: local }, promoteReceipt);
      return fail(c, 400, { code: "gate_failed", gate: "immutable_binding", message: "streamed AAB did not match the accepted artifact", receipt_id: receiptId });
    }
    if (symbolsAsset) {
      const symbolsLocal = symbolsLocalResult.status === "fulfilled" ? symbolsLocalResult.value : null;
      if (!symbolsLocal || symbolsLocal.sha256 !== symbolsAsset.file_hash || symbolsLocal.size !== symbolsAsset.size_bytes) {
        const receiptId = await failedPromotionReceipt(c, artifact, actor, input.track, input.approval.note, "immutable_binding", { symbols_actual: symbolsLocal }, promoteReceipt);
        return fail(c, 400, { code: "gate_failed", gate: "immutable_binding", message: "streamed native debug symbols did not match the accepted artifact", receipt_id: receiptId });
      }
    }
    if (mappingAsset && !priorMapping) {
      const mappingLocal = mappingLocalResult.status === "fulfilled" ? mappingLocalResult.value : null;
      if (!mappingLocal || mappingLocal.sha256 !== mappingAsset.file_hash || mappingLocal.size !== mappingAsset.size_bytes) {
        const receiptId = await failedPromotionReceipt(c, artifact, actor, input.track, input.approval.note, "immutable_binding", { mapping_actual: mappingLocal }, promoteReceipt);
        return fail(c, 400, { code: "gate_failed", gate: "immutable_binding", message: "streamed R8/ProGuard mapping did not match the accepted artifact", receipt_id: receiptId });
      }
    }
    if (!uploadResponse?.ok) {
      // Carry the adapter's classified cause into the receipt. The log line is not
      // reachable by everyone who can read a receipt, so the cause has to travel
      // with the failure itself: whoever triggers the next one can see why without
      // needing observability scope on someone else's machine.
      //
      // The RECEIPT is the outward-facing surface, so the guard belongs here and not
      // only in the adapter: pick the two known fields and validate each shape, so a
      // future adapter field cannot ride into a receipt just by being returned.
      // No cast: the adapter's AdapterResult now DECLARES `cause`, so a rename or
      // reshape upstream fails to compile here instead of silently stopping the
      // receipt from carrying it.
      const cause = receiptCause(uploadResponse.error.cause);
      const errorCode = uploadResponse?.error?.code ?? "unknown";
      const receiptId = await failedPromotionReceipt(c, artifact, actor, input.track, input.approval.note, "play_api_error", {
        code: errorCode,
        ...(cause ? { cause } : {}),
      }, promoteReceipt);
      // Edit-state codes come only from the changes_not_sent_for_review path (the
      // adapter classifies its commit); a default promote keeps today's mapping.
      if (errorCode === "play_edit_in_review" || errorCode === "play_changes_not_sent_for_review" || errorCode === "play_review_not_managed") {
        return fail(c, 409, { code: "edit_in_review", gate: null, failure_code: errorCode, message: uploadResponse.error.message, receipt_id: receiptId, ...withPlayUpstream(uploadResponse.error) });
      }
      if (errorCode === "play_edit_state_unknown") {
        return fail(c, 502, { code: "edit_state_unknown", gate: null, failure_code: errorCode, message: uploadResponse.error.message, receipt_id: receiptId, ...withPlayUpstream(uploadResponse.error) });
      }
      if (errorCode === "play_bundle_not_on_play" || errorCode === "aab_integrity_mismatch") {
        return fail(c, 409, { code: "gate_failed", gate: "immutable_binding", failure_code: errorCode, message: uploadResponse.error.message, receipt_id: receiptId, ...withPlayUpstream(uploadResponse.error) });
      }
      // Upload-protocol failures of a deobfuscation file (resumable session, 413, an
      // interrupted or incomplete transfer) keep their specific code for the caller.
      if (PLAY_UPLOAD_FAILURE_CODES.has(errorCode)) {
        return fail(c, 502, { code: "play_api_error", gate: null, failure_code: errorCode, message: uploadResponse.error.message, receipt_id: receiptId, ...withPlayUpstream(uploadResponse.error) });
      }
      return fail(c, 502, { code: "play_api_error", gate: null, message: uploadResponse?.error?.message ?? "Play edit failed", receipt_id: receiptId, ...withPlayUpstream(uploadResponse.error) });
    }
    const readback: PlayReadback = uploadResponse.value;
    if (priorMapping && (uploadResponse.value.confirmed_existing_bundle !== true || uploadResponse.value.bundle_uploaded !== false)) {
      const receiptId = await failedPromotionReceipt(c, artifact, actor, input.track, input.approval.note, "play_readback_mismatch", { existing_bundle: "not_confirmed" }, promoteReceipt);
      return fail(c, 502, { code: "play_api_error", gate: "immutable_binding", message: "Play adapter did not confirm the existing exact bundle", receipt_id: receiptId });
    }
    if (!playReadbackMatches(artifact, input.track, readback)) {
      const receiptId = await failedPromotionReceipt(c, artifact, actor, input.track, input.approval.note, "play_readback_mismatch", { readback }, promoteReceipt);
      return fail(c, 502, { code: "play_api_error", gate: "immutable_binding", message: "Play readback did not match package/version/track/SHA-256", receipt_id: receiptId });
    }
    const reported = uploadResponse.value as {
      deobfuscation_files?: AdapterDeobfuscationFile[];
      release_notes_languages?: unknown;
      changes_not_sent_for_review?: unknown;
      cancelled_in_review?: unknown;
    };
    // An adapter older than the flag omits the field: recorded as not acknowledged.
    const review = {
      ...promotionReview(input, notSentForReview ? reported.changes_not_sent_for_review ?? false : undefined),
      // What was in review right before the commit, and whether the adapter
      // confirmed committing with CANCEL_IN_REVIEW_AND_SUBMIT.
      ...(cancelCodes ? {
        cancel_in_review_requested: cancelCodes,
        in_review_before: inReviewBefore,
        cancelled_in_review: reported.cancelled_in_review === true,
      } : {}),
    };
    const reportedFiles = Array.isArray(reported.deobfuscation_files) ? reported.deobfuscation_files : undefined;
    const receiptId = crypto.randomUUID();
    await insertReceipt(c.env.DB, {
      id: receiptId, appId, releaseId, kind: "play-promotion", verdict: "success",
      artifact, action: "promote", track: input.track, editId: readback.edit_id,
      ...(notSentForReview ? { notification: { action: "promote", review_requested: review.requested } } : {}),
      payload: {
        schema_version: 1,
        kind: "play-promotion",
        receipt_id: receiptId,
        created_at: new Date().toISOString(),
        artifact: receiptArtifact(artifact),
        source: receiptSource(artifact),
        signing: { upload_key_cert_sha256: artifact.upload_key_cert_sha256 },
        actor,
        action: "promote",
        approvals: [{ approver: actor, at: new Date().toISOString(), scope: input.track }],
        // Google exposes no post-commit GET for deobfuscation files; the only
        // provider acknowledgement is the upload response, checked by the adapter
        // against the requested symbolType. Recorded from what the adapter
        // reported: uploaded, rejected (with the provider's identifiers), or not
        // acknowledged. A skipped mapping cites its historical upload receipt;
        // the current Play bundle check does not establish the mapping's state.
        symbols: symbolsAsset
          ? receiptDeobfuscationFile(symbolsAsset, "nativeCode", reportedFiles)
          : symbols.status === "missing" && symbols.attachedPresent
            ? { present: true, uploaded: false, skipped_reason: "attached_native_requires_explicit_selection" }
            : { present: false, uploaded: false, skipped_reason: "no_symbols_asset" },
        mapping: mappingAsset
          ? priorMapping
            ? { present: true, sha256: mappingAsset.file_hash, size_bytes: mappingAsset.size_bytes,
                uploaded: false, attempt: "skipped_prior_receipt", prior_receipt_id: priorMapping.id,
                provider_ack: null, post_commit_get: false }
            : receiptDeobfuscationFile(mappingAsset, "proguard", reportedFiles)
          : { present: false, uploaded: false, skipped_reason: "no_mapping_asset" },
        release_notes: receiptReleaseNotes(releaseNotes, reported.release_notes_languages),
        review,
        play: {
          edit_id: readback.edit_id,
          track: input.track,
          rollout_percent: input.rollout_percent ?? 100,
          // Version dimension only: says nothing about the deobfuscation files above.
          ...(typeof (reported as { bundle_uploaded?: unknown }).bundle_uploaded === "boolean"
            ? { bundle_uploaded: (reported as { bundle_uploaded: boolean }).bundle_uploaded } : {}),
          play_version_code: artifact.version_code,
          api_readback: {
            package: readback.package_name,
            version_code: readback.version_code,
            track: readback.track,
            sha256_match: true,
          },
        },
        result: { status: "success" },
      },
      actor,
    });
    c.executionCtx.waitUntil(enqueueRecentDeliveries(c.env).catch(() => 0));
    await c.env.DB.prepare(
      `INSERT INTO play_distribution_state
       (app_id, release_id, package_name, track, version_code, rollout_percent,
        state, last_edit_id, last_receipt_id, revision, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'active', ?7, ?8, 1, ?9)
       ON CONFLICT(app_id, release_id) DO UPDATE SET
         package_name = excluded.package_name, track = excluded.track,
         version_code = excluded.version_code, rollout_percent = excluded.rollout_percent,
         state = excluded.state, last_edit_id = excluded.last_edit_id,
         last_receipt_id = excluded.last_receipt_id,
         revision = play_distribution_state.revision + 1, updated_at = excluded.updated_at`,
    ).bind(
      appId, releaseId, artifact.package_name, input.track, artifact.version_code,
      input.rollout_percent ?? 100, readback.edit_id, receiptId, Date.now(),
    ).run();
    return c.json({
      receipt_id: receiptId, edit_id: readback.edit_id, track: input.track, version_code: artifact.version_code, revision: input.expected_revision + 1,
      // Only with the flag, so the default response is unchanged.
      ...(notSentForReview || cancelCodes ? { review } : {}),
    });
  });
}

/**
 * Send this release's pending Play changes for review.
 *
 * Step two of the two-step flow: promote with changes_not_sent_for_review saves
 * the release on Play without review (e.g. while another release is in review);
 * this commits an empty edit WITHOUT changesNotSentForReview, always with
 * ERROR_IF_IN_REVIEW -- Hands never cancels a review in progress. Before the
 * commit the adapter checks that Play holds the accepted AAB (sha256) for this
 * versionCode and that the requested track carries it; it records the release
 * lifecycle before/after as evidence (Google does not document whether such a
 * commit submits changes saved earlier without review; the lifecycle shows it).
 *
 * Same gates as promote minus the upload ones: authenticated human/agent
 * publisher (route role + actor type), expected_revision CAS, sealed + accepted
 * AAB, a Hands promotion of this versionCode to this track, no live hold, a
 * verified/enabled binding for the AAB's package, and the package-scoped Play
 * edit lock (play_edit_locks, exclusive with play_store_listing_locks). Every
 * adapter outcome writes an immutable play-promotion receipt with
 * action "send-for-review" (release_receipts.kind is CHECK-constrained; reusing
 * the kind with an action avoids a migration).
 */
export async function handleSendPlayDistributionForReview(c: AdminContext) {
  const appId = c.req.param("appId") ?? "";
  const releaseId = c.req.param("releaseId") ?? "";
  let input: PlaySendForReviewInput;
  try {
    input = normalizePlaySendForReviewInput(await c.req.json<PlaySendForReviewInput>());
  } catch (error) {
    return fail(c, 400, { code: "gate_failed", gate: "permission", message: (error as Error).message });
  }
  const actorType = currentActorInfo(c).type;
  if (actorType !== "human" && actorType !== "agent") {
    return fail(c, 403, { code: "forbidden", gate: "permission", message: "Sending a Play release for review requires an authenticated human or agent publisher" });
  }
  const artifact = await getReleaseArtifact(c.env.DB, appId, releaseId);
  if (!artifact) return fail(c, 400, { code: "gate_failed", gate: "channel", message: "release does not contain an Android AAB" });
  if (artifact.release_revision !== input.expected_revision) {
    return fail(c, 409, { code: "version_conflict", gate: null, message: `release revision is ${artifact.release_revision}, not ${input.expected_revision}` });
  }
  const metadata = jsonObject(artifact.metadata_json);
  if (artifact.bundle_state !== "ready" || metadata.upload_state !== "ready" || metadata.verified_sha256 !== artifact.file_hash || metadata.verified_size_bytes !== artifact.size_bytes) {
    return fail(c, 400, { code: "gate_failed", gate: "immutable_binding", message: "AAB is not sealed to its declared exact bytes" });
  }
  const acceptance = await latestAcceptance(c.env.DB, appId, releaseId, artifact.asset_id);
  if (!acceptanceMatches(artifact, acceptance)) {
    return fail(c, 400, { code: "gate_failed", gate: "acceptance_receipt", message: "latest Hands acceptance receipt does not pass for the exact AAB" });
  }
  // Only what Hands itself put on this track: never send unrelated changes blind.
  const state = await c.env.DB.prepare(
    "SELECT track, version_code FROM play_distribution_state WHERE app_id = ?1 AND release_id = ?2",
  ).bind(appId, releaseId).first<{ track: string; version_code: number }>();
  if (!state || state.track !== input.track || state.version_code !== artifact.version_code) {
    return fail(c, 400, { code: "gate_failed", gate: "channel", failure_code: "not_promoted_to_track", message: `release versionCode ${artifact.version_code} has not been promoted to ${input.track} through Hands` });
  }
  const hold = await c.env.DB.prepare(
    "SELECT id FROM release_distribution_holds WHERE app_id = ?1 AND release_id = ?2 AND closed_at IS NULL LIMIT 1",
  ).bind(appId, releaseId).first();
  if (hold) return fail(c, 403, { code: "hold_active", gate: "live_hold", message: "release has an active distribution hold" });
  if (!c.env.PLAY_RELEASE_SERVICE) {
    return fail(c, 502, { code: "play_api_error", gate: null, message: "Google Play release service is not configured" });
  }
  const playService = c.env.PLAY_RELEASE_SERVICE;
  let binding;
  try {
    binding = await getGooglePlayBinding(c.env.DB, appId, c.env.PLAY_CRED_ENC_KEYS);
  } catch {
    return fail(c, 502, { code: "play_api_error", gate: "permission", message: "Google Play credentials are unavailable for this app" });
  }
  if (!binding || !hasGooglePlayConfiguration(binding) || binding.enabled !== 1 || binding.verification_state !== "verified") {
    return fail(c, 403, { code: "forbidden", gate: "permission", message: "Google Play must be bound, verified, and enabled for this app" });
  }
  if (binding.package_name !== artifact.package_name) {
    return fail(c, 400, { code: "gate_failed", gate: "immutable_binding", message: "AAB package does not match this app's Google Play binding" });
  }

  const actor = currentActor(c);
  const operationId = crypto.randomUUID();
  const options = {
    action: "send-for-review" as const,
    review: { requested: true, changes_not_sent_for_review: false, changes_in_review_behavior: "ERROR_IF_IN_REVIEW" },
    notification: { action: "send-for-review", review_requested: true },
  };
  if (!(await takeLock(c.env.DB, appId, artifact, operationId, actor))) {
    return fail(c, 409, { code: "edit_conflict", gate: "edit_lock", message: "another Play edit is active for this package" });
  }
  return withPlayEditLock(c, operationId, async () => {
    const reserved = await c.env.DB.prepare(
      `UPDATE releases SET revision = revision + 1, updated_at = ?1
       WHERE app_id = ?2 AND id = ?3 AND revision = ?4`,
    ).bind(Date.now(), appId, releaseId, input.expected_revision).run();
    if (Number(reserved.meta?.changes ?? 0) !== 1) {
      return fail(c, 409, { code: "version_conflict", gate: null, message: "release changed before the Play edit was reserved" });
    }
    let reply;
    // The adapter lists the track's releases before and after the commit
    // (lifecycle evidence). Hands cannot gate those calls, so it counts them:
    // two when the operation completed, one when it stopped after the first.
    const countLifecycleReads = (cost: number) =>
      record(c.env.DB, PLAY_RELEASES_LIST, binding.package_name, cost, Date.now()).catch(() => undefined);
    try {
      reply = await playService.sendForReview({
        credential: binding.credential,
        packageName: binding.package_name,
        tracks: binding.tracks,
        handsTrack: input.track,
        versionCode: artifact.version_code,
        expectedSha256: artifact.file_hash,
        operationId,
      });
    } catch (error) {
      await countLifecycleReads(1);
      const failure = playAdapterFailureBody("Play send-for-review request failed", error);
      const receiptId = await failedPromotionReceipt(c, artifact, actor, input.track, input.approval.note, "play_api_error", { request: "failed", failure_code: failure.failure_code }, options);
      return fail(c, 502, { code: "play_api_error", gate: null, ...failure, receipt_id: receiptId });
    }
    await countLifecycleReads(reply?.ok ? 2 : 1);
    if (!reply?.ok) {
      const code = typeof reply?.error?.code === "string" && IDENTIFIER_RE.test(reply.error.code) ? reply.error.code : "unknown";
      const cause = receiptCause(reply?.error?.cause);
      const receiptId = await failedPromotionReceipt(c, artifact, actor, input.track, input.approval.note, "play_api_error", {
        code,
        ...(cause ? { cause } : {}),
      }, options);
      const message = reply?.error?.message ?? "Play send-for-review failed";
      if (code === "play_edit_in_review" || code === "play_changes_not_sent_for_review" || code === "play_review_not_managed") {
        return fail(c, 409, { code: "edit_in_review", gate: null, failure_code: code, message, receipt_id: receiptId, ...withPlayUpstream(reply?.error) });
      }
      if (code === "play_edit_state_unknown" || code === "play_commit_ambiguous") {
        return fail(c, 502, { code: "edit_state_unknown", gate: null, failure_code: code, message, receipt_id: receiptId, ...withPlayUpstream(reply?.error) });
      }
      if (code === "play_release_not_on_track" || code === "play_bundle_not_on_play" || code === "aab_integrity_mismatch") {
        return fail(c, 409, { code: "gate_failed", gate: "immutable_binding", failure_code: code, message, receipt_id: receiptId, ...withPlayUpstream(reply?.error) });
      }
      return fail(c, 502, { code: "play_api_error", gate: null, failure_code: code, message, receipt_id: receiptId, ...withPlayUpstream(reply?.error) });
    }
    const value = reply.value;
    const readback: PlayReadback = {
      edit_id: value.edit_id, package_name: value.package_name, version_code: value.version_code,
      track: value.track, sha256: value.sha256,
    };
    if (typeof value.edit_id !== "string" || !value.edit_id || !playReadbackMatches(artifact, input.track, readback)) {
      const receiptId = await failedPromotionReceipt(c, artifact, actor, input.track, input.approval.note, "play_readback_mismatch", { readback }, options);
      return fail(c, 502, { code: "play_api_error", gate: "immutable_binding", message: "Play send-for-review answer did not match package/version/track/SHA-256", receipt_id: receiptId });
    }
    const review = {
      ...options.review,
      lifecycle_before: lifecycleState(value.lifecycle_before),
      lifecycle_after: lifecycleState(value.lifecycle_after),
    };
    const trackStatus = value.track_release?.status;
    const receiptId = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    await insertReceipt(c.env.DB, {
      id: receiptId, appId, releaseId, kind: "play-promotion", verdict: "success",
      artifact, action: "send-for-review", track: input.track, editId: value.edit_id,
      notification: options.notification,
      payload: {
        schema_version: 1,
        kind: "play-promotion",
        receipt_id: receiptId,
        created_at: createdAt,
        artifact: receiptArtifact(artifact),
        source: receiptSource(artifact),
        signing: { upload_key_cert_sha256: artifact.upload_key_cert_sha256 },
        actor,
        action: "send-for-review",
        approvals: [{ approver: actor, at: createdAt, scope: `${input.track}: ${input.approval.note}` }],
        review,
        play: {
          edit_id: value.edit_id,
          track: input.track,
          play_version_code: artifact.version_code,
          // The track release found in the edit before the commit (Google's status enum only).
          track_release: {
            status: typeof trackStatus === "string" && IDENTIFIER_RE.test(trackStatus) ? trackStatus : null,
            user_fraction: typeof value.track_release?.user_fraction === "number" ? value.track_release.user_fraction : null,
          },
          api_readback: {
            package: value.package_name,
            version_code: value.version_code,
            track: value.track,
            sha256_match: true,
          },
        },
        result: { status: "success" },
      },
      actor,
    });
    c.executionCtx.waitUntil(enqueueRecentDeliveries(c.env).catch(() => 0));
    return c.json({
      receipt_id: receiptId,
      edit_id: value.edit_id,
      track: input.track,
      version_code: artifact.version_code,
      revision: input.expected_revision + 1,
      review,
    });
  });
}

/**
 * Replace the Google Play release notes ("What's new") of a release Hands already
 * put on a track, from the release's changelog.
 *
 * promote is the only other way notes reach Play, and it cannot help once a
 * versionCode is on the track: it refuses a versionCode that is not above the
 * track maximum, and halting a release would pull it rather than fix its notes. This edits the
 * track release that carries the versionCode in place: same versionCodes, status,
 * userFraction and country targeting, other releases untouched; only its
 * releaseNotes become the changelog's (mapped exactly as promote maps them).
 *
 * Same gates as send-for-review, plus the release_notes gate: the changelog must
 * be a JSON language object yielding at least one Play language (400
 * failure_code no_release_notes otherwise, before any Play call). Commit is
 * ERROR_IF_IN_REVIEW without changesNotSentForReview: Google reviews the change,
 * and another change in review is a 409 edit_in_review, never cancelled. The
 * adapter reads the track back after the commit. Every adapter outcome writes a
 * play-promotion receipt with action "release-notes"; play_distribution_state is
 * not touched (track and rollout do not change).
 */
export async function handleUpdatePlayReleaseNotes(c: AdminContext) {
  const appId = c.req.param("appId") ?? "";
  const releaseId = c.req.param("releaseId") ?? "";
  let input: PlaySendForReviewInput;
  try {
    input = normalizePlaySendForReviewInput(await c.req.json<PlaySendForReviewInput>());
  } catch (error) {
    return fail(c, 400, { code: "gate_failed", gate: "permission", message: (error as Error).message });
  }
  const actorType = currentActorInfo(c).type;
  if (actorType !== "human" && actorType !== "agent") {
    return fail(c, 403, { code: "forbidden", gate: "permission", message: "Updating Play release notes requires an authenticated human or agent publisher" });
  }
  const artifact = await getReleaseArtifact(c.env.DB, appId, releaseId);
  if (!artifact) return fail(c, 400, { code: "gate_failed", gate: "channel", message: "release does not contain an Android AAB" });
  if (artifact.release_revision !== input.expected_revision) {
    return fail(c, 409, { code: "version_conflict", gate: null, message: `release revision is ${artifact.release_revision}, not ${input.expected_revision}` });
  }
  const metadata = jsonObject(artifact.metadata_json);
  if (artifact.bundle_state !== "ready" || metadata.upload_state !== "ready" || metadata.verified_sha256 !== artifact.file_hash || metadata.verified_size_bytes !== artifact.size_bytes) {
    return fail(c, 400, { code: "gate_failed", gate: "immutable_binding", message: "AAB is not sealed to its declared exact bytes" });
  }
  const acceptance = await latestAcceptance(c.env.DB, appId, releaseId, artifact.asset_id);
  if (!acceptanceMatches(artifact, acceptance)) {
    return fail(c, 400, { code: "gate_failed", gate: "acceptance_receipt", message: "latest Hands acceptance receipt does not pass for the exact AAB" });
  }
  // Only a release Hands itself put on this track.
  const state = await c.env.DB.prepare(
    "SELECT track, version_code FROM play_distribution_state WHERE app_id = ?1 AND release_id = ?2",
  ).bind(appId, releaseId).first<{ track: string; version_code: number }>();
  if (!state || state.track !== input.track || state.version_code !== artifact.version_code) {
    return fail(c, 400, { code: "gate_failed", gate: "channel", failure_code: "not_promoted_to_track", message: `release versionCode ${artifact.version_code} has not been promoted to ${input.track} through Hands` });
  }
  let releaseNotes: PlayReleaseNotesResult;
  try {
    releaseNotes = playReleaseNotesFromChangelog(artifact.release_changelog);
  } catch (error) {
    if (!(error instanceof PlayReleaseNotesError)) throw error;
    return fail(c, 400, { code: "gate_failed", gate: "release_notes", failure_code: error.code, message: error.message });
  }
  if (!releaseNotes.present || releaseNotes.notes.length === 0) {
    const reason = releaseNotes.present ? "no_supported_language" : releaseNotes.reason;
    return fail(c, 400, {
      code: "gate_failed", gate: "release_notes", failure_code: "no_release_notes",
      message: `release changelog yields no Google Play release notes (${reason}); write it as a language object first, e.g. hands releases update --changelog-file zh=zh.md --changelog-file en=en.md`,
    });
  }
  const hold = await c.env.DB.prepare(
    "SELECT id FROM release_distribution_holds WHERE app_id = ?1 AND release_id = ?2 AND closed_at IS NULL LIMIT 1",
  ).bind(appId, releaseId).first();
  if (hold) return fail(c, 403, { code: "hold_active", gate: "live_hold", message: "release has an active distribution hold" });
  if (!c.env.PLAY_RELEASE_SERVICE) {
    return fail(c, 502, { code: "play_api_error", gate: null, message: "Google Play release service is not configured" });
  }
  const playService = c.env.PLAY_RELEASE_SERVICE;
  if (typeof playService.updateReleaseNotes !== "function") {
    return fail(c, 502, { code: "play_api_error", gate: null, message: "Google Play release service does not support updating release notes yet; deploy the Play adapter first" });
  }
  let binding;
  try {
    binding = await getGooglePlayBinding(c.env.DB, appId, c.env.PLAY_CRED_ENC_KEYS);
  } catch {
    return fail(c, 502, { code: "play_api_error", gate: "permission", message: "Google Play credentials are unavailable for this app" });
  }
  if (!binding || !hasGooglePlayConfiguration(binding) || binding.enabled !== 1 || binding.verification_state !== "verified") {
    return fail(c, 403, { code: "forbidden", gate: "permission", message: "Google Play must be bound, verified, and enabled for this app" });
  }
  if (binding.package_name !== artifact.package_name) {
    return fail(c, 400, { code: "gate_failed", gate: "immutable_binding", message: "AAB package does not match this app's Google Play binding" });
  }

  const actor = currentActor(c);
  const operationId = crypto.randomUUID();
  const options = {
    action: "release-notes" as const,
    releaseNotes: receiptReleaseNotes(releaseNotes, []),
    notification: { action: "release-notes" },
  };
  if (!(await takeLock(c.env.DB, appId, artifact, operationId, actor))) {
    return fail(c, 409, { code: "edit_conflict", gate: "edit_lock", message: "another Play edit is active for this package" });
  }
  return withPlayEditLock(c, operationId, async () => {
    const reserved = await c.env.DB.prepare(
      `UPDATE releases SET revision = revision + 1, updated_at = ?1
       WHERE app_id = ?2 AND id = ?3 AND revision = ?4`,
    ).bind(Date.now(), appId, releaseId, input.expected_revision).run();
    if (Number(reserved.meta?.changes ?? 0) !== 1) {
      return fail(c, 409, { code: "version_conflict", gate: null, message: "release changed before the Play edit was reserved" });
    }
    let reply;
    try {
      reply = await playService.updateReleaseNotes!({
        credential: binding.credential,
        packageName: binding.package_name,
        tracks: binding.tracks,
        handsTrack: input.track,
        versionCode: artifact.version_code,
        expectedSha256: artifact.file_hash,
        operationId,
        releaseNotes: releaseNotes.notes,
      });
    } catch (error) {
      const failure = playAdapterFailureBody("Play release notes request failed", error);
      const receiptId = await failedPromotionReceipt(c, artifact, actor, input.track, input.approval.note, "play_api_error", { request: "failed", failure_code: failure.failure_code }, options);
      return fail(c, 502, { code: "play_api_error", gate: null, ...failure, receipt_id: receiptId });
    }
    if (!reply?.ok) {
      const code = typeof reply?.error?.code === "string" && IDENTIFIER_RE.test(reply.error.code) ? reply.error.code : "unknown";
      const cause = receiptCause(reply?.error?.cause);
      const receiptId = await failedPromotionReceipt(c, artifact, actor, input.track, input.approval.note, "play_api_error", {
        code,
        ...(cause ? { cause } : {}),
      }, options);
      const message = reply?.error?.message ?? "Play release notes update failed";
      if (code === "play_edit_in_review" || code === "play_changes_not_sent_for_review" || code === "play_review_not_managed") {
        return fail(c, 409, { code: "edit_in_review", gate: null, failure_code: code, message, receipt_id: receiptId, ...withPlayUpstream(reply?.error) });
      }
      if (code === "play_edit_state_unknown" || code === "play_commit_ambiguous") {
        return fail(c, 502, { code: "edit_state_unknown", gate: null, failure_code: code, message, receipt_id: receiptId, ...withPlayUpstream(reply?.error) });
      }
      if (code === "play_release_not_on_track" || code === "play_bundle_not_on_play" || code === "aab_integrity_mismatch") {
        return fail(c, 409, { code: "gate_failed", gate: "immutable_binding", failure_code: code, message, receipt_id: receiptId, ...withPlayUpstream(reply?.error) });
      }
      return fail(c, 502, { code: "play_api_error", gate: null, failure_code: code, message, receipt_id: receiptId, ...withPlayUpstream(reply?.error) });
    }
    const value = reply.value;
    const readback: PlayReadback = {
      edit_id: value.edit_id, package_name: value.package_name, version_code: value.version_code,
      track: value.track, sha256: value.sha256,
    };
    const notesReceipt = {
      ...receiptReleaseNotes(releaseNotes, value.release_notes_languages),
      previous_languages: Array.isArray(value.previous_release_notes_languages)
        ? value.previous_release_notes_languages.filter((language): language is string => typeof language === "string" && PLAY_LANGUAGE_RE.test(language))
        : [],
    };
    if (typeof value.edit_id !== "string" || !value.edit_id || !playReadbackMatches(artifact, input.track, readback)
      || notesReceipt.present !== true || "reason" in notesReceipt) {
      const receiptId = await failedPromotionReceipt(c, artifact, actor, input.track, input.approval.note, "play_readback_mismatch", { readback }, {
        ...options, releaseNotes: notesReceipt,
      });
      return fail(c, 502, { code: "play_api_error", gate: "immutable_binding", message: "Play release notes answer did not match package/version/track/SHA-256/languages", receipt_id: receiptId });
    }
    const trackStatus = value.track_release?.status;
    const receiptId = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    await insertReceipt(c.env.DB, {
      id: receiptId, appId, releaseId, kind: "play-promotion", verdict: "success",
      artifact, action: "release-notes", track: input.track, editId: value.edit_id,
      notification: options.notification,
      payload: {
        schema_version: 1,
        kind: "play-promotion",
        receipt_id: receiptId,
        created_at: createdAt,
        artifact: receiptArtifact(artifact),
        source: receiptSource(artifact),
        signing: { upload_key_cert_sha256: artifact.upload_key_cert_sha256 },
        actor,
        action: "release-notes",
        approvals: [{ approver: actor, at: createdAt, scope: `${input.track}: ${input.approval.note}` }],
        release_notes: notesReceipt,
        review: { requested: true, changes_not_sent_for_review: false, changes_in_review_behavior: "ERROR_IF_IN_REVIEW" },
        play: {
          edit_id: value.edit_id,
          track: input.track,
          play_version_code: artifact.version_code,
          track_changed: false,
          // The track release as read before the edit; the update keeps it as is.
          track_release: {
            status: typeof trackStatus === "string" && IDENTIFIER_RE.test(trackStatus) ? trackStatus : null,
            user_fraction: typeof value.track_release?.user_fraction === "number" ? value.track_release.user_fraction : null,
          },
          api_readback: {
            package: value.package_name,
            version_code: value.version_code,
            track: value.track,
            sha256_match: true,
          },
        },
        result: { status: "success" },
      },
      actor,
    });
    c.executionCtx.waitUntil(enqueueRecentDeliveries(c.env).catch(() => 0));
    return c.json({
      receipt_id: receiptId,
      edit_id: value.edit_id,
      track: input.track,
      version_code: artifact.version_code,
      revision: input.expected_revision + 1,
      release_notes: notesReceipt,
    });
  });
}

/** Google Play deobfuscationFileType values Hands uploads. */
export type PlayDeobfuscationKind = "proguard" | "nativeCode";
const DEOBFUSCATION_KINDS: readonly PlayDeobfuscationKind[] = ["proguard", "nativeCode"];

export interface PlayUploadSymbolsInput {
  /** dry_run (default): check only, nothing written. commit: upload and commit. */
  mode: "dry_run" | "commit";
  /** Kinds to upload; omitted = every sealed deobfuscation asset the build has. */
  kinds?: PlayDeobfuscationKind[];
  expected_revision: number;
  approval: { note: string };
}

export function normalizePlayUploadSymbolsInput(input: Partial<PlayUploadSymbolsInput>): PlayUploadSymbolsInput {
  if (!input || typeof input !== "object") throw new Error("request body required");
  const mode = input.mode ?? "dry_run";
  if (mode !== "dry_run" && mode !== "commit") throw new Error("mode must be dry_run or commit");
  const expectedRevision = positiveRevision(input.expected_revision);
  if (expectedRevision === null) throw new Error("expected_revision must be a non-negative integer");
  const note = typeof input.approval?.note === "string" ? input.approval.note.trim() : "";
  if (!note) throw new Error("approval.note required");
  let kinds: PlayDeobfuscationKind[] | undefined;
  if (input.kinds !== undefined) {
    if (!Array.isArray(input.kinds) || input.kinds.length === 0
      || input.kinds.some((kind) => !DEOBFUSCATION_KINDS.includes(kind))) {
      throw new Error("kinds must be a non-empty list of proguard and/or nativeCode");
    }
    kinds = DEOBFUSCATION_KINDS.filter((kind) => input.kinds!.includes(kind));
  }
  return { mode, expected_revision: expectedRevision, approval: { note }, ...(kinds ? { kinds } : {}) };
}

interface SelectedDeobfuscationFile {
  type: PlayDeobfuscationKind;
  asset: ReleaseSymbolsRow;
}

const DEOBFUSCATION_LABELS: Record<PlayDeobfuscationKind, { label: string; notSealed: string; tooLarge: string }> = {
  proguard: { label: "R8/ProGuard mapping", notSealed: "mapping_not_sealed", tooLarge: "mapping_too_large" },
  nativeCode: { label: "native debug symbols", notSealed: "symbols_not_sealed", tooLarge: "symbols_too_large" },
};

function plannedFiles(files: SelectedDeobfuscationFile[]) {
  return files.map(({ type, asset }) => ({ type, sha256: asset.file_hash, size_bytes: asset.size_bytes }));
}

async function failedUploadSymbolsReceipt(
  c: AdminContext,
  artifact: ReleaseArtifactRow,
  actor: string,
  approvalNote: string,
  files: SelectedDeobfuscationFile[],
  reason: string,
  details: unknown,
) {
  const id = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  await insertReceipt(c.env.DB, {
    id, appId: c.req.param("appId") ?? "", releaseId: artifact.release_id,
    kind: "play-promotion", verdict: "failed-closed", artifact,
    action: "upload-symbols", track: null,
    notification: { action: "upload-symbols", ...playFailureNotificationFields(details) },
    payload: {
      schema_version: 1,
      kind: "play-promotion",
      receipt_id: id,
      created_at: createdAt,
      artifact: receiptArtifact(artifact),
      source: receiptSource(artifact),
      signing: { upload_key_cert_sha256: artifact.upload_key_cert_sha256 },
      actor,
      action: "upload-symbols",
      approvals: [{ approver: actor, at: createdAt, scope: `upload-symbols: ${approvalNote}` }],
      files: plannedFiles(files).map((file) => ({ ...file, uploaded: false })),
      play: { edit_id: "failed-closed", play_version_code: artifact.version_code, track_changed: false },
      result: {
        status: "failed-closed",
        failure_code: reason,
        failure_reason: `${reason}: ${JSON.stringify(details)}`,
      },
    },
    actor,
  });
  c.executionCtx.waitUntil(enqueueRecentDeliveries(c.env).catch(() => 0));
  return id;
}

/**
 * Play adapter codes for a deobfuscation upload that failed in transport rather
 * than on content: 413, no resumable session, an interrupted or incomplete
 * transfer. upload-symbols passes every adapter code through as failure_code;
 * promote names these explicitly (its generic play_api_error carries none).
 */
const PLAY_UPLOAD_FAILURE_CODES: ReadonlySet<string> = new Set([
  "play_upload_too_large", "play_upload_session_failed", "play_upload_interrupted", "play_upload_incomplete",
]);

/** Map an adapter failure code onto the route's error model (shared by dry run and commit). */
function uploadSymbolsAdapterFailure(code: string, message: string, receiptId: string | null): [400 | 409 | 502, GateFailure] {
  if (code === "version_not_on_play") {
    return [409, { code: "gate_failed", gate: "version_code", failure_code: code, message, receipt_id: receiptId }];
  }
  if (code === "aab_integrity_mismatch" || code === "mapping_integrity_mismatch" || code === "symbols_integrity_mismatch") {
    return [409, { code: "gate_failed", gate: "immutable_binding", failure_code: code, message, receipt_id: receiptId }];
  }
  if (code === "play_edit_in_review" || code === "play_changes_not_sent_for_review" || code === "play_review_not_managed") {
    return [409, { code: "edit_in_review", gate: null, failure_code: code, message, receipt_id: receiptId }];
  }
  if (code === "play_edit_state_unknown" || code === "play_commit_ambiguous") {
    return [502, { code: "edit_state_unknown", gate: null, failure_code: code, message, receipt_id: receiptId }];
  }
  return [502, { code: "play_api_error", gate: null, failure_code: code, message, receipt_id: receiptId }];
}

/**
 * Upload the build's sealed deobfuscation files (R8/ProGuard mapping and/or native
 * debug symbols) to Google Play for a versionCode Play ALREADY holds, without
 * touching any track, rollout or bundle. This is how a mapping is backfilled for a
 * live version: promote refuses a versionCode that is not above the track maximum.
 *
 * Gates as send-for-review: authenticated human/agent publisher (deploy tokens are
 * refused), expected_revision CAS, approval note, sealed AAB (its sha256 is what
 * Play must hold for the versionCode), sealed requested files within Google's size
 * bound, no live hold, verified/enabled binding for the package, and the
 * package-scoped Play edit lock. No versionCode-vs-track check: the adapter checks
 * that Play holds this versionCode (with the AAB's sha256) instead.
 *
 * dry_run (default): adapter inserts an edit, checks, deletes it. No R2 body read,
 * no receipt, no revision bump. commit: bump revision, stream the files to the
 * adapter (one edit: upload each, commit), write a play-promotion receipt with
 * action "upload-symbols" on every outcome. play_distribution_state is never touched.
 */
export async function handleUploadPlaySymbols(c: AdminContext) {
  const appId = c.req.param("appId") ?? "";
  const releaseId = c.req.param("releaseId") ?? "";
  let input: PlayUploadSymbolsInput;
  try {
    input = normalizePlayUploadSymbolsInput(await c.req.json<Partial<PlayUploadSymbolsInput>>());
  } catch (error) {
    return fail(c, 400, { code: "gate_failed", gate: "permission", message: (error as Error).message });
  }
  const actorType = currentActorInfo(c).type;
  if (currentDeployToken(c) !== null || (actorType !== "human" && actorType !== "agent")) {
    return fail(c, 403, { code: "forbidden", gate: "permission", message: "Uploading deobfuscation files to Google Play requires an authenticated human or agent publisher (not a deploy token)" });
  }
  const artifact = await getReleaseArtifact(c.env.DB, appId, releaseId);
  if (!artifact) return fail(c, 400, { code: "gate_failed", gate: "channel", message: "release does not contain an Android AAB" });
  if (artifact.release_revision !== input.expected_revision) {
    return fail(c, 409, { code: "version_conflict", gate: null, message: `release revision is ${artifact.release_revision}, not ${input.expected_revision}` });
  }
  const metadata = jsonObject(artifact.metadata_json);
  if (artifact.bundle_state !== "ready" || metadata.upload_state !== "ready" || metadata.verified_sha256 !== artifact.file_hash || metadata.verified_size_bytes !== artifact.size_bytes) {
    return fail(c, 400, { code: "gate_failed", gate: "immutable_binding", message: "AAB is not sealed to its declared exact bytes" });
  }
  // A generic attachment may cover only one library; include it only when the
  // caller explicitly chooses nativeCode. Mapping-only uploads ignore it entirely.
  const symbols = (input.kinds ?? DEOBFUSCATION_KINDS).includes("nativeCode")
    ? await getReleaseSymbols(c.env.DB, appId, releaseId, input.kinds?.includes("nativeCode") === true)
    : { status: "missing" as const, attachedPresent: false };
  if (symbols.status === "ambiguous") {
    return fail(c, 400, { code: "gate_failed", gate: "deobfuscation_files", failure_code: "symbols_ambiguous", message: "release's build has multiple different native debug symbol archives" });
  }
  if (symbols.status === "unsealed") {
    return fail(c, 400, { code: "gate_failed", gate: "immutable_binding", failure_code: "symbols_not_sealed", message: "native debug symbols are not sealed to their declared exact bytes" });
  }
  const assets: Record<PlayDeobfuscationKind, ReleaseSymbolsRow | null> = {
    proguard: await getReleaseMapping(c.env.DB, appId, releaseId),
    nativeCode: symbols.status === "found" ? symbols.asset : null,
  };
  const selected: SelectedDeobfuscationFile[] = [];
  for (const type of input.kinds ?? DEOBFUSCATION_KINDS) {
    const asset = assets[type];
    const labels = DEOBFUSCATION_LABELS[type];
    if (!asset) {
      if (input.kinds) {
        return fail(c, 400, { code: "gate_failed", gate: "deobfuscation_files", failure_code: "no_symbols", message: `release's build has no ${labels.label} (${type}) to upload` });
      }
      continue;
    }
    // A declared-but-unsealed file fails closed, as in promote, instead of being skipped.
    if (!sealed(asset)) {
      return fail(c, 400, { code: "gate_failed", gate: "immutable_binding", failure_code: labels.notSealed, message: `${labels.label} is not sealed to its declared exact bytes` });
    }
    if (asset.size_bytes > PLAY_DEOBFUSCATION_MAX_BYTES) {
      return fail(c, 400, { code: "gate_failed", gate: "immutable_binding", failure_code: labels.tooLarge, message: `${labels.label} is ${asset.size_bytes} bytes; Google Play accepts at most ${PLAY_DEOBFUSCATION_MAX_BYTES}` });
    }
    selected.push({ type, asset });
  }
  // Files already on Google Play for this version code are not sent again.
  const alreadyUploaded: { type: PlayDeobfuscationKind; sha256: string; size_bytes: number; prior_receipt_id: string }[] = [];
  for (let i = selected.length - 1; i >= 0; i -= 1) {
    const { type, asset } = selected[i]!;
    const prior = await priorDeobfuscationUpload(c.env.DB, appId, artifact, type, asset);
    if (prior) {
      alreadyUploaded.unshift({ type, sha256: asset.file_hash, size_bytes: asset.size_bytes, prior_receipt_id: prior.id });
      selected.splice(i, 1);
    }
  }
  if (selected.length === 0 && alreadyUploaded.length > 0) {
    // Nothing to send: no Play edit, no revision change, no receipt.
    return c.json({
      mode: input.mode,
      version_code: artifact.version_code,
      package_name: artifact.package_name,
      files: [],
      already_uploaded: alreadyUploaded,
      revision: input.expected_revision,
    });
  }
  if (selected.length === 0) {
    if (!input.kinds && symbols.status === "missing" && symbols.attachedPresent) {
      return fail(c, 400, { code: "gate_failed", gate: "deobfuscation_files", failure_code: "native_symbols_selection_required", message: "attached native symbols require explicit nativeCode selection; uploading replaces the version's existing Play native symbols" });
    }
    return fail(c, 400, { code: "gate_failed", gate: "deobfuscation_files", failure_code: "no_symbols", message: "release's build has no sealed R8/ProGuard mapping or native debug symbols" });
  }
  const hold = await c.env.DB.prepare(
    "SELECT id FROM release_distribution_holds WHERE app_id = ?1 AND release_id = ?2 AND closed_at IS NULL LIMIT 1",
  ).bind(appId, releaseId).first();
  if (hold) return fail(c, 403, { code: "hold_active", gate: "live_hold", message: "release has an active distribution hold" });
  if (!c.env.PLAY_RELEASE_SERVICE) {
    return fail(c, 502, { code: "play_api_error", gate: null, message: "Google Play release service is not configured" });
  }
  const playService = c.env.PLAY_RELEASE_SERVICE;
  let binding;
  try {
    binding = await getGooglePlayBinding(c.env.DB, appId, c.env.PLAY_CRED_ENC_KEYS);
  } catch {
    return fail(c, 502, { code: "play_api_error", gate: "permission", message: "Google Play credentials are unavailable for this app" });
  }
  if (!binding || !hasGooglePlayConfiguration(binding) || binding.enabled !== 1 || binding.verification_state !== "verified") {
    return fail(c, 403, { code: "forbidden", gate: "permission", message: "Google Play must be bound, verified, and enabled for this app" });
  }
  if (binding.package_name !== artifact.package_name) {
    return fail(c, 400, { code: "gate_failed", gate: "immutable_binding", message: "AAB package does not match this app's Google Play binding" });
  }

  const actor = currentActor(c);
  const operationId = crypto.randomUUID();
  const declaration = (type: PlayDeobfuscationKind) => {
    const file = selected.find((item) => item.type === type);
    return file ? { expectedSha256: file.asset.file_hash, expectedSize: file.asset.size_bytes } : null;
  };
  const adapterInput = {
    credential: binding.credential,
    packageName: binding.package_name,
    versionCode: artifact.version_code,
    expectedSha256: artifact.file_hash,
    operationId,
    mapping: declaration("proguard"),
    symbols: declaration("nativeCode"),
  };
  const files = plannedFiles(selected);
  // The dry run opens a Play edit too, so it takes the same package-scoped lock.
  if (!(await takeLock(c.env.DB, appId, artifact, operationId, actor))) {
    return fail(c, 409, { code: "edit_conflict", gate: "edit_lock", message: "another Play edit is active for this package" });
  }
  return withPlayEditLock(c, operationId, async () => {
    if (input.mode === "dry_run") {
      // Stored objects must still be there at their sealed size (metadata only, no body read).
      for (const { type, asset } of selected) {
        const head = await c.env.APK_BUCKET.head(asset.r2_key).catch(() => null);
        if (!head || head.size !== asset.size_bytes) {
          return fail(c, 400, { code: "gate_failed", gate: "immutable_binding", message: `stored ${DEOBFUSCATION_LABELS[type].label} is missing or changed size` });
        }
      }
      let reply;
      try {
        reply = await playService.uploadDeobfuscation({ ...adapterInput, mode: "dry_run" });
      } catch (error) {
        return fail(c, 502, { code: "play_api_error", gate: null, ...playAdapterFailureBody("Play deobfuscation dry-run request failed", error) });
      }
      if (!reply?.ok) {
        const code = typeof reply?.error?.code === "string" && IDENTIFIER_RE.test(reply.error.code) ? reply.error.code : "unknown";
        const [status, failure] = uploadSymbolsAdapterFailure(code, reply?.error?.message ?? "Play deobfuscation dry run failed", null);
        return fail(c, status, { ...failure, ...withPlayUpstream(reply?.error) });
      }
      if (reply.value.version_on_play !== true || reply.value.version_code !== artifact.version_code || reply.value.package_name !== artifact.package_name) {
        return fail(c, 502, { code: "play_api_error", gate: "immutable_binding", message: "Play dry-run answer did not match package/versionCode" });
      }
      return c.json({
        mode: "dry_run",
        version_code: artifact.version_code,
        package_name: artifact.package_name,
        files,
        ...(alreadyUploaded.length ? { already_uploaded: alreadyUploaded } : {}),
        version_on_play: true,
      });
    }

    const reserved = await c.env.DB.prepare(
      `UPDATE releases SET revision = revision + 1, updated_at = ?1
       WHERE app_id = ?2 AND id = ?3 AND revision = ?4`,
    ).bind(Date.now(), appId, releaseId, input.expected_revision).run();
    if (Number(reserved.meta?.changes ?? 0) !== 1) {
      return fail(c, 409, { code: "version_conflict", gate: null, message: "release changed before the Play edit was reserved" });
    }
    const failed = (reason: string, details: unknown) =>
      failedUploadSymbolsReceipt(c, artifact, actor, input.approval.note, selected, reason, details);
    // No tee and no local re-hash: the adapter hashes every streamed byte and refuses
    // to commit unless sha256 and size match the sealed identity declared here. A
    // tee would buffer the slower branch in Worker memory (a mapping can be 100s of MB).
    const bodies: Partial<Record<PlayDeobfuscationKind, ReadableStream<Uint8Array>>> = {};
    for (const { type, asset } of selected) {
      const label = DEOBFUSCATION_LABELS[type].label;
      let object: R2ObjectBody | null;
      try {
        object = await c.env.APK_BUCKET.get(asset.r2_key);
      } catch {
        for (const body of Object.values(bodies)) await body.cancel().catch(() => undefined);
        const receiptId = await failed("immutable_binding", { [`${type}_object_read`]: "failed" });
        return fail(c, 400, { code: "gate_failed", gate: "immutable_binding", message: `stored ${label} could not be read`, receipt_id: receiptId });
      }
      if (!object || object.size !== asset.size_bytes) {
        for (const body of [...Object.values(bodies), object?.body]) await body?.cancel().catch(() => undefined);
        const receiptId = await failed("immutable_binding", { [`${type}_object_size`]: object?.size ?? null });
        return fail(c, 400, { code: "gate_failed", gate: "immutable_binding", message: `stored ${label} size changed`, receipt_id: receiptId });
      }
      bodies[type] = object.body;
    }
    let reply;
    try {
      reply = await playService.uploadDeobfuscation(
        { ...adapterInput, mode: "commit" },
        bodies.proguard ?? null,
        bodies.nativeCode ?? null,
      );
    } catch (error) {
      const failure = playAdapterFailureBody("Play deobfuscation upload request failed", error);
      const receiptId = await failed("play_api_error", { request: "failed", failure_code: failure.failure_code });
      return fail(c, 502, { code: "play_api_error", gate: null, ...failure, receipt_id: receiptId });
    }
    if (!reply?.ok) {
      const code = typeof reply?.error?.code === "string" && IDENTIFIER_RE.test(reply.error.code) ? reply.error.code : "unknown";
      const cause = receiptCause(reply?.error?.cause);
      const receiptId = await failed("play_api_error", { code, ...(cause ? { cause } : {}) });
      const [status, failure] = uploadSymbolsAdapterFailure(code, reply?.error?.message ?? "Play deobfuscation upload failed", receiptId);
      return fail(c, status, { ...failure, ...withPlayUpstream(reply?.error) });
    }
    const value = reply.value;
    const acknowledged = selected.every(({ type, asset }) => (value.files ?? []).some((file) =>
      file?.symbol_type === type && file.uploaded === true && file.sha256 === asset.file_hash && file.size_bytes === asset.size_bytes));
    if (typeof value.edit_id !== "string" || !value.edit_id || value.mode !== "commit"
      || value.version_code !== artifact.version_code || value.package_name !== artifact.package_name || !acknowledged) {
      const receiptId = await failed("play_readback_mismatch", {
        edit_id: typeof value.edit_id === "string" && IDENTIFIER_RE.test(value.edit_id) ? value.edit_id : null,
        version_code: value.version_code,
        acknowledged,
      });
      return fail(c, 502, { code: "play_api_error", gate: "immutable_binding", message: "Play answer did not acknowledge every file for this package/versionCode", receipt_id: receiptId });
    }
    const receiptId = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    const receiptFiles = files.map((file) => ({
      ...file,
      uploaded: true,
      // Google exposes no GET for deobfuscation files; the upload response's
      // symbolType (checked by the adapter and above) is the only acknowledgement.
      provider_ack: `deobfuscationFile.symbolType=${file.type}`,
    }));
    await insertReceipt(c.env.DB, {
      id: receiptId, appId, releaseId, kind: "play-promotion", verdict: "success",
      artifact, action: "upload-symbols", track: null, editId: value.edit_id,
      notification: { action: "upload-symbols", state_label: "符号文件已上传到 Google Play（未改动轨道）" },
      payload: {
        schema_version: 1,
        kind: "play-promotion",
        receipt_id: receiptId,
        created_at: createdAt,
        artifact: receiptArtifact(artifact),
        source: receiptSource(artifact),
        signing: { upload_key_cert_sha256: artifact.upload_key_cert_sha256 },
        actor,
        action: "upload-symbols",
        approvals: [{ approver: actor, at: createdAt, scope: `upload-symbols: ${input.approval.note}` }],
        files: receiptFiles,
        play: {
          edit_id: value.edit_id,
          play_version_code: artifact.version_code,
          version_on_play: true,
          track_changed: false,
          commit: { changes_in_review_behavior: "ERROR_IF_IN_REVIEW", changes_not_sent_for_review: false },
          provider_uploads: (value.files ?? []).map((file) => ({
            symbol_type: file.symbol_type, uploaded: file.uploaded === true, sha256: file.sha256, size_bytes: file.size_bytes,
          })),
        },
        result: { status: "success" },
      },
      actor,
    });
    c.executionCtx.waitUntil(enqueueRecentDeliveries(c.env).catch(() => 0));
    return c.json({
      mode: "commit",
      receipt_id: receiptId,
      edit_id: value.edit_id,
      version_code: artifact.version_code,
      package_name: artifact.package_name,
      files: receiptFiles,
      ...(alreadyUploaded.length ? { already_uploaded: alreadyUploaded } : {}),
      revision: input.expected_revision + 1,
    });
  });
}

export async function handleGetPlayDistribution(c: Context<{ Bindings: Env }>) {
  const row = await c.env.DB.prepare(
    `SELECT package_name, track, version_code, rollout_percent, state,
            last_edit_id, last_receipt_id, revision, updated_at
     FROM play_distribution_state WHERE app_id = ?1 AND release_id = ?2`,
  ).bind(c.req.param("appId") ?? "", c.req.param("releaseId") ?? "").first();
  return c.json({ play: row ?? null });
}

export async function handleListDistributions(c: Context<{ Bindings: Env }>) {
  const appId = c.req.param("appId") ?? "";
  const releaseId = c.req.param("releaseId") ?? "";
  const play = await c.env.DB.prepare(
    "SELECT track, version_code, rollout_percent, state, last_receipt_id, updated_at FROM play_distribution_state WHERE app_id = ?1 AND release_id = ?2",
  ).bind(appId, releaseId).first();
  const accepted = await c.env.DB.prepare(
    `SELECT verdict FROM release_receipts
     WHERE app_id = ?1 AND release_id = ?2 AND kind = 'acceptance'
     ORDER BY created_at DESC, rowid DESC LIMIT 1`,
  ).bind(appId, releaseId).first<{ verdict: string }>();
  return c.json({
    distributions: [
      { provider: "hands", state: accepted?.verdict === "pass" ? "accepted" : "not-accepted" },
      { provider: "google-play", ...(play ?? { state: "not-promoted" }) },
    ],
  });
}

interface PlayRolloutStateInput {
  expected_revision: number;
  approval: { note: string };
  rollout_percent?: number;
}

function normalizePlayRolloutStateInput(input: unknown, action: "halt" | "resume"): PlayRolloutStateInput {
  if (!input || typeof input !== "object") throw new Error("request body required");
  const body = input as { expected_revision?: unknown; approval?: { note?: unknown }; rollout_percent?: unknown };
  const expectedRevision = positiveRevision(body.expected_revision);
  if (expectedRevision === null) throw new Error("expected_revision must be a non-negative integer");
  const note = typeof body.approval?.note === "string" ? body.approval.note.trim() : "";
  if (!note) throw new Error("approval.note required");
  if (body.rollout_percent === undefined || body.rollout_percent === null) {
    return { expected_revision: expectedRevision, approval: { note } };
  }
  if (action === "halt") throw new Error("rollout_percent applies to resume only");
  const percent = body.rollout_percent;
  if (typeof percent !== "number" || !Number.isInteger(percent) || percent < 1 || percent > 100) {
    throw new Error("rollout_percent must be an integer from 1 to 100");
  }
  return { expected_revision: expectedRevision, approval: { note }, rollout_percent: percent };
}

/**
 * Halt or resume the Google Play rollout of a release Hands put on a track.
 *
 * halt: a staged (inProgress) or fully rolled out (completed) release stops being
 * offered. For a completed release Google then serves the track's previous
 * completed release to everyone who has not updated (not on internal testing, and
 * not for the first release of a track). Users who already installed it keep it.
 * resume: a halted release goes back to its staged fraction, the requested
 * rollout_percent, or 100%.
 *
 * Halt is the stop button for a bad release, so it skips the gates that guard
 * putting bytes on Play (acceptance, sealed AAB, live hold); it still needs an
 * authenticated human or agent publisher, the release revision, a note, the
 * release on that track through Hands, a verified binding for the package, and
 * the package's Play edit lock. Resume puts the release back out, so it also
 * needs a passing acceptance and no live hold. Halting a release that is already
 * halted writes nothing on Play and records it as halted. Commit is ERROR_IF_IN_REVIEW: another change in review is a 409
 * edit_in_review and is never cancelled. Every adapter outcome writes a
 * play-promotion receipt (action halt/resume); success updates
 * play_distribution_state (state halted/active, rollout_percent).
 */
async function handleSetPlayRolloutState(c: AdminContext, action: "halt" | "resume") {
  const appId = c.req.param("appId") ?? "";
  const releaseId = c.req.param("releaseId") ?? "";
  let input: PlayRolloutStateInput;
  try {
    input = normalizePlayRolloutStateInput(await c.req.json(), action);
  } catch (error) {
    return fail(c, 400, { code: "gate_failed", gate: "permission", message: (error as Error).message });
  }
  const actorType = currentActorInfo(c).type;
  if (actorType !== "human" && actorType !== "agent") {
    return fail(c, 403, { code: "forbidden", gate: "permission", message: `Play ${action} requires an authenticated human or agent publisher` });
  }
  const artifact = await getReleaseArtifact(c.env.DB, appId, releaseId);
  if (!artifact) return fail(c, 400, { code: "gate_failed", gate: "channel", message: "release does not contain an Android AAB" });
  if (artifact.release_revision !== input.expected_revision) {
    return fail(c, 409, { code: "version_conflict", gate: null, message: `release revision is ${artifact.release_revision}, not ${input.expected_revision}` });
  }
  const state = await c.env.DB.prepare(
    "SELECT track, version_code, state, rollout_percent FROM play_distribution_state WHERE app_id = ?1 AND release_id = ?2",
  ).bind(appId, releaseId).first<{ track: PlayTrack; version_code: number; state: string; rollout_percent: number | null }>();
  if (!state || state.version_code !== artifact.version_code) {
    return fail(c, 400, { code: "gate_failed", gate: "channel", failure_code: "not_promoted_to_track", message: `release versionCode ${artifact.version_code} has not been promoted to Google Play through Hands` });
  }
  const track = state.track;
  if (input.rollout_percent !== undefined && input.rollout_percent < 100 && track !== "production" && track !== "open") {
    return fail(c, 400, { code: "gate_failed", gate: "rollout", message: "a partial rollout is supported only on the production and open testing tracks" });
  }
  if (action === "resume") {
    // Resume puts the bytes back out, so the latest acceptance must still pass.
    const acceptance = await latestAcceptance(c.env.DB, appId, releaseId, artifact.asset_id);
    if (!acceptanceMatches(artifact, acceptance)) {
      return fail(c, 400, { code: "gate_failed", gate: "acceptance_receipt", message: "latest Hands acceptance receipt does not pass for the exact AAB" });
    }
    const hold = await c.env.DB.prepare(
      "SELECT id FROM release_distribution_holds WHERE app_id = ?1 AND release_id = ?2 AND closed_at IS NULL LIMIT 1",
    ).bind(appId, releaseId).first();
    if (hold) return fail(c, 403, { code: "hold_active", gate: "live_hold", message: "release has an active distribution hold" });
  }
  if (!c.env.PLAY_RELEASE_SERVICE) {
    return fail(c, 502, { code: "play_api_error", gate: null, message: "Google Play release service is not configured" });
  }
  const playService = c.env.PLAY_RELEASE_SERVICE;
  if (typeof playService.setRolloutState !== "function") {
    return fail(c, 502, { code: "play_api_error", gate: null, message: `Google Play release service does not support ${action} yet; deploy the Play adapter first` });
  }
  let binding;
  try {
    binding = await getGooglePlayBinding(c.env.DB, appId, c.env.PLAY_CRED_ENC_KEYS);
  } catch {
    return fail(c, 502, { code: "play_api_error", gate: "permission", message: "Google Play credentials are unavailable for this app" });
  }
  if (!binding || !hasGooglePlayConfiguration(binding) || binding.enabled !== 1 || binding.verification_state !== "verified") {
    return fail(c, 403, { code: "forbidden", gate: "permission", message: "Google Play must be bound, verified, and enabled for this app" });
  }
  if (binding.package_name !== artifact.package_name) {
    return fail(c, 400, { code: "gate_failed", gate: "immutable_binding", message: "AAB package does not match this app's Google Play binding" });
  }

  const actor = currentActor(c);
  const operationId = crypto.randomUUID();
  const options = { action, notification: { action } };
  if (!(await takeLock(c.env.DB, appId, artifact, operationId, actor))) {
    return fail(c, 409, { code: "edit_conflict", gate: "edit_lock", message: "another Play edit is active for this package" });
  }
  return withPlayEditLock(c, operationId, async () => {
    const reserved = await c.env.DB.prepare(
      `UPDATE releases SET revision = revision + 1, updated_at = ?1
       WHERE app_id = ?2 AND id = ?3 AND revision = ?4`,
    ).bind(Date.now(), appId, releaseId, input.expected_revision).run();
    if (Number(reserved.meta?.changes ?? 0) !== 1) {
      return fail(c, 409, { code: "version_conflict", gate: null, message: "release changed before the Play edit was reserved" });
    }
    let reply;
    try {
      reply = await playService.setRolloutState!({
        credential: binding.credential,
        packageName: binding.package_name,
        tracks: binding.tracks,
        handsTrack: track,
        action,
        versionCode: artifact.version_code,
        expectedSha256: artifact.file_hash,
        operationId,
        ...(input.rollout_percent !== undefined ? { rolloutPercent: input.rollout_percent } : {}),
      });
    } catch (error) {
      const failure = playAdapterFailureBody(`Play ${action} request failed`, error);
      const receiptId = await failedPromotionReceipt(c, artifact, actor, track, input.approval.note, "play_api_error", { request: "failed", failure_code: failure.failure_code }, options);
      return fail(c, 502, { code: "play_api_error", gate: null, ...failure, receipt_id: receiptId });
    }
    if (!reply?.ok) {
      const code = typeof reply?.error?.code === "string" && IDENTIFIER_RE.test(reply.error.code) ? reply.error.code : "unknown";
      const cause = receiptCause(reply?.error?.cause);
      const receiptId = await failedPromotionReceipt(c, artifact, actor, track, input.approval.note, "play_api_error", {
        code,
        ...(cause ? { cause } : {}),
      }, options);
      const message = reply?.error?.message ?? `Play ${action} failed`;
      if (code === "play_edit_in_review" || code === "play_changes_not_sent_for_review" || code === "play_review_not_managed") {
        return fail(c, 409, { code: "edit_in_review", gate: null, failure_code: code, message, receipt_id: receiptId, ...withPlayUpstream(reply?.error) });
      }
      if (code === "play_edit_state_unknown" || code === "play_commit_ambiguous") {
        return fail(c, 502, { code: "edit_state_unknown", gate: null, failure_code: code, message, receipt_id: receiptId, ...withPlayUpstream(reply?.error) });
      }
      if (code === "play_rollout_already_halted" || code === "play_rollout_not_haltable" || code === "play_rollout_not_halted") {
        return fail(c, 409, { code: "rollout_state_conflict", gate: null, failure_code: code, message, receipt_id: receiptId });
      }
      if (code === "play_release_not_on_track" || code === "play_bundle_not_on_play" || code === "aab_integrity_mismatch") {
        return fail(c, 409, { code: "gate_failed", gate: "immutable_binding", failure_code: code, message, receipt_id: receiptId, ...withPlayUpstream(reply?.error) });
      }
      return fail(c, 502, { code: "play_api_error", gate: null, failure_code: code, message, receipt_id: receiptId, ...withPlayUpstream(reply?.error) });
    }
    const value = reply.value;
    const readback: PlayReadback = {
      edit_id: value.edit_id, package_name: value.package_name, version_code: value.version_code,
      track: value.track, sha256: value.sha256,
    };
    const afterStatus = value.after?.status;
    const expectedStatus = action === "halt" ? "halted" : ["inProgress", "completed"];
    const statusMatches = typeof afterStatus === "string"
      && (Array.isArray(expectedStatus) ? expectedStatus.includes(afterStatus) : afterStatus === expectedStatus);
    if (typeof value.edit_id !== "string" || !value.edit_id || !playReadbackMatches(artifact, track, readback) || !statusMatches) {
      const receiptId = await failedPromotionReceipt(c, artifact, actor, track, input.approval.note, "play_readback_mismatch", { readback }, options);
      return fail(c, 502, { code: "play_api_error", gate: "immutable_binding", message: `Play ${action} answer did not match package/version/track/SHA-256/status`, receipt_id: receiptId });
    }
    const fraction = (raw: unknown) => typeof raw === "number" && Number.isFinite(raw) && raw >= 0 && raw <= 1 ? raw : null;
    const afterFraction = fraction(value.after?.user_fraction);
    const rolloutPercent = afterStatus === "completed" ? 100
      : afterFraction !== null ? Math.round(afterFraction * 100)
        : afterStatus === "halted" && value.before?.status === "completed" ? 100 : state.rollout_percent;
    const serving = Array.isArray(value.serving_version_codes)
      ? value.serving_version_codes.filter((code): code is number => Number.isSafeInteger(code) && code > 0).slice(0, 10)
      : [];
    const status = (raw: unknown) => typeof raw === "string" && IDENTIFIER_RE.test(raw) ? raw : null;
    const receiptId = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    await insertReceipt(c.env.DB, {
      id: receiptId, appId, releaseId, kind: "play-promotion", verdict: "success",
      artifact, action, track, editId: value.edit_id,
      notification: { ...options.notification, serving_version_codes: serving },
      payload: {
        schema_version: 1,
        kind: "play-promotion",
        receipt_id: receiptId,
        created_at: createdAt,
        artifact: receiptArtifact(artifact),
        source: receiptSource(artifact),
        signing: { upload_key_cert_sha256: artifact.upload_key_cert_sha256 },
        actor,
        action,
        approvals: [{ approver: actor, at: createdAt, scope: `${track}: ${input.approval.note}` }],
        review: { requested: false, changes_not_sent_for_review: false, changes_in_review_behavior: "ERROR_IF_IN_REVIEW" },
        play: {
          edit_id: value.edit_id,
          track,
          play_version_code: artifact.version_code,
          track_changed: true,
          ...(rolloutPercent !== null ? { rollout_percent: rolloutPercent } : {}),
          track_release_before: { status: status(value.before?.status), user_fraction: fraction(value.before?.user_fraction) },
          track_release_after: { status: status(afterStatus), user_fraction: afterFraction },
          serving_version_codes: serving,
          api_readback: {
            package: value.package_name,
            version_code: value.version_code,
            track: value.track,
            sha256_match: true,
          },
        },
        result: { status: "success" },
      },
      actor,
    });
    await c.env.DB.prepare(
      `UPDATE play_distribution_state
       SET state = ?1, rollout_percent = ?2, last_edit_id = ?3, last_receipt_id = ?4,
           revision = revision + 1, updated_at = ?5
       WHERE app_id = ?6 AND release_id = ?7`,
    ).bind(action === "halt" ? "halted" : "active", rolloutPercent, value.edit_id, receiptId, Date.now(), appId, releaseId).run();
    c.executionCtx.waitUntil(enqueueRecentDeliveries(c.env).catch(() => 0));
    return c.json({
      receipt_id: receiptId,
      edit_id: value.edit_id,
      track,
      version_code: artifact.version_code,
      revision: input.expected_revision + 1,
      status: afterStatus,
      rollout_percent: rolloutPercent,
      serving_version_codes: serving,
    });
  });
}

export async function handleHaltPlayDistribution(c: AdminContext) {
  return handleSetPlayRolloutState(c, "halt");
}

export async function handleResumePlayDistribution(c: AdminContext) {
  return handleSetPlayRolloutState(c, "resume");
}
