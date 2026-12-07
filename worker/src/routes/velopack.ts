import type { Context } from "hono";
import { resolvePublicChannelSlug } from "../lib/public_channel";
import { readR2WithRetry } from "../lib/r2_read_retry";
import { redirectToDownload, waitUntilOf } from "../lib/downloads";

// Velopack update feeds.
//
// A Velopack app's UpdateManager is pointed at
//   https://<host>/velopack/<app slug>/<Hands channel>
// and requests `releases.<velopack channel>.json` there (with localVersion, id and
// stagingId query parameters, which are not needed here), then each FileName the
// feed lists, relative to the same base. `vpk download http --url <same base>`
// reads the same feed to fetch the previous full package before `vpk pack` makes
// a delta.
//
// A Hands release of product type `velopack` holds one Velopack version for one or
// more Velopack channels (osx, win, linux, or custom names). Each package is a
// build asset of kind `velopack-package`; its metadata_json names the Velopack
// channel (`velopack_channel`) and holds the feed entry (`asset`: PackageId,
// Version, Type, FileName, SHA1, notes), written by `hands builds publish-velopack`.
// Size and SHA256 come from the stored file itself (size_bytes, file_hash), which
// Hands measured when the upload completed.
//
// The feed is the newest full package of the channel's active release plus the
// delta packages of that release and of earlier ones still in the channel's
// history (active or superseded, never draft or cancelled). Velopack applies the
// deltas between the installed version and the newest in order; when one is
// missing or fails it downloads the full package instead.

export const VELOPACK_PRODUCT_TYPE = "velopack";
export const VELOPACK_PACKAGE_KIND = "velopack-package";
/** How many releases back the feed lists deltas for. Velopack itself stops at 10 by default. */
export const VELOPACK_DELTA_HISTORY = 20;

const FEED_FILE = /^releases\.([A-Za-z0-9][A-Za-z0-9_.-]{0,63})\.json$/;

export interface VelopackFeedAsset {
  PackageId: string;
  Version: string;
  Type: "Full" | "Delta";
  FileName: string;
  SHA1: string;
  SHA256: string;
  Size: number;
  NotesMarkdown: string;
  NotesHtml: string;
}

type ReleaseRow = { release_id: string; build_id: string; version_code: number; status: string };
type AssetRow = {
  id: string;
  build_id: string;
  artifact_kind: string;
  variant: string | null;
  filetype: string;
  r2_key: string;
  file_hash: string | null;
  size_bytes: number;
  metadata_json: string;
};

/** The channel's Velopack releases that may serve files, newest first: the active one and its predecessors. */
async function channelReleases(c: Context<{ Bindings: Env }>, slug: string, requestedChannel: string) {
  const appRow = await c.env.DB.prepare("SELECT id FROM apps WHERE slug = ?1").bind(slug).first<{ id: string }>();
  if (!appRow) return { channel: requestedChannel, releases: [] as ReleaseRow[] };
  const channel = await resolvePublicChannelSlug(c.env.DB, appRow.id, requestedChannel);
  const { results } = await c.env.DB.prepare(
    `SELECT r.id AS release_id, b.id AS build_id, b.version_code AS version_code, r.status AS status
     FROM releases r
     JOIN channels ch ON ch.id = r.channel_id
     JOIN builds b ON b.id = r.build_id
     WHERE r.app_id = ?1 AND ch.slug = ?2 AND r.product_type = ?3
       AND r.status IN ('active', 'superseded')
     ORDER BY b.version_code DESC, r.created_at DESC
     LIMIT ?4`,
  ).bind(appRow.id, channel, VELOPACK_PRODUCT_TYPE, VELOPACK_DELTA_HISTORY * 3).all<ReleaseRow>();
  return { channel, releases: results ?? [] };
}

async function packageAssets(c: Context<{ Bindings: Env }>, buildIds: string[]): Promise<AssetRow[]> {
  if (buildIds.length === 0) return [];
  const { results } = await c.env.DB.prepare(
    `SELECT id, build_id, artifact_kind, variant, filetype, r2_key, file_hash, size_bytes, metadata_json
     FROM build_assets
     WHERE build_id IN (${buildIds.map((_, i) => `?${i + 1}`).join(",")})`,
  ).bind(...buildIds).all<AssetRow>();
  return results ?? [];
}

function parseJson(text: string): Record<string, unknown> {
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/** The feed entry stored with a package asset, or null when it is not a well-formed one. */
export function feedAssetOf(row: Pick<AssetRow, "metadata_json" | "size_bytes" | "file_hash">): VelopackFeedAsset | null {
  const entry = parseJson(row.metadata_json).asset as Record<string, unknown> | undefined;
  if (!entry || typeof entry !== "object") return null;
  const str = (k: string) => (typeof entry[k] === "string" ? entry[k] as string : "");
  const type = str("Type");
  if (type !== "Full" && type !== "Delta") return null;
  if (!str("PackageId") || !str("Version") || !str("FileName") || !str("SHA1")) return null;
  return {
    PackageId: str("PackageId"),
    Version: str("Version"),
    Type: type,
    FileName: str("FileName"),
    SHA1: str("SHA1"),
    SHA256: (row.file_hash ?? "").toUpperCase(),
    Size: row.size_bytes,
    NotesMarkdown: str("NotesMarkdown"),
    NotesHtml: str("NotesHtml"),
  };
}

/**
 * The feed for one Velopack channel: the newest full package of the active release, plus
 * deltas from that release and the ones before it. Without an active release that has a full
 * package for the channel the feed is empty, which Velopack reads as "no update".
 */
export function buildVelopackFeed(
  releases: ReleaseRow[],
  assets: AssetRow[],
  velopackChannel: string,
): { Assets: VelopackFeedAsset[] } {
  const ofChannel = (buildId: string) => assets
    .filter((a) => a.build_id === buildId && a.artifact_kind === VELOPACK_PACKAGE_KIND
      && parseJson(a.metadata_json).velopack_channel === velopackChannel)
    .map(feedAssetOf)
    .filter((a): a is VelopackFeedAsset => a !== null);
  const active = releases.find((r) => r.status === "active");
  if (!active) return { Assets: [] };
  const full = ofChannel(active.build_id).find((a) => a.Type === "Full");
  if (!full) return { Assets: [] };
  const history = releases
    .filter((r) => r.version_code <= active.version_code)
    .slice(0, VELOPACK_DELTA_HISTORY);
  const deltas: VelopackFeedAsset[] = [];
  const seen = new Set<string>();
  for (const r of history) {
    for (const a of ofChannel(r.build_id)) {
      if (a.Type !== "Delta" || seen.has(a.FileName)) continue;
      seen.add(a.FileName);
      deltas.push(a);
    }
  }
  return { Assets: [full, ...deltas] };
}

function decodeFile(raw: string | undefined): string {
  if (!raw) return "";
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function disposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

export async function handleVelopackAsset(c: Context<{ Bindings: Env }>) {
  const slug = c.req.param("slug");
  const requested = c.req.param("channel") || "main";
  const file = decodeFile(c.req.param("file"));
  if (!slug || !file) return c.json({ error: "slug and file required" }, 400);

  const { channel, releases } = await channelReleases(c, slug, requested);
  const feedMatch = FEED_FILE.exec(file);
  if (feedMatch) {
    const velopackChannel = feedMatch[1] ?? "";
    const history = releases.slice(0, VELOPACK_DELTA_HISTORY * 3);
    const feed = buildVelopackFeed(history, await packageAssets(c, history.map((r) => r.build_id)), velopackChannel);
    return c.json(feed, 200, { "cache-control": "public, max-age=60, must-revalidate" });
  }

  // Any other name is a file of one of these releases, newest first: package names carry
  // their version, but installers (Setup.exe, Portable.zip, .pkg) keep one name across
  // versions, so the newest release's copy wins.
  const assets = await packageAssets(c, releases.map((r) => r.build_id));
  const order = new Map(releases.map((r, i) => [r.build_id, i]));
  const asset = assets
    .filter((a) => parseJson(a.metadata_json).filename === file && parseJson(a.metadata_json).velopack_channel !== undefined)
    .sort((a, b) => (order.get(a.build_id) ?? 0) - (order.get(b.build_id) ?? 0))[0];
  if (!asset) {
    return c.json({ error: "Velopack release file not found", app: slug, channel, file }, 404);
  }

  const contentDisposition = disposition(file);
  const direct = await redirectToDownload(
    { env: c.env, method: c.req.method === "HEAD" ? "HEAD" : "GET", waitUntil: waitUntilOf(c) },
    {
      key: asset.r2_key,
      filetype: asset.filetype,
      contentDisposition,
      contentType: "application/octet-stream",
      size: asset.size_bytes,
      sha256: asset.file_hash,
    },
    { audience: "release", surface: "velopack", releases: [{ appSlug: slug, channelSlug: channel }] },
  );
  if (direct) return direct;

  const object = await readR2WithRetry("get", () => c.env.APK_BUCKET.get(asset.r2_key));
  if (!object) return c.json({ error: "object not found" }, 404);
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("etag", object.httpEtag);
  headers.set("content-type", "application/octet-stream");
  headers.set("content-length", String(asset.size_bytes));
  headers.set("content-disposition", contentDisposition);
  return new Response(object.body, { headers });
}
