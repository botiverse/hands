/**
 * The last failed CLI command, kept locally so `hands feedback send` can attach it.
 * Only identifiers are stored. No error text: messages can quote option values, file
 * paths or tokens, and no redaction pattern catches every such shape.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { configDir } from "./config.js";

export interface LastCliError {
  at: number;
  command: string;
  error_name: string;
  status?: number;
  code?: string;
  request_id?: string;
}

/** A report sent later than this is unlikely to be about the stored failure. */
export const LAST_ERROR_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export function lastErrorPath(): string {
  return join(configDir(), "hands", "last-error.json");
}

const IDENTIFIER = /^[A-Za-z0-9_.:-]{1,120}$/u;

export function recordLastError(error: Omit<LastCliError, "at">, now = Date.now()): void {
  const entry: LastCliError = {
    at: now,
    command: error.command,
    error_name: IDENTIFIER.test(error.error_name) ? error.error_name : "Error",
    ...(typeof error.status === "number" ? { status: error.status } : {}),
    ...(error.code && IDENTIFIER.test(error.code) ? { code: error.code } : {}),
    ...(error.request_id && IDENTIFIER.test(error.request_id) ? { request_id: error.request_id } : {}),
  };
  try {
    const path = lastErrorPath();
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  } catch {
    // Best effort: failing to remember an error must not hide the error itself.
  }
}

/** A later successful command means the stored failure is no longer the latest. */
export function clearLastError(): void {
  try {
    rmSync(lastErrorPath(), { force: true });
  } catch {
    // Best effort.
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
