import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { handleElectronGenericAsset, PREVIOUS_BLOCKMAP_RELEASES } from "../src/routes/electron";

const migrations = fileURLToPath(new URL("../../migrations/sql/", import.meta.url));
const APP = "app-desktop";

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
  return { prepare, batch: async (stmts: Array<{ run: () => Promise<unknown> }>) => Promise.all(stmts.map((s) => s.run())) } as unknown as D1Database;
}

function harness() {
  const sqlite = new Database(":memory:");
  for (const name of readdirSync(migrations).sort()) if (name.endsWith(".sql")) sqlite.exec(readFileSync(`${migrations}${name}`, "utf8"));
  sqlite.prepare("INSERT INTO apps (id, slug, name, platform, created_at) VALUES (?, 'deck', 'Deck', 'desktop', 1)").run(APP);
  sqlite.prepare("INSERT INTO channels (id, app_id, slug, name, created_at) VALUES ('ch-main', ?, 'main', 'Main', 1)").run(APP);
  sqlite.prepare("INSERT INTO channels (id, app_id, slug, name, created_at) VALUES ('ch-nightly', ?, 'nightly', 'Nightly', 1)").run(APP);
  const objects = new Map<string, Uint8Array>();
  let n = 0;
  const release = (version: string, status: string, channel = "ch-main") => {
    n += 1;
    const build = `build-${n}`;
    sqlite.prepare(
      "INSERT INTO builds (id, app_id, product_type, version_name, version_code, status, created_at, updated_at) VALUES (?, ?, 'desktop-installer', ?, ?, 'succeeded', ?, ?)",
    ).run(build, APP, version, n, n, n);
    sqlite.prepare(
      "INSERT INTO releases (id, app_id, build_id, channel_id, product_type, release_type, status, created_by, created_at, updated_at, activated_at) VALUES (?, ?, ?, ?, 'desktop-installer', 'stable', ?, 'test', ?, ?, ?)",
    ).run(`release-${n}`, APP, build, channel, status, n, n, n);
    const files: Array<[string, string, string]> = [
      [`Deck-Setup-${version}-x64.exe`, "installable", "exe"],
      [`Deck-Setup-${version}-x64.exe.blockmap`, "electron-blockmap", "blockmap"],
    ];
    for (const [file, kind, filetype] of files) {
      const key = `apps/${APP}/${build}/${file}`;
      objects.set(key, new TextEncoder().encode(`bytes of ${file}`));
      sqlite.prepare(
        "INSERT INTO build_assets (id, build_id, artifact_kind, platform, arch, variant, filetype, r2_key, file_hash, size_bytes, metadata_json, created_at) VALUES (?, ?, ?, 'win32', 'x64', NULL, ?, ?, 'hash', ?, ?, ?)",
      ).run(`${build}-${file}`, build, kind, filetype, key, `bytes of ${file}`.length, JSON.stringify({ filename: file }), n);
    }
  };
  const app = new Hono<{ Bindings: Env }>();
  app.get("/electron/:slug/:channel/:file", handleElectronGenericAsset);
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
  return { release, get };
}

describe("Electron route: an earlier version's blockmap", () => {
  it("serves the blockmap of a superseded release so a differential download can start", async () => {
    const h = harness();
    h.release("0.1.11", "superseded");
    h.release("0.1.12", "active");
    const res = await h.get("/electron/deck/main/Deck-Setup-0.1.11-x64.exe.blockmap");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("bytes of Deck-Setup-0.1.11-x64.exe.blockmap");
    const current = await h.get("/electron/deck/main/Deck-Setup-0.1.12-x64.exe.blockmap");
    expect(await current.text()).toBe("bytes of Deck-Setup-0.1.12-x64.exe.blockmap");
  });

  it("does not serve an earlier version's installer", async () => {
    const h = harness();
    h.release("0.1.11", "superseded");
    h.release("0.1.12", "active");
    expect((await h.get("/electron/deck/main/Deck-Setup-0.1.11-x64.exe")).status).toBe(404);
  });

  it("does not serve blockmaps of cancelled or draft releases, or of another channel", async () => {
    const h = harness();
    h.release("0.1.9", "cancelled");
    h.release("0.1.10", "draft");
    h.release("0.1.11", "superseded", "ch-nightly");
    h.release("0.1.12", "active");
    for (const v of ["0.1.9", "0.1.10", "0.1.11"]) {
      expect((await h.get(`/electron/deck/main/Deck-Setup-${v}-x64.exe.blockmap`)).status).toBe(404);
    }
  });

  it(`looks back at most ${PREVIOUS_BLOCKMAP_RELEASES} superseded releases`, async () => {
    const h = harness();
    for (let i = 0; i <= PREVIOUS_BLOCKMAP_RELEASES; i += 1) h.release(`0.0.${i}`, "superseded");
    h.release("1.0.0", "active");
    expect((await h.get("/electron/deck/main/Deck-Setup-0.0.0-x64.exe.blockmap")).status).toBe(404);
    expect((await h.get("/electron/deck/main/Deck-Setup-0.0.1-x64.exe.blockmap")).status).toBe(200);
  });
});
