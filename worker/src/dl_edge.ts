/**
 * hands-dl-edge: the download edge Worker.
 *
 * It runs on the `hands.build/dl/*` route, in front of the business Worker (which owns the
 * hands.build custom domain), and has no Smart Placement, so it runs in the data center that
 * received the download.
 *
 * Why it exists: hosted release files are answered by the business Worker with a 302 to a
 * signed R2 URL. That URL is served from the R2 S3 endpoint near the bucket, never from
 * Cloudflare's edge cache, so clients far from the bucket download slowly. The business Worker
 * cannot cache the bytes itself: Smart Placement runs it near its database, and the Cache API
 * only stores data in the data center where the Worker runs.
 *
 * What it does, for `GET /dl/{slug}/releases/{releaseId}/{file}` only:
 *   1. Forwards the request to the business Worker, which runs every release check as before
 *      and, for a hosted asset, names the R2 object behind its redirect.
 *   2. Answers from this data center's cache when the file is there. The R2 key is immutable
 *      (it carries the build and asset ids), so an entry never goes stale. `Range` (resume) is
 *      answered by the cache.
 *   3. On a miss, answers with the business Worker's signed redirect at once, exactly as
 *      before, and fills the cache from R2 in the background (ctx.waitUntil). The client never
 *      waits for the fill, and the Worker never relays an R2 body to a client.
 * Every other request, and any failure here, gets the business Worker's own response.
 */

const RELEASE_PATH = /^\/dl\/[^/]+\/releases\/[^/]+\/[^/]+$/;

/** Cloudflare does not cache objects above 512 MB on our plan; larger ones keep the redirect. */
export const EDGE_CACHE_MAX_BYTES = 500 * 1024 * 1024;

/** Path prefix of the cache keys. Never routed; it only names cache entries. */
const CACHE_KEY_PREFIX = "/__hands-dl-cache/";

const INTERNAL_HEADERS = ["x-hands-r2-key", "x-hands-r2-size", "x-hands-content-disposition"];

export interface DlEdgeEnv {
  APK_BUCKET: R2Bucket;
}

type EdgeCache = Pick<Cache, "match" | "put">;

export interface DlEdgeDeps {
  /** The business Worker. On the route, a same-zone fetch reaches its custom domain. */
  upstream: (request: Request) => Promise<Response>;
  cache: EdgeCache | undefined;
  /** ctx.waitUntil: keeps the background cache fill running after the response. */
  waitUntil: (promise: Promise<unknown>) => void;
}

export async function handleDlEdge(request: Request, env: DlEdgeEnv, deps: DlEdgeDeps): Promise<Response> {
  const url = new URL(request.url);
  if (request.method !== "GET" || !RELEASE_PATH.test(url.pathname) || !deps.cache) {
    return deps.upstream(request);
  }

  const headers = new Headers(request.headers);
  headers.set("x-hands-dl-edge", "1");
  const upstream = await deps.upstream(new Request(request, { headers, redirect: "manual" }));
  const key = upstream.headers.get("x-hands-r2-key");
  const size = Number(upstream.headers.get("x-hands-r2-size"));
  if (upstream.status !== 302 || !key || !Number.isFinite(size) || size > EDGE_CACHE_MAX_BYTES) {
    return withoutInternalHeaders(upstream);
  }

  const asset = {
    keyUrl: `${url.origin}${CACHE_KEY_PREFIX}${key.split("/").map(encodeURIComponent).join("/")}`,
    key,
    size,
    contentDisposition: upstream.headers.get("x-hands-content-disposition"),
    range: request.headers.get("range"),
  };
  const served = await serveFromEdgeCache(deps.cache, asset);
  if (served) return served;

  deps.waitUntil(fillEdgeCache(env, deps.cache, asset));
  const redirect = withoutInternalHeaders(upstream, true);
  redirect.headers.set("x-hands-edge-cache", "MISS");
  return redirect;
}

type EdgeAsset = { keyUrl: string; key: string; size: number; contentDisposition: string | null; range: string | null };

async function serveFromEdgeCache(cache: EdgeCache, asset: EdgeAsset): Promise<Response | null> {
  try {
    const hit = await cache.match(new Request(asset.keyUrl, asset.range ? { headers: { range: asset.range } } : undefined));
    if (!hit) return null;
    const response = new Response(hit.body, hit);
    if (asset.contentDisposition) response.headers.set("content-disposition", asset.contentDisposition);
    // Browsers and proxies revalidate: the release may be hidden later, and every request
    // must pass the business Worker's checks again.
    response.headers.set("cache-control", "no-cache");
    response.headers.set("x-hands-edge-cache", "HIT");
    return response;
  } catch (error) {
    console.warn("dl edge cache read failed, answering with the signed redirect", {
      key: asset.key,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Copy the object from R2 into this data center's cache. Runs after the response, so a
 * failure (or the runtime ending the background work) only means a later request fills it.
 */
async function fillEdgeCache(env: DlEdgeEnv, cache: EdgeCache, asset: EdgeAsset): Promise<void> {
  try {
    const object = await env.APK_BUCKET.get(asset.key);
    if (!object) return;
    const headers = new Headers();
    object.writeHttpMetadata(headers);
    if (!headers.has("content-type")) headers.set("content-type", "application/octet-stream");
    headers.set("etag", object.httpEtag);
    // Needed for the cache to answer Range requests.
    headers.set("content-length", String(object.size ?? asset.size));
    // Lifetime of the entry. The key is immutable, so it never goes stale.
    headers.set("cache-control", "public, max-age=31536000, immutable");
    await cache.put(new Request(asset.keyUrl), new Response(object.body, { headers }));
  } catch (error) {
    console.warn("dl edge cache fill failed", {
      key: asset.key,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function withoutInternalHeaders(response: Response, mutable = false): Response {
  if (!mutable && !INTERNAL_HEADERS.some((name) => response.headers.has(name))) return response;
  const copy = new Response(response.body, response);
  for (const name of INTERNAL_HEADERS) copy.headers.delete(name);
  return copy;
}

export default {
  async fetch(request: Request, env: DlEdgeEnv, ctx: ExecutionContext): Promise<Response> {
    // If this Worker throws, the request goes on to the business Worker untouched.
    ctx.passThroughOnException();
    return handleDlEdge(request, env, {
      upstream: (req) => fetch(req),
      cache: (globalThis as { caches?: { default?: Cache } }).caches?.default,
      waitUntil: (promise) => ctx.waitUntil(promise),
    });
  },
};
