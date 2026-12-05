import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { exchangeGithubOidcToken, registerTrustedPublisherCommands, requestGithubOidcToken } from "./trusted_publishers.js";
import { setApiBase } from "../lib/api.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("github-oidc-login", () => {
  it("requests a token for the Hands origin and exports the exchanged token masked", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hands-oidc-"));
    const githubEnv = join(dir, "env");
    writeFileSync(githubEnv, "");
    vi.stubEnv("ACTIONS_ID_TOKEN_REQUEST_URL", "https://runtime.example/token?api-version=2.0");
    vi.stubEnv("ACTIONS_ID_TOKEN_REQUEST_TOKEN", "runtime-secret");
    vi.stubEnv("GITHUB_ENV", githubEnv);
    setApiBase("https://hands.example.test/");
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: URL | string, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      if (String(url).startsWith("https://runtime.example/")) {
        return new Response(JSON.stringify({ value: "github.jwt.value" }));
      }
      return new Response(JSON.stringify({
        token: "qvdt_abc_secret", token_prefix: "qvdt_abc", expires_at: 1_800_000_000_000,
        app_id: "app", app_slug: "raft-deck", app_role: "publisher",
      }), { status: 201 });
    }));
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => { out.push(line); });

    const program = new Command();
    program.exitOverride();
    registerTrustedPublisherCommands(program);
    await program.parseAsync(["node", "hands", "github-oidc-login", "--app", "raft-deck"]);

    const tokenRequest = new URL(calls[0]!.url);
    expect(tokenRequest.searchParams.get("audience")).toBe("https://hands.example.test");
    expect(tokenRequest.searchParams.get("api-version")).toBe("2.0");
    expect((calls[0]!.init?.headers as Record<string, string>).authorization).toBe("bearer runtime-secret");
    expect(calls[1]!.url).toBe("https://hands.example.test/public/v2/oidc/github/token");
    expect(JSON.parse(String(calls[1]!.init?.body))).toEqual({ app: "raft-deck", token: "github.jwt.value" });
    // The mask comes before anything else that could echo the token.
    expect(out[0]).toBe("::add-mask::qvdt_abc_secret");
    // No part of the token, not even its prefix, is printed after the mask.
    expect(out.slice(1).join("\n")).not.toContain("qvdt_abc");
    expect(out.slice(1).join("\n")).toContain("later steps");
    expect(readFileSync(githubEnv, "utf8")).toBe("HANDS_BEARER_TOKEN=qvdt_abc_secret\n");
  });

  it("explains a missing id-token permission and surfaces the server's mismatch", async () => {
    vi.stubEnv("ACTIONS_ID_TOKEN_REQUEST_URL", "");
    await expect(requestGithubOidcToken("https://hands.example.test")).rejects.toThrow(/id-token: write/);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      error: "no trusted publisher on this app matches this workflow run",
      code: "github_oidc_no_trusted_publisher",
      workflow_ref: "o/r/.github/workflows/x.yml@refs/heads/dev",
      event_name: "push",
    }), { status: 403 })));
    await expect(exchangeGithubOidcToken("raft-deck", "jwt", "https://hands.example.test"))
      .rejects.toThrow(/github_oidc_no_trusted_publisher.*refs\/heads\/dev.*event: push/);
  });
});

describe("github-oidc-login --role", () => {
  function stubExchange() {
    vi.stubEnv("ACTIONS_ID_TOKEN_REQUEST_URL", "https://runtime.example/token");
    vi.stubEnv("ACTIONS_ID_TOKEN_REQUEST_TOKEN", "runtime-secret");
    setApiBase("https://hands.example.test/");
    const bodies: unknown[] = [];
    const fetchMock = vi.fn(async (url: URL | string, init?: RequestInit) => {
      if (String(url).startsWith("https://runtime.example/")) return new Response(JSON.stringify({ value: "github.jwt.value" }));
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({
        token: "qvdt_abc_secret", token_prefix: "qvdt_abc", expires_at: 1_800_000_000_000,
        app_id: "app", app_slug: "raft-deck", app_role: "viewer",
      }), { status: 201 });
    });
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    return { bodies, fetchMock };
  }
  // A fresh program per run: commander keeps option values between parses.
  function run(args: string[]) {
    const program = new Command();
    program.exitOverride();
    registerTrustedPublisherCommands(program);
    return program.parseAsync(["node", "hands", "github-oidc-login", "--app", "raft-deck", ...args]);
  }

  it("sends the requested role, and none when the flag is omitted", async () => {
    const { bodies } = stubExchange();
    await run(["--role", "viewer", "--print"]);
    expect(bodies[0]).toEqual({ app: "raft-deck", token: "github.jwt.value", role: "viewer" });
    await run(["--print"]);
    expect(bodies[1]).toEqual({ app: "raft-deck", token: "github.jwt.value" });
  });

  it("refuses an unknown role before asking GitHub for a token", async () => {
    const { fetchMock } = stubExchange();
    await expect(run(["--role", "admin"]))
      .rejects.toThrow("--role must be publisher or viewer, got admin");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("trusted-publishers add --channel", () => {
  it("sends the channels and reports the limit", async () => {
    setApiBase("https://hands.example.test/");
    const bodies: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: URL | string, init?: RequestInit) => {
      if (String(url).startsWith("https://api.github.com/")) return new Response(JSON.stringify({ id: 42 }));
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ trusted_publisher: {
        id: "tp-1", repository: "botiverse/slock", workflow_path: ".github/workflows/desktop-preview.yml",
        ref_patterns: ["refs/heads/staging"], app_role: "publisher", channels: ["canary", "canary-frontend"],
      } }), { status: 201 });
    }));
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => { out.push(line); });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const program = new Command();
    program.exitOverride();
    registerTrustedPublisherCommands(program);
    await program.parseAsync(["node", "hands", "trusted-publishers", "add", "11111111-2222-3333-4444-555555555555",
      "--repository", "botiverse/slock", "--workflow", ".github/workflows/desktop-preview.yml", "--ref", "refs/heads/staging",
      "--channel", "canary", "--channel", "canary-frontend"]);
    expect(bodies[0]).toMatchObject({ channels: ["canary", "canary-frontend"], ref_patterns: ["refs/heads/staging"] });
    expect(out.join("\n")).toContain("Limited to channels: canary, canary-frontend");
  });
});
