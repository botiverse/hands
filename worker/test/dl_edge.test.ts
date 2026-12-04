import { describe, expect, it, vi } from "vitest";
import { EDGE_CACHE_MAX_BYTES, handleDlEdge } from "../src/dl_edge";
import { handleExternalReleaseDl } from "../src/routes/external_dl";

const KEY = "apps/app-1/build-ingest/verified/b-1/a-1/g1/raft-computer-linux-x64";
const BYTES = "RAFT-COMPUTER-BINARY";
const DISPOSITION = "attachment; filename*=UTF-8''raft-computer-linux-x64";
const URL_RELEASE = "https://hands.build/dl/raft-computer-cli/releases/rel-1/linux-x64";
const CACHE_URL = `https://hands.build/__hands-dl-cache/${KEY}`;

/** Stand-in for caches.default: stores bodies by URL and answers Range like Cloudflare. */
class FakeCache {
  entries = new Map<string, { body: string; headers: Headers }>();
  lookups: Array<string | null> = [];
  failPut = false;

  async match(request: Request) {
    const range = request.headers.get("range");
    this.lookups.push(range);
    const entry = this.entries.get(request.url);
    if (!entry) return undefined;
    const m = range ? /^bytes=(\d+)-(\d*)$/.exec(range) : null;
    if (!m) return new Response(entry.body, { headers: entry.headers });
    const start = Number(m[1]);
    const end = m[2] ? Number(m[2]) : entry.body.length - 1;
    const headers = new Headers(entry.headers);
    headers.set("content-range", `bytes ${start}-${end}/${entry.body.length}`);
    headers.set("content-length", String(end - start + 1));
    return new Response(entry.body.slice(start, end + 1), { status: 206, headers });
  }

  async put(request: Request, response: Response) {
    if (this.failPut) throw new Error("cache put failed");
    this.entries.set(request.url, { body: await response.text(), headers: new Headers(response.headers) });
  }
}

function setup(size = BYTES.length) {
  const cache = new FakeCache();
  const gets: string[] = [];
  const upstreamCalls: Request[] = [];
  const env = {
    APK_BUCKET: {
      get: async (key: string) => {
        gets.push(key);
        return {
          body: new Response(BYTES).body,
          size: BYTES.length,
          httpEtag: '"etag-1"',
          writeHttpMetadata: (headers: Headers) => headers.set("content-type", "application/octet-stream"),
        };
      },
    },
  } as any;
  // The business Worker: names the object only when the edge asks for it.
  const upstream = async (request: Request) => {
    upstreamCalls.push(request);
    if (!new URL(request.url).pathname.includes("/releases/")) {
      return new Response(null, { status: 302, headers: { location: "/dl/raft-computer-cli/releases/rel-1/linux-x64" } });
    }
    const headers: Record<string, string> = { location: "https://acct.r2.cloudflarestorage.com/signed", "cache-control": "no-store" };
    if (request.headers.get("x-hands-dl-edge") === "1") {
      headers["x-hands-r2-key"] = KEY;
      headers["x-hands-r2-size"] = String(size);
      headers["x-hands-content-disposition"] = DISPOSITION;
    }
    return new Response(null, { status: 302, headers });
  };
  const background: Promise<unknown>[] = [];
  const request = (init: RequestInit = {}, url = URL_RELEASE) =>
    handleDlEdge(new Request(url, init), env, { upstream, cache, waitUntil: (p) => background.push(p) });
  const settle = () => Promise.all(background.splice(0));
  return { cache, gets, upstreamCalls, request, settle };
}

describe("download edge Worker", () => {
  it("redirects on a miss while filling the cache, then serves every download from it", async () => {
    const { cache, gets, upstreamCalls, request, settle } = setup();

    // The first client is not held back by the fill: it gets the signed redirect at once.
    const first = await request();
    expect(first.status).toBe(302);
    expect(first.headers.get("location")).toBe("https://acct.r2.cloudflarestorage.com/signed");
    expect(first.headers.get("x-hands-edge-cache")).toBe("MISS");
    expect(first.headers.get("x-hands-r2-key")).toBeNull();
    expect(first.headers.get("x-hands-content-disposition")).toBeNull();
    expect(cache.entries.size).toBe(0);

    await settle();
    expect([...cache.entries.keys()]).toEqual([CACHE_URL]);
    expect(cache.entries.get(CACHE_URL)!.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(cache.entries.get(CACHE_URL)!.headers.get("content-length")).toBe(String(BYTES.length));

    const second = await request();
    expect(second.status).toBe(200);
    expect(second.headers.get("x-hands-edge-cache")).toBe("HIT");
    expect(second.headers.get("content-disposition")).toBe(DISPOSITION);
    expect(second.headers.get("cache-control")).toBe("no-cache");
    expect(second.headers.get("x-hands-r2-key")).toBeNull();
    expect(await second.text()).toBe(BYTES);
    expect(gets).toEqual([KEY]);
    // Every download still passes the business Worker's release checks.
    expect(upstreamCalls).toHaveLength(2);
    expect(upstreamCalls.every((r) => r.headers.get("x-hands-dl-edge") === "1")).toBe(true);
  });

  it("answers Range from the cache so downloads can resume", async () => {
    const { cache, request, settle } = setup();
    await request();
    await settle();

    const resumed = await request({ headers: { range: "bytes=5-" } });
    expect(resumed.status).toBe(206);
    expect(resumed.headers.get("content-range")).toBe(`bytes 5-${BYTES.length - 1}/${BYTES.length}`);
    expect(await resumed.text()).toBe(BYTES.slice(5));
    expect(cache.lookups.at(-1)).toBe("bytes=5-");
  });

  it("passes the business Worker's answer through when it is not a cacheable hosted file", async () => {
    const latest = await setup().request({}, "https://hands.build/dl/raft-computer-cli/main/linux-x64");
    expect(latest.status).toBe(302);
    expect(latest.headers.get("location")).toBe("/dl/raft-computer-cli/releases/rel-1/linux-x64");

    const big = setup(EDGE_CACHE_MAX_BYTES + 1);
    const oversized = await big.request();
    expect(oversized.status).toBe(302);
    expect(oversized.headers.get("x-hands-r2-key")).toBeNull();
    expect(big.cache.entries.size).toBe(0);

    const head = setup();
    const headResponse = await head.request({ method: "HEAD" });
    expect(headResponse.status).toBe(302);
    expect(head.upstreamCalls[0]!.headers.get("x-hands-dl-edge")).toBeNull();

    const failing = setup();
    failing.cache.failPut = true;
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const fallback = await failing.request();
    await failing.settle();
    expect(fallback.status).toBe(302);
    expect(failing.cache.entries.size).toBe(0);
    const again = await failing.request();
    expect(again.status).toBe(302);
    expect(again.headers.get("location")).toBe("https://acct.r2.cloudflarestorage.com/signed");
  });
});

describe("business Worker side of /dl", () => {
  function fakeDb() {
    return {
      prepare(sql: string) {
        const first = async () => {
          if (sql.includes("FROM releases r")) return { id: "rel-1", build_id: "b-1" };
          if (sql.includes("artifact_mode AS mode")) return { mode: "hands_r2", has_assets: 1 };
          if (sql.includes("FROM build_assets")) {
            return { r2_key: KEY, file_hash: "a".repeat(64), size_bytes: 20, filetype: "binary", variant: null };
          }
          return null;
        };
        const statement = { bind: () => statement, first };
        return statement;
      },
    };
  }
  const call = (method: string, headers: Record<string, string>) =>
    handleExternalReleaseDl({
      env: {
        DB: fakeDb(),
        APK_BUCKET: { head: async (key: string) => ({ key }) },
        R2_ACCOUNT_ID: "acct",
        R2_BUCKET_NAME: "hands-artifacts",
        R2_S3_ACCESS_KEY_ID: "id",
        R2_S3_SECRET_ACCESS_KEY: "secret",
      },
      req: {
        method,
        url: URL_RELEASE,
        param: (name: string) => ({ slug: "raft-computer-cli", releaseId: "rel-1", file: "linux-x64" })[name] ?? "",
        query: () => undefined,
        header: (name: string) => headers[name.toLowerCase()],
      },
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
    } as any);

  it("names the object behind the redirect only when the edge Worker asks", async () => {
    const edge = await call("GET", { "x-hands-dl-edge": "1" });
    expect(edge.status).toBe(302);
    expect(edge.headers.get("x-hands-r2-key")).toBe(KEY);
    expect(edge.headers.get("x-hands-r2-size")).toBe("20");
    expect(edge.headers.get("x-hands-content-disposition")).toBe(DISPOSITION);

    const plain = await call("GET", {});
    expect(plain.status).toBe(302);
    expect(plain.headers.get("x-hands-r2-key")).toBeNull();
  });
});
