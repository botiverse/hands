import { beforeAll, describe, expect, it } from "vitest";
import { exportPKCS8, generateKeyPair } from "jose";
let generatedPrivateKey: string;
beforeAll(async () => {
  generatedPrivateKey = await exportPKCS8((await generateKeyPair("RS256", { extractable: true })).privateKey);
});
import Database from "better-sqlite3";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { Hono } from "hono";
import {
  normalizeAndroidReleaseArtifactInput,
  handleCompleteAndroidReleaseArtifact,
  handleCreateAndroidReleaseArtifacts,
  handleGetAndroidReleaseArtifacts,
  type AndroidReleaseArtifactInput,
} from "../src/routes/android_release_artifacts";
import {
  normalizePlayPromotionInput,
  normalizePlaySendForReviewInput,
  playReadbackMatches,
  handleCreateAcceptanceReceipt,
  handleListDistributions,
  handleListReleaseReceipts,
  handleHaltPlayDistribution,
  handleResumePlayDistribution,
  handlePromotePlayDistribution,
  handleSendPlayDistributionForReview,
  handleUploadPlaySymbols,
  handleUpdatePlayReleaseNotes,
  normalizePlayUploadSymbolsInput,
} from "../src/routes/play_distribution";
import { PLAY_EDIT_LOCK_STALE_MS } from "../src/lib/play_edit_lock";
import { createRelease } from "../src/routes/releases";
import { openApiDocument } from "../src/openapi";
import { storeGooglePlayBinding } from "../src/lib/google_play_bindings";
import { requireAppRole } from "../src/lib/permissions";
import {
  handleEnableGooglePlayBinding,
  handleGetGooglePlayBinding,
  handleListGooglePlayTracks,
  handlePutGooglePlayBinding,
  handleVerifyGooglePlayBinding,
} from "../src/routes/google_play_bindings";

const A = "a".repeat(64);
const B = "b".repeat(64);
const COMMIT = "c".repeat(40);
const migrationDir = fileURLToPath(new URL("../../migrations/sql/", import.meta.url));

function validBundle(): AndroidReleaseArtifactInput {
  return {
    source: { repository: "botiverse/mobile", commit_sha: COMMIT, ci_run_id: "123" },
    package_name: "build.raft.app",
    version_name: "1.2.3",
    version_code: 42,
    upload_key_cert_sha256: A,
    artifacts: [
      { kind: "aab", filename: "raft-1.2.3.aab", size_bytes: 100, sha256: A },
      { kind: "apk", filename: "raft-1.2.3.apk", size_bytes: 200, sha256: B },
    ],
  };
}

describe("Android release artifact declaration", () => {
  it("binds exactly one AAB and one APK to one source/version identity", () => {
    const normalized = normalizeAndroidReleaseArtifactInput(validBundle());
    expect(normalized.source.commitSha).toBe(COMMIT);
    expect(normalized.versionCode).toBe(42);
    expect(normalized.artifacts.map((artifact) => artifact.kind)).toEqual(["aab", "apk"]);
    expect(normalized.artifacts[0].contentType).toBe("application/octet-stream");
    expect(normalized.artifacts[1].contentType).toBe("application/vnd.android.package-archive");
  });

  it("fails closed when either carrier is missing or duplicated", () => {
    const missing = validBundle();
    missing.artifacts = [missing.artifacts[0]!];
    expect(() => normalizeAndroidReleaseArtifactInput(missing)).toThrow(/exactly one AAB and one APK/);

    const duplicate = validBundle();
    duplicate.artifacts = [duplicate.artifacts[0]!, { ...duplicate.artifacts[0]!, filename: "second.aab" }];
    expect(() => normalizeAndroidReleaseArtifactInput(duplicate)).toThrow(/duplicate aab/);
  });

  it("rejects non-canonical hashes, commits, version codes, and filenames", () => {
    const uppercase = validBundle();
    uppercase.upload_key_cert_sha256 = "A".repeat(64);
    expect(() => normalizeAndroidReleaseArtifactInput(uppercase)).toThrow(/lowercase hex/);

    const shortCommit = validBundle();
    shortCommit.source.commit_sha = "c".repeat(39);
    expect(() => normalizeAndroidReleaseArtifactInput(shortCommit)).toThrow(/40-character/);

    const zeroVersion = validBundle();
    zeroVersion.version_code = 0;
    expect(() => normalizeAndroidReleaseArtifactInput(zeroVersion)).toThrow(/positive integer/);

    const path = validBundle();
    path.artifacts[0]!.filename = "../escape.aab";
    expect(() => normalizeAndroidReleaseArtifactInput(path)).toThrow(/safe basename/);
  });

  it("accepts an optional symbols zip and keeps the aab/apk pair canonical", () => {
    const withSymbols = validBundle();
    withSymbols.artifacts = [
      ...withSymbols.artifacts,
      { kind: "symbols", filename: "raft-symbols.zip", size_bytes: 123, sha256: A },
    ];
    const normalized = normalizeAndroidReleaseArtifactInput(withSymbols);
    expect(normalized.artifacts.map((artifact) => artifact.kind)).toEqual(["aab", "apk"]);
    expect(normalized.symbols).toMatchObject({ kind: "symbols", filename: "raft-symbols.zip", sizeBytes: 123, sha256: A, contentType: "application/zip" });

    const withoutSymbols = normalizeAndroidReleaseArtifactInput(validBundle());
    expect(withoutSymbols.symbols).toBeNull();
  });

  it("fails closed on malformed symbols declarations", () => {
    const wrongExtension = validBundle();
    wrongExtension.artifacts = [
      ...wrongExtension.artifacts,
      { kind: "symbols", filename: "raft-symbols.aab", size_bytes: 123, sha256: A },
    ];
    expect(() => normalizeAndroidReleaseArtifactInput(wrongExtension)).toThrow(/safe basename ending with \.zip/);

    const duplicate = validBundle();
    duplicate.artifacts = [
      ...duplicate.artifacts,
      { kind: "symbols", filename: "one.zip", size_bytes: 10, sha256: A },
      { kind: "symbols", filename: "two.zip", size_bytes: 10, sha256: A },
    ];
    // four artifacts trip the length gate before duplicate detection
    expect(() => normalizeAndroidReleaseArtifactInput(duplicate)).toThrow(/exactly one AAB and one APK/);

    const oversized = validBundle();
    oversized.artifacts = [
      ...oversized.artifacts,
      { kind: "symbols", filename: "big.zip", size_bytes: 2_097_152_001, sha256: A },
    ];
    expect(() => normalizeAndroidReleaseArtifactInput(oversized)).toThrow(/no larger than 2097152000/);

    const badDigest = validBundle();
    badDigest.artifacts = [
      ...badDigest.artifacts,
      { kind: "symbols", filename: "bad.zip", size_bytes: 10, sha256: "nothex" },
    ];
    expect(() => normalizeAndroidReleaseArtifactInput(badDigest)).toThrow(/lowercase hex/);

    const fourArtifacts = validBundle();
    fourArtifacts.artifacts = [
      ...fourArtifacts.artifacts,
      { kind: "symbols", filename: "one.zip", size_bytes: 10, sha256: A },
      { kind: "symbols", filename: "two.zip", size_bytes: 10, sha256: B },
    ];
    expect(() => normalizeAndroidReleaseArtifactInput(fourArtifacts)).toThrow(/exactly one AAB and one APK/);
  });
});

describe("Play promotion gates", () => {
  it("requires an explicit supported track, revision, and approval", () => {
    expect(normalizePlayPromotionInput({
      track: "internal",
      expected_revision: 3,
      approval: { note: "ship exact accepted bytes" },
    })).toEqual({
      track: "internal",
      expected_revision: 3,
      approval: { note: "ship exact accepted bytes" },
    });
    expect(() => normalizePlayPromotionInput({
      track: "internal",
      expected_revision: 3,
      approval: { note: " " },
    })).toThrow(/approval.note/);
    expect(() => normalizePlayPromotionInput({
      track: "internal",
      rollout_percent: 25,
      expected_revision: 3,
      approval: { note: "ship" },
    })).toThrow(/partial rollout.*production/);
    expect(() => normalizePlayPromotionInput({
      track: "production",
      rollout_percent: 0,
      expected_revision: 3,
      approval: { note: "ship" },
    })).toThrow(/1 to 100/);
    expect(normalizePlayPromotionInput({
      track: "production",
      rollout_percent: 25,
      expected_revision: 3,
      approval: { note: "ship" },
    })).toMatchObject({ track: "production", rollout_percent: 25 });
  });

  it("takes Play's own track ids and allows a staged rollout on open testing", () => {
    const base = { expected_revision: 3, approval: { note: "ship" } };
    expect(normalizePlayPromotionInput({ ...base, track: "beta", rollout_percent: 20 } as never))
      .toMatchObject({ track: "open", rollout_percent: 20 });
    expect(normalizePlayPromotionInput({ ...base, track: "open" } as never)).toMatchObject({ track: "open" });
    expect(normalizePlayPromotionInput({ ...base, track: "alpha" } as never)).toMatchObject({ track: "closed" });
    expect(normalizePlayPromotionInput({ ...base, track: "closed" })).toMatchObject({ track: "closed" });
    expect(() => normalizePlayPromotionInput({ ...base, track: "alpha", rollout_percent: 20 } as never))
      .toThrow(/partial rollout.*open testing/);
    expect(() => normalizePlayPromotionInput({ ...base, track: "gamma" } as never)).toThrow(/beta \(open testing\)/);
    expect(normalizePlaySendForReviewInput({ ...base, track: "beta" } as never)).toEqual({ ...base, track: "open" });
  });

  it("accepts readback only when package, version, track, and SHA all match", () => {
    const artifact = { package_name: "build.raft.app", version_code: 42, file_hash: A };
    expect(playReadbackMatches(artifact, "internal", {
      edit_id: "edit-1",
      package_name: "build.raft.app",
      version_code: 42,
      track: "internal",
      sha256: A,
    })).toBe(true);
    for (const mismatch of [
      { package_name: "wrong.app" },
      { version_code: 43 },
      { track: "closed" as const },
      { sha256: B },
    ]) {
      expect(playReadbackMatches(artifact, "internal", {
        edit_id: "edit-1",
        package_name: "build.raft.app",
        version_code: 42,
        track: "internal",
        sha256: A,
        ...mismatch,
      })).toBe(false);
    }
  });
});

describe("0070 durable constraints", () => {
  function migratedDb() {
    const db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    db.exec(`
      CREATE TABLE apps (id TEXT PRIMARY KEY);
      CREATE TABLE builds (id TEXT PRIMARY KEY, app_id TEXT NOT NULL REFERENCES apps(id), version_code INTEGER, revision INTEGER);
      CREATE TABLE releases (id TEXT PRIMARY KEY, app_id TEXT NOT NULL REFERENCES apps(id), build_id TEXT NOT NULL REFERENCES builds(id));
      CREATE TABLE build_assets (id TEXT PRIMARY KEY, build_id TEXT NOT NULL REFERENCES builds(id));
    `);
    const migration = readFileSync(
      fileURLToPath(new URL("../../migrations/sql/0070_google_play_distribution.sql", import.meta.url)),
      "utf8",
    );
    db.exec(migration);
    db.prepare("INSERT INTO apps(id) VALUES ('app')").run();
    db.prepare("INSERT INTO builds(id, app_id, version_code, revision) VALUES ('build', 'app', 42, 0)").run();
    db.prepare("INSERT INTO releases(id, app_id, build_id) VALUES ('release', 'app', 'build')").run();
    db.prepare("INSERT INTO build_assets(id, build_id) VALUES ('aab', 'build')").run();
    return db;
  }

  it("makes receipts append-only", () => {
    const db = migratedDb();
    db.prepare(`INSERT INTO release_receipts
      (id, app_id, release_id, kind, verdict, artifact_id, artifact_sha256,
       artifact_size, package_name, source_commit, version_code, payload_json,
       created_by, created_at)
      VALUES ('receipt', 'app', 'release', 'acceptance', 'pass', 'aab', ?, 100,
              'build.raft.app', ?, 42, '{}', 'tester', 1)`).run(A, COMMIT);
    expect(() => db.prepare("UPDATE release_receipts SET verdict='fail' WHERE id='receipt'").run()).toThrow(/immutable/);
    expect(() => db.prepare("DELETE FROM release_receipts WHERE id='receipt'").run()).toThrow(/immutable/);
  });

  it("allows exactly one active Play edit per app/package", () => {
    const db = migratedDb();
    db.prepare(`INSERT INTO play_edit_locks
      (app_id, package_name, release_id, operation_id, acquired_by, acquired_at)
      VALUES ('app', 'build.raft.app', 'release', 'one', 'human', 1)`).run();
    expect(() => db.prepare(`INSERT INTO play_edit_locks
      (app_id, package_name, release_id, operation_id, acquired_by, acquired_at)
      VALUES ('app', 'build.raft.app', 'release', 'two', 'human', 2)`).run()).toThrow(/UNIQUE/);
  });

  it("contains no Play distribution-certificate schema or gate", () => {
    const migration = readFileSync(
      fileURLToPath(new URL("../../migrations/sql/0070_google_play_distribution.sql", import.meta.url)),
      "utf8",
    );
    expect(migration).not.toMatch(/play_distribution_cert|distribution_cert/i);
    const schema = readFileSync(
      fileURLToPath(new URL("../../docs/schemas/release-receipt-v1.json", import.meta.url)),
      "utf8",
    );
    expect(schema).not.toMatch(/play_distribution_cert|distribution_cert/i);
  });
});

describe("Android distribution OpenAPI", () => {
  it("publishes every P0 artifact, receipt, and Play route", () => {
    const paths = openApiDocument.paths ?? {};
    for (const path of [
      "/api/apps/{appId}/android-release-artifacts",
      "/api/apps/{appId}/android-release-artifacts/{buildId}",
      "/api/apps/{appId}/android-release-artifacts/{buildId}/assets/{assetId}/complete",
      "/api/apps/{appId}/google-play-binding",
      "/api/apps/{appId}/google-play-binding/verify",
      "/api/apps/{appId}/google-play-binding/enable",
      "/api/apps/{appId}/google-play-binding/disable",
      "/api/apps/{appId}/releases/{releaseId}/receipts",
      "/api/apps/{appId}/releases/{releaseId}/receipts/acceptance",
      "/api/apps/{appId}/releases/{releaseId}/distributions",
      "/api/apps/{appId}/releases/{releaseId}/distributions/play",
      "/api/apps/{appId}/releases/{releaseId}/distributions/play/promote",
      "/api/apps/{appId}/releases/{releaseId}/distributions/play/send-for-review",
      "/api/apps/{appId}/releases/{releaseId}/distributions/play/upload-symbols",
      "/api/apps/{appId}/releases/{releaseId}/distributions/play/release-notes",
      "/api/apps/{appId}/releases/{releaseId}/distributions/play/halt",
      "/api/apps/{appId}/releases/{releaseId}/distributions/play/resume",
    ]) {
      expect(paths[path]).toBeDefined();
    }
  });
});

function d1(sqlite: Database.Database): D1Database {
  const prepare = (sql: string) => {
    const indexes: number[] = [];
    const statement = sqlite.prepare(sql.replace(/\?(\d+)/g, (_match, index) => {
      indexes.push(Number(index));
      return "?";
    }));
    const bind = (...parameters: unknown[]) => {
      const expanded = indexes.length ? indexes.map((index) => parameters[index - 1]) : parameters;
      const runSync = () => {
        const info = statement.run(...expanded);
        return { success: true, meta: { changes: info.changes } };
      };
      const allSync = () => statement.reader
        ? { success: true, results: statement.all(...expanded) }
        : runSync();
      return {
        _batchSync: allSync,
        run: async () => runSync(),
        all: async () => ({ success: true, results: statement.all(...expanded) }),
        first: async (column?: string) => {
          const row = statement.get(...expanded) as Record<string, unknown> | undefined;
          return column ? row?.[column] ?? null : row ?? null;
        },
      };
    };
    return { bind, run: () => bind().run(), all: () => bind().all(), first: () => bind().first() };
  };
  return {
    prepare,
    batch: async (statements: Array<{ _batchSync: () => unknown }>) =>
      sqlite.transaction(() => statements.map((statement) => statement._batchSync()))(),
  } as unknown as D1Database;
}

function fullDatabase() {
  const sqlite = new Database(":memory:");
  sqlite.pragma("foreign_keys = ON");
  for (const name of readdirSync(migrationDir).sort()) {
    if (name.endsWith(".sql")) sqlite.exec(readFileSync(`${migrationDir}${name}`, "utf8"));
  }
  const now = Date.now();
  sqlite.prepare("INSERT INTO apps (id, slug, name, platform, created_at) VALUES (?, ?, ?, ?, ?)")
    .run("app", "raft-android", "Raft Android", "android", now);
  sqlite.prepare(`INSERT INTO channels
    (id, app_id, slug, name, enabled_product_types_json, metadata_json, created_at)
    VALUES (?, ?, ?, ?, ?, '{}', ?)`)
    .run("main", "app", "main", "Main", '["android-apk"]', now);
  return sqlite;
}

class MemoryBucket {
  readonly objects = new Map<string, Uint8Array>();

  async head(key: string) {
    const bytes = this.objects.get(key);
    return bytes ? { key, size: bytes.byteLength } : null;
  }

  async get(key: string) {
    const bytes = this.objects.get(key);
    if (!bytes) return null;
    return { key, size: bytes.byteLength, body: new Response(bytes).body! };
  }

  async put(key: string, value: ReadableStream<Uint8Array> | Uint8Array) {
    const bytes = value instanceof Uint8Array
      ? value
      : new Uint8Array(await new Response(value).arrayBuffer());
    this.objects.set(key, bytes);
    return { key, size: bytes.byteLength };
  }

  async delete(key: string) {
    this.objects.delete(key);
  }
}

const executionContext = {
  waitUntil() {},
  passThroughOnException() {},
  props: {},
} as unknown as ExecutionContext;

function routeHarness(principal: "human" | "agent" = "human", role: "publisher" | "viewer" = "publisher") {
  const sqlite = fullDatabase();
  const now = Date.now();
  sqlite.prepare(`INSERT INTO raft_accounts
    (id, provider, provider_subject, server_id, server_slug, principal_type, server_role,
     username, display_name, avatar_url, raw_profile, created_at, updated_at, last_login_at)
    VALUES (?, 'raft', ?, 'server', 'test', ?, 'member', ?, ?, NULL, '{}', ?, ?, ?)`)
    .run(principal, principal, principal, principal, principal, now, now, now);
  sqlite.prepare(`INSERT INTO app_members (id, app_id, account_id, app_role, joined_at)
    VALUES ('promotion-member', 'app', ?, ?, ?)`).run(principal, role, now);
  const bucket = new MemoryBucket();
  const env = {
    DB: d1(sqlite),
    APK_BUCKET: bucket,
    ENVIRONMENT: "development",
    BUSINESS_ORIGIN: "https://hands.test",
    R2_S3_ENDPOINT: "https://r2.test",
    R2_BUCKET_NAME: "artifacts",
    R2_S3_ACCESS_KEY_ID: "access",
    R2_S3_SECRET_ACCESS_KEY: "secret",
  } as unknown as Env;
  const app = new Hono<{ Bindings: Env; Variables: { admin_account: any; admin_actor: string } }>();
  app.use("*", async (c, next) => {
    c.set("admin_account", {
      id: principal,
      provider: "raft",
      provider_subject: principal,
      server_id: "server",
      server_slug: "test",
      principal_type: principal,
      server_role: "member",
      username: principal,
      display_name: "Human",
      avatar_url: null,
      raw_profile: "{}",
      created_at: 1,
      updated_at: 1,
      last_login_at: 1,
    });
    c.set("admin_actor", `raft:${principal}@test`);
    await next();
  });
  app.post("/api/apps/:appId/android-release-artifacts", handleCreateAndroidReleaseArtifacts);
  app.post(
    "/api/apps/:appId/android-release-artifacts/:buildId/assets/:assetId/complete",
    handleCompleteAndroidReleaseArtifact,
  );
  app.get("/api/apps/:appId/android-release-artifacts/:buildId", handleGetAndroidReleaseArtifacts);
  app.post("/api/apps/:appId/releases/:releaseId/receipts/acceptance", handleCreateAcceptanceReceipt);
  app.get("/api/apps/:appId/releases/:releaseId/receipts", handleListReleaseReceipts);
  app.get("/api/apps/:appId/releases/:releaseId/distributions", handleListDistributions);
  app.post("/api/apps/:appId/releases/:releaseId/distributions/play/promote", requireAppRole("publisher"), handlePromotePlayDistribution);
  app.post("/api/apps/:appId/releases/:releaseId/distributions/play/send-for-review", requireAppRole("publisher"), handleSendPlayDistributionForReview);
  app.post("/api/apps/:appId/releases/:releaseId/distributions/play/upload-symbols", requireAppRole("publisher"), handleUploadPlaySymbols);
  app.post("/api/apps/:appId/releases/:releaseId/distributions/play/release-notes", requireAppRole("publisher"), handleUpdatePlayReleaseNotes);
  app.post("/api/apps/:appId/releases/:releaseId/distributions/play/halt", requireAppRole("publisher"), handleHaltPlayDistribution);
  app.post("/api/apps/:appId/releases/:releaseId/distributions/play/resume", requireAppRole("publisher"), handleResumePlayDistribution);
  app.get("/api/apps/:appId/distributions/play/review-status", handleGetPlayReviewStatus);
  const request = (path: string, init?: RequestInit) =>
    app.fetch(new Request(`https://hands.test${path}`, init), env, executionContext);
  return { sqlite, bucket, env, request };
}

function sha(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

describe("Android artifact routes", () => {
  it("seals both exact objects before the parent build becomes ready", async () => {
    const { sqlite, bucket, request } = routeHarness();
    const aab = new TextEncoder().encode("exact-aab");
    const apk = new TextEncoder().encode("exact-apk");
    const body = validBundle();
    body.artifacts = [
      { kind: "aab", filename: "raft.aab", size_bytes: aab.byteLength, sha256: sha(aab) },
      { kind: "apk", filename: "raft.apk", size_bytes: apk.byteLength, sha256: sha(apk) },
    ];
    const declaredResponse = await request("/api/apps/app/android-release-artifacts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(declaredResponse.status).toBe(201);
    const declared = await declaredResponse.json() as {
      build_id: string;
      status: string;
      artifacts: Array<{
        asset_id: string;
        kind: "aab" | "apk";
        status: string;
        complete_url: string;
        upload: { url: string };
      }>;
    };
    expect(declared.status).toBe("uploading");
    expect(declared.artifacts.map((artifact) => artifact.kind)).toEqual(["aab", "apk"]);
    expect(declared.artifacts.every((artifact) => artifact.upload.url.startsWith("https://r2.test/"))).toBe(true);
    expect(declared.artifacts.every((artifact) => artifact.complete_url.endsWith(`/assets/${artifact.asset_id}/complete`))).toBe(true);

    for (const artifact of declared.artifacts) {
      const row = sqlite.prepare("SELECT r2_key FROM build_assets WHERE id = ?").get(artifact.asset_id) as { r2_key: string };
      bucket.objects.set(row.r2_key, artifact.kind === "aab" ? aab : apk);
      const completedResponse = await request(
        `/api/apps/app/android-release-artifacts/${declared.build_id}/assets/${artifact.asset_id}/complete`,
        { method: "POST" },
      );
      expect(completedResponse.status).toBe(200);
      const completed = await completedResponse.json() as { status: string; artifacts: Array<{ status: string }> };
      expect(completed.artifacts.some((item) => item.status === "sealed")).toBe(true);
      expect(completed.status).toBe(artifact.kind === "aab" ? "uploading" : "ready");
    }

    const readbackResponse = await request(`/api/apps/app/android-release-artifacts/${declared.build_id}`);
    expect(readbackResponse.status).toBe(200);
    const readback = await readbackResponse.json() as { status: string; artifacts: Array<{ status: string; verified_sha256: string }> };
    expect(readback.status).toBe("ready");
    expect(readback.artifacts.every((artifact) => artifact.status === "sealed")).toBe(true);
    expect(readback.artifacts.map((artifact) => artifact.verified_sha256)).toEqual([sha(aab), sha(apk)]);
  });

  it("fails the whole bundle when uploaded bytes do not match the declaration", async () => {
    const { sqlite, bucket, request } = routeHarness();
    const body = validBundle();
    body.artifacts[0] = { kind: "aab", filename: "raft.aab", size_bytes: 5, sha256: A };
    body.artifacts[1] = { kind: "apk", filename: "raft.apk", size_bytes: 5, sha256: B };
    const declared = await (await request("/api/apps/app/android-release-artifacts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })).json() as { build_id: string; artifacts: Array<{ asset_id: string; kind: string }> };
    const aabAsset = declared.artifacts.find((artifact) => artifact.kind === "aab")!;
    const row = sqlite.prepare("SELECT r2_key FROM build_assets WHERE id = ?").get(aabAsset.asset_id) as { r2_key: string };
    bucket.objects.set(row.r2_key, new TextEncoder().encode("wrong"));
    const completed = await request(
      `/api/apps/app/android-release-artifacts/${declared.build_id}/assets/${aabAsset.asset_id}/complete`,
      { method: "POST" },
    );
    expect(completed.status).toBe(422);
    expect(await completed.json()).toMatchObject({ code: "INTEGRITY_MISMATCH" });
    const bundle = await (await request(`/api/apps/app/android-release-artifacts/${declared.build_id}`)).json() as { status: string };
    expect(bundle.status).toBe("failed");
  });

  it("keeps v1 two-artifact requests on the v1 schema byte-identically", async () => {
    const { request } = routeHarness();
    const aab = new TextEncoder().encode("exact-aab");
    const apk = new TextEncoder().encode("exact-apk");
    const body = validBundle();
    body.artifacts = [
      { kind: "aab", filename: "raft.aab", size_bytes: aab.byteLength, sha256: sha(aab) },
      { kind: "apk", filename: "raft.apk", size_bytes: apk.byteLength, sha256: sha(apk) },
    ];
    const declared = await (await request("/api/apps/app/android-release-artifacts", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    })).json() as { schema: string; artifacts: Array<{ kind: string }> };
    expect(declared.schema).toBe("hands.android-release-artifacts.v1");
    expect(declared.artifacts.map((artifact) => artifact.kind)).toEqual(["aab", "apk"]);
  });

  it("seals a declared symbols zip on the v2 schema and gates bundle readiness on it", async () => {
    const { sqlite, bucket, request } = routeHarness();
    const aab = new TextEncoder().encode("exact-aab");
    const apk = new TextEncoder().encode("exact-apk");
    const symbols = new TextEncoder().encode("exact-native-symbols-zip");
    const body = validBundle();
    body.artifacts = [
      { kind: "aab", filename: "raft.aab", size_bytes: aab.byteLength, sha256: sha(aab) },
      { kind: "apk", filename: "raft.apk", size_bytes: apk.byteLength, sha256: sha(apk) },
      { kind: "symbols", filename: "raft-symbols.zip", size_bytes: symbols.byteLength, sha256: sha(symbols) },
    ];
    const declared = await (await request("/api/apps/app/android-release-artifacts", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    })).json() as {
      schema: string;
      build_id: string;
      artifacts: Array<{ asset_id: string; kind: string; upload: { url: string } }>;
    };
    expect(declared.schema).toBe("hands.android-release-artifacts.v2");
    expect(declared.artifacts.map((artifact) => artifact.kind)).toEqual(["aab", "apk", "symbols"]);
    expect(declared.artifacts.every((artifact) => artifact.upload.url.startsWith("https://r2.test/"))).toBe(true);
    // symbols must never be stored as an installable artifact
    const symbolsRow = sqlite.prepare("SELECT artifact_kind, filetype FROM build_assets WHERE filetype='symbols'").get();
    expect(symbolsRow).toEqual({ artifact_kind: "debug-symbols", filetype: "symbols" });

    const bytesFor = (kind: string) => (kind === "aab" ? aab : kind === "apk" ? apk : symbols);
    for (const artifact of declared.artifacts) {
      const row = sqlite.prepare("SELECT r2_key FROM build_assets WHERE id = ?").get(artifact.asset_id) as { r2_key: string };
      bucket.objects.set(row.r2_key, bytesFor(artifact.kind));
      const completed = await request(
        `/api/apps/app/android-release-artifacts/${declared.build_id}/assets/${artifact.asset_id}/complete`,
        { method: "POST" },
      );
      expect(completed.status).toBe(200);
      const completedBody = await completed.json() as { status: string };
      // bundle flips to ready only after the LAST declared artifact (incl. symbols) seals
      const sealedCount = sqlite.prepare(
        "SELECT COUNT(*) AS n FROM build_assets WHERE build_id=? AND json_extract(metadata_json,'$.upload_state')='ready'",
      ).get(declared.build_id) as { n: number };
      expect(completedBody.status).toBe(sealedCount.n === 3 ? "ready" : "uploading");
    }
    const readback = await (await request(`/api/apps/app/android-release-artifacts/${declared.build_id}`)).json() as {
      schema: string; status: string; artifacts: Array<{ kind: string; status: string; verified_sha256: string }>;
    };
    expect(readback.schema).toBe("hands.android-release-artifacts.v2");
    expect(readback.status).toBe("ready");
    expect(readback.artifacts.map((artifact) => artifact.kind)).toEqual(["aab", "apk", "symbols"]);
    expect(readback.artifacts.map((artifact) => artifact.verified_sha256)).toEqual([sha(aab), sha(apk), sha(symbols)]);
  });
});

async function readyRelease(principal: "human" | "agent" = "human", role: "publisher" | "viewer" = "publisher", versionCode = 42, withSymbols = false) {
  const harness = routeHarness(principal, role);
  harness.env.PLAY_CRED_ENC_KEYS = JSON.stringify({ v1: "test-only-google-play-key-material-1234567890" });
  harness.env.PLAY_CRED_ENC_ACTIVE_KEY_VERSION = "v1";
  await storeGooglePlayBinding(harness.env.DB, {
    appId: "app",
    packageName: "build.raft.app",
    tracks: { internal: "qa", closed: "closed", production: "production" },
    credential: {
      type: "service_account",
      client_email: "app@example.iam.gserviceaccount.com",
      private_key: generatedPrivateKey,
    },
    actor: "raft:human@test",
    keyringJson: harness.env.PLAY_CRED_ENC_KEYS,
    activeKeyVersion: harness.env.PLAY_CRED_ENC_ACTIVE_KEY_VERSION,
  });
  const aab = new TextEncoder().encode("exact-aab");
  const apk = new TextEncoder().encode("exact-apk");
  const symbols = new TextEncoder().encode("exact-native-symbols-zip");
  const body = validBundle();
  body.version_code = versionCode;
  body.artifacts = [
    { kind: "aab", filename: "raft.aab", size_bytes: aab.byteLength, sha256: sha(aab) },
    { kind: "apk", filename: "raft.apk", size_bytes: apk.byteLength, sha256: sha(apk) },
    ...(withSymbols
      ? [{ kind: "symbols" as const, filename: "raft-symbols.zip", size_bytes: symbols.byteLength, sha256: sha(symbols) }]
      : []),
  ];
  const declared = await (await harness.request("/api/apps/app/android-release-artifacts", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })).json() as { build_id: string; artifacts: Array<{ asset_id: string; kind: "aab" | "apk" | "symbols" }> };
  for (const artifact of declared.artifacts) {
    const row = harness.sqlite.prepare("SELECT r2_key FROM build_assets WHERE id = ?").get(artifact.asset_id) as { r2_key: string };
    harness.bucket.objects.set(row.r2_key, artifact.kind === "aab" ? aab : artifact.kind === "apk" ? apk : symbols);
    const completed = await harness.request(
      `/api/apps/app/android-release-artifacts/${declared.build_id}/assets/${artifact.asset_id}/complete`,
      { method: "POST" },
    );
    expect(completed.status).toBe(200);
  }
  await createRelease(
    harness.env.DB,
    "app",
    { build_id: declared.build_id, status: "draft" },
    "raft:human@test",
    "release",
  );
  const aabAsset = declared.artifacts.find((artifact) => artifact.kind === "aab")!;
  const acceptance = await harness.request("/api/apps/app/releases/release/receipts/acceptance", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      artifact_id: aabAsset.asset_id,
      verdict: "pass",
      matrix_ref: "matrix://android/p0/1",
      expected_revision: 0,
    }),
  });
  expect(acceptance.status).toBe(201);
  return { ...harness, aab, aabAsset, declared, symbols };
}

/** Simulates `hands builds attach-symbols <app> <build> mapping.txt` on the release's build. */
function attachSealedMapping(
  harness: Awaited<ReturnType<typeof readyRelease>>,
  options: { sealed?: boolean; storedBytes?: Uint8Array } = {},
) {
  const mapping = new TextEncoder().encode("com.example.Main -> a:\n    void run() -> b\n");
  const key = `apps/app/builds/${harness.declared.build_id}/mapping.txt`;
  const metadata = options.sealed === false
    ? { upload_state: "pending_upload" }
    : { upload_state: "ready", verified_sha256: sha(mapping), verified_size_bytes: mapping.byteLength };
  harness.sqlite.prepare(
    `INSERT INTO build_assets
     (id, build_id, artifact_kind, platform, arch, variant, filetype, r2_key, file_hash, size_bytes, metadata_json, download_count, created_at)
     VALUES ('mapping-asset', ?, 'proguard-mapping', 'android', NULL, NULL, 'mapping.txt', ?, ?, ?, ?, 0, ?)`,
  ).run(harness.declared.build_id, key, sha(mapping), mapping.byteLength, JSON.stringify(metadata), Date.now());
  harness.bucket.objects.set(key, options.storedBytes ?? mapping);
  return mapping;
}

/** Simulates the Android native-symbols asset written by builds attach-symbols. */
function attachNativeSymbols(
  harness: Awaited<ReturnType<typeof readyRelease>>,
  options: { id?: string; bytes?: Uint8Array; sealed?: boolean; platform?: string; filetype?: string } = {},
) {
  const id = options.id ?? "native-asset";
  const bytes = options.bytes ?? new TextEncoder().encode("appended-native-symbols-zip");
  const key = `apps/app/builds/${harness.declared.build_id}/${id}.zip`;
  const metadata = options.sealed === false
    ? { upload_state: "pending_upload" }
    : { upload_state: "ready", verified_sha256: sha(bytes), verified_size_bytes: bytes.byteLength };
  harness.sqlite.prepare(
    `INSERT INTO build_assets
     (id, build_id, artifact_kind, platform, arch, variant, filetype, r2_key, file_hash, size_bytes, metadata_json, download_count, created_at)
     VALUES (?, ?, 'native-symbols', ?, NULL, NULL, ?, ?, ?, ?, ?, 0, ?)`,
  ).run(id, harness.declared.build_id, options.platform ?? "android", options.filetype ?? "symbols.zip",
    key, sha(bytes), bytes.byteLength, JSON.stringify(metadata), Date.now());
  harness.bucket.objects.set(key, bytes);
  return bytes;
}

function promoteInternal(harness: Awaited<ReturnType<typeof readyRelease>>) {
  return harness.request("/api/apps/app/releases/release/distributions/play/promote", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ track: "internal", expected_revision: 1, approval: { note: "promote" } }),
  });
}

function successPayload(harness: Awaited<ReturnType<typeof readyRelease>>) {
  return JSON.parse(String((harness.sqlite.prepare(
    "SELECT payload_json FROM release_receipts WHERE kind='play-promotion' AND verdict='success'",
  ).get() as { payload_json: string }).payload_json));
}

type PlayAdapter = NonNullable<Env["PLAY_RELEASE_SERVICE"]>;

function playAdapterStub(overrides: Partial<PlayAdapter> = {}): PlayAdapter {
  return {
    listTracks: async (input) => ({ ok: true, value: { client_email: input.credential.client_email, package_name: input.packageName, tracks: ["internal", "production", "alpha"] } }),
    verifyBinding: async (input) => ({
      ok: true,
      value: {
        client_email: input.credential.client_email,
        package_name: input.packageName,
        tracks: input.tracks,
      },
    }),
    listReleaseStates: async () => ({ ok: true, value: [] }),
    readTrackMaximum: async () => ({ ok: true, value: { max_version_code: 41 } }),
    promote: async () => {
      throw new Error("unexpected promote call");
    },
    readStoreListings: async () => {
      throw new Error("unexpected readStoreListings call");
    },
    pushStoreListings: async () => {
      throw new Error("unexpected pushStoreListings call");
    },
    sendForReview: async () => {
      throw new Error("unexpected sendForReview call");
    },
    uploadDeobfuscation: async () => {
      throw new Error("unexpected uploadDeobfuscation call");
    },
    updateReleaseNotes: async () => {
      throw new Error("unexpected updateReleaseNotes call");
    },
    setRolloutState: async () => {
      throw new Error("unexpected setRolloutState call");
    },
    ...overrides,
  };
}

function seedPriorMappingReceipt(
  harness: Awaited<ReturnType<typeof readyRelease>>,
  mapping: Uint8Array,
  changes: { row?: Record<string, unknown>; mapping?: Record<string, unknown>; result?: string } = {},
) {
  const acceptance = harness.sqlite.prepare("SELECT * FROM release_receipts WHERE kind='acceptance'").get() as Record<string, unknown>;
  const row = { ...acceptance, id: "prior-receipt", kind: "play-promotion", verdict: "success", action: "promote", ...changes.row };
  const payload = { result: { status: changes.result ?? "success" }, mapping: {
    present: true, uploaded: true, sha256: sha(mapping), size_bytes: mapping.byteLength,
    provider_ack: "deobfuscationFile.symbolType=proguard", ...changes.mapping,
  } };
  harness.sqlite.prepare(`INSERT INTO release_receipts
    (id, app_id, release_id, kind, verdict, artifact_id, artifact_sha256, artifact_size,
     package_name, source_commit, version_code, action, track, play_edit_id, payload_json, created_by, created_at)
    VALUES (@id, @app_id, @release_id, @kind, @verdict, @artifact_id, @artifact_sha256, @artifact_size,
     @package_name, @source_commit, @version_code, @action, @track, @play_edit_id, @payload_json, @created_by, @created_at)`)
    .run({ ...row, track: "internal", play_edit_id: "prior-edit", payload_json: JSON.stringify(payload) });
}

function googlePlayBindingHarness(role: "admin" | "publisher", withKeyring = true) {
  const sqlite = fullDatabase();
  const now = Date.now();
  sqlite.prepare(`INSERT INTO raft_accounts
    (id, provider, provider_subject, server_id, server_slug, principal_type, server_role,
     username, display_name, avatar_url, raw_profile, created_at, updated_at, last_login_at)
    VALUES ('binding-user', 'raft', 'binding-user', 'server', 'test', 'human', NULL,
            'binding-user', 'Binding User', NULL, '{}', ?, ?, ?)`)
    .run(now, now, now);
  sqlite.prepare(`INSERT INTO app_members
    (id, app_id, account_id, app_role, joined_at)
    VALUES ('binding-member', 'app', 'binding-user', ?, ?)`)
    .run(role, now);
  sqlite.prepare("INSERT INTO apps (id, slug, name, platform, created_at) VALUES ('other', 'other', 'Other', 'android', ?)")
    .run(now);

  const env = {
    DB: d1(sqlite),
    ENVIRONMENT: "development",
    BUSINESS_ORIGIN: "https://hands.test",
    DASHBOARD_ORIGIN: "https://app.hands.test",
    ...(withKeyring
      ? {
          PLAY_CRED_ENC_KEYS: JSON.stringify({ v1: "test-only-google-play-key-material-1234567890" }),
          PLAY_CRED_ENC_ACTIVE_KEY_VERSION: "v1",
        }
      : {}),
    PLAY_RELEASE_SERVICE: playAdapterStub(),
  } as unknown as Env;
  const app = new Hono<{ Bindings: Env; Variables: { admin_account: any; admin_actor: string } }>();
  app.use("*", async (c, next) => {
    c.set("admin_account", {
      id: "binding-user",
      provider: "raft",
      provider_subject: "binding-user",
      server_id: "server",
      server_slug: "test",
      principal_type: "human",
      server_role: null,
      username: "binding-user",
      display_name: "Binding User",
      avatar_url: null,
      raw_profile: "{}",
      created_at: now,
      updated_at: now,
      last_login_at: now,
    });
    c.set("admin_actor", "raft:binding-user@test");
    await next();
  });
  app.get("/api/apps/:appId/google-play-binding", requireAppRole("admin"), handleGetGooglePlayBinding);
  app.post("/api/apps/:appId/google-play-binding/tracks", requireAppRole("admin"), handleListGooglePlayTracks);
  app.put("/api/apps/:appId/google-play-binding", requireAppRole("admin"), handlePutGooglePlayBinding);
  app.post("/api/apps/:appId/google-play-binding/verify", requireAppRole("admin"), handleVerifyGooglePlayBinding);
  app.post("/api/apps/:appId/google-play-binding/enable", requireAppRole("admin"), handleEnableGooglePlayBinding);
  const request = (path: string, init?: RequestInit) =>
    app.fetch(new Request(`https://hands.test${path}`, init), env, executionContext);
  return { sqlite, env, request };
}

function validBindingBody() {
  return {
    service_account_json: {
      type: "service_account",
      project_id: "tenant-project",
      private_key_id: "tenant-key",
      client_email: "tenant@example.iam.gserviceaccount.com",
      private_key: generatedPrivateKey,
    },
    package_name: "build.raft.app",
    tracks: { internal: "qa", closed: "closed", production: "production" },
  };
}

describe("Google Play binding routes", () => {
  it("allows only the app admin, stores encrypted private material, and returns safe metadata", async () => {
    const publisher = googlePlayBindingHarness("publisher");
    const denied = await publisher.request("/api/apps/app/google-play-binding", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validBindingBody()),
    });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ code: "INSUFFICIENT_APP_ROLE", required_role: "admin" });

    const admin = googlePlayBindingHarness("admin");
    const stored = await admin.request("/api/apps/app/google-play-binding", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validBindingBody()),
    });
    expect(stored.status).toBe(200);
    const responseText = await stored.text();
    expect(responseText).not.toContain(generatedPrivateKey.split("\n")[1]);
    expect(responseText).not.toContain("BEGIN PRIVATE KEY");
    expect(JSON.parse(responseText)).toMatchObject({
      google_play: { app_id: "app", enabled: true, package_name: "build.raft.app" },
    });
    const row = admin.sqlite.prepare(`SELECT credential_ciphertext_b64, credential_iv_b64,
      credential_key_version FROM app_google_play_bindings WHERE app_id='app'`).get() as Record<string, string>;
    expect(JSON.stringify(row)).not.toContain(generatedPrivateKey.split("\n")[1]);
    expect(row.credential_key_version).toBe("v1");
    const audit = admin.sqlite.prepare("SELECT payload FROM audit_logs WHERE action='google_play.binding.set'").get() as { payload: string };
    expect(audit.payload).not.toContain(generatedPrivateKey.split("\n")[1]);

    const readback = await admin.request("/api/apps/app/google-play-binding");
    expect(readback.status).toBe(200);
    expect(await readback.text()).not.toContain("credential_ciphertext_b64");

    const crossApp = await admin.request("/api/apps/other/google-play-binding");
    expect(crossApp.status).toBe(403);
  });

  it("fails before external validation when credential encryption is unavailable", async () => {
    const harness = googlePlayBindingHarness("admin", false);
    let adapterCalls = 0;
    harness.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      verifyBinding: async () => {
        adapterCalls += 1;
        return { ok: false, error: { status: 500, code: "UNEXPECTED", message: "unexpected" } };
      },
    });
    const response = await harness.request("/api/apps/app/google-play-binding", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validBindingBody()),
    });
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ code: "PLAY_CREDENTIAL_STORAGE_UNAVAILABLE" });
    expect(adapterCalls).toBe(0);
  });

  it("leaves a binding an admin disabled as it is when a test is rejected", async () => {
    const harness = googlePlayBindingHarness("admin");
    const stored = await harness.request("/api/apps/app/google-play-binding", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validBindingBody()),
    });
    expect(stored.status).toBe(200);
    harness.sqlite.prepare("UPDATE app_google_play_bindings SET enabled=0 WHERE app_id='app'").run();
    harness.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      verifyBinding: async () => ({
        ok: false,
        error: { status: 403, code: "play_token_rejected", message: "Google OAuth authorization needs reconnection" },
      }),
    });
    const rejected = await harness.request("/api/apps/app/google-play-binding/verify", { method: "POST" });
    expect(rejected.status).toBe(502);
    expect(await rejected.json()).toMatchObject({ code: "play_token_rejected" });
    // Still verified and disabled: not stale, so a bodyless reauthorization cannot re-enable it.
    expect(harness.sqlite.prepare(`SELECT enabled, verification_state FROM app_google_play_bindings
      WHERE app_id='app'`).get()).toEqual({ enabled: 0, verification_state: "verified" });
  });

  it("marks a definitively rejected binding stale and disabled, then re-verifies before enable", async () => {
    const harness = googlePlayBindingHarness("admin");
    const stored = await harness.request("/api/apps/app/google-play-binding", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validBindingBody()),
    });
    expect(stored.status).toBe(200);

    harness.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      verifyBinding: async () => ({
        ok: false,
        error: { status: 502, code: "PLAY_UPSTREAM_UNAVAILABLE", message: "temporarily unavailable" },
      }),
    });
    const transient = await harness.request("/api/apps/app/google-play-binding/verify", { method: "POST" });
    expect(transient.status).toBe(502);
    expect(harness.sqlite.prepare(`SELECT enabled, verification_state FROM app_google_play_bindings
      WHERE app_id='app'`).get()).toEqual({ enabled: 1, verification_state: "verified" });

    harness.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      verifyBinding: async () => ({
        ok: false,
        error: { status: 403, code: "PLAY_PERMISSION_DENIED", message: "permission denied" },
      }),
    });
    const rejected = await harness.request("/api/apps/app/google-play-binding/verify", { method: "POST" });
    expect(rejected.status).toBe(502);
    expect(harness.sqlite.prepare(`SELECT enabled, verification_state, verified_at
      FROM app_google_play_bindings WHERE app_id='app'`).get()).toEqual({
      enabled: 0,
      verification_state: "stale",
      verified_at: null,
    });

    const deniedEnable = await harness.request("/api/apps/app/google-play-binding/enable", { method: "POST" });
    expect(deniedEnable.status).toBe(502);
    const deniedAudit = harness.sqlite.prepare(`SELECT payload FROM audit_logs
      WHERE action='google_play.binding.enable' ORDER BY created_at DESC LIMIT 1`).get() as { payload: string };
    expect(JSON.parse(deniedAudit.payload)).toEqual({
      package_name: "build.raft.app",
      ok: false,
      code: "PLAY_PERMISSION_DENIED",
    });
    expect(deniedAudit.payload).not.toContain(generatedPrivateKey.split("\n")[1]);

    harness.env.PLAY_RELEASE_SERVICE = playAdapterStub();
    const enabled = await harness.request("/api/apps/app/google-play-binding/enable", { method: "POST" });
    expect(enabled.status).toBe(200);
    expect(harness.sqlite.prepare(`SELECT enabled, verification_state, verified_at IS NOT NULL AS verified
      FROM app_google_play_bindings WHERE app_id='app'`).get()).toEqual({
      enabled: 1,
      verification_state: "verified",
      verified: 1,
    });
  });
});

describe("Play promotion route", () => {
  it.each(["human", "agent"] as const)("%s publisher streams the accepted exact AAB once and records attributed readback", async (principal) => {
    const harness = await readyRelease(principal);
    let trackReads = 0;
    let edits = 0;
    harness.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      readTrackMaximum: async () => {
        trackReads += 1;
        return { ok: true, value: { max_version_code: 41 } };
      },
      promote: async (_input, stream) => {
        edits += 1;
        const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
        return { ok: true, value: {
          edit_id: "edit-1",
          package_name: "build.raft.app",
          version_code: 42,
          track: "internal",
          sha256: sha(bytes),
          rollout_percent: 100,
        } };
      },
    });

    const promoted = await harness.request("/api/apps/app/releases/release/distributions/play/promote", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        track: "internal",
        expected_revision: 1,
        approval: { note: "promote accepted exact AAB" },
      }),
    });
    expect(promoted.status).toBe(200);
    expect(await promoted.json()).toMatchObject({ edit_id: "edit-1", track: "internal", version_code: 42 });
    expect(harness.sqlite.prepare("SELECT created_by FROM release_receipts WHERE kind='play-promotion'").get())
      .toEqual({ created_by: `raft:${principal}@test` });
    expect(trackReads).toBe(1);
    expect(edits).toBe(1);
    expect(harness.sqlite.prepare("SELECT COUNT(*) AS count FROM play_edit_locks").get()).toEqual({ count: 0 });
    expect(harness.sqlite.prepare("SELECT verdict, artifact_id, track FROM release_receipts WHERE kind='play-promotion'").get())
      .toEqual({ verdict: "success", artifact_id: harness.aabAsset.asset_id, track: "internal" });
    const payload = JSON.parse(String((harness.sqlite.prepare(
      "SELECT payload_json FROM release_receipts WHERE kind='play-promotion'",
    ).get() as { payload_json: string }).payload_json));
    expect(payload).toMatchObject({
      schema_version: 1,
      kind: "play-promotion",
      artifact: { type: "aab", sha256: sha(harness.aab), package: "build.raft.app", version_code: 42 },
      source: { repo: "botiverse/mobile", sha: COMMIT, ci_run_id: "123" },
      signing: { upload_key_cert_sha256: A },
      play: { edit_id: "edit-1", track: "internal", api_readback: { sha256_match: true } },
      result: { status: "success" },
    });
    expect(JSON.stringify(payload)).not.toMatch(/distribution[_-]?cert/i);
    // Absence is recorded explicitly, not left for the reader to infer.
    expect(payload.symbols).toEqual({ present: false, uploaded: false, skipped_reason: "no_symbols_asset" });
    expect(payload.mapping).toEqual({ present: false, uploaded: false, skipped_reason: "no_mapping_asset" });
    expect(payload.release_notes).toEqual({ present: false, reason: "no_changelog" });
  });

  it("attaches sealed native symbols to the same promote edit and records them in the receipt", async () => {
    const harness = await readyRelease("human", "publisher", 42, true);
    let seenSymbolsDecl: unknown = "unset";
    let seenSymbolsBytes: Uint8Array | null = null;
    harness.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      readTrackMaximum: async () => ({ ok: true, value: { max_version_code: 41 } }),
      promote: async (input, stream, symbolsStream) => {
        seenSymbolsDecl = input.symbols;
        const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
        seenSymbolsBytes = symbolsStream ? new Uint8Array(await new Response(symbolsStream).arrayBuffer()) : null;
        return { ok: true, value: {
          edit_id: "edit-1", package_name: "build.raft.app", version_code: 42,
          track: "internal", sha256: sha(bytes), rollout_percent: 100,
          deobfuscation_files: [{
            symbol_type: "nativeCode", sha256: sha(harness.symbols), size_bytes: harness.symbols.byteLength, uploaded: true,
          }],
          release_notes_languages: [],
        } };
      },
    });
    const promoted = await harness.request("/api/apps/app/releases/release/distributions/play/promote", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ track: "internal", expected_revision: 1, approval: { note: "promote with symbols" } }),
    });
    expect(promoted.status).toBe(200);
    expect(seenSymbolsDecl).toEqual({ expectedSha256: sha(harness.symbols), expectedSize: harness.symbols.byteLength });
    expect(seenSymbolsBytes ? sha(seenSymbolsBytes) : null).toBe(sha(harness.symbols));
    const payload = JSON.parse(String((harness.sqlite.prepare(
      "SELECT payload_json FROM release_receipts WHERE kind='play-promotion' AND verdict='success'",
    ).get() as { payload_json: string }).payload_json));
    expect(payload.symbols).toEqual({
      present: true,
      sha256: sha(harness.symbols),
      size_bytes: harness.symbols.byteLength,
      uploaded: true,
      provider_ack: "deobfuscationFile.symbolType=nativeCode",
      post_commit_get: false,
    });
  });

  it("does not send an attached native archive during promotion and records why", async () => {
    const harness = await readyRelease();
    attachNativeSymbols(harness);
    let calls = 0;
    harness.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      promote: async (input, stream, symbolsStream) => {
        calls++;
        expect(input.symbols).toBeNull();
        expect(symbolsStream).toBeNull();
        await new Response(stream).arrayBuffer();
        return { ok: true, value: {
          edit_id: "edit-1", package_name: input.packageName, version_code: input.versionCode,
          track: input.handsTrack, sha256: input.expectedSha256, rollout_percent: 100,
        } };
      },
    });
    expect((await promoteInternal(harness)).status).toBe(200);
    expect(calls).toBe(1);
    expect(successPayload(harness).symbols).toEqual({
      present: true, uploaded: false, skipped_reason: "attached_native_requires_explicit_selection",
    });
  });

  it("does not send an attached archive on a later promotion with a prior mapping receipt", async () => {
    const harness = await readyRelease();
    const mapping = attachSealedMapping(harness);
    harness.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      promote: async (input, stream, _symbolsStream, mappingStream) => {
        await new Response(stream).arrayBuffer();
        await new Response(mappingStream).arrayBuffer();
        return { ok: true, value: {
          edit_id: "edit-1", package_name: input.packageName, version_code: input.versionCode,
          track: input.handsTrack, sha256: input.expectedSha256, rollout_percent: 100,
          deobfuscation_files: [{ symbol_type: "proguard", sha256: sha(mapping), size_bytes: mapping.byteLength, uploaded: true }],
        } };
      },
    });
    expect((await promoteInternal(harness)).status).toBe(200);
    attachNativeSymbols(harness);
    let calls = 0;
    harness.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      promoteWithPriorMapping: async (input, stream) => {
        calls++;
        expect(input.mapping).toBeNull();
        expect(input.symbols).toBeNull();
        expect(stream).toBeNull();
        return { ok: true, value: {
          edit_id: "edit-2", package_name: input.packageName, version_code: input.versionCode,
          track: input.handsTrack, sha256: input.expectedSha256, rollout_percent: 100,
          bundle_uploaded: false, confirmed_existing_bundle: true,
        } };
      },
    });
    const response = await harness.request("/api/apps/app/releases/release/distributions/play/promote", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ track: "production", expected_revision: 2, approval: { note: "promote" } }),
    });
    expect(response.status).toBe(200);
    expect(calls).toBe(1);
    const receiptId = (await response.json() as { receipt_id: string }).receipt_id;
    const row = harness.sqlite.prepare("SELECT payload_json FROM release_receipts WHERE id=?").get(receiptId) as { payload_json: string };
    expect(JSON.parse(row.payload_json)).toMatchObject({
      symbols: { present: true, uploaded: false, skipped_reason: "attached_native_requires_explicit_selection" },
      mapping: { attempt: "skipped_prior_receipt" },
    });
  });

  it("ignores a different unsealed attachment and promotes the separately declared bundle archive", async () => {
    const harness = await readyRelease("human", "publisher", 42, true);
    attachNativeSymbols(harness, { sealed: false });
    let calls = 0;
    harness.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      promote: async (input, stream, symbolsStream) => {
        calls++;
        expect(input.symbols).toEqual({ expectedSha256: sha(harness.symbols), expectedSize: harness.symbols.byteLength });
        expect(sha(new Uint8Array(await new Response(symbolsStream).arrayBuffer()))).toBe(sha(harness.symbols));
        await new Response(stream).arrayBuffer();
        return { ok: true, value: {
          edit_id: "edit-1", package_name: input.packageName, version_code: input.versionCode,
          track: input.handsTrack, sha256: input.expectedSha256, rollout_percent: 100,
          deobfuscation_files: [{ symbol_type: "nativeCode", sha256: sha(harness.symbols), size_bytes: harness.symbols.byteLength, uploaded: true }],
        } };
      },
    });
    expect((await promoteInternal(harness)).status).toBe(200);
    expect(calls).toBe(1);
    expect(successPayload(harness).symbols).toMatchObject({ sha256: sha(harness.symbols), uploaded: true });
  });

  it("sends the R8 mapping as symbolType proguard and the changelog as Play releaseNotes, and records both", async () => {
    const harness = await readyRelease();
    const mapping = attachSealedMapping(harness);
    harness.sqlite.prepare("UPDATE releases SET changelog = ? WHERE id = 'release'").run(JSON.stringify({
      "zh-cn": "🐛 **修复**\r\n- 修复崩溃",
      en: "🐛 **Fixes**\n- Fixed a crash",
      ja: "🐛 **修正**\n- クラッシュを修正",
    }));
    let seen: { mapping: unknown; releaseNotes: unknown; mappingSha: string | null } | null = null;
    harness.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      promote: async (input, stream, _symbolsStream, mappingStream) => {
        const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
        const mappingBytes = mappingStream ? new Uint8Array(await new Response(mappingStream).arrayBuffer()) : null;
        seen = { mapping: input.mapping, releaseNotes: input.releaseNotes, mappingSha: mappingBytes ? sha(mappingBytes) : null };
        return { ok: true, value: {
          edit_id: "edit-1", package_name: "build.raft.app", version_code: 42,
          track: "internal", sha256: sha(bytes), rollout_percent: 100,
          deobfuscation_files: [{ symbol_type: "proguard", sha256: sha(mapping), size_bytes: mapping.byteLength, uploaded: true }],
          release_notes_languages: ["zh-CN", "en-US", "ja-JP"],
        } };
      },
    });
    const promoted = await promoteInternal(harness);
    expect(promoted.status).toBe(200);
    expect(seen).toEqual({
      mapping: { expectedSha256: sha(mapping), expectedSize: mapping.byteLength },
      mappingSha: sha(mapping),
      releaseNotes: [
        { language: "zh-CN", text: "🐛 修复\n- 修复崩溃" },
        { language: "en-US", text: "🐛 Fixes\n- Fixed a crash" },
        { language: "ja-JP", text: "🐛 修正\n- クラッシュを修正" },
      ],
    });
    const payload = successPayload(harness);
    expect(payload.symbols).toMatchObject({ present: false, skipped_reason: "no_symbols_asset" });
    expect(payload.mapping).toEqual({
      present: true,
      sha256: sha(mapping),
      size_bytes: mapping.byteLength,
      uploaded: true,
      provider_ack: "deobfuscationFile.symbolType=proguard",
      post_commit_get: false,
    });
    expect(payload.release_notes).toMatchObject({
      present: true, sent: ["zh-CN", "en-US", "ja-JP"], skipped: [], requested: ["zh-CN", "en-US", "ja-JP"], chars: { "en-US": 23 },
    });
    expect(payload.release_notes.reason).toBeUndefined();
  });

  it("uses an exact prior mapping acknowledgement and records it as historical on the next promotion", async () => {
    const harness = await readyRelease();
    const mapping = attachSealedMapping(harness);
    harness.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      promote: async (input, stream, _symbolsStream, mappingStream) => {
        await new Response(stream).arrayBuffer();
        expect(sha(new Uint8Array(await new Response(mappingStream).arrayBuffer()))).toBe(sha(mapping));
        return { ok: true, value: {
          edit_id: "edit-1", package_name: input.packageName, version_code: input.versionCode,
          track: input.handsTrack, sha256: input.expectedSha256, rollout_percent: 100,
          deobfuscation_files: [{ symbol_type: "proguard", sha256: sha(mapping), size_bytes: mapping.byteLength, uploaded: true }],
        } };
      },
    });
    const first = await promoteInternal(harness);
    expect(first.status).toBe(200);
    const firstReceipt = (await first.json() as { receipt_id: string }).receipt_id;
    const reads: string[] = [];
    const get = harness.bucket.get.bind(harness.bucket);
    harness.bucket.get = async (key) => { reads.push(key); return get(key); };
    let seenMapping: unknown = "unset";
    harness.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      promoteWithPriorMapping: async (input, symbolsStream) => {
        seenMapping = input.mapping;
        expect(symbolsStream).toBeNull();
        return { ok: true, value: {
          edit_id: "edit-2", package_name: input.packageName, version_code: input.versionCode,
          track: input.handsTrack, sha256: input.expectedSha256, rollout_percent: 100,
          bundle_uploaded: false, confirmed_existing_bundle: true,
        } };
      },
    });
    const second = await harness.request("/api/apps/app/releases/release/distributions/play/promote", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ track: "closed", expected_revision: 2, approval: { note: "promote" } }),
    });
    expect(second.status).toBe(200);
    expect(seenMapping).toBeNull();
    expect(reads.some((key) => key.endsWith("mapping.txt"))).toBe(false);
    expect(reads.length).toBe(1); // the AAB is still independently hashed
    const secondId = (await second.json() as { receipt_id: string }).receipt_id;
    const row = harness.sqlite.prepare("SELECT payload_json FROM release_receipts WHERE id=?").get(secondId) as { payload_json: string };
    expect(JSON.parse(row.payload_json).mapping).toEqual({
      present: true, sha256: sha(mapping), size_bytes: mapping.byteLength, uploaded: false,
      attempt: "skipped_prior_receipt", prior_receipt_id: firstReceipt, provider_ack: null, post_commit_get: false,
    });
  });

  it.each([
    ["mapping hash", { mapping: { sha256: "a".repeat(64) } }],
    ["mapping size", { mapping: { size_bytes: 1 } }],
    ["unacknowledged", { mapping: { uploaded: false, provider_ack: null } }],
    ["wrong acknowledgement", { mapping: { provider_ack: "deobfuscationFile.symbolType=nativeCode" } }],
    ["AAB hash", { row: { artifact_sha256: "a".repeat(64) } }],
    ["AAB size", { row: { artifact_size: 1 } }],
    ["package", { row: { package_name: "other.example" } }],
    ["source commit", { row: { source_commit: "d".repeat(40) } }],
    ["version", { row: { version_code: 43 } }],
    ["action", { row: { action: "send-for-review" } }],
    ["failed receipt", { row: { verdict: "failed-closed" }, result: "failed-closed" }],
  ])("uploads normally when the prior receipt has a different %s", async (_label, changes) => {
    const harness = await readyRelease();
    const mapping = attachSealedMapping(harness);
    seedPriorMappingReceipt(harness, mapping, changes);
    let uploaded: string | null = null;
    harness.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      promote: async (input, stream, _symbolsStream, mappingStream) => {
        await new Response(stream).arrayBuffer();
        uploaded = sha(new Uint8Array(await new Response(mappingStream).arrayBuffer()));
        return { ok: true, value: {
          edit_id: "edit-1", package_name: input.packageName, version_code: input.versionCode,
          track: input.handsTrack, sha256: input.expectedSha256, rollout_percent: 100,
          deobfuscation_files: [{ symbol_type: "proguard", sha256: sha(mapping), size_bytes: mapping.byteLength, uploaded: true }],
        } };
      },
    });
    expect((await promoteInternal(harness)).status).toBe(200);
    expect(uploaded).toBe(sha(mapping));
  });

  it("fails instead of falling back to a mapping-less upload on an older adapter", async () => {
    const harness = await readyRelease();
    const mapping = attachSealedMapping(harness);
    seedPriorMappingReceipt(harness, mapping);
    let normalCalls = 0;
    harness.env.PLAY_RELEASE_SERVICE = playAdapterStub({ promote: async () => { normalCalls++; throw new Error("unexpected"); } });
    const response = await promoteInternal(harness);
    expect(response.status).toBe(502);
    expect(normalCalls).toBe(0);
    expect(harness.sqlite.prepare("SELECT count(*) AS n FROM play_edit_locks").get()).toEqual({ n: 0 });
    expect(harness.sqlite.prepare("SELECT count(*) AS n FROM release_receipts WHERE verdict='failed-closed'").get()).toEqual({ n: 1 });
  });

  it("verifies the local AAB before calling the prior-mapping RPC", async () => {
    const harness = await readyRelease();
    const mapping = attachSealedMapping(harness);
    seedPriorMappingReceipt(harness, mapping);
    const aab = harness.sqlite.prepare("SELECT r2_key FROM build_assets WHERE id=?").get(harness.aabAsset.asset_id) as { r2_key: string };
    harness.bucket.objects.set(aab.r2_key, new Uint8Array(harness.aab.byteLength).fill(17));
    let calls = 0;
    harness.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      promoteWithPriorMapping: async () => { calls++; throw new Error("must not call Play"); },
    });
    const response = await promoteInternal(harness);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "gate_failed", gate: "immutable_binding" } });
    expect(calls).toBe(0);
  });

  it("does not record success if the adapter fails to confirm the existing bundle", async () => {
    const harness = await readyRelease();
    const mapping = attachSealedMapping(harness);
    seedPriorMappingReceipt(harness, mapping);
    harness.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      promoteWithPriorMapping: async (input) => ({ ok: true, value: {
        edit_id: "edit-1", package_name: input.packageName, version_code: input.versionCode,
        track: input.handsTrack, sha256: input.expectedSha256, rollout_percent: 100, bundle_uploaded: false,
      } }),
    });
    const response = await promoteInternal(harness);
    expect(response.status).toBe(502);
    expect(harness.sqlite.prepare("SELECT count(*) AS n FROM release_receipts WHERE verdict='failed-closed'").get()).toEqual({ n: 1 });
  });

  it("records a mapping Play refused on an existing bundle as attempt=rejected, keeping only identifier fields", async () => {
    const harness = await readyRelease();
    const mapping = attachSealedMapping(harness);
    harness.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      promote: async (_input, stream, _symbolsStream, mappingStream) => {
        const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
        if (mappingStream) await mappingStream.cancel();
        return { ok: true, value: {
          edit_id: "edit-2", package_name: "build.raft.app", version_code: 42,
          track: "internal", sha256: sha(bytes), rollout_percent: 100, bundle_uploaded: false,
          deobfuscation_files: [{
            symbol_type: "proguard", sha256: sha(mapping), size_bytes: mapping.byteLength, uploaded: false,
            edit: "existing_bundle", attempt: "rejected", stage: "upload_mapping", error_code: "play_api_rejected",
            http_status: 403, provider_reason: "insufficientPermissions", provider_cause: "OTHER",
            cause_source: "message",
            // A field outside the contract, and one with provider prose, must not reach the receipt.
            message: "Google said something", ...({ provider_cause_text: "free text <script>" } as object),
          } as never],
          release_notes_languages: [],
        } };
      },
    });
    expect((await promoteInternal(harness)).status).toBe(200);
    const payload = successPayload(harness);
    expect(payload.mapping).toEqual({
      present: true, sha256: sha(mapping), size_bytes: mapping.byteLength, edit: "existing_bundle",
      uploaded: false, attempt: "rejected", stage: "upload_mapping", error_code: "play_api_rejected",
      http_status: 403, provider_reason: "insufficientPermissions", provider_cause: "OTHER",
      // Carried so a receipt can say whether the cause came from a Google identifier or
      // was inferred from the message; without it a guess reads exactly like a statement.
      cause_source: "message",
      provider_ack: null, post_commit_get: false,
    });
    expect(payload.play.bundle_uploaded).toBe(false);
    expect(JSON.stringify(payload)).not.toContain("Google said");
    expect(JSON.stringify(payload)).not.toContain("bundle_already_on_play");
  });

  it("records a mapping the adapter did not report (older adapter) as not_acknowledged", async () => {
    const harness = await readyRelease();
    attachSealedMapping(harness);
    harness.sqlite.prepare("UPDATE releases SET changelog = ? WHERE id = 'release'").run(JSON.stringify({ en: "Fixes" }));
    harness.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      promote: async (_input, stream, _symbolsStream, mappingStream) => {
        const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
        if (mappingStream) await mappingStream.cancel();
        return { ok: true, value: {
          edit_id: "edit-1", package_name: "build.raft.app", version_code: 42,
          track: "internal", sha256: sha(bytes), rollout_percent: 100,
        } };
      },
    });
    expect((await promoteInternal(harness)).status).toBe(200);
    const payload = successPayload(harness);
    expect(payload.mapping).toMatchObject({ present: true, uploaded: false, attempt: "not_acknowledged", provider_ack: null });
    expect(payload.mapping.skipped_reason).toBeUndefined();
    expect(payload.release_notes).toMatchObject({ present: true, sent: [], requested: ["en-US"], reason: "not_acknowledged" });
  });

  it.each([
    ["play_release_notes_too_long", JSON.stringify({ en: "x".repeat(501) })],
    ["play_release_notes_locale_duplicate", JSON.stringify({ en: "Fixes", "en-us": "Fixes too" })],
    ["play_release_notes_invalid", "{not json"],
  ])("fails closed with %s before any Play call", async (failureCode, changelog) => {
    const harness = await readyRelease();
    harness.sqlite.prepare("UPDATE releases SET changelog = ? WHERE id = 'release'").run(changelog);
    let calls = 0;
    harness.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      readTrackMaximum: async () => { calls++; return { ok: true, value: { max_version_code: 41 } }; },
      promote: async () => { calls++; throw new Error("must not call Play"); },
    });
    const res = await promoteInternal(harness);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: "gate_failed", gate: "release_notes", failure_code: failureCode } });
    expect(calls).toBe(0);
    expect(harness.sqlite.prepare("SELECT revision FROM releases WHERE id='release'").get()).toEqual({ revision: 1 });
  });

  it.each([
    ["some keys unsupported", { "zh-cn": "修复", fr: "Corrections", en: "Fixes" }, [{ language: "zh-CN", text: "修复" }, { language: "en-US", text: "Fixes" }], ["fr"]],
    ["all keys unsupported", { fr: "Corrections", de: "Fehlerbehebungen" }, null, ["fr", "de"]],
  ] as const)("skips unsupported release-note languages without failing (%s)", async (_label, changelog, expectedNotes, skipped) => {
    const harness = await readyRelease();
    harness.sqlite.prepare("UPDATE releases SET changelog = ? WHERE id = 'release'").run(JSON.stringify(changelog));
    let notes: unknown = "unset";
    harness.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      promote: async (input, stream) => {
        notes = input.releaseNotes;
        const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
        return { ok: true, value: {
          edit_id: "edit-1", package_name: "build.raft.app", version_code: 42,
          track: "internal", sha256: sha(bytes), rollout_percent: 100, deobfuscation_files: [],
          release_notes_languages: (input.releaseNotes ?? []).map((note) => note.language),
        } };
      },
    });
    expect((await promoteInternal(harness)).status).toBe(200);
    expect(notes).toEqual(expectedNotes);
    const expectedSent = (expectedNotes ?? []).map((note) => note.language);
    expect(successPayload(harness).release_notes).toMatchObject({ present: true, sent: expectedSent, skipped: [...skipped], requested: expectedSent });
    expect(successPayload(harness).release_notes.reason).toBeUndefined();
  });

  it("sends no notes for a plain-text changelog and records why", async () => {
    const harness = await readyRelease();
    harness.sqlite.prepare("UPDATE releases SET changelog = 'Bug fixes' WHERE id = 'release'").run();
    let notes: unknown = "unset";
    harness.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      promote: async (input, stream) => {
        notes = input.releaseNotes;
        const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
        return { ok: true, value: {
          edit_id: "edit-1", package_name: "build.raft.app", version_code: 42,
          track: "internal", sha256: sha(bytes), rollout_percent: 100, deobfuscation_files: [], release_notes_languages: [],
        } };
      },
    });
    expect((await promoteInternal(harness)).status).toBe(200);
    expect(notes).toBeNull();
    expect(successPayload(harness).release_notes).toEqual({ present: false, reason: "changelog_not_localized" });
  });

  it("fails closed before any Play call when an attached mapping is not sealed", async () => {
    const harness = await readyRelease();
    attachSealedMapping(harness, { sealed: false });
    let calls = 0;
    harness.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      readTrackMaximum: async () => { calls++; return { ok: true, value: { max_version_code: 41 } }; },
      promote: async () => { calls++; throw new Error("must not call Play"); },
    });
    const res = await promoteInternal(harness);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: "gate_failed", gate: "immutable_binding", failure_code: "mapping_not_sealed" } });
    expect(calls).toBe(0);
  });

  it("reports why the adapter stopped when the promote RPC throws", async () => {
    const harness = await readyRelease();
    harness.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      readTrackMaximum: async () => ({ ok: true, value: { max_version_code: 41 } }),
      promote: async (_input, bundle) => {
        await bundle.cancel().catch(() => undefined);
        throw new Error("Worker exceeded CPU time limit.");
      },
    });
    const res = await promoteInternal(harness);
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ error: {
      code: "play_api_error",
      failure_code: "play_adapter_cpu_limit",
      message: "Play edit request failed: the Hands Play adapter was stopped by Cloudflare for exceeding its CPU time limit",
    } });
    const failed = harness.sqlite.prepare("SELECT verdict, payload_json FROM release_receipts WHERE kind='play-promotion'").get() as { verdict: string; payload_json: string };
    expect(failed.verdict).toBe("failed-closed");
    expect(failed.payload_json).toContain("play_adapter_cpu_limit");
    expect(failed.payload_json).not.toContain("exceeded CPU time limit");
  });

  it("fails closed with a receipt when stored mapping bytes were tampered", async () => {
    const harness = await readyRelease();
    attachSealedMapping(harness, { storedBytes: new TextEncoder().encode("tampered") });
    harness.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      promote: async () => { throw new Error("must not upload"); },
    });
    const res = await promoteInternal(harness);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: "gate_failed", gate: "immutable_binding" } });
    const failed = harness.sqlite.prepare("SELECT verdict, payload_json FROM release_receipts WHERE kind='play-promotion'").get() as { verdict: string; payload_json: string };
    expect(failed.verdict).toBe("failed-closed");
    expect(JSON.parse(failed.payload_json).result.failure_reason).toContain("mapping_object_size");
  });

  it("fails closed before any Play call when declared symbols are not sealed", async () => {
    const harness = await readyRelease("human", "publisher", 42, true);
    harness.sqlite.prepare(
      "UPDATE build_assets SET metadata_json = json_set(metadata_json, '$.upload_state', 'pending_upload') WHERE filetype='symbols'",
    ).run();
    let calls = 0;
    harness.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      readTrackMaximum: async () => { calls++; return { ok: true, value: { max_version_code: 41 } }; },
      promote: async () => { calls++; throw new Error("must not call Play"); },
    });
    const res = await harness.request("/api/apps/app/releases/release/distributions/play/promote", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ track: "internal", expected_revision: 1, approval: { note: "ship" } }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: "gate_failed", gate: "immutable_binding" } });
    expect(calls).toBe(0);
    expect(harness.sqlite.prepare("SELECT revision FROM releases WHERE id='release'").get()).toEqual({ revision: 1 });
    expect(harness.sqlite.prepare("SELECT COUNT(*) AS count FROM release_receipts WHERE kind='play-promotion'").get()).toEqual({ count: 0 });
  });

  it("fails closed with a receipt when stored symbols bytes were tampered", async () => {
    const harness = await readyRelease("human", "publisher", 42, true);
    const row = harness.sqlite.prepare("SELECT r2_key FROM build_assets WHERE filetype='symbols'").get() as { r2_key: string };
    harness.bucket.objects.set(row.r2_key, new TextEncoder().encode("tampered-longer-bytes"));
    let uploads = 0;
    harness.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      readTrackMaximum: async () => ({ ok: true, value: { max_version_code: 41 } }),
      promote: async () => { uploads++; throw new Error("must not upload"); },
    });
    const res = await harness.request("/api/apps/app/releases/release/distributions/play/promote", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ track: "internal", expected_revision: 1, approval: { note: "ship" } }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: "gate_failed", gate: "immutable_binding" } });
    expect(uploads).toBe(0);
    const failed = harness.sqlite.prepare(
      "SELECT verdict, payload_json FROM release_receipts WHERE kind='play-promotion'",
    ).get() as { verdict: string; payload_json: string };
    expect(failed.verdict).toBe("failed-closed");
    expect(JSON.parse(failed.payload_json).result).toMatchObject({ status: "failed-closed", failure_code: "immutable_binding" });
  });

  it("fails closed when streamed symbols bytes do not match the sealed identity", async () => {
    const harness = await readyRelease("human", "publisher", 42, true);
    const row = harness.sqlite.prepare("SELECT r2_key, size_bytes FROM build_assets WHERE filetype='symbols'").get() as { r2_key: string; size_bytes: number };
    const sameLengthDifferentBytes = new TextEncoder().encode("X".repeat(row.size_bytes));
    harness.bucket.objects.set(row.r2_key, sameLengthDifferentBytes);
    let seenSymbols = false;
    harness.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      readTrackMaximum: async () => ({ ok: true, value: { max_version_code: 41 } }),
      promote: async (_input, stream, symbolsStream) => {
        const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
        if (symbolsStream) {
          seenSymbols = true;
          await new Response(symbolsStream).arrayBuffer();
        }
        return { ok: true, value: {
          edit_id: "edit-1", package_name: "build.raft.app", version_code: 42,
          track: "internal", sha256: sha(bytes), rollout_percent: 100,
        } };
      },
    });
    const res = await harness.request("/api/apps/app/releases/release/distributions/play/promote", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ track: "internal", expected_revision: 1, approval: { note: "ship" } }),
    });
    expect(seenSymbols).toBe(true);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: "gate_failed", gate: "immutable_binding" } });
    const failed = harness.sqlite.prepare(
      "SELECT verdict, payload_json FROM release_receipts WHERE kind='play-promotion'",
    ).get() as { verdict: string; payload_json: string };
    expect(failed.verdict).toBe("failed-closed");
    expect(JSON.parse(failed.payload_json).result.failure_reason).toContain("symbols_actual");
    expect(harness.sqlite.prepare("SELECT COUNT(*) AS count FROM play_distribution_state WHERE track='internal' AND version_code=42").get()).toEqual({ count: 0 });
  });

  it("persists only the two known cause fields, even if the adapter returns more", async () => {
    // The receipt is durable and outward-facing, and validation upstream is not a
    // guarantee about what reaches it: a future adapter field must not ride in just
    // by being returned, and a malformed value must be dropped rather than stored.
    const harness = await readyRelease("human", "publisher", 42, true);
    harness.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      readTrackMaximum: async () => ({ ok: true, value: { max_version_code: 41 } }),
      promote: async (_input, stream, symbolsStream) => {
        await new Response(stream).arrayBuffer();
        if (symbolsStream) await new Response(symbolsStream).arrayBuffer();
        return { ok: false, error: {
          status: 502,
          code: "play_api_rejected",
          message: "Google Play API request failed with 400 (stage=update_track; reason=unspecified)",
          cause: {
            stage: "update_track",
            provider_cause: "MULTIPLE_COMPLETED",
            leaked_from_adapter: "must not reach the receipt",
            detail: "not-an-identifier at all!",
          },
        } };
      },
    });
    const res = await harness.request("/api/apps/app/releases/release/distributions/play/promote", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ track: "internal", expected_revision: 1, approval: { note: "ship" } }),
    });
    expect(res.status).toBe(502);
    const body = await res.json() as { error: { receipt_id: string } };
    const failed = harness.sqlite.prepare(
      "SELECT payload_json FROM release_receipts WHERE id=?",
    ).get(body.error.receipt_id) as { payload_json: string };
    const failedResult = JSON.parse(failed.payload_json).result as { failure_reason: string };
    const details = JSON.parse(failedResult.failure_reason.replace(/^play_api_error: /, ""));
    expect(details.cause).toEqual({ stage: "update_track", provider_cause: "MULTIPLE_COMPLETED" });
    const serialised = JSON.stringify(details);
    expect(serialised).not.toContain("must not reach the receipt");
    expect(serialised).not.toContain("not-an-identifier");
  });

  it.each([
    "play_upload_too_large", "play_upload_session_failed", "play_upload_interrupted", "play_upload_incomplete",
  ])("passes the adapter's mapping upload failure %s through as failure_code with a failed-closed receipt", async (failure) => {
    const harness = await readyRelease("human", "publisher", 42, true);
    harness.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      readTrackMaximum: async () => ({ ok: true, value: { max_version_code: 41 } }),
      promote: async (_input, stream, symbolsStream) => {
        await new Response(stream).arrayBuffer();
        if (symbolsStream) await new Response(symbolsStream).arrayBuffer();
        return { ok: false, error: {
          status: 502,
          code: failure,
          message: `adapter message (stage=upload_mapping; http_status=413)`,
          cause: { stage: "upload_mapping" },
        } };
      },
    });
    const res = await harness.request("/api/apps/app/releases/release/distributions/play/promote", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ track: "internal", expected_revision: 1, approval: { note: "ship" } }),
    });
    expect(res.status).toBe(502);
    const body = await res.json() as { error: { code: string; failure_code: string; receipt_id: string } };
    expect(body.error).toMatchObject({ code: "play_api_error", failure_code: failure, receipt_id: expect.any(String) });
    const failed = harness.sqlite.prepare(
      "SELECT verdict, payload_json FROM release_receipts WHERE id=?",
    ).get(body.error.receipt_id) as { verdict: string; payload_json: string };
    expect(failed.verdict).toBe("failed-closed");
    const failedResult = JSON.parse(failed.payload_json).result as { failure_code: string; failure_reason: string };
    expect(failedResult.failure_reason).toContain(failure);
    expect(harness.sqlite.prepare("SELECT COUNT(*) AS count FROM play_distribution_state WHERE track='internal' AND version_code=42").get()).toEqual({ count: 0 });
  });

  it("persists Google's per-field identifiers in the receipt and drops anything off-shape", async () => {
    const harness = await readyRelease("human", "publisher", 42, true);
    harness.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      readTrackMaximum: async () => ({ ok: true, value: { max_version_code: 41 } }),
      promote: async (_input, stream, symbolsStream) => {
        await new Response(stream).arrayBuffer();
        if (symbolsStream) await new Response(symbolsStream).arrayBuffer();
        return { ok: false, error: {
          status: 502,
          code: "play_upload_interrupted",
          message: "Google Play upload was interrupted and could not be resumed (stage=upload_mapping; http_status=400)",
          cause: {
            stage: "upload_mapping",
            provider_cause: "VERSION_CODE_CONFLICT",
            // The cause here was inferred from prose, not read from a structured
            // identifier -- exactly the case that produced this receipt. An out-of-vocabulary
            // value must be dropped rather than carried.
            cause_source: "message",
            cause_source_bogus: "free text",
            provider_identifiers: {
              status: "INVALID_ARGUMENT",
              http_code: 400,
              errors_reasons: ["apkNotFound", "prose with spaces"],
              details: [
                { type: "type.googleapis.com/google.rpc.ErrorInfo", reason: "APK_NOT_FOUND", domain: "androidpublisher.googleapis.com" },
                { type: "https://evil.example/x", reason: "more prose" },
              ],
              unexpected: "dropped",
            },
            unexpected_top: "dropped",
          },
        } };
      },
    });
    const res = await harness.request("/api/apps/app/releases/release/distributions/play/promote", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ track: "internal", expected_revision: 1, approval: { note: "ship" } }),
    });
    expect(res.status).toBe(502);
    const body = await res.json() as { error: { receipt_id: string } };
    const failed = harness.sqlite.prepare("SELECT payload_json FROM release_receipts WHERE id=?")
      .get(body.error.receipt_id) as { payload_json: string };
    const failedResult = JSON.parse(failed.payload_json).result as { failure_reason: string };
    const details = JSON.parse(failedResult.failure_reason.replace(/^play_api_error: /, ""));
    expect(details.cause).toEqual({
      stage: "upload_mapping",
      provider_cause: "VERSION_CODE_CONFLICT",
      cause_source: "message",
      provider_identifiers: {
        status: "INVALID_ARGUMENT",
        http_code: 400,
        errors_reasons: ["apkNotFound"],
        details: [{ type: "type.googleapis.com/google.rpc.ErrorInfo", reason: "APK_NOT_FOUND", domain: "androidpublisher.googleapis.com" }],
      },
    });
    expect(failedResult.failure_reason).not.toContain("prose");
    expect(failedResult.failure_reason).not.toContain("evil.example");
    expect(failedResult.failure_reason).not.toContain("dropped");
  });

  it("surfaces the adapter symbols rejection fail-closed with a receipt", async () => {
    const harness = await readyRelease("human", "publisher", 42, true);
    harness.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      readTrackMaximum: async () => ({ ok: true, value: { max_version_code: 41 } }),
      promote: async (_input, stream, symbolsStream) => {
        const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
        if (symbolsStream) await new Response(symbolsStream).arrayBuffer();
        return { ok: false, error: {
          status: 502,
          code: "play_api_rejected",
          message: "Google Play API request failed with 403 (stage=upload_symbols; reason=insufficientPermissions)",
          cause: { stage: "update_track", provider_cause: "MULTIPLE_COMPLETED", provider_http_status: 400,
            provider_message: "Track has more than one completed release. Contact owner@example.com" },
        } };
      },
    });
    const res = await harness.request("/api/apps/app/releases/release/distributions/play/promote", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ track: "internal", expected_revision: 1, approval: { note: "ship" } }),
    });
    expect(res.status).toBe(502);
    const body = await res.json() as { error: { code: string; message: string; receipt_id: string } };
    expect(body.error.code).toBe("play_api_error");
    expect(body.error.message).toContain("stage=upload_symbols");
    const failed = harness.sqlite.prepare(
      "SELECT verdict, payload_json FROM release_receipts WHERE id=?",
    ).get(body.error.receipt_id) as { verdict: string; payload_json: string };
    expect(failed.verdict).toBe("failed-closed");
    // The adapter's classified cause must reach the receipt: whoever triggers the
    // next failure can read it from the receipt instead of needing observability
    // scope on the adapter to fetch a log line.
    const failedResult = JSON.parse(failed.payload_json).result as { failure_code: string; failure_reason: string };
    expect(failedResult.failure_code).toBe("play_api_error");
    // `details` is serialised into failure_reason, which is what a reader actually gets.
    const details = JSON.parse(failedResult.failure_reason.replace(/^play_api_error: /, ""));
    expect(details).toMatchObject({ cause: { stage: "update_track", provider_cause: "MULTIPLE_COMPLETED" } });
    // What Google said reaches the caller and the receipt, re-redacted at this boundary.
    const said = { service: "google_play", http_status: 400, message: "Track has more than one completed release. Contact [redacted]" };
    expect((body.error as any).upstream).toEqual(said);
    expect(details.cause.upstream).toEqual(said);
    expect(failed.payload_json).not.toContain("owner@example.com");
  });

  it.each([{ max: 0, candidate: 11300001 }, { max: 41, candidate: 11300001 }])("accepts candidate $candidate above track max $max without consecutive numbering", async ({ max, candidate }) => {
    const h = await readyRelease("agent", "publisher", candidate);
    let uploads = 0;
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      readTrackMaximum: async () => ({ ok: true, value: { max_version_code: max } }),
      promote: async (_input, stream) => {
        uploads++;
        const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
        return { ok: true, value: { edit_id: "first-edit", package_name: "build.raft.app", version_code: candidate, track: "internal", sha256: sha(bytes), rollout_percent: 100 } };
      },
    });
    const res = await h.request("/api/apps/app/releases/release/distributions/play/promote", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ track: "internal", expected_revision: 1, approval: { note: "submit signed candidate" } }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ version_code: candidate, track: "internal" });
    expect(uploads).toBe(1);
  });

  it.each([{ max: 42, candidate: 42 }, { max: 43, candidate: 42 }, { max: 0, candidate: 2100000001 }])("rejects invalid Play candidate $candidate at track max $max before uploading", async ({ max, candidate }) => {
    const h = await readyRelease("agent", "publisher", candidate);
    let uploads = 0;
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      readTrackMaximum: async () => ({ ok: true, value: { max_version_code: max } }),
      promote: async () => { uploads++; throw new Error("must not upload"); },
    });
    const res = await h.request("/api/apps/app/releases/release/distributions/play/promote", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ track: "internal", expected_revision: 1, approval: { note: "submit" } }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { code: "version_conflict", gate: "version_code" } });
    expect(uploads).toBe(0);
    expect(h.sqlite.prepare("SELECT revision FROM releases WHERE id='release'").get()).toEqual({ revision: 1 });
  });

  it("rejects agent viewers before any Play call or promotion receipt", async () => {
    const h = await readyRelease("agent", "viewer");
    let calls = 0;
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      readTrackMaximum: async () => { calls++; return { ok: true, value: { max_version_code: 41 } }; },
      promote: async () => { calls++; throw new Error("must not call Play"); },
    });
    const denied = await h.request("/api/apps/app/releases/release/distributions/play/promote", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ track: "internal", expected_revision: 1, approval: { note: "ship" } }),
    });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ code: "INSUFFICIENT_APP_ROLE" });
    expect(calls).toBe(0);
    expect(h.sqlite.prepare("SELECT COUNT(*) AS count FROM release_receipts WHERE kind='play-promotion'").get()).toEqual({ count: 0 });
  });

  it.each(["acceptance", "revision", "note"] as const)("agent publisher cannot skip the %s gate", async (gate) => {
    const h = await readyRelease("agent");
    let calls = 0;
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      readTrackMaximum: async () => { calls++; return { ok: true, value: { max_version_code: 41 } }; },
      promote: async () => { calls++; throw new Error("must not call Play"); },
    });
    const body = { track: "internal", expected_revision: gate === "revision" ? 0 : 1, approval: { note: gate === "note" ? " " : "ship" } };
    if (gate === "acceptance") {
      h.sqlite.prepare(`INSERT INTO release_receipts
        (id, app_id, release_id, kind, verdict, artifact_id, artifact_sha256, artifact_size,
         package_name, source_commit, version_code, payload_json, created_by, created_at)
        SELECT 'agent-failed-acceptance', app_id, release_id, kind, 'fail', artifact_id, artifact_sha256,
          artifact_size, package_name, source_commit, version_code, '{}', 'tester', created_at+1
        FROM release_receipts WHERE kind='acceptance'`).run();
    }
    const denied = await h.request("/api/apps/app/releases/release/distributions/play/promote", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    expect(denied.status).toBe(gate === "revision" ? 409 : 400);
    expect(calls).toBe(0);
    expect(h.sqlite.prepare("SELECT COUNT(*) AS count FROM release_receipts WHERE kind='play-promotion'").get()).toEqual({ count: 0 });
  });

  it("rejects missing, disabled, unconfigured, and package-mismatched app bindings before any adapter call", async () => {
    const cases = [
      {
        mutate: (db: Database.Database) => db.prepare("DELETE FROM app_google_play_bindings WHERE app_id='app'").run(),
        status: 403,
        gate: "permission",
      },
      {
        mutate: (db: Database.Database) => db.prepare("UPDATE app_google_play_bindings SET enabled=0 WHERE app_id='app'").run(),
        status: 403,
        gate: "permission",
      },
      {
        mutate: (db: Database.Database) => db.exec("UPDATE app_google_play_bindings SET package_name=NULL, internal_track=NULL, closed_track=NULL, production_track=NULL, enabled=0, verification_state='stale', verified_at=NULL, credential_kind='authorized_user' WHERE app_id='app'"),
        status: 403,
        gate: "permission",
      },
      {
        mutate: (db: Database.Database) => db.prepare("UPDATE app_google_play_bindings SET package_name='other.package' WHERE app_id='app'").run(),
        status: 400,
        gate: "immutable_binding",
      },
    ];
    for (const fixture of cases) {
      const harness = await readyRelease();
      let adapterCalls = 0;
      harness.env.PLAY_RELEASE_SERVICE = playAdapterStub({
        readTrackMaximum: async () => {
          adapterCalls += 1;
          return { ok: true, value: { max_version_code: 41 } };
        },
      });
      fixture.mutate(harness.sqlite);
      const response = await harness.request("/api/apps/app/releases/release/distributions/play/promote", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ track: "internal", expected_revision: 1, approval: { note: "approved" } }),
      });
      expect(response.status).toBe(fixture.status);
      expect(await response.json()).toMatchObject({ error: { gate: fixture.gate } });
      expect(adapterCalls).toBe(0);
      expect(harness.sqlite.prepare("SELECT revision FROM releases WHERE id='release'").get()).toEqual({ revision: 1 });
    }
  });

  it("returns edit_conflict without calling Play and never retries", async () => {
    const harness = await readyRelease();
    let calls = 0;
    harness.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      readTrackMaximum: async () => {
        calls += 1;
        return { ok: true, value: { max_version_code: 41 } };
      },
    });
    harness.sqlite.prepare(`INSERT INTO play_edit_locks
      (app_id, package_name, release_id, operation_id, acquired_by, acquired_at)
      VALUES ('app', 'build.raft.app', 'release', 'other', 'other', ?)`).run(Date.now());
    const response = await harness.request("/api/apps/app/releases/release/distributions/play/promote", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ track: "internal", expected_revision: 1, approval: { note: "approved" } }),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "edit_conflict", gate: "edit_lock" } });
    expect(calls).toBe(0);
  });

  it("returns edit_conflict while a store listing push holds the package's Play edit", async () => {
    const harness = await readyRelease();
    let calls = 0;
    harness.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      readTrackMaximum: async () => {
        calls += 1;
        return { ok: true, value: { max_version_code: 41 } };
      },
    });
    harness.sqlite.prepare(`INSERT INTO play_store_listing_locks
      (app_id, package_name, operation_id, acquired_by, acquired_at)
      VALUES ('app', 'build.raft.app', 'listing-op', 'other', ?)`).run(Date.now());
    const response = await promoteInternal(harness);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "edit_conflict", gate: "edit_lock" } });
    expect(calls).toBe(0);
    expect(harness.sqlite.prepare("SELECT COUNT(*) AS n FROM play_edit_locks").get()).toEqual({ n: 0 });
  });

  it("reclaims a Play edit lock left behind by a cancelled request, but not a live one", async () => {
    const successfulPromote: PlayAdapter["promote"] = async (_input, stream) => {
      const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
      return { ok: true, value: {
        edit_id: "edit-1", package_name: "build.raft.app", version_code: 42,
        track: "internal", sha256: sha(bytes), rollout_percent: 100,
      } };
    };
    const lockAt = async (ageMs: number) => {
      const harness = await readyRelease();
      harness.env.PLAY_RELEASE_SERVICE = playAdapterStub({ promote: successfulPromote });
      harness.sqlite.prepare(`INSERT INTO play_edit_locks
        (app_id, package_name, release_id, operation_id, acquired_by, acquired_at)
        VALUES ('app', 'build.raft.app', 'release', 'cancelled-op', 'other', ?)`).run(Date.now() - ageMs);
      return { harness, response: await promoteInternal(harness) };
    };

    const live = await lockAt(PLAY_EDIT_LOCK_STALE_MS - 60_000);
    expect(live.response.status).toBe(409);
    expect(await live.response.json()).toMatchObject({ error: { code: "edit_conflict", gate: "edit_lock" } });
    expect(live.harness.sqlite.prepare("SELECT operation_id FROM play_edit_locks").all()).toEqual([{ operation_id: "cancelled-op" }]);

    const stale = await lockAt(PLAY_EDIT_LOCK_STALE_MS + 60_000);
    expect(stale.response.status).toBe(200);
    expect(stale.harness.sqlite.prepare("SELECT COUNT(*) AS n FROM play_edit_locks").get()).toEqual({ n: 0 });
    expect(stale.harness.sqlite.prepare("SELECT verdict, track FROM release_receipts WHERE kind='play-promotion'").get())
      .toEqual({ verdict: "success", track: "internal" });
  });

  it("keeps a promote running past a client disconnect so the receipt and lock release still land", async () => {
    const harness = await readyRelease();
    const registered: Promise<unknown>[] = [];
    let registeredAtPlayCall = -1;
    let commitOnPlay!: () => void;
    const committed = new Promise<void>((resolve) => { commitOnPlay = resolve; });
    harness.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      promote: async (_input, stream) => {
        registeredAtPlayCall = registered.length;
        const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
        await committed;
        return { ok: true, value: {
          edit_id: "edit-late", package_name: "build.raft.app", version_code: 42,
          track: "internal", sha256: sha(bytes), rollout_percent: 100,
        } };
      },
    });
    const originalWaitUntil = executionContext.waitUntil;
    executionContext.waitUntil = (promise: Promise<unknown>) => { registered.push(promise); };
    try {
      // The client goes away: nobody awaits the response. Only the work handed to
      // waitUntil is allowed to keep running, which is what the platform does too.
      void promoteInternal(harness);
      for (let i = 0; i < 50 && registeredAtPlayCall < 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
      expect(registeredAtPlayCall).toBeGreaterThan(0);
      const heldAcrossDisconnect = registered.slice(0, registeredAtPlayCall);
      commitOnPlay();
      await Promise.all(heldAcrossDisconnect);
      expect(harness.sqlite.prepare("SELECT verdict, play_edit_id FROM release_receipts WHERE kind='play-promotion'").get())
        .toEqual({ verdict: "success", play_edit_id: "edit-late" });
      expect(harness.sqlite.prepare("SELECT track, last_edit_id FROM play_distribution_state").get())
        .toEqual({ track: "internal", last_edit_id: "edit-late" });
      expect(harness.sqlite.prepare("SELECT COUNT(*) AS n FROM play_edit_locks").get()).toEqual({ n: 0 });
    } finally {
      executionContext.waitUntil = originalWaitUntil;
    }
  });

  it("returns typed play_api_error before revision reserve for malformed track JSON", async () => {
    const harness = await readyRelease();
    harness.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      readTrackMaximum: async () => ({ ok: true, value: { max_version_code: Number.NaN } }),
    });
    const response = await harness.request("/api/apps/app/releases/release/distributions/play/promote", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ track: "internal", expected_revision: 1, approval: { note: "approved" } }),
    });
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: { code: "play_api_error", receipt_id: null } });
    expect(harness.sqlite.prepare("SELECT revision FROM releases WHERE id='release'").get()).toEqual({ revision: 1 });
    expect(harness.sqlite.prepare("SELECT COUNT(*) AS count FROM release_receipts WHERE kind='play-promotion'").get())
      .toEqual({ count: 0 });
  });

  it("returns typed play_api_error before reserve when the track request rejects", async () => {
    const harness = await readyRelease();
    harness.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      readTrackMaximum: async () => { throw new Error("adapter unavailable"); },
    });
    const response = await harness.request("/api/apps/app/releases/release/distributions/play/promote", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ track: "internal", expected_revision: 1, approval: { note: "approved" } }),
    });
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: { code: "play_api_error", receipt_id: null } });
    expect(harness.sqlite.prepare("SELECT revision FROM releases WHERE id='release'").get()).toEqual({ revision: 1 });
  });

  it("records failed-closed after reserve when Play edit readback is malformed", async () => {
    const harness = await readyRelease();
    harness.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      readTrackMaximum: async () => ({ ok: true, value: { max_version_code: 41 } }),
      promote: async () => ({ ok: true, value: null }),
    } as unknown as Partial<PlayAdapter>);
    const response = await harness.request("/api/apps/app/releases/release/distributions/play/promote", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ track: "internal", expected_revision: 1, approval: { note: "approved" } }),
    });
    expect(response.status).toBe(502);
    const failure = await response.json() as { error: { code: string; receipt_id: string } };
    expect(failure.error).toMatchObject({ code: "play_api_error" });
    expect(failure.error.receipt_id).toBeTruthy();
    expect(harness.sqlite.prepare("SELECT revision FROM releases WHERE id='release'").get()).toEqual({ revision: 2 });
    expect(harness.sqlite.prepare("SELECT verdict, id FROM release_receipts WHERE kind='play-promotion'").get())
      .toEqual({ verdict: "failed-closed", id: failure.error.receipt_id });
  });

  it("records failed-closed after reserve when the Play edit request rejects", async () => {
    const harness = await readyRelease();
    harness.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      readTrackMaximum: async () => ({ ok: true, value: { max_version_code: 41 } }),
      promote: async () => { throw new Error("adapter unavailable"); },
    });
    const response = await harness.request("/api/apps/app/releases/release/distributions/play/promote", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ track: "internal", expected_revision: 1, approval: { note: "approved" } }),
    });
    expect(response.status).toBe(502);
    const failure = await response.json() as { error: { code: string; receipt_id: string } };
    expect(failure.error).toMatchObject({ code: "play_api_error" });
    expect(failure.error.receipt_id).toBeTruthy();
    expect(harness.sqlite.prepare("SELECT revision FROM releases WHERE id='release'").get()).toEqual({ revision: 2 });
    expect(harness.sqlite.prepare("SELECT verdict, id FROM release_receipts WHERE kind='play-promotion'").get())
      .toEqual({ verdict: "failed-closed", id: failure.error.receipt_id });
  });

  it("fails before Play when the latest acceptance does not pass", async () => {
    const harness = await readyRelease();
    harness.sqlite.prepare("UPDATE releases SET revision = 2 WHERE id = 'release'").run();
    harness.sqlite.prepare(`INSERT INTO release_receipts
      (id, app_id, release_id, kind, verdict, artifact_id, artifact_sha256,
       artifact_size, package_name, source_commit, version_code, payload_json,
       created_by, created_at)
      SELECT '!later-fail', app_id, release_id, kind, 'fail', artifact_id,
             artifact_sha256, artifact_size, package_name, source_commit,
             version_code, '{}', 'human', created_at
      FROM release_receipts WHERE kind = 'acceptance'`).run();
    const response = await harness.request("/api/apps/app/releases/release/distributions/play/promote", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ track: "internal", expected_revision: 2, approval: { note: "approved" } }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { gate: "acceptance_receipt" } });
  });

  it("derives Hands distribution state from the latest appended acceptance", async () => {
    const harness = await readyRelease();
    let distributions = await (await harness.request(
      "/api/apps/app/releases/release/distributions",
    )).json() as { distributions: Array<{ provider: string; state: string }> };
    expect(distributions.distributions).toContainEqual({ provider: "hands", state: "accepted" });

    const existing = harness.sqlite.prepare(
      "SELECT * FROM release_receipts WHERE kind = 'acceptance'",
    ).get() as Record<string, unknown>;
    harness.sqlite.prepare(`INSERT INTO release_receipts
      (id, app_id, release_id, kind, verdict, artifact_id, artifact_sha256,
       artifact_size, package_name, source_commit, version_code, payload_json,
       created_by, created_at)
      VALUES ('!later-fail', ?, ?, 'acceptance', 'fail', ?, ?, ?, ?, ?, ?, '{}', 'human', ?)`)
      .run(
        existing.app_id, existing.release_id, existing.artifact_id,
        existing.artifact_sha256, existing.artifact_size, existing.package_name,
        existing.source_commit, existing.version_code, existing.created_at,
      );
    distributions = await (await harness.request(
      "/api/apps/app/releases/release/distributions",
    )).json() as { distributions: Array<{ provider: string; state: string }> };
    expect(distributions.distributions).toContainEqual({ provider: "hands", state: "not-accepted" });
  });

  it("records complete acceptance provenance for either sealed Android asset", async () => {
    const harness = await readyRelease();
    const acceptancePayload = JSON.parse(String((harness.sqlite.prepare(
      "SELECT payload_json FROM release_receipts WHERE kind='acceptance' ORDER BY rowid LIMIT 1",
    ).get() as { payload_json: string }).payload_json));
    expect(acceptancePayload).toMatchObject({
      schema_version: 1,
      kind: "acceptance",
      artifact: { type: "aab", sha256: sha(harness.aab), version_name: "1.2.3", version_code: 42 },
      source: { repo: "botiverse/mobile", sha: COMMIT, ci_run_id: "123" },
      signing: { upload_key_cert_sha256: A },
      hands_acceptance: { verdict: "pass", matrix_ref: "matrix://android/p0/1" },
      result: { status: "success" },
    });

    const apkAsset = harness.declared.artifacts.find((artifact) => artifact.kind === "apk")!;
    const response = await harness.request("/api/apps/app/releases/release/receipts/acceptance", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        artifact_id: apkAsset.asset_id,
        verdict: "pass",
        matrix_ref: "matrix://android/apk/1",
        expected_revision: 1,
      }),
    });
    expect(response.status).toBe(201);
    const apkPayload = JSON.parse(String((harness.sqlite.prepare(
      "SELECT payload_json FROM release_receipts WHERE artifact_id = ? ORDER BY rowid DESC LIMIT 1",
    ).get(apkAsset.asset_id) as { payload_json: string }).payload_json));
    expect(apkPayload.artifact.type).toBe("apk");
  });
});

describe("Google Play track discovery routes", () => {
  async function seed(harness: ReturnType<typeof googlePlayBindingHarness>) {
    await storeGooglePlayBinding(harness.env.DB, { appId: "app", packageName: null, tracks: null,
      credential: { type: "authorized_user", client_id: "client", client_secret: "private-secret", refresh_token: "private-refresh", client_email: "human@example.com" },
      actor: "test", keyringJson: harness.env.PLAY_CRED_ENC_KEYS, activeKeyVersion: "v1" });
  }
  const path = "/api/apps/app/google-play-binding/tracks";
  const input = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ package_name: "build.raft.app" }) };
  it("uses the saved OAuth before configuration, returns only actual tracks and leaves the binding unconfigured", async () => {
    const h = googlePlayBindingHarness("admin"); await seed(h);
    const response = await h.request(path, input);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ package_name: "build.raft.app", tracks: ["alpha", "internal", "production"] });
    expect(h.sqlite.prepare("SELECT package_name, enabled FROM app_google_play_bindings WHERE app_id='app'").get()).toEqual({ package_name: null, enabled: 0 });
  });
  it("denies publishers and cross-app access before calling Play", async () => {
    const h = googlePlayBindingHarness("publisher");
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub({ listTracks: async () => { throw new Error("must not be called"); } });
    expect((await h.request(path, input)).status).toBe(403);
    expect((await h.request(path.replace('/app/', '/other/'), input)).status).toBe(403);
  });
  it("rejects an adapter identity mismatch and never returns credential material", async () => {
    const h = googlePlayBindingHarness("admin"); await seed(h);
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub({ listTracks: async () => ({ ok: true, value: { client_email: "other@example.com", package_name: "build.other", tracks: ["alpha"] } }) });
    const response = await h.request(path, input);
    expect(response.status).toBe(502);
    const text = await response.text(); expect(text).toContain("PLAY_BINDING_MISMATCH"); expect(text).not.toContain("private-refresh");
  });
  it("does not return discovery from a credential removed during the request", async () => {
    const h = googlePlayBindingHarness("admin"); await seed(h);
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub({ listTracks: async (input) => {
      h.sqlite.prepare("DELETE FROM app_google_play_bindings WHERE app_id='app'").run();
      return { ok: true, value: { client_email: input.credential.client_email, package_name: input.packageName, tracks: ["alpha"] } };
    } });
    expect((await h.request(path, input)).status).toBe(409);
  });
  it("rejects malformed body without requiring a connection", async () => {
    const h = googlePlayBindingHarness("admin");
    expect((await h.request(path, { ...input, body: "null" })).status).toBe(400);
  });
});

import { observePlayRelease, pollGooglePlayReleases } from "../src/lib/play_release_poll";
import { handleGetPlayReviewStatus } from "../src/routes/play_review_status";
function notificationSubscriptions(sql: Database.Database) {
  sql.exec(`INSERT INTO organizations(id,slug,name,external_id,created_at) VALUES('org','org','Org','org',0);
    UPDATE apps SET org_id='org' WHERE id='app';
    INSERT INTO apps(id,slug,name,platform,created_at,org_id) VALUES('other','other','Other','android',0,'org');`);
  for (const [id, app, enabled] of [["match", "app", 1], ["org", null, 1], ["other", "other", 1], ["disabled", "app", 0]])
    sql.prepare(`INSERT INTO webhooks(id,org_id,app_id,url,enabled,events_json,secret,created_by,created_at,updated_at)
      VALUES(?,'org',?,'https://receiver.example',?,'["google_play:submission_succeeded","google_play:submission_failed","google_play:release_state_changed"]','secret','human',0,0)`).run(id, app, enabled);
}
const stateSummary = { releaseName: "1.2.3", track: "qa", activeArtifacts: [{ versionCode: 42 }], releaseLifecycleState: "RELEASE_LIFECYCLE_STATE_IN_REVIEW" };
describe("durable Google Play notifications", () => {
  it("carries only whitelisted Play failure diagnostics from the receipt to the outbox", async () => {
    const h = await readyRelease(); notificationSubscriptions(h.sqlite);
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub({ promote: async (_input, stream) => {
      await new Response(stream).arrayBuffer();
      return { ok: false, error: { code: "play_api_rejected", status: 502, message: "secret provider text",
        cause: { stage: "commit_edit", provider_cause: "EDIT_IN_REVIEW", cause_source: "structured",
          provider_identifiers: { http_code: 400, details: [
            { reason: "CHANGES_ALREADY_IN_REVIEW", domain: "googleapis.com", metadata: "secret metadata" },
            { reason: "secret_unknown_identifier" },
          ] }, raw_message: "secret provider text" } } };
    } });
    const response = await h.request("/api/apps/app/releases/release/distributions/play/promote", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ track: "internal", expected_revision: 1, approval: { note: "test" } }),
    });
    expect(response.status).toBe(502);
    const row = h.sqlite.prepare("SELECT payload_json FROM webhook_deliveries WHERE webhook_id='match'").get() as { payload_json: string };
    const payload = JSON.parse(row.payload_json).payload;
    expect(payload).toMatchObject({ reason: "play_api_error", play_failure_cause: "EDIT_IN_REVIEW",
      play_failure_cause_source: "structured", play_failure_reason: "CHANGES_ALREADY_IN_REVIEW" });
    expect(row.payload_json).not.toContain("secret provider text");
    expect(row.payload_json).not.toContain("secret metadata");
    expect(row.payload_json).not.toContain("secret_unknown_identifier");
  });
  it.each([true, false])("atomically records actual submission (%s) and isolates subscribers", async success => {
    const h = await readyRelease(); notificationSubscriptions(h.sqlite);
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub({ promote: async (_input, stream) => {
      const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
      return success ? { ok: true, value: { edit_id: "edit", package_name: "build.raft.app", version_code: 42, track: "internal", sha256: sha(bytes), rollout_percent: 100 } }
        : { ok: false, error: { code: "play_api_unavailable", status: 502, message: "failed" } };
    } });
    const response = await h.request("/api/apps/app/releases/release/distributions/play/promote", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ track: "internal", expected_revision: 1, approval: { note: "test" } }) });
    expect(response.status).toBe(success ? 200 : 502);
    const rows = h.sqlite.prepare("SELECT webhook_id,payload_json FROM webhook_deliveries ORDER BY webhook_id").all() as Array<{ webhook_id: string; payload_json: string }>;
    expect(rows.map(r => r.webhook_id)).toEqual(["match", "org"]);
    expect(JSON.parse(rows[0]!.payload_json)).toMatchObject({ org_id: "org", event: success ? "google_play:submission_succeeded" : "google_play:submission_failed", payload: {
      app: { slug: "raft-android" }, version: "1.2.3", version_code: 42, track: "internal",
      state: success ? "SUBMISSION_SUCCEEDED" : "SUBMISSION_FAILED" } });
    expect(h.sqlite.prepare("SELECT count(*) n FROM release_receipts WHERE kind='play-promotion'").get()).toEqual({ n: 1 });
  });
  it("dedupes snapshots and changes, with raw state and exact version/track", async () => {
    const h = await readyRelease(); notificationSubscriptions(h.sqlite);
    const b = h.sqlite.prepare("SELECT updated_at FROM app_google_play_bindings").get() as { updated_at: number };
    await observePlayRelease(h.env.DB, "app", "build.raft.app", "qa", stateSummary, 42, b.updated_at, 1);
    await observePlayRelease(h.env.DB, "app", "build.raft.app", "qa", stateSummary, 42, b.updated_at, 2);
    const changed = { ...stateSummary, releaseLifecycleState: "RELEASE_LIFECYCLE_STATE_PUBLISHED" };
    await observePlayRelease(h.env.DB, "app", "build.raft.app", "qa", changed, 42, b.updated_at, 3);
    expect(h.sqlite.prepare("SELECT count(*) n FROM webhook_deliveries").get()).toEqual({ n: 4 });
    const rows = h.sqlite.prepare("SELECT payload_json FROM webhook_deliveries WHERE webhook_id='match' ORDER BY created_at").all() as Array<{ payload_json: string }>;
    expect(JSON.parse(rows[0]!.payload_json).payload).toMatchObject({ observation: "initial_snapshot", observation_display: "首次查询快照（不是刚发生的审核变化）", previous_state: null });
    expect(JSON.parse(rows[1]!.payload_json).payload).toMatchObject({ observation: "transition", observation_display: "状态变化", previous_state: stateSummary.releaseLifecycleState, state: changed.releaseLifecycleState });
  });
  it("concurrent polls write once, and a late older response cannot reverse a newer observation", async () => {
    const h = await readyRelease(); notificationSubscriptions(h.sqlite);
    const b = h.sqlite.prepare("SELECT updated_at FROM app_google_play_bindings").get() as { updated_at: number };
    await Promise.all([1, 2].map(() => observePlayRelease(h.env.DB, "app", "build.raft.app", "qa", stateSummary, 42, b.updated_at, 10)));
    expect(h.sqlite.prepare("SELECT count(*) n FROM webhook_deliveries").get()).toEqual({ n: 2 });
    const newer = { ...stateSummary, releaseLifecycleState: "RELEASE_LIFECYCLE_STATE_APPROVED_NOT_PUBLISHED" };
    await observePlayRelease(h.env.DB, "app", "build.raft.app", "qa", newer, 42, b.updated_at, 20);
    await observePlayRelease(h.env.DB, "app", "build.raft.app", "qa", stateSummary, 42, b.updated_at, 15);
    expect(h.sqlite.prepare("SELECT state,revision FROM google_play_release_observations").get()).toEqual({ state: newer.releaseLifecycleState, revision: 2 });
    expect(h.sqlite.prepare("SELECT count(*) n FROM webhook_deliveries").get()).toEqual({ n: 4 });
  });
  it("rolls back failed outbox writes and discards responses after binding revocation", async () => {
    const h = await readyRelease(); notificationSubscriptions(h.sqlite);
    const b = h.sqlite.prepare("SELECT updated_at FROM app_google_play_bindings").get() as { updated_at: number };
    h.sqlite.exec("CREATE TRIGGER fail_delivery BEFORE INSERT ON webhook_deliveries BEGIN SELECT RAISE(ABORT,'outbox unavailable'); END");
    await expect(observePlayRelease(h.env.DB, "app", "build.raft.app", "qa", stateSummary, 42, b.updated_at, 1)).rejects.toThrow("outbox unavailable");
    expect(h.sqlite.prepare("SELECT count(*) n FROM google_play_release_observations").get()).toEqual({ n: 0 });
    h.sqlite.exec("DROP TRIGGER fail_delivery; UPDATE app_google_play_bindings SET enabled=0,updated_at=updated_at+1");
    await observePlayRelease(h.env.DB, "app", "build.raft.app", "qa", stateSummary, 42, b.updated_at, 2);
    expect(h.sqlite.prepare("SELECT count(*) n FROM webhook_deliveries").get()).toEqual({ n: 0 });
  });
  it("rejects a prior connection's response after reconnect while the binding remains enabled and verified", async () => {
    const h = await readyRelease(); notificationSubscriptions(h.sqlite);
    const b = h.sqlite.prepare("SELECT updated_at FROM app_google_play_bindings").get() as { updated_at: number };
    h.sqlite.exec("UPDATE app_google_play_bindings SET updated_at=updated_at+1");
    await observePlayRelease(h.env.DB, "app", "build.raft.app", "qa", stateSummary, 42, b.updated_at, 1);
    expect(h.sqlite.prepare("SELECT count(*) n FROM google_play_release_observations").get()).toEqual({ n: 0 });
    expect(h.sqlite.prepare("SELECT count(*) n FROM webhook_deliveries").get()).toEqual({ n: 0 });
  });
  it("does not skip the next cron slot when its invocation arrives slightly earlier", async () => {
    const h = await readyRelease(); let calls = 0;
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub({ listReleaseStates: async () => {
      calls++; return { ok: true, value: [] };
    } });
    // One read per app every hour, anchored to the five-minute cron slot.
    await pollGooglePlayReleases(h.env, 300_611); expect(calls).toBe(4);
    await pollGooglePlayReleases(h.env, 600_373); expect(calls).toBe(4);
    await pollGooglePlayReleases(h.env, 3_600_373); expect(calls).toBe(4);
    await pollGooglePlayReleases(h.env, 3_900_373); expect(calls).toBe(8);
    await pollGooglePlayReleases(h.env, 3_900_611); expect(calls).toBe(8);
  });
  it("stops reading for the round on an exhausted quota, without retrying or alerting", async () => {
    const h = await readyRelease(); let calls = 0;
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub({ listReleaseStates: async () => {
      calls++; return { ok: false, error: { status: 503, code: "play_quota_exceeded", message: "quota" } };
    } });
    await pollGooglePlayReleases(h.env, 1000);
    expect(calls).toBe(1);
    expect(h.sqlite.prepare("SELECT count(*) n FROM google_play_access_state").get()).toEqual({ n: 0 });
    // Google's count may include calls Hands did not make: nothing reads again before the reset (00:10).
    expect(h.sqlite.prepare("SELECT used, exhausted_until FROM upstream_quota_usage").get()).toEqual({ used: 4, exhausted_until: 600_000 });
    expect(h.sqlite.prepare("SELECT next_poll_at FROM google_play_poll_schedule").get()).toEqual({ next_poll_at: 660_000 });
  });
  it("polls enabled bindings only, retains state on API failure, and respects schedule", async () => {
    const h = await readyRelease(); notificationSubscriptions(h.sqlite); let calls = 0;
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub({ listReleaseStates: async input => {
      calls++;
      return input.handsTrack === "internal" ? { ok: true, value: [stateSummary] }
        : { ok: false, error: { status: 403, code: "play_api_rejected", message: "not authorized" } };
    } });
    // Four tracks (internal, closed, open testing, production). The round pays
    // for all four up front, which is the whole background tier, so a refused
    // read gets no retry: the ledger has no room for it.
    await pollGooglePlayReleases(h.env, 1000); expect(calls).toBe(4);
    expect(h.sqlite.prepare("SELECT used FROM upstream_quota_usage WHERE scope_key='build.raft.app'").get()).toEqual({ used: 4 });
    expect(h.sqlite.prepare("SELECT count(*) n FROM google_play_release_observations").get()).toEqual({ n: 1 });
    await pollGooglePlayReleases(h.env, 2000); expect(calls).toBe(4);
    h.sqlite.exec("UPDATE app_google_play_bindings SET enabled=0");
    await pollGooglePlayReleases(h.env, 400000); expect(calls).toBe(4);
  });
  it("retries a refused read once when the background tier still has room", async () => {
    const h = await readyRelease(); const reads: string[] = [];
    // closed shares the internal Play track: three distinct tracks leave one call of room.
    h.sqlite.exec("UPDATE app_google_play_bindings SET closed_track=internal_track");
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub({ listReleaseStates: async (input) => {
      reads.push(input.handsTrack);
      return input.handsTrack === "internal" ? { ok: true, value: [] }
        : { ok: false, error: { status: 403, code: "play_api_rejected", message: "not authorized" } };
    } });
    await pollGooglePlayReleases(h.env, 1000);
    expect(reads).toEqual(["internal", "open", "open", "production"]);
    expect(h.sqlite.prepare("SELECT used FROM upstream_quota_usage").get()).toEqual({ used: 4 });
  });
  it("skips an app whose budget is used up, without alerting, and polls it again after the reset", async () => {
    const h = await readyRelease(); let calls = 0;
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub({ listReleaseStates: async () => { calls++; return { ok: true, value: [] }; } });
    const now = Date.UTC(2026, 10, 22, 13, 20);
    const windowStart = Date.UTC(2026, 10, 22, 13, 10);
    // Interactive reads already spent five of this hour's twelve calls.
    h.sqlite.prepare(`INSERT INTO upstream_quota_usage (quota_key, scope_key, window_start, used, exhausted_until, updated_at)
      VALUES ('google_play:tracks.releases.list', 'build.raft.app', ?, 5, NULL, ?)`).run(windowStart, now);
    await pollGooglePlayReleases(h.env, now);
    expect(calls).toBe(0);
    expect(h.sqlite.prepare("SELECT used FROM upstream_quota_usage").get()).toEqual({ used: 5 });
    expect(h.sqlite.prepare("SELECT count(*) n FROM google_play_access_state").get()).toEqual({ n: 0 });
    expect(h.sqlite.prepare("SELECT next_poll_at FROM google_play_poll_schedule WHERE app_id='app'").get())
      .toEqual({ next_poll_at: windowStart + 3_600_000 + 60_000 });
    await pollGooglePlayReleases(h.env, windowStart + 3_600_000 + 60_000);
    expect(calls).toBe(4);
  });
});

describe("Play promote with changes_not_sent_for_review, then send-for-review", () => {
  type Harness = Awaited<ReturnType<typeof readyRelease>>;
  const json = { "content-type": "application/json" };

  function promoteStub(seen: { input?: Record<string, unknown> }, extra: Record<string, unknown> = {}) {
    return playAdapterStub({
      promote: async (input, stream) => {
        seen.input = input as unknown as Record<string, unknown>;
        const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
        return { ok: true, value: {
          edit_id: "edit-1", package_name: "build.raft.app", version_code: 42, track: "production",
          sha256: sha(bytes), rollout_percent: 100, ...extra,
        } };
      },
    });
  }

  function promoteProduction(h: Harness, body: Record<string, unknown> = {}) {
    return h.request("/api/apps/app/releases/release/distributions/play/promote", {
      method: "POST", headers: json,
      body: JSON.stringify({ track: "production", expected_revision: 1, approval: { note: "upload 1.17.0" }, ...body }),
    });
  }

  function sendForReview(h: Harness, body: Record<string, unknown> = {}) {
    return h.request("/api/apps/app/releases/release/distributions/play/send-for-review", {
      method: "POST", headers: json,
      body: JSON.stringify({ track: "production", expected_revision: 2, approval: { note: "1.16.1 review done" }, ...body }),
    });
  }

  function receipts(h: Harness) {
    return (h.sqlite.prepare(
      "SELECT action, verdict, track, play_edit_id, payload_json FROM release_receipts WHERE kind='play-promotion' ORDER BY rowid",
    ).all() as Array<{ action: string; verdict: string; track: string; play_edit_id: string | null; payload_json: string }>)
      .map((row) => ({ ...row, payload: JSON.parse(row.payload_json) }));
  }

  async function uploadedNotSent(principal: "human" | "agent" = "human"): Promise<Harness> {
    const h = await readyRelease(principal);
    h.env.PLAY_RELEASE_SERVICE = promoteStub({}, { changes_not_sent_for_review: true });
    expect((await promoteProduction(h, { changes_not_sent_for_review: true })).status).toBe(200);
    return h;
  }

  const sendValue = (overrides: Record<string, unknown> = {}) => ({
    edit_id: "edit-9", package_name: "build.raft.app", version_code: 42, track: "production" as const,
    play_track: "production", sha256: sha(new TextEncoder().encode("exact-aab")),
    track_release: { status: "completed", user_fraction: null },
    commit: { changes_in_review_behavior: "ERROR_IF_IN_REVIEW" as const, changes_not_sent_for_review: false as const },
    lifecycle_before: "RELEASE_LIFECYCLE_STATE_NOT_SENT_FOR_REVIEW",
    lifecycle_after: "RELEASE_LIFECYCLE_STATE_IN_REVIEW",
    ...overrides,
  });

  it("default promote sends no flag to the adapter, records review.requested=true, and keeps the response shape", async () => {
    const h = await readyRelease();
    const seen: { input?: Record<string, unknown> } = {};
    h.env.PLAY_RELEASE_SERVICE = promoteStub(seen);
    const response = await promoteProduction(h);
    expect(response.status).toBe(200);
    const body = await response.json() as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["edit_id", "receipt_id", "revision", "track", "version_code"]);
    expect("changesNotSentForReview" in seen.input!).toBe(false);
    expect(receipts(h)[0]!.payload.review).toEqual({ requested: true, changes_not_sent_for_review: false });
  });

  it("promote with changes_not_sent_for_review threads the flag and records review.requested=false", async () => {
    const h = await readyRelease();
    notificationSubscriptions(h.sqlite);
    const seen: { input?: Record<string, unknown> } = {};
    h.env.PLAY_RELEASE_SERVICE = promoteStub(seen, { changes_not_sent_for_review: true });
    const response = await promoteProduction(h, { changes_not_sent_for_review: true });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ edit_id: "edit-1", review: { requested: false, changes_not_sent_for_review: true } });
    expect(seen.input).toMatchObject({ handsTrack: "production", changesNotSentForReview: true });
    const [receipt] = receipts(h);
    expect(receipt).toMatchObject({ action: "promote", verdict: "success", track: "production" });
    expect(receipt!.payload.review).toEqual({ requested: false, changes_not_sent_for_review: true });
    const delivery = h.sqlite.prepare("SELECT payload_json FROM webhook_deliveries WHERE webhook_id='match'").get() as { payload_json: string };
    expect(JSON.parse(delivery.payload_json).payload).toMatchObject({ action: "promote", review_requested: false });
  });

  describe("cancel_in_review_version_codes", () => {
    const inReview = (tracks: Record<string, Array<{ name: string; codes: number[]; state: string }>>, failing: string[] = []) =>
      async (input: { handsTrack: string; tracks: Record<string, string> }) => {
        const playTrack = input.tracks[input.handsTrack]!;
        if (failing.includes(playTrack)) return { ok: false as const, error: { status: 403, code: "play_api_rejected", message: "403" } };
        return { ok: true as const, value: (tracks[playTrack] ?? []).map((release) => ({
          releaseName: release.name, track: playTrack,
          activeArtifacts: release.codes.map((versionCode) => ({ versionCode })), releaseLifecycleState: release.state,
        })) };
      };
    const productionInReview = { production: [
      { name: "1.24.0", codes: [12400004], state: "RELEASE_LIFECYCLE_STATE_IN_REVIEW" },
      { name: "1.23.0", codes: [12300006], state: "RELEASE_LIFECYCLE_STATE_PUBLISHED" },
    ] };

    it("withdraws exactly the named in-review release, threads cancelInReview, and records what was in review", async () => {
      const h = await readyRelease();
      const seen: { input?: Record<string, unknown> } = {};
      h.env.PLAY_RELEASE_SERVICE = { ...promoteStub(seen, { cancelled_in_review: true }), listReleaseStates: inReview(productionInReview) } as never;
      const response = await promoteProduction(h, { cancel_in_review_version_codes: [12400004] });
      expect(response.status).toBe(200);
      expect(seen.input).toMatchObject({ handsTrack: "production", cancelInReview: true });
      expect("changesNotSentForReview" in seen.input!).toBe(false);
      const review = receipts(h)[0]!.payload.review;
      expect(review).toMatchObject({
        requested: true,
        cancel_in_review_requested: [12400004],
        cancelled_in_review: true,
        in_review_before: [{ track: "production", release_name: "1.24.0", version_codes: [12400004] }],
      });
      expect(await response.json()).toMatchObject({ review: { cancelled_in_review: true } });
    });

    it("refuses when the named versionCodes differ from what is in review, before reserving or calling promote", async () => {
      const h = await readyRelease();
      h.env.PLAY_RELEASE_SERVICE = { ...promoteStub({}), listReleaseStates: inReview(productionInReview),
        promote: async () => { throw new Error("must not promote"); } } as never;
      const response = await promoteProduction(h, { cancel_in_review_version_codes: [12400003] });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: { gate: "review_state", failure_code: "in_review_mismatch" } });
      const revision = h.sqlite.prepare("SELECT revision FROM releases WHERE id='release'").get() as { revision: number };
      expect(revision.revision).toBe(1);
    });

    it("refuses when nothing is in review", async () => {
      const h = await readyRelease();
      h.env.PLAY_RELEASE_SERVICE = { ...promoteStub({}), listReleaseStates: inReview({}),
        promote: async () => { throw new Error("must not promote"); } } as never;
      const response = await promoteProduction(h, { cancel_in_review_version_codes: [12400004] });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: { failure_code: "nothing_in_review" } });
    });

    it("never treats an unreadable track as 'nothing in review'", async () => {
      const h = await readyRelease();
      h.env.PLAY_RELEASE_SERVICE = { ...promoteStub({}), listReleaseStates: inReview(productionInReview, ["closed"]),
        promote: async () => { throw new Error("must not promote"); } } as never;
      const response = await promoteProduction(h, { cancel_in_review_version_codes: [12400004] });
      expect(response.status).toBe(502);
      expect(await response.json()).toMatchObject({ error: { failure_code: "review_state_unreadable" } });
    });

    it("stops the in-review read when the quota is used up, and says when it resets", async () => {
      const h = await readyRelease();
      let reads = 0;
      const seen: { input?: Record<string, unknown> } = {};
      h.env.PLAY_RELEASE_SERVICE = { ...promoteStub(seen), listReleaseStates: async (input: any) => {
        reads++; return inReview(productionInReview)(input);
      } } as never;
      // Two calls left in the window: the gate reads two tracks, then stops.
      const { reset_at } = spendPlayQuota(h.sqlite, 10);
      const response = await promoteProduction(h, { cancel_in_review_version_codes: [12400004] });
      expect(response.status).toBe(502);
      const body = await response.json() as any;
      expect(body.error).toMatchObject({ code: "play_api_error", gate: "review_state", failure_code: "review_state_unreadable", reset_at });
      expect(body.error.message).toContain(new Date(reset_at).toISOString());
      expect(body.error.message).toContain("quota is used up");
      expect(reads).toBe(2);
      expect(seen.input).toBeUndefined();
    });

    it("stops the in-review read on Google's quota answer without spending the retries", async () => {
      const h = await readyRelease();
      let reads = 0;
      h.env.PLAY_RELEASE_SERVICE = { ...promoteStub({}), listReleaseStates: async () => {
        reads++; return { ok: false, error: { status: 503, code: "play_quota_exceeded", message: "quota" } };
      } } as never;
      const response = await promoteProduction(h, { cancel_in_review_version_codes: [12400004] });
      expect(response.status).toBe(502);
      const body = await response.json() as any;
      expect(body.error).toMatchObject({ failure_code: "review_state_unreadable", reset_at: expect.any(Number) });
      expect(reads).toBe(1);
      expect(h.sqlite.prepare("SELECT exhausted_until FROM upstream_quota_usage").get()).toEqual({ exhausted_until: body.error.reset_at });
    }, 20_000);

    it("refuses when a release in review has no versionCode to name", async () => {
      const h = await readyRelease();
      h.env.PLAY_RELEASE_SERVICE = { ...promoteStub({}), listReleaseStates: inReview({ production: [
        ...productionInReview.production,
        { name: "", codes: [], state: "RELEASE_LIFECYCLE_STATE_IN_REVIEW" },
      ] }), promote: async () => { throw new Error("must not promote"); } } as never;
      const response = await promoteProduction(h, { cancel_in_review_version_codes: [12400004] });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: { failure_code: "in_review_unnamed" } });
    });

    it("a commit that fails after the check still records what was in review on the failed receipt", async () => {
      const h = await readyRelease();
      h.env.PLAY_RELEASE_SERVICE = { ...promoteStub({}), listReleaseStates: inReview(productionInReview),
        promote: async (_input: unknown, stream: ReadableStream) => {
          await new Response(stream).arrayBuffer();
          return { ok: false, error: { status: 502, code: "play_api_unavailable", message: "Google Play API request failed" } };
        } } as never;
      const response = await promoteProduction(h, { cancel_in_review_version_codes: [12400004] });
      expect(response.status).toBe(502);
      const [receipt] = receipts(h);
      expect(receipt).toMatchObject({ verdict: "failed-closed" });
      expect(receipt!.payload.review).toMatchObject({
        cancel_in_review_requested: [12400004],
        in_review_before: [{ track: "production", release_name: "1.24.0", version_codes: [12400004] }],
      });
    });

    it("rejects combining it with changes_not_sent_for_review", async () => {
      const h = await readyRelease();
      h.env.PLAY_RELEASE_SERVICE = promoteStub({});
      const response = await promoteProduction(h, { cancel_in_review_version_codes: [12400004], changes_not_sent_for_review: true });
      expect(response.status).toBe(400);
    });
  });

  it("records an adapter that did not acknowledge the flag as not_acknowledged, never as not sent", async () => {
    const h = await readyRelease();
    h.env.PLAY_RELEASE_SERVICE = promoteStub({});
    expect((await promoteProduction(h, { changes_not_sent_for_review: true })).status).toBe(200);
    expect(receipts(h)[0]!.payload.review).toEqual({ requested: null, changes_not_sent_for_review: true, reason: "not_acknowledged" });
  });

  it("reports Google's in-review answer to a not-sent promote as 409 edit_in_review with a failed-closed receipt", async () => {
    const h = await readyRelease();
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      promote: async (_input, stream) => {
        await new Response(stream).arrayBuffer();
        return { ok: false, error: { status: 409, code: "play_edit_in_review", message: "Another change for this app is in review on Google Play",
          cause: { stage: "commit_edit", provider_cause: "EDIT_IN_REVIEW" } } };
      },
    });
    const response = await promoteProduction(h, { changes_not_sent_for_review: true });
    expect(response.status).toBe(409);
    const body = await response.json() as { error: { code: string; failure_code: string; receipt_id: string } };
    expect(body.error).toMatchObject({ code: "edit_in_review", failure_code: "play_edit_in_review" });
    const [receipt] = receipts(h);
    expect(receipt).toMatchObject({ action: "promote", verdict: "failed-closed" });
    expect(receipt!.payload.review).toEqual({ requested: false, changes_not_sent_for_review: true });
    expect(receipt!.payload.result.failure_reason).toContain("EDIT_IN_REVIEW");
    expect(h.sqlite.prepare("SELECT COUNT(*) AS n FROM play_edit_locks").get()).toEqual({ n: 0 });
  });

  it.each([
    ["a promote holds the package's Play edit", (h: Harness) => h.sqlite.prepare(`INSERT INTO play_edit_locks
      (app_id, package_name, release_id, operation_id, acquired_by, acquired_at)
      VALUES ('app', 'build.raft.app', 'release', 'other', 'other', ?)`).run(Date.now())],
    ["a store listing push holds the package's Play edit", (h: Harness) => h.sqlite.prepare(`INSERT INTO play_store_listing_locks
      (app_id, package_name, operation_id, acquired_by, acquired_at)
      VALUES ('app', 'build.raft.app', 'listing-op', 'other', ?)`).run(Date.now())],
  ] as const)("send-for-review returns edit_conflict without calling Play while %s", async (_label, hold) => {
    const h = await uploadedNotSent();
    let calls = 0;
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      sendForReview: async () => {
        calls += 1;
        return { ok: true, value: sendValue() };
      },
    });
    const before = receipts(h).length;
    hold(h);
    const response = await sendForReview(h);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "edit_conflict", gate: "edit_lock" } });
    expect(calls).toBe(0);
    expect(receipts(h).length).toBe(before);
    expect(h.sqlite.prepare("SELECT revision FROM releases WHERE id='release'").get()).toEqual({ revision: 2 });
  });

  it("rejects a non-boolean changes_not_sent_for_review before any Play call", async () => {
    const h = await readyRelease();
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub({ readTrackMaximum: async () => { throw new Error("must not call Play"); } });
    const response = await promoteProduction(h, { changes_not_sent_for_review: "yes" });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { message: "changes_not_sent_for_review must be a boolean" } });
  });

  it.each(["human", "agent"] as const)("%s publisher sends the uploaded release for review and gets an attributed receipt", async (principal) => {
    const h = await uploadedNotSent(principal);
    // The webhook fixture's created_by references the human account.
    if (principal === "human") notificationSubscriptions(h.sqlite);
    let seen: Record<string, unknown> | undefined;
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      sendForReview: async (input) => {
        seen = input as unknown as Record<string, unknown>;
        expect(h.sqlite.prepare("SELECT COUNT(*) AS n FROM play_edit_locks").get()).toEqual({ n: 1 });
        return { ok: true, value: sendValue() };
      },
    });
    const response = await sendForReview(h);
    expect(response.status).toBe(200);
    const review = {
      requested: true, changes_not_sent_for_review: false, changes_in_review_behavior: "ERROR_IF_IN_REVIEW",
      lifecycle_before: "RELEASE_LIFECYCLE_STATE_NOT_SENT_FOR_REVIEW", lifecycle_after: "RELEASE_LIFECYCLE_STATE_IN_REVIEW",
    };
    expect(await response.json()).toEqual({
      receipt_id: expect.any(String), edit_id: "edit-9", track: "production", version_code: 42, revision: 3, review,
    });
    expect(seen).toMatchObject({ packageName: "build.raft.app", handsTrack: "production", versionCode: 42, expectedSha256: sha(h.aab) });
    expect(seen && "changesNotSentForReview" in seen).toBe(false);
    const sent = receipts(h).at(-1)!;
    expect(sent).toMatchObject({ action: "send-for-review", verdict: "success", track: "production", play_edit_id: "edit-9" });
    expect(sent.payload).toMatchObject({
      kind: "play-promotion", action: "send-for-review", actor: `raft:${principal}@test`, review,
      approvals: [{ approver: `raft:${principal}@test`, scope: "production: 1.16.1 review done" }],
      play: { edit_id: "edit-9", track: "production", track_release: { status: "completed", user_fraction: null },
        api_readback: { package: "build.raft.app", version_code: 42, track: "production", sha256_match: true } },
      result: { status: "success" },
    });
    expect(h.sqlite.prepare("SELECT revision FROM releases WHERE id='release'").get()).toEqual({ revision: 3 });
    expect(h.sqlite.prepare("SELECT COUNT(*) AS n FROM play_edit_locks").get()).toEqual({ n: 0 });
    if (principal !== "human") return;
    const delivery = h.sqlite.prepare("SELECT payload_json FROM webhook_deliveries WHERE webhook_id='match'").get() as { payload_json: string };
    expect(JSON.parse(delivery.payload_json)).toMatchObject({ event: "google_play:submission_succeeded",
      payload: { action: "send-for-review", review_requested: true, version_code: 42, track: "production" } });
  });

  it.each([
    ["never promoted", async () => readyRelease(), { expected_revision: 1 }],
    ["promoted to another track", async () => uploadedNotSent(), { track: "internal" }],
  ] as const)("refuses a release %s through Hands, before any Play call", async (_label, setup, body) => {
    const h = await setup();
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub();
    const before = receipts(h).length;
    const response = await sendForReview(h, body);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "gate_failed", gate: "channel", failure_code: "not_promoted_to_track" } });
    expect(receipts(h)).toHaveLength(before);
  });

  it("rejects viewers before any Play call", async () => {
    const h = await uploadedNotSent();
    h.sqlite.prepare("UPDATE app_members SET app_role='viewer' WHERE id='promotion-member'").run();
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub();
    const response = await sendForReview(h);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "INSUFFICIENT_APP_ROLE" });
  });

  it("rejects a stale expected_revision and a missing note", async () => {
    const h = await uploadedNotSent();
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub();
    expect((await sendForReview(h, { expected_revision: 1 })).status).toBe(409);
    expect((await sendForReview(h, { approval: { note: " " } })).status).toBe(400);
  });

  it.each(["play_edit_locks", "play_store_listing_locks"] as const)("returns edit_conflict while %s holds the package", async (table) => {
    const h = await uploadedNotSent();
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub();
    if (table === "play_edit_locks") {
      h.sqlite.prepare(`INSERT INTO play_edit_locks (app_id, package_name, release_id, operation_id, acquired_by, acquired_at)
        VALUES ('app', 'build.raft.app', 'release', 'other', 'other', ?)`).run(Date.now());
    } else {
      h.sqlite.prepare(`INSERT INTO play_store_listing_locks (app_id, package_name, operation_id, acquired_by, acquired_at)
        VALUES ('app', 'build.raft.app', 'listing-op', 'other', ?)`).run(Date.now());
    }
    const response = await sendForReview(h);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "edit_conflict", gate: "edit_lock" } });
    expect(h.sqlite.prepare("SELECT revision FROM releases WHERE id='release'").get()).toEqual({ revision: 2 });
  });

  it("counts the two release listings the adapter makes inside send-for-review", async () => {
    const h = await uploadedNotSent();
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub({ sendForReview: async () => ({ ok: true, value: sendValue() }) });
    expect((await sendForReview(h)).status).toBe(200);
    expect(h.sqlite.prepare("SELECT quota_key, scope_key, used FROM upstream_quota_usage").all()).toEqual([
      { quota_key: "google_play:tracks.releases.list", scope_key: "build.raft.app", used: 2 }]);
  });

  it("counts only the first listing when send-for-review stops before the commit", async () => {
    const h = await uploadedNotSent();
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub({ sendForReview: async () => ({ ok: false, error: {
      status: 409, code: "play_release_not_on_track", message: "not on track" } }) });
    expect((await sendForReview(h)).status).toBe(409);
    expect(h.sqlite.prepare("SELECT used FROM upstream_quota_usage").all()).toEqual([{ used: 1 }]);
  });

  it.each([
    ["play_edit_in_review", 409, "edit_in_review"],
    ["play_changes_not_sent_for_review", 409, "edit_in_review"],
    ["play_edit_state_unknown", 502, "edit_state_unknown"],
    ["play_commit_ambiguous", 502, "edit_state_unknown"],
    ["play_release_not_on_track", 409, "gate_failed"],
    ["play_api_rejected", 502, "play_api_error"],
  ] as const)("maps adapter %s to %i %s with a failed-closed send-for-review receipt", async (failure, status, code) => {
    const h = await uploadedNotSent();
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      sendForReview: async () => ({ ok: false, error: { status, code: failure, message: "adapter message",
        cause: { stage: "commit_edit", provider_cause: failure === "play_edit_in_review" ? "EDIT_IN_REVIEW" : "OTHER" } } }),
    });
    const response = await sendForReview(h);
    expect(response.status).toBe(status);
    const body = await response.json() as { error: { code: string; failure_code: string; receipt_id: string } };
    expect(body.error).toMatchObject({ code, failure_code: failure, receipt_id: expect.any(String) });
    const failed = receipts(h).at(-1)!;
    expect(failed).toMatchObject({ action: "send-for-review", verdict: "failed-closed" });
    expect(failed.payload.review).toMatchObject({ requested: true, changes_not_sent_for_review: false });
    expect(failed.payload.result.failure_reason).toContain(failure);
    expect(h.sqlite.prepare("SELECT COUNT(*) AS n FROM play_edit_locks").get()).toEqual({ n: 0 });
  });

  it("fails closed when the adapter's answer names different bytes", async () => {
    const h = await uploadedNotSent();
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub({ sendForReview: async () => ({ ok: true, value: sendValue({ sha256: B }) }) });
    const response = await sendForReview(h);
    expect(response.status).toBe(502);
    expect(receipts(h).at(-1)).toMatchObject({ action: "send-for-review", verdict: "failed-closed" });
  });
});

describe("Play release-notes (What's new for a release already on a track)", () => {
  type Harness = Awaited<ReturnType<typeof readyRelease>>;
  const json = { "content-type": "application/json" };
  const changelog = JSON.stringify({ "zh-CN": "**修复** 问题", en: "- Bug fixes", ja: "- 修正", fr: "corrections" });

  function receipts(h: Harness) {
    return (h.sqlite.prepare(
      "SELECT action, verdict, track, play_edit_id, payload_json FROM release_receipts WHERE kind='play-promotion' ORDER BY rowid",
    ).all() as Array<{ action: string; verdict: string; track: string; play_edit_id: string | null; payload_json: string }>)
      .map((row) => ({ ...row, payload: JSON.parse(row.payload_json) }));
  }

  /** A release promoted to production without notes (as 1.23.0 was), then given a changelog. */
  async function promotedWithoutNotes(principal: "human" | "agent" = "human", withChangelog: string | null = changelog): Promise<Harness> {
    const h = await readyRelease(principal);
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      promote: async (_input, stream) => {
        const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
        return { ok: true, value: { edit_id: "edit-1", package_name: "build.raft.app", version_code: 42, track: "production",
          sha256: sha(bytes), rollout_percent: 100, release_notes_languages: [] } };
      },
    });
    const promoted = await h.request("/api/apps/app/releases/release/distributions/play/promote", {
      method: "POST", headers: json,
      body: JSON.stringify({ track: "production", expected_revision: 1, approval: { note: "ship" } }),
    });
    expect(promoted.status).toBe(200);
    h.sqlite.prepare("UPDATE releases SET changelog = ? WHERE id = 'release'").run(withChangelog);
    return h;
  }

  function updateNotes(h: Harness, body: Record<string, unknown> = {}) {
    return h.request("/api/apps/app/releases/release/distributions/play/release-notes", {
      method: "POST", headers: json,
      body: JSON.stringify({ track: "production", expected_revision: 2, approval: { note: "add 1.23 notes" }, ...body }),
    });
  }

  const notesValue = (overrides: Record<string, unknown> = {}) => ({
    edit_id: "edit-7", package_name: "build.raft.app", version_code: 42, track: "production" as const,
    play_track: "production", sha256: sha(new TextEncoder().encode("exact-aab")),
    track_release: { status: "completed", user_fraction: null },
    previous_release_notes_languages: [],
    release_notes_languages: ["zh-CN", "en-US", "ja-JP"],
    commit: { changes_in_review_behavior: "ERROR_IF_IN_REVIEW" as const, changes_not_sent_for_review: false as const },
    ...overrides,
  });

  it.each(["human", "agent"] as const)("%s publisher sends the changelog's notes for the promoted versionCode and gets a receipt", async (principal) => {
    const h = await promotedWithoutNotes(principal);
    let seen: Record<string, unknown> | undefined;
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      updateReleaseNotes: async (input) => {
        seen = input as unknown as Record<string, unknown>;
        expect(h.sqlite.prepare("SELECT COUNT(*) AS n FROM play_edit_locks").get()).toEqual({ n: 1 });
        return { ok: true, value: notesValue() };
      },
    });
    const stateBefore = h.sqlite.prepare("SELECT * FROM play_distribution_state").get();
    const response = await updateNotes(h);
    expect(response.status).toBe(200);
    const releaseNotes = {
      present: true, sent: ["zh-CN", "en-US", "ja-JP"], skipped: ["fr"], requested: ["zh-CN", "en-US", "ja-JP"],
      chars: { "zh-CN": 5, "en-US": 11, "ja-JP": 4 }, format: "plain_text_markdown_bold_stripped", previous_languages: [],
    };
    expect(await response.json()).toEqual({
      receipt_id: expect.any(String), edit_id: "edit-7", track: "production", version_code: 42, revision: 3, release_notes: releaseNotes,
    });
    expect(seen).toMatchObject({
      packageName: "build.raft.app", handsTrack: "production", versionCode: 42, expectedSha256: sha(h.aab),
      releaseNotes: [
        { language: "zh-CN", text: "修复 问题" }, { language: "en-US", text: "- Bug fixes" }, { language: "ja-JP", text: "- 修正" },
      ],
    });
    const receipt = receipts(h).at(-1)!;
    expect(receipt).toMatchObject({ action: "release-notes", verdict: "success", track: "production", play_edit_id: "edit-7" });
    expect(receipt.payload).toMatchObject({
      action: "release-notes", actor: `raft:${principal}@test`, release_notes: releaseNotes,
      approvals: [{ scope: "production: add 1.23 notes" }],
      play: { edit_id: "edit-7", track_changed: false, track_release: { status: "completed", user_fraction: null } },
      result: { status: "success" },
    });
    // Track and rollout did not change, so neither does the Play distribution state.
    expect(h.sqlite.prepare("SELECT * FROM play_distribution_state").get()).toEqual(stateBefore);
    expect(h.sqlite.prepare("SELECT revision FROM releases WHERE id='release'").get()).toEqual({ revision: 3 });
    expect(h.sqlite.prepare("SELECT COUNT(*) AS n FROM play_edit_locks").get()).toEqual({ n: 0 });
  });

  it.each([
    ["no changelog", null, "no_release_notes"],
    ["a plain-text changelog", "just text", "no_release_notes"],
    ["only unsupported languages", JSON.stringify({ fr: "corrections" }), "no_release_notes"],
    ["notes over 500 characters", JSON.stringify({ en: "x".repeat(501) }), "play_release_notes_too_long"],
  ] as const)("refuses %s at the release_notes gate, before any Play call or revision bump", async (_label, value, failure) => {
    const h = await promotedWithoutNotes("human", value);
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub();
    const before = receipts(h).length;
    const response = await updateNotes(h);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "gate_failed", gate: "release_notes", failure_code: failure } });
    expect(receipts(h)).toHaveLength(before);
    expect(h.sqlite.prepare("SELECT revision FROM releases WHERE id='release'").get()).toEqual({ revision: 2 });
  });

  it("refuses a release never promoted to that track", async () => {
    const h = await promotedWithoutNotes();
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub();
    const response = await updateNotes(h, { track: "internal" });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { gate: "channel", failure_code: "not_promoted_to_track" } });
  });

  it("refuses viewers, a stale revision and a missing note", async () => {
    const h = await promotedWithoutNotes();
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub();
    expect((await updateNotes(h, { expected_revision: 1 })).status).toBe(409);
    expect((await updateNotes(h, { approval: { note: " " } })).status).toBe(400);
    h.sqlite.prepare("UPDATE app_members SET app_role='viewer' WHERE id='promotion-member'").run();
    expect((await updateNotes(h)).status).toBe(403);
  });

  it("fails with play_api_error, without a receipt or revision bump, when the adapter predates the RPC", async () => {
    const h = await promotedWithoutNotes();
    const stub = playAdapterStub();
    delete (stub as Partial<PlayAdapter>).updateReleaseNotes;
    h.env.PLAY_RELEASE_SERVICE = stub;
    const before = receipts(h).length;
    const response = await updateNotes(h);
    expect(response.status).toBe(502);
    expect(receipts(h)).toHaveLength(before);
    expect(h.sqlite.prepare("SELECT revision FROM releases WHERE id='release'").get()).toEqual({ revision: 2 });
  });

  it("returns edit_conflict without calling Play while another Play edit holds the package", async () => {
    const h = await promotedWithoutNotes();
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub();
    h.sqlite.prepare(`INSERT INTO play_edit_locks (app_id, package_name, release_id, operation_id, acquired_by, acquired_at)
      VALUES ('app', 'build.raft.app', 'release', 'other', 'other', ?)`).run(Date.now());
    const response = await updateNotes(h);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "edit_conflict", gate: "edit_lock" } });
  });

  it.each([
    ["play_edit_in_review", 409, "edit_in_review"],
    ["play_commit_ambiguous", 502, "edit_state_unknown"],
    ["play_release_not_on_track", 409, "gate_failed"],
    ["play_readback_mismatch", 502, "play_api_error"],
  ] as const)("maps adapter %s to %i %s with a failed-closed release-notes receipt", async (failure, status, code) => {
    const h = await promotedWithoutNotes();
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      updateReleaseNotes: async () => ({ ok: false, error: { status, code: failure, message: "adapter message",
        cause: { stage: "commit_edit", provider_cause: failure === "play_edit_in_review" ? "EDIT_IN_REVIEW" : "OTHER" } } }),
    });
    const response = await updateNotes(h);
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ error: { code, failure_code: failure, receipt_id: expect.any(String) } });
    const failed = receipts(h).at(-1)!;
    expect(failed).toMatchObject({ action: "release-notes", verdict: "failed-closed" });
    expect(failed.payload.release_notes).toMatchObject({ present: true, sent: [], requested: ["zh-CN", "en-US", "ja-JP"] });
    expect(failed.payload.result.failure_reason).toContain(failure);
    expect(h.sqlite.prepare("SELECT COUNT(*) AS n FROM play_edit_locks").get()).toEqual({ n: 0 });
  });

  it("fails closed when the adapter's answer names different bytes or misses a language", async () => {
    for (const value of [notesValue({ sha256: B }), notesValue({ release_notes_languages: ["zh-CN", "en-US"] })]) {
      const h = await promotedWithoutNotes();
      h.env.PLAY_RELEASE_SERVICE = playAdapterStub({ updateReleaseNotes: async () => ({ ok: true, value }) });
      const response = await updateNotes(h);
      expect(response.status).toBe(502);
      expect(receipts(h).at(-1)).toMatchObject({ action: "release-notes", verdict: "failed-closed" });
    }
  });
});

describe("Play halt and resume (pull a bad release, put it back)", () => {
  type Harness = Awaited<ReturnType<typeof readyRelease>>;
  type StateInput = Parameters<NonNullable<PlayAdapter["setRolloutState"]>>[0];
  const json = { "content-type": "application/json" };

  function receipts(h: Harness) {
    return (h.sqlite.prepare(
      "SELECT action, verdict, track, play_edit_id, payload_json FROM release_receipts WHERE kind='play-promotion' ORDER BY rowid",
    ).all() as Array<{ action: string; verdict: string; track: string; play_edit_id: string | null; payload_json: string }>)
      .map((row) => ({ ...row, payload: JSON.parse(row.payload_json) }));
  }

  async function promotedToProduction(principal: "human" | "agent" = "human"): Promise<Harness> {
    const h = await readyRelease(principal);
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      promote: async (_input, stream) => {
        const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
        return { ok: true, value: { edit_id: "edit-1", package_name: "build.raft.app", version_code: 42, track: "production",
          sha256: sha(bytes), rollout_percent: 100, release_notes_languages: [] } };
      },
    });
    const promoted = await h.request("/api/apps/app/releases/release/distributions/play/promote", {
      method: "POST", headers: json,
      body: JSON.stringify({ track: "production", expected_revision: 1, approval: { note: "ship" } }),
    });
    expect(promoted.status).toBe(200);
    return h;
  }

  function call(h: Harness, action: "halt" | "resume", body: Record<string, unknown> = {}) {
    return h.request(`/api/apps/app/releases/release/distributions/play/${action}`, {
      method: "POST", headers: json,
      body: JSON.stringify({ expected_revision: 2, approval: { note: "crash on start" }, ...body }),
    });
  }

  const stateValue = (overrides: Record<string, unknown> = {}) => ({
    edit_id: "edit-9", package_name: "build.raft.app", version_code: 42, track: "production" as const,
    play_track: "production", sha256: sha(new TextEncoder().encode("exact-aab")), action: "halt" as const,
    before: { status: "completed", user_fraction: null },
    after: { status: "halted", user_fraction: null },
    serving_version_codes: [41],
    commit: { changes_in_review_behavior: "ERROR_IF_IN_REVIEW" as const, changes_not_sent_for_review: false as const },
    ...overrides,
  });

  function distribution(h: Harness) {
    return h.sqlite.prepare("SELECT state, rollout_percent, last_edit_id, track FROM play_distribution_state").get();
  }

  it.each(["human", "agent"] as const)("%s publisher halts a fully rolled out release and gets a receipt", async (principal) => {
    const h = await promotedToProduction(principal);
    let seen: StateInput | undefined;
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      setRolloutState: async (input) => {
        seen = input;
        expect(h.sqlite.prepare("SELECT COUNT(*) AS n FROM play_edit_locks").get()).toEqual({ n: 1 });
        return { ok: true, value: stateValue() };
      },
    });
    const response = await call(h, "halt");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      receipt_id: expect.any(String), edit_id: "edit-9", track: "production", version_code: 42, revision: 3,
      status: "halted", rollout_percent: 100, serving_version_codes: [41],
    });
    expect(seen).toMatchObject({ packageName: "build.raft.app", handsTrack: "production", action: "halt", versionCode: 42, expectedSha256: sha(h.aab) });
    expect(seen).not.toHaveProperty("rolloutPercent");
    const receipt = receipts(h).at(-1)!;
    expect(receipt).toMatchObject({ action: "halt", verdict: "success", track: "production", play_edit_id: "edit-9" });
    expect(receipt.payload).toMatchObject({
      action: "halt", actor: `raft:${principal}@test`, approvals: [{ scope: "production: crash on start" }],
      play: { track_release_before: { status: "completed" }, track_release_after: { status: "halted" }, serving_version_codes: [41] },
      result: { status: "success" },
    });
    expect(distribution(h)).toEqual({ state: "halted", rollout_percent: 100, last_edit_id: "edit-9", track: "production" });
    expect(h.sqlite.prepare("SELECT COUNT(*) AS n FROM play_edit_locks").get()).toEqual({ n: 0 });
  });

  it("halts even while a distribution hold is open, but resume respects the hold", async () => {
    const h = await promotedToProduction();
    h.sqlite.prepare(`INSERT INTO release_distribution_holds (id, app_id, release_id, reason, opened_by, opened_at)
      VALUES ('hold', 'app', 'release', 'bad build', 'raft:human@test', ?)`).run(Date.now());
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub({ setRolloutState: async () => ({ ok: true, value: stateValue() }) });
    expect((await call(h, "halt")).status).toBe(200);
    const resumed = await call(h, "resume", { expected_revision: 3 });
    expect(resumed.status).toBe(403);
    expect(await resumed.json()).toMatchObject({ error: { code: "hold_active", gate: "live_hold" } });
  });

  it("halts after acceptance turns to fail, but refuses to resume", async () => {
    const h = await promotedToProduction();
    h.sqlite.prepare(`INSERT INTO release_receipts
      (id, app_id, release_id, kind, verdict, artifact_id, artifact_sha256,
       artifact_size, package_name, source_commit, version_code, payload_json,
       created_by, created_at)
      SELECT '~later-fail', app_id, release_id, kind, 'fail', artifact_id,
             artifact_sha256, artifact_size, package_name, source_commit,
             version_code, '{}', 'human', created_at + 1
      FROM release_receipts WHERE kind = 'acceptance'`).run();
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub({ setRolloutState: async () => ({ ok: true, value: stateValue() }) });
    expect((await call(h, "halt")).status).toBe(200);
    const resumed = await call(h, "resume", { expected_revision: 3 });
    expect(resumed.status).toBe(400);
    expect(await resumed.json()).toMatchObject({ error: { gate: "acceptance_receipt" } });
  });

  it("resumes at a requested percentage and marks the distribution active", async () => {
    const h = await promotedToProduction();
    let seen: StateInput | undefined;
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      setRolloutState: async (input) => {
        seen = input;
        return { ok: true, value: stateValue({ action: "resume", before: { status: "halted", user_fraction: null }, after: { status: "inProgress", user_fraction: 0.1 }, serving_version_codes: [41] }) };
      },
    });
    const response = await call(h, "resume", { rollout_percent: 10 });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "inProgress", rollout_percent: 10 });
    expect(seen).toMatchObject({ action: "resume", rolloutPercent: 10 });
    expect(distribution(h)).toMatchObject({ state: "active", rollout_percent: 10 });
    expect(receipts(h).at(-1)).toMatchObject({ action: "resume", verdict: "success" });
  });

  it("refuses bad input and a release never promoted through Hands, before any Play call", async () => {
    const h = await promotedToProduction();
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub();
    expect((await call(h, "halt", { rollout_percent: 50 })).status).toBe(400);
    expect((await call(h, "resume", { rollout_percent: 0 })).status).toBe(400);
    expect((await call(h, "halt", { approval: { note: " " } })).status).toBe(400);
    expect((await call(h, "halt", { expected_revision: 1 })).status).toBe(409);
    h.sqlite.prepare("UPDATE play_distribution_state SET track = 'closed'").run();
    expect(await (await call(h, "resume", { rollout_percent: 20 })).json()).toMatchObject({ error: { gate: "rollout" } });
    h.sqlite.prepare("DELETE FROM play_distribution_state").run();
    const response = await call(h, "halt");
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { gate: "channel", failure_code: "not_promoted_to_track" } });
    h.sqlite.prepare("UPDATE app_members SET app_role='viewer' WHERE id='promotion-member'").run();
    expect((await call(h, "halt")).status).toBe(403);
  });

  it("fails with play_api_error, without a receipt or revision bump, when the adapter predates the RPC", async () => {
    const h = await promotedToProduction();
    const stub = playAdapterStub();
    delete (stub as Partial<PlayAdapter>).setRolloutState;
    h.env.PLAY_RELEASE_SERVICE = stub;
    const before = receipts(h).length;
    expect((await call(h, "halt")).status).toBe(502);
    expect(receipts(h)).toHaveLength(before);
    expect(h.sqlite.prepare("SELECT revision FROM releases WHERE id='release'").get()).toEqual({ revision: 2 });
  });

  it.each([
    ["play_edit_in_review", 409, "edit_in_review"],
    ["play_rollout_not_haltable", 409, "rollout_state_conflict"],
    ["play_rollout_already_halted", 409, "rollout_state_conflict"],
    ["play_commit_ambiguous", 502, "edit_state_unknown"],
    ["play_edit_state_unknown", 502, "edit_state_unknown"],
    ["play_api_rejected", 502, "play_api_error"],
  ] as const)("maps adapter %s to %i %s with a failed-closed halt receipt and no state change", async (failure, status, code) => {
    const h = await promotedToProduction();
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      setRolloutState: async () => ({ ok: false, error: { status, code: failure, message: "adapter message" } }),
    });
    const before = distribution(h);
    const response = await call(h, "halt");
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ error: { code, failure_code: failure, receipt_id: expect.any(String) } });
    expect(receipts(h).at(-1)).toMatchObject({ action: "halt", verdict: "failed-closed" });
    expect(distribution(h)).toEqual(before);
    expect(h.sqlite.prepare("SELECT COUNT(*) AS n FROM play_edit_locks").get()).toEqual({ n: 0 });
  });

  it("fails closed when the adapter's answer names different bytes or a release that is not halted", async () => {
    for (const value of [stateValue({ sha256: B }), stateValue({ after: { status: "completed", user_fraction: null } })]) {
      const h = await promotedToProduction();
      h.env.PLAY_RELEASE_SERVICE = playAdapterStub({ setRolloutState: async () => ({ ok: true, value }) });
      expect((await call(h, "halt")).status).toBe(502);
      expect(receipts(h).at(-1)).toMatchObject({ action: "halt", verdict: "failed-closed" });
      expect(distribution(h)).toMatchObject({ state: "active" });
    }
  });
});

describe("Play upload-symbols (backfill deobfuscation files for a versionCode already on Play)", () => {
  type Harness = Awaited<ReturnType<typeof readyRelease>>;
  type UploadInput = Parameters<PlayAdapter["uploadDeobfuscation"]>[0];
  const json = { "content-type": "application/json" };
  const path = "/api/apps/app/releases/release/distributions/play/upload-symbols";

  function uploadSymbols(h: Harness, body: Record<string, unknown> = {}) {
    return h.request(path, {
      method: "POST", headers: json,
      body: JSON.stringify({ expected_revision: 1, approval: { note: "backfill 11700009 mapping" }, ...body }),
    });
  }

  function receipts(h: Harness) {
    return (h.sqlite.prepare(
      "SELECT action, verdict, track, play_edit_id, version_code, payload_json FROM release_receipts WHERE kind='play-promotion' ORDER BY rowid",
    ).all() as Array<{ action: string; verdict: string; track: string | null; play_edit_id: string | null; version_code: number; payload_json: string }>)
      .map((row) => ({ ...row, payload: JSON.parse(row.payload_json) }));
  }

  const revision = (h: Harness) => (h.sqlite.prepare("SELECT revision FROM releases WHERE id='release'").get() as { revision: number }).revision;
  const locks = (h: Harness) => h.sqlite.prepare("SELECT COUNT(*) AS n FROM play_edit_locks").get();

  function recordingAdapter(calls: Array<{ input: UploadInput; mapping: string | null; symbols: string | null }>, reply?: (input: UploadInput) => Awaited<ReturnType<PlayAdapter["uploadDeobfuscation"]>>) {
    return playAdapterStub({
      uploadDeobfuscation: async (input, mappingBody, symbolsBody) => {
        const read = async (stream: ReadableStream<Uint8Array> | null | undefined) =>
          stream ? sha(new Uint8Array(await new Response(stream).arrayBuffer())) : null;
        const mapping = await read(mappingBody);
        const symbols = await read(symbolsBody);
        calls.push({ input, mapping, symbols });
        if (reply) return reply(input);
        const files = [
          ...(input.symbols ? [{ symbol_type: "nativeCode" as const, sha256: symbols ?? input.symbols.expectedSha256, size_bytes: input.symbols.expectedSize, uploaded: input.mode === "commit", edit: "upload_deobfuscation" }] : []),
          ...(input.mapping ? [{ symbol_type: "proguard" as const, sha256: mapping ?? input.mapping.expectedSha256, size_bytes: input.mapping.expectedSize, uploaded: input.mode === "commit", edit: "upload_deobfuscation" }] : []),
        ];
        return { ok: true, value: {
          mode: input.mode, edit_id: "edit-sym", package_name: input.packageName, version_code: input.versionCode,
          version_on_play: true as const, files,
          commit: input.mode === "commit" ? { changes_in_review_behavior: "ERROR_IF_IN_REVIEW" as const, changes_not_sent_for_review: false as const } : null,
        } };
      },
    });
  }

  function seedLiveState(h: Harness) {
    h.sqlite.prepare(`INSERT INTO play_distribution_state
      (app_id, release_id, package_name, track, version_code, rollout_percent, state, last_edit_id, last_receipt_id, revision, updated_at)
      VALUES ('app', 'release', 'build.raft.app', 'production', 42, 100, 'active', 'edit-live', (SELECT id FROM release_receipts WHERE kind='acceptance' LIMIT 1), 3, 1)`).run();
    return h.sqlite.prepare("SELECT * FROM play_distribution_state").all();
  }

  it("normalizes input: dry_run by default, kinds de-duplicated in a fixed order, bad values refused", () => {
    expect(normalizePlayUploadSymbolsInput({ expected_revision: 2, approval: { note: " n " } }))
      .toEqual({ mode: "dry_run", expected_revision: 2, approval: { note: "n" } });
    expect(normalizePlayUploadSymbolsInput({ mode: "commit", kinds: ["proguard", "nativeCode", "proguard"], expected_revision: 0, approval: { note: "n" } }))
      .toEqual({ mode: "commit", kinds: ["proguard", "nativeCode"], expected_revision: 0, approval: { note: "n" } });
    for (const bad of [
      { mode: "apply" }, { kinds: [] }, { kinds: ["mapping"] }, { kinds: "proguard" }, { expected_revision: -1 }, { approval: { note: " " } },
    ]) {
      expect(() => normalizePlayUploadSymbolsInput({ expected_revision: 1, approval: { note: "n" }, ...bad } as never)).toThrow();
    }
  });

  it("dry run returns the plan, calls the adapter in dry_run without bytes, and writes nothing", async () => {
    const h = await readyRelease("human", "publisher", 42, true);
    const mapping = attachSealedMapping(h);
    const before = seedLiveState(h);
    const calls: Parameters<typeof recordingAdapter>[0] = [];
    h.env.PLAY_RELEASE_SERVICE = recordingAdapter(calls);
    const response = await uploadSymbols(h);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      mode: "dry_run", version_code: 42, package_name: "build.raft.app", version_on_play: true,
      files: [
        { type: "proguard", sha256: sha(mapping), size_bytes: mapping.byteLength },
        { type: "nativeCode", sha256: sha(h.symbols), size_bytes: h.symbols.byteLength },
      ],
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.input).toMatchObject({
      mode: "dry_run", packageName: "build.raft.app", versionCode: 42, expectedSha256: sha(h.aab),
      mapping: { expectedSha256: sha(mapping), expectedSize: mapping.byteLength },
      symbols: { expectedSha256: sha(h.symbols), expectedSize: h.symbols.byteLength },
    });
    expect(calls[0]!.mapping).toBeNull();
    expect(calls[0]!.symbols).toBeNull();
    expect(receipts(h)).toHaveLength(0);
    expect(revision(h)).toBe(1);
    expect(locks(h)).toEqual({ n: 0 });
    expect(h.sqlite.prepare("SELECT * FROM play_distribution_state").all()).toEqual(before);
  });

  it.each(["human", "agent"] as const)("%s commit streams the sealed bytes, writes a success receipt, bumps the revision, and leaves play_distribution_state alone", async (principal) => {
    const h = await readyRelease(principal, "publisher", 42, true);
    const mapping = attachSealedMapping(h);
    const before = seedLiveState(h);
    const calls: Parameters<typeof recordingAdapter>[0] = [];
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      ...recordingAdapter(calls),
      readTrackMaximum: async () => { throw new Error("upload-symbols must not read the track maximum"); },
    });
    const response = await uploadSymbols(h, { mode: "commit" });
    expect(response.status).toBe(200);
    const body = await response.json() as Record<string, unknown>;
    expect(body).toMatchObject({
      mode: "commit", receipt_id: expect.any(String), edit_id: "edit-sym", version_code: 42, revision: 2,
      files: [
        { type: "proguard", sha256: sha(mapping), size_bytes: mapping.byteLength, uploaded: true },
        { type: "nativeCode", sha256: sha(h.symbols), size_bytes: h.symbols.byteLength, uploaded: true },
      ],
    });
    expect(calls[0]!.input.mode).toBe("commit");
    expect(calls[0]!.mapping).toBe(sha(mapping));
    expect(calls[0]!.symbols).toBe(sha(h.symbols));
    const [receipt] = receipts(h);
    expect(receipt).toMatchObject({ action: "upload-symbols", verdict: "success", track: null, play_edit_id: "edit-sym", version_code: 42 });
    expect(receipt!.payload).toMatchObject({
      kind: "play-promotion", action: "upload-symbols", receipt_id: body.receipt_id, actor: `raft:${principal}@test`,
      approvals: [{ approver: `raft:${principal}@test`, scope: "upload-symbols: backfill 11700009 mapping" }],
      files: [
        { type: "proguard", sha256: sha(mapping), uploaded: true, provider_ack: "deobfuscationFile.symbolType=proguard" },
        { type: "nativeCode", sha256: sha(h.symbols), uploaded: true, provider_ack: "deobfuscationFile.symbolType=nativeCode" },
      ],
      play: { edit_id: "edit-sym", play_version_code: 42, version_on_play: true, track_changed: false,
        commit: { changes_in_review_behavior: "ERROR_IF_IN_REVIEW", changes_not_sent_for_review: false } },
      result: { status: "success" },
    });
    expect(revision(h)).toBe(2);
    expect(locks(h)).toEqual({ n: 0 });
    expect(h.sqlite.prepare("SELECT * FROM play_distribution_state").all()).toEqual(before);
  });

  it("skips files a successful receipt already uploaded for this version code, without opening a Play edit", async () => {
    const h = await readyRelease("agent", "publisher", 42, true);
    const mapping = attachSealedMapping(h);
    const calls: Parameters<typeof recordingAdapter>[0] = [];
    h.env.PLAY_RELEASE_SERVICE = recordingAdapter(calls);
    const first = await uploadSymbols(h, { mode: "commit" });
    expect(first.status).toBe(200);
    const firstReceipt = (await first.json() as { receipt_id: string }).receipt_id;
    // Google refuses to replace a version code's deobfuscation files; a repeat must not try.
    const again = await uploadSymbols(h, { mode: "commit", expected_revision: 2 });
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({
      mode: "commit", version_code: 42, package_name: "build.raft.app", files: [], revision: 2,
      already_uploaded: [
        { type: "proguard", sha256: sha(mapping), size_bytes: mapping.byteLength, prior_receipt_id: firstReceipt },
        { type: "nativeCode", sha256: sha(h.symbols), size_bytes: h.symbols.byteLength, prior_receipt_id: firstReceipt },
      ],
    });
    expect(calls).toHaveLength(1);
    expect(receipts(h)).toHaveLength(1);
    expect(revision(h)).toBe(2);
    expect(locks(h)).toEqual({ n: 0 });
  });

  it("default backfill excludes a generic native attachment even when a mapping exists", async () => {
    const h = await readyRelease();
    attachNativeSymbols(h);
    const mapping = attachSealedMapping(h);
    const calls: Parameters<typeof recordingAdapter>[0] = [];
    h.env.PLAY_RELEASE_SERVICE = recordingAdapter(calls);
    const response = await uploadSymbols(h, { mode: "commit" });
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.mapping).toBe(sha(mapping));
    expect(calls[0]!.symbols).toBeNull();
    expect(calls[0]!.input.symbols).toBeNull();
    expect(receipts(h)[0]!.payload.files).toMatchObject([{ type: "proguard", sha256: sha(mapping) }]);
  });

  it("requires explicit nativeCode selection when only a generic attachment exists", async () => {
    const h = await readyRelease();
    attachNativeSymbols(h);
    const calls: Parameters<typeof recordingAdapter>[0] = [];
    h.env.PLAY_RELEASE_SERVICE = recordingAdapter(calls);
    const response = await uploadSymbols(h, { mode: "commit" });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { failure_code: "native_symbols_selection_required" } });
    expect(calls).toHaveLength(0);
    expect(revision(h)).toBe(1);
  });

  it("backfills an attached Android native archive and leaves the track and mapping unchanged", async () => {
    const h = await readyRelease();
    const symbols = attachNativeSymbols(h);
    attachSealedMapping(h);
    const before = seedLiveState(h);
    const calls: Parameters<typeof recordingAdapter>[0] = [];
    h.env.PLAY_RELEASE_SERVICE = recordingAdapter(calls);
    const response = await uploadSymbols(h, { mode: "commit", kinds: ["nativeCode"] });
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.input).toMatchObject({ mapping: null, symbols: { expectedSha256: sha(symbols), expectedSize: symbols.byteLength } });
    expect(calls[0]!.symbols).toBe(sha(symbols));
    expect(calls[0]!.mapping).toBeNull();
    expect(receipts(h)[0]!.payload).toMatchObject({
      files: [{ type: "nativeCode", sha256: sha(symbols), uploaded: true, provider_ack: "deobfuscationFile.symbolType=nativeCode" }],
      play: { track_changed: false },
    });
    expect(h.sqlite.prepare("SELECT * FROM play_distribution_state").all()).toEqual(before);
  });

  it("rejects conflicting native archives before Play but allows a mapping-only upload", async () => {
    const h = await readyRelease("human", "publisher", 42, true);
    attachNativeSymbols(h);
    const mapping = attachSealedMapping(h);
    const calls: Parameters<typeof recordingAdapter>[0] = [];
    h.env.PLAY_RELEASE_SERVICE = recordingAdapter(calls);
    const response = await uploadSymbols(h, { mode: "commit", kinds: ["nativeCode"] });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { gate: "deobfuscation_files", failure_code: "symbols_ambiguous" } });
    expect(calls).toHaveLength(0);
    expect(revision(h)).toBe(1);
    const mappingOnly = await uploadSymbols(h, { mode: "commit", kinds: ["proguard"] });
    expect(mappingOnly.status).toBe(200);
    expect(calls[0]!.mapping).toBe(sha(mapping));
    expect(calls[0]!.symbols).toBeNull();
  });

  it("ignores non-Android and wrong-filetype attachments and accepts identical sealed copies", async () => {
    const h = await readyRelease("human", "publisher", 42, true);
    attachNativeSymbols(h, { id: "ios-symbols", platform: "ios" });
    attachNativeSymbols(h, { id: "wrong-file", filetype: "other.zip" });
    attachNativeSymbols(h, { id: "matching-symbols", bytes: h.symbols });
    const calls: Parameters<typeof recordingAdapter>[0] = [];
    h.env.PLAY_RELEASE_SERVICE = recordingAdapter(calls);
    const response = await uploadSymbols(h, { mode: "commit", kinds: ["nativeCode"] });
    expect(response.status).toBe(200);
    expect(calls[0]!.symbols).toBe(sha(h.symbols));
    expect(receipts(h)[0]!.payload.files).toMatchObject([{ type: "nativeCode", sha256: sha(h.symbols), uploaded: true }]);
  });

  it("rejects an unsealed attached native archive before any backfill edit", async () => {
    const h = await readyRelease();
    attachNativeSymbols(h, { sealed: false });
    const calls: Parameters<typeof recordingAdapter>[0] = [];
    h.env.PLAY_RELEASE_SERVICE = recordingAdapter(calls);
    const response = await uploadSymbols(h, { kinds: ["nativeCode"] });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { gate: "immutable_binding", failure_code: "symbols_not_sealed" } });
    expect(calls).toHaveLength(0);
  });

  it("uploads only the requested kinds", async () => {
    const h = await readyRelease("human", "publisher", 42, true);
    const mapping = attachSealedMapping(h);
    const calls: Parameters<typeof recordingAdapter>[0] = [];
    h.env.PLAY_RELEASE_SERVICE = recordingAdapter(calls);
    const response = await uploadSymbols(h, { mode: "commit", kinds: ["proguard"] });
    expect(response.status).toBe(200);
    expect(calls[0]!.input.symbols).toBeNull();
    expect(calls[0]!.symbols).toBeNull();
    expect(calls[0]!.mapping).toBe(sha(mapping));
    expect((await response.json() as { files: unknown[] }).files).toHaveLength(1);
  });

  it("refuses with no_symbols when the build has no sealed deobfuscation file, or not the requested kind", async () => {
    const h = await readyRelease();
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub();
    const none = await uploadSymbols(h);
    expect(none.status).toBe(400);
    expect(await none.json()).toMatchObject({ error: { code: "gate_failed", gate: "deobfuscation_files", failure_code: "no_symbols" } });
    attachSealedMapping(h);
    const wrongKind = await uploadSymbols(h, { kinds: ["nativeCode"] });
    expect(wrongKind.status).toBe(400);
    expect(await wrongKind.json()).toMatchObject({ error: { failure_code: "no_symbols" } });
    expect(receipts(h)).toHaveLength(0);
    expect(revision(h)).toBe(1);
  });

  it("fails closed before any Play call when the mapping is not sealed", async () => {
    const h = await readyRelease();
    attachSealedMapping(h, { sealed: false });
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub();
    const response = await uploadSymbols(h, { mode: "commit" });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { gate: "immutable_binding", failure_code: "mapping_not_sealed" } });
  });

  it("rejects a deploy token even with the publisher role, before any Play call", async () => {
    const h = await readyRelease();
    attachSealedMapping(h);
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub();
    const app = new Hono<{ Bindings: Env; Variables: { admin_deploy_token: any; admin_actor: string } }>();
    app.use("*", async (c, next) => {
      c.set("admin_deploy_token", {
        id: "token-1", app_id: "app", app_slug: "raft-android", name: "ci", token_prefix: "hds_ci",
        app_role: "publisher", scopes: null, reporter_integration_id: null,
      });
      c.set("admin_actor", "deploy-token:ci@raft-android");
      await next();
    });
    app.post("/api/apps/:appId/releases/:releaseId/distributions/play/upload-symbols", requireAppRole("publisher"), handleUploadPlaySymbols);
    const response = await app.fetch(new Request(`https://hands.test${path}`, {
      method: "POST", headers: json,
      body: JSON.stringify({ mode: "commit", expected_revision: 1, approval: { note: "n" } }),
    }), h.env, executionContext);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "forbidden", gate: "permission" } });
    expect(receipts(h)).toHaveLength(0);
    expect(revision(h)).toBe(1);
  });

  it("rejects viewers, a stale expected_revision, and a missing note", async () => {
    const h = await readyRelease();
    attachSealedMapping(h);
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub();
    const stale = await uploadSymbols(h, { mode: "commit", expected_revision: 0 });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: { code: "version_conflict" } });
    expect((await uploadSymbols(h, { approval: { note: " " } })).status).toBe(400);
    h.sqlite.prepare("UPDATE app_members SET app_role='viewer' WHERE id='promotion-member'").run();
    const viewer = await uploadSymbols(h);
    expect(viewer.status).toBe(403);
    expect(await viewer.json()).toMatchObject({ code: "INSUFFICIENT_APP_ROLE" });
    expect(receipts(h)).toHaveLength(0);
  });

  it("returns edit_conflict without calling Play while another Play edit holds the package", async () => {
    const h = await readyRelease();
    attachSealedMapping(h);
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub();
    h.sqlite.prepare(`INSERT INTO play_edit_locks (app_id, package_name, release_id, operation_id, acquired_by, acquired_at)
      VALUES ('app', 'build.raft.app', 'release', 'other', 'other', ?)`).run(Date.now());
    const response = await uploadSymbols(h, { mode: "commit" });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "edit_conflict", gate: "edit_lock" } });
    expect(revision(h)).toBe(1);
  });

  it("dry run maps version_not_on_play to 409 without a receipt", async () => {
    const h = await readyRelease();
    attachSealedMapping(h);
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      uploadDeobfuscation: async () => ({ ok: false, error: { status: 409, code: "version_not_on_play", message: "Google Play holds no bundle for this versionCode" } }),
    });
    const response = await uploadSymbols(h);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "gate_failed", gate: "version_code", failure_code: "version_not_on_play", receipt_id: null } });
    expect(receipts(h)).toHaveLength(0);
    expect(revision(h)).toBe(1);
  });

  it.each([
    ["version_not_on_play", 409, "gate_failed"],
    ["play_edit_in_review", 409, "edit_in_review"],
    ["play_commit_ambiguous", 502, "edit_state_unknown"],
    ["play_api_rejected", 502, "play_api_error"],
    ["play_upload_too_large", 502, "play_api_error"],
    ["play_upload_session_failed", 502, "play_api_error"],
    ["play_upload_interrupted", 502, "play_api_error"],
    ["play_upload_incomplete", 502, "play_api_error"],
  ] as const)("commit maps adapter %s to %i %s with a failed-closed receipt", async (failure, status, code) => {
    const h = await readyRelease();
    attachSealedMapping(h);
    const before = seedLiveState(h);
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      uploadDeobfuscation: async (_input, mappingBody) => {
        await mappingBody?.cancel();
        return { ok: false, error: { status, code: failure, message: "adapter message", cause: { stage: "upload_mapping", provider_cause: "OTHER" } } };
      },
    });
    const response = await uploadSymbols(h, { mode: "commit" });
    expect(response.status).toBe(status);
    const body = await response.json() as { error: { code: string; failure_code: string; receipt_id: string } };
    expect(body.error).toMatchObject({ code, failure_code: failure, receipt_id: expect.any(String) });
    const [failed] = receipts(h);
    expect(failed).toMatchObject({ action: "upload-symbols", verdict: "failed-closed", track: null });
    expect(failed!.payload).toMatchObject({ action: "upload-symbols", play: { edit_id: "failed-closed", track_changed: false },
      result: { status: "failed-closed", failure_code: "play_api_error" } });
    expect(failed!.payload.result.failure_reason).toContain(failure);
    expect(revision(h)).toBe(2);
    expect(locks(h)).toEqual({ n: 0 });
    expect(h.sqlite.prepare("SELECT * FROM play_distribution_state").all()).toEqual(before);
  });

  it("commit fails closed with a receipt when the stored mapping changed size", async () => {
    const h = await readyRelease();
    attachSealedMapping(h, { storedBytes: new TextEncoder().encode("tampered") });
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub();
    const response = await uploadSymbols(h, { mode: "commit" });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { gate: "immutable_binding", receipt_id: expect.any(String) } });
    expect(receipts(h)[0]).toMatchObject({ action: "upload-symbols", verdict: "failed-closed" });
  });

  it("commit fails closed when the adapter does not acknowledge every file", async () => {
    const h = await readyRelease();
    attachSealedMapping(h);
    const calls: Parameters<typeof recordingAdapter>[0] = [];
    h.env.PLAY_RELEASE_SERVICE = recordingAdapter(calls, (input) => ({ ok: true, value: {
      mode: "commit", edit_id: "edit-sym", package_name: input.packageName, version_code: input.versionCode,
      version_on_play: true, files: [], commit: { changes_in_review_behavior: "ERROR_IF_IN_REVIEW", changes_not_sent_for_review: false },
    } }));
    const response = await uploadSymbols(h, { mode: "commit" });
    expect(response.status).toBe(502);
    expect(receipts(h)[0]).toMatchObject({ action: "upload-symbols", verdict: "failed-closed" });
  });
});

/** Spend `used` calls of this hour's Play release-listing quota for the test package. */
function spendPlayQuota(sqlite: Database.Database, used: number, exhaustedUntil: number | null = null) {
  const now = Date.now();
  const start = Math.floor((now - 600_000) / 3_600_000) * 3_600_000 + 600_000;
  sqlite.prepare(`INSERT INTO upstream_quota_usage (quota_key, scope_key, window_start, used, exhausted_until, updated_at)
    VALUES ('google_play:tracks.releases.list', 'build.raft.app', ?, ?, ?, ?)`).run(start, used, exhaustedUntil, now);
  return { reset_at: start + 3_600_000 };
}

describe("app-wide Play review status", () => {
  it("reads every bound track live, and falls back to the poll's stored states when Play refuses one", async () => {
    const h = await readyRelease();
    const tracks = h.sqlite.prepare("SELECT internal_track, closed_track, production_track FROM app_google_play_bindings WHERE app_id='app'").get() as Record<string, string>;
    // The poll saw production earlier.
    h.sqlite.prepare(`INSERT INTO google_play_release_observations (app_id,package_name,play_track,version_code,state,revision,nonce,observed_at)
      SELECT 'app', package_name, ?, 12600002, 'RELEASE_LIFECYCLE_STATE_PUBLISHED', 1, 'n', 5000 FROM app_google_play_bindings WHERE app_id='app'`)
      .run(tracks.production_track);
    // A release that left the track long ago keeps its last observed state; it must not show as in review.
    h.sqlite.prepare(`INSERT INTO google_play_release_observations (app_id,package_name,play_track,version_code,state,revision,nonce,observed_at)
      SELECT 'app', package_name, ?, 12400004, 'RELEASE_LIFECYCLE_STATE_IN_REVIEW', 1, 'n2', 1000 FROM app_google_play_bindings WHERE app_id='app'`)
      .run(tracks.production_track);
    h.sqlite.prepare(`INSERT INTO google_play_release_observations (app_id,package_name,play_track,version_code,state,revision,nonce,observed_at)
      SELECT 'app', package_name, ?, 12700006, 'RELEASE_LIFECYCLE_STATE_IN_REVIEW', 1, 'n3', 6000 FROM app_google_play_bindings WHERE app_id='app'`)
      .run(tracks.production_track);
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub({ listReleaseStates: async (input) => {
      const track = input.tracks[input.handsTrack as "internal" | "closed" | "production"];
      if (input.handsTrack === "internal") {
        return { ok: true, value: [
          { releaseName: "1.27.0", track, activeArtifacts: [{ versionCode: 12700006 }], releaseLifecycleState: "RELEASE_LIFECYCLE_STATE_IN_REVIEW" },
          { releaseName: "other", track: "elsewhere", activeArtifacts: [{ versionCode: 1 }], releaseLifecycleState: "RELEASE_LIFECYCLE_STATE_DRAFT" },
        ] };
      }
      return { ok: false, error: { status: 403, code: "play_api_rejected", message: "refused" } };
    } });
    const res = await h.request("/api/apps/app/distributions/play/review-status");
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    const internal = body.tracks.find((t: any) => t.hands_track === "internal");
    expect(internal).toMatchObject({ source: "live", releases: [{ release_name: "1.27.0", state: "RELEASE_LIFECYCLE_STATE_IN_REVIEW", state_label: "审核中", version_codes: [12700006] }] });
    expect(body.in_review).toEqual([
      expect.objectContaining({ hands_track: "internal", version_codes: [12700006], source: "live" }),
      expect.objectContaining({ hands_track: "production", version_codes: [12700006], source: "stored" }),
    ]);
    const production = body.tracks.find((t: any) => t.hands_track === "production");
    expect(production).toMatchObject({ source: "stored", error_code: "play_api_rejected", releases: [
      { state: "RELEASE_LIFECYCLE_STATE_IN_REVIEW", version_codes: [12700006], observed_at: 6000 },
      { state: "RELEASE_LIFECYCLE_STATE_PUBLISHED", version_codes: [12600002], observed_at: 5000 },
    ] });
    expect(body.production_version_code).toBe(12600002);
    expect(JSON.stringify(body)).not.toContain("refused");

    h.sqlite.exec("UPDATE app_google_play_bindings SET enabled=0");
    expect((await h.request("/api/apps/app/distributions/play/review-status")).status).toBe(409);
  });

  it("serves the last answer Play gave from the snapshot, and reads live only when asked", async () => {
    const h = await readyRelease();
    let calls = 0; let refuse = false;
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub({ listReleaseStates: async (input: any) => {
      calls++;
      if (refuse) return { ok: false, error: { status: 503, code: "play_quota_exceeded", message: "quota" } };
      const track = input.tracks[input.handsTrack];
      return { ok: true, value: [{ releaseName: "1.28.0", track, activeArtifacts: [{ versionCode: 12800012 }], releaseLifecycleState: "RELEASE_LIFECYCLE_STATE_IN_REVIEW" }] };
    } } as any);
    // The poll reads every track once and stores each answer.
    await pollGooglePlayReleases(h.env, 1_000);
    expect(calls).toBe(4);
    const cached = await (await h.request("/api/apps/app/distributions/play/review-status")).json() as any;
    expect(calls).toBe(4);
    expect(cached.tracks.every((t: any) => t.source === "cached" && t.read_at === 1_000)).toBe(true);
    expect(cached.in_review).toHaveLength(4);
    expect(cached.in_review[0]).toMatchObject({ version_codes: [12800012], source: "cached" });
    // ?live=1 goes to Play and stores the newer answer.
    const live = await (await h.request("/api/apps/app/distributions/play/review-status?live=1")).json() as any;
    expect(calls).toBe(8);
    expect(live.tracks.every((t: any) => t.source === "live" && t.read_at > 1_000)).toBe(true);
    // A live read that fails falls back to the snapshot, saying why.
    refuse = true;
    const refused = await (await h.request("/api/apps/app/distributions/play/review-status?live=1")).json() as any;
    expect(refused.tracks[0]).toMatchObject({ source: "cached", error_code: "play_quota_exceeded" });
    expect(refused.tracks[0].read_at).toBe(live.tracks[0].read_at);
  });

  it("does not call Google when the interactive budget is used up, and falls back with the quota", async () => {
    const h = await readyRelease();
    let calls = 0;
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub({ listReleaseStates: async (input: any) => {
      calls++;
      return { ok: true, value: [{ releaseName: "1.28.0", track: input.tracks[input.handsTrack], activeArtifacts: [{ versionCode: 12800012 }], releaseLifecycleState: "RELEASE_LIFECYCLE_STATE_IN_REVIEW" }] };
    } } as any);
    await pollGooglePlayReleases(h.env, 1_000);
    expect(calls).toBe(4);
    // Eight calls this hour leave nothing for interactive reads (the gate keeps four).
    const { reset_at } = spendPlayQuota(h.sqlite, 8);
    const body = await (await h.request("/api/apps/app/distributions/play/review-status?live=1")).json() as any;
    expect(calls).toBe(4);
    expect(body.tracks).toHaveLength(4);
    for (const track of body.tracks) {
      expect(track).toMatchObject({ source: "cached", read_at: 1_000, error_code: "play_quota_exceeded",
        quota: { used: 8, limit: 12, reset_at, source: "hands_budget" } });
    }
    expect(h.sqlite.prepare("SELECT used FROM upstream_quota_usage WHERE window_start > 0").get()).toEqual({ used: 8 });
  });

  it("marks the quota exhausted when Google says so, and stops asking for the rest of the window", async () => {
    const h = await readyRelease();
    let calls = 0;
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub({ listReleaseStates: async () => {
      calls++; return { ok: false, error: { status: 503, code: "play_quota_exceeded", message: "quota" } };
    } } as any);
    const body = await (await h.request("/api/apps/app/distributions/play/review-status?live=1")).json() as any;
    expect(calls).toBe(1);
    expect(body.tracks[0]).toMatchObject({ source: "unavailable", error_code: "play_quota_exceeded", quota: { used: 1, limit: 12, source: "google" } });
    expect(body.tracks.slice(1).every((t: any) => t.error_code === "play_quota_exceeded" && t.quota.source === "hands_budget")).toBe(true);
    const row = h.sqlite.prepare("SELECT exhausted_until FROM upstream_quota_usage").get() as { exhausted_until: number };
    expect(row.exhausted_until).toBe(body.tracks[0].quota.reset_at);
  });

  it("says what Google answered when a live read fails", async () => {
    const h = await readyRelease();
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub({ listReleaseStates: async () => ({ ok: false, error: {
      status: 503, code: "play_quota_exceeded", message: "quota",
      cause: { stage: "list_release_states", provider_http_status: 403, provider_message: "Listing releases quota exceeded. ya29.leaked-token" },
    } }) } as any);
    const body = await (await h.request("/api/apps/app/distributions/play/review-status?live=1")).json() as any;
    expect(body.tracks[0]).toMatchObject({ error_code: "play_quota_exceeded",
      upstream: { service: "google_play", http_status: 403, message: "Listing releases quota exceeded. [redacted]" } });
    expect(JSON.stringify(body)).not.toContain("ya29.");
    // The poll's last failure keeps what Google said, shown with the access warning.
    h.sqlite.prepare(`INSERT INTO google_play_access_state (app_id, access, failing_since, last_failure_at, last_error_code, last_upstream_json)
      VALUES ('app', 'publishing', 1, 2, 'play_api_rejected', ?)`).run(JSON.stringify({ service: "google_play", http_status: 403, message: "The caller does not have permission" }));
    const warned = await (await h.request("/api/apps/app/distributions/play/review-status")).json() as any;
    expect(warned.publishing_access).toEqual({ failing_since: 1, last_error_code: "play_api_rejected",
      upstream: { service: "google_play", http_status: 403, message: "The caller does not have permission" } });
  });

  it("adds the track's current contents from an edit read when the release-state read is refused", async () => {
    const h = await readyRelease();
    const contentCalls: string[] = [];
    h.env.PLAY_RELEASE_SERVICE = playAdapterStub({
      listReleaseStates: async (input: any) => input.handsTrack === "internal"
        ? { ok: true, value: [] }
        : { ok: false, error: { status: 403, code: "play_api_rejected", message: "refused" } },
      readTrackContents: async (input: any) => {
        contentCalls.push(input.handsTrack);
        if (input.handsTrack === "closed") return { ok: false, error: { status: 403, code: "play_api_rejected", message: "refused too" } };
        return { ok: true, value: [{ name: "1.28.0", status: "inProgress", version_codes: [12800012], user_fraction: 0.2 }] };
      },
    } as any);
    const body = await (await h.request("/api/apps/app/distributions/play/review-status")).json() as any;
    const byTrack = (name: string) => body.tracks.find((t: any) => t.hands_track === name);
    // Live tracks never trigger the fallback; a refused fallback adds nothing.
    expect(contentCalls).not.toContain("internal");
    expect(byTrack("internal").track_contents).toBeUndefined();
    expect(byTrack("closed").track_contents).toBeUndefined();
    expect(byTrack("production")).toMatchObject({ source: "unavailable", error_code: "play_api_rejected",
      track_contents: [{ release_name: "1.28.0", status: "inProgress", version_codes: [12800012], user_fraction: 0.2 }] });
    // Edit contents carry no review state, so nothing is claimed to be in review.
    expect(body.in_review).toEqual([]);
  });
});
