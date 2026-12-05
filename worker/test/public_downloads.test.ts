import { describe, expect, it } from "vitest";
import {
  PUBLIC_COPY_CACHE_CONTROL,
  PUBLIC_COPY_MAX_BYTES,
  copyToPublicDownloads,
  sweepPublicDownloads,
} from "../src/lib/public_downloads";
import { handleExternalReleaseDl } from "../src/routes/external_dl";

const KEY = "apps/app-1/build-ingest/verified/b-1/a-1/g1/raft-computer-linux-x64";
const BYTES = "RAFT-COMPUTER-BINARY";
const DISPOSITION = "attachment; filename*=UTF-8''raft-computer-linux-x64";
const ORIGIN = "https://cdn.hands.build";

type Stored = { body: string; httpMetadata?: R2HTTPMetadata | undefined };

/** In-memory R2 bucket with just what the code under test calls. */
class FakeBucket {
  objects = new Map<string, Stored>();
  failHead = false;
  deleted: string[][] = [];

  async head(key: string) {
    if (this.failHead) throw new Error("head failed");
    const o = this.objects.get(key);
    return o ? { key, size: o.body.length } : null;
  }

  async get(key: string) {
    const o = this.objects.get(key);
    if (!o) return null;
    return { key, size: o.body.length, body: new Response(o.body).body! };
  }

  async put(key: string, body: ReadableStream | string, options?: { httpMetadata?: R2HTTPMetadata }) {
    const text = typeof body === "string" ? body : await new Response(body).text();
    this.objects.set(key, { body: text, httpMetadata: options?.httpMetadata });
  }

  async list(options: { limit?: number; cursor?: string }) {
    const keys = [...this.objects.keys()].sort();
    const start = options.cursor ? Number(options.cursor) : 0;
    const limit = options.limit ?? 1000;
    const page = keys.slice(start, start + limit);
    const truncated = start + limit < keys.length;
    return { objects: page.map((key) => ({ key })), truncated, cursor: truncated ? String(start + limit) : undefined };
  }

  async delete(keys: string | string[]) {
    const list = Array.isArray(keys) ? keys : [keys];
    this.deleted.push(list);
    for (const key of list) this.objects.delete(key);
  }
}

function bucketWith(entries: Record<string, string>) {
  const bucket = new FakeBucket();
  for (const [key, body] of Object.entries(entries)) bucket.objects.set(key, { body });
  return bucket;
}

describe("/dl with public copies", () => {
  function fakeDb() {
    return {
      prepare(sql: string) {
        const first = async () => {
          if (sql.includes("FROM releases r")) return { id: "rel-1", build_id: "b-1" };
          if (sql.includes("artifact_mode AS mode")) return { mode: "hands_r2", has_assets: 1 };
          if (sql.includes("FROM build_assets")) {
            return { r2_key: KEY, file_hash: "a".repeat(64), size_bytes: BYTES.length, filetype: "binary", variant: null };
          }
          return null;
        };
        const statement = { bind: () => statement, first };
        return statement;
      },
    };
  }

  function call(
    env: { hands: FakeBucket; pub?: FakeBucket; origin?: string },
    method = "GET",
    headers: Record<string, string> = {},
  ) {
    const background: Promise<unknown>[] = [];
    const response = handleExternalReleaseDl({
      env: {
        DB: fakeDb(),
        APK_BUCKET: env.hands,
        ...(env.pub ? { PUBLIC_DOWNLOADS: env.pub } : {}),
        ...(env.origin ? { PUBLIC_DOWNLOADS_ORIGIN: env.origin } : {}),
        R2_ACCOUNT_ID: "acct",
        R2_BUCKET_NAME: "hands-artifacts",
        R2_S3_ACCESS_KEY_ID: "id",
        R2_S3_SECRET_ACCESS_KEY: "secret",
      },
      executionCtx: { waitUntil: (p: Promise<unknown>) => background.push(p) },
      req: {
        method,
        url: "https://hands.build/dl/raft-computer-cli/releases/rel-1/linux-x64",
        param: (name: string) => ({ slug: "raft-computer-cli", releaseId: "rel-1", file: "linux-x64" })[name] ?? "",
        query: () => undefined,
        header: (name: string) => headers[name.toLowerCase()],
      },
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
    } as any);
    return { response, background };
  }

  it("redirects to the CDN copy once it exists, and copies it on the first request", async () => {
    const hands = bucketWith({ [KEY]: BYTES });
    const pub = new FakeBucket();

    const first = call({ hands, pub, origin: ORIGIN });
    const firstResponse = await first.response;
    expect(firstResponse.status).toBe(302);
    expect(firstResponse.headers.get("location")).toMatch(/^https:\/\/acct\.r2\.cloudflarestorage\.com\//);
    expect(first.background).toHaveLength(1);
    await Promise.all(first.background);

    const copy = pub.objects.get(KEY);
    expect(copy?.body).toBe(BYTES);
    expect(copy?.httpMetadata).toEqual({
      contentType: "application/octet-stream",
      contentDisposition: DISPOSITION,
      cacheControl: PUBLIC_COPY_CACHE_CONTROL,
    });

    // The edge Worker's marker no longer matters: the CDN answers, so no object key leaks.
    const second = call({ hands, pub, origin: ORIGIN }, "GET", { "x-hands-dl-edge": "1" });
    const secondResponse = await second.response;
    expect(secondResponse.status).toBe(302);
    expect(secondResponse.headers.get("location")).toBe(`${ORIGIN}/${KEY}`);
    expect(secondResponse.headers.get("cache-control")).toBe("no-store");
    expect(secondResponse.headers.get("x-hands-r2-key")).toBeNull();
    expect(second.background).toHaveLength(0);
  });

  it("keeps the signed redirect when the feature is off, and never copies", async () => {
    const hands = bucketWith({ [KEY]: BYTES });
    const pub = bucketWith({ [KEY]: BYTES });
    for (const env of [{ hands, pub }, { hands, origin: ORIGIN }, { hands, pub, origin: "http://cdn.hands.build" }]) {
      const { response, background } = call(env);
      const r = await response;
      expect(r.status).toBe(302);
      expect(r.headers.get("location")).toMatch(/^https:\/\/acct\.r2\.cloudflarestorage\.com\//);
      expect(background).toHaveLength(0);
    }
  });

  it("does not trust a public copy whose size differs, and falls back when the public bucket fails", async () => {
    const hands = bucketWith({ [KEY]: BYTES });
    const pub = bucketWith({ [KEY]: "truncated" });
    const partial = await call({ hands, pub, origin: ORIGIN }).response;
    expect(partial.headers.get("location")).toMatch(/^https:\/\/acct\.r2\.cloudflarestorage\.com\//);

    const broken = bucketWith({ [KEY]: BYTES });
    broken.failHead = true;
    const fallback = await call({ hands, pub: broken, origin: ORIGIN }).response;
    expect(fallback.status).toBe(302);
    expect(fallback.headers.get("location")).toMatch(/^https:\/\/acct\.r2\.cloudflarestorage\.com\//);
  });

  it("does not start a copy for HEAD", async () => {
    const hands = bucketWith({ [KEY]: BYTES });
    const pub = new FakeBucket();
    const { response, background } = call({ hands, pub, origin: ORIGIN }, "HEAD");
    expect((await response).status).toBe(302);
    expect(background).toHaveLength(0);
  });
});

describe("copyToPublicDownloads", () => {
  const env = (hands: FakeBucket, pub: FakeBucket) => ({
    APK_BUCKET: hands as unknown as R2Bucket,
    PUBLIC_DOWNLOADS: pub as unknown as R2Bucket,
    PUBLIC_DOWNLOADS_ORIGIN: ORIGIN,
  });
  const asset = (size: number) => ({ key: KEY, size, contentType: "application/octet-stream", contentDisposition: DISPOSITION });

  it("skips files above the CDN's cache limit and objects whose size is not the asset's", async () => {
    const hands = bucketWith({ [KEY]: BYTES });
    const pub = new FakeBucket();
    await copyToPublicDownloads(env(hands, pub), asset(PUBLIC_COPY_MAX_BYTES + 1));
    await copyToPublicDownloads(env(hands, pub), asset(BYTES.length + 1));
    expect(pub.objects.size).toBe(0);
  });
});

describe("sweepPublicDownloads", () => {
  /** D1 stand-in: answers the sweep's query with the keys in `served` that it was asked about. */
  function db(served: Set<string>) {
    const queries: string[] = [];
    return {
      queries,
      prepare(sql: string) {
        queries.push(sql);
        let args: unknown[] = [];
        const statement = {
          bind: (...a: unknown[]) => { args = a; return statement; },
          all: async () => {
            const asked = JSON.parse(String(args[0])) as string[];
            return { results: asked.filter((key) => served.has(key)).map((key) => ({ key })) };
          },
        };
        return statement;
      },
    };
  }

  it("removes copies no served release references, page by page", async () => {
    const entries: Record<string, string> = {};
    for (let i = 0; i < 1203; i++) entries[`apps/a/k${String(i).padStart(4, "0")}`] = "x";
    const pub = bucketWith(entries);
    const served = new Set(Object.keys(entries).filter((_, i) => i % 3 === 0));
    const d1 = db(served);

    const result = await sweepPublicDownloads({
      DB: d1 as unknown as D1Database,
      APK_BUCKET: new FakeBucket() as unknown as R2Bucket,
      PUBLIC_DOWNLOADS: pub as unknown as R2Bucket,
      PUBLIC_DOWNLOADS_ORIGIN: ORIGIN,
    });

    expect(result).toEqual({ checked: 1203, removed: 1203 - served.size });
    expect([...pub.objects.keys()].sort()).toEqual([...served].sort());
    expect(d1.queries).toHaveLength(3);
    // The sweep keeps exactly what /dl serves by id: the shared predicate, not a copy of it.
    expect(d1.queries[0]).toContain("r.status = 'active'");
    expect(d1.queries[0]).toContain("r.hidden = 0");
    expect(d1.queries[0]).toContain("b.release_type != 'qa'");
  });

  it("does nothing when the feature is off", async () => {
    const pub = bucketWith({ [KEY]: BYTES });
    const result = await sweepPublicDownloads({
      DB: db(new Set()) as unknown as D1Database,
      APK_BUCKET: new FakeBucket() as unknown as R2Bucket,
      PUBLIC_DOWNLOADS: pub as unknown as R2Bucket,
    });
    expect(result).toEqual({ checked: 0, removed: 0 });
    expect(pub.objects.size).toBe(1);
  });
});
