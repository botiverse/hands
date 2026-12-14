import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "vitest";
import { streamingSha256 } from "../src/google_play";

const chunks = [new Uint8Array([1, 2, 3]), new Uint8Array(70_000).fill(9), new Uint8Array(0), new Uint8Array([255])];
const expected = (() => {
  const hash = createHash("sha256");
  for (const chunk of chunks) hash.update(chunk);
  return hash.digest("hex");
})();
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

/** Stand-in for Workers' crypto.DigestStream, built on node:crypto. */
class FakeDigestStream extends WritableStream<ArrayBufferView> {
  static created = 0;
  digest: Promise<ArrayBuffer>;
  constructor(algorithm: string) {
    assert.equal(algorithm, "SHA-256");
    const hash = createHash("sha256");
    let resolve!: (value: ArrayBuffer) => void;
    const digest = new Promise<ArrayBuffer>((r) => { resolve = r; });
    super({
      write(chunk) { hash.update(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)); },
      close() { const out = hash.digest(); resolve(out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength)); },
    });
    this.digest = digest;
    FakeDigestStream.created += 1;
  }
}

test("streamingSha256 hashes through the runtime DigestStream when present", async () => {
  const before = FakeDigestStream.created;
  const hasher = streamingSha256(FakeDigestStream);
  for (const chunk of chunks) await hasher.update(chunk);
  assert.equal(hex(await hasher.finish()), expected);
  assert.equal(FakeDigestStream.created, before + 1);
});

test("streamingSha256 falls back to the JavaScript hash without DigestStream", async () => {
  const hasher = streamingSha256(undefined);
  for (const chunk of chunks) await hasher.update(chunk);
  assert.equal(hex(await hasher.finish()), expected);
});

test("streamingSha256 surfaces a failed native write instead of a digest", async () => {
  class Broken extends WritableStream<ArrayBufferView> {
    digest = new Promise<ArrayBuffer>(() => {});
    constructor() { super({ write() { throw new Error("digest write failed"); } }); }
  }
  const hasher = streamingSha256(Broken);
  await assert.rejects(hasher.update(chunks[0]!));
});
