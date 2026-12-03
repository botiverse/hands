import { createRequire } from "node:module";
import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { multipartBody } from "../src/lib/multi_range";
const require = createRequire(import.meta.url);
// electron-updater is a dev dependency of the Electron SDK in this workspace.
const base = "../../clients/electron/node_modules/electron-updater/out/differentialDownloader/";
const { DataSplitter } = require(base + "DataSplitter.js");
const { OperationKind } = require(base + "downloadPlanBuilder.js");
describe("multipart/byteranges read by electron-updater's own parser", () => {
  it("parses our multipart body", async () => {
    const size = 300000;
    const object = Uint8Array.from({ length: size }, (_, i) => (i * 31) % 256);
    const intervals = [{ start: 0, end: 999 }, { start: 5000, end: 70000 }, { start: 299000, end: 299999 }];
    const tasks = intervals.map((r) => ({ kind: OperationKind.DOWNLOAD, start: r.start, end: r.end + 1 }));
    const read = async (start: number, length: number) => new Response(object.slice(start, start + length)).body!;
    const chunks: Buffer[] = [];
    const out = new Writable({ write(c, _e, cb) { chunks.push(Buffer.from(c)); cb(); } });
    const map = new Map(intervals.map((_, i) => [i, i]));
    await new Promise<void>((resolve, reject) => {
      const d = new DataSplitter(out, { tasks, start: 0, end: tasks.length, oldFileFd: -1 }, map, "BND", intervals.map((r) => r.end - r.start + 1), resolve);
      d.on("error", reject);
      const reader = multipartBody("BND", "application/octet-stream", intervals, size, read).getReader();
      (async () => { for (;;) { const { done, value } = await reader.read(); if (done) { d.end(); break; } d.write(Buffer.from(value)); } })().catch(reject);
    });
    const expected = Buffer.concat(intervals.map((r) => Buffer.from(object.slice(r.start, r.end + 1))));
    expect(Buffer.concat(chunks).equals(expected)).toBe(true);
  });
});
