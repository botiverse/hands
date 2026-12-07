import { describe, expect, it } from "vitest";
import {
  PUBLIC_COPY_CACHE_CONTROL,
  PUBLIC_COPY_MAX_BYTES,
  copyToPublicDownloads,
  enqueueReleasePrewarm,
  handlePublicDownloadsQueue,
  prewarmPublicDownloads,
  publicKeyFor,
  sweepPublicDownloads,
} from "../src/lib/public_downloads";
import { handleExternalReleaseDl } from "../src/routes/external_dl";
import { generateSignedR2Url, handlePublicR2Download } from "../src/routes/public_v2";
import { Hono } from "hono";

const KEY = "apps/app-1/build-ingest/verified/b-1/a-1/g1/raft-computer-linux-x64";
const PUBLIC_KEY = `${KEY}.bin`;
const BYTES = "RAFT-COMPUTER-BINARY";
const SHA = "a".repeat(64);
const DISPOSITION = "attachment; filename*=UTF-8''raft-computer-linux-x64";
const ORIGIN = "https://cdn.hands.build";
const SCOPE = "raft-computer-cli/alpha";

type Stored = {
  body: string;
  uploaded: Date;
  httpMetadata?: R2HTTPMetadata | undefined;
  customMetadata?: Record<string, string> | undefined;
  sha256?: string | undefined;
};

/** In-memory R2 bucket with just what the code under test calls. */
class FakeBucket {
  objects = new Map<string, Stored>();
  failHead = false;
  puts: string[] = [];

  async head(key: string) {
    if (this.failHead) throw new Error(`head failed for ${key}`);
    const o = this.objects.get(key);
    return o ? { key, size: o.body.length, uploaded: o.uploaded, customMetadata: o.customMetadata ?? {} } : null;
  }

  async get(key: string) {
    const o = this.objects.get(key);
    if (!o) return null;
    return { key, size: o.body.length, body: new Response(o.body).body! };
  }

  async put(
    key: string,
    body: ReadableStream | string,
    options?: { httpMetadata?: R2HTTPMetadata; customMetadata?: Record<string, string>; sha256?: string },
  ) {
    this.puts.push(key);
    const text = typeof body === "string" ? body : await new Response(body).text();
    this.objects.set(key, {
      body: text,
      uploaded: new Date(),
      httpMetadata: options?.httpMetadata,
      customMetadata: options?.customMetadata,
      sha256: options?.sha256,
    });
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
    for (const key of Array.isArray(keys) ? keys : [keys]) this.objects.delete(key);
  }
}

function bucketWith(entries: Record<string, string | Partial<Stored>>) {
  const bucket = new FakeBucket();
  for (const [key, value] of Object.entries(entries)) {
    bucket.objects.set(key, typeof value === "string"
      ? { body: value, uploaded: new Date() }
      : { body: "", uploaded: new Date(), ...value });
  }
  return bucket;
}

describe("publicKeyFor", () => {
  it("keeps names Cloudflare caches and gives the rest .bin", () => {
    expect(publicKeyFor("a/b/raft-computer-linux-x64")).toBe("a/b/raft-computer-linux-x64.bin");
    expect(publicKeyFor("a/b/raft-computer-installer")).toBe("a/b/raft-computer-installer.bin");
    expect(publicKeyFor("a/b/linux-x64.gz")).toBe("a/b/linux-x64.gz");
    expect(publicKeyFor("a/b/Raft-Setup-1.0.0.EXE")).toBe("a/b/Raft-Setup-1.0.0.EXE");
    expect(publicKeyFor("a/b/app.bin")).toBe("a/b/app.bin");
    expect(publicKeyFor("a/v1.2/latest.yml")).toBe("a/v1.2/latest.yml.bin");
  });
});

describe("/dl with public copies", () => {
  function fakeDb(channel: string | null = "alpha") {
    return {
      prepare(sql: string) {
        const first = async () => {
          if (sql.includes("FROM releases r")) return { id: "rel-1", build_id: "b-1", channel_slug: channel };
          if (sql.includes("artifact_mode AS mode")) return { mode: "hands_r2", has_assets: 1 };
          if (sql.includes("FROM build_assets")) {
            return { r2_key: KEY, file_hash: SHA, size_bytes: BYTES.length, filetype: "binary", variant: null };
          }
          return null;
        };
        // servedReleasesForKey (lib/downloads.ts): the releases the file is served for.
        const all = async () => {
          if (!sql.includes("WHERE ba.r2_key = ?1")) throw new Error(`unexpected query: ${sql}`);
          return { results: channel === null ? [] : [{ app_slug: "raft-computer-cli", channel_slug: channel }] };
        };
        const statement = { bind: () => statement, first, all };
        return statement;
      },
    };
  }

  type CallEnv = { hands: FakeBucket; pub?: FakeBucket; origin?: string; scope?: string; channel?: string | null };

  function call(env: CallEnv, method = "GET", headers: Record<string, string> = {}) {
    const background: Promise<unknown>[] = [];
    const response = handleExternalReleaseDl({
      env: {
        DB: fakeDb(env.channel === undefined ? "alpha" : env.channel),
        APK_BUCKET: env.hands,
        ...(env.pub ? { PUBLIC_DOWNLOADS: env.pub } : {}),
        ...(env.origin ? { PUBLIC_DOWNLOADS_ORIGIN: env.origin } : {}),
        PUBLIC_DOWNLOADS_SCOPE: env.scope ?? SCOPE,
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

  const signed = /^https:\/\/acct\.r2\.cloudflarestorage\.com\//;

  it("redirects to the CDN copy once it exists, and copies it on the first request", async () => {
    const hands = bucketWith({ [KEY]: BYTES });
    const pub = new FakeBucket();

    const first = call({ hands, pub, origin: ORIGIN });
    const firstResponse = await first.response;
    expect(firstResponse.status).toBe(302);
    expect(firstResponse.headers.get("location")).toMatch(signed);
    expect(first.background).toHaveLength(1);
    await Promise.all(first.background);

    const copy = pub.objects.get(PUBLIC_KEY);
    expect(copy?.body).toBe(BYTES);
    expect(copy?.sha256).toBe(SHA);
    expect(copy?.customMetadata).toEqual({ sha256: SHA });
    expect(copy?.httpMetadata).toEqual({
      contentType: "application/octet-stream",
      contentDisposition: DISPOSITION,
      cacheControl: PUBLIC_COPY_CACHE_CONTROL,
    });
    // The copy marker in the Hands bucket is gone once the copy finished.
    expect([...hands.objects.keys()]).toEqual([KEY]);

    // The edge Worker's marker no longer matters: the CDN answers, so no object key leaks.
    const second = call({ hands, pub, origin: ORIGIN }, "GET", { "x-hands-dl-edge": "1" });
    const secondResponse = await second.response;
    expect(secondResponse.status).toBe(302);
    expect(secondResponse.headers.get("location")).toBe(`${ORIGIN}/${PUBLIC_KEY}`);
    expect(secondResponse.headers.get("cache-control")).toBe("no-store");
    expect(secondResponse.headers.get("x-hands-r2-key")).toBeNull();
    expect(second.background).toHaveLength(0);
  });

  it("keeps the signed redirect when off, out of scope, or without a channel, and never copies", async () => {
    const hands = bucketWith({ [KEY]: BYTES });
    const pub = bucketWith({ [PUBLIC_KEY]: { body: BYTES, customMetadata: { sha256: SHA } } });
    const cases: CallEnv[] = [
      { hands, pub },
      { hands, origin: ORIGIN },
      { hands, pub, origin: "http://cdn.hands.build" },
      { hands, pub, origin: ORIGIN, scope: "" },
      { hands, pub, origin: ORIGIN, scope: "raft-computer-cli/main" },
      { hands, pub, origin: ORIGIN, scope: "raft-computer-installer/alpha" },
      { hands, pub, origin: ORIGIN, channel: null },
    ];
    for (const env of cases) {
      const { response, background } = call(env);
      const r = await response;
      expect(r.status).toBe(302);
      expect(r.headers.get("location")).toMatch(signed);
      expect(background).toHaveLength(0);
    }
    const all = await call({ hands, pub, origin: ORIGIN, scope: "*" }).response;
    expect(all.headers.get("location")).toBe(`${ORIGIN}/${PUBLIC_KEY}`);
  });

  it("does not trust a copy with another size or hash, and falls back when the public bucket fails", async () => {
    const hands = bucketWith({ [KEY]: BYTES });
    for (const stored of [
      { body: "truncated", customMetadata: { sha256: SHA } },
      { body: BYTES, customMetadata: { sha256: "b".repeat(64) } },
      { body: BYTES },
    ]) {
      const pub = bucketWith({ [PUBLIC_KEY]: stored });
      const r = await call({ hands, pub, origin: ORIGIN }).response;
      expect(r.headers.get("location")).toMatch(signed);
    }

    const broken = bucketWith({ [PUBLIC_KEY]: { body: BYTES, customMetadata: { sha256: SHA } } });
    broken.failHead = true;
    const fallback = await call({ hands, pub: broken, origin: ORIGIN }).response;
    expect(fallback.status).toBe(302);
    expect(fallback.headers.get("location")).toMatch(signed);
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
    PUBLIC_DOWNLOADS_SCOPE: "*",
  });
  const asset = (size: number, sha256 = SHA) => ({
    key: KEY, size, sha256, contentType: "application/octet-stream", contentDisposition: DISPOSITION,
  });

  it("skips oversized files, objects of another size, and assets without a SHA-256", async () => {
    const hands = bucketWith({ [KEY]: BYTES });
    const pub = new FakeBucket();
    await copyToPublicDownloads(env(hands, pub), asset(PUBLIC_COPY_MAX_BYTES + 1));
    await copyToPublicDownloads(env(hands, pub), asset(BYTES.length + 1));
    await copyToPublicDownloads(env(hands, pub), asset(BYTES.length, "not-a-hash"));
    expect(pub.objects.size).toBe(0);
  });

  it("copies once while another copy holds the marker, and again once the marker is stale", async () => {
    const marker = `public-downloads/copying/${PUBLIC_KEY}`;
    const hands = bucketWith({ [KEY]: BYTES, [marker]: { body: "", uploaded: new Date(1_000_000) } });
    const pub = new FakeBucket();
    await copyToPublicDownloads(env(hands, pub), asset(BYTES.length), () => 1_000_000 + 60_000);
    expect(pub.puts).toEqual([]);
    expect(hands.objects.has(marker)).toBe(true);

    await copyToPublicDownloads(env(hands, pub), asset(BYTES.length), () => 1_000_000 + 3 * 60_000);
    expect(pub.puts).toEqual([PUBLIC_KEY]);
    expect(hands.objects.has(marker)).toBe(false);
  });
});

describe("sweepPublicDownloads", () => {
  type Row = { key: string; app_slug: string; channel_slug: string };
  /** D1 stand-in: answers the sweep's query with the served rows it was asked about. */
  function db(rows: Row[], broken = false) {
    const queries: string[] = [];
    return {
      queries,
      prepare(sql: string) {
        queries.push(sql);
        let args: unknown[] = [];
        const statement = {
          bind: (...a: unknown[]) => { args = a; return statement; },
          all: async () => {
            if (broken) return {};
            const asked = new Set(JSON.parse(String(args[0])) as string[]);
            return { results: rows.filter((row) => asked.has(row.key)) };
          },
        };
        return statement;
      },
    };
  }
  const sweepEnv = (d1: unknown, pub: FakeBucket, scope = "*") => ({
    DB: d1 as D1Database,
    APK_BUCKET: new FakeBucket() as unknown as R2Bucket,
    PUBLIC_DOWNLOADS: pub as unknown as R2Bucket,
    PUBLIC_DOWNLOADS_ORIGIN: ORIGIN,
    PUBLIC_DOWNLOADS_SCOPE: scope,
  });

  it("removes copies no served release references, page by page, mapping .bin back to the source key", async () => {
    const entries: Record<string, string> = {};
    const rows: Row[] = [];
    for (let i = 0; i < 1203; i++) {
      const source = `apps/a/k${String(i).padStart(4, "0")}${i % 2 ? ".gz" : ""}`;
      entries[publicKeyFor(source)] = "x";
      if (i % 3 === 0) rows.push({ key: source, app_slug: "app", channel_slug: "main" });
    }
    const pub = bucketWith(entries);
    const d1 = db(rows);

    const result = await sweepPublicDownloads(sweepEnv(d1, pub));

    expect(result).toEqual({ checked: 1203, removed: 1203 - rows.length });
    expect([...pub.objects.keys()].sort()).toEqual(rows.map((row) => publicKeyFor(row.key)).sort());
    expect(d1.queries).toHaveLength(3);
    // The sweep keeps exactly what /dl serves by id: the shared predicate, not a copy of it.
    expect(d1.queries[0]).toContain("r.status = 'active'");
    expect(d1.queries[0]).toContain("r.hidden = 0");
    expect(d1.queries[0]).toContain("b.release_type != 'qa'");
  });

  it("removes copies of releases outside the scope", async () => {
    const pub = bucketWith({ "k/alpha.gz": "x", "k/main.gz": "x" });
    const d1 = db([
      { key: "k/alpha.gz", app_slug: "raft-computer-cli", channel_slug: "alpha" },
      { key: "k/main.gz", app_slug: "raft-computer-cli", channel_slug: "main" },
    ]);
    const result = await sweepPublicDownloads(sweepEnv(d1, pub, SCOPE));
    expect(result).toEqual({ checked: 2, removed: 1 });
    expect([...pub.objects.keys()]).toEqual(["k/alpha.gz"]);
  });

  it("deletes nothing when D1 gives no results", async () => {
    const pub = bucketWith({ [PUBLIC_KEY]: BYTES });
    await expect(sweepPublicDownloads(sweepEnv(db([], true), pub))).rejects.toThrow(/no D1 results/);
    expect(pub.objects.size).toBe(1);
  });

  it("does nothing when the feature is off", async () => {
    const pub = bucketWith({ [PUBLIC_KEY]: BYTES });
    for (const env of [
      { ...sweepEnv(db([]), pub), PUBLIC_DOWNLOADS_ORIGIN: "" },
      sweepEnv(db([]), pub, ""),
    ]) {
      expect(await sweepPublicDownloads(env)).toEqual({ checked: 0, removed: 0 });
    }
    expect(pub.objects.size).toBe(1);
  });
});

describe("signed /public/r2 URLs with public copies", () => {
  const APK_KEY = "apps/app-1/builds/b-1/raft-android-1.2.3.apk";
  const APK = "APK-BYTES";

  type SignedEnv = {
    hands: FakeBucket;
    pub: FakeBucket;
    scope?: string;
    off?: string;
    served?: Array<{ app_slug: string; channel_slug: string }>;
    hash?: string | null;
  };

  function fakeDb(env: SignedEnv) {
    return {
      prepare(sql: string) {
        const statement = {
          bind: () => statement,
          first: async () => sql.includes("ba.filetype, ba.size_bytes")
            ? {
              filetype: "apk", size_bytes: APK.length, variant: null,
              file_hash: env.hash === undefined ? SHA : env.hash,
              version_name: "1.2.3", version_code: 123, app_slug: "raft-android",
            }
            : null,
          all: async () => {
            if (!sql.includes("r.status = 'active'")) throw new Error(`unexpected query: ${sql}`);
            return { results: env.served ?? [{ app_slug: "raft-android", channel_slug: "alpha" }] };
          },
        };
        return statement;
      },
    };
  }

  async function call(env: SignedEnv, method = "GET") {
    const workerEnv = {
      DB: fakeDb(env),
      APK_BUCKET: env.hands,
      PUBLIC_DOWNLOADS: env.pub,
      PUBLIC_DOWNLOADS_ORIGIN: ORIGIN,
      PUBLIC_DOWNLOADS_SCOPE: env.scope ?? "raft-android/alpha",
      ...(env.off ? { PUBLIC_DOWNLOADS_OFF: env.off } : {}),
      SIGNED_URL_SECRET: "test-secret",
      R2_ACCOUNT_ID: "acct",
      R2_BUCKET_NAME: "hands-artifacts",
      R2_S3_ACCESS_KEY_ID: "id",
      R2_S3_SECRET_ACCESS_KEY: "secret",
    } as any;
    const url = await generateSignedR2Url(workerEnv, APK_KEY, 600, "https://hands.build");
    const background: Promise<unknown>[] = [];
    const executionCtx = { waitUntil: (p: Promise<unknown>) => background.push(p), passThroughOnException: () => {}, props: {} } as any;
    const app = new Hono();
    app.get("/public/r2/:key", handlePublicR2Download as any);
    const response = await app.request(url, { method }, workerEnv, executionCtx);
    return { response, background };
  }

  const signed = /^https:\/\/acct\.r2\.cloudflarestorage\.com\//;

  it("copies on the first request and then redirects to the CDN copy", async () => {
    const hands = bucketWith({ [APK_KEY]: APK });
    const pub = new FakeBucket();

    const first = await call({ hands, pub, served: [{ app_slug: "raft-android", channel_slug: "alpha" }] });
    expect(first.response.status).toBe(302);
    expect(first.response.headers.get("location")).toMatch(signed);
    expect(first.background).toHaveLength(1);
    await Promise.all(first.background);
    const copy = pub.objects.get(APK_KEY);
    expect(copy?.body).toBe(APK);
    expect(copy?.sha256).toBe(SHA);
    expect(copy?.httpMetadata?.contentType).toBe("application/vnd.android.package-archive");

    const second = await call({ hands, pub });
    expect(second.response.status).toBe(302);
    expect(second.response.headers.get("location")).toBe(`${ORIGIN}/${APK_KEY}`);
    expect(second.background).toHaveLength(0);
  });

  it("keeps the signed redirect for drafts, hidden releases, other scopes and missing hashes", async () => {
    const hands = bucketWith({ [APK_KEY]: APK });
    const pub = bucketWith({ [APK_KEY]: { body: APK, customMetadata: { sha256: SHA } } });
    const cases: SignedEnv[] = [
      { hands, pub, served: [] },
      { hands, pub, served: [{ app_slug: "raft-android", channel_slug: "main" }] },
      { hands, pub, off: "signed-url" },
      { hands, pub, off: "dl, signed-url" },
      { hands, pub, scope: "raft-deck-android/alpha" },
      { hands, pub, hash: null },
    ];
    for (const env of cases) {
      const { response, background } = await call(env);
      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toMatch(signed);
      expect(background).toHaveLength(0);
    }
    const all = await call({ hands, pub, scope: "*", off: "electron,velopack", served: [{ app_slug: "raft-android", channel_slug: "main" }] });
    expect(all.response.headers.get("location")).toBe(`${ORIGIN}/${APK_KEY}`);
  });
});

describe("prewarmPublicDownloads", () => {
  type Row = { key: string; sha256: string | null; size: number; filetype: string; app_slug: string; channel_slug: string };

  function env(hands: FakeBucket, pub: FakeBucket, rows: Row[], scope = "*") {
    const queries: unknown[][] = [];
    return {
      queries,
      env: {
        APK_BUCKET: hands as unknown as R2Bucket,
        PUBLIC_DOWNLOADS: pub as unknown as R2Bucket,
        PUBLIC_DOWNLOADS_ORIGIN: ORIGIN,
        PUBLIC_DOWNLOADS_SCOPE: scope,
        DB: {
          prepare(sql: string) {
            const statement = {
              bind: (...args: unknown[]) => {
                expect(sql).toContain("r.status = 'active'");
                queries.push([sql, ...args]);
                return statement;
              },
              all: async () => ({ results: rows }),
            };
            return statement;
          },
        } as unknown as D1Database,
      },
    };
  }

  const row = (key: string, extra: Partial<Row> = {}): Row => ({
    key, sha256: SHA, size: BYTES.length, filetype: "binary", app_slug: "raft-computer-cli", channel_slug: "main", ...extra,
  });

  it("copies files of recent in-scope releases that have no copy, once", async () => {
    const other = "apps/app-1/b-2/raft-android.apk";
    const hands = bucketWith({ [KEY]: BYTES, [other]: BYTES });
    const pub = new FakeBucket();
    const { env: e, queries } = env(hands, pub, [row(KEY), row(KEY, { channel_slug: "alpha" }), row(other, { filetype: "apk" })]);

    const first = await prewarmPublicDownloads(e, { now: () => 10_000_000_000 });
    expect(first).toEqual({ checked: 2, copied: 2, failed: 0, bytes: 2 * BYTES.length });
    expect(queries[0]?.[0]).toContain("COALESCE(r.activated_at, r.created_at) >= ?1");
    expect(queries[0]?.[1]).toBe(10_000_000_000 - 3 * 24 * 60 * 60 * 1000);
    expect(pub.objects.get(PUBLIC_KEY)?.httpMetadata).toEqual({
      contentType: "application/octet-stream", contentDisposition: DISPOSITION, cacheControl: PUBLIC_COPY_CACHE_CONTROL,
    });
    expect(pub.objects.get(other)?.httpMetadata?.contentType).toBe("application/vnd.android.package-archive");

    pub.puts = [];
    const second = await prewarmPublicDownloads(e);
    expect(second.copied).toBe(0);
    expect(pub.puts).toEqual([]);
  });

  it("skips releases out of scope, files without a SHA-256, and stops at the byte budget", async () => {
    const hands = bucketWith({ [KEY]: BYTES });
    const pub = new FakeBucket();
    const scoped = env(hands, pub, [row(KEY)], "raft-computer-cli/alpha");
    expect(await prewarmPublicDownloads(scoped.env)).toEqual({ checked: 0, copied: 0, failed: 0, bytes: 0 });
    const noHash = env(hands, pub, [row(KEY, { sha256: null })]);
    expect(await prewarmPublicDownloads(noHash.env)).toEqual({ checked: 0, copied: 0, failed: 0, bytes: 0 });
    const huge = env(hands, pub, [row(KEY, { size: 3 * 1024 * 1024 * 1024 })]);
    expect(await prewarmPublicDownloads(huge.env)).toEqual({ checked: 0, copied: 0, failed: 0, bytes: 0 });
    expect(pub.objects.size).toBe(0);

    const off = env(hands, pub, [row(KEY)], "");
    expect(await prewarmPublicDownloads(off.env)).toEqual({ checked: 0, copied: 0, failed: 0, bytes: 0 });
    expect(off.queries).toHaveLength(0);
  });
});

describe("release prewarm queue", () => {
  const ROW = {
    key: KEY, sha256: SHA, size: BYTES.length, filetype: "binary", app_slug: "raft-computer-cli", channel_slug: "main",
  };

  function workerEnv(hands: FakeBucket, pub: FakeBucket, sent: unknown[] = [], queries: unknown[][] = []) {
    return {
      APK_BUCKET: hands as unknown as R2Bucket,
      PUBLIC_DOWNLOADS: pub as unknown as R2Bucket,
      PUBLIC_DOWNLOADS_ORIGIN: ORIGIN,
      PUBLIC_DOWNLOADS_SCOPE: "*",
      PUBLIC_DOWNLOADS_QUEUE: { send: async (body: unknown) => { sent.push(body); } } as any,
      DB: {
        prepare(sql: string) {
          const statement = {
            bind: (...args: unknown[]) => { queries.push([sql, ...args]); return statement; },
            all: async () => ({ results: [ROW] }),
          };
          return statement;
        },
      } as unknown as D1Database,
    };
  }

  function message(body: unknown) {
    const m = { body, acked: 0, retried: 0, ack() { m.acked += 1; }, retry() { m.retried += 1; } };
    return m;
  }

  it("enqueues a live release and copies all its files from the queue, whatever their age", async () => {
    const sent: unknown[] = [];
    const queries: unknown[][] = [];
    const hands = bucketWith({ [KEY]: BYTES });
    const pub = new FakeBucket();
    const env = workerEnv(hands, pub, sent, queries);

    await enqueueReleasePrewarm(env, "rel-9");
    expect(sent).toEqual([{ kind: "prewarm-release", release_id: "rel-9" }]);

    const m = message(sent[0]);
    await handlePublicDownloadsQueue({ messages: [m] } as any, env);
    expect(m.acked).toBe(1);
    expect(m.retried).toBe(0);
    expect(queries[0]?.[0]).toContain("r.id = ?1");
    expect(queries[0]?.[1]).toBe("rel-9");
    expect(pub.objects.get(PUBLIC_KEY)?.body).toBe(BYTES);
  });

  it("retries a release whose files did not copy, acks malformed messages, and enqueues nothing when off", async () => {
    const pub = new FakeBucket();
    const missing = message({ kind: "prewarm-release", release_id: "rel-9" });
    await handlePublicDownloadsQueue({ messages: [missing] } as any, workerEnv(new FakeBucket(), pub));
    expect(missing.retried).toBe(1);
    expect(missing.acked).toBe(0);

    const bad = message({ kind: "other" });
    await handlePublicDownloadsQueue({ messages: [bad] } as any, workerEnv(new FakeBucket(), pub));
    expect(bad.acked).toBe(1);

    const sent: unknown[] = [];
    await enqueueReleasePrewarm({ ...workerEnv(new FakeBucket(), pub, sent), PUBLIC_DOWNLOADS_SCOPE: "" }, "rel-9");
    expect(sent).toEqual([]);
  });
});
