/**
 * Smoke tests for the quiver CLI.
 *
 * Run: `pnpm --filter @botiverse/hands-cli test`
 *
 * v1 tests cover: config load/save (without leaking the real file),
 * + apiRequest routing (against a tiny local http.createServer stub).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { Command } from "commander";
import fixturePolicy from "./fixtures/collect-policy.json";

describe("config round-trip", () => {
  let dir: string;
  let originalXdg: string | undefined;
  let originalHandsApi: string | undefined;
  let originalQuiverApi: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "quiver-cli-"));
    originalXdg = process.env.XDG_CONFIG_HOME;
    originalHandsApi = process.env.HANDS_API;
    originalQuiverApi = process.env.QUIVER_API;
    process.env.XDG_CONFIG_HOME = dir;
    delete process.env.HANDS_API;
    delete process.env.QUIVER_API;
    // These tests exercise the HUMAN config path; clear any inherited agent markers
    // (the test runner may itself be a managed agent) so admission is `human`.
    delete process.env.SLOCK_CLI_TRANSPORT_DIR;
    delete process.env.SLOCK_HOME;
    delete process.env.SLOCK_AGENT_ID;
  });

  afterEach(() => {
    if (originalXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = originalXdg;
    if (originalHandsApi === undefined) delete process.env.HANDS_API;
    else process.env.HANDS_API = originalHandsApi;
    if (originalQuiverApi === undefined) delete process.env.QUIVER_API;
    else process.env.QUIVER_API = originalQuiverApi;
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  });

  it("returns empty config when no file exists", async () => {
    const { getConfig, resolveApiBase } = await import("../src/lib/config.js");
    expect(getConfig()).toEqual({});
    expect(resolveApiBase()).toBe("https://hands.build");
  });

  it("saveConfig persists to the XDG path", async () => {
    const { saveConfig, getConfig } = await import("../src/lib/config.js");
    saveConfig({ apiBase: "https://example.test", sessionCookie: "tok123" });
    const path = join(dir, "hands", "auth.json");
    expect(existsSync(path)).toBe(true);
    const raw = JSON.parse(readFileSync(path, "utf8"));
    expect(raw.apiBase).toBe("https://example.test");
    expect(raw.sessionCookie).toBe("tok123");
    expect(getConfig().apiBase).toBe("https://example.test");
  });
});

describe("incomplete agent environment fails loudly, not as a 401", () => {
  // Regression: with SOME agent markers present but not all, admission is fail_closed and
  // no credential can be sent. That used to resolve to an undefined bearer, so the request
  // went out unauthenticated and the user saw a bare 401 - which reads exactly like an
  // expired or revoked token. It is not one. The failure must name the environment as the
  // cause and say how to proceed.
  let server: ReturnType<typeof createServer>;
  let baseUrl: string;
  let requests = 0;
  let lastAuthorization: string | null = null;
  const saved: Record<string, string | undefined> = {};

  beforeEach(async () => {
    for (const k of ["SLOCK_CLI_TRANSPORT_DIR", "SLOCK_HOME", "SLOCK_AGENT_ID", "QUIVER_API"]) {
      saved[k] = process.env[k];
    }
    requests = 0;
    lastAuthorization = null;
    server = createServer((_req, res) => {
      requests += 1;
      lastAuthorization = _req.headers.authorization ?? null;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ apps: [] }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("bad address");
    baseUrl = `http://127.0.0.1:${addr.port}`;
    process.env.QUIVER_API = baseUrl;
  });

  afterEach(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("throws AgentEnvironmentError naming the missing marker instead of sending an unauthenticated request", async () => {
    // Exactly the reported shape: two of three markers, SLOCK_AGENT_ID absent.
    process.env.SLOCK_HOME = tmpdir();
    process.env.SLOCK_CLI_TRANSPORT_DIR = tmpdir();
    delete process.env.SLOCK_AGENT_ID;
    const { apiRequest, AgentEnvironmentError } = await import("../src/lib/api.js");
    await expect(apiRequest("/api/apps")).rejects.toBeInstanceOf(AgentEnvironmentError);
    // The whole point: no request is issued at all, so nothing can look like a 401.
    expect(requests).toBe(0);
  });

  it("the message says the environment is the cause, not the credential", async () => {
    process.env.SLOCK_HOME = tmpdir();
    process.env.SLOCK_CLI_TRANSPORT_DIR = tmpdir();
    delete process.env.SLOCK_AGENT_ID;
    const { apiRequest } = await import("../src/lib/api.js");
    const err = await apiRequest("/api/apps").then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err).not.toBeNull();
    expect(err!.message).toContain("SLOCK_AGENT_ID");
    expect(err!.message).toMatch(/not an expired token/i);
  });

  it("names every missing marker, not just the first", async () => {
    delete process.env.SLOCK_CLI_TRANSPORT_DIR;
    delete process.env.SLOCK_HOME;
    process.env.SLOCK_AGENT_ID = "agent-7"; // one of three present
    const { apiRequest } = await import("../src/lib/api.js");
    const err = await apiRequest("/api/apps").then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err!.message).toContain("SLOCK_CLI_TRANSPORT_DIR");
    expect(err!.message).toContain("SLOCK_HOME");
    expect(requests).toBe(0);
  });

  it("does NOT use a human credential that happens to be in the environment (no silent downgrade)", async () => {
    // The safety property: fail_closed must not fall back to ambient human credentials.
    // Asserting only "it throws" would pass even if a future edit read the human token
    // first and threw later; assert the human token never reaches the wire.
    process.env.SLOCK_HOME = tmpdir();
    process.env.SLOCK_CLI_TRANSPORT_DIR = tmpdir();
    delete process.env.SLOCK_AGENT_ID;
    process.env.QUIVER_AUTH_TOKEN = "human-token-must-not-be-used";
    const { apiRequest } = await import("../src/lib/api.js");
    await expect(apiRequest("/api/apps")).rejects.toThrow();
    expect(requests).toBe(0);
    expect(lastAuthorization).toBeNull();
    delete process.env.QUIVER_AUTH_TOKEN;
  });

  it("distinguishes 2/3 (fail loudly) from 0/3 (human path with no markers)", async () => {
    // 2/3 must throw; 0/3 is a legitimate human/CI environment and must NOT throw. Keeping
    // them in one case would hide a future change that merges the two states.
    process.env.SLOCK_HOME = tmpdir();
    process.env.SLOCK_CLI_TRANSPORT_DIR = tmpdir();
    delete process.env.SLOCK_AGENT_ID;
    const { apiRequest } = await import("../src/lib/api.js");
    await expect(apiRequest("/api/apps")).rejects.toThrow();

    delete process.env.SLOCK_CLI_TRANSPORT_DIR;
    delete process.env.SLOCK_HOME;
    delete process.env.SLOCK_AGENT_ID;
    const out = await apiRequest<{ apps: unknown[] }>("/api/apps");
    expect(out.apps).toEqual([]);
  });

  it("a clean human environment is unaffected (no markers at all)", async () => {
    delete process.env.SLOCK_CLI_TRANSPORT_DIR;
    delete process.env.SLOCK_HOME;
    delete process.env.SLOCK_AGENT_ID;
    const { apiRequest } = await import("../src/lib/api.js");
    const out = await apiRequest<{ apps: unknown[] }>("/api/apps");
    expect(out.apps).toEqual([]);
    expect(requests).toBe(1);
  });
});


describe("apiRequest", () => {
  let server: ReturnType<typeof createServer>;
  let baseUrl: string;
  let lastCookie: string | null = null;
  let lastAuthorization: string | null = null;

  beforeEach(async () => {
    // Human/CI auth path: clear inherited agent markers so admission is `human`.
    delete process.env.SLOCK_CLI_TRANSPORT_DIR;
    delete process.env.SLOCK_HOME;
    delete process.env.SLOCK_AGENT_ID;
    server = createServer((req, res) => {
      lastCookie = req.headers.cookie ?? null;
      lastAuthorization = req.headers.authorization ?? null;
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/auth/me") {
        res.end(JSON.stringify({ account: { id: "u1", display_name: "Test" } }));
        return;
      }
      if (req.url?.startsWith("/api/apps")) {
        res.end(JSON.stringify({ apps: [] }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not found" }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("bad address");
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  it("treats the legacy QUIVER_SESSION_COOKIE env var as bearer auth", async () => {
    process.env.QUIVER_SESSION_COOKIE = "abc123";
    process.env.QUIVER_API = baseUrl;
    const { apiRequest } = await import("../src/lib/api.js");
    const me = await apiRequest<{ account: { id: string } }>("/api/auth/me");
    expect(me.account.id).toBe("u1");
    expect(lastAuthorization).toBe("Bearer abc123");
    expect(lastCookie).toBeNull();
    delete process.env.QUIVER_SESSION_COOKIE;
    delete process.env.QUIVER_API;
  });

  it("prefers QUIVER_AUTH_TOKEN over the legacy session variable", async () => {
    process.env.QUIVER_SESSION_COOKIE = "cookie-token";
    process.env.QUIVER_AUTH_TOKEN = "bearer-token";
    process.env.QUIVER_API = baseUrl;
    const { apiRequest } = await import("../src/lib/api.js");
    const me = await apiRequest<{ account: { id: string } }>("/api/auth/me");
    expect(me.account.id).toBe("u1");
    expect(lastAuthorization).toBe("Bearer bearer-token");
    expect(lastCookie).toBeNull();
    delete process.env.QUIVER_SESSION_COOKIE;
    delete process.env.QUIVER_AUTH_TOKEN;
    delete process.env.QUIVER_API;
  });

  it("throws QuiverApiError on non-2xx", async () => {
    process.env.QUIVER_API = baseUrl;
    const { apiRequest, QuiverApiError } = await import("../src/lib/api.js");
    await expect(apiRequest("/api/missing")).rejects.toBeInstanceOf(QuiverApiError);
    delete process.env.QUIVER_API;
  });
});

describe("release share commands", () => {
  it("creates permanent shares by default and sends expiry only when explicitly requested", async () => {
    const requests: Array<{ method: string; url: string; body?: unknown }> = [];
    const server = createServer(async (req, res) => {
      let body: unknown;
      if (req.headers["content-type"]?.includes("application/json")) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      }
      requests.push({ method: req.method ?? "GET", url: req.url ?? "", body });
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/apps") {
        return res.end(JSON.stringify({ apps: [{ id: "app-1", slug: "raft-android" }] }));
      }
      if (req.url?.startsWith("/api/apps/app-1/releases/release-1/shares")) {
        return res.end(JSON.stringify({
          id: "share-1",
          release_id: "release-1",
          expires_at: body && typeof body === "object" && "ttl_seconds" in body
            ? Date.now() + Number((body as { ttl_seconds: number }).ttl_seconds) * 1000
            : null,
          revoked_at: null,
        }));
      }
      res.statusCode = 404;
      return res.end(JSON.stringify({ error: "not found" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("bad address");
    const originalApi = process.env.HANDS_API;
    const originalToken = process.env.HANDS_BEARER_TOKEN;
    process.env.HANDS_API = `http://127.0.0.1:${address.port}`;
    process.env.HANDS_BEARER_TOKEN = "test-token";
    try {
      const { registerReleaseCommands } = await import("../src/commands/releases.js");
      const run = async (...args: string[]) => {
        const program = new Command();
        registerReleaseCommands(program);
        await program.parseAsync(["node", "hands", "releases", ...args]);
      };

      await run("share", "raft-android", "release-1");
      await run("share", "raft-android", "release-1", "--ttl-seconds", "3600");
      await run("update-share", "raft-android", "release-1", "share-1", "--never-expires");

      const mutations = requests.filter((request) => request.method === "POST" || request.method === "PATCH");
      expect(mutations).toEqual([
        { method: "POST", url: "/api/apps/app-1/releases/release-1/shares", body: {} },
        { method: "POST", url: "/api/apps/app-1/releases/release-1/shares", body: { ttl_seconds: 3600 } },
        { method: "PATCH", url: "/api/apps/app-1/releases/release-1/shares/share-1", body: { expires_at: null } },
      ]);
    } finally {
      if (originalApi === undefined) delete process.env.HANDS_API;
      else process.env.HANDS_API = originalApi;
      if (originalToken === undefined) delete process.env.HANDS_BEARER_TOKEN;
      else process.env.HANDS_BEARER_TOKEN = originalToken;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("rebinds through the closed API with an explicit expected current release", async () => {
    const requests: Array<{ method: string; url: string; body?: unknown }> = [];
    const server = createServer(async (req, res) => {
      let body: unknown;
      if (req.headers["content-type"]?.includes("application/json")) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      }
      requests.push({ method: req.method ?? "GET", url: req.url ?? "", body });
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/apps") {
        return res.end(JSON.stringify({ apps: [{ id: "app-1", slug: "raft-android" }] }));
      }
      if (req.url === "/api/apps/app-1/shares/share-1/rebind" && req.method === "POST") {
        return res.end(JSON.stringify({
          id: "share-1",
          previous_release_id: "release-old",
          release_id: "release-new",
          target: { version_name: "1.9.1", version_code: 1090101, file_hash: "target-hash" },
        }));
      }
      res.statusCode = 404;
      return res.end(JSON.stringify({ error: "not found" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("bad address");
    const originalApi = process.env.HANDS_API;
    const originalToken = process.env.HANDS_BEARER_TOKEN;
    process.env.HANDS_API = `http://127.0.0.1:${address.port}`;
    process.env.HANDS_BEARER_TOKEN = "test-token";
    try {
      const program = new Command();
      const { registerReleaseCommands } = await import("../src/commands/releases.js");
      registerReleaseCommands(program);
      await program.parseAsync([
        "node", "hands", "releases", "rebind-share", "raft-android", "share-1",
        "--from", "release-old", "--to", "release-new",
      ]);
      expect(requests.at(-1)).toEqual({
        method: "POST",
        url: "/api/apps/app-1/shares/share-1/rebind",
        body: { expected_release_id: "release-old", target_release_id: "release-new" },
      });
    } finally {
      if (originalApi === undefined) delete process.env.HANDS_API;
      else process.env.HANDS_API = originalApi;
      if (originalToken === undefined) delete process.env.HANDS_BEARER_TOKEN;
      else process.env.HANDS_BEARER_TOKEN = originalToken;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("app provisioning commands", () => {
  it("creates a web app and explicitly reads its client key without verbose-log leakage", async () => {
    const requests: Array<{ method: string; url: string; body?: unknown }> = [];
    const clientKey = "qk_test_client_key_value";
    const server = createServer(async (req, res) => {
      let body: unknown;
      if (req.headers["content-type"]?.includes("application/json")) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      }
      requests.push({ method: req.method ?? "GET", url: req.url ?? "", body });
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/apps" && req.method === "POST") {
        res.statusCode = 201;
        return res.end(JSON.stringify({
          id: "11111111-1111-4111-8111-111111111111",
          org_id: "raft_target",
          slug: "hands-example-web",
          name: "Hands Example Web",
          platform: "web",
        }));
      }
      if (req.url === "/api/apps" && req.method === "GET") {
        return res.end(JSON.stringify({
          apps: [{
            id: "11111111-1111-4111-8111-111111111111",
            slug: "hands-example-web",
            name: "Hands Example Web",
            platform: "web",
            archived: 0,
            default_channel_slug: "main",
            created_at: 1,
          }],
        }));
      }
      if (req.url === "/api/apps/11111111-1111-4111-8111-111111111111/client-key") {
        return res.end(JSON.stringify({
          app_id: "11111111-1111-4111-8111-111111111111",
          client_key: clientKey,
        }));
      }
      res.statusCode = 404;
      return res.end(JSON.stringify({ error: "not found" }));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("bad address");
    const originalApi = process.env.HANDS_API;
    const originalToken = process.env.HANDS_BEARER_TOKEN;
    const originalVerbose = process.env.HANDS_VERBOSE;
    process.env.HANDS_API = `http://127.0.0.1:${address.port}`;
    process.env.HANDS_BEARER_TOKEN = "test-token";
    process.env.HANDS_VERBOSE = "1";
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      const { registerAppCommands } = await import("../src/commands/apps.js");
      const createProgram = new Command();
      registerAppCommands(createProgram);
      await createProgram.parseAsync([
        "node", "hands", "apps", "create",
        "--slug", "hands-example-web",
        "--name", "Hands Example Web",
        "--platform", "web",
        "--description", "Hands web app example",
      ]);

      const keyProgram = new Command();
      registerAppCommands(keyProgram);
      await keyProgram.parseAsync([
        "node", "hands", "apps", "client-key", "hands-example-web",
      ]);

      expect(requests.find((request) => request.method === "POST")).toMatchObject({
        url: "/api/apps",
        body: {
          slug: "hands-example-web",
          name: "Hands Example Web",
          platform: "web",
          description: "Hands web app example",
        },
      });
      expect(requests.map((request) => request.url)).toContain(
        "/api/apps/11111111-1111-4111-8111-111111111111/client-key",
      );
      expect(log.mock.calls.flat().join("\n")).toContain(clientKey);
      expect(error.mock.calls.flat().join("\n")).not.toContain(clientKey);
    } finally {
      log.mockRestore();
      error.mockRestore();
      if (originalApi === undefined) delete process.env.HANDS_API;
      else process.env.HANDS_API = originalApi;
      if (originalToken === undefined) delete process.env.HANDS_BEARER_TOKEN;
      else process.env.HANDS_BEARER_TOKEN = originalToken;
      if (originalVerbose === undefined) delete process.env.HANDS_VERBOSE;
      else process.env.HANDS_VERBOSE = originalVerbose;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("device-group rollout commands", () => {
  it("creates and updates a device group, then applies it as a release scope", async () => {
    const requests: Array<{ method: string; url: string; body?: any }> = [];
    const server = createServer(async (req, res) => {
      let body: any = undefined;
      if (req.headers["content-type"]?.includes("application/json")) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      }
      requests.push({ method: req.method ?? "GET", url: req.url ?? "", body });
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/apps") {
        return res.end(JSON.stringify({ apps: [{ id: "app-1", slug: "raft-android" }] }));
      }
      if (req.url === "/api/apps/app-1/device-groups" && req.method === "POST") {
        return res.end(JSON.stringify({ id: "group-1", name: "Artin test devices", member_count: 0, members: [] }));
      }
      if (req.url === "/api/apps/app-1/device-groups/group-1" && req.method === "PATCH") {
        return res.end(JSON.stringify({
          id: "group-1",
          name: "Artin test tablets",
          description: "Physical acceptance devices",
          member_count: 0,
          members: [],
        }));
      }
      if (req.url === "/api/apps/app-1/releases/release-1" && req.method === "PATCH") {
        return res.end(JSON.stringify({ id: "release-1", status: "draft" }));
      }
      if (req.url === "/api/apps/app-1/releases/release-1" && req.method === "GET") {
        return res.end(JSON.stringify({
          release: { id: "release-1", status: "draft", revision: 7 },
          scopes: [{ scope_type: "device_group", scope_value: "group-1" }],
        }));
      }
      if (req.url === "/api/apps/app-1/releases/release-1/publish" && req.method === "POST") {
        return res.end(JSON.stringify({ id: "release-1", status: "active" }));
      }
      res.statusCode = 404;
      return res.end(JSON.stringify({ error: "not found" }));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("bad address");
    const originalApi = process.env.HANDS_API;
    const originalToken = process.env.HANDS_BEARER_TOKEN;
    process.env.HANDS_API = `http://127.0.0.1:${address.port}`;
    process.env.HANDS_BEARER_TOKEN = "test-token";

    try {
      const { registerDeviceGroupCommands } = await import("../src/commands/device_groups.js");
      const { registerReleaseCommands } = await import("../src/commands/releases.js");

      const groupsProgram = new Command();
      registerDeviceGroupCommands(groupsProgram);
      await groupsProgram.parseAsync([
        "node", "hands", "device-groups", "create", "raft-android",
        "--name", "Artin test devices",
      ]);
      const updateProgram = new Command();
      registerDeviceGroupCommands(updateProgram);
      await updateProgram.parseAsync([
        "node", "hands", "device-groups", "update", "raft-android", "group-1",
        "--name", "Artin test tablets",
        "--description", "Physical acceptance devices",
      ]);

      const releasesProgram = new Command();
      registerReleaseCommands(releasesProgram);
      await releasesProgram.parseAsync([
        "node", "hands", "releases", "update", "raft-android", "release-1",
        "--device-group", "group-1",
      ]);
      const publishProgram = new Command();
      registerReleaseCommands(publishProgram);
      await publishProgram.parseAsync([
        "node", "hands", "releases", "publish", "raft-android", "release-1",
        "--device-group", "group-1",
      ]);

      expect(requests.find((request) => request.url.endsWith("/device-groups"))).toMatchObject({
        method: "POST",
        body: { name: "Artin test devices" },
      });
      expect(requests.find((request) => request.url.endsWith("/device-groups/group-1"))).toMatchObject({
        method: "PATCH",
        body: {
          name: "Artin test tablets",
          description: "Physical acceptance devices",
        },
      });
      expect(requests.find((request) =>
        request.url.endsWith("/releases/release-1") && request.method === "PATCH"
      )).toMatchObject({
        method: "PATCH",
        body: {
          scopes: [{ scope_type: "device_group", scope_value: "group-1" }],
          expected_revision: 7,
        },
      });
      expect(requests.find((request) => request.url.endsWith("/releases/release-1/publish"))).toMatchObject({
        method: "POST",
        body: {
          expected_scopes: [{ scope_type: "device_group", scope_value: "group-1" }],
          expected_revision: 7,
        },
      });
    } finally {
      if (originalApi === undefined) delete process.env.HANDS_API;
      else process.env.HANDS_API = originalApi;
      if (originalToken === undefined) delete process.env.HANDS_BEARER_TOKEN;
      else process.env.HANDS_BEARER_TOKEN = originalToken;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("updates a full percentage rollout with mandatory groups and preserves full reset semantics", async () => {
    const requests: Array<{ method: string; url: string; body?: any }> = [];
    const server = createServer(async (req, res) => {
      let body: any = undefined;
      if (req.headers["content-type"]?.includes("application/json")) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      }
      requests.push({ method: req.method ?? "GET", url: req.url ?? "", body });
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/apps") {
        return res.end(JSON.stringify({ apps: [{ id: "app-1", slug: "raft-android" }] }));
      }
      if (req.url?.startsWith("/api/apps/app-1/releases/") && req.method === "GET") {
        return res.end(JSON.stringify({
          release: { id: req.url.split("/").at(-1), status: "draft", revision: 11 },
        }));
      }
      if (req.url?.startsWith("/api/apps/app-1/releases/") && req.method === "PATCH") {
        return res.end(JSON.stringify({ id: req.url.split("/").at(-1), status: "draft" }));
      }
      res.statusCode = 404;
      return res.end(JSON.stringify({ error: "not found" }));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("bad address");
    const originalApi = process.env.HANDS_API;
    const originalToken = process.env.HANDS_BEARER_TOKEN;
    process.env.HANDS_API = `http://127.0.0.1:${address.port}`;
    process.env.HANDS_BEARER_TOKEN = "test-token";

    const runUpdate = async (releaseId: string, extra: string[]) => {
      const program = new Command();
      const { registerReleaseCommands } = await import("../src/commands/releases.js");
      registerReleaseCommands(program);
      return program.parseAsync([
        "node", "hands", "releases", "update", "raft-android", releaseId, ...extra,
      ]);
    };

    try {
      await runUpdate("release-mixed", [
        "--full",
        "--always-include-group", "group-z",
        "--always-include-group", "group-a",
        "--rollout-percent", "25",
      ]);
      await runUpdate("release-full", ["--full", "--rollout-percent", "100"]);

      const patches = Object.fromEntries(
        requests
          .filter((request) => request.method === "PATCH")
          .map((request) => [request.url.split("/").at(-1), request.body]),
      );
      expect(patches).toEqual({
        "release-mixed": {
          scopes: [
            { scope_type: "full", scope_value: "all" },
            { scope_type: "device_group", scope_value: "group-a" },
            { scope_type: "device_group", scope_value: "group-z" },
          ],
          rollout_cohort_count: 25,
          expected_revision: 11,
        },
        "release-full": {
          scopes: [{ scope_type: "full", scope_value: "all" }],
          rollout_cohort_count: null,
          expected_revision: 11,
        },
      });

      const patchesBeforeInvalid = requests.filter((request) => request.method === "PATCH").length;
      await expect(runUpdate("release-conflict", [
        "--device-group", "group-a", "--full",
      ])).rejects.toThrow("cannot be combined");
      await expect(runUpdate("release-duplicate", [
        "--always-include-group", "group-a",
        "--always-include-group", "group-a",
      ])).rejects.toThrow("may not repeat");
      await expect(runUpdate("release-percent", [
        "--rollout-percent", "101",
      ])).rejects.toThrow("integer from 0 to 100");
      expect(requests.filter((request) => request.method === "PATCH")).toHaveLength(patchesBeforeInvalid);
    } finally {
      if (originalApi === undefined) delete process.env.HANDS_API;
      else process.env.HANDS_API = originalApi;
      if (originalToken === undefined) delete process.env.HANDS_BEARER_TOKEN;
      else process.env.HANDS_BEARER_TOKEN = originalToken;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("derives every exact scoped publish precondition from detail and refuses invalid stored scopes", async () => {
    const requests: Array<{ method: string; url: string; body?: any }> = [];
    const details: Record<string, unknown[]> = {
      "release-platform": [{ scope_type: "platform", scope_value: "android" }],
      "release-cohort": [{ scope_type: "user_cohort", scope_value: "internal-qa" }],
      "release-ip": [{ scope_type: "ip_range", scope_value: "203.0.113.0/24" }],
      "release-full": [{ scope_type: "full", scope_value: "all" }],
      "release-zero": [],
      "release-mixed": [
        { scope_type: "platform", scope_value: "android" },
        { scope_type: "user_cohort", scope_value: "internal-qa" },
      ],
      "release-full-groups": [
        { scope_type: "device_group", scope_value: "group-z" },
        { scope_type: "full", scope_value: "all" },
        { scope_type: "device_group", scope_value: "group-a" },
      ],
      "release-full-platform": [
        { scope_type: "full", scope_value: "all" },
        { scope_type: "platform", scope_value: "android" },
      ],
      "release-duplicate": [
        { scope_type: "device_group", scope_value: "group-a" },
        { scope_type: "device_group", scope_value: "group-a" },
      ],
      "release-unknown": [{ scope_type: "future_scope", scope_value: "value" }],
    };
    const server = createServer(async (req, res) => {
      let body: any = undefined;
      if (req.headers["content-type"]?.includes("application/json")) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      }
      requests.push({ method: req.method ?? "GET", url: req.url ?? "", body });
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/apps") {
        return res.end(JSON.stringify({ apps: [{ id: "app-1", slug: "raft-android" }] }));
      }
      const detailMatch = req.url?.match(/^\/api\/apps\/app-1\/releases\/([^/]+)$/);
      if (detailMatch && req.method === "GET") {
        const releaseId = detailMatch[1] ?? "";
        return res.end(JSON.stringify({
          release: { id: releaseId, status: "draft", revision: 17 },
          scopes: details[releaseId],
        }));
      }
      const publishMatch = req.url?.match(/^\/api\/apps\/app-1\/releases\/([^/]+)\/publish$/);
      if (publishMatch && req.method === "POST") {
        return res.end(JSON.stringify({ id: publishMatch[1], status: "active" }));
      }
      res.statusCode = 404;
      return res.end(JSON.stringify({ error: "not found" }));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("bad address");
    const originalApi = process.env.HANDS_API;
    const originalToken = process.env.HANDS_BEARER_TOKEN;
    process.env.HANDS_API = `http://127.0.0.1:${address.port}`;
    process.env.HANDS_BEARER_TOKEN = "test-token";

    const runPublish = async (releaseId: string, extra: string[] = []) => {
      const program = new Command();
      const { registerReleaseCommands } = await import("../src/commands/releases.js");
      registerReleaseCommands(program);
      return program.parseAsync([
        "node", "hands", "releases", "publish", "raft-android", releaseId, ...extra,
      ]);
    };

    try {
      for (const releaseId of ["release-platform", "release-cohort", "release-ip", "release-full", "release-mixed"]) {
        await runPublish(releaseId);
      }
      await runPublish("release-full-groups", [
        "--device-group", "group-z",
        "--device-group", "group-a",
      ]);
      const publishBodies = Object.fromEntries(
        requests
          .filter((request) => request.method === "POST" && request.url.endsWith("/publish"))
          .map((request) => [request.url.split("/").at(-2), request.body]),
      );
      expect(publishBodies).toEqual({
        "release-platform": { expected_scopes: [{ scope_type: "platform", scope_value: "android" }], expected_revision: 17 },
        "release-cohort": { expected_scopes: [{ scope_type: "user_cohort", scope_value: "internal-qa" }], expected_revision: 17 },
        "release-ip": { expected_scopes: [{ scope_type: "ip_range", scope_value: "203.0.113.0/24" }], expected_revision: 17 },
        "release-full": { expected_scopes: [{ scope_type: "full", scope_value: "all" }], expected_revision: 17 },
        "release-mixed": {
          expected_scopes: [
            { scope_type: "platform", scope_value: "android" },
            { scope_type: "user_cohort", scope_value: "internal-qa" },
          ],
          expected_revision: 17,
        },
        "release-full-groups": {
          expected_scopes: [
            { scope_type: "full", scope_value: "all" },
            { scope_type: "device_group", scope_value: "group-a" },
            { scope_type: "device_group", scope_value: "group-z" },
          ],
          expected_revision: 17,
        },
      });

      const postsBeforeInvalid = requests.filter(
        (request) => request.method === "POST" && request.url.endsWith("/publish"),
      ).length;
      for (const releaseId of ["release-zero", "release-full-platform", "release-duplicate", "release-unknown"]) {
        await expect(runPublish(releaseId)).rejects.toThrow(/refusing|duplicates/);
      }
      await expect(runPublish("release-platform", ["--device-group", "group-wrong"]))
        .rejects.toThrow("do not match stored []");
      await expect(runPublish("release-full-groups", ["--device-group", "group-a"]))
        .rejects.toThrow("do not match stored [group-a, group-z]");
      await expect(runPublish("release-full-groups", [
        "--device-group", "group-a", "--device-group", "group-a",
      ])).rejects.toThrow("may not repeat");
      expect(requests.filter(
        (request) => request.method === "POST" && request.url.endsWith("/publish"),
      )).toHaveLength(postsBeforeInvalid);
    } finally {
      if (originalApi === undefined) delete process.env.HANDS_API;
      else process.env.HANDS_API = originalApi;
      if (originalToken === undefined) delete process.env.HANDS_BEARER_TOKEN;
      else process.env.HANDS_BEARER_TOKEN = originalToken;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("electron build helpers", () => {
  it("infers Electron platforms from metadata and artifact filenames", async () => {
    const { inferElectronPlatform } = await import("../src/commands/builds.js");
    expect(inferElectronPlatform("dist/latest.yml")).toBe("win32");
    expect(inferElectronPlatform("dist/latest-mac.yml")).toBe("darwin");
    expect(inferElectronPlatform("dist/latest-linux.yml")).toBe("linux");
    expect(inferElectronPlatform("dist/Raft-1.2.3.AppImage")).toBe("linux");
    expect(inferElectronPlatform("dist/Raft-1.2.3.dmg")).toBe("darwin");
  });

  it("infers Electron filetypes without lowercasing AppImage", async () => {
    const { inferElectronFiletype } = await import("../src/commands/builds.js");
    expect(inferElectronFiletype("dist/latest.yml")).toBe("yml");
    expect(inferElectronFiletype("dist/Raft Setup 1.2.3.exe")).toBe("exe");
    expect(inferElectronFiletype("dist/Raft-1.2.3.AppImage")).toBe("AppImage");
    expect(inferElectronFiletype("dist/Raft Setup 1.2.3.exe.blockmap")).toBe("blockmap");
  });
});

describe("Android delta patch xz copy", () => {
  it("recompresses the gzip patch as xz with the shared settings and the same raw bytes", async () => {
    const { execFileSync } = await import("node:child_process");
    try {
      execFileSync("xz", ["--version"]);
    } catch {
      return; // xz not installed on this machine; CI images have it.
    }
    const {
      ANDROID_DELTA_PATCH_XZ_ALGORITHM,
      ANDROID_DELTA_PATCH_XZ_ARGS,
      androidDeltaPatchMetadata,
      compressAndroidDeltaPatchXz,
    } = await import("../src/commands/builds.js");
    expect(ANDROID_DELTA_PATCH_XZ_ALGORITHM).toBe("archive-patcher-v1+xz");
    expect(ANDROID_DELTA_PATCH_XZ_ARGS).toContain("--lzma2=preset=9e,dict=16MiB");
    expect(ANDROID_DELTA_PATCH_XZ_ARGS).toContain("--threads=1");
    expect(
      androidDeltaPatchMetadata({
        fromVersionCode: 1,
        toVersionCode: 2,
        targetSha256: "b".repeat(64),
        algorithm: ANDROID_DELTA_PATCH_XZ_ALGORITHM,
      }).algorithm,
    ).toBe("archive-patcher-v1+xz");

    const dir = mkdtempSync(join(tmpdir(), "hands-android-delta-xz-"));
    try {
      const raw = Buffer.concat([Buffer.from("GFbFv1_0", "ascii"), Buffer.alloc(200_000, 7)]);
      const gz = join(dir, "p.patch.gz");
      const xzPath = join(dir, "p.patch.xz");
      writeFileSync(gz, gzipSync(raw));
      expect(await compressAndroidDeltaPatchXz(gz, xzPath)).toBe(true);
      const decoded = execFileSync("xz", ["-dc", xzPath], { maxBuffer: 1 << 24 });
      expect(Buffer.compare(decoded, raw)).toBe(0);
      const info = execFileSync("xz", ["-lvv", xzPath]).toString();
      expect(info).toContain("dict=16MiB");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("bundled zucchini generator round-trips through its applier", async () => {
    const { execFileSync } = await import("node:child_process");
    const { zucchiniGeneratorPath } = await import("../src/commands/builds.js");
    const generator = zucchiniGeneratorPath();
    expect(generator).not.toBeNull();
    const dir = mkdtempSync(join(tmpdir(), "hands-zucchini-raw-"));
    try {
      const old = Buffer.alloc(50_000);
      for (let i = 0; i < old.length; i++) old[i] = (i * 2654435761) >>> 24;
      const next = Buffer.concat([old.subarray(0, 20_000), Buffer.from("inserted"), old.subarray(20_000)]);
      writeFileSync(join(dir, "old"), old);
      writeFileSync(join(dir, "new"), next);
      execFileSync(process.execPath, [generator!, "gen", join(dir, "old"), join(dir, "new"), join(dir, "patch")]);
      expect(readFileSync(join(dir, "patch")).subarray(0, 4).toString("latin1")).toBe("Zucc");
      expect(readFileSync(join(dir, "patch")).length).toBeLessThan(1_000);
      execFileSync(process.execPath, [generator!, "apply", join(dir, "old"), join(dir, "patch"), join(dir, "out")]);
      expect(Buffer.compare(readFileSync(join(dir, "out")), next)).toBe(0);
      // A patch for other bytes is refused.
      expect(() =>
        execFileSync(process.execPath, [generator!, "apply", join(dir, "new"), join(dir, "patch"), join(dir, "bad")], { stdio: "pipe" }),
      ).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("PatchGen --zucchini makes xz patches that rebuild the target archives byte for byte", async () => {
    const { execFileSync } = await import("node:child_process");
    const { fileURLToPath } = await import("node:url");
    try {
      execFileSync("java", ["-version"], { stdio: "ignore" });
      execFileSync("javac", ["-version"], { stdio: "ignore" });
      execFileSync("xz", ["--version"], { stdio: "ignore" });
    } catch {
      return; // no JDK or xz on this machine; CI images have both.
    }
    const {
      ANDROID_DELTA_PATCH_ZUCCHINI_ALGORITHM,
      ensureArchivePatcher,
      generateZucchiniDeltaPatch,
      zucchiniGeneratorPath,
    } = await import("../src/commands/builds.js");
    expect(ANDROID_DELTA_PATCH_ZUCCHINI_ALGORITHM).toBe("archive-patcher-zucchini-v1+xz");
    const fixtures = fileURLToPath(new URL("./fixtures/zucchini", import.meta.url));
    const dir = mkdtempSync(join(tmpdir(), "hands-zucchini-apk-"));
    try {
      const cp = await ensureArchivePatcher(dir);
      const generator = zucchiniGeneratorPath()!;
      execFileSync("javac", ["-cp", cp, "-d", dir, join(fixtures, "PatchApply.java")]);
      // old/new.zip: deflated non-code entries (raw Zucchini diff). dex-old/new.zip:
      // two DEX files each (classes.dex, classes2.dex built with d8), one
      // changed and one with an added class, so the DEX pairing and Zucchini's
      // DEX disassembler run in both generator and applier.
      for (const [oldName, newName] of [["old.zip", "new.zip"], ["dex-old.zip", "dex-new.zip"]]) {
        const patch = await generateZucchiniDeltaPatch({
          classpath: cp,
          generator,
          oldApkPath: join(fixtures, oldName),
          newApkPath: join(fixtures, newName),
          work: dir,
          name: oldName,
        });
        expect(patch.sizeBytes).toBeGreaterThan(0);
        expect(patch.sizeBytes).toBeLessThan(readFileSync(join(fixtures, newName)).length);
        const info = execFileSync("xz", ["-lvv", patch.path]).toString();
        expect(info).toContain("dict=16MiB");
        const container = join(dir, `${oldName}.container`);
        const rebuilt = join(dir, `${oldName}.rebuilt`);
        writeFileSync(container, execFileSync("xz", ["-dc", patch.path], { maxBuffer: 1 << 26 }));
        execFileSync("java", [
          "-cp", `${cp}:${dir}`, "PatchApply", process.execPath, generator,
          join(fixtures, oldName), container, rebuilt,
        ]);
        expect(Buffer.compare(readFileSync(rebuilt), readFileSync(join(fixtures, newName)))).toBe(0);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it("PatchGen --zucchini-capable finds the SDK 0.16 applier in an APK's native libraries", async () => {
    const { execFileSync } = await import("node:child_process");
    try {
      execFileSync("javac", ["-version"], { stdio: "ignore" });
      execFileSync("jar", ["--version"], { stdio: "ignore" });
    } catch {
      return; // no JDK on this machine; CI images have one.
    }
    const { apkCanApplyZucchini, ensureArchivePatcher } = await import("../src/commands/builds.js");
    const dir = mkdtempSync(join(tmpdir(), "hands-zucchini-capable-"));
    try {
      const cp = await ensureArchivePatcher(dir);
      const symbol = Buffer.from("Java_build_hands_update_internal_ZucchiniNative_nativeApply", "ascii");
      // The symbol straddles PatchGen's 64 KiB read buffer.
      const withSymbol = Buffer.concat([Buffer.alloc(65_530, 0x41), symbol, Buffer.alloc(1_000, 0x42)]);
      const without = Buffer.concat([Buffer.alloc(65_530, 0x41), symbol.subarray(0, symbol.length - 1), Buffer.alloc(1_000, 0x42)]);
      const makeApk = (name: string, files: Record<string, Buffer>, stored: boolean) => {
        const root = join(dir, `${name}-root`);
        for (const [path, data] of Object.entries(files)) {
          mkdirSync(join(root, path, ".."), { recursive: true });
          writeFileSync(join(root, path), data);
        }
        const apk = join(dir, `${name}.apk`);
        execFileSync("jar", [stored ? "cfM0" : "cfM", apk, "-C", root, "."]);
        return apk;
      };
      for (const stored of [true, false]) {
        const tag = stored ? "stored" : "deflated";
        expect(await apkCanApplyZucchini(cp, makeApk(`new-${tag}`, {
          "classes.dex": Buffer.from("dex"),
          "lib/arm64-v8a/libother.so": without,
          "lib/arm64-v8a/libhandscrash.so": withSymbol,
        }, stored))).toBe(true);
        expect(await apkCanApplyZucchini(cp, makeApk(`old-${tag}`, {
          "classes.dex": Buffer.from("dex"),
          "lib/arm64-v8a/libhandscrash.so": without,
        }, stored))).toBe(false);
        // Only native libraries count.
        expect(await apkCanApplyZucchini(cp, makeApk(`asset-${tag}`, {
          "assets/notes.txt": withSymbol,
          "lib/arm64-v8a/libhandscrash.txt": withSymbol,
        }, stored))).toBe(false);
      }
      // Not a zip: the check fails and counts as unsupported.
      writeFileSync(join(dir, "broken.apk"), "not a zip");
      expect(await apkCanApplyZucchini(cp, join(dir, "broken.apk"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it("runs Zucchini jobs one per CPU within free memory, at least one", async () => {
    const { zucchiniConcurrency } = await import("../src/commands/builds.js");
    const gib = 1024 * 1024 * 1024;
    expect(zucchiniConcurrency(4, 4, 16 * gib)).toBe(4);
    expect(zucchiniConcurrency(4, 4, 4 * gib)).toBe(2);
    expect(zucchiniConcurrency(4, 2, 16 * gib)).toBe(2);
    expect(zucchiniConcurrency(2, 8, 16 * gib)).toBe(2);
    expect(zucchiniConcurrency(3, 4, gib)).toBe(1);
    expect(zucchiniConcurrency(0, 4, 16 * gib)).toBe(1);
  });

  it("reports a missing xz tool instead of failing", async () => {
    const { compressAndroidDeltaPatchXz } = await import("../src/commands/builds.js");
    const dir = mkdtempSync(join(tmpdir(), "hands-android-delta-noxz-"));
    try {
      const gz = join(dir, "p.patch.gz");
      writeFileSync(gz, gzipSync(Buffer.from("GFbFv1_0", "ascii")));
      expect(await compressAndroidDeltaPatchXz(gz, join(dir, "p.patch.xz"), "hands-no-such-xz-binary")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Android delta patch metadata", () => {
  it("marks metadata as gzip and rejects raw or truncated PatchGen output", async () => {
    const {
      ANDROID_DELTA_PATCH_ALGORITHM,
      assertGzipAndroidDeltaPatch,
      androidDeltaPatchMetadata,
    } = await import("../src/commands/builds.js");

    expect(ANDROID_DELTA_PATCH_ALGORITHM).toBe("archive-patcher-v1+gzip");
    expect(
      androidDeltaPatchMetadata({
        fromVersionCode: 1000002,
        toVersionCode: 1000003,
        targetSha256: "a".repeat(64),
      }),
    ).toEqual({
      from_version_code: 1000002,
      to_version_code: 1000003,
      algorithm: "archive-patcher-v1+gzip",
      target_sha256: "a".repeat(64),
    });

    const dir = mkdtempSync(join(tmpdir(), "hands-android-delta-"));
    const gzipPatch = join(dir, "valid.patch.gz");
    const rawPatch = join(dir, "raw.patch");
    const truncatedPatch = join(dir, "truncated.patch.gz");
    try {
      const complete = gzipSync(Buffer.from("GFbFv1_0patch-body", "ascii"));
      writeFileSync(gzipPatch, complete);
      writeFileSync(rawPatch, Buffer.from("GFbFv1_0", "ascii"));
      writeFileSync(truncatedPatch, complete.subarray(0, complete.length - 4));
      await expect(assertGzipAndroidDeltaPatch(gzipPatch)).resolves.toBeUndefined();
      await expect(assertGzipAndroidDeltaPatch(rawPatch)).rejects.toThrow(
        "must be a complete gzip-compressed official PatchGen output",
      );
      await expect(assertGzipAndroidDeltaPatch(truncatedPatch)).rejects.toThrow(
        "must be a complete gzip-compressed official PatchGen output",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocks occupied versions before build creation and ignores cancelled history", async () => {
    let releases = [{
      id: "release-old",
      build_id: "build-old",
      status: "draft",
      version_name: "1.8.0",
      version_code: 1080000,
    }];
    const requests: string[] = [];
    const server = createServer((req, res) => {
      requests.push(req.url ?? "");
      res.setHeader("content-type", "application/json");
      if (req.url?.startsWith("/api/apps/app-1/releases?")) {
        return res.end(JSON.stringify({ releases }));
      }
      res.statusCode = 404;
      return res.end(JSON.stringify({ error: "not found" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("bad address");
    const originalApi = process.env.HANDS_API;
    const originalToken = process.env.HANDS_BEARER_TOKEN;
    process.env.HANDS_API = `http://127.0.0.1:${address.port}`;
    process.env.HANDS_BEARER_TOKEN = "test-token";

    try {
      const { assertReleaseVersionAvailable } = await import("../src/commands/builds.js");
      const args = {
        appId: "app-1",
        channelId: "channel-main",
        productType: "android-apk",
        releaseType: "stable",
        versionName: "1.8.0",
        versionCode: 1080000,
      };
      await expect(assertReleaseVersionAvailable(args)).rejects.toThrow(
        "cancel that never-published draft before uploading this version again",
      );
      expect(requests[0]).toContain("version_code=1080000");

      for (const publishedStatus of ["active", "superseded"]) {
        releases = [{ ...releases[0]!, status: publishedStatus }];
        const error = await assertReleaseVersionAvailable(args).catch((caught) => caught);
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toContain("choose a higher version code");
        expect((error as Error).message).toContain(
          "cannot make installed clients update to different bits with the same version code",
        );
        expect((error as Error).message).not.toContain("cancel that release");
      }

      releases = [{ ...releases[0]!, status: "cancelled" }];
      await expect(assertReleaseVersionAvailable(args)).resolves.toBeUndefined();
    } finally {
      if (originalApi === undefined) delete process.env.HANDS_API;
      else process.env.HANDS_API = originalApi;
      if (originalToken === undefined) delete process.env.HANDS_BEARER_TOKEN;
      else process.env.HANDS_BEARER_TOKEN = originalToken;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("terminalizes a build when the release version is lost to a concurrent publisher", async () => {
    const requests: Array<{ method: string; url: string; body: Record<string, any> }> = [];
    let terminalWriteFails = false;
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const text = Buffer.concat(chunks).toString("utf8");
      const body = text ? JSON.parse(text) as Record<string, any> : {};
      requests.push({ method: req.method ?? "", url: req.url ?? "", body });
      res.setHeader("content-type", "application/json");
      if (req.method === "POST" && req.url === "/api/apps/app-1/releases") {
        res.statusCode = 409;
        return res.end(JSON.stringify({
          error: "release version already exists",
          code: "RELEASE_VERSION_ALREADY_EXISTS",
          release_id: "release-winner",
          build_id: "build-winner",
          release_status: "draft",
          version_name: "1.8.0",
          version_code: 1080000,
        }));
      }
      if (req.method === "PATCH" && req.url?.startsWith("/api/apps/app-1/builds/")) {
        if (terminalWriteFails) {
          res.statusCode = 500;
          return res.end(JSON.stringify({ error: "terminal write unavailable" }));
        }
        return res.end(JSON.stringify({ ok: true }));
      }
      res.statusCode = 404;
      return res.end(JSON.stringify({ error: "not found" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("bad address");
    const originalApi = process.env.HANDS_API;
    const originalToken = process.env.HANDS_BEARER_TOKEN;
    process.env.HANDS_API = `http://127.0.0.1:${address.port}`;
    process.env.HANDS_BEARER_TOKEN = "test-token";

    try {
      const { createReleaseOrTerminalizeVersionConflict } = await import(
        "../src/commands/builds.js"
      );
      await expect(createReleaseOrTerminalizeVersionConflict({
        appId: "app-1",
        buildId: "build-race",
        releaseBody: { build_id: "build-race", status: "draft" },
        provenance: { source_commit: "abc123" },
      })).rejects.toThrow(
        "new build build-race was terminalized as failed",
      );
      expect(requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
        "POST /api/apps/app-1/releases",
        "PATCH /api/apps/app-1/builds/build-race",
      ]);
      expect(requests[1]?.body).toMatchObject({
        status: "failed",
        provenance_json: {
          source_commit: "abc123",
          hands_cli_terminal: {
            state: "failed",
            reason: "release_version_conflict",
            conflicting_release_id: "release-winner",
            conflicting_build_id: "build-winner",
            version_code: 1080000,
          },
        },
      });

      requests.length = 0;
      terminalWriteFails = true;
      await expect(createReleaseOrTerminalizeVersionConflict({
        appId: "app-1",
        buildId: "build-needs-inspection",
        releaseBody: { build_id: "build-needs-inspection", status: "draft" },
        provenance: {},
      })).rejects.toThrow(
        "release version conflict left build build-needs-inspection requiring manual inspection",
      );
    } finally {
      if (originalApi === undefined) delete process.env.HANDS_API;
      else process.env.HANDS_API = originalApi;
      if (originalToken === undefined) delete process.env.HANDS_BEARER_TOKEN;
      else process.env.HANDS_BEARER_TOKEN = originalToken;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("preflights before HTTP and sends the exact gzip asset metadata", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hands-android-publish-"));
    const apk = join(dir, "app.apk");
    const validPatch = join(dir, "valid.patch.gz");
    const rawPatch = join(dir, "raw.patch");
    const truncatedPatch = join(dir, "truncated.patch.gz");
    const complete = gzipSync(Buffer.from("GFbFv1_0patch-body", "ascii"));
    writeFileSync(apk, "apk-bytes");
    writeFileSync(validPatch, complete);
    writeFileSync(rawPatch, Buffer.from("GFbFv1_0patch-body", "ascii"));
    writeFileSync(truncatedPatch, complete.subarray(0, complete.length - 4));

    const requests: Array<{ method: string; url: string; body?: any }> = [];
    let uploadCount = 0;
    const server = createServer(async (req, res) => {
      let body: any = undefined;
      if (req.headers["content-type"]?.includes("application/json")) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } else {
        for await (const _chunk of req) {
          // Drain multipart uploads before responding.
        }
      }
      requests.push({ method: req.method ?? "GET", url: req.url ?? "", body });
      res.setHeader("content-type", "application/json");
      if (req.method === "GET" && req.url === "/api/apps") {
        return res.end(JSON.stringify({ apps: [{ id: "app-1", slug: "android-app" }] }));
      }
      if (req.method === "GET" && req.url === "/api/apps/app-1/channels") {
        return res.end(JSON.stringify({ channels: [{ id: "channel-1", slug: "main", name: "Main" }] }));
      }
      if (req.method === "GET" && req.url?.startsWith("/api/apps/app-1/releases?")) {
        return res.end(JSON.stringify({ releases: [] }));
      }
      if (req.method === "POST" && req.url === "/api/apps/app-1/builds") {
        return res.end(JSON.stringify({ id: "build-1" }));
      }
      if (req.method === "POST" && req.url === "/api/apps/app-1/upload") {
        uploadCount += 1;
        return res.end(JSON.stringify({
          file_hash: uploadCount === 1 ? "a".repeat(64) : "b".repeat(64),
          r2_key: `apps/app-1/upload-${uploadCount}`,
          size_bytes: uploadCount === 1 ? 9 : complete.length,
          original_filename: uploadCount === 1 ? "app.apk" : "valid.patch.gz",
        }));
      }
      if (req.method === "POST" && req.url === "/api/apps/app-1/builds/build-1/assets") {
        return res.end(JSON.stringify({ id: `asset-${uploadCount}` }));
      }
      // The Android build now starts pending and is activated once every declared
      // asset slot is uploaded and verified.
      if (req.method === "PATCH" && req.url === "/api/apps/app-1/builds/build-1") {
        return res.end(JSON.stringify({ id: "build-1", status: "succeeded" }));
      }
      if (req.method === "POST" && req.url === "/api/apps/app-1/releases") {
        return res.end(JSON.stringify({ id: "release-1" }));
      }
      res.statusCode = 404;
      return res.end(JSON.stringify({ error: "not found" }));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("bad address");
    const originalApi = process.env.HANDS_API;
    const originalToken = process.env.HANDS_BEARER_TOKEN;
    process.env.HANDS_API = `http://127.0.0.1:${address.port}`;
    process.env.HANDS_BEARER_TOKEN = "test-token";

    const runPublish = async (patchPath: string) => {
      const { registerBuildCommands } = await import("../src/commands/builds.js");
      const program = new Command().version("0.5.14").option("--json", "JSON output", false);
      registerBuildCommands(program);
      await program.parseAsync([
        "node", "hands", "builds", "publish-android", "android-app",
        "--apk", apk,
        "--version-name", "1.0.0-alpha",
        "--version-code", "1000003",
        "--delta-patch", `1000002=${patchPath}`,
        "--draft",
      ]);
    };

    try {
      await runPublish(validPatch);
      const releasePreflightIndex = requests.findIndex(
        (request) => request.method === "GET" && request.url.startsWith("/api/apps/app-1/releases?"),
      );
      const buildCreateIndex = requests.findIndex(
        (request) => request.method === "POST" && request.url === "/api/apps/app-1/builds",
      );
      expect(releasePreflightIndex).toBeGreaterThanOrEqual(0);
      expect(buildCreateIndex).toBeGreaterThan(releasePreflightIndex);
      const deltaAsset = requests.find(
        (request) =>
          request.method === "POST" &&
          request.url.endsWith("/assets") &&
          request.body?.artifact_kind === "delta-patch",
      );
      expect(deltaAsset?.body).toMatchObject({
        artifact_kind: "delta-patch",
        platform: "android",
        arch: "arm64-v8a",
        filetype: "patch",
        file_hash: "b".repeat(64),
        metadata_json: {
          from_version_code: 1000002,
          to_version_code: 1000003,
          algorithm: "archive-patcher-v1+gzip",
          target_sha256: "a".repeat(64),
        },
      });

      requests.length = 0;
      await expect(runPublish(rawPatch)).rejects.toThrow(
        "must be a complete gzip-compressed official PatchGen output",
      );
      expect(requests).toEqual([]);

      requests.length = 0;
      await expect(runPublish(truncatedPatch)).rejects.toThrow(
        "must be a complete gzip-compressed official PatchGen output",
      );
      expect(requests).toEqual([]);
    } finally {
      if (originalApi === undefined) delete process.env.HANDS_API;
      else process.env.HANDS_API = originalApi;
      if (originalToken === undefined) delete process.env.HANDS_BEARER_TOKEN;
      else process.env.HANDS_BEARER_TOKEN = originalToken;
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("publish lane release-version admission", () => {
  it("preflights and terminalizes a trigger race for every mobile and desktop lane", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hands-publish-admission-"));
    const files = {
      apk: join(dir, "app.apk"),
      ipa: join(dir, "app.ipa"),
      app: join(dir, "app.app"),
      hap: join(dir, "app.hap"),
      electron: join(dir, "App-Setup.exe"),
    };
    for (const file of Object.values(files)) writeFileSync(file, `bytes:${file}`);

    const lanes = [
      {
        name: "android",
        productType: "android-apk",
        argv: ["builds", "publish-android", "mobile", "--apk", files.apk,
          "--version-name", "1.8.0", "--version-code", "1080000", "--draft"],
      },
      {
        name: "ios",
        productType: "ios-ipa",
        argv: ["builds", "publish-ios", "mobile", "--ipa", files.ipa,
          "--version-name", "1.8.0", "--version-code", "1080000", "--draft"],
      },
      {
        name: "ohos",
        productType: "ohos-app",
        argv: ["builds", "publish-ohos", "mobile", "--app", files.app, "--hap", files.hap,
          "--version-name", "1.8.0", "--version-code", "1080000", "--draft"],
      },
      {
        name: "electron",
        productType: "electron-installer",
        argv: ["builds", "publish-electron", "mobile", "--installer", files.electron,
          "--version-name", "1.8.0", "--version-code", "1080000", "--draft"],
      },
    ] as const;

    const requests: Array<{
      method: string;
      url: string;
      body?: Record<string, any>;
    }> = [];
    let mode: "occupied" | "race" = "occupied";
    let buildCounter = 0;
    let uploadCounter = 0;
    const directDeclared = new Map<string, { sha256: string; size: number }>();
    const server = createServer(async (req, res) => {
      let body: Record<string, any> | undefined;
      if (req.headers["content-type"]?.includes("application/json")) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } else {
        for await (const _chunk of req) {
          // Drain multipart uploads before responding.
        }
      }
      requests.push({ method: req.method ?? "GET", url: req.url ?? "", body });
      res.setHeader("content-type", "application/json");
      if (req.method === "GET" && req.url === "/api/apps") {
        return res.end(JSON.stringify({ apps: [{ id: "app-1", slug: "mobile" }] }));
      }
      if (req.method === "GET" && req.url === "/api/apps/app-1/channels") {
        return res.end(JSON.stringify({
          channels: [{ id: "channel-1", slug: "main", name: "Main" }],
        }));
      }
      if (req.method === "GET" && req.url?.startsWith("/api/apps/app-1/releases?")) {
        return res.end(JSON.stringify({
          releases: mode === "occupied" ? [{
            id: "release-published",
            build_id: "build-published",
            status: "active",
            version_name: "1.8.0",
            version_code: 1080000,
          }] : [],
        }));
      }
      if (req.method === "POST" && req.url === "/api/apps/app-1/builds") {
        buildCounter += 1;
        return res.end(JSON.stringify({ id: `build-race-${buildCounter}` }));
      }
      if (req.method === "POST" && req.url === "/api/apps/app-1/upload") {
        uploadCounter += 1;
        return res.end(JSON.stringify({
          file_hash: String(uploadCounter).padStart(64, "0"),
          r2_key: `apps/app-1/upload-${uploadCounter}`,
          size_bytes: 10 + uploadCounter,
          original_filename: `upload-${uploadCounter}`,
        }));
      }
      // Direct asset ingest (publish-ios): declare, presigned PUT, complete.
      if (req.method === "POST" && req.url?.endsWith("/assets/uploads")) {
        uploadCounter += 1;
        const assetId = `asset-${uploadCounter}`;
        directDeclared.set(assetId, { sha256: body?.sha256, size: body?.size_bytes });
        return res.end(JSON.stringify({
          asset_id: assetId,
          state: "pending",
          upload: { url: `http://${req.headers.host}/r2-upload/${assetId}`, headers: {} },
        }));
      }
      if (req.method === "PUT" && req.url?.startsWith("/r2-upload/")) {
        res.statusCode = 200;
        return res.end();
      }
      const directComplete = /\/assets\/(asset-\d+)\/upload\/complete$/.exec(req.url ?? "");
      if (req.method === "POST" && directComplete) {
        const declared = directDeclared.get(directComplete[1]!);
        return res.end(JSON.stringify({
          asset_id: directComplete[1],
          state: "ready",
          file_hash: declared?.sha256,
          size_bytes: declared?.size,
        }));
      }
      if (req.method === "POST" && req.url?.endsWith("/assets")) {
        return res.end(JSON.stringify({ id: `asset-${uploadCounter}` }));
      }
      if (req.method === "POST" && req.url === "/api/apps/app-1/releases") {
        res.statusCode = 409;
        return res.end(JSON.stringify({
          error: "release version already exists",
          code: "RELEASE_VERSION_ALREADY_EXISTS",
          release_id: "release-winner",
          build_id: "build-winner",
          release_status: "draft",
          version_name: "1.8.0",
          version_code: 1080000,
        }));
      }
      if (req.method === "PATCH" && req.url?.startsWith("/api/apps/app-1/builds/build-race-")) {
        return res.end(JSON.stringify({ ok: true }));
      }
      res.statusCode = 404;
      return res.end(JSON.stringify({ error: "not found" }));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("bad address");
    const originalApi = process.env.HANDS_API;
    const originalToken = process.env.HANDS_BEARER_TOKEN;
    process.env.HANDS_API = `http://127.0.0.1:${address.port}`;
    process.env.HANDS_BEARER_TOKEN = "test-token";

    const run = async (argv: readonly string[]) => {
      const { registerBuildCommands } = await import("../src/commands/builds.js");
      const program = new Command().version("0.5.14").option("--json", "JSON output", false);
      registerBuildCommands(program);
      await program.parseAsync(["node", "hands", ...argv]);
    };

    try {
      for (const lane of lanes) {
        mode = "occupied";
        requests.length = 0;
        await expect(run(lane.argv)).rejects.toThrow("choose a higher version code");
        const occupiedPreflight = requests.find((request) =>
          request.method === "GET" && request.url.startsWith("/api/apps/app-1/releases?"));
        expect(occupiedPreflight, lane.name).toBeDefined();
        const query = new URL(occupiedPreflight!.url, "https://hands.test").searchParams;
        expect(query.get("channel"), lane.name).toBe("channel-1");
        expect(query.get("product_type"), lane.name).toBe(lane.productType);
        expect(query.get("release_type"), lane.name).toBe("stable");
        expect(query.get("version_code"), lane.name).toBe("1080000");
        expect(requests.some((request) =>
          request.method === "POST" && request.url === "/api/apps/app-1/builds"), lane.name,
        ).toBe(false);

        mode = "race";
        requests.length = 0;
        await expect(run(lane.argv)).rejects.toThrow(
          /new build build-race-\d+ was terminalized as failed/,
        );
        const sequence = requests.map((request) => `${request.method} ${request.url}`);
        const preflightIndex = sequence.findIndex((entry) =>
          entry.startsWith("GET /api/apps/app-1/releases?"));
        const buildIndex = sequence.indexOf("POST /api/apps/app-1/builds");
        const releaseIndex = sequence.indexOf("POST /api/apps/app-1/releases");
        // publish-android sends an activation PATCH (status=succeeded) before the
        // release attempt, so the terminalization is the LAST such PATCH.
        const terminalIndex = sequence.reduce(
          (found, entry, index) =>
            entry.startsWith("PATCH /api/apps/app-1/builds/build-race-") ? index : found,
          -1,
        );
        expect(preflightIndex, lane.name).toBeGreaterThanOrEqual(0);
        expect(buildIndex, lane.name).toBeGreaterThan(preflightIndex);
        expect(releaseIndex, lane.name).toBeGreaterThan(buildIndex);
        // publish-android declares asset slots and activates the build (PATCH
        // status=succeeded) BEFORE creating the release, because the server refuses
        // to attach an unverified protocol-v1 build to a release. The other lanes
        // create their builds already-succeeded, so their only PATCH is the
        // terminalization that must follow the release attempt.
        // Order is the same for every lane: the release attempt comes after the
        // build (and, for android, after the activation PATCH), and the
        // terminalization is last. Assert that generally rather than special-casing
        // the android lane, so this stays true if another lane adopts slot
        // declaration later.
        expect(terminalIndex, lane.name).toBeGreaterThan(releaseIndex);
        expect(requests[buildIndex]?.body, lane.name).toMatchObject({
          channel_id: "channel-1",
          product_type: lane.productType,
          release_type: "stable",
          version_name: "1.8.0",
          version_code: 1080000,
        });
        expect(requests[terminalIndex]?.body, lane.name).toMatchObject({
          status: "failed",
          provenance_json: {
            hands_cli_terminal: {
              state: "failed",
              reason: "release_version_conflict",
              conflicting_release_id: "release-winner",
              conflicting_build_id: "build-winner",
              version_code: 1080000,
            },
          },
        });
      }
    } finally {
      if (originalApi === undefined) delete process.env.HANDS_API;
      else process.env.HANDS_API = originalApi;
      if (originalToken === undefined) delete process.env.HANDS_BEARER_TOKEN;
      else process.env.HANDS_BEARER_TOKEN = originalToken;
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("external build publish helpers", () => {
  it("splits the public target into the existing platform/arch storage shape", async () => {
    const { splitBuildTarget } = await import("../src/commands/builds.js");
    expect(splitBuildTarget("darwin-arm64")).toEqual({ platform: "darwin", arch: "arm64" });
    expect(splitBuildTarget("linux-x64")).toEqual({ platform: "linux", arch: "x64" });
    expect(() => splitBuildTarget("node")).toThrow("--target must be");
  });

  it("derives an ordering code for numeric semantic versions", async () => {
    const { versionCodeFromVersion } = await import("../src/commands/builds.js");
    expect(versionCodeFromVersion("0.72.12")).toBe(72_012);
    expect(versionCodeFromVersion("1.2.3-beta.1")).toBe(1_002_003);
    expect(() => versionCodeFromVersion("nightly")).toThrow("--version-code is required");
  });

  it("publishes through the true root command without colliding with --version", async () => {
    const requests: Array<{ url: string; body?: any }> = [];
    const server = createServer(async (req, res) => {
      let body: any = undefined;
      if (req.headers["content-type"]?.includes("application/json")) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      }
      requests.push({ url: req.url ?? "", body });
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/apps") return res.end(JSON.stringify({ apps: [{ id: "app-1", slug: "computer" }] }));
      if (req.url === "/api/apps/app-1/channels") return res.end(JSON.stringify({ channels: [{ id: "channel-1", slug: "shadow", name: "Shadow" }] }));
      if (req.url === "/api/apps/app-1/builds/publish-version") return res.end(JSON.stringify({
        app_id: "app-1", build_id: "build-1", target_id: "target-1", version: "1.0.5",
        target: "darwin-arm64", platform: "darwin", arch: "arm64", replayed: false,
      }));
      res.statusCode = 404;
      return res.end(JSON.stringify({ error: "not found" }));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("bad address");
    const originalApi = process.env.HANDS_API;
    const originalToken = process.env.HANDS_BEARER_TOKEN;
    process.env.HANDS_API = `http://127.0.0.1:${address.port}`;
    process.env.HANDS_BEARER_TOKEN = "test-token";

    try {
      const { registerBuildCommands } = await import("../src/commands/builds.js");
      const program = new Command().version("0.5.12").option("--json", "JSON output", false);
      registerBuildCommands(program);
      await program.parseAsync([
        "node", "hands", "builds", "publish-version", "computer",
        "--version-name", "1.0.5",
        "--target", "darwin-arm64",
        "--source-url", "https://cdn.example.test/computer/1.0.5/darwin-arm64",
        "--raw-sha256", "a".repeat(64),
        "--raw-size", "123",
        "--channel", "shadow",
      ]);

      expect(requests.find((request) => request.url.endsWith("/publish-version"))?.body).toMatchObject({
        channel_id: "channel-1",
        version_name: "1.0.5",
        version_code: 1_000_005,
        target: "darwin-arm64",
        raw_size_bytes: 123,
      });
    } finally {
      if (originalApi === undefined) delete process.env.HANDS_API;
      else process.env.HANDS_API = originalApi;
      if (originalToken === undefined) delete process.env.HANDS_BEARER_TOKEN;
      else process.env.HANDS_BEARER_TOKEN = originalToken;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("publish-cli-binary multi-target contract", () => {
  // One invocation must produce ONE build for one (app, version) carrying every
  // target's assets. 0072 makes (app_id, version_name) unique among hosted
  // cli-binary builds, so a per-target loop collides on the second call and can
  // never produce a complete release.
  let dir: string;
  let server: ReturnType<typeof createServer>;
  let requests: Array<{ method: string; url: string; body?: any }>;
  let uploadedBytes: Map<string, Buffer>;
  let nextAsset: number;
  let originalApi: string | undefined;
  let originalToken: string | undefined;

  const bin = (name: string) => {
    const path = join(dir, name);
    writeFileSync(path, `bytes-for-${name}`);
    return path;
  };

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "quiver-cli-mt-"));
    requests = [];
    uploadedBytes = new Map();
    nextAsset = 1;
    server = createServer(async (req, res) => {
      let body: any;
      if (req.headers["content-type"]?.includes("application/json")) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      }
      requests.push({ method: req.method ?? "GET", url: req.url ?? "", body });
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/apps") {
        return res.end(JSON.stringify({ apps: [{ id: "app-1", slug: "computer" }] }));
      }
      if (req.url === "/api/apps/app-1/channels") {
        return res.end(JSON.stringify({ channels: [{ id: "channel-1", slug: "main", name: "main" }] }));
      }
      if (req.url === "/api/apps/app-1/builds" && req.method === "POST") {
        return res.end(JSON.stringify({ id: "build-1" }));
      }
      if (req.url === "/api/apps/app-1/builds/build-1/assets/uploads" && req.method === "POST") {
        const assetId = `asset-${nextAsset++}`;
        return res.end(JSON.stringify({
          asset_id: assetId,
          attempt: 1,
          state: "pending",
          upload: {
            method: "PUT",
            url: `http://${req.headers.host}/r2-upload/${assetId}`,
            headers: { "content-type": body.content_type },
          },
        }));
      }
      if (req.url?.startsWith("/r2-upload/") && req.method === "PUT") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        uploadedBytes.set(req.url.split("/").at(-1)!, Buffer.concat(chunks));
        res.statusCode = 200;
        return res.end();
      }
      const completeMatch = /^\/api\/apps\/app-1\/builds\/build-1\/assets\/(asset-\d+)\/upload\/complete$/.exec(req.url ?? "");
      if (completeMatch && req.method === "POST") {
        const bytes = uploadedBytes.get(completeMatch[1]!) ?? Buffer.alloc(0);
        return res.end(JSON.stringify({
          asset_id: completeMatch[1],
          state: "ready",
          r2_key: `verified/${completeMatch[1]}`,
          file_hash: createHash("sha256").update(bytes).digest("hex"),
          size_bytes: bytes.length,
        }));
      }
      if (req.url === "/api/apps/app-1/builds/build-1" && req.method === "PATCH") {
        return res.end(JSON.stringify({ id: "build-1", status: body.status }));
      }
      if (req.url?.includes("/releases")) {
        return res.end(JSON.stringify({ id: "release-1" }));
      }
      res.statusCode = 404;
      return res.end(JSON.stringify({ error: "not found" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("bad address");
    originalApi = process.env.HANDS_API;
    originalToken = process.env.HANDS_BEARER_TOKEN;
    process.env.HANDS_API = `http://127.0.0.1:${address.port}`;
    process.env.HANDS_BEARER_TOKEN = "test-token";
  });

  afterEach(async () => {
    if (originalApi === undefined) delete process.env.HANDS_API;
    else process.env.HANDS_API = originalApi;
    if (originalToken === undefined) delete process.env.HANDS_BEARER_TOKEN;
    else process.env.HANDS_BEARER_TOKEN = originalToken;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  async function run(args: string[]) {
    const { registerBuildCommands } = await import("../src/commands/builds.js");
    const program = new Command().version("0.5.12").option("--json", "JSON output", false);
    registerBuildCommands(program);
    await program.parseAsync(["node", "hands", "builds", "publish-cli-binary", "computer", ...args]);
  }

  const buildPosts = () => requests.filter((r) => r.url === "/api/apps/app-1/builds");
  const assetPosts = () => requests.filter((r) => r.method === "POST" && r.url.endsWith("/assets/uploads"));
  // Reads (app/channel resolution) are expected before validation; what must not
  // happen is a WRITE. Asserting on writes rather than on "no requests at all"
  // keeps the test measuring the thing the contract cares about.
  const writePosts = () =>
    requests.filter(
      (r) =>
        r.url === "/api/apps/app-1/builds" ||
        r.url?.includes("/upload") ||
        r.url?.includes("/assets") ||
        r.url?.includes("/releases"),
    );

  it("creates exactly ONE build for several targets, keeping the single-target call working", async () => {
    await run([
      "--version-name", "1.0.33-ch.1",
      "--target", "darwin-arm64",
      "--binary", bin("darwin-arm64"),
    ]);
    expect(buildPosts()).toHaveLength(1);
    expect(assetPosts()).toHaveLength(1);

    requests = [];
    await run([
      "--version-name", "1.0.33-ch.2",
      "--target", "darwin-arm64",
      "--target", "linux-x64",
      "--target", "win32-x64",
      "--binary", bin("darwin-arm64"),
      "--binary", bin("linux-x64"),
      "--binary", bin("win32-x64"),
    ]);
    // ONE build row and one asset per target - not three builds.
    expect(buildPosts()).toHaveLength(1);
    expect(assetPosts()).toHaveLength(3);
    expect(assetPosts().map((r) => `${r.body.platform}-${r.body.arch}`).sort()).toEqual([
      "darwin-arm64", "linux-x64", "win32-x64",
    ]);
    const writes = requests.filter((request) => request.method !== "GET").map((request) => `${request.method} ${request.url}`);
    expect(writes.at(-2)).toBe("PATCH /api/apps/app-1/builds/build-1");
    expect(writes.at(-1)).toContain("POST /api/apps/app-1/releases");
    expect(requests.some((request) => request.url === "/api/apps/app-1/upload")).toBe(false);
  });

  it("pairs runner and sha256sums positionally with each target", async () => {
    await run([
      "--version-name", "1.0.33-ch.3",
      "--target", "darwin-arm64",
      "--target", "linux-x64",
      "--binary", bin("d-bin"), "--binary", bin("l-bin"),
      "--runner", bin("d-runner"), "--runner", bin("l-runner"),
      "--sha256sums", bin("d-sums"), "--sha256sums", bin("l-sums"),
    ]);
    expect(buildPosts()).toHaveLength(1);
    const byTarget = assetPosts().map((r) => ({
      target: `${r.body.platform}-${r.body.arch}`,
      kind: r.body.artifact_kind,
      variant: r.body.variant,
    }));
    for (const target of ["darwin-arm64", "linux-x64"]) {
      expect(byTarget).toContainEqual({ target, kind: "installable", variant: null });
      expect(byTarget).toContainEqual({ target, kind: "runner", variant: "runner" });
      expect(byTarget).toContainEqual({ target, kind: "checksums", variant: null });
    }
    expect(assetPosts()).toHaveLength(6);
  });

  it("refuses a target/file count mismatch before any remote write", async () => {
    await expect(
      run([
        "--version-name", "1.0.33-ch.4",
        "--target", "darwin-arm64",
        "--target", "linux-x64",
        "--binary", bin("only-one"),
      ]),
    ).rejects.toThrow("--binary must be given once per --target");
    expect(writePosts()).toEqual([]);
  });

  it("refuses a partial runner set rather than silently skipping targets", async () => {
    await expect(
      run([
        "--version-name", "1.0.33-ch.5",
        "--target", "darwin-arm64",
        "--target", "linux-x64",
        "--binary", bin("a"), "--binary", bin("b"),
        "--runner", bin("only-one-runner"),
      ]),
    ).rejects.toThrow("--runner must be given once per --target when used");
    expect(writePosts()).toEqual([]);
  });

  it("refuses a duplicated target, which would write two assets into one slot", async () => {
    await expect(
      run([
        "--version-name", "1.0.33-ch.6",
        "--target", "darwin-arm64",
        "--target", "darwin-arm64",
        "--binary", bin("a"), "--binary", bin("b"),
      ]),
    ).rejects.toThrow("--target darwin-arm64 was given more than once");
    expect(writePosts()).toEqual([]);
  });

  it("documents the repeatable shape in --help so the pairing is discoverable", async () => {
    const { registerBuildCommands } = await import("../src/commands/builds.js");
    const program = new Command().name("hands");
    registerBuildCommands(program);
    const builds = program.commands.find((c) => c.name() === "builds")!;
    const cmd = builds.commands.find((c) => c.name() === "publish-cli-binary")!;
    const help = cmd.helpInformation();
    // A caller reading --help must be able to learn that these repeat and pair.
    expect(help).toMatch(/Repeat once per --target|Repeatable/);
    expect(help).toContain("--target");
    expect(help).toContain("--binary");
  });

  it("fails a missing per-target binary before any remote write", async () => {
    const missing = join(dir, "does-not-exist");
    await expect(
      run([
        "--version-name", "1.0.33-ch.7",
        "--target", "darwin-arm64",
        "--binary", missing,
      ]),
    ).rejects.toThrow(/path not found for target darwin-arm64/);
    expect(writePosts()).toEqual([]);
  });
});

describe("iOS build helper contract", () => {
  it("documents signed IPA as the installable artifact shape", async () => {
    const { inferIosFiletype } = await import("../src/commands/builds.js");
    expect(inferIosFiletype("build/App.ipa")).toBe("ipa");
    expect(inferIosFiletype("build/App.dSYM.zip")).toBe("dsym.zip");
    expect(inferIosFiletype("build/metadata.json")).toBe("metadata.json");
  });

  it("serializes localized publish changelogs like release updates", async () => {
    const { parseChangelogOptions } = await import("../src/commands/builds.js");
    expect(
      parseChangelogOptions({
        changelog: ["zh=中文更新", "en=English update"],
      }),
    ).toBe(JSON.stringify({ "zh-CN": "中文更新", en: "English update" }));
    expect(parseChangelogOptions({ changelog: ["plain update"] })).toBe("plain update");
    expect(parseChangelogOptions({})).toBeNull();
    expect(() =>
      parseChangelogOptions({ changelog: ["plain update", "en=English update"] }),
    ).toThrow("mix of plain and lang= changelog entries");
  });

  it("parses repeatable localized What to Test text and files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hands-testflight-notes-"));
    const zh = join(dir, "zh.txt");
    writeFileSync(zh, "验证登录和活动页。\n");
    try {
      const { parseWhatToTestOptions } = await import("../src/commands/builds.js");
      expect(
        parseWhatToTestOptions({
          whatToTest: ["en-US=Verify login and Activity."],
          whatToTestFile: [`zh-Hans=${zh}`],
        }),
      ).toEqual({
        "en-US": "Verify login and Activity.",
        "zh-Hans": "验证登录和活动页。",
      });
      expect(() =>
        parseWhatToTestOptions({ whatToTest: ["missing-locale-separator"] }),
      ).toThrow("must use locale=text");
      expect(() =>
        parseWhatToTestOptions({
          whatToTest: ["en-US=First", "en-US=Second"],
        }),
      ).toThrow("duplicate What to Test locale: en-US");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("previews a TestFlight expire without POSTing, then commits the exact confirmation", async () => {
    const requests: Array<{ method: string; url: string; body?: any }> = [];
    const server = createServer(async (req, res) => {
      let body: any = undefined;
      if (req.headers["content-type"]?.includes("application/json")) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      }
      requests.push({ method: req.method ?? "GET", url: req.url ?? "", body });
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/apps") {
        return res.end(JSON.stringify({ apps: [{ id: "app-1", slug: "raft-ios" }] }));
      }
      if (req.method === "GET" && req.url?.startsWith("/api/apps/app-1/builds/build-1/testflight-publish")) {
        return res.end(JSON.stringify({
          hands_build_id: "build-1", bundle_id: "build.raft.app", asc_app_id: "asc-app-1",
          asc_build_id: "asc-build-1", version: "1.29.0", build_number: "12900004",
          state: "waiting_for_review", distribution: "external", expired: false,
          beta_review: { state: "WAITING_FOR_REVIEW" },
        }));
      }
      if (req.method === "POST" && req.url === "/api/apps/app-1/builds/build-1/testflight-expire") {
        return res.end(JSON.stringify({
          operation_id: "op-1", changed: true, asc_build_id: "asc-build-1",
          version: "1.29.0", build_number: "12900004", state: "expired", expired: true,
        }));
      }
      res.statusCode = 404;
      return res.end(JSON.stringify({ error: "not found" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("bad address");
    const originalApi = process.env.HANDS_API;
    const originalToken = process.env.HANDS_BEARER_TOKEN;
    process.env.HANDS_API = `http://127.0.0.1:${address.port}`;
    process.env.HANDS_BEARER_TOKEN = "test-token";
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const { registerBuildCommands } = await import("../src/commands/builds.js");
      const run = async (...args: string[]) => {
        const program = new Command().version("0.5.12").option("--json", "JSON output", false);
        registerBuildCommands(program);
        await program.parseAsync(["node", "hands", "builds", "testflight-expire", "raft-ios", "build-1", ...args]);
      };

      await run();
      expect(requests.some((r) => r.method === "POST")).toBe(false);

      await expect(run("--asc-build-id", "asc-build-other", "--commit")).rejects.toThrow("does not match");
      expect(requests.some((r) => r.method === "POST")).toBe(false);

      await run("--asc-build-id", "asc-build-1", "--commit");
      const posts = requests.filter((r) => r.method === "POST");
      expect(posts).toHaveLength(1);
      expect(posts[0].body).toEqual({
        asc_build_id: "asc-build-1",
        confirm_version: "1.29.0",
        confirm_build_number: "12900004",
      });
    } finally {
      log.mockRestore();
      if (originalApi === undefined) delete process.env.HANDS_API;
      else process.env.HANDS_API = originalApi;
      if (originalToken === undefined) delete process.env.HANDS_BEARER_TOKEN;
      else process.env.HANDS_BEARER_TOKEN = originalToken;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("refuses to expire when App Store Connect has no build yet", async () => {
    const { testflightExpireRequest } = await import("../src/commands/builds.js");
    expect(() =>
      testflightExpireRequest({ asc_build_id: null, version: "1.0.0", build_number: "1" }),
    ).toThrow("nothing to expire");
  });

  it("sends the TestFlight publish action with stable groups and metadata", async () => {
    const requests: Array<{ method: string; url: string; body?: any }> = [];
    const server = createServer(async (req, res) => {
      let body: any = undefined;
      if (req.headers["content-type"]?.includes("application/json")) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      }
      requests.push({ method: req.method ?? "GET", url: req.url ?? "", body });
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/apps") {
        return res.end(JSON.stringify({ apps: [{ id: "app-1", slug: "raft-ios" }] }));
      }
      if (req.url === "/api/apps/app-1/builds/build-1/testflight-publish") {
        return res.end(
          JSON.stringify({
            hands_build_id: "build-1",
            bundle_id: "build.raft.app",
            asc_app_id: "asc-app-1",
            asc_build_id: "asc-build-1",
            version: "1.0.0",
            build_number: "1000005",
            state: "waiting_for_review",
            distribution: "external",
            beta_review: { state: "WAITING_FOR_REVIEW" },
            notification: "scheduled",
          }),
        );
      }
      res.statusCode = 404;
      return res.end(JSON.stringify({ error: "not found" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("bad address");
    const originalApi = process.env.HANDS_API;
    const originalToken = process.env.HANDS_BEARER_TOKEN;
    process.env.HANDS_API = `http://127.0.0.1:${address.port}`;
    process.env.HANDS_BEARER_TOKEN = "test-token";

    try {
      const { registerBuildCommands } = await import("../src/commands/builds.js");
      const program = new Command().version("0.5.12").option("--json", "JSON output", false);
      registerBuildCommands(program);
      await program.parseAsync([
        "node",
        "hands",
        "builds",
        "testflight-publish",
        "raft-ios",
        "build-1",
        "--distribution",
        "external",
        "--group-id",
        "group-1",
        "--group-id",
        "group-2",
        "--what-to-test",
        "en-US=Verify release candidate.",
        "--notify-testers",
      ]);

      const publish = requests.find(
        (request) =>
          request.method === "POST" && request.url.endsWith("/testflight-publish"),
      );
      expect(publish?.body).toEqual({
        distribution: "external",
        group_ids: ["group-1", "group-2"],
        what_to_test: { "en-US": "Verify release candidate." },
        notify_testers: true,
      });
    } finally {
      if (originalApi === undefined) delete process.env.HANDS_API;
      else process.env.HANDS_API = originalApi;
      if (originalToken === undefined) delete process.env.HANDS_BEARER_TOKEN;
      else process.env.HANDS_BEARER_TOKEN = originalToken;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("waits for the exact ASC build before publishing and then polls review state", async () => {
    const requests: string[] = [];
    let statusReads = 0;
    const server = createServer(async (req, res) => {
      requests.push(`${req.method ?? "GET"} ${req.url ?? ""}`);
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/apps") {
        return res.end(
          JSON.stringify({ apps: [{ id: "app-1", slug: "raft-ios" }] }),
        );
      }
      if (
        req.method === "GET" &&
        req.url?.startsWith(
          "/api/apps/app-1/builds/build-1/testflight-publish",
        )
      ) {
        statusReads += 1;
        if (statusReads === 1) {
          return res.end(
            JSON.stringify({
              hands_build_id: "build-1",
              bundle_id: "build.raft.app",
              asc_app_id: "asc-app-1",
              asc_build_id: null,
              version: "1.0.0",
              build_number: "1000005",
              state: "waiting_for_processing",
              distribution: "external",
            }),
          );
        }
        const approved = statusReads >= 3;
        return res.end(
          JSON.stringify({
            hands_build_id: "build-1",
            bundle_id: "build.raft.app",
            asc_app_id: "asc-app-1",
            asc_build_id: "asc-build-1",
            version: "1.0.0",
            build_number: "1000005",
            processing_state: "VALID",
            state: approved ? "approved_not_notified" : "ready_for_beta_submission",
            distribution: "external",
            beta_review: approved ? { state: "APPROVED" } : null,
          }),
        );
      }
      if (
        req.method === "POST" &&
        req.url === "/api/apps/app-1/builds/build-1/testflight-publish"
      ) {
        for await (const _chunk of req) {
          // Drain the request body before responding.
        }
        return res.end(
          JSON.stringify({
            hands_build_id: "build-1",
            bundle_id: "build.raft.app",
            asc_app_id: "asc-app-1",
            asc_build_id: "asc-build-1",
            version: "1.0.0",
            build_number: "1000005",
            state: "waiting_for_review",
            distribution: "external",
            beta_review: { state: "WAITING_FOR_REVIEW" },
          }),
        );
      }
      res.statusCode = 404;
      return res.end(JSON.stringify({ error: "not found" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("bad address");
    const originalApi = process.env.HANDS_API;
    const originalToken = process.env.HANDS_BEARER_TOKEN;
    process.env.HANDS_API = `http://127.0.0.1:${address.port}`;
    process.env.HANDS_BEARER_TOKEN = "test-token";

    try {
      const { registerBuildCommands } = await import("../src/commands/builds.js");
      const program = new Command()
        .version("0.5.12")
        .option("--json", "JSON output", false);
      registerBuildCommands(program);
      await program.parseAsync([
        "node",
        "hands",
        "--json",
        "builds",
        "testflight-publish",
        "raft-ios",
        "build-1",
        "--distribution",
        "external",
        "--group-id",
        "external-1",
        "--what-to-test",
        "en-US=Verify release.",
        "--wait",
        "--poll-interval-seconds",
        "0.001",
        "--timeout-seconds",
        "1",
      ]);

      expect(statusReads).toBe(3);
      const postIndex = requests.findIndex((request) => request.startsWith("POST "));
      const statusBeforePost = requests
        .slice(0, postIndex)
        .filter((request) => request.includes("testflight-publish"));
      expect(statusBeforePost).toHaveLength(2);
    } finally {
      if (originalApi === undefined) delete process.env.HANDS_API;
      else process.env.HANDS_API = originalApi;
      if (originalToken === undefined) delete process.env.HANDS_BEARER_TOKEN;
      else process.env.HANDS_BEARER_TOKEN = originalToken;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("OHOS build helper contract", () => {
  it("preserves the App Pack, HAP, symbols, and metadata asset types", async () => {
    const { inferOhosFiletype } = await import("../src/commands/builds.js");
    expect(inferOhosFiletype("build/Raft.app")).toBe("app");
    expect(inferOhosFiletype("build/entry-default-signed.hap")).toBe("hap");
    expect(inferOhosFiletype("build/ohos-symbols.tar.gz")).toBe("symbols.tar.gz");
    expect(inferOhosFiletype("build/ohos-release-metadata.json")).toBe("metadata.json");
  });

  it("honors the root --json flag for nested build commands", async () => {
    const { shouldOutputJson } = await import("../src/commands/builds.js");
    const program = new Command().option("--json", "JSON output", false);
    program.parse(["node", "hands", "--json"]);
    expect(shouldOutputJson(program, false)).toBe(true);
    expect(shouldOutputJson(new Command(), true)).toBe(true);
  });
});

describe("build publish changelog options", () => {
  it("supports repeatable lang=file changelogs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "quiver-changelog-"));
    try {
      const zh = join(dir, "zh.md");
      const en = join(dir, "en.md");
      writeFileSync(zh, "中文更新\n");
      writeFileSync(en, "English update\n");
      const { parseChangelogOptions } = await import("../src/commands/builds.js");
      expect(
        parseChangelogOptions({
          changelogFile: [`zh=${zh}`, `en=${en}`],
        }),
      ).toBe(JSON.stringify({ "zh-CN": "中文更新", en: "English update" }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Hands logging integration", () => {
  it("validates the CLI collect-policy fixture against hands-node schema", async () => {
    const { validateCollectPolicy } = await import("@botiverse/hands-node/logs/schema");
    expect(validateCollectPolicy(fixturePolicy)).toEqual({ valid: true, errors: [] });
  });

  it("never throws when the configured log directory cannot be created", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hands-cli-logging-"));
    const blocked = join(dir, "not-a-directory");
    writeFileSync(blocked, "file");
    const original = process.env.HANDS_LOG_DIR;
    process.env.HANDS_LOG_DIR = blocked;
    try {
      const { recordCliEvent, resetCliLoggerForTests } = await import("./lib/logging.js");
      resetCliLoggerForTests();
      expect(() => recordCliEvent("info", "test", "test event")).not.toThrow();
      resetCliLoggerForTests();
    } finally {
      if (original === undefined) delete process.env.HANDS_LOG_DIR;
      else process.env.HANDS_LOG_DIR = original;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("hands api same-origin guard (resolveSameOriginApiUrl)", () => {
  const BASE = "https://hands.build";

  it("accepts a same-origin /api/ path and preserves query", async () => {
    const { resolveSameOriginApiUrl } = await import("./commands/api.js");
    const u = resolveSameOriginApiUrl("/api/apps?x=1", BASE);
    expect(u.origin).toBe("https://hands.build");
    expect(u.pathname).toBe("/api/apps");
    expect(u.searchParams.get("x")).toBe("1");
  });

  it("rejects an absolute URL to another host (bearer exfil)", async () => {
    const { resolveSameOriginApiUrl } = await import("./commands/api.js");
    expect(() => resolveSameOriginApiUrl("https://evil.example/api/x", BASE)).toThrow();
  });

  it("rejects a //protocol-relative host", async () => {
    const { resolveSameOriginApiUrl } = await import("./commands/api.js");
    expect(() => resolveSameOriginApiUrl("//evil.example/api/x", BASE)).toThrow();
  });

  it("rejects a path outside /api/", async () => {
    const { resolveSameOriginApiUrl } = await import("./commands/api.js");
    expect(() => resolveSameOriginApiUrl("/admin/secrets", BASE)).toThrow();
  });

  it("rejects ../ traversal that escapes /api/", async () => {
    const { resolveSameOriginApiUrl } = await import("./commands/api.js");
    // "/api/../admin" normalizes to "/admin" -> no longer under /api/
    expect(() => resolveSameOriginApiUrl("/api/../admin", BASE)).toThrow();
  });

  it("accepts a same-origin absolute URL under /api/", async () => {
    const { resolveSameOriginApiUrl } = await import("./commands/api.js");
    // Same-origin absolute is allowed (documented contract): the bearer never
    // leaves the configured origin, so there is no exfil risk.
    const u = resolveSameOriginApiUrl("https://hands.build/api/apps", BASE);
    expect(u.origin).toBe("https://hands.build");
    expect(u.pathname).toBe("/api/apps");
  });
});

describe("hands api command path (--api / --json wiring)", () => {
  let server: ReturnType<typeof createServer>;
  let base: string;
  let received: Array<{ method?: string; url?: string }>;
  let logs: string[];
  let errs: string[];
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;
  let origHandsApi: string | undefined;

  beforeEach(async () => {
    received = [];
    logs = [];
    errs = [];
    origHandsApi = process.env.HANDS_API;
    // If the command wrongly used resolveApiBase() instead of the --api-resolved
    // base, it would fall back to this unreachable URL and never hit our server.
    process.env.HANDS_API = "http://127.0.0.1:1";
    server = createServer((req, res) => {
      received.push({ method: req.method, url: req.url });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
    logSpy = vi.spyOn(console, "log").mockImplementation((m?: unknown) => {
      logs.push(String(m));
    });
    errSpy = vi.spyOn(console, "error").mockImplementation((m?: unknown) => {
      errs.push(String(m));
    });
  });

  afterEach(async () => {
    logSpy.mockRestore();
    errSpy.mockRestore();
    await new Promise<void>((r) => server.close(() => r()));
    if (origHandsApi === undefined) delete process.env.HANDS_API;
    else process.env.HANDS_API = origHandsApi;
  });

  async function buildProgram(): Promise<Command> {
    const { setApiBase } = await import("./lib/api.js");
    const { registerApiCommand } = await import("./commands/api.js");
    const program = new Command();
    program.name("hands").option("--api <url>").option("--json", "", false);
    // Mirror index.ts: resolve --api into the shared client base before actions.
    program.hook("preAction", () => {
      const opts = program.opts<{ api?: string }>();
      const apiBase = opts.api ?? process.env.HANDS_API;
      if (apiBase) setApiBase(apiBase);
    });
    registerApiCommand(program);
    return program;
  }

  it("routes to the root --api base, not the config/env fallback", async () => {
    const program = await buildProgram();
    await program.parseAsync(["node", "hands", "--api", base, "api", "GET", "/api/ping"]);
    expect(received).toEqual([{ method: "GET", url: "/api/ping" }]);
  });

  it("honors the global --json flag (body only, no status line on stderr)", async () => {
    const program = await buildProgram();
    await program.parseAsync(["node", "hands", "--api", base, "--json", "api", "GET", "/api/ping"]);
    expect(logs.join("\n")).toContain('{"ok":true}');
    expect(errs.join("\n")).not.toMatch(/\b200\b/);
  });
});

describe("play distribution commands", () => {
  interface PlayRequest {
    method: string;
    url: string;
    body?: unknown;
  }

  interface PlayHarness {
    requests: PlayRequest[];
    logs: string[];
    run: (...args: string[]) => Promise<void>;
    close: () => Promise<void>;
  }

  const originalEnv: Record<string, string | undefined> = {};
  const ENV_KEYS = ["HANDS_API", "HANDS_BEARER_TOKEN", "SLOCK_CLI_TRANSPORT_DIR", "SLOCK_HOME", "SLOCK_AGENT_ID"];

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      originalEnv[key] = process.env[key];
      // Human/CI auth path: clear inherited agent markers so admission is `human`.
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
  });

  async function startPlayHarness(
    overrides: {
      writeError?: { status: number; error: Record<string, unknown> };
      dropWrite?: boolean;
      playNull?: boolean;
      writeExtra?: Record<string, unknown>;
    } = {},
  ): Promise<PlayHarness> {
    const requests: PlayRequest[] = [];
    const logs: string[] = [];
    const server = createServer(async (req, res) => {
      let body: unknown;
      if (req.headers["content-type"]?.includes("application/json")) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      }
      requests.push({ method: req.method ?? "GET", url: req.url ?? "", body });
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/apps") {
        return res.end(JSON.stringify({ apps: [{ id: "app-1", slug: "raft-android" }] }));
      }
      if (req.url === "/api/apps/app-1/releases/release-1" && req.method === "GET") {
        return res.end(JSON.stringify({
          release: { id: "release-1", status: "active", revision: 7 },
        }));
      }
      if (req.url === "/api/apps/app-1/releases/release-1/distributions") {
        return res.end(JSON.stringify({
          distributions: [
            { provider: "hands", state: "active" },
            { provider: "google-play", state: "staged", track: "internal", version_code: 42, rollout_percent: 25 },
          ],
        }));
      }
      if (req.url === "/api/apps/app-1/releases/release-1/distributions/play" && req.method === "GET") {
        if (overrides.playNull) {
          return res.end(JSON.stringify({ play: null }));
        }
        return res.end(JSON.stringify({
          play: {
            track: "internal",
            version_code: 42,
            rollout_percent: 25,
            last_edit_id: "edit-1",
            last_receipt_id: "rcpt-1",
          },
        }));
      }
      if (req.url?.startsWith("/api/apps/app-1/releases/release-1/distributions/play/") && req.method === "POST") {
        if (overrides.dropWrite) {
          // The connection dies before any response, as on a client-side timeout.
          req.socket.destroy();
          return;
        }
        if (overrides.writeError) {
          res.statusCode = overrides.writeError.status;
          return res.end(JSON.stringify({ error: overrides.writeError.error }));
        }
        const action = req.url.split("/").at(-1);
        return res.end(JSON.stringify({
          receipt_id: `rcpt-${action}`,
          edit_id: `edit-${action}`,
          track: "internal",
          version_code: 42,
          revision: 8,
          rollout_percent: 25,
          ...(overrides.writeExtra ?? {}),
        }));
      }
      if (req.url === "/api/apps/app-1/releases/release-1/receipts") {
        return res.end(JSON.stringify({
          receipts: [
            { id: "rcpt-0", kind: "acceptance", verdict: "pass", created_at: 1700000000000 },
            { id: "rcpt-1", kind: "play-promotion", action: "promote", result: "success", created_at: 1700000100000 },
          ],
        }));
      }
      res.statusCode = 404;
      return res.end(JSON.stringify({ error: "not found" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("bad address");
    process.env.HANDS_API = `http://127.0.0.1:${address.port}`;
    process.env.HANDS_BEARER_TOKEN = "test-token";
    // api.ts caches a process-wide base once any test calls setApiBase (e.g. the
    // `hands api` describe above), so pin the base explicitly instead of relying
    // on HANDS_API env resolution alone.
    const { setApiBase } = await import("../src/lib/api.js");
    setApiBase(process.env.HANDS_API);
    const logSpy = vi.spyOn(console, "log").mockImplementation((m?: unknown) => {
      logs.push(String(m));
    });
    const { registerReleaseCommands } = await import("../src/commands/releases.js");
    const run = async (...args: string[]) => {
      // exitOverride turns parse-time errors (e.g. a missing required option)
      // into rejections instead of process.exit, so tests can assert them.
      const program = new Command().option("--json", "JSON output", false).exitOverride();
      registerReleaseCommands(program);
      await program.parseAsync(["node", "hands", ...args]);
    };
    return {
      requests,
      logs,
      run,
      close: async () => {
        logSpy.mockRestore();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  }

  it("lists distribution channels, in text and via --json at subcommand and root level", async () => {
    const harness = await startPlayHarness();
    try {
      await harness.run("releases", "distributions", "raft-android", "release-1");
      const text = harness.logs.join("\n");
      expect(text).toContain("hands  active");
      expect(text).toContain("google-play  staged  track=internal  versionCode=42  rollout=25%");

      harness.logs.length = 0;
      await harness.run("releases", "distributions", "raft-android", "release-1", "--json");
      expect(JSON.parse(harness.logs.join("\n"))).toEqual({
        distributions: [
          { provider: "hands", state: "active" },
          { provider: "google-play", state: "staged", track: "internal", version_code: 42, rollout_percent: 25 },
        ],
      });

      // Root-level --json must not be swallowed by the subcommand (task #140 contract).
      harness.logs.length = 0;
      await harness.run("--json", "releases", "distributions", "raft-android", "release-1");
      expect(JSON.parse(harness.logs.join("\n")).distributions).toHaveLength(2);
    } finally {
      await harness.close();
    }
  });

  it("promotes with expected_revision, approval note, and prints receipt/edit/track/versionCode", async () => {
    const harness = await startPlayHarness();
    try {
      await harness.run(
        "releases", "play-promote", "raft-android", "release-1",
        "--track", "internal", "--rollout-percent", "25", "--note", "ship it",
      );
      const post = harness.requests.find((request) => request.method === "POST");
      expect(post).toEqual({
        method: "POST",
        url: "/api/apps/app-1/releases/release-1/distributions/play/promote",
        body: {
          track: "internal",
          expected_revision: 7,
          approval: { note: "ship it" },
          rollout_percent: 25,
        },
      });
      const text = harness.logs.join("\n");
      expect(text).toContain("rcpt-promote");
      expect(text).toContain("edit-promote");
      expect(text).toContain("track:       internal");
      expect(text).toContain("versionCode: 42");
      expect(text).toContain("rollout:     25%");
    } finally {
      await harness.close();
    }
  });

  it("promotes to open testing by Play's track id with a staged rollout", async () => {
    const harness = await startPlayHarness();
    try {
      await harness.run("releases", "play-promote", "raft-android", "release-1", "--track", "beta", "--rollout-percent", "20", "--note", "preview");
      await harness.run("releases", "play-promote", "raft-android", "release-1", "--track", "Alpha", "--note", "closed");
      expect(harness.requests.filter((request) => request.method === "POST").map((post) => post.body)).toEqual([
        { track: "beta", expected_revision: 7, approval: { note: "preview" }, rollout_percent: 20 },
        { track: "alpha", expected_revision: 7, approval: { note: "closed" } },
      ]);
    } finally {
      await harness.close();
    }
  });

  it("sends changes_not_sent_for_review only with --changes-not-sent-for-review and prints the next step", async () => {
    const harness = await startPlayHarness({ writeExtra: { review: { requested: false, changes_not_sent_for_review: true } } });
    try {
      await harness.run(
        "releases", "play-promote", "raft-android", "release-1",
        "--track", "production", "--rollout-percent", "100", "--note", "upload 1.17.0", "--changes-not-sent-for-review",
      );
      await harness.run("releases", "play-promote", "raft-android", "release-1", "--track", "production", "--note", "plain");
      const posts = harness.requests.filter((request) => request.method === "POST");
      expect(posts.map((post) => post.body)).toEqual([
        { track: "production", expected_revision: 7, approval: { note: "upload 1.17.0" }, rollout_percent: 100, changes_not_sent_for_review: true },
        { track: "production", expected_revision: 7, approval: { note: "plain" } },
      ]);
      const text = harness.logs.join("\n");
      expect(text).toContain("NOT sent for review");
      expect(text).toContain("hands releases play-send-for-review raft-android release-1 --track production");
      // The plain promote prints no review line.
      expect(text.match(/review:/g)).toHaveLength(1);
    } finally {
      await harness.close();
    }
  });

  it("sends cancel_in_review_version_codes with --cancel-in-review and prints what was withdrawn", async () => {
    const harness = await startPlayHarness({ writeExtra: { review: {
      requested: true, cancel_in_review_requested: [12400004], cancelled_in_review: true,
      in_review_before: [{ track: "production", release_name: "1.24.0", version_codes: [12400004] }],
    } } });
    try {
      await harness.run(
        "releases", "play-promote", "raft-android", "release-1",
        "--track", "production", "--note", "replace 1.24.0 with 1.25.0", "--cancel-in-review", "12400004",
      );
      const post = harness.requests.find((request) => request.method === "POST");
      expect(post?.body).toEqual({
        track: "production", expected_revision: 7, approval: { note: "replace 1.24.0 with 1.25.0" },
        cancel_in_review_version_codes: [12400004],
      });
      expect(harness.logs.join("\n")).toContain("withdrew production 1.24.0 (12400004)");
    } finally {
      await harness.close();
    }
  });

  it("refuses --cancel-in-review with --changes-not-sent-for-review or without valid versionCodes, before any write", async () => {
    const harness = await startPlayHarness();
    try {
      await expect(harness.run("releases", "play-promote", "raft-android", "release-1", "--track", "production", "--note", "n",
        "--cancel-in-review", "12400004", "--changes-not-sent-for-review")).rejects.toThrow(/cannot be combined/);
      await expect(harness.run("releases", "play-promote", "raft-android", "release-1", "--track", "production", "--note", "n",
        "--cancel-in-review", "1.24.0")).rejects.toThrow(/versionCodes/);
      expect(harness.requests.some((request) => request.method === "POST")).toBe(false);
    } finally {
      await harness.close();
    }
  });

  it("warns when the server did not confirm changesNotSentForReview", async () => {
    const harness = await startPlayHarness();
    try {
      await harness.run(
        "releases", "play-promote", "raft-android", "release-1", "--track", "production", "--note", "n", "--changes-not-sent-for-review",
      );
      expect(harness.logs.join("\n")).toContain("did not confirm changesNotSentForReview");
    } finally {
      await harness.close();
    }
  });

  it("play-send-for-review posts track, expected_revision and note (track defaults to production)", async () => {
    const harness = await startPlayHarness({ writeExtra: { review: {
      requested: true, lifecycle_before: "RELEASE_LIFECYCLE_STATE_NOT_SENT_FOR_REVIEW", lifecycle_after: "RELEASE_LIFECYCLE_STATE_IN_REVIEW",
    } } });
    try {
      await harness.run("releases", "play-send-for-review", "raft-android", "release-1", "--note", "1.16.1 approved");
      await harness.run("releases", "play-send-for-review", "raft-android", "release-1", "--track", "closed", "--note", "beta");
      const posts = harness.requests.filter((request) => request.method === "POST");
      expect(posts).toEqual([
        {
          method: "POST",
          url: "/api/apps/app-1/releases/release-1/distributions/play/send-for-review",
          body: { track: "production", expected_revision: 7, approval: { note: "1.16.1 approved" } },
        },
        {
          method: "POST",
          url: "/api/apps/app-1/releases/release-1/distributions/play/send-for-review",
          body: { track: "closed", expected_revision: 7, approval: { note: "beta" } },
        },
      ]);
      const text = harness.logs.join("\n");
      expect(text).toContain("rcpt-send-for-review");
      expect(text).toContain("lifecycle:   RELEASE_LIFECYCLE_STATE_NOT_SENT_FOR_REVIEW -> RELEASE_LIFECYCLE_STATE_IN_REVIEW");

      harness.logs.length = 0;
      await harness.run("--json", "releases", "play-send-for-review", "raft-android", "release-1", "--note", "n");
      expect(JSON.parse(harness.logs.join("\n"))).toMatchObject({ receipt_id: "rcpt-send-for-review", review: { requested: true } });
    } finally {
      await harness.close();
    }
  });

  it("play-send-for-review requires --note, validates --track, and surfaces edit_in_review without retry", async () => {
    const harness = await startPlayHarness({
      writeError: {
        status: 409,
        error: {
          code: "edit_in_review",
          failure_code: "play_edit_in_review",
          gate: null,
          message: "Another change for this app is in review on Google Play",
          receipt_id: "rcpt-failed",
        },
      },
    });
    try {
      await expect(harness.run("releases", "play-send-for-review", "raft-android", "release-1"))
        .rejects.toThrow("required option '--note <note>' not specified");
      await expect(harness.run("releases", "play-send-for-review", "raft-android", "release-1", "--track", "gamma", "--note", "n"))
        .rejects.toThrow("--track must be one of: internal, alpha (closed testing), beta (open testing) or production");
      expect(harness.requests).toHaveLength(0);
      await expect(harness.run("releases", "play-send-for-review", "raft-android", "release-1", "--note", "n"))
        .rejects.toThrow("Play send-for-review failed (edit_in_review/play_edit_in_review): Another change for this app is in review on Google Play (failed-closed receipt rcpt-failed)");
      expect(harness.requests.filter((request) => request.method === "POST")).toHaveLength(1);
      expect(harness.logs).toHaveLength(0);
    } finally {
      await harness.close();
    }
  });

  it("play-release-notes posts track, expected_revision and note, and prints the languages", async () => {
    const harness = await startPlayHarness({ writeExtra: {
      track: "production",
      release_notes: { sent: ["zh-CN", "en-US", "ja-JP"], skipped: ["fr"], previous_languages: [] },
    } });
    try {
      await harness.run("releases", "play-release-notes", "raft-android", "release-1", "--note", "add 1.23 notes");
      expect(harness.requests.filter((request) => request.method === "POST")).toEqual([{
        method: "POST",
        url: "/api/apps/app-1/releases/release-1/distributions/play/release-notes",
        body: { track: "production", expected_revision: 7, approval: { note: "add 1.23 notes" } },
      }]);
      const text = harness.logs.join("\n");
      expect(text).toContain("rcpt-release-notes");
      expect(text).toContain("languages:   zh-CN, en-US, ja-JP (before: none)");
      expect(text).toContain("skipped:     fr (no Play language mapping)");
    } finally {
      await harness.close();
    }
  });

  it("play-release-notes requires --note and surfaces the release_notes gate without retry", async () => {
    const harness = await startPlayHarness({
      writeError: {
        status: 400,
        error: { code: "gate_failed", gate: "release_notes", failure_code: "no_release_notes", message: "release changelog yields no Google Play release notes (no_changelog)" },
      },
    });
    try {
      await expect(harness.run("releases", "play-release-notes", "raft-android", "release-1"))
        .rejects.toThrow("required option '--note <note>' not specified");
      expect(harness.requests).toHaveLength(0);
      await expect(harness.run("releases", "play-release-notes", "raft-android", "release-1", "--note", "n"))
        .rejects.toThrow("Play release-notes blocked by gate release_notes: release changelog yields no Google Play release notes (no_changelog)");
      expect(harness.requests.filter((request) => request.method === "POST")).toHaveLength(1);
    } finally {
      await harness.close();
    }
  });

  it("play-upload-symbols is a dry run by default and sends mode=commit only with --commit", async () => {
    const harness = await startPlayHarness({ writeExtra: {
      mode: "dry_run", package_name: "build.raft.app", version_on_play: true,
      files: [{ type: "proguard", sha256: "a".repeat(64), size_bytes: 282000000 }],
    } });
    try {
      await harness.run("releases", "play-upload-symbols", "raft-android", "release-1", "--note", "backfill 11700009");
      const dryRunText = harness.logs.join("\n");
      expect(dryRunText).toContain("Dry run: no file uploaded or receipt written");
      expect(dryRunText).toContain("may invalidate another edit by the same user");
      expect(dryRunText).toContain("would upload: proguard  282000000 bytes");
      expect(dryRunText).toContain("--commit");

      harness.logs.length = 0;
      await harness.run("releases", "play-upload-symbols", "raft-android", "release-1", "--note", "backfill 11700009", "--commit");
      const commitText = harness.logs.join("\n");
      expect(commitText).toContain("no track or rollout change");
      expect(commitText).toContain("rcpt-upload-symbols");
      expect(commitText).toContain("uploaded: proguard");

      // The revision is read from the release itself before every write.
      const gets = harness.requests.filter((request) => request.method === "GET" && request.url === "/api/apps/app-1/releases/release-1");
      expect(gets).toHaveLength(2);
      const posts = harness.requests.filter((request) => request.method === "POST");
      expect(posts).toEqual([
        {
          method: "POST",
          url: "/api/apps/app-1/releases/release-1/distributions/play/upload-symbols",
          body: { mode: "dry_run", expected_revision: 7, approval: { note: "backfill 11700009" } },
        },
        {
          method: "POST",
          url: "/api/apps/app-1/releases/release-1/distributions/play/upload-symbols",
          body: { mode: "commit", expected_revision: 7, approval: { note: "backfill 11700009" } },
        },
      ]);

      harness.logs.length = 0;
      await harness.run("--json", "releases", "play-upload-symbols", "raft-android", "release-1", "--note", "n");
      expect(JSON.parse(harness.logs.join("\n"))).toMatchObject({ mode: "dry_run", version_on_play: true });
    } finally {
      await harness.close();
    }
  });

  it("play-upload-symbols parses --kinds, requires --note, and surfaces version_not_on_play without retry", async () => {
    const harness = await startPlayHarness({
      writeError: {
        status: 409,
        error: {
          code: "gate_failed",
          gate: "version_code",
          failure_code: "version_not_on_play",
          message: "Google Play holds no bundle for this versionCode",
          receipt_id: "rcpt-failed",
        },
      },
    });
    try {
      await expect(harness.run("releases", "play-upload-symbols", "raft-android", "release-1"))
        .rejects.toThrow("required option '--note <note>' not specified");
      await expect(harness.run("releases", "play-upload-symbols", "raft-android", "release-1", "--kinds", "mapping", "--note", "n"))
        .rejects.toThrow("--kinds must be a comma-separated list of: proguard, nativeCode");
      expect(harness.requests).toHaveLength(0);
      await expect(harness.run(
        "releases", "play-upload-symbols", "raft-android", "release-1", "--kinds", " nativeCode,proguard,proguard ", "--note", "n", "--commit",
      )).rejects.toThrow("Play upload-symbols blocked by gate version_code: Google Play holds no bundle for this versionCode (failed-closed receipt rcpt-failed)");
      const posts = harness.requests.filter((request) => request.method === "POST");
      expect(posts).toHaveLength(1);
      expect(posts[0]!.body).toEqual({ mode: "commit", kinds: ["proguard", "nativeCode"], expected_revision: 7, approval: { note: "n" } });
      expect(harness.logs).toHaveLength(0);
    } finally {
      await harness.close();
    }
  });

  it("halts and resumes with expected_revision; resume sends rollout_percent only when given", async () => {
    const harness = await startPlayHarness();
    try {
      await harness.run("releases", "play-halt", "raft-android", "release-1", "--note", "crash on start");
      await harness.run("releases", "play-resume", "raft-android", "release-1", "--note", "fixed server side");
      await harness.run("releases", "play-resume", "raft-android", "release-1", "--rollout-percent", "10", "--note", "slowly");
      const posts = harness.requests.filter((request) => request.method === "POST");
      expect(posts).toEqual([
        {
          method: "POST",
          url: "/api/apps/app-1/releases/release-1/distributions/play/halt",
          body: { expected_revision: 7, approval: { note: "crash on start" } },
        },
        {
          method: "POST",
          url: "/api/apps/app-1/releases/release-1/distributions/play/resume",
          body: { expected_revision: 7, approval: { note: "fixed server side" } },
        },
        {
          method: "POST",
          url: "/api/apps/app-1/releases/release-1/distributions/play/resume",
          body: { expected_revision: 7, approval: { note: "slowly" }, rollout_percent: 10 },
        },
      ]);
      expect(harness.logs[0]).toContain("Halted the Google Play rollout for release release-1.");
    } finally {
      await harness.close();
    }
  });

  it("maps gate_failed to a verbatim gate name with no partial output", async () => {
    const harness = await startPlayHarness({
      writeError: {
        status: 400,
        error: {
          code: "gate_failed",
          gate: "acceptance_receipt",
          message: "no passing acceptance receipt for this AAB",
          receipt_id: "rcpt-failed",
        },
      },
    });
    try {
      await expect(harness.run(
        "releases", "play-promote", "raft-android", "release-1", "--track", "internal", "--note", "ship",
      )).rejects.toThrow("gate acceptance_receipt");
      expect(harness.logs).toHaveLength(0);
    } finally {
      await harness.close();
    }
  });

  it("reports edit_conflict without auto-retry", async () => {
    const harness = await startPlayHarness({
      writeError: {
        status: 409,
        error: {
          code: "edit_conflict",
          gate: "edit_lock",
          message: "another Play edit is active for this package",
          receipt_id: null,
        },
      },
    });
    try {
      await expect(harness.run(
        "releases", "play-halt", "raft-android", "release-1", "--note", "hold",
      )).rejects.toThrow(/edit_conflict.*Not retried automatically/);
      expect(harness.requests.filter((request) => request.method === "POST")).toHaveLength(1);
      expect(harness.logs).toHaveLength(0);
    } finally {
      await harness.close();
    }
  });

  it("says a write with no response may have completed and points at receipts instead of a retry", async () => {
    const harness = await startPlayHarness({ dropWrite: true });
    try {
      const run = harness.run(
        "releases", "play-promote", "raft-android", "release-1", "--track", "closed", "--note", "ship",
      );
      await expect(run).rejects.toThrow(/no response from Hands .*may still have completed on Google Play/);
      await expect(run).rejects.toThrow("hands releases receipts raft-android release-1");
      expect(harness.requests.filter((request) => request.method === "POST")).toHaveLength(1);
      expect(harness.logs).toHaveLength(0);
    } finally {
      await harness.close();
    }
  });

  it("rejects invalid --track and --rollout-percent before any request", async () => {
    const harness = await startPlayHarness();
    try {
      await expect(harness.run(
        "releases", "play-promote", "raft-android", "release-1", "--track", "gamma", "--note", "n",
      )).rejects.toThrow("--track must be one of: internal, alpha (closed testing), beta (open testing) or production");
      await expect(harness.run(
        "releases", "play-promote", "raft-android", "release-1", "--track", "closed", "--rollout-percent", "101", "--note", "n",
      )).rejects.toThrow("--rollout-percent must be an integer from 0 to 100");
      await expect(harness.run(
        "releases", "play-resume", "raft-android", "release-1", "--rollout-percent", "0", "--note", "n",
      )).rejects.toThrow("--rollout-percent must be an integer from 1 to 100");
      expect(harness.requests).toHaveLength(0);
    } finally {
      await harness.close();
    }
  });

  it("requires --note on Play writes; commander rejects before any request", async () => {
    const harness = await startPlayHarness();
    try {
      await expect(harness.run(
        "releases", "play-promote", "raft-android", "release-1", "--track", "internal",
      )).rejects.toThrow("required option '--note <note>' not specified");
      await expect(harness.run(
        "releases", "play-halt", "raft-android", "release-1",
      )).rejects.toThrow("required option '--note <note>' not specified");
      await expect(harness.run(
        "releases", "play-resume", "raft-android", "release-1",
      )).rejects.toThrow("required option '--note <note>' not specified");
      expect(harness.requests).toHaveLength(0);
    } finally {
      await harness.close();
    }
  });

  it("prints the immutable receipt chain", async () => {
    const harness = await startPlayHarness();
    try {
      await harness.run("releases", "receipts", "raft-android", "release-1");
      const text = harness.logs.join("\n");
      expect(text).toContain("rcpt-0  acceptance  pass");
      expect(text).toContain("rcpt-1  play-promotion/promote  success");

      harness.logs.length = 0;
      await harness.run("--json", "releases", "receipts", "raft-android", "release-1");
      expect(JSON.parse(harness.logs.join("\n")).receipts).toHaveLength(2);
    } finally {
      await harness.close();
    }
  });

  it("shows current Play state", async () => {
    const harness = await startPlayHarness();
    try {
      await harness.run("releases", "play-status", "raft-android", "release-1");
      const text = harness.logs.join("\n");
      expect(text).toContain("track:        internal");
      expect(text).toContain("versionCode:  42");
      expect(text).toContain("rollout:      25%");
      expect(text).toContain("last edit:    edit-1");
      expect(text).toContain("last receipt: rcpt-1");
    } finally {
      await harness.close();
    }
  });

  it("handles the empty play-status state ({play: null}) in text and --json", async () => {
    const harness = await startPlayHarness({ playNull: true });
    try {
      await harness.run("releases", "play-status", "raft-android", "release-1");
      expect(harness.logs.join("\n")).toContain("No Play distribution yet.");

      harness.logs.length = 0;
      await harness.run("releases", "play-status", "raft-android", "release-1", "--json");
      expect(JSON.parse(harness.logs.join("\n"))).toEqual({ play: null });
    } finally {
      await harness.close();
    }
  });
});

describe("channel commands", () => {
  it("creates, updates and deletes a release channel via the REST endpoints", async () => {
    const requests: Array<{ method: string; url: string; body?: any }> = [];
    const server = createServer(async (req, res) => {
      let body: any = undefined;
      if (req.headers["content-type"]?.includes("application/json")) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      }
      requests.push({ method: req.method ?? "GET", url: req.url ?? "", body });
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/apps") {
        return res.end(JSON.stringify({ apps: [{ id: "app-1", slug: "raft-android" }] }));
      }
      if (req.url === "/api/apps/app-1/channels" && req.method === "GET") {
        return res.end(JSON.stringify({ channels: [{ id: "channel-1", slug: "main", name: "Main" }] }));
      }
      if (req.url === "/api/apps/app-1/channels" && req.method === "POST") {
        return res.end(JSON.stringify({ id: "channel-1", app_id: "app-1", slug: "beta", name: "Beta" }));
      }
      if (req.url === "/api/apps/app-1/channels/channel-1" && req.method === "PATCH") {
        return res.end(JSON.stringify({ ok: true }));
      }
      if (req.url === "/api/apps/app-1/channels/channel-1" && req.method === "DELETE") {
        return res.end(JSON.stringify({ ok: true }));
      }
      res.statusCode = 404;
      return res.end(JSON.stringify({ error: "not found" }));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("bad address");
    const originalApi = process.env.HANDS_API;
    const originalToken = process.env.HANDS_BEARER_TOKEN;
    process.env.HANDS_API = `http://127.0.0.1:${address.port}`;
    process.env.HANDS_BEARER_TOKEN = "test-token";

    try {
      // api.ts caches a process-wide base once any test calls setApiBase (the
      // `hands api` describe above), so pin the base explicitly.
      const { setApiBase } = await import("../src/lib/api.js");
      setApiBase(process.env.HANDS_API);
      const { registerChannelCommands } = await import("../src/commands/channels.js");

      const createProgram = new Command();
      registerChannelCommands(createProgram);
      await createProgram.parseAsync([
        "node", "hands", "channels", "create", "raft-android",
        "--slug", "beta", "--name", "Beta",
        "--git-url", "https://git.example/repo",
        "--product-types", "android-apk,electron-installer",
      ]);

      // update resolves the slug -> channel id via GET /channels, then PATCHes it.
      const updateProgram = new Command();
      registerChannelCommands(updateProgram);
      await updateProgram.parseAsync([
        "node", "hands", "channels", "update", "raft-android", "main",
        "--name", "Main (renamed)", "--bundle-id", "",
      ]);

      const deleteProgram = new Command();
      registerChannelCommands(deleteProgram);
      await deleteProgram.parseAsync([
        "node", "hands", "channels", "delete", "raft-android", "main",
      ]);

      expect(requests.find((r) => r.url === "/api/apps/app-1/channels" && r.method === "POST")).toMatchObject({
        method: "POST",
        body: {
          slug: "beta", name: "Beta",
          git_url: "https://git.example/repo",
          enabled_product_types: ["android-apk", "electron-installer"],
        },
      });
      expect(requests.find((r) => r.url === "/api/apps/app-1/channels/channel-1" && r.method === "PATCH")).toMatchObject({
        method: "PATCH",
        body: { name: "Main (renamed)", bundle_id: "" },
      });
      expect(requests.find((r) => r.url === "/api/apps/app-1/channels/channel-1" && r.method === "DELETE")).toMatchObject({
        method: "DELETE",
      });
    } finally {
      if (originalApi === undefined) delete process.env.HANDS_API;
      else process.env.HANDS_API = originalApi;
      if (originalToken === undefined) delete process.env.HANDS_BEARER_TOKEN;
      else process.env.HANDS_BEARER_TOKEN = originalToken;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("update rejects an empty change before hitting the API", async () => {
    const { registerChannelCommands } = await import("../src/commands/channels.js");
    const program = new Command();
    program.exitOverride();
    registerChannelCommands(program);
    await expect(
      program.parseAsync(["node", "hands", "channels", "update", "raft-android", "main"]),
    ).rejects.toThrow(/nothing to update/);
  });
});

describe("webhook commands", () => {
  it("manages app-scoped webhooks without putting secrets on argv", async () => {
    const requests: Array<{ method: string; url: string; body?: any }> = [];
    const server = createServer(async (req, res) => {
      let body: any = undefined;
      if (req.headers["content-type"]?.includes("application/json")) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      }
      requests.push({ method: req.method ?? "GET", url: req.url ?? "", body });
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/apps") {
        return res.end(JSON.stringify({ apps: [{ id: "app-1", slug: "bobo-release-test" }] }));
      }
      if (req.url === "/api/apps/app-1/webhooks" && req.method === "POST") {
        res.statusCode = 201;
        return res.end(JSON.stringify({ id: "wh-1", url: body.url, events: body.events ?? [] }));
      }
      if (req.url === "/api/apps/app-1/webhooks/wh-1" && (req.method === "PATCH" || req.method === "DELETE")) {
        return res.end(JSON.stringify({ ok: true }));
      }
      if (req.url === "/api/apps/app-1/webhooks/wh-1/rotate-secret" && req.method === "POST") {
        return res.end(JSON.stringify({ id: "wh-1", secret: "whsec_rotated" }));
      }
      if (req.url === "/api/apps/app-1/webhooks/wh-1/test" && req.method === "POST") {
        return res.end(JSON.stringify({ delivery: { id: "d-1", event_type: "ping", status: "failed", attempts: 1, last_response_status: 503, last_error: "webhook_http_error", created_at: 1 } }));
      }
      res.statusCode = 404;
      return res.end(JSON.stringify({ error: "not found" }));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("bad address");
    const originalApi = process.env.HANDS_API;
    const originalToken = process.env.HANDS_BEARER_TOKEN;
    process.env.HANDS_API = `http://127.0.0.1:${address.port}`;
    process.env.HANDS_BEARER_TOKEN = "test-token";
    const logs: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.join(" "));
    });

    try {
      const { setApiBase } = await import("../src/lib/api.js");
      setApiBase(process.env.HANDS_API);
      const { registerWebhookCommands } = await import("../src/commands/webhooks.js");
      const run = async (...args: string[]) => {
        const program = new Command();
        program.exitOverride();
        registerWebhookCommands(program);
        await program.parseAsync(["node", "hands", "webhooks", ...args]);
      };

      // No --secret-stdin: a random secret is generated, sent, and printed once.
      await run("create", "bobo-release-test", "--url", "https://bobo.example/hooks/hands", "--events", "release:new, build:failed");
      const create = requests.find((r) => r.url === "/api/apps/app-1/webhooks" && r.method === "POST")!;
      expect(create.body).toMatchObject({ url: "https://bobo.example/hooks/hands", events: ["release:new", "build:failed"] });
      expect(create.body.secret).toMatch(/^[0-9a-f]{64}$/);
      expect(create.body.app_id).toBeUndefined();
      expect(logs.some((l) => l.includes(create.body.secret))).toBe(true);

      await run("update", "bobo-release-test", "wh-1", "--disable", "--events", "release:new");
      expect(requests.find((r) => r.method === "PATCH")!.body).toEqual({ enabled: false, events: ["release:new"] });

      await expect(run("update", "bobo-release-test", "wh-1")).rejects.toThrow(/Nothing to update/);
      await expect(run("update", "bobo-release-test", "wh-1", "--enable", "--disable")).rejects.toThrow(/only one/);

      await run("delete", "bobo-release-test", "wh-1");
      expect(requests.some((r) => r.method === "DELETE" && r.url === "/api/apps/app-1/webhooks/wh-1")).toBe(true);

      await run("rotate-secret", "bobo-release-test", "wh-1");
      expect(logs.some((l) => l.includes("whsec_rotated"))).toBe(true);

      const exitCode = process.exitCode;
      await run("test", "bobo-release-test", "wh-1");
      expect(logs.some((l) => l === "Test delivery failed (HTTP 503).")).toBe(true);
      expect(process.exitCode).toBe(1);
      process.exitCode = exitCode;
    } finally {
      logSpy.mockRestore();
      if (originalApi === undefined) delete process.env.HANDS_API;
      else process.env.HANDS_API = originalApi;
      if (originalToken === undefined) delete process.env.HANDS_BEARER_TOKEN;
      else process.env.HANDS_BEARER_TOKEN = originalToken;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("builds publish-ios direct upload", () => {
  let dir: string;
  let server: ReturnType<typeof createServer>;
  let requests: Array<{ method: string; url: string; body?: any }>;
  let uploaded: Map<string, Buffer>;
  let tamperComplete: boolean;
  let completeFailures: Array<{ status: number; body: Record<string, unknown> }>;
  let originalApi: string | undefined;
  let originalToken: string | undefined;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "hands-publish-ios-"));
    requests = [];
    uploaded = new Map();
    tamperComplete = false;
    completeFailures = [];
    let nextAsset = 1;
    server = createServer(async (req, res) => {
      let body: any;
      if (req.headers["content-type"]?.includes("application/json")) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      }
      requests.push({ method: req.method ?? "GET", url: req.url ?? "", body });
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/apps") return res.end(JSON.stringify({ apps: [{ id: "app-1", slug: "raft-ios" }] }));
      if (req.url === "/api/apps/app-1/channels") {
        return res.end(JSON.stringify({ channels: [{ id: "channel-1", slug: "main", name: "main" }] }));
      }
      if (req.method === "GET" && req.url?.startsWith("/api/apps/app-1/releases?")) {
        return res.end(JSON.stringify({ releases: [] }));
      }
      if (req.url === "/api/apps/app-1/builds" && req.method === "POST") return res.end(JSON.stringify({ id: "build-1" }));
      if (req.url === "/api/apps/app-1/builds/build-1/assets/uploads" && req.method === "POST") {
        const assetId = `asset-${nextAsset++}`;
        return res.end(JSON.stringify({
          asset_id: assetId,
          state: "pending",
          upload: { url: `http://${req.headers.host}/r2-upload/${assetId}`, headers: { "content-type": body.content_type } },
        }));
      }
      if (req.url?.startsWith("/r2-upload/") && req.method === "PUT") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        uploaded.set(req.url.split("/").at(-1)!, Buffer.concat(chunks));
        return res.end();
      }
      const complete = /^\/api\/apps\/app-1\/builds\/build-1\/assets\/(asset-\d+)\/upload\/complete$/.exec(req.url ?? "");
      if (complete && req.method === "POST") {
        const failure = completeFailures.shift();
        if (failure) {
          res.statusCode = failure.status;
          return res.end(JSON.stringify(failure.body));
        }
        const bytes = uploaded.get(complete[1]!) ?? Buffer.alloc(0);
        return res.end(JSON.stringify({
          asset_id: complete[1],
          state: "ready",
          file_hash: tamperComplete ? "0".repeat(64) : createHash("sha256").update(bytes).digest("hex"),
          size_bytes: bytes.length,
        }));
      }
      if (req.url === "/api/apps/app-1/builds/build-1" && req.method === "PATCH") {
        return res.end(JSON.stringify({ id: "build-1", status: body.status }));
      }
      if (req.url === "/api/apps/app-1/releases" && req.method === "POST") return res.end(JSON.stringify({ id: "release-1" }));
      res.statusCode = 404;
      return res.end(JSON.stringify({ error: "not found" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("bad address");
    originalApi = process.env.HANDS_API;
    originalToken = process.env.HANDS_BEARER_TOKEN;
    process.env.HANDS_API = `http://127.0.0.1:${address.port}`;
    process.env.HANDS_BEARER_TOKEN = "test-token";
    // Earlier suites pin a module-level API base; point it at this server.
    const { setApiBase } = await import("../src/lib/api.js");
    setApiBase(process.env.HANDS_API);
    const { setCompleteRetryBaseMsForTests } = await import("../src/commands/builds.js");
    setCompleteRetryBaseMsForTests(1);
  });

  afterEach(async () => {
    if (originalApi === undefined) delete process.env.HANDS_API;
    else process.env.HANDS_API = originalApi;
    if (originalToken === undefined) delete process.env.HANDS_BEARER_TOKEN;
    else process.env.HANDS_BEARER_TOKEN = originalToken;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  async function run() {
    const ipa = join(dir, "Raft.ipa");
    const dsym = join(dir, "Raft.app.dSYM.zip");
    writeFileSync(ipa, Buffer.from("signed ipa bytes"));
    writeFileSync(dsym, Buffer.from("dsym archive bytes"));
    const metadata = join(dir, "build-metadata.json");
    writeFileSync(metadata, JSON.stringify({ bundle_id: "build.raft.app" }));
    const { registerBuildCommands } = await import("../src/commands/builds.js");
    const program = new Command().version("0.5.49").option("--json", "JSON output", false);
    registerBuildCommands(program);
    await program.parseAsync(["node", "hands", "builds", "publish-ios", "raft-ios", "--ipa", ipa, "--dsym", dsym, "--metadata", metadata,
      "--version-name", "1.25.0", "--version-code", "12500002", "--json"]);
    return { ipa, dsym, metadata };
  }

  it("uploads the IPA and dSYM through presigned PUTs, never the Worker body, and activates after verification", async () => {
    const { ipa, dsym, metadata } = await run();
    expect(requests.some((r) => r.url === "/api/apps/app-1/upload")).toBe(false);
    const build = requests.find((r) => r.method === "POST" && r.url === "/api/apps/app-1/builds");
    expect(build?.body).toMatchObject({
      product_type: "ios-ipa",
      status: "pending",
      asset_ingest_protocol_version: 1,
      required_asset_slots_json: [
        { artifact_kind: "installable", platform: "ios", arch: null, variant: null, filetype: "ipa" },
        { artifact_kind: "dsym", platform: "ios", arch: null, variant: null, filetype: "dsym.zip" },
        { artifact_kind: "metadata-file", platform: "ios", arch: null, variant: null, filetype: "metadata.json" },
      ],
    });
    // The server refuses a declaration whose slot was not required at creation
    // (ASSET_SLOT_NOT_REQUIRED), so every declared slot must be one of them.
    const slotOf = (x: any) => JSON.stringify([x.artifact_kind, x.platform, x.arch ?? null, x.variant ?? null, x.filetype]);
    const required = new Set((build!.body.required_asset_slots_json as any[]).map(slotOf));
    const declared = requests.filter((r) => r.method === "POST" && r.url.endsWith("/assets/uploads")).map((r) => r.body);
    expect(declared.map(slotOf).sort()).toEqual([...required].sort());
    expect([...uploaded.values()]).toEqual([readFileSync(ipa), readFileSync(dsym), readFileSync(metadata)]);
    const sequence = requests.map((r) => `${r.method} ${r.url}`);
    const activate = sequence.indexOf("PATCH /api/apps/app-1/builds/build-1");
    const release = sequence.indexOf("POST /api/apps/app-1/releases");
    expect(activate).toBeGreaterThan(sequence.lastIndexOf("POST /api/apps/app-1/builds/build-1/assets/asset-3/upload/complete"));
    expect(release).toBeGreaterThan(activate);
    expect(requests[activate]?.body).toEqual({ status: "succeeded" });
  });

  it("leaves the build pending and creates no release when the stored digest differs from the local bytes", async () => {
    tamperComplete = true;
    await expect(run()).rejects.toThrow(/does not match local bytes.*left pending/);
    expect(requests.some((r) => r.method === "PATCH")).toBe(false);
    expect(requests.some((r) => r.method === "POST" && r.url === "/api/apps/app-1/releases")).toBe(false);
  });

  it("retries completion while the server reports verification busy or a retryable storage failure", async () => {
    completeFailures = [
      { status: 409, body: { error: "asset verification is in progress", code: "ASSET_UPLOAD_BUSY" } },
      { status: 503, body: { error: "storage copy failed", code: "ASSET_UPLOAD_STORAGE_FAILED", retryable: true } },
    ];
    await run();
    expect(requests.some((r) => r.method === "POST" && r.url === "/api/apps/app-1/releases")).toBe(true);
  });

  it("does not retry a completion refusal the server does not mark transient", async () => {
    completeFailures = [{ status: 409, body: { error: "asset upload expired", code: "ASSET_UPLOAD_EXPIRED" } }];
    await expect(run()).rejects.toThrow();
    const completes = requests.filter((r) => r.url.endsWith("/upload/complete"));
    expect(completes).toHaveLength(1);
    expect(requests.some((r) => r.method === "PATCH")).toBe(false);
  });
});

describe("publish-android --arch", () => {
  it("registers universal, any, or an empty arch as no ABI", async () => {
    const { normalizeAndroidArch } = await import("../src/commands/builds.js");
    expect(normalizeAndroidArch("universal")).toBeNull();
    expect(normalizeAndroidArch("any")).toBeNull();
    expect(normalizeAndroidArch("")).toBeNull();
    expect(normalizeAndroidArch(" arm64-v8a ")).toBe("arm64-v8a");
    expect(normalizeAndroidArch("x86_64")).toBe("x86_64");
  });
});

describe("testflight external beta commands", () => {
  it("manages beta groups, review detail and beta localizations with the documented bodies", async () => {
    const requests: Array<{ method: string; url: string; body?: any }> = [];
    const group = { id: "grp-1", name: "Public Beta", is_internal: false, has_access_to_all_builds: false, public_link_enabled: true, public_link: "https://testflight.apple.com/join/ABC", public_link_limit: 500, public_link_limit_enabled: true, feedback_enabled: true };
    const detail = { id: "rd-1", contact_first_name: "Ada", contact_last_name: null, contact_phone: null, contact_email: "beta@example.com", demo_account_name: "demo", demo_account_password_set: true, demo_account_required: true, notes: "n" };
    const server = createServer(async (req, res) => {
      let body: any = undefined;
      if (req.headers["content-type"]?.includes("application/json")) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      }
      requests.push({ method: req.method ?? "GET", url: req.url ?? "", body });
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/apps") return res.end(JSON.stringify({ apps: [{ id: "app-1", slug: "raft-ios" }] }));
      if (req.url === "/api/apps/app-1/testflight-beta-groups" && req.method === "GET") return res.end(JSON.stringify({ groups: [group] }));
      if (req.url === "/api/apps/app-1/testflight-beta-groups" && req.method === "POST") { res.statusCode = 201; return res.end(JSON.stringify({ ok: true, group })); }
      if (req.url === "/api/apps/app-1/testflight-beta-groups/grp-1" && req.method === "PATCH") return res.end(JSON.stringify({ ok: true, group }));
      if (req.url === "/api/apps/app-1/testflight-beta-review-detail") return res.end(JSON.stringify({ ok: true, updated_fields: ["contact_email"], review_detail: detail }));
      if (req.url === "/api/apps/app-1/testflight-beta-app-description") return res.end(JSON.stringify({ ok: true, updated_locales: ["en-US"], localizations: [] }));
      res.statusCode = 404;
      return res.end(JSON.stringify({ error: "not found" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("bad address");
    const originalApi = process.env.HANDS_API;
    const originalToken = process.env.HANDS_BEARER_TOKEN;
    process.env.HANDS_API = `http://127.0.0.1:${address.port}`;
    process.env.HANDS_BEARER_TOKEN = "test-token";
    process.env.TEST_DEMO_PASSWORD = "pa55 word";
    const logs: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { logs.push(args.join(" ")); });
    try {
      const { setApiBase } = await import("../src/lib/api.js");
      setApiBase(process.env.HANDS_API);
      const { registerTestflightCommands } = await import("../src/commands/testflight.js");
      const run = async (...args: string[]) => {
        const program = new Command();
        program.exitOverride();
        program.configureOutput({ writeErr: () => {} });
        registerTestflightCommands(program);
        program.commands.forEach(function quiet(c: Command) { c.exitOverride(); c.configureOutput({ writeErr: () => {} }); c.commands.forEach(quiet); });
        await program.parseAsync(["node", "hands", "testflight", ...args]);
      };
      const last = () => requests[requests.length - 1];

      await run("beta-groups", "list", "raft-ios");
      expect(logs.join("\n")).toMatch(/(^|\s)https:\/\/testflight\.apple\.com\/join\/ABC(\s|$)/m);

      await run("beta-groups", "create", "raft-ios", "--name", "Public Beta", "--public-link", "--public-link-limit", "500", "--feedback");
      expect(last()).toMatchObject({ method: "POST", url: "/api/apps/app-1/testflight-beta-groups" });
      expect(last().body).toEqual({ name: "Public Beta", public_link_enabled: true, public_link_limit: 500, feedback_enabled: true });

      await run("beta-groups", "create", "raft-ios", "--name", "Quiet");
      expect(last().body).toEqual({ name: "Quiet" });

      await run("beta-groups", "update", "raft-ios", "grp-1", "--no-public-link-limit-enabled", "--no-feedback");
      expect(last()).toMatchObject({ method: "PATCH", url: "/api/apps/app-1/testflight-beta-groups/grp-1" });
      expect(last().body).toEqual({ public_link_limit_enabled: false, feedback_enabled: false });

      const before = requests.length;
      await expect(run("beta-groups", "update", "raft-ios", "grp-1")).rejects.toThrow(/Nothing to update/);
      await expect(run("beta-groups", "create", "raft-ios", "--name", "X", "--public-link-limit", "0")).rejects.toThrow(/between 1 and 10000/);
      await expect(run("beta-groups", "create", "raft-ios", "--name", "X", "--public-link-limit", "1.5")).rejects.toThrow(/between 1 and 10000/);
      // No plain password flag: a value on argv would land in shell history and `ps`.
      await expect(run("review-detail", "set", "raft-ios", "--demo-account-password", "x")).rejects.toThrow(/unknown option/);
      await expect(run("review-detail", "set", "raft-ios", "--demo-account-password-env", "UNSET_TEST_VAR_123")).rejects.toThrow(/empty or unset/);
      expect(requests.length).toBe(before);

      await run("review-detail", "set", "raft-ios", "--contact-email", "beta@example.com", "--demo-account-password-env", "TEST_DEMO_PASSWORD", "--no-demo-account-required");
      expect(last()).toMatchObject({ method: "PUT", url: "/api/apps/app-1/testflight-beta-review-detail" });
      expect(last().body).toEqual({ contact_email: "beta@example.com", demo_account_required: false, demo_account_password: "pa55 word" });
      expect(logs.join("\n")).not.toContain("pa55 word");

      await run("beta-description", "set", "raft-ios", "--description", "en-US=Hello", "--feedback-email", "en-US=beta@example.com", "--privacy-policy-url", "ja=https://example.com/ja");
      expect(last()).toMatchObject({ method: "PUT", url: "/api/apps/app-1/testflight-beta-app-description" });
      expect(last().body).toEqual({
        descriptions: { "en-US": "Hello" },
        localizations: { "en-US": { feedback_email: "beta@example.com" }, ja: { privacy_policy_url: "https://example.com/ja" } },
      });
      await expect(run("beta-description", "set", "raft-ios")).rejects.toThrow(/Nothing to set/);
    } finally {
      logSpy.mockRestore();
      delete process.env.TEST_DEMO_PASSWORD;
      if (originalApi === undefined) delete process.env.HANDS_API;
      else process.env.HANDS_API = originalApi;
      if (originalToken === undefined) delete process.env.HANDS_BEARER_TOKEN;
      else process.env.HANDS_BEARER_TOKEN = originalToken;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("webhook secret in Standard Webhooks form", () => {
  it("encodes the secret's UTF-8 bytes, the key Hands signs with", async () => {
    const { standardWebhooksSecret } = await import("../src/commands/webhooks.js");
    const secret = "ab12cd34ef56";
    const whsec = standardWebhooksSecret(secret);
    expect(whsec.startsWith("whsec_")).toBe(true);
    expect(Buffer.from(whsec.slice("whsec_".length), "base64").toString("utf8")).toBe(secret);
  });
});
