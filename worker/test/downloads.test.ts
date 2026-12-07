import { describe, expect, it } from "vitest";
import { downloadLocation, surfaceOff, type DownloadAudience, type DownloadSurface } from "../src/lib/downloads";
import { PUBLIC_COPY_KINDS } from "../src/lib/public_downloads";

const KEY = "apps/app-1/builds/b-1/Raft-Setup-1.4.0.exe";
const BYTES = "RAFT-DESKTOP-INSTALLER";
const SHA = "c".repeat(64);
const ORIGIN = "https://cdn.hands.build";
const CDN_URL = `${ORIGIN}/${KEY}`;
const signed = /^https:\/\/acct\.r2\.cloudflarestorage\.com\//;

/** In-memory R2 bucket with what the resolver and the copy call. */
class FakeBucket {
  objects = new Map<string, { body: string; customMetadata?: Record<string, string>; httpMetadata?: unknown }>();
  async head(key: string) {
    const o = this.objects.get(key);
    return o ? { key, size: o.body.length, customMetadata: o.customMetadata ?? {} } : null;
  }
  async get(key: string) {
    const o = this.objects.get(key);
    return o ? { key, size: o.body.length, body: new Response(o.body).body! } : null;
  }
  async put(key: string, body: ReadableStream | string, options?: { customMetadata?: Record<string, string>; httpMetadata?: unknown }) {
    const text = typeof body === "string" ? body : await new Response(body).text();
    this.objects.set(key, {
      body: text,
      ...(options?.customMetadata ? { customMetadata: options.customMetadata } : {}),
      ...(options?.httpMetadata ? { httpMetadata: options.httpMetadata } : {}),
    });
  }
  async delete(keys: string | string[]) {
    for (const key of Array.isArray(keys) ? keys : [keys]) this.objects.delete(key);
  }
}

type Served = { app_slug: string; channel_slug: string; kind: string };

/** D1 answering servedReleasesForKey the way SQLite would: only rows of the bound kinds. */
function fakeDb(served: Served[], fail = false) {
  return {
    prepare(sql: string) {
      let bound: unknown[] = [];
      const statement = {
        bind: (...args: unknown[]) => {
          bound = args;
          return statement;
        },
        all: async () => {
          if (fail) throw new Error("D1 unavailable");
          if (!sql.includes("WHERE ba.r2_key = ?1") || !sql.includes("ba.artifact_kind IN")) {
            throw new Error(`unexpected query: ${sql}`);
          }
          const kinds = JSON.parse(String(bound[1])) as string[];
          return { results: bound[0] === KEY ? served.filter((row) => kinds.includes(row.kind)) : [] };
        },
      };
      return statement;
    },
  };
}

type Setup = {
  served?: Served[];
  copied?: boolean;
  scope?: string;
  off?: string;
  dbFails?: boolean;
  sha256?: string | null;
  size?: number;
};

const DESKTOP_MAIN: Served = { app_slug: "raft-desktop", channel_slug: "main", kind: "installable" };

async function resolve(who: DownloadAudience, setup: Setup = {}, method: "GET" | "HEAD" = "GET") {
  const hands = new FakeBucket();
  hands.objects.set(KEY, { body: BYTES });
  const pub = new FakeBucket();
  if (setup.copied) pub.objects.set(KEY, { body: BYTES, customMetadata: { sha256: SHA } });
  const background: Promise<unknown>[] = [];
  const env = {
    DB: fakeDb(setup.served ?? [DESKTOP_MAIN], setup.dbFails),
    APK_BUCKET: hands,
    PUBLIC_DOWNLOADS: pub,
    PUBLIC_DOWNLOADS_ORIGIN: ORIGIN,
    PUBLIC_DOWNLOADS_SCOPE: setup.scope ?? "*",
    ...(setup.off ? { PUBLIC_DOWNLOADS_OFF: setup.off } : {}),
    R2_ACCOUNT_ID: "acct",
    R2_BUCKET_NAME: "hands-artifacts",
    R2_S3_ACCESS_KEY_ID: "id",
    R2_S3_SECRET_ACCESS_KEY: "secret",
  } as unknown as Env;
  const location = await downloadLocation(
    { env, method, waitUntil: (work) => background.push(work) },
    {
      key: KEY,
      filetype: "exe",
      contentDisposition: "attachment; filename=\"Raft-Setup-1.4.0.exe\"",
      size: setup.size ?? BYTES.length,
      sha256: setup.sha256 === undefined ? SHA : setup.sha256,
    },
    who,
  );
  return { location, background, pub };
}

const electron = (releases?: { appSlug: string; channelSlug: string }[]): DownloadAudience => ({
  audience: "release",
  surface: "electron",
  ...(releases ? { releases } : {}),
});

describe("downloadLocation", () => {
  it("sends a public release file to its CDN copy, and copies it on the first GET", async () => {
    const first = await resolve(electron([{ appSlug: "raft-desktop", channelSlug: "main" }]));
    expect(first.location?.via).toBe("signed");
    expect(first.location?.url).toMatch(signed);
    expect(first.background).toHaveLength(1);
    await Promise.all(first.background);
    expect(first.pub.objects.get(KEY)?.customMetadata).toEqual({ sha256: SHA });
    // Stored under the file's own name and type, not the route's (here a quoted ASCII name).
    expect(first.pub.objects.get(KEY)?.httpMetadata).toMatchObject({
      contentType: "application/octet-stream",
      contentDisposition: "attachment; filename*=UTF-8''Raft-Setup-1.4.0.exe",
    });

    const second = await resolve(electron([{ appSlug: "raft-desktop", channelSlug: "main" }]), { copied: true });
    expect(second.location).toEqual({ url: CDN_URL, via: "cdn" });
    expect(second.background).toHaveLength(0);
  });

  it("looks the releases up by key when the route does not pass them", async () => {
    const { location } = await resolve(electron(), { copied: true });
    expect(location).toEqual({ url: CDN_URL, via: "cdn" });
  });

  it("does not start a copy on HEAD", async () => {
    const { location, background } = await resolve(electron(), {}, "HEAD");
    expect(location?.via).toBe("signed");
    expect(background).toHaveLength(0);
  });

  it("never sends a private file to the CDN, even when a copy exists", async () => {
    const { location, background } = await resolve({ audience: "private" }, { copied: true });
    expect(location?.via).toBe("signed");
    expect(background).toHaveLength(0);
  });

  it("keeps the signed URL for files that are not a public kind, whatever the route says", async () => {
    for (const kind of ["native-symbols", "dsym", "proguard-mapping", "diagnostic", "electron-metadata", "metadata-file"]) {
      expect(PUBLIC_COPY_KINDS as readonly string[]).not.toContain(kind);
      const { location, background } = await resolve(electron(), {
        copied: true,
        served: [{ app_slug: "raft-desktop", channel_slug: "main", kind }],
      });
      expect(location?.via, kind).toBe("signed");
      expect(background).toHaveLength(0);
    }
  });

  it("keeps the signed URL out of scope, for unserved releases, without a hash, when too large or on errors", async () => {
    const cases: Array<[string, DownloadAudience, Setup]> = [
      ["no served release (draft, hidden, QA)", electron(), { copied: true, served: [] }],
      ["release out of scope", electron(), { copied: true, scope: "raft-desktop/canary" }],
      ["route's release not the served one", electron([{ appSlug: "raft-desktop", channelSlug: "canary" }]), { copied: true }],
      ["no declared hash", electron(), { copied: true, sha256: null }],
      ["above the CDN size limit", electron(), { copied: true, size: 600 * 1024 * 1024 }],
      ["D1 lookup fails", electron(), { copied: true, dbFails: true }],
    ];
    for (const [name, who, setup] of cases) {
      const { location, background } = await resolve(who, setup);
      expect(location?.via, name).toBe("signed");
      expect(background, name).toHaveLength(0);
    }
  });

  it("switches one route off with PUBLIC_DOWNLOADS_OFF and leaves the others on", async () => {
    const surface = (name: DownloadSurface): DownloadAudience => ({ audience: "release", surface: name });
    const off = await resolve(surface("electron"), { copied: true, off: "velopack, electron" });
    expect(off.location?.via).toBe("signed");
    expect(off.background).toHaveLength(0);
    const on = await resolve(surface("dl"), { copied: true, off: "velopack, electron" });
    expect(on.location).toEqual({ url: CDN_URL, via: "cdn" });
  });

  it("parses PUBLIC_DOWNLOADS_OFF entries exactly", () => {
    expect(surfaceOff({ PUBLIC_DOWNLOADS_OFF: "dl, electron" } as Env, "electron")).toBe(true);
    expect(surfaceOff({ PUBLIC_DOWNLOADS_OFF: "electronic" } as Env, "electron")).toBe(false);
    expect(surfaceOff({} as Env, "dl")).toBe(false);
  });
});
