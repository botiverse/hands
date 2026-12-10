/**
 * Per-app rules that classify incoming crash and error reports as noise.
 *
 * A rule matches on what a report carries (kind, crash group signature, the
 * Android exit info the SDK records, channel, device, version) and either
 * closes the ticket as not_planned ("close") or keeps it open but out of
 * real-time alerts ("mute"). The report is always stored, and the ticket's
 * metadata names the rule (`hands_rule`). A rule protects high-risk exits by
 * default: native crashes, ANRs and Java exceptions never match unless the
 * rule turns protection off. Rules start disabled; preview a rule against
 * past tickets before enabling it.
 */

export type FeedbackRuleMatch = {
  kinds?: string[];
  /** Exact, or a prefix ending in "*". */
  signatures?: string[];
  crash_types?: string[];
  exit_reason_codes?: number[];
  exit_statuses?: number[];
  exit_importance_min?: number;
  exit_importance_max?: number;
  /**
   * Exact, case-sensitive match on the Android exit description
   * (crash_exit_description). A word that is exactly "*" matches any one word
   * (one or more characters other than whitespace), such as a package name.
   * An entry ending in "*ms" matches its text before the "*" followed by
   * "-1ms" or a positive whole number of milliseconds.
   */
  exit_descriptions?: string[];
  foreground?: boolean;
  /** The app's `crash_recent_foreground`: a foreground sample or user interaction shortly before exit. */
  recent_foreground?: boolean;
  /** Range on `crash_background_duration_ms`: how long the app had been in the background at exit. */
  background_duration_ms_min?: number;
  background_duration_ms_max?: number;
  /** Range on `crash_last_interaction_age_ms`: time from the user's last interaction to exit. */
  last_interaction_age_ms_min?: number;
  last_interaction_age_ms_max?: number;
  channels?: string[];
  /** Case-insensitive; matches device_brand or device_manufacturer. */
  device_brands?: string[];
  /** Case-insensitive; exact, or a prefix ending in "*". */
  device_models?: string[];
  version_code_min?: number;
  version_code_max?: number;
};

export type FeedbackRuleAction = "close" | "mute";

/**
 * What kind of noise a rule identifies. `user_cleanup`: its matches are
 * confirmed to be cleanup the user started (e.g. a swipe-up clean from
 * recents); the daily background system kill summary lists them separately.
 */
export const FEEDBACK_RULE_CATEGORIES = ["user_cleanup"] as const;
export type FeedbackRuleCategory = (typeof FEEDBACK_RULE_CATEGORIES)[number];

export function parseRuleCategory(value: unknown): { category: FeedbackRuleCategory | null } | null {
  if (value === null) return { category: null };
  return typeof value === "string" && (FEEDBACK_RULE_CATEGORIES as readonly string[]).includes(value)
    ? { category: value as FeedbackRuleCategory } : null;
}

/** `app`: the app's own rule. `default`: a Hands rule every app of a platform gets. */
export type FeedbackRuleSource = "app" | "default";

export type FeedbackRule = {
  id: string;
  app_id: string;
  source: FeedbackRuleSource;
  /** A default rule's version, raised whenever its conditions change; null for app rules. */
  version: number | null;
  name: string;
  enabled: boolean;
  action: FeedbackRuleAction;
  category: FeedbackRuleCategory | null;
  match: FeedbackRuleMatch;
  protect_high_risk: boolean;
  hits: number;
  last_hit_at: number | null;
  created_by: string | null;
  created_at: number;
  updated_at: number;
};

type Row = {
  id: string; app_id: string; name: string; enabled: number; action: string; category?: string | null; match_json: string;
  protect_high_risk: number; hits: number; last_hit_at: number | null; created_by: string | null;
  created_at: number; updated_at: number;
};

export function ruleFromRow(row: Row): FeedbackRule {
  let match: FeedbackRuleMatch = {};
  try { match = JSON.parse(row.match_json) as FeedbackRuleMatch; } catch { match = {}; }
  return {
    id: row.id, app_id: row.app_id, source: "app", version: null, name: row.name, enabled: row.enabled === 1,
    action: row.action === "mute" ? "mute" : "close",
    category: parseRuleCategory(row.category ?? null)?.category ?? null, match, protect_high_risk: row.protect_high_risk !== 0,
    hits: Number(row.hits ?? 0), last_hit_at: row.last_hit_at, created_by: row.created_by,
    created_at: row.created_at, updated_at: row.updated_at,
  };
}

const STRING_LISTS = ["kinds", "signatures", "crash_types", "channels", "device_brands", "device_models"] as const;
const NUMBER_LISTS = ["exit_reason_codes", "exit_statuses"] as const;
const NUMBERS = [
  "exit_importance_min", "exit_importance_max", "version_code_min", "version_code_max",
  "background_duration_ms_min", "background_duration_ms_max", "last_interaction_age_ms_min", "last_interaction_age_ms_max",
] as const;
const BOOLEANS = ["foreground", "recent_foreground"] as const;
const KNOWN = new Set<string>([...STRING_LISTS, ...NUMBER_LISTS, ...NUMBERS, ...BOOLEANS, "exit_descriptions"]);
/** Android exit descriptions are free text and can be longer than other condition values. */
const MAX_DESCRIPTION_LENGTH = 1000;

/** Validates a rule's match; at least one condition besides kinds is required. */
export function validateMatch(value: unknown): { match: FeedbackRuleMatch } | { error: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "match must be an object" };
  const input = value as Record<string, unknown>;
  for (const key of Object.keys(input)) if (!KNOWN.has(key)) return { error: `match has an unknown condition: ${key}` };
  const out: FeedbackRuleMatch = {};
  for (const key of STRING_LISTS) {
    const v = input[key];
    if (v === undefined) continue;
    if (!Array.isArray(v) || v.length === 0 || v.length > 50 || !v.every((x) => typeof x === "string" && x.length > 0 && x.length <= 200)) {
      return { error: `match.${key} must be a non-empty list of strings` };
    }
    (out as Record<string, unknown>)[key] = v;
  }
  for (const key of NUMBER_LISTS) {
    const v = input[key];
    if (v === undefined) continue;
    if (!Array.isArray(v) || v.length === 0 || v.length > 50 || !v.every((x) => Number.isInteger(x))) {
      return { error: `match.${key} must be a non-empty list of integers` };
    }
    (out as Record<string, unknown>)[key] = v;
  }
  for (const key of NUMBERS) {
    const v = input[key];
    if (v === undefined) continue;
    if (!Number.isInteger(v)) return { error: `match.${key} must be an integer` };
    (out as Record<string, unknown>)[key] = v;
  }
  if (input.exit_descriptions !== undefined) {
    const v = input.exit_descriptions;
    if (!Array.isArray(v) || v.length === 0 || v.length > 50 ||
        !v.every((x) => typeof x === "string" && x.length > 0 && x.length <= MAX_DESCRIPTION_LENGTH)) {
      return { error: "match.exit_descriptions must be a non-empty list of strings" };
    }
    out.exit_descriptions = v;
  }
  for (const key of BOOLEANS) {
    const v = input[key];
    if (v === undefined) continue;
    if (typeof v !== "boolean") return { error: `match.${key} must be true or false` };
    out[key] = v;
  }
  const conditions = Object.keys(out).filter((k) => k !== "kinds");
  if (conditions.length === 0) return { error: "match needs at least one condition besides kinds" };
  return { match: out };
}

/** What a rule sees of a report. */
export type ReportFacts = {
  kind: string;
  signature: string | null;
  channel: string | null;
  device_model: string | null;
  version_code: number | null;
  metadata: Record<string, unknown>;
};

const int = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isInteger(n) ? n : null;
};
const lower = (v: unknown) => (typeof v === "string" ? v.trim().toLowerCase() : "");
const pattern = (entry: string, value: string) =>
  entry.endsWith("*") ? value.startsWith(entry.slice(0, -1)) : value === entry;

/** Native crashes, ANRs and Java exceptions, including system exits that report them. */
export function isHighRiskExit(facts: ReportFacts): boolean {
  const type = lower(facts.metadata.crash_type);
  if (type === "anr" || type === "native" || type === "native_crash" || type === "java_exception") return true;
  const reason = lower(facts.metadata.crash_exit_reason ?? facts.metadata.crash_reason);
  if (reason === "anr" || reason === "crash" || reason === "crash_native") return true;
  // Android exit reason codes: 4 CRASH, 5 CRASH_NATIVE, 6 ANR.
  const code = int(facts.metadata.crash_exit_reason_code);
  return code === 4 || code === 5 || code === 6;
}

/**
 * True when no bound is given; otherwise the value must be a whole number of
 * zero or more (the SDK records -1 or nothing when it could not tell) within
 * the given bounds.
 */
function inRange(raw: unknown, min: number | undefined, max: number | undefined): boolean {
  if (min === undefined && max === undefined) return true;
  const v = int(raw);
  if (v === null || v < 0) return false;
  return (min === undefined || v >= min) && (max === undefined || v <= max);
}

export function ruleMatches(rule: Pick<FeedbackRule, "match" | "protect_high_risk">, facts: ReportFacts): boolean {
  const m = rule.match;
  if (facts.kind !== "crash" && facts.kind !== "error") return false;
  if (rule.protect_high_risk && isHighRiskExit(facts)) return false;
  if (m.kinds && !m.kinds.includes(facts.kind)) return false;
  if (m.signatures && !(facts.signature && m.signatures.some((s) => pattern(s, facts.signature!)))) return false;
  if (m.crash_types && !m.crash_types.includes(lower(facts.metadata.crash_type))) return false;
  if (m.exit_reason_codes) {
    const code = int(facts.metadata.crash_exit_reason_code);
    if (code === null || !m.exit_reason_codes.includes(code)) return false;
  }
  if (m.exit_statuses) {
    const status = int(facts.metadata.crash_exit_status);
    if (status === null || !m.exit_statuses.includes(status)) return false;
  }
  if (m.exit_importance_min !== undefined || m.exit_importance_max !== undefined) {
    const importance = int(facts.metadata.crash_exit_importance);
    if (importance === null) return false;
    if (m.exit_importance_min !== undefined && importance < m.exit_importance_min) return false;
    if (m.exit_importance_max !== undefined && importance > m.exit_importance_max) return false;
  }
  if (m.exit_descriptions) {
    const description = facts.metadata.crash_exit_description;
    if (typeof description !== "string" || !m.exit_descriptions.some((d) => descriptionMatches(d, description))) return false;
  }
  if (m.foreground !== undefined && facts.metadata.crash_foreground !== m.foreground) return false;
  if (m.recent_foreground !== undefined && facts.metadata.crash_recent_foreground !== m.recent_foreground) return false;
  if (!inRange(facts.metadata.crash_background_duration_ms, m.background_duration_ms_min, m.background_duration_ms_max)) return false;
  if (!inRange(facts.metadata.crash_last_interaction_age_ms, m.last_interaction_age_ms_min, m.last_interaction_age_ms_max)) return false;
  if (m.channels && !(facts.channel && m.channels.includes(facts.channel))) return false;
  if (m.device_brands) {
    const brands = [lower(facts.metadata.device_brand), lower(facts.metadata.device_manufacturer)].filter(Boolean);
    if (!m.device_brands.some((b) => brands.includes(b.toLowerCase()))) return false;
  }
  if (m.device_models) {
    const model = lower(facts.device_model ?? facts.metadata.device_model);
    if (!model || !m.device_models.some((p) => pattern(p.toLowerCase(), model))) return false;
  }
  if (m.version_code_min !== undefined || m.version_code_max !== undefined) {
    if (facts.version_code === null) return false;
    if (m.version_code_min !== undefined && facts.version_code < m.version_code_min) return false;
    if (m.version_code_max !== undefined && facts.version_code > m.version_code_max) return false;
  }
  return true;
}

/** The app's enabled rules, oldest first; the first match decides. */
export async function enabledRules(db: D1Database, appId: string): Promise<FeedbackRule[]> {
  const { results } = await db.prepare(
    "SELECT * FROM feedback_rules WHERE app_id = ?1 AND enabled = 1 ORDER BY created_at, id",
  ).bind(appId).all<Row>();
  return results.map(ruleFromRow);
}

/**
 * Hands' default rules: noise every app of a platform gets without setting
 * anything up. Only exits the system's own exit record identifies without
 * doubt belong here. Raise `version` whenever a rule's conditions or action
 * change; tickets record the version that closed them. An app can switch a
 * default rule off for itself (feedback_default_rule_settings).
 */
export type DefaultFeedbackRule = {
  key: string;
  version: number;
  platforms: readonly string[];
  name: string;
  action: FeedbackRuleAction;
  category: FeedbackRuleCategory | null;
  match: FeedbackRuleMatch;
  protect_high_risk: boolean;
};

const DURATION_MS = /^(?:-1|[1-9][0-9]{0,15})ms$/;

/** A word that is exactly "*": delimited by a space or the start / end of the entry. */
const WORD_WILDCARD = /(?<=^| )\*(?= |$)/;
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Exact, except: a word that is exactly "*" matches one or more characters
 * other than whitespace, and a trailing "<text>*ms" matches <text> then -1ms or
 * a positive whole number of milliseconds.
 */
export function descriptionMatches(pattern: string, description: string): boolean {
  const duration = pattern.endsWith("*ms");
  const body = duration ? pattern.slice(0, -3) : pattern;
  if (!WORD_WILDCARD.test(body)) {
    if (!duration) return pattern === description;
    return description.startsWith(body) && DURATION_MS.test(description.slice(body.length));
  }
  const source = body.split(WORD_WILDCARD).map(escapeRegExp).join("\\S+");
  return new RegExp(`^${source}${duration ? DURATION_MS.source.slice(1, -1) : ""}$`).test(description);
}

export const DEFAULT_RULE_ID_PREFIX = "default:";

export const DEFAULT_FEEDBACK_RULES: readonly DefaultFeedbackRule[] = [
  {
    // MIUI/HyperOS record a swipe-up clean from recents as REASON_OTHER (13),
    // status 0, importance 400 (cached), description "SwipeUpClean": the user
    // removed the app; nothing failed.
    key: "xiaomi-swipe-up-clean",
    version: 1,
    platforms: ["android"],
    name: "Xiaomi/Redmi background SwipeUpClean",
    action: "close",
    category: "user_cleanup",
    match: {
      crash_types: ["system_kill"],
      device_brands: ["Xiaomi", "Redmi"],
      exit_reason_codes: [13],
      exit_statuses: [0],
      exit_importance_min: 400,
      exit_importance_max: 400,
      exit_descriptions: ["SwipeUpClean"],
      foreground: false,
    },
    protect_high_risk: true,
  },
  {
    // MIUI/HyperOS record tapping One-Key Clean in recents as REASON_OTHER (13),
    // status 0, importance 400 (cached), description "OneKeyClean": user-started
    // recents cleanup; nothing failed.
    key: "xiaomi-one-key-clean",
    version: 1,
    platforms: ["android"],
    name: "Xiaomi/Redmi background OneKeyClean",
    action: "close",
    category: "user_cleanup",
    match: {
      crash_types: ["system_kill"],
      device_brands: ["Xiaomi", "Redmi"],
      exit_reason_codes: [13],
      exit_statuses: [0],
      exit_importance_min: 400,
      exit_importance_max: 400,
      exit_descriptions: ["OneKeyClean"],
      foreground: false,
    },
    protect_high_risk: true,
  },
  {
    // EMUI/HarmonyOS/MagicOS (iAware) record memory/swap-pressure kills of a
    // background app holding a foreground service as REASON_SIGNALED (2),
    // status 9 (SIGKILL), importance 125 (foreground service), with iAwareF
    // descriptions: LowMem / LowMemoryKill (v1-v3), and AK-LowMem, AK-LowMem-L1,
    // AK-LowMem-L2, AK-SwapFull, ZSWAPD_PRESSURE (v4). The system reclaimed
    // memory while the app was in the background; nothing in the app failed.
    key: "huawei-honor-lowmem-fg-service",
    version: 4,
    platforms: ["android"],
    name: "HUAWEI/HONOR background iAwareF LowMem (fg-service)",
    action: "close",
    category: null,
    match: {
      crash_types: ["system_kill"],
      device_brands: ["HUAWEI", "HONOR"],
      exit_reason_codes: [2],
      exit_statuses: [9],
      exit_importance_min: 125,
      exit_importance_max: 125,
      exit_descriptions: [
        "iAwareF[LowMem](fg-service) *ms",
        "iAwareF[LowMemoryKill](fg-service) -1ms",
        "iAwareF[AK-LowMem](fg-service) *ms",
        "iAwareF[AK-LowMem-L1](fg-service) *ms",
        "iAwareF[AK-LowMem-L2](fg-service) *ms",
        "iAwareF[AK-SwapFull](fg-service) *ms",
        "iAwareF[ZSWAPD_PRESSURE](fg-service) *ms",
      ],
      foreground: false,
    },
    protect_high_risk: true,
  },
  {
    // EMUI/HarmonyOS (iAware) reclaim background apps holding a foreground
    // service when launching the camera (`iAwareF[AK-Camera](fg-service) *ms`),
    // recorded as REASON_SIGNALED (2) / SIGKILL (9) or REASON_UNKNOWN (0) / 0,
    // importance 125, not in the foreground. Requires at least 60 s in the
    // background so an app reclaimed while the user is taking a photo from
    // inside the app itself is not hidden.
    key: "huawei-honor-camera-fg-service",
    version: 1,
    platforms: ["android"],
    name: "HUAWEI/HONOR background iAwareF AK-Camera (fg-service)",
    action: "close",
    category: null,
    match: {
      crash_types: ["system_kill"],
      device_brands: ["HUAWEI", "HONOR"],
      exit_reason_codes: [0, 2],
      exit_statuses: [0, 9],
      exit_importance_min: 125,
      exit_importance_max: 125,
      exit_descriptions: ["iAwareF[AK-Camera](fg-service) *ms"],
      foreground: false,
      background_duration_ms_min: 60000,
    },
    protect_high_risk: true,
  },
  {
    // ColorOS (OPPO/OnePlus/realme) records its own background reclaims of a
    // cached app as REASON_OTHER (13), status 0, importance 400, with an
    // "o-stop(<n>)", "o-kill(<n>)", or "grp(...)[(oplus-recent)]" description
    // (v2 adds grp(lowmem-qb) and grp(nirvana)). Only the codes seen to be
    // reclaims of an app already in the background are listed; "o-kill(4014)"
    // is not (it was also seen right after the user left the app).
    key: "coloros-background-reclaim",
    version: 2,
    platforms: ["android"],
    name: "OPPO/OnePlus/realme background ColorOS o-stop / o-kill",
    action: "close",
    category: null,
    match: {
      crash_types: ["system_kill"],
      device_brands: ["OPPO", "OnePlus", "realme"],
      exit_reason_codes: [13],
      exit_statuses: [0],
      exit_importance_min: 400,
      exit_importance_max: 400,
      exit_descriptions: [
        "[UNKNOWN] stop * due to o-stop(40)",
        "[UNKNOWN] stop * due to o-stop(2)",
        "[UNKNOWN] o-kill(40)",
        "[UNKNOWN] o-kill(4008)",
        "[UNKNOWN] o-kill(4012)",
        "[UNKNOWN] o-kill(2)",
        "[UNKNOWN] grp(lowmem-qb)[(oplus-recent)]",
        "[UNKNOWN] grp(nirvana)[(oplus-recent)]",
      ],
      foreground: false,
    },
    protect_high_risk: true,
  },
  {
    // ColorOS (OPPO/OnePlus/realme) reclaims a backgrounded app holding a
    // foreground service as REASON_OTHER (13), status 0, importance 125, with
    // "[UNKNOWN] o-kill(<n>)" while not in the foreground.
    key: "coloros-fg-service-reclaim",
    version: 1,
    platforms: ["android"],
    name: "OPPO/OnePlus/realme background ColorOS o-kill (fg-service)",
    action: "close",
    category: null,
    match: {
      crash_types: ["system_kill"],
      device_brands: ["OPPO", "OnePlus", "realme"],
      exit_reason_codes: [13],
      exit_statuses: [0],
      exit_importance_min: 125,
      exit_importance_max: 125,
      exit_descriptions: [
        "[UNKNOWN] o-kill(4010)",
        "[UNKNOWN] o-kill(4012)",
        "[UNKNOWN] o-kill(2006)",
        "[UNKNOWN] o-kill(4008)",
        "[UNKNOWN] o-kill(40)",
      ],
      foreground: false,
    },
    protect_high_risk: true,
  },
  {
    // Android restarts an app's processes when the user changes its "install
    // unknown apps" permission (REQUEST_INSTALL_PACKAGES), recorded as
    // REASON_OTHER (13) with this exact description: a settings change, not a
    // failure. The app is usually in the background, in Settings, at the time.
    key: "request-install-packages-changed",
    version: 1,
    platforms: ["android"],
    name: "Restarted after the install unknown apps permission changed",
    action: "close",
    category: null,
    match: {
      crash_types: ["system_kill"],
      exit_reason_codes: [13],
      exit_descriptions: ["[KILL UID] REQUEST_INSTALL_PACKAGES changed."],
    },
    protect_high_risk: true,
  },
];

export function defaultRuleId(key: string): string {
  return DEFAULT_RULE_ID_PREFIX + key;
}

export function defaultRuleByKey(key: string): DefaultFeedbackRule | null {
  return DEFAULT_FEEDBACK_RULES.find((r) => r.key === key) ?? null;
}

type DefaultSettingRow = { rule_key: string; enabled: number; hits: number; last_hit_at: number | null; updated_at: number | null };

/** Whether a default rule applies to apps of this platform. */
export function defaultRuleAppliesTo(rule: DefaultFeedbackRule, platform: string | null | undefined): boolean {
  return Boolean(platform) && rule.platforms.includes(platform!.toLowerCase());
}

export function defaultRuleForApp(rule: DefaultFeedbackRule, appId: string, setting: DefaultSettingRow | undefined): FeedbackRule {
  return {
    id: defaultRuleId(rule.key), app_id: appId, source: "default", version: rule.version, name: rule.name,
    enabled: setting ? setting.enabled === 1 : true, action: rule.action, category: rule.category, match: rule.match,
    protect_high_risk: rule.protect_high_risk, hits: Number(setting?.hits ?? 0), last_hit_at: setting?.last_hit_at ?? null,
    created_by: null, created_at: 0, updated_at: setting?.updated_at ?? 0,
  };
}

/** The default rules for an app's platform, with the app's own on/off setting (on unless switched off). */
export async function defaultRulesForApp(db: D1Database, appId: string, platform: string | null | undefined): Promise<FeedbackRule[]> {
  const rules = DEFAULT_FEEDBACK_RULES.filter((r) => defaultRuleAppliesTo(r, platform));
  if (rules.length === 0) return [];
  const { results } = await db.prepare(
    "SELECT rule_key, enabled, hits, last_hit_at, updated_at FROM feedback_default_rule_settings WHERE app_id = ?1",
  ).bind(appId).all<DefaultSettingRow>();
  const settings = new Map(results.map((r) => [r.rule_key, r]));
  return rules.map((r) => defaultRuleForApp(r, appId, settings.get(r.key)));
}

/**
 * What ingest checks, in order: the app's enabled rules first, then enabled
 * default rules. If the app's settings for default rules cannot be read, no
 * default rule applies (one the app switched off must not close anything).
 */
export async function rulesForIngest(db: D1Database, appId: string, platform: string | null | undefined): Promise<FeedbackRule[]> {
  const [own, defaults] = await Promise.all([
    enabledRules(db, appId),
    defaultRulesForApp(db, appId, platform).catch((): FeedbackRule[] => []),
  ]);
  return [...own, ...defaults.filter((r) => r.enabled)];
}

/** What a ticket's metadata records about the rule that matched it (`hands_rule`). */
export function ruleStamp(rule: FeedbackRule): Record<string, unknown> {
  return {
    id: rule.id, name: rule.name, action: rule.action, source: rule.source,
    ...(rule.version !== null ? { version: rule.version } : {}),
    ...(rule.category ? { category: rule.category } : {}),
  };
}

/** Counts a hit on the rule; best effort. */
export function recordRuleHit(db: D1Database, rule: FeedbackRule, now: number): Promise<unknown> {
  if (rule.source === "default") {
    return db.prepare(
      `INSERT INTO feedback_default_rule_settings (app_id, rule_key, enabled, hits, last_hit_at, updated_at)
       VALUES (?1, ?2, 1, 1, ?3, ?3)
       ON CONFLICT(app_id, rule_key) DO UPDATE SET hits = hits + 1, last_hit_at = excluded.last_hit_at`,
    ).bind(rule.app_id, rule.id.slice(DEFAULT_RULE_ID_PREFIX.length), now).run();
  }
  return db.prepare("UPDATE feedback_rules SET hits = hits + 1, last_hit_at = ?1 WHERE id = ?2").bind(now, rule.id).run();
}

export function firstMatch(rules: FeedbackRule[], facts: ReportFacts): FeedbackRule | null {
  return rules.find((rule) => ruleMatches(rule, facts)) ?? null;
}
