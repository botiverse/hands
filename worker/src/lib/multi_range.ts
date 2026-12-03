/**
 * Multi-interval byte ranges (`Range: bytes=a-b, c-d, ...`) answered as one
 * `206 multipart/byteranges` response (RFC 9110 §14.6).
 *
 * electron-updater's differential download with `useMultipleRangeRequest` (its
 * default) asks for up to 1000 changed blocks in one request. R2 reads one
 * interval per call, so the Worker reads the object in a few spans and cuts the
 * parts out of them: intervals closer than MERGE_GAP are read together, and the
 * smallest gaps are merged further until there are at most MAX_READS spans, so a
 * request costs a bounded number of R2 reads however many intervals it lists.
 */

export interface ByteInterval {
  start: number;
  /** Inclusive. */
  end: number;
}

export interface RangeRead {
  start: number;
  /** Exclusive. */
  end: number;
  /** Indexes into the request's intervals, in request order, that this read serves. */
  parts: number[];
}

/** Most intervals one request may list (electron-updater sends at most 1000). */
export const MAX_INTERVALS = 1000;
/** Intervals this close are read from R2 in one call. */
export const MERGE_GAP = 256 * 1024;
/** Most R2 reads one multi-range request makes. */
export const MAX_READS = 100;
/** R2 reads started ahead of the one being written, so their latency overlaps. */
export const READ_AHEAD = 8;

/**
 * Parses a Range header with two or more intervals. Returns null when the header
 * is absent, has one interval (the single-range path answers it), or is not a
 * valid `bytes` range set: the caller then answers 200 with the whole object, as
 * RFC 9110 allows. "unsatisfiable" when no interval overlaps the object.
 */
export function parseMultiByteRange(
  header: string | undefined,
  size: number,
): ByteInterval[] | "unsatisfiable" | null {
  if (!header) return null;
  const match = /^\s*bytes\s*=\s*(.+)$/i.exec(header);
  if (!match) return null;
  const specs = match[1]!.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
  if (specs.length < 2 || specs.length > MAX_INTERVALS) return null;
  const intervals: ByteInterval[] = [];
  for (const spec of specs) {
    const m = /^(\d*)-(\d*)$/.exec(spec);
    if (!m) return null;
    const [, rawStart, rawEnd] = m;
    if (rawStart === "" && rawEnd === "") return null;
    if (rawStart === "") {
      const suffix = Number(rawEnd);
      if (!Number.isSafeInteger(suffix)) return null;
      if (suffix === 0 || size === 0) continue;
      intervals.push({ start: Math.max(0, size - suffix), end: size - 1 });
      continue;
    }
    const start = Number(rawStart);
    if (!Number.isSafeInteger(start)) return null;
    const end = rawEnd === "" ? Number.MAX_SAFE_INTEGER : Number(rawEnd);
    if (!Number.isSafeInteger(end) || end < start) return null;
    if (start >= size) continue; // unsatisfiable alone; others may still be served
    intervals.push({ start, end: Math.min(end, size - 1) });
  }
  return intervals.length === 0 ? "unsatisfiable" : intervals;
}

/** Groups the intervals into at most MAX_READS R2 reads (see the module comment). */
export function planRangeReads(intervals: ByteInterval[]): RangeRead[] {
  const order = intervals.map((_, i) => i).sort((a, b) => intervals[a]!.start - intervals[b]!.start || a - b);
  let reads: RangeRead[] = [];
  for (const i of order) {
    const { start, end } = intervals[i]!;
    const last = reads[reads.length - 1];
    if (last && start <= last.end + MERGE_GAP) {
      last.end = Math.max(last.end, end + 1);
      last.parts.push(i);
    } else {
      reads.push({ start, end: end + 1, parts: [i] });
    }
  }
  while (reads.length > MAX_READS) {
    let smallest = 1;
    for (let k = 2; k < reads.length; k += 1) {
      if (reads[k]!.start - reads[k - 1]!.end < reads[smallest]!.start - reads[smallest - 1]!.end) smallest = k;
    }
    const [a, b] = [reads[smallest - 1]!, reads[smallest]!];
    reads = [
      ...reads.slice(0, smallest - 1),
      { start: a.start, end: Math.max(a.end, b.end), parts: [...a.parts, ...b.parts] },
      ...reads.slice(smallest + 1),
    ];
  }
  return reads;
}

/**
 * Parts must go out in the order the request listed them, so reads are only
 * usable in one pass when that order is ascending and the intervals do not
 * overlap (what electron-updater sends). Otherwise the caller answers 200.
 */
export function inServableOrder(intervals: ByteInterval[]): boolean {
  for (let i = 1; i < intervals.length; i += 1) {
    if (intervals[i]!.start <= intervals[i - 1]!.end) return false;
  }
  return true;
}

function partHeader(boundary: string, contentType: string, interval: ByteInterval, size: number, first: boolean): string {
  return `${first ? "" : "\r\n"}--${boundary}\r\nContent-Type: ${contentType}\r\nContent-Range: bytes ${interval.start}-${interval.end}/${size}\r\n\r\n`;
}

/** Exact byte length of the multipart body, for Content-Length. */
export function multipartLength(boundary: string, contentType: string, intervals: ByteInterval[], size: number): number {
  const enc = new TextEncoder();
  let total = 0;
  intervals.forEach((interval, i) => {
    total += enc.encode(partHeader(boundary, contentType, interval, size, i === 0)).length;
    total += interval.end - interval.start + 1;
  });
  return total + enc.encode(`\r\n--${boundary}--\r\n`).length;
}

/**
 * Streams the multipart body. `read(start, length)` returns the object's bytes in
 * that span (an R2 get with a range); each span is consumed once, front to back.
 * Requires inServableOrder(intervals).
 */
export function multipartBody(
  boundary: string,
  contentType: string,
  intervals: ByteInterval[],
  size: number,
  read: (start: number, length: number) => Promise<ReadableStream<Uint8Array> | null>,
): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  const reads = planRangeReads(intervals);
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  (async () => {
    let first = true;
    // Parts go out in order, but the reads behind them are started up to READ_AHEAD
    // spans early: one R2 read at a time made a request of ~90 scattered blocks
    // latency-bound (seconds), not bandwidth-bound.
    const pending: Array<Promise<ReadableStream<Uint8Array> | null>> = [];
    const startRead = (k: number) => {
      const span = reads[k];
      if (span && !pending[k]) {
        const p = read(span.start, span.end - span.start);
        p.catch(() => undefined); // awaited in order below; avoid an unhandled rejection meanwhile
        pending[k] = p;
      }
    };
    for (let k = 0; k < reads.length; k += 1) {
      const span = reads[k]!;
      for (let ahead = k; ahead <= k + READ_AHEAD; ahead += 1) startRead(ahead);
      const stream = await pending[k]!;
      pending[k] = Promise.resolve(null); // release the reference
      if (!stream) throw new Error("object not found");
      const reader = stream.getReader();
      let position = span.start; // object offset of the next unread byte
      let chunk: Uint8Array = new Uint8Array(0);
      let chunkStart = position;
      const take = async (from: number, to: number) => {
        // Write the object's bytes [from, to) from the stream, skipping what lies before `from`.
        while (position < to) {
          if (position >= chunkStart + chunk.length) {
            const next = await reader.read();
            if (next.done) throw new Error("object ended early");
            chunkStart += chunk.length;
            chunk = next.value;
            continue;
          }
          const offset = position - chunkStart;
          const available = chunk.length - offset;
          if (position < from) {
            position += Math.min(available, from - position);
            continue;
          }
          const n = Math.min(available, to - position);
          await writer.write(chunk.subarray(offset, offset + n));
          position += n;
        }
      };
      for (const i of span.parts) {
        const interval = intervals[i]!;
        await writer.write(enc.encode(partHeader(boundary, contentType, interval, size, first)));
        first = false;
        await take(interval.start, interval.end + 1);
      }
      await reader.cancel().catch(() => undefined);
    }
    await writer.write(enc.encode(`\r\n--${boundary}--\r\n`));
    await writer.close();
  })().catch((error) => writer.abort(error).catch(() => undefined));
  return readable;
}
