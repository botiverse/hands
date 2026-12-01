/**
 * Route roles for AppGallery: the invitation-test pipeline is reachable by a
 * publisher deploy token (CI), everything that edits the app stays admin.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
function role(method: string, path: string) {
  const m = source.match(new RegExp(`bindAdmin\\("${method}", "${path.replace(/[/:.-]/g, (ch) => `\\${ch}`)}", requireAppRole\\("(\\w+)"\\)`));
  return m?.[1] ?? null;
}

describe("AGC route roles", () => {
  it("lets a publisher drive the invitation-test pipeline", () => {
    expect(role("post", "/api/apps/:appId/builds/:buildId/agc-invitation-test")).toBe("publisher");
    expect(role("get", "/api/apps/:appId/builds/:buildId/agc-invitation-test")).toBe("publisher");
    expect(role("get", "/api/apps/:appId/agc-submissions/:submissionId")).toBe("publisher");
    expect(role("post", "/api/apps/:appId/agc-submissions/:submissionId/copy-listing")).toBe("publisher");
    expect(role("post", "/api/apps/:appId/agc-submissions/:submissionId/submit")).toBe("publisher");
  });

  it("keeps groups, testers, listing edits, credentials and formal packages admin", () => {
    for (const [method, path] of [
      ["post", "/api/apps/:appId/agc-test-groups"],
      ["post", "/api/apps/:appId/agc-test-groups/:groupId/testers"],
      ["put", "/api/apps/:appId/agc-listing/info"],
      ["put", "/api/apps/:appId/agc-listing/languages/:lang"],
      ["post", "/api/apps/:appId/agc-listing/images"],
      ["put", "/api/apps/:appId/agc-credentials"],
      ["post", "/api/apps/:appId/builds/:buildId/agc-market-package"],
      ["get", "/api/apps/:appId/agc-app-info"],
      ["get", "/api/apps/:appId/agc-test-groups"],
      ["get", "/api/apps/:appId/agc-test-groups/:groupId/testers"],
      ["get", "/api/apps/:appId/agc-credentials"],
      ["put", "/api/apps/:appId/agc-public-test"],
    ] as const) expect(role(method, path), path).toBe("admin");
  });
});
