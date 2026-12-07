/**
 * Every download of a stored file is decided in lib/downloads.ts: a release file goes to its
 * CDN copy when it has one, everything else to a private signed R2 URL. Routes used to sign
 * R2 URLs themselves and had to be wired to the CDN one at a time; the Electron updater feed
 * was missed that way. So no route may call the R2 signing functions directly: it asks
 * lib/downloads.ts, naming the file "release" or "private".
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL("../src/", import.meta.url));

/** Where the signing functions may be called: their definition and the resolver. */
const ALLOWED = new Set(["lib/r2_presign.ts", "lib/downloads.ts"]);

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return path.endsWith(".ts") && !path.endsWith(".test.ts") ? [path] : [];
  });
}

describe("downloads are decided in lib/downloads.ts", () => {
  it("no route signs an R2 download URL itself", () => {
    const offenders = files(SRC)
      .map((path) => relative(SRC, path))
      .filter((path) => !ALLOWED.has(path))
      .filter((path) => /\b(?:presignR2DownloadUrl|redirectToR2)\b/.test(readFileSync(join(SRC, path), "utf8")));
    expect(offenders, "use downloadLocation / redirectToDownload, or privateDownloadUrl / redirectToPrivateDownload").toEqual([]);
  });

  it("still sees the routes it polices", () => {
    const users = files(SRC).filter((path) =>
      /\b(?:downloadLocation|redirectToDownload|privateDownloadUrl|redirectToPrivateDownload)\(/.test(readFileSync(path, "utf8")));
    expect(users.length).toBeGreaterThan(8);
  });
});
