import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { buildVelopackFeed, handleVelopackAsset } from "../src/routes/velopack";

const migrations = fileURLToPath(new URL("../../migrations/sql/", import.meta.url));
const APP = "app-velopack";

function d1(db: Database.Database): D1Database {
  const prepare = (sql: string) => {
    const indices: number[] = [];
    const statement = db.prepare(sql.replace(/\?(\d+)/g, (_m, i) => { indices.push(Number(i)); return "?"; }));
    const bind = (...args: unknown[]) => {
      const values = (indices.length ? indices.map((i) => args[i - 1]) : args).map((v) => v === undefined ? null : v);
      const execute = () => statement.reader
        ? { success: true, results: statement.all(...values), meta: { changes: 0 } }
        : { success: true, results: [], meta: { changes: statement.run(...values).changes } };
      return { run: async () => execute(), all: async () => execute(), first: async () => statement.get(...values) ?? null };
    };
    return { bind, run: () => bind().run(), all: () => bind().all(), first: () => bind().first() };
  };
  return { prepare } as unknown as D1Database;
}

type Pkg = { file: string; channel: string; type: "Full" | "Delta" | "Portable"; sha256: string; size: number };

function harness() {
  const sqlite = new Database(":memory:");
  for (const name of readdirSync(migrations).sort()) if (name.endsWith(".sql")) sqlite.exec(readFileSync(`${migrations}${name}`, "utf8"));
  sqlite.prepare("INSERT INTO apps (id, slug, name, platform, created_at) VALUES (?, 'demo', 'Demo', 'desktop', 1)").run(APP);
  sqlite.prepare("INSERT INTO channels (id, app_id, slug, name, created_at) VALUES ('ch-main', ?, 'main', 'Main', 1)").run(APP);
  sqlite.prepare("INSERT INTO channels (id, app_id, slug, name, created_at) VALUES ('ch-preview', ?, 'preview', 'Preview', 1)").run(APP);
  const objects = new Map<string, Uint8Array>();
  let n = 0;
  const release = (version: string, code: number, status: string, pkgs: Pkg[], opts: { channel?: string; productType?: string } = {}) => {
    n += 1;
    const build = `build-${n}`;
    sqlite.prepare(
      "INSERT INTO builds (id, app_id, product_type, version_name, version_code, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'succeeded', ?, ?)",
    ).run(build, APP, opts.productType ?? "velopack", version, code, n, n);
    sqlite.prepare(
      "INSERT INTO releases (id, app_id, build_id, channel_id, product_type, release_type, status, created_by, created_at, updated_at, activated_at) VALUES (?, ?, ?, ?, ?, 'stable', ?, 'test', ?, ?, ?)",
    ).run(`release-${n}`, APP, build, opts.channel ?? "ch-main", opts.productType ?? "velopack", status, n, n, n);
    for (const p of pkgs) {
      const key = `apps/${APP}/${build}/${p.file}`;
      objects.set(key, new TextEncoder().encode(`bytes of ${p.file}`));
      const isPackage = p.type !== "Portable";
      const metadata = {
        filename: p.file,
        velopack_channel: p.channel,
        velopack_type: p.type,
        ...(isPackage ? { asset: { PackageId: "Demo", Version: version, Type: p.type, FileName: p.file, SHA1: `SHA1-${p.file}`, NotesMarkdown: `# ${version}`, NotesHtml: `<h1>${version}</h1>` } } : {}),
      };
      sqlite.prepare(
        "INSERT INTO build_assets (id, build_id, artifact_kind, platform, arch, variant, filetype, r2_key, file_hash, size_bytes, metadata_json, created_at) VALUES (?, ?, ?, 'linux', NULL, ?, ?, ?, ?, ?, ?, ?)",
      ).run(`${build}-${p.file}`, build, isPackage ? "velopack-package" : "installable", `${p.channel}/${p.type.toLowerCase()}`,
        isPackage ? "nupkg" : "appimage", key, p.sha256, p.size, JSON.stringify(metadata), n);
    }
  };
  const app = new Hono<{ Bindings: Env }>();
  app.get("/velopack/:slug/:channel/:file", handleVelopackAsset);
  const env = {
    DB: d1(sqlite),
    APK_BUCKET: {
      get: async (key: string) => {
        const body = objects.get(key);
        return body ? { body, httpEtag: `"${key}"`, writeHttpMetadata: () => undefined } : null;
      },
    },
  } as unknown as Env;
  const get = (path: string) => app.request(path, {}, env);
  return { release, get, sqlite };
}

const pkg = (version: string, channel: string, type: Pkg["type"]): Pkg => ({
  file: type === "Portable" ? `Demo-${channel}.AppImage` : `Demo-${version}-${channel}-${type.toLowerCase()}.nupkg`,
  channel,
  type,
  sha256: `${version}-${channel}-${type}`.padEnd(64, "a").replace(/[^0-9a-f]/g, "b"),
  size: 100 + version.length,
});

describe("Velopack feed", () => {
  it("lists the active release's full package and the deltas of it and its predecessors", async () => {
    const h = harness();
    h.release("1.0.0", 100, "superseded", [pkg("1.0.0", "linux", "Full"), pkg("1.0.0", "linux", "Portable")]);
    h.release("1.0.1", 101, "superseded", [pkg("1.0.1", "linux", "Full"), pkg("1.0.1", "linux", "Delta")]);
    h.release("1.0.2", 102, "active", [pkg("1.0.2", "linux", "Full"), pkg("1.0.2", "linux", "Delta"), pkg("1.0.2", "osx", "Full"), pkg("1.0.2", "osx", "Delta")]);

    const res = await h.get("/velopack/demo/main/releases.linux.json?localVersion=1.0.0&id=Demo&stagingId=x");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=60, must-revalidate");
    const feed = await res.json() as { Assets: Array<Record<string, unknown>> };
    expect(feed.Assets.map((a) => `${a.Version} ${a.Type}`)).toEqual(["1.0.2 Full", "1.0.2 Delta", "1.0.1 Delta"]);
    const full = feed.Assets[0]!;
    // Size and SHA256 are what Hands measured; SHA1 and notes are from the package.
    expect(full).toEqual({
      PackageId: "Demo", Version: "1.0.2", Type: "Full", FileName: "Demo-1.0.2-linux-full.nupkg",
      SHA1: "SHA1-Demo-1.0.2-linux-full.nupkg", SHA256: pkg("1.0.2", "linux", "Full").sha256.toUpperCase(),
      Size: pkg("1.0.2", "linux", "Full").size, NotesMarkdown: "# 1.0.2", NotesHtml: "<h1>1.0.2</h1>",
    });

    const osx = await (await h.get("/velopack/demo/main/releases.osx.json")).json() as { Assets: Array<Record<string, unknown>> };
    expect(osx.Assets.map((a) => a.FileName)).toEqual(["Demo-1.0.2-osx-full.nupkg", "Demo-1.0.2-osx-delta.nupkg"]);
  });

  it("is empty without an active release, for a channel the release lacks, and for another Hands channel", async () => {
    const h = harness();
    h.release("1.0.0", 100, "draft", [pkg("1.0.0", "linux", "Full")]);
    expect(await (await h.get("/velopack/demo/main/releases.linux.json")).json()).toEqual({ Assets: [] });
    h.release("1.0.1", 101, "active", [pkg("1.0.1", "linux", "Full")]);
    expect(await (await h.get("/velopack/demo/main/releases.win.json")).json()).toEqual({ Assets: [] });
    expect(await (await h.get("/velopack/demo/preview/releases.linux.json")).json()).toEqual({ Assets: [] });
    expect(await (await h.get("/velopack/nope/main/releases.linux.json")).json()).toEqual({ Assets: [] });
  });

  it("drops a cancelled release's deltas and serves the restored release after a rollback", async () => {
    const h = harness();
    h.release("1.0.0", 100, "active", [pkg("1.0.0", "linux", "Full")]);
    h.release("1.0.1", 101, "cancelled", [pkg("1.0.1", "linux", "Full"), pkg("1.0.1", "linux", "Delta")]);
    const feed = await (await h.get("/velopack/demo/main/releases.linux.json")).json() as { Assets: Array<Record<string, unknown>> };
    expect(feed.Assets.map((a) => a.FileName)).toEqual(["Demo-1.0.0-linux-full.nupkg"]);
    expect((await h.get("/velopack/demo/main/Demo-1.0.1-linux-full.nupkg")).status).toBe(404);
  });

  it("does not list deltas of releases newer than the active one", () => {
    const asset = (build: string, version: string, type: "Full" | "Delta") => ({
      id: `${build}-${type}`, build_id: build, artifact_kind: "velopack-package", variant: null, filetype: "nupkg",
      r2_key: "k", file_hash: "ab", size_bytes: 1,
      metadata_json: JSON.stringify({ velopack_channel: "win", asset: { PackageId: "D", Version: version, Type: type, FileName: `${version}-${type}`, SHA1: "x" } }),
    });
    const feed = buildVelopackFeed(
      [
        { release_id: "r3", build_id: "b3", version_code: 3, status: "superseded" },
        { release_id: "r2", build_id: "b2", version_code: 2, status: "active" },
        { release_id: "r1", build_id: "b1", version_code: 1, status: "superseded" },
      ],
      [asset("b3", "3", "Full"), asset("b3", "3", "Delta"), asset("b2", "2", "Full"), asset("b2", "2", "Delta"), asset("b1", "1", "Full")],
      "win",
    );
    expect(feed.Assets.map((a) => a.FileName)).toEqual(["2-Full", "2-Delta"]);
  });

  it("serves files of the channel's history, the newest copy of a reused name first", async () => {
    const h = harness();
    h.release("1.0.0", 100, "superseded", [pkg("1.0.0", "linux", "Full"), pkg("1.0.0", "linux", "Portable")]);
    h.release("1.0.1", 101, "active", [pkg("1.0.1", "linux", "Full"), pkg("1.0.1", "linux", "Delta"), pkg("1.0.1", "linux", "Portable")]);
    h.release("9.9.9", 999, "active", [pkg("9.9.9", "linux", "Full")], { productType: "desktop-installer" });

    const old = await h.get("/velopack/demo/main/Demo-1.0.0-linux-full.nupkg");
    expect(old.status).toBe(200);
    expect(await old.text()).toBe("bytes of Demo-1.0.0-linux-full.nupkg");
    expect(old.headers.get("content-disposition")).toContain('filename="Demo-1.0.0-linux-full.nupkg"');

    const portable = await h.get("/velopack/demo/main/Demo-linux.AppImage");
    expect(portable.headers.get("etag")).toBe(`"apps/${APP}/build-2/Demo-linux.AppImage"`);

    expect((await h.get("/velopack/demo/main/Demo-9.9.9-linux-full.nupkg")).status).toBe(404);
    expect((await h.get("/velopack/demo/main/unknown.nupkg")).status).toBe(404);
  });

  it("redirects package downloads to signed R2 URLs when signing is configured", async () => {
    const h = harness();
    h.release("1.0.0", 100, "active", [pkg("1.0.0", "linux", "Full")]);
    const app = new Hono<{ Bindings: Env }>();
    app.get("/velopack/:slug/:channel/:file", handleVelopackAsset);
    const env = {
      DB: d1(h.sqlite),
      R2_ACCOUNT_ID: "acct", R2_BUCKET_NAME: "hands-artifacts", R2_S3_ACCESS_KEY_ID: "AKIDEXAMPLE", R2_S3_SECRET_ACCESS_KEY: "secret-example",
    } as unknown as Env;
    const res = await app.request("/velopack/demo/main/Demo-1.0.0-linux-full.nupkg", {}, env);
    expect(res.status).toBe(302);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(new URL(res.headers.get("location")!).pathname).toBe(`/hands-artifacts/apps/${APP}/build-1/Demo-1.0.0-linux-full.nupkg`);
  });
});
