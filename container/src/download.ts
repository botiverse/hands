import { createWriteStream } from "node:fs";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

/** A download the caller should answer with `status` and `message`. */
export class DownloadError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/**
 * Stream an http(s) URL (a presigned R2 URL from the Worker) to `dest`,
 * refusing more than `maxBytes` and an empty body. Errors never carry the URL:
 * it is a bearer credential until it expires.
 */
export async function downloadToFile(
  url: string,
  dest: string,
  maxBytes: number,
  what: string,
  timeoutMs = 600_000,
): Promise<number> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new DownloadError(400, `${what} URL is invalid`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new DownloadError(400, `${what} URL must be http(s)`);
  }
  let response: Response;
  try {
    response = await fetch(parsed, { signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    throw new DownloadError(502, `${what} download failed`);
  }
  if (!response.ok || !response.body) {
    throw new DownloadError(502, `${what} download returned HTTP ${response.status}`);
  }
  if (Number(response.headers.get("content-length") ?? "0") > maxBytes) {
    throw new DownloadError(413, `${what} too large`);
  }
  let total = 0;
  const limiter = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      total += chunk.length;
      if (total > maxBytes) return done(new DownloadError(413, `${what} too large`));
      done(null, chunk);
    },
  });
  try {
    await pipeline(Readable.fromWeb(response.body as never), limiter, createWriteStream(dest, { mode: 0o600 }));
  } catch (error) {
    if (error instanceof DownloadError) throw error;
    throw new DownloadError(502, `${what} download failed`);
  }
  if (total === 0) throw new DownloadError(400, `empty ${what}`);
  return total;
}
