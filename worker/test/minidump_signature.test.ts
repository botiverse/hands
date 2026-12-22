/**
 * Minidump tickets: grouping signature and OS version come from the
 * container's stackwalk of the dump (Crashpad sends neither as annotations).
 */
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";

let stackwalk: Record<string, unknown> = {};
vi.mock("@cloudflare/containers", () => ({
  getRandom: async () => ({ fetch: async () => Response.json(stackwalk) }),
}));

const { symbolicateMinidumpCrashTicket, minidumpSignature, minidumpOsVersion } = await import("../src/routes/feedback");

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
  return { env, row };
}

describe("minidump signature and OS", () => {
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
    await symbolicateMinidumpCrashTicket(env, "app", "t1", null, "feedback/app/t1/minidump.dmp");
    expect(row()).toEqual({ signature: "SIGSEGV /SEGV_MAPERR@electron::ElectronBindings::Crash", os_version: "Linux 6.8.0-49-generic" });
  });

  it("keeps an OS version the client already reported, and works with a container that sends no OS", async () => {
    stackwalk = { crash_reason: "SIGSEGV", frames: [{ index: 0, module: "electron", function: "f" }], stack_text: "#00" };
    const { env, row } = environment("Windows 11");
    await symbolicateMinidumpCrashTicket(env, "app", "t1", null, "feedback/app/t1/minidump.dmp");
    expect(row()).toEqual({ signature: "SIGSEGV@f", os_version: "Windows 11" });
  });
});
