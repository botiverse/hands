/**
 * `quiver releases` — release operations that are not part of build publish.
 */

import { readFileSync } from "node:fs";
import type { Command } from "commander";
import { apiRequest, QuiverApiError } from "../lib/api.js";
import { resolveAuthToken } from "../lib/config.js";
import { readEnv } from "../lib/env.js";
import { jsonRequested } from "../lib/json_output.js";
import { upstreamLine } from "../lib/upstream.js";

interface AppRow {
  id: string;
  slug: string;
}

interface ReleaseShare {
  id: string;
  release_id: string;
  share_url?: string;
  created_at?: number;
  expires_at: number | null;
  revoked_at: number | null;
}

interface ReleaseScope {
  scope_type: string;
  scope_value: string;
}

// Response shapes below follow docs/google-play-distribution-design.md plus the
// server-frozen envelopes: distributions items key the channel as `provider`,
// play-status returns `{ play: null }` before the first promotion, and Play
// write commands return a flat `{ receipt_id, edit_id, track, version_code,
// revision, rollout_percent? }`.

interface DistributionChannel {
  provider: string;
  state: string;
  track?: string | null;
  version_code?: number | null;
  rollout_percent?: number | null;
}

interface PlayDistributionState {
  track?: string | null;
  version_code?: number | null;
  rollout_percent?: number | null;
  /** active, halted (play-halt) or failed-closed. */
  state?: string | null;
  last_edit_id?: string | null;
  last_receipt_id?: string | null;
}

interface PlayWriteResult {
  receipt_id: string;
  edit_id?: string | null;
  track?: string | null;
  version_code?: number | null;
  revision?: number;
  rollout_percent?: number | null;
  /** Present for promote with --changes-not-sent-for-review and for play-send-for-review. */
  review?: {
    requested?: boolean | null;
    changes_not_sent_for_review?: boolean;
    reason?: string;
    lifecycle_before?: string | null;
    lifecycle_after?: string | null;
    cancel_in_review_requested?: number[];
    cancelled_in_review?: boolean;
    in_review_before?: Array<{ track: string; release_name: string; version_codes: number[] }> | null;
  } | null;
  /** Present for play-halt and play-resume: the track release's status after the change. */
  status?: string | null;
  /** Present for play-halt and play-resume: the completed release Google serves on the track now. */
  serving_version_codes?: number[];
  /** Present for play-release-notes. */
  release_notes?: {
    sent?: string[];
    skipped?: string[];
    previous_languages?: string[];
    chars?: Record<string, number>;
  } | null;
}

interface ReleaseReceipt {
  id: string;
  kind: string;
  action?: string | null;
  verdict?: string | null;
  result?: string | null;
  created_at?: number | null;
}

/** Play's own track ids, plus the earlier Hands names `closed` and `open`. */
const PLAY_TRACKS = new Set(["internal", "alpha", "beta", "production", "closed", "open"]);
const PLAY_TRACK_HELP = "internal, alpha (closed testing), beta (open testing) or production";

function parsePlayTrack(value: string): string {
  const track = value.trim().toLowerCase();
  if (!PLAY_TRACKS.has(track)) {
    throw new Error(`--track must be one of: ${PLAY_TRACK_HELP}`);
  }
  return track;
}

interface PlayUploadSymbolsResult {
  mode: "dry_run" | "commit";
  receipt_id?: string;
  edit_id?: string | null;
  package_name?: string;
  version_code?: number | null;
  version_on_play?: boolean;
  revision?: number;
  files?: Array<{ type: string; sha256: string; size_bytes: number; uploaded?: boolean }>;
  /** Files an earlier receipt already put on Google Play for this version code; not sent again. */
  already_uploaded?: Array<{ type: string; sha256: string; size_bytes: number; prior_receipt_id: string }>;
}

const DEOBFUSCATION_KINDS = ["proguard", "nativeCode"] as const;

/** `--kinds proguard,nativeCode` -> unique values in a fixed order; anything else is refused. */
export function parseDeobfuscationKinds(value: string): string[] {
  const requested = value.split(",").map((kind) => kind.trim()).filter(Boolean);
  const unknown = requested.filter((kind) => !(DEOBFUSCATION_KINDS as readonly string[]).includes(kind));
  if (requested.length === 0 || unknown.length > 0) {
    throw new Error("--kinds must be a comma-separated list of: proguard, nativeCode");
  }
  return DEOBFUSCATION_KINDS.filter((kind) => requested.includes(kind));
}

/**
 * Fetch the release detail only for its optimistic-concurrency revision; a
 * missing/invalid revision refuses the Play write, same as update/publish.
 */
async function fetchReleaseRevision(appId: string, releaseId: string): Promise<number> {
  const detail = await apiRequest<{ release?: { revision?: unknown } }>(
    `/api/apps/${appId}/releases/${releaseId}`,
  );
  return releaseRevision(detail.release?.revision);
}

/**
 * Map the fail-closed Play write error model ({error: {code, gate, message,
 * receipt_id}}) onto a plain Error so the CLI exits non-zero with the gate
 * name verbatim and never auto-retries or prints partial output.
 */
function playWriteError(action: string, err: unknown, appIdOrSlug: string, releaseId: string): Error {
  if (err instanceof QuiverApiError) {
    const info = (err.body as { error?: Record<string, unknown> } | undefined)?.error;
    if (info && typeof info === "object") {
      const code = typeof info.code === "string" ? info.code : "unknown_error";
      const message = typeof info.message === "string" ? info.message : err.message;
      const receiptId = typeof info.receipt_id === "string" ? info.receipt_id : null;
      const said = upstreamLine(info.upstream);
      const receiptNote = `${receiptId ? ` (failed-closed receipt ${receiptId})` : ""}${said ? `\n${said}` : ""}`;
      if (code === "gate_failed") {
        const gate = typeof info.gate === "string" ? info.gate : "unknown";
        return new Error(`Play ${action} blocked by gate ${gate}: ${message}${receiptNote}`);
      }
      if (code === "edit_conflict" || code === "version_conflict") {
        return new Error(
          `Play ${action} failed (${code}): ${message}. Not retried automatically; resolve the conflict and re-run the command.${said ? `\n${said}` : ""}`,
        );
      }
      const failureCode = typeof info.failure_code === "string" ? `/${info.failure_code}` : "";
      return new Error(`Play ${action} failed (${code}${failureCode}): ${message}${receiptNote}`);
    }
  }
  if (isNoResponseError(err)) {
    // No HTTP answer (`fetch failed` on a client timeout or dropped connection): the
    // server may still have finished the Play write, so a bare network error would
    // invite a blind retry against an edit that already committed.
    return new Error(
      `Play ${action}: no response from Hands (${(err as Error).message}). The write may still have completed on Google Play. ` +
        `Do not retry blindly: check \`hands releases receipts ${appIdOrSlug} ${releaseId}\` and ` +
        `\`hands releases play-status ${appIdOrSlug} ${releaseId}\` first; a retry while the original request ` +
        "is still running returns edit_conflict.",
    );
  }
  return err instanceof Error ? err : new Error(String(err));
}

/** fetch() rejects with a TypeError when no HTTP response arrived at all. */
function isNoResponseError(err: unknown): boolean {
  return err instanceof Error && (err instanceof TypeError || err.name === "AbortError" || err.name === "TimeoutError");
}

const RELEASE_SCOPE_TYPES = new Set(["full", "platform", "user_cohort", "ip_range", "device_group"]);

function collectRepeated(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

function normalizeDeviceGroupIds(values: string[] | undefined, flag: string): string[] {
  const normalized = (values ?? []).map((value) => value.trim());
  if (normalized.some((value) => !value)) {
    throw new Error(`${flag} requires a non-empty group id`);
  }
  const unique = [...new Set(normalized)];
  if (unique.length !== normalized.length) {
    throw new Error(`${flag} may not repeat the same group id`);
  }
  return unique.sort();
}

function normalizeStoredScopes(raw: unknown): ReleaseScope[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error("publish requires a non-empty stored release scope set; refusing publish");
  }
  const scopes = raw.map((entry, index) => {
    const scope = entry as Partial<ReleaseScope> | null;
    const scopeType = typeof scope?.scope_type === "string" ? scope.scope_type.trim() : "";
    const scopeValue = typeof scope?.scope_value === "string" ? scope.scope_value.trim() : "";
    if (!scopeType || !scopeValue || !RELEASE_SCOPE_TYPES.has(scopeType)) {
      throw new Error(`stored release scope at index ${index} is empty or unsupported; refusing publish`);
    }
    if (scopeType === "full" && scopeValue !== "all") {
      throw new Error("stored full release scope must be exactly full:all; refusing publish");
    }
    return { scope_type: scopeType, scope_value: scopeValue };
  });
  const keys = scopes.map((scope) => `${scope.scope_type}\u0000${scope.scope_value}`);
  if (new Set(keys).size !== keys.length) {
    throw new Error("stored release scope set contains duplicates; refusing publish");
  }
  const hasFull = scopes.some((scope) => scope.scope_type === "full");
  if (hasFull && scopes.some((scope) => scope.scope_type !== "full" && scope.scope_type !== "device_group")) {
    throw new Error("stored full release scope may be combined only with device groups; refusing publish");
  }
  return scopes.sort((left, right) => {
    const leftRank = left.scope_type === "full" ? 0 : left.scope_type === "device_group" ? 1 : 2;
    const rightRank = right.scope_type === "full" ? 0 : right.scope_type === "device_group" ? 1 : 2;
    return leftRank - rightRank || left.scope_type.localeCompare(right.scope_type) || left.scope_value.localeCompare(right.scope_value);
  });
}

function parseRolloutPercent(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 100) {
    throw new Error("--rollout-percent must be an integer from 0 to 100");
  }
  return parsed;
}

async function runRolloutStateCommand(
  action: "halt" | "resume",
  appIdOrSlug: string,
  releaseId: string,
  opts: { note: string; rolloutPercent?: string; json?: boolean },
  command: Command,
): Promise<void> {
  let rolloutPercent: number | undefined;
  if (opts.rolloutPercent !== undefined) {
    rolloutPercent = parseRolloutPercent(opts.rolloutPercent);
    if (rolloutPercent < 1) throw new Error("--rollout-percent must be an integer from 1 to 100");
  }
  const appId = await resolveAppId(appIdOrSlug);
  const body: Record<string, unknown> = {
    expected_revision: await fetchReleaseRevision(appId, releaseId),
    approval: { note: opts.note },
    ...(rolloutPercent !== undefined ? { rollout_percent: rolloutPercent } : {}),
  };
  let res: PlayWriteResult;
  try {
    res = await apiRequest<PlayWriteResult>(
      `/api/apps/${appId}/releases/${releaseId}/distributions/play/${action}`,
      { method: "POST", body, retryOnUnauthorized: false },
    );
  } catch (err) {
    throw playWriteError(action, err, appIdOrSlug, releaseId);
  }
  if (opts.json || command.optsWithGlobals<{ json?: boolean }>().json) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  console.log(action === "halt"
    ? `Halted the Google Play rollout for release ${releaseId}.`
    : `Resumed the Google Play rollout for release ${releaseId}.`);
  console.log(`  receipt:     ${res.receipt_id}`);
  console.log(`  play edit:   ${res.edit_id ?? "unavailable"}`);
  console.log(`  track:       ${res.track ?? "(unknown)"}`);
  console.log(`  versionCode: ${res.version_code ?? "unavailable"}`);
  if (res.status) console.log(`  status:      ${res.status}`);
  if (action === "resume" && res.rollout_percent != null) console.log(`  rollout:     ${res.rollout_percent}%`);
  const serving = res.serving_version_codes ?? [];
  if (action === "halt") {
    console.log(serving.length
      ? `  now serving: versionCode ${serving.join(", ")} to users who have not updated`
      : "  now serving: no other completed release on this track");
  }
}

function releaseRevision(raw: unknown): number {
  if (!Number.isInteger(raw) || Number(raw) < 0) {
    throw new Error("release detail is missing a valid revision; refusing mutation");
  }
  return Number(raw);
}

export function registerReleaseCommands(program: Command): void {
  const releases = program
    .command("releases")
    .description("Manage release shares.");

  releases
    .command("show <appIdOrSlug> <releaseId>")
    .description("Show a release (status, changelog, rollout) for review.")
    .option("--json", "Output JSON.", false)
    .action(async (appIdOrSlug: string, releaseId: string, opts: { json?: boolean }) => {
      const appId = await resolveAppId(appIdOrSlug);
      const detail = await apiRequest<{ release: Record<string, unknown> }>(
        `/api/apps/${appId}/releases/${releaseId}`,
      );
      if (jsonRequested(program, opts.json)) {
        console.log(JSON.stringify(detail, null, 2));
        return;
      }
      const r = detail.release as {
        id: string;
        status: string;
        changelog: string | null;
        rollout_cohort_count: number | null;
        revision: number;
      };
      console.log(`Release ${r.id}`);
      console.log(`  status:  ${r.status}`);
      console.log(`  revision: ${r.revision}`);
      console.log(`  rollout: ${r.rollout_cohort_count ?? 100}%`);
      console.log(`  changelog:`);
      console.log((r.changelog ?? "(none)").split("\n").map((l) => "    " + l).join("\n"));
    });

  releases
    .command("update <appIdOrSlug> <releaseId>")
    .description("Update a draft/active release; use to write the reviewed changelog before publish.")
    .option(
      "--changelog <text>",
      "Changelog text. Repeatable with lang=text for multiple languages.",
      (value: string, prev: string[] = []) => [...prev, value],
    )
    .option(
      "--changelog-file <path>",
      "Changelog file. Repeatable with lang=path, e.g. --changelog-file zh=zh.md --changelog-file en=en.md.",
      (value: string, prev: string[] = []) => [...prev, value],
    )
    .option("--device-group <groupId>", "Replace release scope with one exact-rollout device group UUID.")
    .option("--full", "Reset release scope to full:all.", false)
    .option(
      "--always-include-group <groupId>",
      "Always include a device group alongside the full percentage rollout. Repeatable.",
      collectRepeated,
    )
    .option("--rollout-percent <percent>", "Set the stable full-scope rollout percentage (0-100).")
    .option("--json", "Output JSON.", false)
    .action(
      async (
        appIdOrSlug: string,
        releaseId: string,
        opts: {
          changelog?: string[];
          changelogFile?: string[];
          deviceGroup?: string;
          full?: boolean;
          alwaysIncludeGroup?: string[];
          rolloutPercent?: string;
          json?: boolean;
        },
      ) => {
        const appId = await resolveAppId(appIdOrSlug);
        // Each entry is either "text/path" (single-language plain changelog)
        // or "lang=text/path". Language keys are normalized: zh -> zh-CN.
        const langAliases: Record<string, string> = { zh: "zh-CN", cn: "zh-CN" };
        const byLang: Record<string, string> = {};
        let plain: string | undefined;
        const consume = (entry: string, fromFile: boolean) => {
          const eq = entry.indexOf("=");
          if (eq > 0 && eq <= 10) {
            const langRaw = entry.slice(0, eq).trim().toLowerCase();
            const lang = langAliases[langRaw] ?? langRaw;
            const value = entry.slice(eq + 1);
            byLang[lang] = (fromFile ? readFileSync(value, "utf8") : value).trim();
          } else {
            plain = (fromFile ? readFileSync(entry, "utf8") : entry).trim();
          }
        };
        for (const entry of opts.changelog ?? []) consume(entry, false);
        for (const entry of opts.changelogFile ?? []) consume(entry, true);

        let changelog: string | undefined;
        const langs = Object.keys(byLang);
        if (langs.length > 0) {
          if (plain !== undefined) {
            throw new Error("mix of plain and lang= changelog entries; pick one style");
          }
          changelog = JSON.stringify(byLang);
        } else if (plain !== undefined) {
          changelog = plain;
        }
        const alwaysIncludeGroups = normalizeDeviceGroupIds(
          opts.alwaysIncludeGroup,
          "--always-include-group",
        );
        if (opts.deviceGroup && (opts.full || alwaysIncludeGroups.length > 0)) {
          throw new Error("--device-group cannot be combined with --full or --always-include-group");
        }
        const rolloutPercent = opts.rolloutPercent === undefined
          ? undefined
          : parseRolloutPercent(opts.rolloutPercent);
        if (
          changelog === undefined &&
          !opts.deviceGroup &&
          !opts.full &&
          alwaysIncludeGroups.length === 0 &&
          rolloutPercent === undefined
        ) {
          throw new Error(
            "nothing to update: pass --changelog(-file), a scope option, or --rollout-percent",
          );
        }
        const body: Record<string, unknown> = {};
        if (changelog !== undefined) body.changelog = changelog;
        if (opts.deviceGroup) {
          body.scopes = [{ scope_type: "device_group", scope_value: opts.deviceGroup }];
        } else if (opts.full || alwaysIncludeGroups.length > 0) {
          body.scopes = [
            { scope_type: "full", scope_value: "all" },
            ...alwaysIncludeGroups.map((groupId) => ({
              scope_type: "device_group",
              scope_value: groupId,
            })),
          ];
        }
        if (rolloutPercent !== undefined) body.rollout_cohort_count = rolloutPercent === 100 ? null : rolloutPercent;
        const detail = await apiRequest<{ release?: { revision?: unknown } }>(
          `/api/apps/${appId}/releases/${releaseId}`,
        );
        body.expected_revision = releaseRevision(detail.release?.revision);
        const updated = await apiRequest<Record<string, unknown>>(
          `/api/apps/${appId}/releases/${releaseId}`,
          { method: "PATCH", body },
        );
        if (jsonRequested(program, opts.json)) {
          console.log(JSON.stringify(updated, null, 2));
          return;
        }
        const updates = [
          changelog !== undefined ? `changelog${langs.length ? ` (${langs.join(", ")})` : ""}` : "",
          opts.deviceGroup ? `scope=device_group:${opts.deviceGroup}` : "",
          opts.full || alwaysIncludeGroups.length > 0
            ? `scope=full:all${alwaysIncludeGroups.map((groupId) => `+device_group:${groupId}`).join("")}`
            : "",
          rolloutPercent !== undefined ? `rollout=${rolloutPercent}%` : "",
        ].filter(Boolean);
        console.log(`Updated release ${releaseId} ${updates.join(" ")}.`);
      },
    );

  releases
    .command("cancel <appIdOrSlug> <releaseId>")
    .description(
      "Disable a draft or active release; build, assets and audit are kept. " +
        "A never-activated version is freed for a corrected build; an ever-activated one stays " +
        "reserved, so corrected bits need a higher version code. " +
        "Cancelling an ACTIVE release puts the release it superseded back to active, " +
        "so clients immediately start receiving that older version again.",
    )
    .option("--json", "Output JSON.", false)
    .action(async (appIdOrSlug: string, releaseId: string, opts: { json?: boolean }) => {
      const appId = await resolveAppId(appIdOrSlug);
      const result = await apiRequest<Record<string, unknown>>(
        `/api/apps/${appId}/releases/${releaseId}`,
        { method: "DELETE" },
      );
      if (jsonRequested(program, opts.json)) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      console.log(`Cancelled release ${releaseId}. Restore with \`hands releases restore\`, not by republishing.`);
    });

  releases
    .command("restore <appIdOrSlug> <releaseId>")
    .description(
      "Restore a cancelled release while no replacement owns its version. " +
        "A never-published draft returns to draft and must pass the normal publish gates; " +
        "a previously active release returns to active.",
    )
    .option("--json", "Output JSON.", false)
    .action(async (appIdOrSlug: string, releaseId: string, opts: { json?: boolean }) => {
      const appId = await resolveAppId(appIdOrSlug);
      const result = await apiRequest<Record<string, unknown>>(
        `/api/apps/${appId}/releases/${releaseId}/rollback`,
        { method: "POST" },
      );
      if (jsonRequested(program, opts.json)) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      console.log(`Restored release ${releaseId}.`);
    });

  const metadata = releases
    .command("electron-metadata")
    .description(
      "Replace a published Electron release's update metadata (latest*.yml) without re-publishing, " +
        "e.g. to switch delta patches off or stage a rollout. The version, every `files` entry and " +
        "the top-level path/sha512 must stay as built; `patches` may only name files in the build. " +
        "Every replacement is audited and can be reverted. App admin only.",
    );

  metadata
    .command("list <appIdOrSlug> <releaseId>")
    .description("List the release's metadata files and their replacement history.")
    .option("--json", "Output JSON.", false)
    .action(async (appIdOrSlug: string, releaseId: string, opts: { json?: boolean }) => {
      const appId = await resolveAppId(appIdOrSlug);
      const result = await apiRequest<{
        files: Array<{ file: string; platform: string; replaced: boolean; current: { id: string; created_by: string; created_at: number } | null; history: unknown[] }>;
      }>(`/api/apps/${appId}/releases/${releaseId}/electron-metadata`);
      if (jsonRequested(program, opts.json)) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      for (const f of result.files) {
        const source = f.current
          ? `replacement ${f.current.id} by ${f.current.created_by} at ${new Date(f.current.created_at).toISOString()}`
          : "build's own file";
        console.log(`${f.file}\t${f.platform}\t${source}\t(${f.history.length} replacement(s))`);
      }
    });

  metadata
    .command("get <appIdOrSlug> <releaseId> <file>")
    .description("Print the metadata currently served for the release (to edit and `set`).")
    .action(async (appIdOrSlug: string, releaseId: string, file: string) => {
      const appId = await resolveAppId(appIdOrSlug);
      const text = await apiRequest<string>(
        `/api/apps/${appId}/releases/${releaseId}/electron-metadata/${encodeURIComponent(file)}`,
      );
      process.stdout.write(typeof text === "string" ? text : JSON.stringify(text));
    });

  metadata
    .command("set <appIdOrSlug> <releaseId> <file>")
    .description("Serve the YAML in --from for this metadata file from now on (public within a minute).")
    .requiredOption("--from <path>", "YAML file to serve.")
    .option("--json", "Output JSON.", false)
    .action(async (appIdOrSlug: string, releaseId: string, file: string, opts: { from: string; json?: boolean }) => {
      const appId = await resolveAppId(appIdOrSlug);
      const result = await apiRequest<{ current: { id: string; sha256: string } }>(
        `/api/apps/${appId}/releases/${releaseId}/electron-metadata/${encodeURIComponent(file)}`,
        { method: "PUT", textBody: readFileSync(opts.from, "utf8"), contentType: "text/yaml; charset=utf-8", retryOnUnauthorized: false },
      );
      if (jsonRequested(program, opts.json)) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      console.log(`Serving replacement ${result.current.id} for ${file} (sha256 ${result.current.sha256}). Undo with \`hands releases electron-metadata revert\`.`);
    });

  metadata
    .command("revert <appIdOrSlug> <releaseId> <file>")
    .description("Stop serving the latest replacement: the previous one, or the build's own file, is served again.")
    .option("--json", "Output JSON.", false)
    .action(async (appIdOrSlug: string, releaseId: string, file: string, opts: { json?: boolean }) => {
      const appId = await resolveAppId(appIdOrSlug);
      const result = await apiRequest<{ reverted: { id: string }; current: { id: string } | null }>(
        `/api/apps/${appId}/releases/${releaseId}/electron-metadata/${encodeURIComponent(file)}/revert`,
        { method: "POST", retryOnUnauthorized: false },
      );
      if (jsonRequested(program, opts.json)) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      console.log(
        `Reverted ${result.reverted.id}; now serving ${result.current ? `replacement ${result.current.id}` : "the build's own file"}.`,
      );
    });

  releases
    .command("publish <appIdOrSlug> <releaseId>")
    .description("Publish a draft release (the explicit human/agent step after changelog review).")
    .option(
      "--device-group <groupId>",
      "Assert the exact stored device-group set before activation. Repeatable.",
      collectRepeated,
    )
    .option("--json", "Output JSON.", false)
    .action(async (
      appIdOrSlug: string,
      releaseId: string,
      opts: { deviceGroup?: string[]; json?: boolean },
    ) => {
      const appId = await resolveAppId(appIdOrSlug);
      const detail = await apiRequest<{
        release?: { revision?: unknown };
        scopes?: unknown;
      }>(
        `/api/apps/${appId}/releases/${releaseId}`,
      );
      const scopes = normalizeStoredScopes(detail.scopes);
      const expectedRevision = releaseRevision(detail.release?.revision);
      const assertedGroups = normalizeDeviceGroupIds(opts.deviceGroup, "--device-group");
      if (opts.deviceGroup !== undefined) {
        const storedGroups = scopes
          .filter((scope) => scope.scope_type === "device_group")
          .map((scope) => scope.scope_value)
          .sort();
        if (
          assertedGroups.length !== storedGroups.length ||
          assertedGroups.some((groupId, index) => groupId !== storedGroups[index])
        ) {
          throw new Error(
            `--device-group assertions [${assertedGroups.join(", ")}] do not match stored [${storedGroups.join(", ")}]`,
          );
        }
      }
      const result = await apiRequest<Record<string, unknown>>(
        `/api/apps/${appId}/releases/${releaseId}/publish`,
        {
          method: "POST",
          body: {
            expected_scopes: scopes,
            expected_revision: expectedRevision,
          },
        },
      );
      if (jsonRequested(program, opts.json)) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      console.log(publishResultText(releaseId, scopes.length, result));
    });

  releases
    .command("share <appIdOrSlug> <releaseId>")
    .description("Create a revocable public share page for a release (permanent until revoked by default).")
    .option("--ttl-seconds <seconds>", "Optional share lifetime in seconds.")
    .option("--expires-at <millis>", "Absolute expiration as Unix milliseconds.")
    .option(
      "--password <password>",
      "Password-protect the share page (or set QUIVER_SHARE_PASSWORD to keep it out of shell history).",
    )
    .option("--json", "Output JSON.", false)
    .action(
      async (
        appIdOrSlug: string,
        releaseId: string,
        opts: { ttlSeconds?: string; expiresAt?: string; password?: string; json?: boolean },
      ) => {
        const appId = await resolveAppId(appIdOrSlug);
        const body: { ttl_seconds?: number; expires_at?: number; password?: string } = {};
        if (opts.expiresAt) {
          body.expires_at = parsePositiveNumber(opts.expiresAt, "--expires-at");
        } else if (opts.ttlSeconds !== undefined) {
          body.ttl_seconds = parsePositiveNumber(opts.ttlSeconds, "--ttl-seconds");
        }
        const password = opts.password ?? readEnv("SHARE_PASSWORD");
        if (password) body.password = password;
        const share = await apiRequest<ReleaseShare>(
          `/api/apps/${appId}/releases/${releaseId}/shares`,
          { method: "POST", body },
        );
        if (jsonRequested(program, opts.json)) {
          console.log(JSON.stringify(share, null, 2));
          return;
        }
        console.log(`Created release share ${share.id}`);
        console.log(`  url:        ${share.share_url ?? ""}`);
        console.log(`  expires_at: ${share.expires_at === null ? "never" : new Date(share.expires_at).toISOString()}`);
        if (body.password) console.log("  password:   protected");
      },
    );

  releases
    .command("shares <appIdOrSlug> <releaseId>")
    .description("List public shares for a release.")
    .option("--json", "Output JSON.", false)
    .action(
      async (
        appIdOrSlug: string,
        releaseId: string,
        opts: { json?: boolean },
      ) => {
        const appId = await resolveAppId(appIdOrSlug);
        const res = await apiRequest<{ shares: ReleaseShare[] }>(
          `/api/apps/${appId}/releases/${releaseId}/shares`,
        );
        if (jsonRequested(program, opts.json)) {
          console.log(JSON.stringify(res, null, 2));
          return;
        }
        if (res.shares.length === 0) {
          console.log("No release shares.");
          return;
        }
        for (const share of res.shares) {
          const state = share.revoked_at
            ? "revoked"
            : share.expires_at !== null && Date.now() >= share.expires_at
              ? "expired"
              : "active";
          console.log(`${share.id}  ${state}  expires=${share.expires_at === null ? "never" : new Date(share.expires_at).toISOString()}`);
        }
      },
    );

  releases
    .command("update-share <appIdOrSlug> <releaseId> <shareId>")
    .description("Renew or change a public release share expiration; omit expiry to leave it unchanged.")
    .option("--ttl-seconds <seconds>", "New lifetime in seconds from now.")
    .option("--expires-at <millis>", "Absolute expiration as Unix milliseconds.")
    .option("--never-expires", "Make the share permanent until revoked.", false)
    .option("--json", "Output JSON.", false)
    .action(
      async (
        appIdOrSlug: string,
        releaseId: string,
        shareId: string,
        opts: { ttlSeconds?: string; expiresAt?: string; neverExpires?: boolean; json?: boolean },
      ) => {
        const appId = await resolveAppId(appIdOrSlug);
        const body: { ttl_seconds?: number; expires_at?: number | null } = {};
        if (opts.neverExpires && (opts.expiresAt !== undefined || opts.ttlSeconds !== undefined)) {
          throw new Error("--never-expires cannot be combined with --expires-at or --ttl-seconds");
        }
        if (opts.expiresAt) {
          body.expires_at = parsePositiveNumber(opts.expiresAt, "--expires-at");
        } else if (opts.neverExpires) {
          body.expires_at = null;
        } else if (opts.ttlSeconds !== undefined) {
          body.ttl_seconds = parsePositiveNumber(opts.ttlSeconds, "--ttl-seconds");
        } else {
          throw new Error("nothing to update: pass --ttl-seconds, --expires-at, or --never-expires");
        }
        const share = await apiRequest<ReleaseShare>(
          `/api/apps/${appId}/releases/${releaseId}/shares/${shareId}`,
          { method: "PATCH", body },
        );
        if (jsonRequested(program, opts.json)) {
          console.log(JSON.stringify(share, null, 2));
          return;
        }
        console.log(`Updated release share ${share.id}`);
        console.log(`  expires_at: ${share.expires_at === null ? "never" : new Date(share.expires_at).toISOString()}`);
      },
    );

  releases
    .command("revoke-share <appIdOrSlug> <releaseId> <shareId>")
    .description("Revoke a public release share.")
    .option("--json", "Output JSON.", false)
    .action(
      async (
        appIdOrSlug: string,
        releaseId: string,
        shareId: string,
        opts: { json?: boolean },
      ) => {
        const appId = await resolveAppId(appIdOrSlug);
        const res = await apiRequest<{ ok: boolean; id: string; revoked_at: number }>(
          `/api/apps/${appId}/releases/${releaseId}/shares/${shareId}`,
          { method: "DELETE" },
        );
        if (jsonRequested(program, opts.json)) {
          console.log(JSON.stringify(res, null, 2));
          return;
        }
        console.log(`Revoked release share ${res.id}`);
        console.log(`  revoked_at: ${new Date(res.revoked_at).toISOString()}`);
      },
    );

  releases
    .command("rebind-share <appIdOrSlug> <shareId>")
    .description("Rebind an unrevoked public share to another active release in the same app and channel.")
    .requiredOption("--from <releaseId>", "Expected current release UUID from a fresh share list.")
    .requiredOption("--to <releaseId>", "Target active release UUID.")
    .option("--json", "Output JSON.", false)
    .action(async (
      appIdOrSlug: string,
      shareId: string,
      opts: { from: string; to: string; json?: boolean },
    ) => {
      const appId = await resolveAppId(appIdOrSlug);
      const result = await apiRequest<{
        id: string;
        previous_release_id: string;
        release_id: string;
        target: { version_name: string; version_code: number; file_hash: string | null };
      }>(`/api/apps/${appId}/shares/${shareId}/rebind`, {
        method: "POST",
        body: { expected_release_id: opts.from, target_release_id: opts.to },
      });
      if (jsonRequested(program, opts.json)) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      console.log(`Rebound release share ${result.id}`);
      console.log(`  release: ${result.previous_release_id} -> ${result.release_id}`);
      console.log(`  target:  ${result.target.version_name} (${result.target.version_code})`);
      console.log(`  sha256:  ${result.target.file_hash ?? "unavailable"}`);
    });

  releases
    .command("distributions <appIdOrSlug> <releaseId>")
    .description("List distribution channels and state for a release (Hands + Google Play).")
    .option("--json", "Output JSON.", false)
    .action(async (appIdOrSlug: string, releaseId: string, opts: { json?: boolean }, command: Command) => {
      const appId = await resolveAppId(appIdOrSlug);
      const res = await apiRequest<{ distributions: DistributionChannel[] }>(
        `/api/apps/${appId}/releases/${releaseId}/distributions`,
      );
      // Honor the root `--json` global as well as the subcommand flag (task #140 contract).
      if (opts.json || command.optsWithGlobals<{ json?: boolean }>().json) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      if (res.distributions.length === 0) {
        console.log("No distribution channels.");
        return;
      }
      for (const channel of res.distributions) {
        const details = [
          channel.track ? `track=${channel.track}` : "",
          channel.version_code != null ? `versionCode=${channel.version_code}` : "",
          channel.rollout_percent != null ? `rollout=${channel.rollout_percent}%` : "",
        ].filter(Boolean).join("  ");
        console.log(`${channel.provider}  ${channel.state}${details ? `  ${details}` : ""}`);
      }
    });

  releases
    .command("play-status <appIdOrSlug> <releaseId>")
    .description("Show the current Google Play state for a release (track, versionCode, rollout).")
    .option("--json", "Output JSON.", false)
    .action(async (appIdOrSlug: string, releaseId: string, opts: { json?: boolean }, command: Command) => {
      const appId = await resolveAppId(appIdOrSlug);
      const res = await apiRequest<{ play: PlayDistributionState | null }>(
        `/api/apps/${appId}/releases/${releaseId}/distributions/play`,
      );
      if (opts.json || command.optsWithGlobals<{ json?: boolean }>().json) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      const play = res.play;
      if (!play) {
        console.log("No Play distribution yet.");
        return;
      }
      console.log(`Google Play state for release ${releaseId}`);
      console.log(`  track:        ${play.track ?? "(none)"}`);
      console.log(`  versionCode:  ${play.version_code ?? "(none)"}`);
      console.log(`  rollout:      ${play.rollout_percent == null ? "(not started)" : `${play.rollout_percent}%`}`);
      if (play.state && play.state !== "active") console.log(`  state:        ${play.state}`);
      console.log(`  last edit:    ${play.last_edit_id ?? "(none)"}`);
      console.log(`  last receipt: ${play.last_receipt_id ?? "(none)"}`);
    });

  releases
    .command("play-promote <appIdOrSlug> <releaseId>")
    .description("Promote the release's accepted AAB to a Google Play track (publisher role; fail-closed gates, no auto-retry).")
    .requiredOption("--track <track>", `Play track: ${PLAY_TRACK_HELP}.`)
    .option("--rollout-percent <percent>", "Staged rollout percentage (0-100); production and beta only.")
    .requiredOption("--note <note>", "Approval note written into the promotion receipt's approvals (required, non-empty).")
    .option(
      "--changes-not-sent-for-review",
      "Upload and commit with changesNotSentForReview=true (always ERROR_IF_IN_REVIEW): saved on Play, NOT sent for review. Use while another release is in review; send it later with `hands releases play-send-for-review`.",
      false,
    )
    .option(
      "--cancel-in-review <versionCodes>",
      "Withdraw the release(s) now in review and submit this one instead (CANCEL_IN_REVIEW_AND_SUBMIT). Name every in-review versionCode, comma-separated (e.g. 12400004); Hands reads the tracks first and refuses on any mismatch. Google withdraws everything in review for the app: store listing or form reviews and releases on tracks not bound in Hands are not visible to Hands and are withdrawn too.",
    )
    .option("--json", "Output JSON.", false)
    .action(async (
      appIdOrSlug: string,
      releaseId: string,
      opts: { track: string; rolloutPercent?: string; note: string; changesNotSentForReview?: boolean; cancelInReview?: string; json?: boolean },
      command: Command,
    ) => {
      const track = parsePlayTrack(opts.track);
      const rolloutPercent = opts.rolloutPercent === undefined
        ? undefined
        : parseRolloutPercent(opts.rolloutPercent);
      const appId = await resolveAppId(appIdOrSlug);
      const body: Record<string, unknown> = {
        track,
        expected_revision: await fetchReleaseRevision(appId, releaseId),
        approval: { note: opts.note },
      };
      if (rolloutPercent !== undefined) body.rollout_percent = rolloutPercent;
      // Sent only when set, so a plain promote is the same request as before.
      if (opts.changesNotSentForReview) body.changes_not_sent_for_review = true;
      if (opts.cancelInReview !== undefined) {
        if (opts.changesNotSentForReview) throw new Error("--cancel-in-review cannot be combined with --changes-not-sent-for-review");
        const codes = opts.cancelInReview.split(",").map((part) => part.trim()).filter(Boolean).map(Number);
        if (codes.length === 0 || codes.some((code) => !Number.isSafeInteger(code) || code < 1)) {
          throw new Error("--cancel-in-review takes the in-review versionCodes, comma-separated (e.g. 12400004)");
        }
        body.cancel_in_review_version_codes = codes;
      }
      let res: PlayWriteResult;
      try {
        res = await apiRequest<PlayWriteResult>(
          `/api/apps/${appId}/releases/${releaseId}/distributions/play/promote`,
          { method: "POST", body, retryOnUnauthorized: false },
        );
      } catch (err) {
        throw playWriteError("promote", err, appIdOrSlug, releaseId);
      }
      if (opts.json || command.optsWithGlobals<{ json?: boolean }>().json) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      console.log(`Promoted release ${releaseId} to Google Play.`);
      console.log(`  receipt:     ${res.receipt_id}`);
      console.log(`  play edit:   ${res.edit_id ?? "unavailable"}`);
      console.log(`  track:       ${res.track ?? track}`);
      console.log(`  versionCode: ${res.version_code ?? "unavailable"}`);
      if (res.rollout_percent != null) console.log(`  rollout:     ${res.rollout_percent}%`);
      if (opts.cancelInReview !== undefined) {
        const review = res.review;
        const before = (review?.in_review_before ?? [])
          .map((release) => `${release.track} ${release.release_name} (${release.version_codes.join(", ")})`).join("; ");
        console.log(review?.cancelled_in_review === true
          ? `  review:      withdrew ${before || "the named release"} and submitted this release for review.`
          : "  review:      the server did not confirm the withdrawal; check Play Console.");
      }
      if (opts.changesNotSentForReview) {
        const review = res.review;
        if (review?.requested === false) {
          console.log("  review:      NOT sent for review (changesNotSentForReview). Send it with:");
          console.log(`               hands releases play-send-for-review ${appIdOrSlug} ${releaseId} --track ${track} --note <note>`);
        } else {
          console.log("  review:      the server did not confirm changesNotSentForReview; check Play Console (the release may have been sent for review).");
        }
      }
    });

  releases
    .command("play-send-for-review <appIdOrSlug> <releaseId>")
    .description("Send a release uploaded with --changes-not-sent-for-review to Google Play review (publisher role; ERROR_IF_IN_REVIEW, never cancels a review in progress; no auto-retry).")
    .option("--track <track>", `Play track the release was promoted to: ${PLAY_TRACK_HELP}.`, "production")
    .requiredOption("--note <note>", "Approval note written into the receipt's approvals (required, non-empty).")
    .option("--json", "Output JSON.", false)
    .action(async (
      appIdOrSlug: string,
      releaseId: string,
      opts: { track: string; note: string; json?: boolean },
      command: Command,
    ) => {
      const track = parsePlayTrack(opts.track);
      const appId = await resolveAppId(appIdOrSlug);
      const body: Record<string, unknown> = {
        track,
        expected_revision: await fetchReleaseRevision(appId, releaseId),
        approval: { note: opts.note },
      };
      let res: PlayWriteResult;
      try {
        res = await apiRequest<PlayWriteResult>(
          `/api/apps/${appId}/releases/${releaseId}/distributions/play/send-for-review`,
          { method: "POST", body, retryOnUnauthorized: false },
        );
      } catch (err) {
        throw playWriteError("send-for-review", err, appIdOrSlug, releaseId);
      }
      if (opts.json || command.optsWithGlobals<{ json?: boolean }>().json) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      console.log(`Sent release ${releaseId} for Google Play review.`);
      console.log(`  receipt:     ${res.receipt_id}`);
      console.log(`  play edit:   ${res.edit_id ?? "unavailable"}`);
      console.log(`  track:       ${res.track ?? track}`);
      console.log(`  versionCode: ${res.version_code ?? "unavailable"}`);
      console.log(`  lifecycle:   ${res.review?.lifecycle_before ?? "unknown"} -> ${res.review?.lifecycle_after ?? "unknown"}`);
    });

  releases
    .command("play-release-notes <appIdOrSlug> <releaseId>")
    .description("Replace the Google Play release notes (What's new) of a release already promoted to a track, from the release's changelog (write it first with `hands releases update --changelog-file zh=… --changelog-file en=…`). Never changes the track, versionCode, or rollout; Google reviews the change (publisher role; ERROR_IF_IN_REVIEW, never cancels a review in progress; no auto-retry).")
    .option("--track <track>", `Play track the release was promoted to: ${PLAY_TRACK_HELP}.`, "production")
    .requiredOption("--note <note>", "Approval note written into the receipt's approvals (required, non-empty).")
    .option("--json", "Output JSON.", false)
    .action(async (
      appIdOrSlug: string,
      releaseId: string,
      opts: { track: string; note: string; json?: boolean },
      command: Command,
    ) => {
      const track = parsePlayTrack(opts.track);
      const appId = await resolveAppId(appIdOrSlug);
      const body: Record<string, unknown> = {
        track,
        expected_revision: await fetchReleaseRevision(appId, releaseId),
        approval: { note: opts.note },
      };
      let res: PlayWriteResult;
      try {
        res = await apiRequest<PlayWriteResult>(
          `/api/apps/${appId}/releases/${releaseId}/distributions/play/release-notes`,
          { method: "POST", body, retryOnUnauthorized: false },
        );
      } catch (err) {
        throw playWriteError("release-notes", err, appIdOrSlug, releaseId);
      }
      if (opts.json || command.optsWithGlobals<{ json?: boolean }>().json) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      const list = (values: string[] | undefined) => (values && values.length > 0 ? values.join(", ") : "none");
      console.log(`Updated Google Play release notes for release ${releaseId}.`);
      console.log(`  receipt:     ${res.receipt_id}`);
      console.log(`  play edit:   ${res.edit_id ?? "unavailable"}`);
      console.log(`  track:       ${res.track ?? track}`);
      console.log(`  versionCode: ${res.version_code ?? "unavailable"}`);
      console.log(`  languages:   ${list(res.release_notes?.sent)} (before: ${list(res.release_notes?.previous_languages)})`);
      if (res.release_notes?.skipped && res.release_notes.skipped.length > 0) {
        console.log(`  skipped:     ${res.release_notes.skipped.join(", ")} (no Play language mapping)`);
      }
    });

  releases
    .command("play-upload-symbols <appIdOrSlug> <releaseId>")
    .description("Upload the release build's sealed R8/ProGuard mapping and/or native debug symbols to Google Play for its versionCode, which must already be on Play. Never changes a track, rollout, or bundle. Dry run by default (publisher role; no auto-retry).")
    .option("--kinds <kinds>", "Comma-separated deobfuscation file types: proguard, nativeCode. Default: every sealed file the build has.")
    .requiredOption("--note <note>", "Approval note written into the receipt's approvals (required, non-empty).")
    .option("--commit", "Upload and commit. Without it, checks in a temporary Play edit (which may invalidate another same-user edit).", false)
    .option("--json", "Output JSON.", false)
    .action(async (
      appIdOrSlug: string,
      releaseId: string,
      opts: { kinds?: string; note: string; commit?: boolean; json?: boolean },
      command: Command,
    ) => {
      const kinds = opts.kinds === undefined ? undefined : parseDeobfuscationKinds(opts.kinds);
      const appId = await resolveAppId(appIdOrSlug);
      const body: Record<string, unknown> = {
        mode: opts.commit ? "commit" : "dry_run",
        expected_revision: await fetchReleaseRevision(appId, releaseId),
        approval: { note: opts.note },
      };
      if (kinds) body.kinds = kinds;
      let res: PlayUploadSymbolsResult;
      try {
        res = await apiRequest<PlayUploadSymbolsResult>(
          `/api/apps/${appId}/releases/${releaseId}/distributions/play/upload-symbols`,
          // A dry run also creates a Play edit and can invalidate another edit.
          { method: "POST", body, retryOnUnauthorized: false },
        );
      } catch (err) {
        throw playWriteError("upload-symbols", err, appIdOrSlug, releaseId);
      }
      if (opts.json || command.optsWithGlobals<{ json?: boolean }>().json) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      const already = res.already_uploaded ?? [];
      if ((res.files ?? []).length === 0 && already.length > 0) {
        console.log(`Nothing to upload: Google Play already has these files for versionCode ${res.version_code ?? "unavailable"} (no Play edit opened).`);
        for (const file of already) {
          console.log(`  already uploaded: ${file.type}  ${file.size_bytes} bytes  sha256=${file.sha256}  receipt=${file.prior_receipt_id}`);
        }
        return;
      }
      if (!opts.commit) {
        console.log(`Dry run: no file uploaded or receipt written; temporary Play edit deleted. Opening it may invalidate another edit by the same user.`);
        console.log(`  package:     ${res.package_name ?? "unavailable"}`);
        console.log(`  versionCode: ${res.version_code ?? "unavailable"} (${res.version_on_play ? "on Google Play" : "not confirmed on Google Play"})`);
      } else {
        console.log(`Uploaded deobfuscation files for release ${releaseId} to Google Play (no track or rollout change).`);
        console.log(`  receipt:     ${res.receipt_id ?? "unavailable"}`);
        console.log(`  play edit:   ${res.edit_id ?? "unavailable"}`);
        console.log(`  versionCode: ${res.version_code ?? "unavailable"}`);
      }
      for (const file of res.files ?? []) {
        console.log(`  ${opts.commit ? "uploaded" : "would upload"}: ${file.type}  ${file.size_bytes} bytes  sha256=${file.sha256}`);
      }
      for (const file of already) {
        console.log(`  already uploaded, skipped: ${file.type}  sha256=${file.sha256}  receipt=${file.prior_receipt_id}`);
      }
      if (!opts.commit) {
        console.log(`Run again with --commit to upload: hands releases play-upload-symbols ${appIdOrSlug} ${releaseId}${opts.kinds ? ` --kinds ${kinds!.join(",")}` : ""} --note <note> --commit`);
      }
    });

  releases
    .command("play-halt <appIdOrSlug> <releaseId>")
    .description("Pull a bad release from Google Play: halt its rollout on the track Hands promoted it to. A staged rollout stops where it is. A 100% release is halted too, and Google then offers the track's previous release to everyone who has not updated (not on internal testing, and not for the first release of a track). Devices that already installed it keep it; ship the fix with a higher versionCode via play-promote. Undo with play-resume (publisher role; no auto-retry).")
    .requiredOption("--note <note>", "Why it is pulled; written into the receipt's approvals (required, non-empty).")
    .option("--json", "Output JSON.", false)
    .action(async (
      appIdOrSlug: string,
      releaseId: string,
      opts: { note: string; json?: boolean },
      command: Command,
    ) => {
      await runRolloutStateCommand("halt", appIdOrSlug, releaseId, opts, command);
    });

  releases
    .command("play-resume <appIdOrSlug> <releaseId>")
    .description("Resume a Google Play rollout halted with play-halt: at --rollout-percent, else at the percentage it was halted at, or 100% (publisher role; no auto-retry).")
    .option("--rollout-percent <percent>", "Resume at this percentage (1-100; below 100 only on production and open testing).")
    .requiredOption("--note <note>", "Approval note written into the receipt's approvals (required, non-empty).")
    .option("--json", "Output JSON.", false)
    .action(async (
      appIdOrSlug: string,
      releaseId: string,
      opts: { note: string; rolloutPercent?: string; json?: boolean },
      command: Command,
    ) => {
      await runRolloutStateCommand("resume", appIdOrSlug, releaseId, opts, command);
    });

  releases
    .command("receipts <appIdOrSlug> <releaseId>")
    .description("List the immutable receipt chain for a release (acceptance + Play promotions).")
    .option("--json", "Output JSON.", false)
    .action(async (appIdOrSlug: string, releaseId: string, opts: { json?: boolean }, command: Command) => {
      const appId = await resolveAppId(appIdOrSlug);
      const res = await apiRequest<{ receipts: ReleaseReceipt[] }>(
        `/api/apps/${appId}/releases/${releaseId}/receipts`,
      );
      if (opts.json || command.optsWithGlobals<{ json?: boolean }>().json) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      if (res.receipts.length === 0) {
        console.log("No receipts.");
        return;
      }
      for (const receipt of res.receipts) {
        const outcome = receipt.verdict ?? receipt.result ?? "";
        const action = receipt.action ? `/${receipt.action}` : "";
        const created = receipt.created_at == null ? "" : `  ${new Date(receipt.created_at).toISOString()}`;
        console.log(`${receipt.id}  ${receipt.kind}${action}  ${outcome}${created}`);
      }
    });
}

async function resolveAppId(slugOrId: string): Promise<string> {
  if (slugOrId.length === 36 && slugOrId.split("-").length === 5) {
    return slugOrId;
  }
  // A deploy token names its own app; a scoped one may not list apps at all.
  const tokenAppId = await deployTokenAppId(slugOrId);
  if (tokenAppId) return tokenAppId;
  const res = await apiRequest<{ apps: AppRow[] }>("/api/apps");
  const match = res.apps.find((a) => a.slug === slugOrId);
  if (!match) {
    console.error(`No app with slug '${slugOrId}'.`);
    process.exit(1);
  }
  return match.id;
}

async function deployTokenAppId(slug: string): Promise<string | null> {
  const token = resolveAuthToken();
  if (!token?.startsWith("qvdt_")) return null;
  try {
    const me = await apiRequest<{ deploy_token?: { app_id: string; app_slug: string } }>("/api/auth/me");
    return me.deploy_token?.app_slug === slug ? me.deploy_token.app_id : null;
  } catch {
    return null;
  }
}

function parsePositiveNumber(value: string, flag: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${flag} must be a positive number`);
  }
  return Math.floor(parsed);
}

/**
 * What `releases publish` prints. An app that requires human approval answers an
 * agent's publish with 202 `pending_approval`: nothing was published yet.
 */
export function publishResultText(releaseId: string, scopeCount: number, result: Record<string, unknown>): string {
  if (result.status === "pending_approval") {
    const request = typeof result.approval_request_id === "string" ? ` (approval request ${result.approval_request_id})` : "";
    const next = typeof result.next_action === "string" ? `\n${result.next_action}` : "";
    return `Release ${releaseId} is not published yet: it is waiting for a human to approve it${request}.${next}`;
  }
  return `Published release ${releaseId} with ${scopeCount} exact scope${scopeCount === 1 ? "" : "s"}.`;
}
