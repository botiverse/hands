import { describe, expect, it, vi } from "vitest";
vi.mock("@cloudflare/containers", () => ({ Container: class {}, getRandom: () => { throw new Error("unused"); } }));
const { default: worker } = await import("../src/index");

describe("release notes JSON query", () => {
  it.each([["1000100", 404], ["abc", 400]])("version_code=%s answers %i", async (versionCode, status) => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    const DB = { prepare: () => ({ bind: () => ({ first: async () => null }) }) };
    const response = await worker.fetch(
      new Request(`https://hands.test/public/v2/apps/missing/release-notes?version_code=${versionCode}`),
      { DB } as unknown as Env,
      { waitUntil() {}, passThroughOnException() {} } as any,
    );
    expect(response.status).toBe(status);
  });
});
