import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CRASH_TYPES } from "../src/routes/feedback";
import { formatRaftNotificationMessage } from "../src/lib/raft_notification_content";

describe("non-fatal crash group notice", () => {
  it("says the group is non-fatal and not counted, and leaves fatal groups unchanged", () => {
    const base = { app: { name: "Raft Android" }, signature: "WebViewRendererGone@renderer", crash_type: "webview_renderer_gone", version_name: "1.26.0", version_code: 12600003 };
    const nonFatal = formatRaftNotificationMessage({ event: "crash:new_group", payload: { ...base, fatal: false } });
    expect(nonFatal).toContain("New non-fatal crash group");
    expect(nonFatal).toContain("Non-fatal: webview\\_renderer\\_gone · not counted as a crash");
    const fatal = formatRaftNotificationMessage({ event: "crash:new_group", payload: base });
    expect(fatal).toContain("New crash group");
    expect(fatal).not.toContain("Non-fatal");
  });
});

describe("first crash in a version notice", () => {
  it("names the signal, version and device", () => {
    const message = formatRaftNotificationMessage({
      event: "crash:new_in_version",
      payload: { app: { name: "Raft iOS" }, signature: "SIGSEGV@", version_name: "1.40.0", version_code: 14000004, device_model: "iPhone16,1", os_version: "18.2" },
    });
    expect(message).toContain("First crash of this kind in this version");
    expect(message).toContain("Group: SIGSEGV@");
    expect(message).toContain("Version: 1.40.0 (14000004)");
    expect(message).toContain("Device: iPhone16,1 · OS 18.2");
    const named = formatRaftNotificationMessage({
      event: "crash:new_in_version",
      payload: { app: { name: "Raft iOS" }, signature: "SIGSEGV@", device_model: "iPhone16,1", os_version: "iOS 18.2" },
    });
    expect(named).toContain("Device: iPhone16,1 · iOS 18.2");
  });
});

describe("crash_type query parameters", () => {
  it("accept every crash type the server classifies", () => {
    const schema = readFileSync(fileURLToPath(new URL("../src/openapi/feedback.ts", import.meta.url)), "utf8");
    const enums = [...schema.matchAll(/crash_type: z\.enum\(\[([^\]]*)\]\)/g)].map((m) => m[1] ?? "");
    expect(enums.length).toBeGreaterThanOrEqual(2);
    for (const list of enums) for (const type of CRASH_TYPES) expect([type, list.includes(`"${type}"`)]).toEqual([type, true]);
  });
});
