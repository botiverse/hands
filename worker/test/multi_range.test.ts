import { describe, expect, it } from "vitest";
import { MAX_READS, MERGE_GAP, multipartBody, multipartLength, parseMultiByteRange, planRangeReads } from "../src/lib/multi_range";

describe("parseMultiByteRange", () => {
  it("leaves single intervals and invalid sets to the caller", () => {
    expect(parseMultiByteRange("bytes=0-9", 100)).toBeNull();
    expect(parseMultiByteRange("bytes=0-9,x", 100)).toBeNull();
    expect(parseMultiByteRange("items=0-9,10-19", 100)).toBeNull();
    expect(parseMultiByteRange("bytes=9-0,10-19", 100)).toBeNull();
  });
  it("parses, clamps and drops intervals past the end", () => {
    expect(parseMultiByteRange("bytes=0-9, 90-200, 500-600, -5", 100)).toEqual([
      { start: 0, end: 9 }, { start: 90, end: 99 }, { start: 95, end: 99 },
    ]);
    expect(parseMultiByteRange("bytes=100-110,200-", 100)).toBe("unsatisfiable");
  });
});

describe("planRangeReads", () => {
  it("merges close intervals and keeps far ones apart", () => {
    const reads = planRangeReads([{ start: 0, end: 9 }, { start: 100, end: 109 }, { start: 10 * MERGE_GAP, end: 10 * MERGE_GAP + 9 }]);
    expect(reads).toEqual([{ start: 0, end: 110, parts: [0, 1] }, { start: 10 * MERGE_GAP, end: 10 * MERGE_GAP + 10, parts: [2] }]);
  });
  it(`makes at most ${MAX_READS} reads for 1000 intervals`, () => {
    const intervals = Array.from({ length: 1000 }, (_, i) => ({ start: i * 2 * MERGE_GAP, end: i * 2 * MERGE_GAP + 99 }));
    const reads = planRangeReads(intervals);
    expect(reads.length).toBe(MAX_READS);
    expect(reads.flatMap((r) => r.parts)).toEqual(intervals.map((_, i) => i));
  });
});

describe("multipartBody", () => {
  it("cuts parts across chunk boundaries and matches multipartLength", async () => {
    const size = 5000;
    const object = Uint8Array.from({ length: size }, (_, i) => (i * 7) % 256);
    const intervals = [{ start: 3, end: 40 }, { start: 41, end: 41 }, { start: 1000, end: 2999 }, { start: 4990, end: 4999 }];
    const read = async (start: number, length: number) => {
      const bytes = object.slice(start, start + length);
      // Emit in 17-byte chunks so parts straddle chunk edges.
      return new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < bytes.length; i += 17) controller.enqueue(bytes.slice(i, i + 17));
          controller.close();
        },
      });
    };
    const body = new Uint8Array(await new Response(multipartBody("B", "application/octet-stream", intervals, size, read)).arrayBuffer());
    expect(body.length).toBe(multipartLength("B", "application/octet-stream", intervals, size));
    const text = Array.from(body, (b) => String.fromCharCode(b)).join("");
    const parts = text.split("--B").slice(1, -1);
    parts.forEach((p, i) => {
      const payload = p.slice(p.indexOf("\r\n\r\n") + 4).replace(/\r\n$/, "");
      const { start, end } = intervals[i]!;
      expect(Uint8Array.from(payload, (ch) => ch.charCodeAt(0))).toEqual(object.slice(start, end + 1));
    });
  });
});
