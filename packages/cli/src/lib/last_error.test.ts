import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LAST_ERROR_MAX_AGE_MS, clearLastError, lastErrorPath, readRecentLastError, recordLastError } from "./last_error.js";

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

  it("stores only identifiers, readable only by the user, and expires them", () => {
    recordLastError({ command: "releases publish", error_name: "QuiverApiError", status: 502, code: "upstream_failed", request_id: "a66c9f0a-DFW" }, 1000);
    expect(lastErrorPath()).toBe(join(dir, "hands", "last-error.json"));
    expect(statSync(lastErrorPath()).mode & 0o777).toBe(0o600);
    expect(readRecentLastError(2000)).toEqual({
      at: 1000, command: "releases publish", error_name: "QuiverApiError", status: 502, code: "upstream_failed", request_id: "a66c9f0a-DFW",
    });
    expect(readRecentLastError(1000 + LAST_ERROR_MAX_AGE_MS + 1)).toBeNull();
    clearLastError();
    expect(readRecentLastError(2000)).toBeNull();
  });

  it("drops fields that are not plain identifiers", () => {
    recordLastError({ command: "api", error_name: "Error: --password hunter2", code: "bad code with spaces", request_id: "x".repeat(200) }, 1000);
    expect(readFileSync(lastErrorPath(), "utf8")).not.toContain("hunter2");
    expect(readRecentLastError(1000)).toEqual({ at: 1000, command: "api", error_name: "Error" });
  });

  it("returns null when nothing was recorded", () => {
    expect(readRecentLastError()).toBeNull();
  });
});
