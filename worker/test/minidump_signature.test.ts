/**
 * Minidump tickets: grouping signature and OS version come from the
 * container's stackwalk of the dump (Crashpad sends neither as annotations).
 */
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";

let stackwalk: Record<string, unknown> = {};
let sent: Request | null = null;
vi.mock("@cloudflare/containers", () => ({
  getRandom: async () => ({ fetch: async (req: Request) => { sent = req; return Response.json(stackwalk); } }),
}));
let presign: string | null = null;
vi.mock("../src/lib/downloads", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/downloads")>()),
  privateDownloadUrl: async (_env: unknown, file: { key: string }) => presign && `${presign}/${file.key}`,
}));

const { symbolicateMinidumpCrashTicket, findMinidumpSymbols, minidumpSignature, minidumpOsVersion } = await import("../src/routes/feedback");
const NO_TARGET = { versionName: null, versionCode: null, platform: null, arch: null };

const MIGRATION_DIR = fileURLToPath(new URL("../../migrations/sql/", import.meta.url));

type BoundStatement = {
  _execute: () => { results: unknown[]; success: true; meta: { changes: number } };
  run: () => Promise<{ results: unknown[]; success: true; meta: { changes: number } }>;
  all: () => Promise<{ results: unknown[]; success: true; meta: { changes: number } }>;
  first: <T>() => Promise<T | null>;
};

function d1(db: Database.Database) {
  const prepare = (sql: string) => {
    const indexes: number[] = [];
    const normalized = sql.replace(/\?(\d+)/g, (_match, index) => {
      indexes.push(Number(index));
      return "?";
    });
    const statement = db.prepare(normalized);
    const bind = (...input: unknown[]): BoundStatement => {
      const params = (indexes.length > 0 ? indexes.map((index) => input[index - 1]) : input)
        .map((value) => value === undefined ? null : value);
      const execute = () => {
        if (statement.reader) {
          return { results: statement.all(...params), success: true as const, meta: { changes: 0 } };
        }
        const info = statement.run(...params);
        return { results: [], success: true as const, meta: { changes: info.changes } };
      };
      return {
        _execute: execute,
        run: async () => execute(),
        all: async () => execute(),
        first: async <T>() => (statement.get(...params) as T | undefined) ?? null,
      };
    };
    return {
      bind,
      run: () => bind().run(),
      all: () => bind().all(),
      first: <T>() => bind().first<T>(),
    };
  };
  return {
    prepare,
    batch: async (statements: BoundStatement[]) =>
      db.transaction(() => statements.map((statement) => statement._execute()))(),
  };
}


function environment(osVersion: string | null = null) {
  const sqlite = new Database(":memory:");
  for (const name of readdirSync(MIGRATION_DIR).sort()) {
    if (name.endsWith(".sql")) sqlite.exec(readFileSync(`${MIGRATION_DIR}${name}`, "utf8"));
  }
  sqlite.prepare(
    `INSERT INTO organizations (id, slug, name, external_provider, external_id, created_at)
     VALUES ('org', 'org', 'Org', 'raft', 'server', 1)`,
  ).run();
  sqlite.prepare(
    `INSERT INTO apps (id, org_id, slug, name, platform, client_key, created_at)
     VALUES ('app', 'org', 'desktop', 'Desktop', 'electron', 'client-key', 1)`,
  ).run();
  sqlite.prepare(
    `INSERT INTO feedback_tickets (id, app_id, kind, status, message, os_version, metadata_json, created_at, updated_at)
     VALUES ('t1', 'app', 'crash', 'open', 'Electron crash (renderer · 1.77.1)', ?, '{}', 1, 1)`,
  ).run(osVersion);
  const env = {
    DB: d1(sqlite),
    APK_BUCKET: { get: async () => ({ arrayBuffer: async () => new ArrayBuffer(8) }) },
  } as any;
  const row = () => sqlite.prepare("SELECT signature, os_version FROM feedback_tickets WHERE id = 't1'").get() as {
    signature: string | null; os_version: string | null;
  };
  const symbols = (id: string, build: { version_name: string; version_code: number }, platform: string, arch: string | null, createdAt = 1, uploadState = "ready") => {
    sqlite.prepare(
      `INSERT OR IGNORE INTO builds (id, app_id, status, version_name, version_code, created_at, updated_at) VALUES (?, 'app', 'succeeded', ?, ?, 1, 1)`,
    ).run(`b-${build.version_name}-${build.version_code}`, build.version_name, build.version_code);
    sqlite.prepare(
      `INSERT INTO build_assets (id, build_id, artifact_kind, platform, arch, variant, filetype, r2_key, file_hash, size_bytes, metadata_json, download_count, created_at)
       VALUES (?, ?, 'breakpad-symbols', ?, ?, NULL, 'breakpad.zip', ?, 'h', 1, ?, 0, ?)`,
    ).run(id, `b-${build.version_name}-${build.version_code}`, platform, arch, `sym/${id}`, JSON.stringify({ upload_state: uploadState }), createdAt);
  };
  const comment = () => (sqlite.prepare("SELECT symbolicated_stack FROM feedback_tickets WHERE id = 't1'").get() as { symbolicated_stack: string | null }).symbolicated_stack ?? "";
  return { env, row, symbols, comment };
}

describe("minidump signature and OS", () => {
  it("skips Chromium's CHECK reporting frames", () => {
    expect(minidumpSignature("EXC_BREAKPOINT", [
      { index: 0, module: "Electron Framework", function: "logging::LogMessage::~LogMessage()" },
      { index: 1, module: "Electron Framework", function: "logging::CheckError::~CheckError()" },
      { index: 2, module: "Electron Framework", function: "content::RenderFrameHostImpl::Foo(int)" },
    ])).toBe("EXC_BREAKPOINT@content::RenderFrameHostImpl::Foo");
  });

  it("names the first frame outside the OS runtime, without arguments", () => {
    expect(minidumpSignature("SIGSEGV /SEGV_MAPERR", [
      { index: 0, module: "libc.so.6", function: "raise" },
      { index: 1, module: "electron", function: "electron::ElectronBindings::Crash(gin::Arguments*)" },
    ])).toBe("SIGSEGV /SEGV_MAPERR@electron::ElectronBindings::Crash");
  });

  it("falls back to module + offset without symbols, and to the top frame when all are system", () => {
    expect(minidumpSignature("EXCEPTION_ACCESS_VIOLATION_READ", [
      { index: 0, module: "ntdll.dll", function: null, offset: "0x1a2b" },
      { index: 1, module: "Raft.exe", function: null, offset: "0x12f00" },
    ])).toBe("EXCEPTION_ACCESS_VIOLATION_READ@Raft.exe + 0x12f00");
    expect(minidumpSignature(null, [
      { index: 0, module: "libsystem_kernel.dylib", function: "__pthread_kill" },
    ])).toBe("UnknownCrash@__pthread_kill");
    expect(minidumpSignature("SIGABRT", [])).toBeNull();
  });

  it("joins the dump's OS name and version", () => {
    expect(minidumpOsVersion("Mac OS X", "14.5.0 23F79")).toBe("Mac OS X 14.5.0 23F79");
    expect(minidumpOsVersion(null, null)).toBeNull();
  });

  it("stores both on the ticket after stackwalk", async () => {
    stackwalk = {
      crash_reason: "SIGSEGV /SEGV_MAPERR", os: "Linux", os_version: "6.8.0-49-generic",
      frames: [{ index: 0, module: "electron", function: "electron::ElectronBindings::Crash()" }],
      stack_text: "#00 electron — electron::ElectronBindings::Crash()",
    };
    const { env, row } = environment();
    await symbolicateMinidumpCrashTicket(env, "app", "t1", NO_TARGET, "feedback/app/t1/minidump.dmp");
    expect(row()).toEqual({ signature: "SIGSEGV /SEGV_MAPERR@electron::ElectronBindings::Crash", os_version: "Linux 6.8.0-49-generic" });
  });

  it("keeps an OS version the client already reported, and works with a container that sends no OS", async () => {
    stackwalk = { crash_reason: "SIGSEGV", frames: [{ index: 0, module: "electron", function: "f" }], stack_text: "#00" };
    const { env, row } = environment("Windows 11");
    await symbolicateMinidumpCrashTicket(env, "app", "t1", NO_TARGET, "feedback/app/t1/minidump.dmp");
    expect(row()).toEqual({ signature: "SIGSEGV@f", os_version: "Windows 11" });
  });
});

describe("minidump symbol lookup", () => {
  const client = { versionName: "1.77.1", versionCode: 1770100, platform: "darwin", arch: "arm64" };

  it("matches the version name when the client's version code differs, per platform and arch", async () => {
    const { env, symbols } = environment();
    symbols("mac-arm", { version_name: "1.77.1", version_code: 1077001 }, "darwin", "arm64", 1);
    symbols("mac-x64", { version_name: "1.77.1", version_code: 1077001 }, "darwin", "x64", 2);
    symbols("win", { version_name: "1.77.1", version_code: 1077001 }, "win32", "x64", 3);
    symbols("old", { version_name: "1.77.0", version_code: 1077000 }, "darwin", "arm64", 4);
    expect((await findMinidumpSymbols(env, "app", client))?.r2_key).toBe("sym/mac-arm");
    expect((await findMinidumpSymbols(env, "app", { ...client, arch: "x64" }))?.r2_key).toBe("sym/mac-x64");
    expect((await findMinidumpSymbols(env, "app", { ...client, platform: "win32", arch: "x64" }))?.r2_key).toBe("sym/win");
    expect(await findMinidumpSymbols(env, "app", { ...client, platform: "linux", arch: "x64" })).toBeNull();
  });

  it("prefers a build whose version code also matches, ", async () => {
    const { env, symbols } = environment();
    symbols("exact", { version_name: "1.77.1", version_code: 1770100 }, "darwin", "arm64", 1);
    symbols("newer-name-only", { version_name: "1.77.1", version_code: 1077001 }, "darwin", "arm64", 2);
    expect((await findMinidumpSymbols(env, "app", client))?.r2_key).toBe("sym/exact");
  });

  it("does not let a different version that shares the client's code beat the version name", async () => {
    const { env, symbols } = environment();
    symbols("right", { version_name: "1.77.1", version_code: 1077001 }, "darwin", "arm64", 1);
    symbols("code-only", { version_name: "1.0.77", version_code: 1770100 }, "darwin", "arm64", 2);
    expect((await findMinidumpSymbols(env, "app", client))?.r2_key).toBe("sym/right");
  });

  it("falls back to an archive published without an arch, after the client's target", async () => {
    const { env, symbols } = environment();
    symbols("legacy", { version_name: "1.77.1", version_code: 1077001 }, "win32", null, 2);
    expect((await findMinidumpSymbols(env, "app", client))?.r2_key).toBe("sym/legacy");
    expect((await findMinidumpSymbols(env, "app", { ...client, platform: null, arch: null }))?.r2_key).toBe("sym/legacy");
    symbols("target", { version_name: "1.77.1", version_code: 1077001 }, "DARWIN", "ARM64", 1);
    expect((await findMinidumpSymbols(env, "app", client))?.r2_key).toBe("sym/target");
  });

  it("ignores an upload that has not completed", async () => {
    const { env, symbols } = environment();
    symbols("pending", { version_name: "1.77.1", version_code: 1077001 }, "darwin", "arm64", 1, "pending_upload");
    expect(await findMinidumpSymbols(env, "app", client)).toBeNull();
  });

  it("uses nothing without a platform and arch", async () => {
    const { env, symbols } = environment();
    symbols("mac-arm", { version_name: "1.77.1", version_code: 1077001 }, "darwin", "arm64");
    expect(await findMinidumpSymbols(env, "app", { ...client, arch: null })).toBeNull();
    expect(await findMinidumpSymbols(env, "app", NO_TARGET)).toBeNull();
  });

  it("hands the container a presigned URL instead of the archive", async () => {
    stackwalk = { crash_reason: "SIGSEGV", frames: [{ index: 0, module: "Electron Framework", function: "f" }], stack_text: "#00" };
    const { env, symbols } = environment();
    symbols("mac-arm", { version_name: "1.77.1", version_code: 1077001 }, "darwin", "arm64");
    const reads: string[] = [];
    env.APK_BUCKET = { get: async (key: string) => { reads.push(key); return { arrayBuffer: async () => new ArrayBuffer(8) }; } };
    presign = "https://r2.example";
    try {
      await symbolicateMinidumpCrashTicket(env, "app", "t1", client, "feedback/app/t1/minidump.dmp");
    } finally {
      presign = null;
    }
    expect(sent?.headers.get("x-symbols-url")).toBe("https://r2.example/sym/mac-arm");
    expect(reads).toEqual(["feedback/app/t1/minidump.dmp"]);
    expect((await sent!.formData()).get("symbols")).toBeNull();
  });

  it("reports missing symbols when the container loaded none", async () => {
    stackwalk = { crash_reason: "SIGSEGV", symbol_modules: 0, frames: [{ index: 0, module: "Electron Framework", offset: "0x10" }], stack_text: "#00 Electron Framework + 0x10" };
    const { env, symbols, comment } = environment();
    symbols("mac-arm", { version_name: "1.77.1", version_code: 1077001 }, "darwin", "arm64");
    presign = "https://r2.example";
    try {
      await symbolicateMinidumpCrashTicket(env, "app", "t1", client, "feedback/app/t1/minidump.dmp");
    } finally {
      presign = null;
    }
    expect(comment()).toContain("no breakpad-symbols asset");
  });
});
