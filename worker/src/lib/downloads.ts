/**
 * Where a download of a stored file goes: the one place that decides between the public CDN
 * copy and a private signed R2 URL.
 *
 * Every route that hands out a stored file (the `/dl` routes, signed `/public/r2` URLs, the
 * Electron and Velopack updater feeds, console downloads, signing jobs, attachments) asks here
 * instead of signing an R2 URL itself. Routes used to sign their own URLs, and each one had to
 * be wired to the CDN separately; the Electron updater feed was missed that way.
 * worker/test/download_resolver_guard.test.ts fails the build if a route signs a download URL
 * any other way.
 *
 * The decision, for a file a route has already authorized:
 *   - `audience: "private"` (builds, drafts, attachments, symbols, signing jobs): always a
 *     short-lived signed R2 URL.
 *   - `audience: "release"`: the CDN copy (lib/public_downloads.ts) when the file is a kind an
 *     install or update downloads (PUBLIC_COPY_KINDS), belongs to a release `/dl` serves by id
 *     (active, or superseded and neither hidden nor QA), that release is in
 *     PUBLIC_DOWNLOADS_SCOPE, the route's surface is not switched off, and the copy is in
 *     place. A GET without a copy yet starts the copy in the background and gets the signed URL.
 *     Anything else gets the signed URL, so a private file can never reach the public bucket
 *     through a route that mislabels it.
 */
import { presignR2DownloadUrl, redirectToR2, type R2PresignAsset } from "./r2_presign";
import {
  PUBLIC_COPY_MAX_BYTES,
  copyToPublicDownloads,
  existingPublicCopyUrl,
  publicDownloadsAllowed,
  publicDownloadsEnabled,
  servedReleasesForKey,
  type PublicRelease,
} from "./public_downloads";
import { contentTypeForPresignedAsset } from "./r2_presign";

/**
 * Which route is asking. Each can be switched off on its own with PUBLIC_DOWNLOADS_OFF
 * (a comma list of these names), which keeps that route on signed URLs.
 */
export type DownloadSurface = "dl" | "signed-url" | "electron" | "velopack";

export const DOWNLOAD_SURFACES: readonly DownloadSurface[] = ["dl", "signed-url", "electron", "velopack"];

export type StoredDownload = R2PresignAsset & {
  /** Declared size in bytes; the CDN copy must match it. */
  size: number;
  /** Declared SHA-256 (hex); a file without one never gets a CDN copy. */
  sha256: string | null;
};

export type DownloadAudience =
  | { audience: "private" }
  | {
    audience: "release";
    surface: DownloadSurface;
    /**
     * The releases the route found the file in, when it already knows them. Omitted: they are
     * looked up by key. Either way only releases `/dl` serves by id count.
     */
    releases?: PublicRelease[];
  };

export type DownloadRequest = {
  env: Env;
  method?: "GET" | "HEAD";
  /** ctx.waitUntil, for the background copy. Without it the copy still starts. */
  waitUntil?: (work: Promise<unknown>) => void;
  /** Signed URL lifetime; default R2_PRESIGNED_DOWNLOAD_TTL_SECONDS, then SIGNED_URL_TTL_SECONDS, then 1 hour. */
  ttlSeconds?: number;
};

export type DownloadLocation = { url: string; via: "cdn" | "signed" };

/**
 * The URL to send the client to, or null when R2 signing is not configured and there is no
 * CDN copy (local development): the caller then streams the object itself.
 */
export async function downloadLocation(
  request: DownloadRequest,
  file: StoredDownload,
  who: DownloadAudience,
): Promise<DownloadLocation | null> {
  const method = request.method ?? "GET";
  if (who.audience === "release") {
    const url = await publicCopyUrl(request, file, who);
    if (url) return { url, via: "cdn" };
  }
  const url = await presignR2DownloadUrl(request.env, file, signedTtl(request), method);
  return url ? { url, via: "signed" } : null;
}

/** downloadLocation as a 302 nobody may cache (a signed URL expires; a release may be hidden). */
export async function redirectToDownload(
  request: DownloadRequest,
  file: StoredDownload,
  who: DownloadAudience,
): Promise<Response | null> {
  const location = await downloadLocation(request, file, who);
  return location ? redirectTo(location.url) : null;
}

export function redirectTo(url: string): Response {
  return new Response(null, { status: 302, headers: { location: url, "cache-control": "no-store" } });
}

/**
 * A signed R2 URL for a file that is never public (a build, a draft, an attachment, symbols,
 * a signing job's input or output). Same as presignR2DownloadUrl; the name records the choice.
 */
export function privateDownloadUrl(
  env: Env,
  file: R2PresignAsset,
  ttlSeconds: number,
  method: "GET" | "HEAD" = "GET",
): Promise<string | null> {
  return presignR2DownloadUrl(env, file, ttlSeconds, method);
}

/** privateDownloadUrl as a 302 nobody may cache. Same as redirectToR2. */
export function redirectToPrivateDownload(
  env: Env,
  file: R2PresignAsset,
  method: "GET" | "HEAD" = "GET",
  ttlSeconds?: number,
): Promise<Response | null> {
  return redirectToR2(env, file, method, ttlSeconds);
}

/** Whether PUBLIC_DOWNLOADS_OFF switches this route's CDN redirects off. */
export function surfaceOff(env: Pick<Env, "PUBLIC_DOWNLOADS_OFF">, surface: DownloadSurface): boolean {
  return (env.PUBLIC_DOWNLOADS_OFF ?? "").split(",").some((entry) => entry.trim() === surface);
}

async function publicCopyUrl(
  request: DownloadRequest,
  file: StoredDownload,
  who: Extract<DownloadAudience, { audience: "release" }>,
): Promise<string | null> {
  const { env } = request;
  if (!publicDownloadsEnabled(env) || surfaceOff(env, who.surface)) return null;
  if (!file.sha256 || file.size > PUBLIC_COPY_MAX_BYTES) return null;
  let releases: PublicRelease[];
  try {
    // Looked up even when the route passes releases: the lookup also checks the file's kind.
    const served = await servedReleasesForKey(env.DB, file.key);
    releases = who.releases
      ? served.filter((s) => who.releases!.some((r) => r.appSlug === s.appSlug && r.channelSlug === s.channelSlug))
      : served;
  } catch (error) {
    console.warn("public download release lookup failed", { error: error instanceof Error ? error.name : typeof error });
    return null;
  }
  if (!releases.some((release) => publicDownloadsAllowed(env, release))) return null;
  const asset = {
    key: file.key,
    size: file.size,
    sha256: file.sha256,
    contentType: file.contentType ?? contentTypeForPresignedAsset(file.filetype),
    contentDisposition: file.contentDisposition,
  };
  const url = await existingPublicCopyUrl(env, asset);
  if (url) return url;
  if ((request.method ?? "GET") === "GET") {
    const work = copyToPublicDownloads(env, asset);
    if (request.waitUntil) request.waitUntil(work);
    else void work;
  }
  return null;
}

function signedTtl(request: DownloadRequest): number {
  if (request.ttlSeconds !== undefined) return request.ttlSeconds;
  const configured = Number(request.env.R2_PRESIGNED_DOWNLOAD_TTL_SECONDS ?? request.env.SIGNED_URL_TTL_SECONDS ?? "3600");
  return Number.isFinite(configured) && configured > 0 ? configured : 3600;
}

/** waitUntil of a Hono context, tolerating contexts without an execution context (tests). */
export function waitUntilOf(c: { executionCtx: { waitUntil(promise: Promise<unknown>): void } }): (work: Promise<unknown>) => void {
  return (work) => {
    try {
      c.executionCtx.waitUntil(work);
    } catch {
      void work;
    }
  };
}
