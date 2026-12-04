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
 *   2. Answers from this data center's cache, filling it from R2 on a miss. The R2 key is
 *      immutable (it carries the build and asset ids), so an entry never goes stale. `Range`
 *      (resume) is answered by the cache.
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

  const served = await serveFromEdgeCache(env, deps.cache, {
    origin: url.origin,
    key,
    size,
    contentDisposition: upstream.headers.get("x-hands-content-disposition"),
    range: request.headers.get("range"),
  });
  return served ?? withoutInternalHeaders(upstream);
}

async function serveFromEdgeCache(
  env: DlEdgeEnv,
  cache: EdgeCache,
  asset: { origin: string; key: string; size: number; contentDisposition: string | null; range: string | null },
): Promise<Response | null> {
  const keyUrl = `${asset.origin}${CACHE_KEY_PREFIX}${asset.key.split("/").map(encodeURIComponent).join("/")}`;
  const lookup = () => new Request(keyUrl, asset.range ? { headers: { range: asset.range } } : undefined);
  try {
    let hit = await cache.match(lookup());
    let state = "HIT";
    if (!hit) {
      const object = await env.APK_BUCKET.get(asset.key);
      if (!object) return null;
      const headers = new Headers();
      object.writeHttpMetadata(headers);
      if (!headers.has("content-type")) headers.set("content-type", "application/octet-stream");
      headers.set("etag", object.httpEtag);
      // Needed for the cache to answer Range requests.
      headers.set("content-length", String(object.size ?? asset.size));
      // Lifetime of the entry. The key is immutable, so it never goes stale.
      headers.set("cache-control", "public, max-age=31536000, immutable");
      // Written to the cache first; the client is then answered from the cache.
      await cache.put(new Request(keyUrl), new Response(object.body, { headers }));
      hit = await cache.match(lookup());
      state = "MISS";
    }
    if (!hit) return null;

    const response = new Response(hit.body, hit);
    if (asset.contentDisposition) response.headers.set("content-disposition", asset.contentDisposition);
    // Browsers and proxies revalidate: the release may be hidden later, and every request
    // must pass the business Worker's checks again.
    response.headers.set("cache-control", "no-cache");
    response.headers.set("x-hands-edge-cache", state);
    return response;
  } catch (error) {
    console.warn("dl edge cache unavailable, answering with the signed redirect", {
      key: asset.key,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

function withoutInternalHeaders(response: Response): Response {
  if (!INTERNAL_HEADERS.some((name) => response.headers.has(name))) return response;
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
    });
  },
};
