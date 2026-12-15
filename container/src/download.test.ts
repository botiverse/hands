import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { DownloadError, downloadToFile } from "./download.js";

describe("downloadToFile", () => {
  let base = "";
  let dir = "";
  const server = createServer((req, res) => {
    const path = (req.url ?? "").split("?")[0];
    if (path === "/ok") return res.end("symbols!");
    if (path === "/empty") return res.end();
    if (path === "/big") return res.end("x".repeat(64));
    if (path === "/chunked") {
      res.write("x".repeat(10));
      return res.end("x".repeat(10));
    }
    res.statusCode = 403;
    res.end("denied");
  });
  before(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    dir = await mkdtemp(join(tmpdir(), "download-test-"));
  });
  after(async () => {
    server.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("writes the body to the file", async () => {
    const dest = join(dir, "ok.zip");
    assert.equal(await downloadToFile(`${base}/ok?sig=secret`, dest, 1024, "dSYM zip"), 8);
    assert.equal(await readFile(dest, "utf8"), "symbols!");
  });

  it("refuses an oversized, empty, failed or non-http download without echoing the URL", async () => {
    const cases: Array<[string, number]> = [
      [`${base}/big?sig=secret`, 413],
      [`${base}/chunked?sig=secret`, 413],
      [`${base}/empty?sig=secret`, 400],
      [`${base}/denied?sig=secret`, 502],
      ["file:///etc/passwd", 400],
    ];
    for (const [url, status] of cases) {
      await assert.rejects(downloadToFile(url, join(dir, "x.zip"), 16, "dSYM zip"), (err: unknown) => {
        assert.ok(err instanceof DownloadError);
        assert.equal(err.status, status);
        assert.ok(!err.message.includes("secret"));
        return true;
      });
    }
  });
});
