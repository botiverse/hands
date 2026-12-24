import { contentTypeForPresignedAsset } from "./r2_presign";

/**
 * Public download copies of hosted release files, served from a public R2 bucket on a CDN
 * domain (production: `hands-public-downloads` on cdn.hands.build).
 *
 * Why: `/dl/{slug}/releases/{id}/{file}` used to answer a hosted file with a signed URL on the
 * R2 S3 endpoint, which is served near the bucket and never from Cloudflare's cache. A public
 * bucket on a custom domain is served through the Cloudflare cache in every data center.
 *
 * Why a separate bucket: the Hands bucket also holds feedback attachments, QA builds, hidden
 * releases and staging uploads. A custom domain makes a whole bucket public, so only files a
 * public release serves are ever copied here, under the key they have in the Hands bucket.
 *
 * The contract:
 *   - `/dl` stays the only URL Hands hands out. It runs every release check as before and, when
 *     the public copy exists, redirects to it instead of signing a URL.
 *   - The first request for a file that has no public copy yet keeps the signed redirect and
 *     copies the file in the background, so a later request finds it.
 *   - When a release goes live, `enqueueReleasePrewarm` queues it and the queue consumer copies its
 *     files ahead of the first request. The cron runs the same copy over recently activated
 *     releases as a fallback for messages that ran out of retries.
 *   - Copies are removed by `sweepPublicDownloads` (cron) once no release that `/dl` serves by id
 *     references their key: a release hidden, superseded as a QA build, or deleted. Until the
 *     next sweep, and for the CDN's cached copies until they expire (PUBLIC_COPY_CACHE_CONTROL),
 *     a URL already handed out keeps working. `/dl` itself stops redirecting at once.
 *   - `PUBLIC_DOWNLOADS_SCOPE` limits copies to some apps and channels (or `*`). Out of scope,
 *     `/dl` keeps the signed redirect and the sweep removes copies.
 *   - A file name without an extension Cloudflare caches gets `.bin` on the CDN (publicKeyFor).
 *   - Unset `PUBLIC_DOWNLOADS_ORIGIN`, `PUBLIC_DOWNLOADS_SCOPE` or the `PUBLIC_DOWNLOADS` binding
 *     turns all of this off.
 */

/**
 * Which releases `/dl/{slug}/releases/{id}/...` serves, over `releases r JOIN builds b`:
 * an active release, or a superseded one that is not hidden and not a QA build. The route and
 * the sweep share it, so a copy lives exactly as long as the route would serve its file.
 */
export const PUBLIC_RELEASE_PREDICATE = `(
  r.status = 'active'
  OR (
    r.status = 'superseded' AND r.hidden = 0
    AND b.product_type != 'ios-simulator-qa' AND b.release_type != 'qa'
  )
)`;

/** Cloudflare does not cache objects above 512 MB on our plan; larger files keep the signed redirect. */
export const PUBLIC_COPY_MAX_BYTES = 500 * 1024 * 1024;

/**
 * Lifetime of a public copy in browsers and in the CDN. It bounds how long a cached copy outlives
 * its release being hidden, so it is a day rather than the year an immutable key would allow.
 */
export const PUBLIC_COPY_CACHE_CONTROL = "public, max-age=86400";

export type PublicDownloadsEnv = Pick<Env, "APK_BUCKET"> & {
  PUBLIC_DOWNLOADS?: R2Bucket;
  PUBLIC_DOWNLOADS_ORIGIN?: string;
  /**
   * Which releases get public copies: `*`, or a comma list of `app-slug/channel-slug`.
   * Empty or unset: none (the feature stays off).
   */
  PUBLIC_DOWNLOADS_SCOPE?: string;
  /**
   * Download routes (lib/downloads.ts DownloadSurface names, comma list) kept on signed URLs:
   * a rollback for one route without touching the others. Empty or unset: none.
   */
  PUBLIC_DOWNLOADS_OFF?: string;
  /** Queue that copies a release's files when it goes live (`enqueueReleasePrewarm`). */
  PUBLIC_DOWNLOADS_QUEUE?: Queue<PublicDownloadsQueueMessage>;
};

export type PublicDownloadsQueueMessage = { kind: "prewarm-release"; release_id: string };

/** `sha256` is the asset's declared SHA-256 (hex): the copy is checked against it. */
export type PublicAsset = { key: string; size: number; sha256: string; contentType: string; contentDisposition: string };

/** Which release a file is served for: the scope is decided per app and channel. */
export type PublicRelease = { appSlug: string; channelSlug: string };

function origin(env: PublicDownloadsEnv): string | null {
  if (!env.PUBLIC_DOWNLOADS) return null;
  const raw = env.PUBLIC_DOWNLOADS_ORIGIN?.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

type Scope = { all: boolean; pairs: Set<string> };

function scope(env: PublicDownloadsEnv): Scope {
  return parseScope(env.PUBLIC_DOWNLOADS_SCOPE);
}

function parseScope(value: string | undefined): Scope {
  const raw = (value ?? "").trim();
  if (raw === "*") return { all: true, pairs: new Set() };
  const pairs = new Set(
    raw.split(",").map((entry) => entry.trim()).filter((entry) => /^[^/\s]+\/[^/\s]+$/.test(entry)),
  );
  return { all: false, pairs };
}

function inScope(s: Scope, release: PublicRelease): boolean {
  return s.all || s.pairs.has(`${release.appSlug}/${release.channelSlug}`);
}

export function publicDownloadsEnabled(env: PublicDownloadsEnv): boolean {
  if (origin(env) === null) return false;
  const s = scope(env);
  return s.all || s.pairs.size > 0;
}

/** Whether `/dl` may serve this release's files from public copies. */
export function publicDownloadsAllowed(env: PublicDownloadsEnv, release: PublicRelease): boolean {
  return publicDownloadsEnabled(env) && inScope(scope(env), release);
}

/**
 * Kinds of release files that get public copies: what an install or an update downloads.
 * Symbols, mappings, diagnostics and update metadata (which may be replaced after publishing)
 * never do, whatever route asks.
 */
export const PUBLIC_COPY_KINDS = [
  "installable",
  "checksums",
  "delta-patch",
  "dex-metadata",
  "electron-blockmap",
  "update-patch",
  "velopack-package",
  "runner",
  "desktop-manifest",
  "desktop-archive",
] as const;

/**
 * The releases `/dl` serves by id that reference the Hands bucket object `key` as a
 * PUBLIC_COPY_KINDS file, by app and channel. The sweep keeps a copy exactly while one of them
 * is in scope, so a caller that redirects to a copy must find one of these in scope first.
 */
export async function servedReleasesForKey(db: D1Database, key: string): Promise<PublicRelease[]> {
  const rows = await db.prepare(
    `SELECT DISTINCT a.slug AS app_slug, ch.slug AS channel_slug
       FROM build_assets ba
       JOIN releases r ON r.build_id = ba.build_id
       JOIN builds b ON b.id = r.build_id
       JOIN apps a ON a.id = r.app_id
       JOIN channels ch ON ch.id = r.channel_id
      WHERE ba.r2_key = ?1
        AND ba.artifact_kind IN (SELECT value FROM json_each(?2))
        AND ${PUBLIC_RELEASE_PREDICATE}`,
  ).bind(key, JSON.stringify(PUBLIC_COPY_KINDS)).all<{ app_slug: string; channel_slug: string }>();
  return (rows.results ?? []).map((row) => ({ appSlug: row.app_slug, channelSlug: row.channel_slug }));
}

/**
 * File extensions Cloudflare caches by default (a subset of its list). A file without one is
 * stored with `.bin` appended, so the CDN caches it without a zone cache rule; the download
 * keeps its real name through Content-Disposition.
 */
const CACHED_EXTENSION = /\.(?:gz|zip|exe|dmg|apk|bin|jar|tar|bz2|zst|7z|rar|iso)$/i;

/**
 * The public copy of a Hands bucket object, with the headers it is stored under. They come
 * from the object alone (its file name and type), never from the request that triggers the
 * copy: one copy serves every route and every client, so nothing request-specific (an
 * `?name=` token, a route's own file naming) may end up in it.
 */
export function canonicalPublicAsset(key: string, size: number, sha256: string, filetype: string): PublicAsset {
  const name = key.slice(key.lastIndexOf("/") + 1);
  return {
    key,
    size,
    sha256,
    contentType: contentTypeForPresignedAsset(filetype),
    contentDisposition: `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
  };
}

/** Key of the public copy of the Hands bucket object `key`. */
export function publicKeyFor(key: string): string {
  const name = key.slice(key.lastIndexOf("/") + 1);
  return CACHED_EXTENSION.test(name) ? key : `${key}.bin`;
}

/** Hands bucket keys whose public copy is `publicKey` (at most two candidates). */
function sourceKeysOf(publicKey: string): string[] {
  const keys: string[] = [];
  if (publicKeyFor(publicKey) === publicKey) keys.push(publicKey);
  if (publicKey.endsWith(".bin")) {
    const stripped = publicKey.slice(0, -4);
    if (publicKeyFor(stripped) === publicKey) keys.push(stripped);
  }
  return keys;
}

export function publicDownloadUrl(env: PublicDownloadsEnv, key: string): string | null {
  const base = origin(env);
  if (!base) return null;
  return `${base}/${publicKeyFor(key).split("/").map(encodeURIComponent).join("/")}`;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * The public URL of `asset` when its public copy is in place (same size and SHA-256), else
 * null. Any error reading the public bucket also answers null: the caller then keeps the
 * signed redirect.
 */
export async function existingPublicCopyUrl(env: PublicDownloadsEnv, asset: PublicAsset): Promise<string | null> {
  const url = publicDownloadUrl(env, asset.key);
  if (!url || asset.size > PUBLIC_COPY_MAX_BYTES) return null;
  try {
    const head = await env.PUBLIC_DOWNLOADS!.head(publicKeyFor(asset.key));
    if (!head || head.size !== asset.size) return null;
    return head.customMetadata?.sha256 === asset.sha256.toLowerCase() ? url : null;
  } catch (error) {
    console.warn("public download copy lookup failed", { error: errorName(error) });
    return null;
  }
}

/** A copy in progress holds this marker (in the private Hands bucket) so a burst copies once. */
const COPY_MARKER_PREFIX = "public-downloads/copying/";
const COPY_MARKER_TTL_MS = 2 * 60 * 1000;

/**
 * Copy `asset` from the Hands bucket into the public bucket. R2 checks the bytes against the
 * asset's SHA-256 as they are written, so a wrong object never lands. Never throws.
 */
export async function copyToPublicDownloads(
  env: PublicDownloadsEnv,
  asset: PublicAsset,
  now: () => number = Date.now,
): Promise<void> {
  const sha256 = asset.sha256.toLowerCase();
  if (!publicDownloadsEnabled(env) || asset.size > PUBLIC_COPY_MAX_BYTES || !SHA256_HEX.test(sha256)) return;
  const marker = `${COPY_MARKER_PREFIX}${publicKeyFor(asset.key)}`;
  try {
    const running = await env.APK_BUCKET.head(marker);
    if (running && now() - running.uploaded.getTime() < COPY_MARKER_TTL_MS) return;
    await env.APK_BUCKET.put(marker, "");
  } catch (error) {
    console.warn("public download copy marker failed", { error: errorName(error) });
    return;
  }
  try {
    const object = await env.APK_BUCKET.get(asset.key);
    if (!object) return;
    if (object.size !== asset.size) {
      console.warn("public download copy skipped: size differs from the build asset", {
        objectSize: object.size, assetSize: asset.size,
      });
      await object.body.cancel();
      return;
    }
    // R2 needs the length of a streamed body up front.
    let body: ReadableStream = object.body;
    let pump: Promise<void> = Promise.resolve();
    if (typeof FixedLengthStream !== "undefined") {
      const fixed = new FixedLengthStream(object.size);
      body = fixed.readable;
      pump = object.body.pipeTo(fixed.writable);
    }
    await Promise.all([
      env.PUBLIC_DOWNLOADS!.put(publicKeyFor(asset.key), body, {
        sha256,
        httpMetadata: {
          contentType: asset.contentType,
          contentDisposition: asset.contentDisposition,
          cacheControl: PUBLIC_COPY_CACHE_CONTROL,
        },
        customMetadata: { sha256 },
      }),
      pump,
    ]);
  } catch (error) {
    console.warn("public download copy failed", { error: errorName(error) });
  } finally {
    await env.APK_BUCKET.delete(marker).catch(() => undefined);
  }
}

/** How far back the cron fallback of `prewarmPublicDownloads` looks for activated releases. */
export const PREWARM_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;
/** Bytes one cron fallback run copies at most; the rest waits for the next run. */
export const PREWARM_MAX_BYTES_PER_RUN = 2 * 1024 * 1024 * 1024;
export type PublicPrewarmResult = { checked: number; copied: number; failed: number; bytes: number };

/**
 * Copy files that releases `/dl` serves have no public copy of yet, so the first download
 * already comes from the CDN: with `releaseId`, every file of that release; without, the files
 * of releases activated in the last PREWARM_WINDOW_MS, up to PREWARM_MAX_BYTES_PER_RUN (cron).
 * Out-of-scope releases are skipped. Uses the same copy (and marker) as a request does, one
 * file at a time. `failed` counts files still without a copy afterwards.
 */
export async function prewarmPublicDownloads(
  env: PublicDownloadsEnv & Pick<Env, "DB">,
  options: { releaseId?: string; now?: () => number } = {},
): Promise<PublicPrewarmResult> {
  const result: PublicPrewarmResult = { checked: 0, copied: 0, failed: 0, bytes: 0 };
  if (!publicDownloadsEnabled(env)) return result;
  const now = options.now ?? Date.now;
  const s = scope(env);
  const byRelease = options.releaseId !== undefined;
  const rows = await env.DB.prepare(
    `SELECT DISTINCT ba.r2_key AS key, ba.file_hash AS sha256, ba.size_bytes AS size, ba.filetype,
            a.slug AS app_slug, ch.slug AS channel_slug
       FROM releases r
       JOIN builds b ON b.id = r.build_id
       JOIN apps a ON a.id = r.app_id
       JOIN channels ch ON ch.id = r.channel_id
       JOIN build_assets ba ON ba.build_id = r.build_id
      WHERE ${byRelease ? "r.id = ?1" : "r.status = 'active' AND COALESCE(r.activated_at, r.created_at) >= ?1"}
        AND ${PUBLIC_RELEASE_PREDICATE}
        AND ba.artifact_kind IN (SELECT value FROM json_each(?2))
        AND ba.r2_key IS NOT NULL
        AND ba.size_bytes <= ?3
      ORDER BY COALESCE(r.activated_at, r.created_at) DESC`,
  ).bind(byRelease ? options.releaseId : now() - PREWARM_WINDOW_MS, JSON.stringify(PUBLIC_COPY_KINDS), PUBLIC_COPY_MAX_BYTES)
    .all<{ key: string; sha256: string | null; size: number; filetype: string; app_slug: string; channel_slug: string }>();
  const seen = new Set<string>();
  for (const row of rows.results ?? []) {
    if (seen.has(row.key) || !inScope(s, { appSlug: row.app_slug, channelSlug: row.channel_slug })) continue;
    seen.add(row.key);
    if (!row.sha256 || !SHA256_HEX.test(row.sha256.toLowerCase())) continue;
    if (!byRelease && result.bytes + row.size > PREWARM_MAX_BYTES_PER_RUN) break;
    result.checked += 1;
    const asset = canonicalPublicAsset(row.key, row.size, row.sha256, row.filetype);
    if (await existingPublicCopyUrl(env, asset)) continue;
    await copyToPublicDownloads(env, asset, now);
    if (await existingPublicCopyUrl(env, asset)) {
      result.copied += 1;
      result.bytes += row.size;
    } else {
      result.failed += 1;
    }
  }
  if (result.copied > 0 || result.failed > 0) {
    console.log("public download copies prewarmed", { copied: result.copied, failed: result.failed, bytes: result.bytes });
  }
  return result;
}

/** Queue a release that just went live for copying. Never throws: the cron is the fallback. */
export async function enqueueReleasePrewarm(env: PublicDownloadsEnv, releaseId: string): Promise<void> {
  if (!publicDownloadsEnabled(env) || !env.PUBLIC_DOWNLOADS_QUEUE) return;
  try {
    await env.PUBLIC_DOWNLOADS_QUEUE.send({ kind: "prewarm-release", release_id: releaseId });
  } catch (error) {
    console.warn("public download prewarm enqueue failed", { error: errorName(error) });
  }
}

/** Retry delay for a release whose files did not all copy (another request may hold the marker). */
const PREWARM_RETRY_DELAY_SECONDS = 150;

/** Consumer of PUBLIC_DOWNLOADS_QUEUE: copy each queued release's files, retry what failed. */
export async function handlePublicDownloadsQueue(
  batch: MessageBatch<PublicDownloadsQueueMessage>,
  env: PublicDownloadsEnv & Pick<Env, "DB">,
): Promise<void> {
  for (const message of batch.messages) {
    const releaseId = message.body?.kind === "prewarm-release" ? message.body.release_id : undefined;
    if (typeof releaseId !== "string" || releaseId.length === 0) {
      message.ack();
      continue;
    }
    try {
      const result = await prewarmPublicDownloads(env, { releaseId });
      if (result.failed > 0) message.retry({ delaySeconds: PREWARM_RETRY_DELAY_SECONDS });
      else message.ack();
    } catch (error) {
      console.warn("public download prewarm failed", { error: errorName(error) });
      message.retry({ delaySeconds: PREWARM_RETRY_DELAY_SECONDS });
    }
  }
}

export type PublicSweepResult = { checked: number; removed: number };

/**
 * Remove public copies that no served, in-scope release references any more. Lists the whole
 * public bucket (it holds only public release files) and asks D1 about each page at once.
 */
export async function sweepPublicDownloads(
  env: PublicDownloadsEnv & Pick<Env, "DB">,
): Promise<PublicSweepResult> {
  const result: PublicSweepResult = { checked: 0, removed: 0 };
  if (!publicDownloadsEnabled(env)) return result;
  const s = scope(env);
  const bucket = env.PUBLIC_DOWNLOADS!;
  // Collect first, delete after the listing: deleting under a list cursor could skip keys.
  const stale: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ limit: 500, ...(cursor ? { cursor } : {}) });
    const publicKeys = page.objects.map((object) => object.key);
    if (publicKeys.length > 0) {
      result.checked += publicKeys.length;
      const sources = [...new Set(publicKeys.flatMap(sourceKeysOf))];
      const served = await env.DB.prepare(
        `SELECT DISTINCT ba.r2_key AS key, a.slug AS app_slug, ch.slug AS channel_slug
           FROM build_assets ba
           JOIN releases r ON r.build_id = ba.build_id
           JOIN builds b ON b.id = r.build_id
           JOIN apps a ON a.id = r.app_id
           JOIN channels ch ON ch.id = r.channel_id
          WHERE ba.r2_key IN (SELECT value FROM json_each(?1))
            AND ba.artifact_kind IN (SELECT value FROM json_each(?2))
            AND ${PUBLIC_RELEASE_PREDICATE}`,
      ).bind(JSON.stringify(sources), JSON.stringify(PUBLIC_COPY_KINDS)).all<{ key: string; app_slug: string; channel_slug: string }>();
      // Fail closed: without an answer, keep everything rather than delete the bucket.
      if (!Array.isArray(served.results)) throw new Error("public download sweep: no D1 results");
      const keep = new Set(
        served.results
          .filter((row) => inScope(s, { appSlug: row.app_slug, channelSlug: row.channel_slug }))
          .map((row) => publicKeyFor(row.key)),
      );
      for (const key of publicKeys) if (!keep.has(key)) stale.push(key);
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  // R2 deletes at most 1000 keys per call.
  for (let i = 0; i < stale.length; i += 1000) {
    await bucket.delete(stale.slice(i, i + 1000));
  }
  result.removed = stale.length;
  if (stale.length > 0) console.log("public download copies removed", { count: stale.length });
  return result;
}

/** Error class only: an R2 error's message can carry the object key. */
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}
