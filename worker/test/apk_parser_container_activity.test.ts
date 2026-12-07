// A container request that outlives sleepAfter (a delta patch of a large APK)
// must not have the container stopped under it.
import { describe, expect, it, vi } from "vitest";

const calls: string[] = [];
let release: (() => void) | null = null;

vi.mock("@cloudflare/containers", () => ({
  Container: class {
    containerFetch(): Promise<Response> {
      return new Promise((resolve) => { release = () => resolve(new Response("patch")); });
    }
    async onActivityExpired() { calls.push("stop"); }
    renewActivityTimeout() { calls.push("renew"); }
  },
  getRandom: () => { throw new Error("unused"); },
}));

const { ApkParserContainer } = await import("../src/index");

describe("ApkParserContainer idle timeout", () => {
  it("stays up while a request is in flight and may sleep once it ends", async () => {
    const container = new (ApkParserContainer as unknown as new () => {
      containerFetch(r: Request): Promise<Response>;
      onActivityExpired(): Promise<void>;
    })();
    const pending = container.containerFetch(new Request("http://container/generate-patch", { method: "POST" }));
    await container.onActivityExpired();
    expect(calls).toEqual([]);
    release!();
    expect(await (await pending).text()).toBe("patch");
    expect(calls).toEqual(["renew"]);
    await container.onActivityExpired();
    expect(calls).toEqual(["renew", "stop"]);
  });
});
