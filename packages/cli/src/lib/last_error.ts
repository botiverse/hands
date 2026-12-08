/**
 * The last failed CLI command, kept locally so `hands feedback send` can attach it.
 * Only identifiers and a redacted, bounded message are stored; never a request body.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { configDir } from "./config.js";
import { redactForLog } from "./redact_for_log.js";

export interface LastCliError {
  at: number;
  command: string;
  message: string;
  status?: number;
  code?: string;
  request_id?: string;
}

/** A report sent later than this is unlikely to be about the stored failure. */
export const LAST_ERROR_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export function lastErrorPath(): string {
  return join(configDir(), "hands", "last-error.json");
}

export function recordLastError(error: Omit<LastCliError, "at" | "message"> & { message: string }, now = Date.now()): void {
  const entry: LastCliError = { ...error, at: now, message: redactForLog(error.message).slice(0, 300) };
  try {
    const path = lastErrorPath();
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  } catch {
    // Best effort: failing to remember an error must not hide the error itself.
  }
}

export function readRecentLastError(now = Date.now()): LastCliError | null {
  try {
    const parsed = JSON.parse(readFileSync(lastErrorPath(), "utf8")) as LastCliError;
    if (typeof parsed?.at !== "number" || typeof parsed.command !== "string") return null;
    if (now - parsed.at > LAST_ERROR_MAX_AGE_MS || parsed.at > now) return null;
    return parsed;
  } catch {
    return null;
  }
}
