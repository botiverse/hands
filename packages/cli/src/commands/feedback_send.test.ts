import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";

const apiRequest = vi.hoisted(() => vi.fn());
const readRecentLastError = vi.hoisted(() => vi.fn());
vi.mock("../lib/api.js", () => ({ apiRequest, getApiBase: () => "https://hands.example" }));
vi.mock("../lib/last_error.js", () => ({ readRecentLastError }));

import { registerFeedbackSendCommand, SELF_FEEDBACK_CLIENT_KEY } from "./feedback_send.js";

function program() {
  const root = new Command().version("9.9.9").exitOverride();
  registerFeedbackSendCommand(root, root.command("feedback"));
  return root;
}

describe("hands feedback send", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "hands-fb-"));
    fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: "ticket-1", status: "open" }), { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    apiRequest.mockReset();
    readRecentLastError.mockReset();
  });

  function sent() {
    const [url, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    const form = init.body as FormData;
    return { url: String(url), headers: init.headers as Record<string, string>, form,
      metadata: JSON.parse(String(form.get("metadata"))) as Record<string, unknown> };
  }

  it("posts to Hands' own app with the client key, context and attachments, never the login token", async () => {
    apiRequest.mockResolvedValue({ account: { principal_type: "agent", username: "Volta", server_slug: "botiverse" } });
    readRecentLastError.mockReturnValue({ at: 1, command: "releases publish", error_name: "QuiverApiError", status: 500, request_id: "ray-1" });
    const log = join(dir, "hands.log");
    writeFileSync(log, "log line");
    await program().parseAsync(["node", "hands", "feedback", "send", "publish", "returned", "500", "--kind", "bug", "--attach", log]);

    const { url, headers, form, metadata } = sent();
    expect(url).toBe("https://hands.example/public/v2/apps/hands/feedback");
    expect(headers["X-Hands-Client-Key"]).toBe(SELF_FEEDBACK_CLIENT_KEY);
    expect(JSON.stringify(headers)).not.toContain("secret-login-token");
    expect(form.get("message")).toBe("publish returned 500");
    expect(form.get("kind")).toBe("bug");
    expect(form.get("contact")).toBe("Volta (agent, botiverse)");
    expect((form.get("attachments") as File).name).toBe("hands.log");
    expect(metadata).toMatchObject({
      version_name: "9.9.9", source: "hands-cli", api_base: "https://hands.example",
      reporter: { principal_type: "agent", username: "Volta", server: "botiverse" },
      last_error: { command: "releases publish", request_id: "ray-1" },
    });
    expect(apiRequest).toHaveBeenCalledWith("/api/me", expect.objectContaining({ signal: expect.anything(), retryOnUnauthorized: false }));
  });

  it("still sends when the identity lookup fails", async () => {
    apiRequest.mockRejectedValue(new Error("401"));
    await program().parseAsync(["node", "hands", "feedback", "send", "hello"]);
    expect(sent().form.get("contact")).toBeNull();
    expect(sent().metadata.reporter).toBeUndefined();
  });

  it("--no-context sends only the message and CLI version", async () => {
    readRecentLastError.mockReturnValue({ at: 1, command: "x", error_name: "Error" });
    await program().parseAsync(["node", "hands", "feedback", "send", "idea", "--no-context"]);
    expect(sent().metadata).toEqual({ version_name: "9.9.9", source: "hands-cli" });
    expect(apiRequest).not.toHaveBeenCalled();
    expect(readRecentLastError).not.toHaveBeenCalled();
  });

  it("rejects an unknown kind before sending", async () => {
    await expect(program().parseAsync(["node", "hands", "feedback", "send", "x", "--kind", "crash"])).rejects.toThrow("--kind must be one of");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports the server's error with its request id", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: "rate limited" }), { status: 429, headers: { "cf-ray": "abc-LAX", "retry-after": "1800" } }));
    await expect(program().parseAsync(["node", "hands", "feedback", "send", "x", "--no-context"]))
      .rejects.toThrow("Could not send feedback: rate limited; retry after 1800 s (request-id abc-LAX)");
  });
});
