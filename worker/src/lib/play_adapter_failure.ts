import { redactUpstreamText } from "./upstream_error";

/**
 * Why a call to the Google Play adapter worker threw instead of answering.
 *
 * The adapter normally answers `{ ok: false, error }` for anything Google refused.
 * A thrown RPC means the adapter itself did not finish: Cloudflare stopped it
 * (CPU or memory limit), it crashed, or the connection to it dropped. Callers
 * used to discard the exception and answer a bare "request failed", which hid
 * that this is a Hands-side failure. This turns it into a stable `failure_code`
 * (safe for receipts) and a message the CLI and admin UI can show.
 */
export type PlayAdapterFailureCode =
  | "play_adapter_cpu_limit"
  | "play_adapter_memory_limit"
  | "play_adapter_no_response"
  | "play_adapter_timeout"
  | "play_adapter_exception";

export type PlayAdapterFailure = { failure_code: PlayAdapterFailureCode; message: string };

const KNOWN: Array<[RegExp, PlayAdapterFailureCode, string]> = [
  [/exceeded (its )?cpu|cpu time limit/i, "play_adapter_cpu_limit",
    "the Hands Play adapter was stopped by Cloudflare for exceeding its CPU time limit"],
  [/exceeded (its )?memory|memory limit/i, "play_adapter_memory_limit",
    "the Hands Play adapter was stopped by Cloudflare for exceeding its memory limit"],
  [/never generate a response|connection lost|disconnected|was canceled|internal error/i, "play_adapter_no_response",
    "the Hands Play adapter stopped without answering"],
  [/timed? ?out|timeout|deadline/i, "play_adapter_timeout",
    "the Hands Play adapter timed out"],
];

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "";
}

export function classifyPlayAdapterFailure(error: unknown): PlayAdapterFailure {
  const text = errorText(error);
  for (const [pattern, failure_code, message] of KNOWN) {
    if (pattern.test(text)) return { failure_code, message };
  }
  // Unrecognised: show what the adapter threw, redacted like upstream prose
  // (receipts keep only the code).
  const said = text.trim() ? redactUpstreamText(text) : "";
  return {
    failure_code: "play_adapter_exception",
    message: said ? `the Hands Play adapter failed: ${said}` : "the Hands Play adapter failed without an error message",
  };
}

/** `"<what failed>: <why>"` plus the failure code, ready to spread into an error body. */
export function playAdapterFailureBody(what: string, error: unknown): PlayAdapterFailure {
  const failure = classifyPlayAdapterFailure(error);
  return { failure_code: failure.failure_code, message: `${what}: ${failure.message}` };
}
