import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { extname, join } from "node:path";
import type { Command } from "commander";
import { agentAwareFetch, apiRequest, getApiBase, QuiverApiError, warnNo401Retry } from "../lib/api.js";
import { jsonRequested } from "../lib/json_output.js";

/**
 * `hands app-store` -- App Store release through Hands (which holds the App Store
 * Connect key). Every command that changes something at Apple is a dry run unless
 * --commit is passed: prepare, release and the metadata pushes print Hands' plan,
 * submit and withdraw print what they would act on.
 */

type AppRow = { id: string; slug: string };

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg"]);
/** Must match the server's per-push bound. */
export const MAX_SCREENSHOT_PUSH_BYTES = 24 * 1024 * 1024;

async function resolveAppId(input: string): Promise<string> {
  if (/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(input)) return input;
  const { apps } = await apiRequest<{ apps: AppRow[] }>("/api/apps");
  const app = apps.find((item) => item.slug === input);
  if (!app) throw new Error(`App not found: ${input}`);
  return app.id;
}

interface StatusResponse {
  version_id: string;
  version_string: string | null;
  state: string | null;
  build_attached: boolean;
  pending_submission: { id: string; state: string | null } | null;
}

/** Pending-submission text; a rejected one needs a fix and a resubmit, not waiting. */
export function describePendingSubmission(pending: StatusResponse["pending_submission"]): string {
  if (!pending) return "none";
  if (pending.state === "UNRESOLVED_ISSUES") return `${pending.id} (UNRESOLVED_ISSUES — Apple rejected; fix then submit again)`;
  return `${pending.id} (${pending.state})`;
}

async function status(appId: string, versionString: string, platform?: string): Promise<StatusResponse> {
  return apiRequest<StatusResponse>(`/api/apps/${appId}/app-store/status`, {
    query: { version_string: versionString, ...(platform ? { platform } : {}) },
  });
}

/** --version-id wins; otherwise --version-name is resolved through the status endpoint. */
async function resolveVersionId(appId: string, opts: { versionName?: string; versionId?: string; platform?: string }): Promise<string> {
  if (opts.versionId && opts.versionName) throw new Error("pass --version-name or --version-id, not both");
  if (opts.versionId) return opts.versionId;
  if (!opts.versionName) throw new Error("pass --version-name <marketing version> or --version-id <ASC version id>");
  return (await status(appId, opts.versionName, opts.platform)).version_id;
}

export interface PreflightFinding {
  severity: "error" | "warning" | "info";
  check: string;
  locale?: string;
  display_type?: string;
  resource?: string;
  message: string;
  fix?: string;
}

export interface PreflightReport {
  version_id: string;
  version_string: string | null;
  state: string | null;
  ready: boolean;
  findings: PreflightFinding[];
  checked: string[];
  not_checkable: Array<{ check: string; reason: string }>;
}

async function preflight(appId: string, versionId: string): Promise<PreflightReport> {
  return apiRequest<PreflightReport>(`/api/apps/${appId}/app-store/versions/${encodeURIComponent(versionId)}/preflight`);
}

const SEVERITY_HEADINGS: Array<[PreflightFinding["severity"], string]> = [["error", "Errors"], ["warning", "Warnings"], ["info", "Info"]];

/** Findings grouped by severity, one row each: check, locale/display type, message, resource, fix. */
export function formatPreflight(report: PreflightReport, opts: { only?: PreflightFinding["severity"][] } = {}): string {
  const lines: string[] = [];
  lines.push(`Preflight ${report.version_string ?? "?"} (${report.version_id}, ${report.state ?? "unknown"}): ${report.ready ? "READY" : "NOT READY"}`);
  for (const [severity, heading] of SEVERITY_HEADINGS) {
    if (opts.only && !opts.only.includes(severity)) continue;
    const rows = report.findings.filter((f) => f.severity === severity);
    if (rows.length === 0) continue;
    lines.push(`${heading} (${rows.length}):`);
    for (const f of rows) {
      const where = [f.locale, f.display_type].filter(Boolean).join(" ");
      lines.push(`  ${f.check.padEnd(28)} ${where ? `${where}: ` : ""}${f.message}`);
      if (f.resource) lines.push(`      resource: ${f.resource}`);
      if (f.fix) lines.push(`      fix: ${f.fix}`);
    }
  }
  if (!opts.only) {
    lines.push(`Checked: ${report.checked.join(", ") || "(none)"}`);
    for (const n of report.not_checkable) lines.push(`Not checked: ${n.check} -- ${n.reason}`);
  }
  return lines.join("\n");
}

export const hasPreflightErrors = (report: PreflightReport) => report.findings.some((f) => f.severity === "error");

export interface ScreenshotSetPlan {
  locale: string;
  display_type: string;
  files: string[];
}

async function subdirs(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  return entries.filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name).sort();
}

/**
 * Read `<dir>/<locale>/<display_type>/NN-name.png`. Locale and display type are
 * passed through as written (en-US, APP_IPHONE_67); the server validates both.
 * Files are ordered by name, numeric-aware, which is the App Store display order.
 */
export async function collectScreenshotSets(dir: string, locales?: string[]): Promise<ScreenshotSetPlan[]> {
  const sets: ScreenshotSetPlan[] = [];
  for (const locale of await subdirs(dir)) {
    if (locales && !locales.includes(locale)) continue;
    for (const displayType of await subdirs(join(dir, locale))) {
      const folder = join(dir, locale, displayType);
      const entries = await readdir(folder, { withFileTypes: true });
      const names = entries.filter((e) => e.isFile() && !e.name.startsWith(".")).map((e) => e.name);
      for (const name of names) {
        if (!IMAGE_EXTENSIONS.has(extname(name).toLowerCase())) throw new Error(`${join(folder, name)}: only .png, .jpg and .jpeg are uploaded`);
      }
      const files = names.sort((a, b) => a.localeCompare(b, "en", { numeric: true })).map((name) => join(folder, name));
      if (files.length > 0) sets.push({ locale, display_type: displayType, files });
    }
  }
  if (locales) {
    const missing = locales.filter((l) => !sets.some((s) => s.locale === l));
    if (missing.length) throw new Error(`--locales names locales with no screenshots in ${dir}: ${missing.join(", ")}`);
  }
  return sets;
}

async function buildScreenshotRequest(sets: ScreenshotSetPlan[], mode: "dry_run" | "commit") {
  const parts: Array<{ name: string; path: string; bytes: Buffer }> = [];
  let total = 0;
  const declared = [];
  for (const set of sets) {
    const images = [];
    for (const path of set.files) {
      const bytes = await readFile(path);
      const name = `img${parts.length + 1}`;
      parts.push({ name, path, bytes });
      total += bytes.byteLength;
      images.push({ part: name, sha256: createHash("sha256").update(bytes).digest("hex") });
    }
    declared.push({ locale: set.locale, display_type: set.display_type, images });
  }
  if (total > MAX_SCREENSHOT_PUSH_BYTES) {
    throw new Error(`screenshots total ${total} bytes; Hands accepts ${MAX_SCREENSHOT_PUSH_BYTES} per push. Push fewer locales at a time with --locales.`);
  }
  return { request: { mode, sets: declared }, parts };
}

async function postMultipart<T>(path: string, request: { mode: "dry_run" | "commit" }, parts: Array<{ name: string; path: string; bytes: Buffer }>): Promise<T> {
  const url = new URL(path, getApiBase());
  const res = await agentAwareFetch((bearer) => {
    const form = new FormData();
    form.append("request", JSON.stringify(request));
    for (const part of parts) {
      const type = extname(part.path).toLowerCase() === ".png" ? "image/png" : "image/jpeg";
      form.append(part.name, new Blob([new Uint8Array(part.bytes)], { type }), part.path.split(/[\\/]/).pop());
    }
    const headers: Record<string, string> = { accept: "application/json" };
    if (bearer) headers.authorization = `Bearer ${bearer}`;
    return fetch(url.toString(), { method: "POST", headers, body: form });
  }, { retryOnUnauthorized: request.mode !== "commit" });
  if (request.mode === "commit") warnNo401Retry(res.status);
  const text = await res.text();
  let data: unknown = text;
  try { data = JSON.parse(text); } catch { /* keep text */ }
  if (!res.ok) {
    const message = data && typeof data === "object" && "error" in data ? String((data as { error: unknown }).error) : `${res.status} ${res.statusText}`;
    throw new QuiverApiError(res.status, data, message);
  }
  return data as T;
}

/**
 * A refused or failed push still carries the plan / per-item detail. Print it (or
 * the whole body under --json) before the top-level handler prints the error.
 */
async function withDetail<T>(json: boolean, format: (body: any) => string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof QuiverApiError && error.body && typeof error.body === "object") {
      const body = error.body as Record<string, unknown>;
      if (json) console.log(JSON.stringify(body, null, 2));
      else if (body.sets || body.localizations || body.results || body.versions || body.version || body.other_versions || body.category || body.app_infos) console.error(format(body));
    }
    throw error;
  }
}

export interface ScreenshotInspection {
  version_id: string;
  localizations: Array<{ locale: string; sets: Array<{ id: string; display_type: string | null; screenshots: Array<{
    id: string; file_name: string | null; width: number | null; height: number | null; state: string | null;
  }> }> }>;
}

export function formatScreenshotInspection(body: ScreenshotInspection): string {
  const lines = [`Version ${body.version_id}`];
  if (!body.localizations.length) lines.push("  No localizations returned.");
  for (const localization of body.localizations) {
    lines.push(`  ${localization.locale}:`);
    if (!localization.sets.length) lines.push("    No screenshot sets.");
    for (const set of localization.sets) {
      lines.push(`    ${set.display_type ?? "(type not returned)"} (${set.id})`);
      if (!set.screenshots.length) lines.push("      No screenshots.");
      for (const shot of set.screenshots) {
        const dimensions = shot.width != null && shot.height != null ? `${shot.width}x${shot.height}` : "dimensions unavailable";
        lines.push(`      ${shot.file_name ?? shot.id}: ${dimensions}, ${shot.state ?? "state unavailable"}`);
      }
    }
  }
  return lines.join("\n");
}

export function formatScreenshotResult(body: any): string {
  const lines: string[] = [];
  const v = body.version;
  if (v) lines.push(`Version ${v.version_string} (${v.id}, ${v.state})`);
  for (const set of body.sets ?? []) {
    const head = `  ${set.locale} ${set.display_type}: ${set.blocker ? `BLOCKED (${set.blocker})` : set.action}${set.status ? ` -> ${set.status}` : ""}`;
    lines.push(head);
    if (set.existing && set.desired && !set.status) lines.push(`      ${set.existing.length} on Apple -> ${set.desired.length} requested`);
    for (const image of set.images ?? []) {
      lines.push(`      #${image.index + 1} ${image.screenshot_id ?? "-"} ${image.state}${image.error ? ` (${image.error})` : ""}${image.errors?.length ? ` ${image.errors.map((e: any) => e.code).join(",")}` : ""}`);
    }
  }
  // Failed and pending sets are listed apart: pending is not a rejection, but not done either.
  // What to do next comes from the server's next_action (printed with the error code).
  if (body.failed_sets?.length) lines.push(`Failed: ${body.failed_sets.join(", ")}`);
  if (body.pending_sets?.length) lines.push(`Uploaded, still processing at Apple: ${body.pending_sets.join(", ")}`);
  if (body.outcome === "planned") lines.push("Dry run: nothing was written. Run again with --commit to apply.");
  else if (body.outcome === "no_changes") lines.push("No changes: Apple already has these screenshots in this order.");
  else if (body.outcome === "committed") lines.push("Committed and read back from Apple.");
  return lines.join("\n");
}

/**
 * Worker answers 202 SCREENSHOTS_PENDING (ok: false) when Apple accepted the uploads but
 * is still processing them. That is not success: turn it into an error so the command
 * exits non-zero with its own code (SCREENSHOTS_FAILED, a 502, already throws).
 */
export function assertScreenshotsConfirmed<T>(body: T): T {
  const b = body as { ok?: unknown; error?: unknown; code?: unknown } | null;
  if (b && typeof b === "object" && b.ok === false) {
    throw new QuiverApiError(202, body, String(b.error ?? b.code ?? "screenshot push not confirmed"));
  }
  return body;
}

function preview(value: string | null | undefined): string {
  if (value === undefined) return "(not sent)";
  if (value === null) return "(unset)";
  const flat = value.replace(/\s+/g, " ");
  const chars = [...flat];
  return JSON.stringify(chars.length > 60 ? `${chars.slice(0, 60).join("")}…` : flat) + ` [${[...value].length}]`;
}

export function formatLocalizationResult(body: any): string {
  const lines: string[] = [];
  const v = body.version;
  if (v) lines.push(`Version ${v.version_string} (${v.id}, ${v.state})`);
  for (const plan of body.localizations ?? []) {
    const missing = plan.blocker === "missing_required_fields" && plan.missing_fields?.length ? `: ${plan.missing_fields.join(", ")}` : "";
    lines.push(`  ${plan.blocker ? `BLOCKED (${plan.blocker}${missing})` : plan.action.padEnd(9)} ${plan.locale}`);
    for (const field of plan.changed_fields ?? []) {
      lines.push(`      ${field}: ${preview(plan.before?.[field])} -> ${preview(plan.after?.[field])}`);
    }
  }
  for (const result of body.results ?? []) {
    if (!body.localizations) lines.push(`  ${result.status.padEnd(13)} ${result.locale}`);
  }
  for (const mismatch of body.mismatches ?? []) lines.push(`  read-back mismatch: ${mismatch.locale} ${mismatch.field}`);
  if (body.outcome === "planned") lines.push("Dry run: nothing was written. Run again with --commit to apply.");
  else if (body.outcome === "committed") lines.push("Committed and read back from Apple.");
  else if (body.outcome === "no_changes") lines.push("No changes.");
  return lines.join("\n");
}

/**
 * localizations file: { "<locale>": { description, keywords, promotionalText,
 * marketingUrl, supportUrl, whatsNew } }. Passed through; the server validates.
 */
export function parseLocalizationsFile(raw: unknown): Record<string, Record<string, string>> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("localizations file must be a JSON object keyed by locale");
  for (const [locale, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${locale}: expected an object of fields`);
  }
  return raw as Record<string, Record<string, string>>;
}

/** Do not claim success from a malformed 2xx or readback that differs from the request. */
export function assertAppInfoConfirmed<T>(body: T, requested: Record<string, unknown>): T {
  const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
  function reject(): never { throw new QuiverApiError(502, body, "App Information write result was not confirmed"); }
  const value: unknown = body;
  if (!object(value)) return reject();
  if (value.ok !== true || (value.outcome !== "committed" && value.outcome !== "no_changes")
    || typeof value.operation_id !== "string" || !value.operation_id.trim() || value.recovery_required !== false
    || !Array.isArray(value.mismatches) || value.mismatches.length !== 0 || !Array.isArray(value.results)
    || !object(value.readback) || !Array.isArray(value.readback.localizations) || !("primary_category" in value.readback)) return reject();
  const results: unknown[] = value.results;
  const readback = value.readback;
  const localizations: unknown = requested.localizations === undefined ? {} : requested.localizations;
  if (!object(localizations) || (requested.primary_category !== undefined && typeof requested.primary_category !== "string")) return reject();
  const targets = Object.keys(localizations);
  if (requested.primary_category !== undefined) targets.push("primary_category");
  if (!targets.length || results.length !== targets.length) return reject();
  const byTarget = new Map<string, Record<string, unknown>>();
  for (const result of results) {
    if (!object(result) || typeof result.target !== "string" || !targets.includes(result.target) || byTarget.has(result.target)
      || (result.status !== "written" && result.status !== "unchanged")) return reject();
    byTarget.set(result.target, result);
  }
  if (value.outcome === "no_changes" && results.some((r) => (r as Record<string, unknown>).status !== "unchanged")) return reject();
  if (value.outcome === "committed" && !results.some((r) => (r as Record<string, unknown>).status === "written")) return reject();
  for (const [locale, fields] of Object.entries(localizations)) {
    if (!object(fields) || !Object.keys(fields).length || Object.entries(fields).some(([key, text]) => !["name", "subtitle"].includes(key) || typeof text !== "string")) return reject();
    const matches = (readback.localizations as unknown[]).filter((row) => object(row) && row.locale === locale);
    if (matches.length !== 1 || !object(matches[0]) || !object(matches[0].fields)) return reject();
    const row = matches[0];
    const readFields = row.fields as Record<string, unknown>;
    if (Object.entries(fields).some(([key, text]) => readFields[key] !== text)) return reject();
    const id = byTarget.get(locale)?.localization_id;
    if (typeof id !== "string" || !id || row.id !== id) return reject();
  }
  if (requested.primary_category !== undefined && readback.primary_category !== requested.primary_category) return reject();
  return body;
}

/** Only recognize complete, specific result shapes; unknown failures need caution. */
export function appInfoFailureNeedsWarning(error: unknown): boolean {
  if (!(error instanceof QuiverApiError) || !error.body || typeof error.body !== "object" || Array.isArray(error.body)) return true;
  const b = error.body as Record<string, unknown>;
  if ((b.code === "APP_INFO_COMMIT_UNVERIFIED" || b.code === "APP_INFO_CLIENT_UPGRADE_REQUIRED") && error.status === 409) return false;
  if (b.code !== "APP_INFO_RECOVERY_REQUIRED" && b.code !== "APP_INFO_WRITE_FAILED" && b.code !== "APP_INFO_READBACK_MISMATCH") return true;
  if (typeof b.operation_id !== "string" || !b.operation_id.trim() || typeof b.recovery_required !== "boolean" || !Array.isArray(b.results) || !b.results.length) return true;
  if (b.results.some((r: unknown) => !r || typeof r !== "object" || Array.isArray(r) || typeof (r as Record<string, unknown>).target !== "string" || !["written", "unchanged", "failed", "unknown", "not_attempted"].includes(String((r as Record<string, unknown>).status)))) return true;
  if ((b.code === "APP_INFO_RECOVERY_REQUIRED" || b.code === "APP_INFO_READBACK_MISMATCH") && !b.recovery_required) return true;
  return !b.recovery_required && b.results.some((r: Record<string, unknown>) => r.status === "unknown");
}

export function formatAppInfoResult(body: any): string {
  const lines: string[] = [];
  if (body.version) {
    const v = body.version;
    lines.push(`Version ${v.version_string ?? v.versionString ?? "?"} (${v.id}, ${v.platform ?? "?"}, ${v.state})${body.app_info ? `; App Information ${body.app_info.id} (${body.app_info.state})` : ""}`);
  }
  for (const version of body.other_versions ?? []) lines.push(`  Other version: ${version.versionString ?? version.version_string ?? "?"} (${version.id}, ${version.platform}, ${version.state})`);
  for (const info of body.app_infos ?? []) lines.push(`  App Information: ${info.id} (${info.state})`);
  if (body.observed_platforms) lines.push(`  Platforms observed in version records: ${body.observed_platforms.join(", ") || "(none)"} (may omit newly added platforms)`);
  for (const p of body.localizations ?? []) {
    lines.push(`  ${p.locale}: ${p.blocker ? `BLOCKED (${p.blocker})` : p.action}`);
    for (const field of p.changed_fields ?? []) lines.push(`    ${field}: ${preview(p.before?.[field])} -> ${preview(p.after?.[field])}`);
  }
  if (body.category) lines.push(`  primary category: ${body.category.before ?? "(unset)"} -> ${body.category.after}${body.category.blocker ? ` BLOCKED (${body.category.blocker}${body.category.unavailable_platforms?.length ? `: ${body.category.unavailable_platforms.join(", ")}` : ""})` : ` (${body.category.action})`}`);
  if (body.locale_consistency?.missing_app_info?.length) lines.push(`  Version languages missing in App Information: ${body.locale_consistency.missing_app_info.join(", ")}`);
  if (body.locale_consistency?.missing_version?.length) lines.push(`  App Information languages missing in the selected version: ${body.locale_consistency.missing_version.join(", ")}`);
  for (const r of body.results ?? []) {
    lines.push(`  ${r.target}: ${r.status}${r.error ? ` — ${[r.error.provider_code, r.error.error, r.error.provider_cause].filter(Boolean).join(": ")}` : ""}`);
    for (const e of r.error?.provider_errors ?? []) lines.push(`    ${[e.code, e.title, e.detail].filter(Boolean).join(": ")}`);
  }
  for (const m of body.mismatches ?? []) lines.push(`  read-back mismatch: ${m.target} ${m.field}`);
  if (body.recovery_required) lines.push(`Recovery required for operation ${body.operation_id}: inspect Apple and the operation lock before retrying; the lock may already be absent.`);
  if (body.outcome === "planned") lines.push("Dry run: nothing written; name availability is not checked or reserved. App Information is shared across platforms and not bound to this version. Run again with --commit to write.");
  else if (body.outcome === "committed") lines.push("Committed and read back from Apple.");
  else if (body.outcome === "no_changes") lines.push("No changes; requested fields match Apple.");
  return lines.join("\n");
}

export type AscApiResult = { method: string; path: string; status: number; rate_limit: { limit: number; remaining: number } | null; body: unknown; truncated?: boolean; error?: string };

/** Validates the CLI arguments of `app-store api` before anything is sent. */
export async function buildAscApiCall(method: string, path: string, body?: string): Promise<{ method: string; path: string; body?: unknown }> {
  const m = method.toUpperCase();
  if (!["GET", "POST", "PATCH", "DELETE"].includes(m)) throw new Error("method must be GET, POST, PATCH or DELETE");
  if (!/^\/v\d+\//.test(path)) throw new Error("path must be an App Store Connect API path starting with /v<N>/, e.g. /v1/apps");
  if (body === undefined) return { method: m, path };
  if (m === "GET") throw new Error("a GET request takes no --body");
  let text = body;
  if (body.startsWith("@")) {
    try { text = await readFile(body.slice(1), "utf8"); } catch (error) { throw new Error(`cannot read ${body.slice(1)}: ${(error as Error).message}`); }
  }
  try { return { method: m, path, body: JSON.parse(text) }; } catch { throw new Error("--body must be valid JSON"); }
}

export const ANALYTICS_REPORTS = ["downloads", "engagement", "installs"] as const;
export const ANALYTICS_COLUMNS = ["date", "event", "detail", "campaign", "source_type", "source_info", "page_type", "device", "territory"] as const;

export type AppStoreBreakdown = {
  report: string;
  report_name: string;
  granularity: string;
  from: string;
  to: string;
  by: string[];
  where: Record<string, string[]>;
  periods: string[];
  rows: Array<Record<string, string | number | null>>;
  truncated: boolean;
  note: string;
};

/** Query string for GET /stats/app-store/breakdown; --where column=value repeats, `(none)` is Apple's empty value. */
export function buildAnalyticsQuery(opts: {
  report?: string; granularity?: string; from?: string; to?: string; by?: string; event?: string[]; where?: string[]; limit?: string;
}): URLSearchParams {
  const q = new URLSearchParams();
  for (const k of ["report", "granularity", "from", "to", "by", "limit"] as const) if (opts[k]) q.set(k, opts[k]!);
  for (const e of opts.event ?? []) q.append("event", e);
  for (const w of opts.where ?? []) {
    const eq = w.indexOf("=");
    const column = eq > 0 ? w.slice(0, eq).trim().toLowerCase() : "";
    if (!(ANALYTICS_COLUMNS as readonly string[]).includes(column)) {
      throw new Error(`--where expects column=value with column one of ${ANALYTICS_COLUMNS.join(", ")}; got "${w}"`);
    }
    q.append(column, w.slice(eq + 1));
  }
  return q;
}

/** Aligned text table of a breakdown, then periods and the privacy note. */
export function formatAnalytics(b: AppStoreBreakdown): string {
  const filters = Object.entries(b.where).map(([k, v]) => `${k}=${v.map((x) => (x === "" ? "(none)" : x)).join("|")}`).join(", ");
  const lines = [`${b.report_name}, ${b.granularity}, periods starting ${b.from}..${b.to}${filters ? `; ${filters}` : ""}`];
  if (b.rows.length === 0) {
    lines.push("No rows (Apple has not published this report for the range, or dropped every row below its privacy threshold).");
  } else {
    const hasUnique = b.rows.some((r) => r.unique_counts !== null && r.unique_counts !== undefined);
    const header = [...b.by, "counts", ...(hasUnique ? ["unique_counts"] : [])];
    const cells = b.rows.map((r) => header.map((h) => {
      const v = r[h];
      return v === "" ? "(none)" : v === null || v === undefined ? "-" : String(v);
    }));
    const widths = header.map((h, i) => Math.max(h.length, ...cells.map((c) => c[i]!.length)));
    const fmt = (c: string[]) => c.map((v, i) => (i >= b.by.length ? v.padStart(widths[i]!) : v.padEnd(widths[i]!))).join("  ").trimEnd();
    lines.push(fmt(header), ...cells.map(fmt));
    if (b.truncated) lines.push(`(more rows: raise --limit)`);
  }
  lines.push(`Periods with data: ${b.periods.length ? b.periods.join(", ") : "none"}`);
  lines.push(`Note: ${b.note}`);
  return lines.join("\n");
}

export function registerAppStoreCommands(program: Command): void {
  const group = program.command("app-store").description("App Store release through Hands: prepare, listing text, screenshots, preflight, submit, withdraw, release, phased release, status, Detailed analytics breakdowns (analytics), and raw App Store Connect API calls (api). Writes need --commit.");

  group
    .command("status <appIdOrSlug>")
    .description("Review state of one version: state, build attached, pending submission. Read-only.")
    .requiredOption("--version-name <version>", "Marketing version, e.g. 1.17.0.")
    .option("--platform <platform>", "IOS (default) or MAC_OS.")
    .option("--json", "Output JSON.", false)
    .action(async (appIdOrSlug: string, opts: { versionName: string; platform?: string; json?: boolean }) => {
      const result = await status(await resolveAppId(appIdOrSlug), opts.versionName, opts.platform);
      if (jsonRequested(program, opts.json)) { console.log(JSON.stringify(result, null, 2)); return; }
      console.log(`${result.version_string} ${result.version_id}: ${result.state}; build ${result.build_attached ? "attached" : "not attached"}; pending submission: ${describePendingSubmission(result.pending_submission)}`);
    });

  group
    .command("preflight <appIdOrSlug>")
    .description("Read-only submission readiness of one version: build, listing fields, app info, screenshots, review details, open submissions. Exits non-zero when any error is found.")
    .option("--version-name <version>", "Marketing version, e.g. 1.17.0 (resolved to its ASC id).")
    .option("--version-id <id>", "ASC appStoreVersions id.")
    .option("--platform <platform>", "Platform for --version-name lookup: IOS (default) or MAC_OS.")
    .option("--json", "Output JSON.", false)
    .action(async (appIdOrSlug: string, opts: { versionName?: string; versionId?: string; platform?: string; json?: boolean }) => {
      const appId = await resolveAppId(appIdOrSlug);
      const report = await preflight(appId, await resolveVersionId(appId, opts));
      console.log(jsonRequested(program, opts.json) ? JSON.stringify(report, null, 2) : formatPreflight(report));
      if (hasPreflightErrors(report)) process.exitCode = 1;
    });

  group
    .command("prepare <appIdOrSlug>")
    .description("Create, reuse, or rename the App Store version and attach a build. Dry run by default; --commit writes.")
    .requiredOption("--version-name <version>", "Marketing version, e.g. 1.17.0.")
    .option("--build <ascBuildId>", "App Store Connect build id to attach.")
    .option("--platform <platform>", "IOS (default) or MAC_OS.")
    .option("--release-type <type>", "MANUAL | AFTER_APPROVAL. Applied to a created, reused or renamed version; omitted keeps Apple's value (MANUAL on create).")
    .option("--commit", "Apply the plan.", false)
    .option("--json", "Output JSON.", false)
    .action(async (appIdOrSlug: string, opts: { versionName: string; build?: string; platform?: string; releaseType?: string; commit?: boolean; json?: boolean }) => {
      const appId = await resolveAppId(appIdOrSlug);
      const json = jsonRequested(program, opts.json);
      const result = await withDetail(json, (b) => JSON.stringify(b.versions ?? b, null, 2), () =>
        apiRequest<any>(`/api/apps/${appId}/app-store/versions`, {
          method: "POST",
          retryOnUnauthorized: !opts.commit,
          body: {
            version_string: opts.versionName,
            mode: opts.commit ? "commit" : "dry_run",
            ...(opts.build ? { asc_build_id: opts.build } : {}),
            ...(opts.platform ? { platform: opts.platform } : {}),
            ...(opts.releaseType ? { release_type: opts.releaseType } : {}),
          },
        }));
      if (json) { console.log(JSON.stringify(result, null, 2)); return; }
      const what = result.action === "renamed"
        ? `rename ${result.previous_version_string} (${result.version_id}, ${result.state}) to ${result.version_string}`
        : result.action === "reused" ? `reuse ${result.version_string} (${result.version_id}, ${result.state})` : `create ${result.version_string}`;
      const rt = result.changes?.release_type;
      if (result.mode === "dry_run") {
        console.log(`Dry run: would ${what}${opts.build ? ` and attach build ${opts.build}` : ""}${rt ? `; release type ${rt.from ?? "(new)"} -> ${rt.to}` : ""}. Nothing was written. Run again with --commit to apply.`);
      } else {
        console.log(`Done: ${result.action} ${result.version_string} (${result.version_id}, ${result.state}); build ${result.build_attached === null ? "unknown" : result.build_attached ? result.build_id : "not attached"}; release type ${result.release_type}. Read back from Apple.`);
      }
    });

  group
    .command("api <appIdOrSlug> <method> <path>")
    .description("Call any App Store Connect API endpoint with the app's stored key and print Apple's JSON, e.g. `hands app-store api raft-ios GET '/v1/apps/123/analyticsReportRequests'`. App admins only. A non-GET call is a dry run unless --commit is given; Apple may not allow it to be undone.")
    .option("--body <json>", "JSON request body, or @file to read it from a file.")
    .option("--commit", "Send a POST, PATCH or DELETE (without it, only shows what would be sent).", false)
    .action(async (appIdOrSlug: string, method: string, path: string, opts: { body?: string; commit?: boolean }) => {
      const call = await buildAscApiCall(method, path, opts.body);
      if (call.method !== "GET" && !opts.commit) {
        console.log(`Dry run: would send ${call.method} ${call.path}${call.body !== undefined ? ` with body ${JSON.stringify(call.body)}` : ""}. Nothing was sent. Run again with --commit to send it.`);
        return;
      }
      const appId = await resolveAppId(appIdOrSlug);
      const result = await apiRequest<AscApiResult>(`/api/apps/${appId}/app-store/api`, {
        method: "POST",
        body: call,
        // A write to Apple must not be replayed on a token refresh.
        retryOnUnauthorized: call.method === "GET",
      });
      console.log(JSON.stringify(result, null, 2));
      if (result.status >= 400 || result.truncated) process.exitCode = 1;
    });

  const collect = (v: string, prev: string[] = []) => [...prev, v];
  group
    .command("analytics <appIdOrSlug>")
    .description("App Store Detailed analytics reports (downloads, store engagement, installs/deletions) broken down by campaign, source, page type, device or territory, from what Hands ingested. Any app member. Apple drops small rows, most in daily reports, so the default is weekly.")
    .option("--report <report>", `Which Detailed report: ${ANALYTICS_REPORTS.join(", ")}.`, "downloads")
    .option("--granularity <g>", "daily, weekly or monthly report instances.", "weekly")
    .option("--by <columns>", `Comma-separated columns to group by: ${ANALYTICS_COLUMNS.join(", ")}.`, "campaign")
    .option("--event <value>", "Keep one Download Type or Event (repeatable), e.g. 'first-time download', redownload, 'page view', impression, tap, install, delete. Default: first-time downloads for the downloads report; the others group by event.", collect)
    .option("--where <column=value>", "Keep rows whose column equals the value (repeatable; `(none)` matches Apple's empty value), e.g. campaign=website_download.", collect)
    .option("--from <date>", "First period start date (YYYY-MM-DD); default 90 days before --to.")
    .option("--to <date>", "Last period start date (YYYY-MM-DD); default today.")
    .option("--limit <n>", "Rows to return (1-1000).", "100")
    .option("--json", "Output raw JSON.", false)
    .action(async (appIdOrSlug: string, opts: { report?: string; granularity?: string; by?: string; event?: string[]; where?: string[]; from?: string; to?: string; limit?: string; json?: boolean }) => {
      const query = buildAnalyticsQuery(opts);
      const appId = await resolveAppId(appIdOrSlug);
      const result = await apiRequest<AppStoreBreakdown>(`/api/apps/${appId}/stats/app-store/breakdown?${query.toString()}`);
      console.log(jsonRequested(program, opts.json) ? JSON.stringify(result, null, 2) : formatAnalytics(result));
    });

  const screenshots = group.command("screenshots").description("App Store screenshot sets.");
  screenshots
    .command("inspect <appIdOrSlug>")
    .description("Read screenshot sets, Apple's returned display types, dimensions and states. Makes no store writes.")
    .option("--version-name <version>", "Marketing version (resolved to its ASC id).")
    .option("--version-id <id>", "ASC appStoreVersions id.")
    .option("--platform <platform>", "Platform for --version-name lookup.")
    .option("--locale <locale>", "Only this locale, for example en-US.")
    .option("--json", "Output JSON.", false)
    .action(async (appIdOrSlug: string, opts: { versionName?: string; versionId?: string; platform?: string; locale?: string; json?: boolean }) => {
      const appId = await resolveAppId(appIdOrSlug);
      const versionId = await resolveVersionId(appId, opts);
      const report = await apiRequest<ScreenshotInspection>(`/api/apps/${appId}/app-store/versions/${encodeURIComponent(versionId)}/screenshots`, {
        query: opts.locale ? { locale: opts.locale } : {},
      });
      console.log(jsonRequested(program, opts.json) ? JSON.stringify(report, null, 2) : formatScreenshotInspection(report));
    });
  screenshots
    .command("push <appIdOrSlug>")
    .description("Replace screenshot sets from <dir>/<locale>/<display_type>/NN.png. Identical sets are skipped. Dry run by default; --commit writes (deletes and re-uploads changed sets). Duo selectors are read-only until Apple writes are verified.")
    .requiredOption("--dir <dir>", "Screenshots directory, e.g. shots/en-US/APP_IPHONE_67/01.png.")
    .option("--version-name <version>", "Marketing version (resolved to its ASC id).")
    .option("--version-id <id>", "ASC appStoreVersions id.")
    .option("--platform <platform>", "Platform for --version-name lookup.")
    .option("--locales <list>", "Only these locales, comma-separated.")
    .option("--commit", "Apply the plan.", false)
    .option("--json", "Output JSON.", false)
    .action(async (appIdOrSlug: string, opts: { dir: string; versionName?: string; versionId?: string; platform?: string; locales?: string; commit?: boolean; json?: boolean }) => {
      if (!(await stat(opts.dir).catch(() => null))?.isDirectory()) throw new Error(`${opts.dir} is not a directory`);
      const locales = opts.locales?.split(",").map((l) => l.trim()).filter(Boolean);
      const sets = await collectScreenshotSets(opts.dir, locales);
      if (sets.length === 0) throw new Error(`${opts.dir} has no <locale>/<display_type>/ image folders`);
      const appId = await resolveAppId(appIdOrSlug);
      const versionId = await resolveVersionId(appId, opts);
      const { request, parts } = await buildScreenshotRequest(sets, opts.commit ? "commit" : "dry_run");
      const json = jsonRequested(program, opts.json);
      const result = await withDetail(json, formatScreenshotResult, async () => assertScreenshotsConfirmed(
        await postMultipart<any>(`/api/apps/${appId}/app-store/versions/${encodeURIComponent(versionId)}/screenshots`, request, parts)));
      console.log(json ? JSON.stringify(result, null, 2) : formatScreenshotResult(result));
    });

  const localizations = group.command("localizations").description("App Store listing text (appStoreVersionLocalizations).");
  localizations
    .command("push <appIdOrSlug>")
    .description("Write listing text from a JSON file keyed by locale. Dry run by default; --commit writes.")
    .requiredOption("--file <json>", '{"en-US":{"description":"...","keywords":"...","promotionalText":"...","whatsNew":"...","supportUrl":"...","marketingUrl":"..."}}')
    .option("--version-name <version>", "Marketing version (resolved to its ASC id).")
    .option("--version-id <id>", "ASC appStoreVersions id.")
    .option("--platform <platform>", "Platform for --version-name lookup.")
    .option("--commit", "Apply the plan.", false)
    .option("--json", "Output JSON.", false)
    .action(async (appIdOrSlug: string, opts: { file: string; versionName?: string; versionId?: string; platform?: string; commit?: boolean; json?: boolean }) => {
      let raw: unknown;
      try { raw = JSON.parse(await readFile(opts.file, "utf8")); } catch (error) { throw new Error(`cannot read ${opts.file}: ${(error as Error).message}`); }
      const body = { mode: opts.commit ? "commit" : "dry_run", localizations: parseLocalizationsFile(raw) };
      const appId = await resolveAppId(appIdOrSlug);
      const versionId = await resolveVersionId(appId, opts);
      const json = jsonRequested(program, opts.json);
      const result = await withDetail(json, formatLocalizationResult, () =>
        apiRequest<any>(`/api/apps/${appId}/app-store/versions/${encodeURIComponent(versionId)}/localizations`, { method: "POST", body, retryOnUnauthorized: !opts.commit }));
      console.log(json ? JSON.stringify(result, null, 2) : formatLocalizationResult(result));
    });

  const appInfo = group.command("app-info").description("Shared App Information: localized name, subtitle and primary category.");
  appInfo.command("push <appIdOrSlug>")
    .description("Preview or update shared App Information from JSON. Preview does not reserve a name; --commit writes and reads back.")
    .requiredOption("--file <json>", '{"primary_category":"PRODUCTIVITY","localizations":{"en-US":{"name":"...","subtitle":"..."}}}')
    .requiredOption("--version-name <version>", "Exact editable version string (also sent as a confirmation).")
    .option("--version-id <id>", "Optional ASC version ID; must still match --version-name.")
    .option("--platform <platform>", "Platform for version lookup, IOS by default.")
    .option("--commit", "Write to App Store Connect (dry run by default).", false)
    .option("--json", "Output JSON.", false)
    .action(async (appIdOrSlug: string, opts: { file: string; versionName: string; versionId?: string; platform?: string; commit?: boolean; json?: boolean }) => {
      let raw: unknown;
      try { raw = JSON.parse(await readFile(opts.file, "utf8")); } catch (error) { throw new Error(`cannot read ${opts.file}: ${(error as Error).message}`); }
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("app-info file must be an object with localizations and/or primary_category");
      const obj = raw as Record<string, unknown>;
      if (Object.keys(obj).some((key) => key !== "localizations" && key !== "primary_category")) throw new Error("app-info file has unsupported fields");
      const appId = await resolveAppId(appIdOrSlug);
      const versionId = opts.versionId ?? (await status(appId, opts.versionName, opts.platform)).version_id;
      const body = { ...obj, mode: opts.commit ? "commit" : "dry_run", version_string: opts.versionName, ...(opts.commit ? { commit_contract_version: 1 } : {}) };
      const json = jsonRequested(program, opts.json);
      try {
        const response = await withDetail(json, formatAppInfoResult, () =>
          apiRequest<any>(`/api/apps/${appId}/app-store/versions/${encodeURIComponent(versionId)}/app-info`, { method: "POST", body, retryOnUnauthorized: !opts.commit }));
        const result = opts.commit ? assertAppInfoConfirmed(response, obj) : response;
        console.log(json ? JSON.stringify(result, null, 2) : formatAppInfoResult(result));
      } catch (error) {
        // A lost connection, intermediary 401 or malformed reply can hide a completed
        // write. Do not invite an immediate retry when no trustworthy result exists.
        if (opts.commit && appInfoFailureNeedsWarning(error)) {
          console.error("Write result could not be confirmed. Do not retry until the release owner has checked Apple and any operation lock.");
        }
        throw error;
      }
    });

  group
    .command("submit <appIdOrSlug>")
    .description("Submit a prepared version for App Store review. Without --commit, only shows what would be submitted and the preflight errors.")
    .requiredOption("--version-name <version>", "Marketing version to submit.")
    .option("--platform <platform>", "IOS (default) or MAC_OS.")
    .option("--commit", "Really submit for review.", false)
    .option("--json", "Output JSON.", false)
    .action(async (appIdOrSlug: string, opts: { versionName: string; platform?: string; commit?: boolean; json?: boolean }) => {
      const appId = await resolveAppId(appIdOrSlug);
      const current = await status(appId, opts.versionName, opts.platform);
      const json = jsonRequested(program, opts.json);
      if (!opts.commit) {
        // Readiness from the read-only preflight. A server without the route (or a
        // failed read) must not break the dry run, so its failure is only reported.
        let report: PreflightReport | null = null;
        let preflightError: string | null = null;
        try { report = await preflight(appId, current.version_id); } catch (error) { preflightError = error instanceof Error ? error.message : String(error); }
        if (json) { console.log(JSON.stringify({ mode: "dry_run", would_submit: current, preflight: report, ...(preflightError ? { preflight_error: preflightError } : {}) }, null, 2)); return; }
        console.log(`Dry run: would submit ${current.version_string} (${current.version_id}, ${current.state}; build ${current.build_attached ? "attached" : "NOT attached"}). Pending submission: ${describePendingSubmission(current.pending_submission)}.`);
        if (report) {
          console.log(formatPreflight(report, { only: ["error"] }));
          if (hasPreflightErrors(report)) console.log("Apple will likely refuse this submission; fix the errors above (details: hands app-store preflight).");
        } else {
          console.log(`Preflight unavailable: ${preflightError}`);
        }
        console.log("Run again with --commit to submit for review.");
        return;
      }
      const result = await apiRequest<any>(`/api/apps/${appId}/app-store/versions/${encodeURIComponent(current.version_id)}/submit`, { method: "POST", retryOnUnauthorized: false });
      console.log(json ? JSON.stringify(result, null, 2) : result.resubmitted
        ? `Resubmitted ${current.version_string} (${current.version_id}) in its rejected review submission ${result.submission_id}.`
        : `Submitted ${current.version_string} (${current.version_id}); review submission ${result.submission_id}.`);
    });

  group
    .command("release <appIdOrSlug> <versionId>")
    .description("Release an approved version (PENDING_DEVELOPER_RELEASE) to the App Store. IRREVERSIBLE. Dry run by default; --commit releases. --version (and --build) must match what Apple holds.")
    .requiredOption("--version-name <version>", "Exact marketing version the version must have, e.g. 1.17.0.")
    .option("--build <ascBuildId>", "Exact App Store Connect build id that must be attached.")
    .option("--commit", "Really release (cannot be undone).", false)
    .option("--json", "Output JSON.", false)
    .action(async (appIdOrSlug: string, versionId: string, opts: { versionName: string; build?: string; commit?: boolean; json?: boolean }) => {
      const appId = await resolveAppId(appIdOrSlug);
      const json = jsonRequested(program, opts.json);
      const result = await withDetail(json, (b) => JSON.stringify(b, null, 2), () =>
        apiRequest<any>(`/api/apps/${appId}/app-store/versions/${encodeURIComponent(versionId)}/release`, {
          method: "POST",
          retryOnUnauthorized: !opts.commit,
          body: {
            mode: opts.commit ? "commit" : "dry_run",
            version_string: opts.versionName,
            ...(opts.build ? { asc_build_id: opts.build } : {}),
          },
        }));
      if (json) { console.log(JSON.stringify(result, null, 2)); return; }
      if (result.outcome === "planned") {
        const v = result.version ?? {};
        console.log(`Dry run: would release ${v.version_string} (${v.version_id}, ${v.state}; build ${v.build_id ?? "unknown"}). Nothing was sent.`);
        console.log("Run again with --commit to release. This cannot be undone.");
      } else if (result.outcome === "released") {
        console.log(`Released ${result.version_string} (${result.version_id}): Apple shows ${result.observed_state}.`);
      } else {
        console.log(`Release requested for ${result.version_string ?? result.version?.version_string} (${result.version_id ?? result.version?.version_id}); Apple shows ${result.observed_state ?? "unknown"} and releases asynchronously.${result.prior_operation_id ? ` Already requested earlier (operation ${result.prior_operation_id}); nothing new was sent.` : ""}`);
        console.log("Check with `hands app-store status` until READY_FOR_SALE. Do not release again.");
      }
    });

  group
    .command("withdraw <appIdOrSlug>")
    .description("Withdraw the pending review of a version (cancels its review submission). Without --commit, only shows what would be withdrawn.")
    .requiredOption("--version-name <version>", "Marketing version whose review to withdraw.")
    .option("--platform <platform>", "IOS (default) or MAC_OS.")
    .option("--commit", "Really withdraw.", false)
    .option("--json", "Output JSON.", false)
    .action(async (appIdOrSlug: string, opts: { versionName: string; platform?: string; commit?: boolean; json?: boolean }) => {
      const appId = await resolveAppId(appIdOrSlug);
      const current = await status(appId, opts.versionName, opts.platform);
      const json = jsonRequested(program, opts.json);
      if (!opts.commit) {
        if (json) { console.log(JSON.stringify({ mode: "dry_run", would_withdraw: current }, null, 2)); return; }
        console.log(`Dry run: would withdraw the pending review of ${current.version_string} (${current.version_id}, ${current.state}).`);
        console.log("Run again with --commit to withdraw.");
        return;
      }
      const result = await apiRequest<any>(`/api/apps/${appId}/app-store/withdraw`, { method: "POST", body: { version_id: current.version_id }, retryOnUnauthorized: false });
      console.log(json ? JSON.stringify(result, null, 2) : `Withdrew review submission ${result.submission_id} for ${current.version_string}.`);
    });

  group
    .command("phased-release <appIdOrSlug>")
    .description("Show or change a version's phased release (Apple rolls an update out to users with automatic updates over 7 days). --enable before the version goes live; --pause to stop a bad version (up to 30 days), --resume, or --complete to give it to everyone now. A version released without phased release cannot be paused. Changes are a dry run unless --commit.")
    .requiredOption("--version-name <version>", "Marketing version, e.g. 1.39.0.")
    .option("--platform <platform>", "IOS (default) or MAC_OS.")
    .option("--enable", "Turn phased release on (before release).", false)
    .option("--pause", "Pause an active phased release.", false)
    .option("--resume", "Resume a paused phased release.", false)
    .option("--complete", "Release to all users now.", false)
    .option("--commit", "Really make the change.", false)
    .option("--json", "Output JSON.", false)
    .action(async (appIdOrSlug: string, opts: {
      versionName: string; platform?: string; enable?: boolean; pause?: boolean; resume?: boolean; complete?: boolean; commit?: boolean; json?: boolean;
    }) => {
      const actions = (["enable", "pause", "resume", "complete"] as const).filter((name) => opts[name]);
      if (actions.length > 1) throw new Error("pass at most one of --enable, --pause, --resume, --complete");
      const action = actions[0] ?? "show";
      const appId = await resolveAppId(appIdOrSlug);
      const result = await apiRequest<any>(`/api/apps/${appId}/app-store/phased-release`, {
        method: "POST",
        body: {
          version_string: opts.versionName,
          ...(opts.platform ? { platform: opts.platform } : {}),
          action,
          mode: opts.commit ? "commit" : "dry_run",
        },
        retryOnUnauthorized: false,
      });
      if (jsonRequested(program, opts.json)) { console.log(JSON.stringify(result, null, 2)); return; }
      const phased = result.phased_release;
      const describe = phased
        ? `${phased.state ?? "unknown"}${phased.current_day != null ? `, day ${phased.current_day} of 7` : ""}${phased.total_pause_days ? `, paused ${phased.total_pause_days} day(s) so far` : ""}`
        : "off (add --enable --commit before release; a live version without it went to everyone at once)";
      console.log(`${result.version_string} (${result.version_state ?? "unknown state"}): phased release ${describe}`);
      if (action === "show") return;
      if (result.planned_state && !opts.commit) {
        console.log(`Dry run: would set it to ${result.planned_state}. Run again with --commit.`);
      } else if (result.changed === false) {
        console.log("Already in that state; nothing changed.");
      } else if (result.readback_confirmed === false) {
        console.log("Apple accepted the change but has not confirmed it yet; check again with `hands app-store phased-release`.");
      }
    });
}
