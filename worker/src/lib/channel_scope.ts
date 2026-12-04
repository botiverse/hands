/**
 * Channel limits on deploy credentials (deploy tokens and the tokens a GitHub
 * trusted publisher's exchange mints). A limited credential may only make
 * writes the server can tie to one of its channels before the handler runs;
 * every other write is refused. Reads are unaffected.
 */

/** At most this many channels per credential. */
export const MAX_SCOPED_CHANNELS = 20;

type ChannelRow = { id: string; slug: string };

/**
 * Resolves a request's `channels` (slugs, or ids) to the app's channel ids.
 * `undefined` / `null` leaves the credential unrestricted.
 */
export async function resolveScopedChannels(
  db: D1Database,
  appId: string,
  value: unknown,
): Promise<{ channel_ids: string[] | null } | { error: string }> {
  if (value === undefined || value === null) return { channel_ids: null };
  if (
    !Array.isArray(value) || value.length === 0 || value.length > MAX_SCOPED_CHANNELS
    || !value.every((v) => typeof v === "string" && v.trim().length > 0 && v.length <= 200)
  ) {
    return { error: `channels must be a list of 1-${MAX_SCOPED_CHANNELS} channel names` };
  }
  const wanted = [...new Set((value as string[]).map((v) => v.trim()))];
  const { results } = await db.prepare(
    `SELECT id, slug FROM channels WHERE app_id = ?1
       AND (slug IN (SELECT value FROM json_each(?2)) OR id IN (SELECT value FROM json_each(?2)))`,
  ).bind(appId, JSON.stringify(wanted)).all<ChannelRow>();
  const ids: string[] = [];
  const missing: string[] = [];
  for (const w of wanted) {
    const hit = results.find((r) => r.id === w) ?? results.find((r) => r.slug === w);
    if (hit) ids.push(hit.id); else missing.push(w);
  }
  if (missing.length > 0) return { error: `unknown channel(s): ${missing.join(", ")}` };
  return { channel_ids: [...new Set(ids)].sort() };
}

/** The app's channel slugs for these ids, in the same order; unknown ids are kept as ids. */
export async function channelSlugs(db: D1Database, appId: string, ids: readonly string[] | null): Promise<string[] | null> {
  if (ids === null) return null;
  if (ids.length === 0) return [];
  const { results } = await db.prepare(
    "SELECT id, slug FROM channels WHERE app_id = ?1 AND id IN (SELECT value FROM json_each(?2))",
  ).bind(appId, JSON.stringify(ids)).all<ChannelRow>();
  const byId = new Map(results.map((r) => [r.id, r.slug]));
  return ids.map((id) => byId.get(id) ?? id);
}

/** Every channel of the app, id to slug. */
export async function appChannelSlugs(db: D1Database, appId: string): Promise<Map<string, string>> {
  const { results } = await db.prepare("SELECT id, slug FROM channels WHERE app_id = ?1").bind(appId).all<ChannelRow>();
  return new Map(results.map((r) => [r.id, r.slug]));
}

/**
 * How an allowed route names its target channel, before the handler runs:
 * - `none`: add-only, content-addressed storage tied to no channel (raw
 *   uploads); nothing becomes visible until a build on an allowed channel
 *   refers to it;
 * - `build`: the :buildId in the path: its own channel and the channel of
 *   every release of it (a change to a released build is live there);
 * - `release`: the :releaseId in the path (its channel);
 * - `body`: the JSON body's channel (slug or id), which must be present;
 * - `release_create`: the body's channel, or when it is absent the channel of
 *   the body's build (what the handler falls back to).
 */
export type ChannelSource =
  | { kind: "none" }
  | { kind: "build" }
  | { kind: "release" }
  | { kind: "body"; fields: readonly string[] }
  | { kind: "release_create"; channel_field: string; build_field: string };

export type ScopedRoute = { method: string; path: string; source: ChannelSource };

type Compiled = ScopedRoute & { re: RegExp; params: string[] };

function compile(route: ScopedRoute): Compiled {
  const params: string[] = [];
  const source = route.path.split("/").map((part) => {
    if (part.startsWith(":")) {
      params.push(part.slice(1));
      return "([^/]+)";
    }
    return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }).join("/");
  return { ...route, method: route.method.toUpperCase(), re: new RegExp(`^${source}/?$`), params };
}

export type ChannelGuardDecision =
  | { allow: true }
  | { allow: false; status: 403; body: Record<string, unknown> };

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Decides whether a channel-limited credential may make this request. Reads
 * always pass. A write passes only when it matches one of `routes`, targets the
 * credential's own app, and every channel it names resolves to an allowed one.
 */
export async function decideChannelScope(input: {
  db: D1Database;
  method: string;
  pathname: string;
  appId: string;
  channelIds: readonly string[];
  routes: readonly ScopedRoute[];
  readJson: () => Promise<unknown>;
}): Promise<ChannelGuardDecision> {
  const method = input.method.toUpperCase();
  if (SAFE_METHODS.has(method)) return { allow: true };
  const deny = (reason: string, extra: Record<string, unknown> = {}): ChannelGuardDecision => ({
    allow: false,
    status: 403,
    body: { error: `this token may only publish to its channels: ${reason}`, code: "channel_scope_denied", ...extra },
  });
  if (input.channelIds.length === 0) return deny("its channel list is invalid");
  const compiled = compiledFor(input.routes);
  let matched: { route: Compiled; params: Record<string, string> } | null = null;
  for (const route of compiled) {
    if (route.method !== method) continue;
    const m = route.re.exec(input.pathname);
    if (!m) continue;
    const params: Record<string, string> = {};
    route.params.forEach((name, i) => { params[name] = decodeURIComponent(m[i + 1]!); });
    matched = { route, params };
    break;
  }
  if (!matched) return deny("this request is not a channel publish");
  const { route, params } = matched;
  if (params.appId !== input.appId) return deny("another app");
  const allowed = new Set(input.channelIds);

  const named: string[] = [];
  const source = route.source;
  const buildChannels = async (buildId: string): Promise<string[]> => {
    const { results } = await input.db.prepare(
      `SELECT channel_id FROM builds WHERE id = ?1 AND app_id = ?2
       UNION ALL
       SELECT channel_id FROM releases WHERE build_id = ?1 AND app_id = ?2`,
    ).bind(buildId, input.appId).all<{ channel_id: string | null }>();
    return results.map((r) => r.channel_id ?? "");
  };
  if (source.kind === "build") {
    // An id that is not exactly one of the app's builds is refused: some
    // handlers resolve ids loosely (by prefix), so "not found here" is not
    // proof that nothing will be written.
    const channels = await buildChannels(params.buildId ?? "");
    if (channels.length === 0) return deny("the build was not found");
    if (channels.some((id) => !allowed.has(id))) {
      return deny("the build is on, or released to, another channel");
    }
  } else if (source.kind === "release") {
    const row = await input.db.prepare("SELECT channel_id FROM releases WHERE id = ?1 AND app_id = ?2")
      .bind(params.releaseId ?? "", input.appId).first<{ channel_id: string | null }>();
    if (!row) return deny("the release was not found");
    if (row.channel_id === null || !allowed.has(row.channel_id)) return deny("the release is on another channel");
  } else if (source.kind === "body" || source.kind === "release_create") {
    const body = await input.readJson().catch(() => undefined);
    const record = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
    const fields = source.kind === "body" ? source.fields : [source.channel_field];
    for (const field of fields) {
      const value = record[field];
      if (value === undefined || value === null || value === "") continue;
      if (typeof value !== "string" || value.trim() === "") return deny(`${field} is not a channel name`);
      named.push(value.trim());
    }
    if (named.length === 0) {
      if (source.kind === "body") return deny(`name the channel (${fields.join(" or ")})`);
      const buildId = record[source.build_field];
      if (typeof buildId !== "string" || buildId === "") return deny(`name the channel (${source.channel_field})`);
      const row = await input.db.prepare("SELECT channel_id FROM builds WHERE id = ?1 AND app_id = ?2")
        .bind(buildId, input.appId).first<{ channel_id: string | null }>();
      if (!row) return deny("name the channel; the build was not found");
      if (row.channel_id === null || !allowed.has(row.channel_id)) return deny("the build is on another channel");
    }
  }
  if (named.length > 0) {
    const { results } = await input.db.prepare(
      `SELECT id, slug FROM channels WHERE app_id = ?1
         AND (slug IN (SELECT value FROM json_each(?2)) OR id IN (SELECT value FROM json_each(?2)))`,
    ).bind(input.appId, JSON.stringify(named)).all<ChannelRow>();
    for (const name of named) {
      const hit = results.find((r) => r.id === name) ?? results.find((r) => r.slug === name);
      if (!hit || !allowed.has(hit.id)) return deny(`channel ${name} is not allowed`, { channel: name });
    }
  }
  return { allow: true };
}

const compiledCache = new WeakMap<readonly ScopedRoute[], Compiled[]>();
function compiledFor(routes: readonly ScopedRoute[]): Compiled[] {
  let hit = compiledCache.get(routes);
  if (!hit) {
    hit = routes.map(compile);
    compiledCache.set(routes, hit);
  }
  return hit;
}
