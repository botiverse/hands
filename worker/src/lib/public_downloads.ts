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
 * public release serves are ever copied here, under the same key as in the Hands bucket.
 *
 * The contract:
 *   - `/dl` stays the only URL Hands hands out. It runs every release check as before and, when
 *     the public copy exists, redirects to it instead of signing a URL.
 *   - The first request for a file that has no public copy yet keeps the signed redirect and
 *     copies the file in the background, so a later request finds it.
 *   - Copies are removed by `sweepPublicDownloads` (cron) once no release that `/dl` serves by id
 *     references their key: a release hidden, superseded as a QA build, or deleted. Until the
 *     next sweep, and for the CDN's cached copies until they expire (PUBLIC_COPY_CACHE_CONTROL),
 *     a URL already handed out keeps working. `/dl` itself stops redirecting at once.
 *   - Unset `PUBLIC_DOWNLOADS_ORIGIN` or the `PUBLIC_DOWNLOADS` binding turns all of this off.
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
};

export type PublicAsset = { key: string; size: number; contentType: string; contentDisposition: string };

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

export function publicDownloadsEnabled(env: PublicDownloadsEnv): boolean {
  return origin(env) !== null;
}

export function publicDownloadUrl(env: PublicDownloadsEnv, key: string): string | null {
  const base = origin(env);
  if (!base) return null;
  return `${base}/${key.split("/").map(encodeURIComponent).join("/")}`;
}

/**
 * The public URL of `asset` when its public copy is in place (same size), else null. Any error
 * reading the public bucket also answers null: the caller then keeps the signed redirect.
 */
export async function existingPublicCopyUrl(env: PublicDownloadsEnv, asset: PublicAsset): Promise<string | null> {
  const url = publicDownloadUrl(env, asset.key);
  if (!url || asset.size > PUBLIC_COPY_MAX_BYTES) return null;
  try {
    const head = await env.PUBLIC_DOWNLOADS!.head(asset.key);
    return head && head.size === asset.size ? url : null;
  } catch (error) {
    console.warn("public download copy lookup failed", { error: errorMessage(error) });
    return null;
  }
}

/** Copy `asset` from the Hands bucket into the public bucket. Never throws. */
export async function copyToPublicDownloads(env: PublicDownloadsEnv, asset: PublicAsset): Promise<void> {
  if (!publicDownloadsEnabled(env) || asset.size > PUBLIC_COPY_MAX_BYTES) return;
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
      env.PUBLIC_DOWNLOADS!.put(asset.key, body, {
        httpMetadata: {
          contentType: asset.contentType,
          contentDisposition: asset.contentDisposition,
          cacheControl: PUBLIC_COPY_CACHE_CONTROL,
        },
      }),
      pump,
    ]);
  } catch (error) {
    console.warn("public download copy failed", { error: errorMessage(error) });
  }
}

export type PublicSweepResult = { checked: number; removed: number };

/**
 * Remove public copies that no served release references any more. Lists the whole public
 * bucket (it holds only public release files) and asks D1 about each page of keys at once.
 */
export async function sweepPublicDownloads(
  env: PublicDownloadsEnv & Pick<Env, "DB">,
): Promise<PublicSweepResult> {
  const result: PublicSweepResult = { checked: 0, removed: 0 };
  if (!publicDownloadsEnabled(env)) return result;
  const bucket = env.PUBLIC_DOWNLOADS!;
  // Collect first, delete after the listing: deleting under a list cursor could skip keys.
  const stale: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ limit: 500, ...(cursor ? { cursor } : {}) });
    const keys = page.objects.map((object) => object.key);
    if (keys.length > 0) {
      result.checked += keys.length;
      const served = await env.DB.prepare(
        `SELECT DISTINCT ba.r2_key AS key
           FROM build_assets ba
           JOIN releases r ON r.build_id = ba.build_id
           JOIN builds b ON b.id = r.build_id
          WHERE ba.r2_key IN (SELECT value FROM json_each(?1))
            AND ${PUBLIC_RELEASE_PREDICATE}`,
      ).bind(JSON.stringify(keys)).all<{ key: string }>();
      const keep = new Set((served.results ?? []).map((row) => row.key));
      for (const key of keys) if (!keep.has(key)) stale.push(key);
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
