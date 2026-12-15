import { describe, expect, it } from "vitest";
import { classifyPlayAdapterFailure, playAdapterFailureBody } from "../src/lib/play_adapter_failure";

describe("Play adapter failure classification", () => {
  it.each([
    ["Worker exceeded CPU time limit.", "play_adapter_cpu_limit"],
    ["Worker exceeded memory limit.", "play_adapter_memory_limit"],
    ["The script will never generate a response.", "play_adapter_no_response"],
    ["Network connection lost.", "play_adapter_no_response"],
    ["RPC call timed out", "play_adapter_timeout"],
  ])("classifies %s", (message, code) => {
    expect(classifyPlayAdapterFailure(new Error(message)).failure_code).toBe(code);
  });

  it("passes an unrecognised error through, redacted", () => {
    const failure = classifyPlayAdapterFailure(new TypeError("adapter.readStoreListings is not a function (token ya29.abcdef)"));
    expect(failure.failure_code).toBe("play_adapter_exception");
    expect(failure.message).toBe("the Hands Play adapter failed: adapter.readStoreListings is not a function (token [redacted])");
  });

  it("handles throws without a message", () => {
    expect(classifyPlayAdapterFailure(undefined)).toEqual({
      failure_code: "play_adapter_exception",
      message: "the Hands Play adapter failed without an error message",
    });
  });

  it("prefixes what failed", () => {
    expect(playAdapterFailureBody("Play edit request failed", new Error("Worker exceeded CPU time limit."))).toEqual({
      failure_code: "play_adapter_cpu_limit",
      message: "Play edit request failed: the Hands Play adapter was stopped by Cloudflare for exceeding its CPU time limit",
    });
  });
});
