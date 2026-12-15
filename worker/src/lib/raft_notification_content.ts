/** Safe presentation of Hands events for Raft. Transport and retries live in the route. */
import { isFeedbackThreadEvent } from "./raft_notification_identity";
import { playFailureNotificationLines } from "./play_failure_notification";

type Payload = Record<string, unknown>;
interface Presentation {
  icon: string;
  title: string;
}

const MAX_MESSAGE_LENGTH = 4_000;
const MAX_FIELD_LENGTH = 500;
const MAX_TEST_NOTES_LENGTH = 1_000;
const MAX_FEEDBACK_PREVIEW_LENGTH = 180;
const MAX_COMMENT_PREVIEW_LENGTH = 300;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLI_APP_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,99}$/i;

const SAFE_PAYLOAD_FIELDS: ReadonlyArray<readonly [string, string]> = [
  ["kind", "kind"], ["track", "track"],
  ["channel", "channel"], ["distribution", "distribution"], ["platform", "platform"],
  ["failure code", "failure_code"], ["reason code", "reason_code"], ["ticket", "ticket_id"],
  ["release", "release_id"], ["build id", "build_id"], ["package", "package_name"],
];

function record(value: unknown): Payload {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Payload : {};
}

function safeValue(value: unknown): string | null {
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") return null;
  const text = String(value).replace(/[\r\n]+/g, " ").trim();
  return text.length > 0 ? text.slice(0, MAX_FIELD_LENGTH) : null;
}

// User-supplied text cannot create Raft mentions, links, or Markdown. This is
// a bounded preview, not a secret scrubber.
function safePreview(value: unknown, limit: number): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value.replace(/https?:\/\/[^\s]+/gi, "[link]").replace(/[\s\u0000-\u001f\u007f]+/gu, " ").trim();
  if (!cleaned) return null;
  const chars = Array.from(cleaned);
  const shortened = chars.length > limit ? `${chars.slice(0, limit).join("")}…` : cleaned;
  return shortened.replace(/[@#]/g, "$&\u200b").replace(/[\\`*_{}\[\]()<>!|]/g, "\\$&");
}

function safeNotes(value: unknown, limit: number, preserveFormatting = false): string | null {
  if (typeof value !== "string") return null;
  const lines = value.replace(/https?:\/\/[^\s]+/gi, "[link]")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, " ")
    .split("\n").map((line) => {
      if (!preserveFormatting) return line.replace(/[^\S\n]+/gu, " ").trim();
      // Cards use plain Text, so preserve intentional spaces and list nesting.
      // Normalize other whitespace to spaces and keep blank lines truly blank.
      return line.trim() ? line.replace(/[^\S\n]/gu, " ") : "";
    }).join("\n").replace(/\n{3,}/g, "\n\n");
  const cleaned = preserveFormatting ? lines.replace(/^\n+|\n+$/g, "") : lines.trim();
  if (!cleaned.trim()) return null;
  const chars = Array.from(cleaned);
  const shortened = chars.length > limit ? `${chars.slice(0, limit).join("")}…` : cleaned;
  // Fenced code is plain text: keep punctuation legible, but break backtick
  // runs so untrusted notes cannot close the fence or produce mentions.
  return shortened.replace(/[@#`]/g, "$&\u200b");
}

function feedbackPreview(payload: Payload): string[] {
  if (payload.kind !== "feedback" && payload.kind !== "bug") return [];
  const preview = safePreview(payload.message, MAX_FEEDBACK_PREVIEW_LENGTH);
  return preview ? [`Feedback: ${preview}`] : [];
}

function testflightNote(payload: Payload, preserveFormatting: boolean): { locale: string; note: string } | null {
  const notes = record(payload.what_to_test);
  const locales = Object.keys(notes).filter((locale) => /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(locale)).sort();
  const locale = locales.includes("zh-Hans") ? "zh-Hans" : locales[0];
  const note = locale ? safeNotes(notes[locale], MAX_TEST_NOTES_LENGTH, preserveFormatting) : null;
  return locale && note ? { locale, note } : null;
}

/** The card can preserve indentation; the established `content` text cannot change, and the card layout sent to text destinations follows the card. */
export function raftNotificationCardTestNotes(body: Payload): string | null {
  return testflightNote(record(body.payload), true)?.note ?? null;
}

function testflightDetails(payload: Payload): string[] {
  const lines: string[] = [];
  const selected = testflightNote(payload, false);
  if (selected) lines.push(`Test notes (${selected.locale}):\n\`\`\`text\n  ${selected.note.replace(/\n/g, "\n  ")}\n\`\`\``);
  const commit = safeValue(payload.source_commit);
  if (commit && /^[0-9a-f]{7,64}$/i.test(commit)) lines.push(`source commit: ${commit}`);
  return lines;
}

// Event-specific presentation is registered here; the common safe field and
// footer rules below apply consistently to every event.
const PRESENTATIONS = new Map<string, Presentation>([
  ["app_store:version_state_changed", { icon: "🍎", title: "App Store version status changed" }],
  ["app_store:build_upload_state_changed", { icon: "📦", title: "App Store build upload status changed" }],
  ["testflight:upload_processing", { icon: "📦", title: "TestFlight upload processing" }],
  ["testflight:internal_distribution_ready", { icon: "✈️", title: "TestFlight ready for internal testing" }],
  ["testflight:external_state_changed", { icon: "✈️", title: "TestFlight external testing status changed" }],
  ["testflight:crash_submission_created", { icon: "💥", title: "TestFlight crash report received" }],
  ["crash:new_group", { icon: "💥", title: "New crash group" }],
  ["crash:new_in_version", { icon: "🆕", title: "First crash of this kind in this version" }],
  ["crash:spike", { icon: "📈", title: "Crash spike" }],
  ["error:new_group", { icon: "⚠️", title: "New error group" }],
  ["error:spike", { icon: "📈", title: "Error spike" }],
  ["google_play:release_state_changed", { icon: "▶️", title: "Google Play release status changed" }],
  ["google_play:submission_succeeded", { icon: "✅", title: "Google Play submission succeeded" }],
  ["google_play:submission_failed", { icon: "⚠️", title: "Google Play submission failed" }],
  ["google_play:access_failed", { icon: "🔑", title: "Google Play access failing" }],
  ["google_play:access_restored", { icon: "✅", title: "Google Play access restored" }],
  ["appgallery:invitation_state_changed", { icon: "📱", title: "AppGallery test status changed" }],
  ["appgallery:package_state_changed", { icon: "📦", title: "AppGallery package status changed" }],
  ["release:new", { icon: "📦", title: "Release activated" }],
  ["release:draft_created", { icon: "📝", title: "Release draft created" }],
  ["release:superseded", { icon: "🔄", title: "Release superseded" }],
  ["release:published", { icon: "🚀", title: "Release published" }],
  ["release:rolled_back", { icon: "↩️", title: "Release rolled back" }],
  ["release:channel_emptied", { icon: "🛑", title: "Release channel has no active release" }],
  ["release:cancelled", { icon: "🛑", title: "Release cancelled" }],
  ["build:succeeded", { icon: "✅", title: "Build succeeded" }],
  ["build:failed", { icon: "⚠️", title: "Build failed" }],
]);

const ROLLOUT_FIELDS = new Map<string, string>([
  ["release", "rollout"],
  ["google_play", "rollout_percent"],
]);

function standardFields(payload: Payload, build: Payload): string[] {
  const lines: string[] = [];
  const value = (key: string) => safePreview(safeValue(payload[key]) ?? safeValue(build[key]), MAX_FIELD_LENGTH);
  for (const label of ["status", "state"] as const) {
    const current = value(label);
    const previous = value(`previous_${label}`);
    if (current) lines.push(`${label}: ${previous && previous !== current ? `${previous} → ` : ""}${current}`);
    else if (previous) lines.push(`previous ${label}: ${previous}`);
  }
  const version = value("version_string") ?? value("version");
  const versionName = value("version_name");
  const buildNumber = value("build_number");
  const versionCode = value("version_code");
  if (version || versionName) lines.push(`version: ${version ?? versionName}`);
  if (version && versionName && version !== versionName) lines.push(`version name: ${versionName}`);
  if (buildNumber) lines.push(`build: ${buildNumber}`);
  // Never "code" next to a number: iOS offers such text as a one-time code.
  if (versionCode && versionCode !== buildNumber) lines.push(`version number: ${versionCode}`);
  const seen = new Set<string>();
  for (const [label, key] of SAFE_PAYLOAD_FIELDS) {
    if (seen.has(label)) continue;
    const rendered = value(key);
    if (!rendered) continue;
    seen.add(label);
    lines.push(`${label}: ${rendered}`);
  }
  for (const [label, value] of [
    ["description", payload.state_label],
    ["version transition", payload.version_transition],
    ["build transition", payload.version_code_transition],
    ["groups", payload.groups_display],
  ] as const) {
    const text = safePreview(value, MAX_FIELD_LENGTH);
    if (text) lines.push(`${label}: ${text}`);
  }
  return lines;
}

/** Use the same source field as the displayed market heading. */
export function raftNotificationRawState(body: Payload): string | null {
  const payload = record(body.payload);
  const build = record(payload.build);
  const event = safeValue(body.event) ?? "";
  return MARKET_EVENTS.has(event) ? safeValue(payload.state) ?? safeValue(build.state)
    : safeValue(payload.status) ?? safeValue(build.status) ?? safeValue(payload.state) ?? safeValue(build.state);
}

/** Current state for the card badge, independent of the formatted transition. */
export function raftNotificationCurrentState(body: Payload): string | null {
  const state = raftNotificationRawState(body);
  const event = safeValue(body.event) ?? "";
  return safePreview((state && marketStateLabel(event, state)) ?? state, MAX_FIELD_LENGTH);
}

function rolloutField(event: string, payload: Payload): string[] {
  const separator = event.indexOf(":");
  const field = separator >= 0 ? ROLLOUT_FIELDS.get(event.slice(0, separator)) : undefined;
  const value = field ? payload[field] : null;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100
    ? [`rollout: ${value}%`] : [];
}

function truncateMessage(value: string, limit: number): string {
  const clipped = value.slice(0, limit);
  return /[\uD800-\uDBFF]$/.test(clipped) ? clipped.slice(0, -1) : clipped;
}

function truncateMarketContent(value: string, limit: number): string {
  const clipped = truncateMessage(value, limit);
  if (clipped.length === value.length) return clipped;
  const open = clipped.lastIndexOf("\n```text\n");
  if (open < 0 || clipped.indexOf("\n```", open + "\n```text\n".length) >= 0) return clipped;
  const prefix = truncateMessage(value, Math.max(0, limit - 5));
  return prefix.includes("\n```text\n") ? `${prefix}\n\`\`\`` : prefix;
}

function humanTime(value: string): string {
  return value.replace(/^(\d{4}-\d\d-\d\d)T(\d\d:\d\d:\d\d(?:\.\d+)?)Z$/, "$1 $2 UTC");
}

interface NotificationApp {
  id: string;
  slug: string | null;
  name: string | null;
  dashboardOrigin?: string | null;
  /** For feedback:new, who reported it and from which Raft server, read from the ticket. */
  feedbackReporter?: { handle: string | null; server: string | null } | null;
  /** The ticket was filed before this destination saw it: an update starts its thread. */
  earlierFeedback?: boolean;
  /** A comment or status change says who and what (comment excerpt, reason); without it, only that it happened. */
  feedbackDetail?: boolean;
}

// Who wrote a comment or changed a status. A reporter is named from the
// ticket's attribution, never from the opaque reporter id; staff actors are
// stored as raft:<handle>@<server> or another bounded label.
function feedbackActor(type: unknown, actor: unknown, reporter: NotificationApp["feedbackReporter"]): string | null {
  if (type === "reporter") {
    const handle = safePreview(reporter?.handle, 80);
    const server = safePreview(reporter?.server, 80);
    return handle || server ? `Reporter · ${[handle, server].filter(Boolean).join(" · ")}` : "Reporter";
  }
  if (type === "system") return "Hands";
  if (type !== "staff") return null;
  const raw = typeof actor === "string" ? actor : "";
  const raft = /^raft:([^@\s]+)@([^\s]+)$/.exec(raw);
  if (raft) return safePreview(`${raft[1]} · ${raft[2]}`, 120);
  return raw && raw !== "admin" ? safePreview(raw, 80) : "Team";
}

export function feedbackLink(origin: string | null | undefined, appId: string | null, ticketId: string | null): string | null {
  if (!origin || !appId || !ticketId || !UUID_RE.test(appId)) return null;
  try {
    const url = new URL(origin);
    if (url.protocol !== "https:" || url.pathname !== "/" || url.search || url.hash || url.username || url.password) return null;
    return `${url.origin}/apps/${appId}/feedback/${ticketId}`;
  } catch {
    return null;
  }
}

/** The ticket fields an earlier ticket's root message is built from. */
export interface EarlierFeedbackTicket {
  id: string;
  kind: string;
  message: string;
  version_name: string | null;
  version_code: number | null;
  created_at: number;
}

/**
 * The first message of a thread that starts with an update to a ticket this
 * destination never announced: laid out like a new ticket (app, preview,
 * reporter, version, link), titled as earlier feedback, timed at filing.
 */
export function formatEarlierFeedbackRoot(
  ticket: EarlierFeedbackTicket,
  app: NotificationApp,
): string {
  return formatRaftNotificationMessage({
    event: "feedback:new",
    app_id: app.id,
    payload: {
      ticket_id: ticket.id,
      kind: ticket.kind,
      message: ticket.message.slice(0, 500),
      version_name: ticket.version_name,
      version_code: ticket.version_code,
      occurred_at: new Date(ticket.created_at).toISOString(),
    },
  }, { ...app, earlierFeedback: true });
}

/** A deterministic, content-free root when a destination first sees a ticket update. */
export function formatExistingFeedbackRoot(body: Payload, appId: string): string | null {
  const ticketId = record(body.payload).ticket_id;
  if (!UUID_RE.test(appId) || typeof ticketId !== "string" || !UUID_RE.test(ticketId)) return null;
  // Only immutable IDs are used: a retry must reproduce the exact same body
  // even if the app name, slug, or dashboard origin changes in between.
  return `📮 **Existing feedback**\n📖 View more: \`hands feedback show ${appId} ${ticketId}\``;
}

const PLAY_STATES: Readonly<Record<string, string>> = {
  RELEASE_LIFECYCLE_STATE_DRAFT: "Draft",
  RELEASE_LIFECYCLE_STATE_NOT_SENT_FOR_REVIEW: "Not sent for review",
  RELEASE_LIFECYCLE_STATE_IN_REVIEW: "In review",
  RELEASE_LIFECYCLE_STATE_APPROVED_NOT_PUBLISHED: "Approved; waiting for release",
  RELEASE_LIFECYCLE_STATE_NOT_APPROVED: "Review rejected",
  RELEASE_LIFECYCLE_STATE_PUBLISHED: "Available on track (may be partially rolled out or paused)",
};
const TESTFLIGHT_STATES: Readonly<Record<string, string>> = {
  READY_FOR_BETA_TESTING: "Ready for beta testing",
  IN_BETA_TESTING: "Beta testing",
  BETA_APPROVED: "Approved for beta testing",
  BETA_REJECTED: "Beta review rejected",
  EXPIRED: "Build expired",
  PROCESSING_EXCEPTION: "Build processing failed",
  MISSING_EXPORT_COMPLIANCE: "Export compliance information needed",
  IN_EXPORT_COMPLIANCE_REVIEW: "Export compliance in review",
  READY_FOR_BETA_SUBMISSION: "Ready to submit for beta review",
  WAITING_FOR_BETA_REVIEW: "Waiting for beta review",
  IN_BETA_REVIEW: "In beta review",
  NOT_APPLICABLE: "External testing not available",
};
const APP_STORE_STATES: Readonly<Record<string, string>> = {
  PREPARE_FOR_SUBMISSION: "Preparing for submission",
  READY_FOR_REVIEW: "Ready to submit for review",
  WAITING_FOR_EXPORT_COMPLIANCE: "Waiting for export compliance",
  WAITING_FOR_REVIEW: "Waiting for review",
  IN_REVIEW: "In review",
  PENDING_DEVELOPER_RELEASE: "Approved; waiting for developer release",
  PENDING_APPLE_RELEASE: "Waiting for Apple release",
  ACCEPTED: "Accepted",
  PROCESSING_FOR_DISTRIBUTION: "Processing for distribution",
  READY_FOR_SALE: "Ready for distribution",
  REPLACED_WITH_NEW_VERSION: "Replaced with a new version",
  REJECTED: "Review rejected",
  METADATA_REJECTED: "Metadata rejected",
  DEVELOPER_REJECTED: "Withdrawn by developer",
  INVALID_BINARY: "Build is invalid",
};
const UPLOAD_STATES: Readonly<Record<string, string>> = {
  AWAITING_UPLOAD: "Waiting for upload", PROCESSING: "Processing upload",
  COMPLETE: "Upload processed", FAILED: "Upload processing failed",
};
const AGC_TEST_STATES: Readonly<Record<string, string>> = {
  uploading: "Uploading invitation-test build", processing: "Processing invitation-test build",
  ready: "Ready to submit for invitation testing", failed: "Upload or processing failed",
  testing_review: "Invitation test in review", testing_scheduled: "Approved; waiting for testing to start",
  testing_active: "Invitation testing open", rejected: "Invitation test review rejected", stopped: "Invitation testing stopped",
};
const AGC_PACKAGE_STATES: Readonly<Record<string, string>> = {
  uploading: "Uploading market package", processing: "Market package uploaded; processing",
  ready: "Market package processed", failed: "Market package upload or processing failed",
};
const MARKET_EVENTS = new Set([
  "testflight:upload_processing", "testflight:internal_distribution_ready", "testflight:external_state_changed",
  "testflight:crash_submission_created", "app_store:version_state_changed", "app_store:build_upload_state_changed",
  "google_play:submission_succeeded", "google_play:submission_failed", "google_play:release_state_changed",
  "appgallery:invitation_state_changed", "appgallery:package_state_changed",
]);

function marketStateLabel(event: string, state: string): string | null {
  if (event === "google_play:submission_failed" && state === "SUBMISSION_FAILED") return "Failed";
  if (event === "google_play:release_state_changed") return PLAY_STATES[state] ?? null;
  if (event === "testflight:external_state_changed" || event === "testflight:internal_distribution_ready") return TESTFLIGHT_STATES[state] ?? null;
  if (event === "app_store:version_state_changed") return APP_STORE_STATES[state] ?? null;
  if (event === "testflight:upload_processing" || event === "app_store:build_upload_state_changed") return UPLOAD_STATES[state] ?? null;
  if (event === "appgallery:invitation_state_changed") return AGC_TEST_STATES[state] ?? null;
  if (event === "appgallery:package_state_changed") return AGC_PACKAGE_STATES[state] ?? null;
  return null;
}

function appleConsoleLink(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.origin === "https://appstoreconnect.apple.com" && !url.username && !url.password
      && !url.search && !url.hash && /^\/apps\/\d+\/?$/.test(url.pathname) ? url.href : null;
  } catch { return null; }
}

function marketMessage(event: string, payload: Payload, build: Payload, app: string | null,
  cliApp: string | null, ticketId: string | null, occurred: string | null): string {
  const state = safeValue(payload.state) ?? safeValue(build.state);
  const previous = safeValue(payload.previous_state);
  const status = state ? marketStateLabel(event, state) : null;
  const isPlay = event.startsWith("google_play:");
  const isAgc = event.startsWith("appgallery:");
  const isAppStore = event.startsWith("app_store:");
  const isCrash = event === "testflight:crash_submission_created";
  const isReceipt = event === "google_play:submission_succeeded" || event === "google_play:submission_failed";
  const service = isPlay ? "Google Play" : isAgc ? "AppGallery"
    : isAppStore ? "App Store" : "TestFlight";
  let label = status ?? "Status changed";
  let icon = isPlay ? "▶️" : isAgc ? "📱" : isAppStore ? "🍎" : "✈️";
  if (event === "testflight:upload_processing" || event === "app_store:build_upload_state_changed") icon = "📦";
  if (event === "testflight:internal_distribution_ready") label = "Ready for internal testing";
  if (isCrash) { icon = "💥"; label = "Crash report received"; }
  if (event === "appgallery:invitation_state_changed" && payload.state_label === "开发者撤回邀请测试审核") {
    label = "Invitation test review withdrawn by developer";
  }
  const action = safeValue(payload.action);
  if (isReceipt) {
    const success = event === "google_play:submission_succeeded";
    icon = success ? "✅" : "⚠️";
    label = action === "upload-symbols" ? (success ? "Symbols uploaded" : "Symbols upload failed or was blocked")
      : action === "send-for-review" ? (success ? "Review request sent" : "Review request failed or was blocked")
      : action === "release-notes" ? (success ? "Release notes updated" : "Release notes update failed or was blocked")
      : action === "halt" ? (success ? "Rollout halted" : "Halting the rollout failed or was blocked")
      : action === "resume" ? (success ? "Rollout resumed" : "Resuming the rollout failed or was blocked")
      : action && action !== "promote" ? (success ? "Operation completed" : "Operation failed or was blocked")
      : success && payload.review_requested === false ? "Release saved; not sent for review"
      : success ? "Release submitted" : "Release submission failed or was blocked";
  }
  const lines = [`${icon} **${app ? `${app} · ` : ""}${service} · ${label}**`];
  const version = safePreview(safeValue(payload.version_string) ?? safeValue(payload.version)
    ?? safeValue(payload.version_name) ?? safeValue(build.version), 160);
  const versionName = safePreview(safeValue(payload.version_name), 160);
  const buildNumber = safePreview(safeValue(payload.build_number), 160);
  const versionCode = safePreview(safeValue(payload.version_code) ?? safeValue(build.version_code), 160);
  const code = isPlay ? (versionCode ?? buildNumber) : (buildNumber ?? versionCode);
  const track = isPlay ? safePreview(safeValue(payload.track), 160) : null;
  // "build", never "version code": iOS offers "code" next to a number as a one-time code.
  const identity = [version, code && code !== version ? `build ${code}` : null,
    track ? `track: ${track}` : null].filter(Boolean);
  if (identity.length) lines.push(identity.join(" · "));
  if (version && versionName && version !== versionName) lines.push(`Version name: ${versionName}`);
  if (buildNumber && versionCode && buildNumber !== versionCode) {
    lines.push(isPlay ? `Build number: ${buildNumber}` : `Version number: ${versionCode}`);
  }
  const packageName = isPlay ? safePreview(safeValue(payload.package_name), 160) : null;
  if (packageName) lines.push(`Package: ${packageName}`);
  if (!isReceipt && !isCrash) {
    if (state && !status) lines.push(`Status: ${safePreview(state, 160)}`);
    if (previous && previous !== state) lines.push(`Previously: ${safePreview(marketStateLabel(event, previous) ?? previous, 160)}`);
  }
  if (isReceipt && action && action !== "promote" && action !== "send-for-review" && action !== "upload-symbols"
      && action !== "release-notes" && action !== "halt" && action !== "resume") {
    lines.push(`Action: ${safePreview(action, 160)}`);
  }
  if (isReceipt && event === "google_play:submission_succeeded" && (!action || action === "promote" || action === "send-for-review")
      && payload.review_requested !== false) lines.push("Review status is not yet confirmed; check Google Play.");
  if (isReceipt && event === "google_play:submission_failed") {
    const reason = safeValue(payload.reason) ?? safeValue(payload.failure_code);
    if (reason && /^[a-z0-9_]{1,80}$/i.test(reason)) lines.push(`Reason code: ${safePreview(reason, 80)}`);
    lines.push(...playFailureNotificationLines(payload));
  }
  if (isReceipt && action === "halt" && event === "google_play:submission_succeeded") {
    const serving = Array.isArray(payload.serving_version_codes)
      ? payload.serving_version_codes.filter((code): code is number => typeof code === "number" && Number.isSafeInteger(code) && code > 0).slice(0, 5)
      : [];
    lines.push(serving.length
      ? `Users who have not updated now get build ${serving.join(", ")}.`
      : "No longer offered to new users or updates.");
  } else if (isPlay && typeof payload.rollout_percent === "number" && Number.isFinite(payload.rollout_percent)
      && payload.rollout_percent >= 0 && payload.rollout_percent <= 100) {
    lines.push(`${isReceipt ? "Requested rollout" : "Reported rollout"}: ${payload.rollout_percent}%`);
  }
  const groups = safePreview(payload.groups_display, MAX_FIELD_LENGTH);
  if (groups) lines.push(`Test groups: ${groups.replace(/^测试组(?: ID)?[：:]\s*/, "")}`);
  if (event === "testflight:internal_distribution_ready" || event === "testflight:external_state_changed") {
    lines.push(...testflightDetails(payload).map((line) => line.replace(/^Test notes \([^)]*\):/, "What to test:").replace(/^source commit:/, "Commit:")));
  }
  if (event === "app_store:version_state_changed" && state === "REJECTED") lines.push("Review details are available in App Store Connect.");
  if (isCrash && ticketId && cliApp) lines.push(`📖 View more: \`hands feedback show ${cliApp} ${ticketId}\``);
  else if (isCrash) {
    const ticket = safePreview(safeValue(payload.ticket_id), 160);
    if (ticket) lines.push(`Ticket: ${ticket}`);
  }
  const footer: string[] = [];
  if (payload.observation === "initial_snapshot") footer.push("First observation; this may not be a recent change.");
  else if (isAgc && safeValue(payload.observation_display)) {
    footer.push(event === "appgallery:package_state_changed"
      ? "Observed by polling; this is not an app-store review result."
      : "Observed by polling; the change may have happened earlier.");
  } else {
    const observation = safePreview(payload.observation_display, 250);
    if (observation) footer.push(`Observation: ${observation}`);
  }
  const link = appleConsoleLink(payload.app_store_connect_url);
  if (link) footer.push(`[Open App Store Connect](${link})`);
  if (occurred) footer.push(`At: ${humanTime(occurred)}`);
  const content = lines.join("\n");
  if (!footer.length) return truncateMarketContent(content, MAX_MESSAGE_LENGTH);
  const tail = footer.join("\n");
  return `${truncateMarketContent(content, MAX_MESSAGE_LENGTH - tail.length - 1)}\n${tail}`;
}

function releaseBuildMessage(event: string, payload: Payload, build: Payload, app: string | null, occurred: string | null): string {
  const presentation = PRESENTATIONS.get(event);
  const lines = [`${presentation?.icon ?? "📦"} **${app ? `${app} · ` : ""}${presentation?.title ?? "Release updated"}**`];
  const value = (key: string) => safePreview(safeValue(payload[key]) ?? safeValue(build[key]), 160);
  const version = value("version_string") ?? value("version") ?? value("version_name");
  const versionName = value("version_name");
  const buildNumber = value("build_number");
  const versionCode = value("version_code");
  const code = buildNumber ?? versionCode;
  const channel = value("channel");
  const versionText = version && code && version !== code ? `${version} (${code})` : version ?? code;
  const identity = [versionText, channel ? `channel: ${channel}` : null].filter(Boolean).join(" · ");
  if (identity) lines.push(event === "release:rolled_back" ? `Restored: ${identity}`
    : event === "release:channel_emptied" || event === "release:cancelled" ? `Cancelled: ${identity}` : identity);
  if (version && versionName && version !== versionName) lines.push(`Version name: ${versionName}`);
  if (buildNumber && versionCode && buildNumber !== versionCode) lines.push(`Version number: ${versionCode}`);
  const previousVersion = value("previous_version");
  const previousCode = value("previous_version_code");
  const previous = previousVersion && previousCode && previousVersion !== previousCode
    ? `${previousVersion} (${previousCode})` : previousVersion ?? previousCode;
  if (previous && (event === "release:published" || event === "release:rolled_back")) lines.push(`Replaced: ${previous}`);
  else {
    const transition = value("version_transition");
    const codeTransition = value("version_code_transition");
    if (transition) lines.push(`Version change: ${transition}`);
    if (codeTransition) lines.push(`Build change: ${codeTransition}`);
  }
  if (!versionText) {
    const id = value(event.startsWith("build:") ? "build_id" : "release_id");
    if (id) lines.push(`${event.startsWith("build:") ? "Build" : "Release"}: ${id}`);
  }
  const status = value("status");
  const previousStatus = value("previous_status");
  if (status && !(event === `build:${status}` || (event === "release:new" && status === "active"))) {
    lines.push(`Status: ${previousStatus && previousStatus !== status ? `${previousStatus} → ` : ""}${status}`);
  }
  const reason = value("failure_code") ?? value("reason_code");
  if (reason) lines.push(`Reason code: ${reason}`);
  const rollout = payload.rollout;
  if (event.startsWith("release:") && typeof rollout === "number" && Number.isFinite(rollout)
      && rollout >= 0 && rollout <= 100) lines.push(`Rollout: ${rollout}%`);
  const footer = occurred ? `At: ${humanTime(occurred)}` : "";
  const content = lines.join("\n");
  return footer ? `${truncateMessage(content, MAX_MESSAGE_LENGTH - footer.length - 1)}\n${footer}`
    : truncateMessage(content, MAX_MESSAGE_LENGTH);
}

/** Summaries sent before main was split by distribution keep their own description. */
const BG_KILL_SUMMARY_UNSPLIT_SCOPE =
  "口径：每行是一个渠道下同一版本名的全部构建（括号内为 versionCode）；main 同时包含 Play 和 Hands main 两种分发，未分开比较。";

const BG_KILL_SUMMARY_METHOD_NOTE = [
  "口径：每行是一个渠道下同一版本名的全部构建（括号内为 versionCode）。main 按可核验的分发记录拆分：在 Hands main 发布过的为 Hands，Play 显示已发布的为 Play，两者都有或都没有的为未确认；Play 和未确认只给次数（Play 构建不向 Hands 检查更新，活跃记录不完整）。Hands main 给比例和自身基线，但在基线和覆盖核对前不给预警。",
  "活跃设备 = 当天用该渠道该版本向 Hands 发过活跃上报或检查更新的设备（按服务器接收日、按天去重；Android 活跃上报最多一天一次，当天升级的设备要到升级后再次检查更新才算进新版本；没上报的设备不在内）。退出按设备记录的退出时间归日，可能与接收日错开。",
  "覆盖 = 有退出的设备中当天有该版本活跃记录的比例，低于 90% 不给比例和预警。基线 = 旧版本在新版本出现前 7 天的次数 ÷ 设备日，与当日次数 ÷ 当日活跃设备同口径。没有完整活跃记录的日子只给次数。",
  "比例是相对已上报活跃设备的观察指标，不等于真实发生率；⚠️ 只表示同一口径下比上一版本高 2 倍以上，需人工核实。",
].join("\n");

const BG_KILL_BASELINE_REASONS: Record<string, string> = {
  no_ping_data: "缺少完整的活跃设备记录",
  no_activity_for_version: "该版本在此渠道没有活跃记录",
  no_previous_version: "同渠道没有上一个版本",
  insufficient_history: "新版本出现前 7 天没有完整的活跃设备记录",
  low_coverage: "旧版本的退出设备活跃记录覆盖不足",
  distribution_not_comparable: "分发归属不可比",
};

const BG_KILL_DISTRIBUTION_LABELS: Record<string, string> = {
  hands: "Hands",
  play: "Play",
  unconfirmed: "未确认归属",
};

function bgKillNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function bgKillVersionLabel(name: unknown, codes: unknown): string {
  const vName = safePreview(safeValue(name), 80) ?? "unknown";
  const list = Array.isArray(codes)
    ? codes.filter((c): c is number => typeof c === "number" && Number.isSafeInteger(c)).slice(0, 6)
    : [];
  return list.length ? `${vName} (${list.join(", ")})` : vName;
}

/** One per-channel row of the daily background system kill summary. */
function bgKillChannelRow(entry: Record<string, unknown>): string {
  const channelName = safePreview(safeValue(entry.channel), 40) ?? "unknown";
  const distribution = safeValue(entry.distribution);
  const distributionLabel = distribution ? BG_KILL_DISTRIBUTION_LABELS[distribution] : undefined;
  const channel = distributionLabel ? `${channelName}（${distributionLabel}）` : channelName;
  const count = bgKillNumber(entry.count) ?? 0;
  const devices = bgKillNumber(entry.device_count) ?? 0;
  const cleanup = bgKillNumber(entry.user_cleanup_count) ?? 0;
  const parts = [
    `${channel} · ${bgKillVersionLabel(entry.version_name, entry.version_codes)}: ${count} 次 / ${devices} 台${cleanup > 0 ? `（主动清理 ${cleanup} 次）` : ""}`,
  ];
  const active = bgKillNumber(entry.active_devices);
  const rate = bgKillNumber(entry.kills_per_active_device);
  const share = bgKillNumber(entry.affected_device_share);
  const coverage = entry.coverage ? record(entry.coverage) : null;
  const matched = coverage ? bgKillNumber(coverage.matched) : null;
  const reporters = coverage ? bgKillNumber(coverage.reporters) : null;
  const rateReason = safeValue(entry.rate_unavailable_reason);
  if (rateReason === "distribution_not_comparable") {
    parts.push("只给次数，不给比例和预警");
    return parts.join(" · ");
  }
  if (active === null) {
    parts.push("当日没有完整的活跃设备记录，比例和预警不可比");
  } else {
    parts.push(`当日活跃 ${active} 台`);
    if (matched !== null && reporters !== null && reporters > 0) parts.push(`覆盖 ${matched}/${reporters}`);
    if (rate !== null) {
      parts.push(`次数/已上报活跃设备 ${bgKillNumber(entry.count_excluding_cleanup) ?? count}/${active} = ${rate.toFixed(2)}`);
      if (share !== null) parts.push(`受影响设备占活跃 ${Math.round(share * 100)}%`);
    } else if (rateReason === "low_coverage") {
      parts.push("覆盖不足，比例和预警不可比");
    } else if (rateReason === "no_activity_for_version") {
      parts.push("该版本当天没有活跃记录，比例和预警不可比");
    }
  }
  const baseline = entry.baseline ? record(entry.baseline) : null;
  const baselineRate = baseline ? bgKillNumber(baseline.rate) : null;
  if (baseline && baselineRate !== null) {
    parts.push(`基线 ${bgKillVersionLabel(baseline.version_name, baseline.version_codes)} ${bgKillNumber(baseline.count) ?? 0}/${bgKillNumber(baseline.active_device_days) ?? 0} = ${baselineRate.toFixed(2)} 次/设备日`
      + (entry.spike === true ? " ⚠️ 已上报设备的观察指标较上一版本上升（非发生率或回归结论）" : "")
      + (entry.spike_held === true ? "（预警暂停，待核对基线和覆盖）" : ""));
  } else {
    const reason = safeValue(entry.baseline_unavailable_reason);
    parts.push(`无可比基线（${(reason && BG_KILL_BASELINE_REASONS[reason]) ?? "缺少完整的活跃设备记录"}）`
      + (entry.spike_held === true ? "（预警暂停，待核对基线和覆盖）" : ""));
  }
  return parts.join(" · ");
}

function issueAlertMessage(event: string, payload: Payload, app: string | null, appId: string | null,
  cliApp: string | null, ticketId: string | null, dashboardOrigin: string | null | undefined, occurred: string | null): string {
  const presentation = PRESENTATIONS.get(event);
  const link = feedbackLink(dashboardOrigin, appId, ticketId);
  const signature = safePreview(safeValue(payload.signature), 160);
  const alertReason = safeValue(payload.alert_reason);
  if (alertReason === "background_system_kill_daily_summary") {
    const day = safePreview(safeValue(payload.day), 32);
    const totalCount = typeof payload.total_count === "number" && Number.isSafeInteger(payload.total_count)
      ? payload.total_count : 0;
    const deviceCount = typeof payload.device_count === "number" && Number.isSafeInteger(payload.device_count)
      ? payload.device_count : 0;
    const cleanupTotal = typeof payload.user_cleanup_count === "number" && Number.isSafeInteger(payload.user_cleanup_count)
      ? payload.user_cleanup_count : 0;
    const cleanupPart = payload.rows_truncated === true
      ? "（报告过多，主动清理只统计了读取的部分）"
      : cleanupTotal > 0
      ? `（其中用户主动清理 ${cleanupTotal} 次，剔除后 ${Math.max(0, totalCount - cleanupTotal)} 次）`
      : "";
    const lines = [
      `📊 **${app ? `${app} · ` : ""}后台被系统结束每日汇总 (${day ?? "最近 24h"})**`,
      `总次数: ${totalCount}${cleanupPart} · 涉及设备: ${deviceCount}`,
    ];
    const byVersion = Array.isArray(payload.by_version) ? payload.by_version : [];
    const channelRows = byVersion.length > 0 && typeof record(byVersion[0]).channel === "string";
    if (channelRows) {
      lines.push("按渠道和版本统计:");
      for (const raw of byVersion.slice(0, 8)) lines.push(`- ${bgKillChannelRow(record(raw))}`);
      const omitted = payload.rows_omitted ? record(payload.rows_omitted) : null;
      const omittedRows = omitted ? bgKillNumber(omitted.rows) ?? 0 : 0;
      const omittedCount = omitted ? bgKillNumber(omitted.count) ?? 0 : 0;
      const hiddenRows = Math.max(0, byVersion.length - 8);
      if (hiddenRows > 0 || omittedRows > 0) {
        const hiddenCount = byVersion.slice(8).reduce((n: number, raw) => n + (bgKillNumber(record(raw).count) ?? 0), 0);
        lines.push(`- …另有 ${hiddenRows + omittedRows} 行未显示（共 ${hiddenCount + omittedCount} 次）`);
      }
      if (payload.rows_truncated === true) lines.push("（当天报告过多，分行只统计了前一部分，不给预警；总数准确）");
    } else if (byVersion.length > 0) {
      // Summaries sent before rows were per channel.
      lines.push("按版本统计:");
      for (const raw of byVersion.slice(0, 6)) {
        const entry = record(raw);
        const vName = safePreview(safeValue(entry.version_name), 80);
        const vCode = safePreview(safeValue(entry.version_code), 40);
        const vLabel = [vName, vCode && vCode !== vName ? `(${vCode})` : null].filter(Boolean).join(" ") || "unknown";
        const count = typeof entry.count === "number" ? entry.count : 0;
        const devices = typeof entry.device_count === "number" ? entry.device_count : 0;
        lines.push(`- ${vLabel}: ${count} 次 (${devices} 台设备)`);
      }
    }
    const topDevices = Array.isArray(payload.top_devices) ? payload.top_devices : [];
    if (topDevices.length > 0) {
      lines.push("次数最多的设备:");
      for (const raw of topDevices.slice(0, 5)) {
        const entry = record(raw);
        const dId = safePreview(safeValue(entry.device_id), 80) ?? "unknown";
        const dModel = safePreview(safeValue(entry.device_model), 80);
        const count = typeof entry.count === "number" ? entry.count : 0;
        const label = dModel ? `${dModel} (${dId})` : dId;
        lines.push(`- ${label}: ${count} 次`);
      }
    }
    const footer: string[] = [];
    if (channelRows) {
      const split = byVersion.some((raw) => "distribution" in record(raw));
      footer.push(split ? BG_KILL_SUMMARY_METHOD_NOTE : BG_KILL_SUMMARY_METHOD_NOTE.replace(/^[^\n]*/, BG_KILL_SUMMARY_UNSPLIT_SCOPE));
    }
    if (cliApp) footer.push(`📖 View more: \`hands feedback list ${cliApp} --signature SystemKill@background\``);
    if (occurred) footer.push(`At: ${humanTime(occurred)}`);
    const content = lines.join("\n");
    if (!footer.length) return truncateMessage(content, MAX_MESSAGE_LENGTH);
    const tail = footer.join("\n");
    return `${truncateMessage(content, MAX_MESSAGE_LENGTH - tail.length - 1)}\n${tail}`;
  }
  const isBgKill = signature === "SystemKill@background"
    || alertReason === "device_daily_repeat"
    || alertReason === "version_spike";
  const nonFatal = payload.fatal === false && event === "crash:new_group";
  const title = isBgKill && event === "crash:spike"
    ? "Background system kill spike (后台被系统结束)"
    : nonFatal ? "New non-fatal crash group (app kept running)" : (presentation?.title ?? "Issue report");
  const lines = [`${presentation?.icon ?? "⚠️"} **${app ? `${app} · ` : ""}${title}**${link ? ` · [View feedback](${link})` : ""}`];
  if (alertReason === "device_daily_repeat") {
    const deviceId = safePreview(safeValue(payload.device_id), 160);
    const count24h = typeof payload.count_last_24h === "number" && Number.isSafeInteger(payload.count_last_24h)
      ? payload.count_last_24h : null;
    lines.push(
      `Same device killed in background ${count24h ?? "multiple"} times in 24h${deviceId ? ` (device: ${deviceId})` : ""}`,
    );
  } else if (alertReason === "version_spike") {
    const curCount = typeof payload.version_count === "number" ? payload.version_count : null;
    const curDevices = typeof payload.version_device_count === "number" ? payload.version_device_count : null;
    const prevName = safePreview(safeValue(payload.previous_version_name), 160);
    const prevCode = safePreview(safeValue(payload.previous_version_code), 160);
    const prevCount = typeof payload.previous_version_count === "number" ? payload.previous_version_count : null;
    const prevDevices = typeof payload.previous_version_device_count === "number" ? payload.previous_version_device_count : null;
    const prevLabel = [prevName, prevCode && prevCode !== prevName ? `(${prevCode})` : null].filter(Boolean).join(" ") || "previous version";
    lines.push(
      `Version background kill spike: ${curCount ?? "?"} reports across ${curDevices ?? "?"} devices vs ${prevCount ?? "?"} reports (${prevDevices ?? "?"} devices) on ${prevLabel}`,
    );
  } else if (typeof payload.count_last_hour === "number" && Number.isSafeInteger(payload.count_last_hour) && payload.count_last_hour >= 0) {
    const devices = payload.devices_last_hour;
    lines.push(typeof devices === "number" && Number.isSafeInteger(devices) && devices > 0
      ? `${payload.count_last_hour} reports from ${devices} devices in the last hour`
      : `${payload.count_last_hour} reports in the last hour`);
  }
  // A new group says what crashed (artin, 2026-11-19), bounded and escaped like
  // feedback previews; spike notices stay counts-only and link to the ticket.
  if (!isBgKill && /:(new_group|new_in_version)$/.test(event)) {
    // What crashed: exception and its first frames, or the group signature.
    const exception = safePreview(safeValue(payload.exception), 300);
    const frames = (Array.isArray(payload.top_frames) ? payload.top_frames : [])
      .slice(0, 3)
      .map((frame) => safePreview(safeValue(frame), 200))
      .filter((frame): frame is string => Boolean(frame));
    const signature = safePreview(safeValue(payload.signature), 300);
    // safePreview already escapes Markdown, so these stay plain text.
    if (exception) lines.push(`Cause: ${exception}`);
    else if (signature) lines.push(`Group: ${signature}`);
    for (const frame of frames) lines.push(`  at ${frame}`);
  }
  const version = safePreview(safeValue(payload.version_name) ?? safeValue(payload.version), 160);
  const code = safePreview(safeValue(payload.version_code), 160);
  if (version || code) lines.push(`Version: ${version ?? code}${version && code && version !== code ? ` (${code})` : ""}`);
  const platform = safePreview(safeValue(payload.platform), 160);
  if (platform) lines.push(`Platform: ${platform}`);
  const device = safePreview(safeValue(payload.device_model), 120);
  const os = safePreview(safeValue(payload.os_version), 60);
  // SDKs differ: some send "18.2", some "iOS 18.2".
  const osLabel = os ? (/^[A-Za-z]/.test(os) ? os : `OS ${os}`) : null;
  if (device || osLabel) lines.push(`Device: ${[device, osLabel].filter(Boolean).join(" · ")}`);
  if (nonFatal) {
    const type = safePreview(safeValue(payload.crash_type), 80);
    lines.push(`Non-fatal${type ? `: ${type}` : ""} · not counted as a crash`);
  }
  const footer: string[] = [];
  if (!link && ticketId && cliApp) footer.push(`📖 View more: \`hands feedback show ${cliApp} ${ticketId}\``);
  else if (!link) {
    const ticket = safePreview(safeValue(payload.ticket_id), 160);
    if (ticket) footer.push(`Ticket: ${ticket}`);
  }
  if (occurred) footer.push(`At: ${humanTime(occurred)}`);
  const content = lines.join("\n");
  if (!footer.length) return truncateMessage(content, MAX_MESSAGE_LENGTH);
  const tail = footer.join("\n");
  return `${truncateMessage(content, MAX_MESSAGE_LENGTH - tail.length - 1)}\n${tail}`;
}

function feedbackMessage(
  event: string, payload: Payload, build: Payload, appName: string | null,
  appId: string | null, cliApp: string | null, ticketId: string | null, occurred: string | null,
  dashboardOrigin: string | null | undefined,
  reporter?: NotificationApp["feedbackReporter"],
  earlier = false,
  detail = false,
): string {
  const kind = safeValue(payload.kind);
  const names = new Map<string, string>(earlier ? [
    ["feedback", "Earlier feedback"], ["bug", "Earlier bug report"],
    ["crash", "Earlier crash report"], ["error", "Earlier error report"],
  ] : [
    ["feedback", "New feedback"], ["bug", "New bug report"],
    ["crash", "New crash report"], ["error", "New error report"],
  ]);
  const title = event === "feedback:comment_created" ? "New comment"
    : event === "feedback:status_changed" ? "Feedback status changed"
    : names.get(kind ?? "") ?? (earlier ? "Earlier feedback report" : "New feedback report");
  const icon = event === "feedback:comment_created" ? "💬" : event === "feedback:status_changed" ? "🔄" : "📮";
  const app = appName ?? safePreview(appId, 160);
  // A validated dashboard link keeps the details reachable even when a
  // comment or status change is the first event for a subscription.
  const link = feedbackLink(dashboardOrigin, appId, ticketId);
  const lines = [`${icon} **${title}${app ? ` · ${app}` : ""}**${link ? ` · [View feedback](${link})` : ""}`];
  if (event === "feedback:new") {
    lines.push(...feedbackPreview(payload));
    const handle = safePreview(reporter?.handle, 80);
    const server = safePreview(reporter?.server, 80);
    if (handle || server) lines.push(`Reporter: ${[handle, server].filter(Boolean).join(" · ")}`);
    const version = safePreview(safeValue(payload.version_string) ?? safeValue(payload.version)
      ?? safeValue(payload.version_name) ?? safeValue(build.version), 160);
    const versionName = safePreview(safeValue(payload.version_name), 160);
    const buildNumber = safePreview(safeValue(payload.build_number), 160);
    const versionCode = safePreview(safeValue(payload.version_code) ?? safeValue(build.version_code), 160);
    const code = buildNumber ?? versionCode;
    if (version || code) lines.push(`Version: ${version ?? code}${version && code && code !== version ? ` (${code})` : ""}`);
    if (version && versionName && version !== versionName) lines.push(`Version name: ${versionName}`);
    if (buildNumber && versionCode && buildNumber !== versionCode) lines.push(`Version number: ${versionCode}`);
  }
  const comment = record(payload.comment);
  if (detail && event === "feedback:comment_created") {
    const author = feedbackActor(comment.author_type, comment.author_actor, reporter);
    if (author) lines.push(`From: ${author}`);
    const body = safePreview(comment.body, MAX_COMMENT_PREVIEW_LENGTH);
    if (body) lines.push(`Comment: ${body}`);
  }
  const status = safePreview(safeValue(payload.status), 160);
  const previous = safePreview(safeValue(payload.previous_status), 160);
  if (status) lines.push(`Status: ${previous && previous !== status ? `${previous} → ` : ""}${status}`);
  else if (previous) lines.push(`Previous status: ${previous}`);
  if (detail && event === "feedback:status_changed") {
    const changedBy = record(payload.changed_by);
    const by = feedbackActor(changedBy.type, changedBy.actor, reporter);
    if (by) lines.push(`By: ${by}`);
    const reason = safePreview(safeValue(payload.closure_reason), 80);
    if (reason) lines.push(`Reason: ${reason}`);
  }
  const footer: string[] = [];
  if (occurred) footer.push(`At: ${humanTime(occurred)}`);
  if (!link && ticketId && cliApp) footer.push(`📖 View more: \`hands feedback show ${cliApp} ${ticketId}\``);
  else if (!link) {
    const displayTicket = safePreview(safeValue(payload.ticket_id), 160);
    if (displayTicket) footer.push(`ticket: ${displayTicket}`);
  }
  const content = lines.join("\n");
  if (footer.length === 0) return truncateMessage(content, MAX_MESSAGE_LENGTH);
  const tail = footer.join("\n");
  return `${truncateMessage(content, MAX_MESSAGE_LENGTH - tail.length - 1)}\n${tail}`;
}

export function formatRaftNotificationMessage(body: Payload, knownApp?: NotificationApp): string {
  const event = safeValue(body.event) ?? "hands:event";
  const payload = record(body.payload);
  const app = record(payload.app);
  const build = record(payload.build);
  const presentation = PRESENTATIONS.get(event);
  const lines = [presentation ? `${presentation.icon} **${presentation.title}**` : `**Hands · ${event}**`];
  const footer: string[] = [];
  const appId = safeValue(knownApp?.id) ?? safeValue(body.app_id) ?? safeValue(app.id);
  const appSlug = safeValue(knownApp?.slug) ?? safeValue(payload.app_slug) ?? safeValue(app.slug);
  const appName = safePreview(knownApp?.name, 160) ?? safePreview(app.name, 160) ?? safePreview(appSlug, 160);
  const appIdDisplay = safePreview(appId, 160);
  const deliveredAt = typeof body.delivered_at === "number"
    && Number.isFinite(body.delivered_at) && Math.abs(body.delivered_at) <= 8.64e15
    ? new Date(body.delivered_at).toISOString()
    : safeValue(body.delivered_at);
  const occurred = safePreview(safeValue(payload.occurred_at) ?? deliveredAt, MAX_FIELD_LENGTH);
  const ticketId = typeof payload.ticket_id === "string" && UUID_RE.test(payload.ticket_id) ? payload.ticket_id : null;
  // The CLI treats a 36-character, five-part slug as an app id.
  const slugLooksLikeId = appSlug?.length === 36 && appSlug.split("-").length === 5;
  const cliApp = appSlug && CLI_APP_SLUG_RE.test(appSlug) && !slugLooksLikeId
    ? appSlug : appId && UUID_RE.test(appId) ? appId : null;
  if (isFeedbackThreadEvent(event)) {
    return feedbackMessage(event, payload, build, appName, appId, cliApp, ticketId, occurred, knownApp?.dashboardOrigin,
      knownApp?.feedbackReporter, knownApp?.earlierFeedback === true, knownApp?.feedbackDetail === true);
  }
  if (MARKET_EVENTS.has(event)) return marketMessage(event, payload, build, appName ?? appIdDisplay, cliApp, ticketId, occurred);
  if (PRESENTATIONS.has(event) && (event.startsWith("release:") || event.startsWith("build:"))) {
    return releaseBuildMessage(event, payload, build, appName ?? appIdDisplay, occurred);
  }
  if (event === "google_play:access_failed" || event === "google_play:access_restored") {
    if (appName || appIdDisplay) lines.push(`App: ${appName ?? appIdDisplay}`);
    const label = safePreview(payload.access_label, 80);
    if (label) lines.push(`Access: ${label}`);
    const code = safeValue(event === "google_play:access_failed" ? payload.error_code : payload.previous_error_code);
    if (code) lines.push(`${event === "google_play:access_failed" ? "Error" : "Was"}: ${code}`);
    const since = safePreview(payload.failing_since, 40);
    if (since) lines.push(`Failing since: ${since}`);
    if (event === "google_play:access_failed") {
      const upstream = payload.upstream && typeof payload.upstream === "object" ? payload.upstream as Payload : null;
      const said = upstream ? safePreview(upstream.message, 300) : null;
      const who = safePreview(payload.upstream_label, 40) ?? "Google";
      if (said) lines.push(`${who} said: ${said}`);
    }
    const help = safePreview(payload.hint, 400);
    if (help && event === "google_play:access_failed") lines.push(`What to do: ${help}`);
    const settings = safeValue(payload.settings_url);
    if (settings && /^https:\/\/[^\s]+\/apps\/[^/\s]+\/integrations$/.test(settings) && event === "google_play:access_failed") {
      lines.push(`[Open Google Play settings](${settings})`);
    }
    if (occurred) lines.push(`occurred: ${occurred}`);
    return truncateMessage(lines.join("\n"), MAX_MESSAGE_LENGTH);
  }
  const isIssueAlert = /^(crash|error):(new_group|spike)$/.test(event) || event === "crash:new_in_version";
  if (isIssueAlert) return issueAlertMessage(event, payload, appName ?? appIdDisplay, appId, cliApp, ticketId, knownApp?.dashboardOrigin, occurred);
  if (appName || appIdDisplay) lines.push(`App: ${appName ?? appIdDisplay}`);
  lines.push(...standardFields(payload, build));

  const observation = safePreview(payload.observation_display, MAX_FIELD_LENGTH);
  if (observation) footer.push(`observation: ${observation}`);
  lines.push(...rolloutField(event, payload));
  const link = safeValue(payload.app_store_connect_url);
  if (link && /^https:\/\/appstoreconnect\.apple\.com\//.test(link)) footer.push(`Review: ${link}`);

  // Hands delivery timestamps are milliseconds; preserve provider timestamps.
  if (occurred) footer.push(`occurred: ${occurred}`);
  const content = lines.join("\n");
  if (footer.length === 0) return truncateMessage(content, MAX_MESSAGE_LENGTH);
  const tail = footer.join("\n");
  return `${truncateMessage(content, MAX_MESSAGE_LENGTH - tail.length - 1)}\n${tail}`;
}
