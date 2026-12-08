import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LAST_ERROR_MAX_AGE_MS, lastErrorPath, readRecentLastError, recordLastError } from "./last_error.js";

describe("last CLI error", () => {
  let dir: string;
  let previous: string | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "hands-last-error-"));
    previous = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = dir;
  });
  afterEach(() => {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previous;
    rmSync(dir, { recursive: true, force: true });
  });

  it("stores a bounded, redacted entry readable only by the user, and expires it", () => {
    recordLastError({ command: "releases publish", message: `token=hk_${"a".repeat(40)} ${"x".repeat(500)}`, status: 502, request_id: "r1" }, 1000);
    expect(lastErrorPath()).toBe(join(dir, "hands", "last-error.json"));
    expect(statSync(lastErrorPath()).mode & 0o777).toBe(0o600);
    const stored = readRecentLastError(2000)!;
    expect(stored).toMatchObject({ at: 1000, command: "releases publish", status: 502, request_id: "r1" });
    expect(stored.message.length).toBeLessThanOrEqual(300);
    expect(readFileSync(lastErrorPath(), "utf8")).not.toContain("a".repeat(40));
    expect(readRecentLastError(1000 + LAST_ERROR_MAX_AGE_MS + 1)).toBeNull();
  });

  it("returns null when nothing was recorded", () => {
    expect(readRecentLastError()).toBeNull();
  });
});
