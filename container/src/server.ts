/**
 * Container server — APK + multi-format metadata parser.
 *
 * Endpoints:
 *   GET  /health       — liveness
 *   POST /parse        — body = raw binary bytes, optional X-Quiver-Filename
 *                        header; optional ?parser_kind=... or
 *                        X-Quiver-Parser-Kind header to force dispatch.
 *                        Auto-detects apk / aab / ipa / asar / RN bundle / ELF CLI
 *                        binary and returns { parser_kind, platform, arch,
 *                        version, version_code, package_id, app_label,
 *                        size_bytes, file_hash_sha256, raw }. APKs and IPAs
 *                        also carry `inventory` (or `inventory_error`).
 *   POST /inventory?platform=android|ios — content inventory only.
 *   Both take an optional `X-Mapping-URL` header: a presigned URL of the
 *   build's R8 mapping.txt, used to restore Android class names in the
 *   inventory (never logged).
 *   POST /parse?parser_kind=... — same as above, but with the dispatch hint
 *                        baked into the URL.
 *
 * Backward compat: the old /parse endpoint returned a flat APK-only shape
 * (package_name, version_name, ...). New shape is namespaced under those
 * same keys when parser_kind === 'apk-aapt' so the v1 admin client still
 * works — the worker just spreads .raw back into the response.
 */

import { Hono, type Context } from "hono";
import { serve } from "@hono/node-server";
import { writeFile, readFile, unlink, mkdir, rm, readdir } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  detectParserKind,
  parseWithDispatcher,
  type ParserKind,
} from "./parsers/index.js";
import { computeInventory } from "./inventory/index.js";
import { withRequestMapping } from "./inventory/mapping.js";
import { selectNativeSymbolCandidate } from "./native-symbols.js";
import { readTextSegment, type TextSegment } from "./macho.js";
import { splitSymbolizerOutput } from "./symbolizer.js";
import { registerSigningRoutes } from "./signing.js";
import { parsePatchCompression, xzArgs } from "./patch-compression.js";
import { downloadMapping, filterMapping, indexMapping, openMapping, RetraceError, traceNames } from "./retrace.js";
import { Readable } from "node:stream";
import { DownloadError, downloadToFile } from "./download.js";
import { breakpadSymFileName } from "./breakpad.js";

const MAX_SYMBOLS_ARCHIVE_BYTES = 500 * 1024 * 1024;

/**
 * Put a symbolication request's archive at `zipPath`. The Worker sends a
 * presigned R2 URL in `x-symbols-url` and the container downloads it, so the
 * archive never passes through the Worker's 128 MB of memory; a request
 * without one carries the archive as its body (older Workers). Returns the
 * error response to send, or null when the archive is in place.
 */
async function receiveSymbolsArchive(c: Context, zipPath: string, what: string): Promise<Response | null> {
  const url = c.req.header("x-symbols-url");
  if (url) {
    try {
      await downloadToFile(url, zipPath, MAX_SYMBOLS_ARCHIVE_BYTES, what);
      return null;
    } catch (err) {
      if (err instanceof DownloadError) return c.json({ error: err.message }, err.status as 400);
      throw err;
    }
  }
  const ab = await c.req.arrayBuffer();
  if (ab.byteLength === 0) return c.json({ error: `empty ${what}` }, 400);
  if (ab.byteLength > MAX_SYMBOLS_ARCHIVE_BYTES) return c.json({ error: `${what} too large` }, 413);
  await writeFile(zipPath, Buffer.from(ab));
  return null;
}

const app = new Hono();
registerSigningRoutes(app);

const execFileAsync = promisify(execFile);

const RETRACE_BIN = "/opt/android-sdk/cmdline-tools/latest/bin/retrace";

/** Subset of minidump-stackwalk --json output we consume (rust-minidump). */
interface MinidumpFrame {
  frame: number;
  module?: string;
  function?: string;
  file?: string;
  line?: number;
  offset?: string;
  module_offset?: string;
  trust?: string;
}
interface MinidumpReport {
  crash_info?: { type?: string; address?: string; crashing_thread?: number };
  system_info?: { os?: string; os_ver?: string; cpu_arch?: string };
  crashing_thread?: { thread_index?: number; frames?: MinidumpFrame[] };
}

// `build` is the commit the image was built from, baked in as BUILD_SHA at image build
// time (Dockerfile) rather than injected at runtime, so it identifies *which* build is
// serving. Its usefulness here does not depend on the value: the image running in
// production today has no code that emits this key at all, so the key appearing is
// itself proof the image was rebuilt and is serving, and the key being absent means the
// old image is still up - never "the probe did not reach the container". A rollout is
// therefore its own before/after control.
app.get("/health", (c) =>
  c.json({
    ok: true,
    service: "multi-parser",
    build: process.env.BUILD_SHA || "unknown",
  }),
);

// Delta/differential update patch generation (task #246). JSON body with two
// signed URLs `old_url` and `new_url` (both APKs in R2); the container fetches
// them itself and returns the archive-patcher file-by-file patch that upgrades
// old → new. URLs (not a multipart body) keep the worker→container request tiny
// — pushing tens of MB of APK bytes through container.fetch hangs.
// Optional `compression`: "gzip" (default, archive-patcher-v1+gzip) or "xz"
// (archive-patcher-v1+xz; see patch-compression.ts for the xz settings).
app.post("/generate-patch", async (c) => {
  let body: { old_url?: string; new_url?: string; compression?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "expected JSON body with old_url + new_url" }, 400);
  }
  const oldUrl = body.old_url;
  const newUrl = body.new_url;
  if (typeof oldUrl !== "string" || typeof newUrl !== "string") {
    return c.json({ error: "old_url and new_url are required" }, 400);
  }
  const compression = parsePatchCompression(body.compression);
  if (!compression) {
    return c.json({ error: 'compression must be "gzip" or "xz"' }, 400);
  }
  const dir = join(tmpdir(), `patchgen-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(dir, { recursive: true });
  const oldPath = join(dir, "old.apk");
  const newPath = join(dir, "new.apk");
  const outPath = join(dir, "out.patch");
  // Fetch with a timeout so a stuck/blocked egress fails fast with a diagnostic
  // (which URL, timeout vs error) instead of hanging the whole request — the
  // the container reaching back to the configured business origin is the current unknown.
  const fetchApk = async (url: string, dest: string): Promise<number> => {
    const started = Date.now();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 60_000);
    try {
      const res = await fetch(url, { signal: ac.signal });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const buf = Buffer.from(await res.arrayBuffer());
      await writeFile(dest, buf);
      return buf.length;
    } catch (e) {
      const why = ac.signal.aborted ? "timeout 60s" : String(e);
      const host = (() => {
        try {
          return new URL(url).host;
        } catch {
          return "?";
        }
      })();
      throw new Error(`fetch ${dest} from ${host} failed after ${Date.now() - started}ms: ${why}`);
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    const [oldLen, newLen] = await Promise.all([
      fetchApk(oldUrl, oldPath),
      fetchApk(newUrl, newPath),
    ]);
    await execFileAsync(
      "java",
      [
        "-cp", "/opt/patchgen/archive-patcher.jar:/opt/patchgen", "PatchGen", oldPath, newPath, outPath,
        ...(compression === "xz" ? ["raw"] : []),
      ],
      { maxBuffer: 16 * 1024 * 1024, timeout: 180_000 },
    );
    let patchPath = outPath;
    if (compression === "xz") {
      await execFileAsync("xz", xzArgs(outPath), { maxBuffer: 1024 * 1024, timeout: 180_000 });
      patchPath = `${outPath}.xz`;
    }
    const patch = await readFile(patchPath);
    return new Response(patch, {
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(patch.length),
        "x-old-bytes": String(oldLen),
        "x-new-bytes": String(newLen),
        "x-patch-compression": compression,
      },
    });
  } catch (err) {
    return c.json({ error: `patch generation failed: ${String(err)}` }, 500);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

/**
 * POST /retrace — body = { mapping_url, trace } (or legacy { mapping, trace }).
 * Deobfuscates an R8/ProGuard stack trace with the Android SDK retrace tool.
 * The mapping is streamed from its presigned URL to disk and reduced to the
 * classes the trace names, so a mapping of any size fits. Returns
 * { retraced, classes_kept }. With `build_index: true` (and a mapping_url) it
 * also returns `index`, the mapping's per-class byte index (indexMapping), so
 * the Worker can store it and later send only the blocks a trace needs as an
 * inline `mapping`.
 */
app.post("/retrace", async (c) => {
  let body: { mapping?: string; mapping_url?: string; trace?: string; build_index?: boolean };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }
  const mappingUrl = typeof body.mapping_url === "string" ? body.mapping_url : "";
  const mapping = typeof body.mapping === "string" ? body.mapping : "";
  const trace = typeof body.trace === "string" ? body.trace : "";
  if ((!mappingUrl && !mapping.trim()) || !trace.trim()) {
    return c.json({ error: "mapping_url (or mapping) and trace are required" }, 400);
  }
  const dir = join(tmpdir(), `retrace-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const rawPath = join(dir, "mapping-full.txt");
  const mappingPath = join(dir, "mapping.txt");
  const tracePath = join(dir, "trace.txt");
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(tracePath, trace);
    let input: NodeJS.ReadableStream;
    let index: string | undefined;
    const t0 = Date.now();
    if (mappingUrl) {
      await downloadMapping(mappingUrl, rawPath);
      input = openMapping(rawPath);
    } else {
      input = Readable.from([mapping]);
    }
    const t1 = Date.now();
    if (mappingUrl && body.build_index === true) index = await indexMapping(openMapping(rawPath));
    const t2 = Date.now();
    const classesKept = await filterMapping(input, mappingPath, traceNames(trace));
    await rm(rawPath, { force: true });
    const t3 = Date.now();
    const { stdout } = await execFileAsync(
      RETRACE_BIN,
      [mappingPath, tracePath],
      { maxBuffer: 32 * 1024 * 1024 },
    );
    const t4 = Date.now();
    return c.json({
      retraced: stdout,
      classes_kept: classesKept,
      timing: { download_ms: t1 - t0, index_ms: t2 - t1, filter_ms: t3 - t2, retrace_ms: t4 - t3 },
      ...(index !== undefined ? { index } : {}),
    });
  } catch (err) {
    if (err instanceof RetraceError) return c.json({ error: err.message, code: err.code }, err.status);
    return c.json(
      { error: `retrace failed: ${err instanceof Error ? err.message : String(err)}` },
      500,
    );
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

/**
 * POST /symbolicate-native — body = raw native-symbols zip (unstripped .so
 * files), X-Quiver-Frames header = JSON array of
 * { index, offset, soname, build_id } (offset hex like "0x1a2b" or bare
 * hex). Extracts the zip, selects a same-basename candidate only when its ELF
 * BuildId exactly matches the crash frame, and resolves offsets with
 * llvm-symbolizer. Missing/unreadable/mismatched BuildIds fail closed; the
 * endpoint never falls back to basename-only symbolication.
 * Returns { frames: [{ index, resolved | error }] }.
 */
app.post("/symbolicate-native", async (c) => {
  const framesHeader = c.req.header("X-Quiver-Frames") ?? "[]";
  let frames: Array<{ index: number; offset: string; soname: string; build_id?: string }>;
  try {
    frames = JSON.parse(framesHeader);
    if (!Array.isArray(frames)) throw new Error("not an array");
  } catch {
    return c.json({ error: "X-Quiver-Frames must be a JSON array" }, 400);
  }
  if (frames.length === 0 || frames.length > 256) {
    return c.json({ error: "frames must contain 1-256 entries" }, 400);
  }

  const dir = join(tmpdir(), `natsym-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const zipPath = join(dir, "symbols.zip");
  const outDir = join(dir, "symbols");
  try {
    await mkdir(outDir, { recursive: true });
    const refused = await receiveSymbolsArchive(c, zipPath, "symbols zip");
    if (refused) return refused;
    await execFileAsync("unzip", ["-o", "-q", zipPath, "-d", outDir], {
      maxBuffer: 8 * 1024 * 1024,
    });

    // Index every extracted .so by basename. A native-symbols archive normally
    // contains the same soname for multiple ABIs, so keeping only the first
    // candidate would make resolution depend on unzip traversal order.
    const soByName = new Map<string, string[]>();
    const walk = async (d: string): Promise<void> => {
      for (const entry of await readdir(d, { withFileTypes: true })) {
        const full = join(d, entry.name);
        if (entry.isDirectory()) await walk(full);
        else if (entry.name.endsWith(".so")) {
          const candidates = soByName.get(entry.name) ?? [];
          candidates.push(full);
          soByName.set(entry.name, candidates);
        }
      }
    };
    await walk(outDir);

    const buildIdCache = new Map<string, string>();
    const elfBuildId = async (soPath: string): Promise<string> => {
      const cached = buildIdCache.get(soPath);
      if (cached !== undefined) return cached;
      let id = "";
      try {
        const { stdout } = await execFileAsync("readelf", ["-n", soPath], {
          maxBuffer: 4 * 1024 * 1024,
        });
        id = /Build ID:\s*([0-9a-f]+)/i.exec(stdout)?.[1]?.toLowerCase() ?? "";
      } catch {
        // leave empty — treated as unverifiable
      }
      buildIdCache.set(soPath, id);
      return id;
    };

    const segments = new Map<string, TextSegment | undefined>();
    const textSegment = async (path: string) => {
      if (!segments.has(path)) segments.set(path, await readTextSegment(path).catch(() => undefined));
      return segments.get(path);
    };

    const results: Array<{ index: number; resolved?: string; error?: string }> = [];
    for (const frame of frames) {
      const soname = String(frame.soname ?? "").split("/").pop() ?? "";
      const candidates = soname ? soByName.get(soname) : undefined;
      if (!candidates || candidates.length === 0) {
        results.push({ index: frame.index, error: `no ${soname || "(missing soname)"} in symbols archive` });
        continue;
      }
      const candidateIds = await Promise.all(
        candidates.map(async (candidate) => ({ path: candidate, buildId: await elfBuildId(candidate) })),
      );
      const selected = selectNativeSymbolCandidate(candidateIds, frame.build_id, soname);
      if (!selected.ok) {
        results.push({ index: frame.index, error: selected.error });
        continue;
      }
      const soPath = selected.path;
      const offset = String(frame.offset ?? "").startsWith("0x")
        ? String(frame.offset)
        : `0x${frame.offset}`;
      try {
        const { stdout } = await execFileAsync(
          "llvm-symbolizer",
          ["--obj=" + soPath, "--output-style=GNU", "--demangle", "--functions=linkage", offset],
          { maxBuffer: 4 * 1024 * 1024 },
        );
        const lines = stdout.trim().split("\n").filter(Boolean);
        results.push({
          index: frame.index,
          resolved: lines.length > 0 ? `${lines[0]}${lines[1] ? ` (${lines[1]})` : ""}` : "??",
        });
      } catch (err) {
        results.push({
          index: frame.index,
          error: `symbolizer failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
    return c.json({ frames: results });
  } catch (err) {
    return c.json(
      { error: `symbolicate failed: ${err instanceof Error ? err.message : String(err)}` },
      500,
    );
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

/**
 * POST /symbolicate-dsym — body = raw dSYM zip (one or more .dSYM bundles),
 * X-Quiver-Frames header = JSON array of { index, offset, image } where
 * `offset` is the address minus the image's runtime load address (hex) and
 * `image` is the binary/image name. Extracts the zip, indexes the DWARF
 * Mach-O binaries (`*.dSYM/Contents/Resources/DWARF/*`) by basename, and
 * resolves each frame with llvm-symbolizer at `<__TEXT vmaddr> + offset`.
 * Returns { frames: [{ index, resolved, function | error }] }; `function` is the
 * enclosing function when `resolved` names one inlined into it.
 *
 * The __TEXT vmaddr is read from each DWARF binary: the main executable links
 * it at 0x100000000, frameworks/dylibs at 0. IOS_TEXT_VMADDR is only the
 * fallback when the binary's load commands cannot be read.
 */
const IOS_TEXT_VMADDR = 0x100000000n;
app.post("/symbolicate-dsym", async (c) => {
  const framesHeader = c.req.header("X-Quiver-Frames") ?? "[]";
  let frames: Array<{ index: number; offset: string; image: string }>;
  try {
    frames = JSON.parse(framesHeader);
    if (!Array.isArray(frames)) throw new Error("not an array");
  } catch {
    return c.json({ error: "X-Quiver-Frames must be a JSON array" }, 400);
  }
  if (frames.length === 0 || frames.length > 256) {
    return c.json({ error: "frames must contain 1-256 entries" }, 400);
  }

  const dir = join(tmpdir(), `dsym-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const zipPath = join(dir, "dsym.zip");
  const outDir = join(dir, "dsym");
  try {
    await mkdir(outDir, { recursive: true });
    const refused = await receiveSymbolsArchive(c, zipPath, "dSYM zip");
    if (refused) return refused;
    await execFileAsync("unzip", ["-o", "-q", zipPath, "-d", outDir], {
      maxBuffer: 8 * 1024 * 1024,
    });

    // Index DWARF Mach-O binaries (…/Contents/Resources/DWARF/<name>) by name.
    const dwarfByName = new Map<string, string>();
    const walk = async (d: string): Promise<void> => {
      for (const entry of await readdir(d, { withFileTypes: true })) {
        const full = join(d, entry.name);
        if (entry.isDirectory()) await walk(full);
        else if (full.includes("/DWARF/") && !dwarfByName.has(entry.name)) {
          dwarfByName.set(entry.name, full);
        }
      }
    };
    await walk(outDir);

    const segments = new Map<string, TextSegment | undefined>();
    const textSegment = async (path: string) => {
      if (!segments.has(path)) segments.set(path, await readTextSegment(path).catch(() => undefined));
      return segments.get(path);
    };

    const results: Array<{ index: number; resolved?: string; function?: string; error?: string }> = [];
    // One llvm-symbolizer run per binary: loading a large app's DWARF takes far
    // longer than looking an address up in it.
    const byBinary = new Map<string, Array<{ index: number; address: string }>>();
    for (const frame of frames) {
      const image = String(frame.image ?? "").split("/").pop() ?? "";
      const dwarfPath = image ? dwarfByName.get(image) : undefined;
      if (!dwarfPath) {
        results.push({ index: frame.index, error: `no dSYM for ${image || "(missing image)"}` });
        continue;
      }
      let offsetBig: bigint;
      try {
        const raw = String(frame.offset ?? "").trim();
        offsetBig = BigInt(raw.startsWith("0x") ? raw : `0x${raw}`);
      } catch {
        results.push({ index: frame.index, error: `bad offset: ${frame.offset}` });
        continue;
      }
      const segment = await textSegment(dwarfPath);
      const address = "0x" + ((segment?.vmaddr ?? IOS_TEXT_VMADDR) + offsetBig).toString(16);
      const wanted = byBinary.get(dwarfPath) ?? [];
      wanted.push({ index: frame.index, address });
      byBinary.set(dwarfPath, wanted);
    }
    for (const [dwarfPath, wanted] of byBinary) {
      const addresses = wanted.map((w) => w.address);
      try {
        const { stdout } = await execFileAsync(
          "llvm-symbolizer",
          [
            "--obj=" + dwarfPath,
            ...((await textSegment(dwarfPath))?.fat ? ["--default-arch=arm64"] : []),
            "--output-style=GNU",
            "--demangle",
            "--functions=linkage",
            "--print-address",
            ...addresses,
          ],
          { maxBuffer: 16 * 1024 * 1024 },
        );
        const symbolized = splitSymbolizerOutput(stdout, addresses);
        if (!symbolized) throw new Error("unexpected output");
        wanted.forEach((w, i) => results.push({ index: w.index, ...symbolized[i]! }));
      } catch (err) {
        const error = `symbolizer failed: ${err instanceof Error ? err.message : String(err)}`;
        for (const w of wanted) results.push({ index: w.index, error });
      }
    }
    return c.json({ frames: results });
  } catch (err) {
    return c.json(
      { error: `symbolicate-dsym failed: ${err instanceof Error ? err.message : String(err)}` },
      500,
    );
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

/**
 * POST /symbolicate-minidump — multipart/form-data with two files:
 *   - `minidump`: the raw Crashpad/Breakpad .dmp
 *   - `symbols`:  a zip of Breakpad `.sym` files (dump_syms output), any layout
 * Rebuilds the Breakpad symbol tree (`<name>/<id>/<name>.sym`, keyed off each
 * file's `MODULE <os> <arch> <id> <name>` header so CI can zip them flat),
 * runs `minidump-stackwalk --json` and returns the crashing thread's
 * symbolicated frames + a rendered text stack. (Electron/Crashpad lane.)
 */
app.post("/symbolicate-minidump", async (c) => {
  let form: FormData;
  try {
    form = await c.req.formData();
  } catch {
    return c.json({ error: "expected multipart/form-data" }, 400);
  }
  const minidump = form.get("minidump");
  const symbols = form.get("symbols");
  if (!(minidump instanceof File) || minidump.size === 0) {
    return c.json({ error: "missing `minidump` file" }, 400);
  }
  if (minidump.size > 128 * 1024 * 1024) return c.json({ error: "minidump too large" }, 413);

  const dir = join(tmpdir(), `mdump-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const dmpPath = join(dir, "crash.dmp");
  const symZip = join(dir, "symbols.zip");
  const symRaw = join(dir, "raw");
  const symTree = join(dir, "symbols");
  try {
    await mkdir(symRaw, { recursive: true });
    await mkdir(symTree, { recursive: true });
    await writeFile(dmpPath, Buffer.from(await minidump.arrayBuffer()));

    // Lay out uploaded .sym files into the Breakpad tree minidump-stackwalk
    // expects. Reading the MODULE header makes us layout-agnostic.
    let symbolCount = 0;
    let haveSymbols = false;
    if (c.req.header("x-symbols-url")) {
      // Presigned URL from the Worker: the archive never passes through its memory.
      // A failed download still leaves a module+offset stack worth returning.
      try {
        await downloadToFile(c.req.header("x-symbols-url")!, symZip, MAX_SYMBOLS_ARCHIVE_BYTES, "breakpad symbols archive");
        haveSymbols = true;
      } catch (err) {
        console.error(`[symbolicate-minidump] symbols download failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    } else if (symbols instanceof File && symbols.size > 0) {
      if (symbols.size > 512 * 1024 * 1024) return c.json({ error: "symbols zip too large" }, 413);
      await writeFile(symZip, Buffer.from(await symbols.arrayBuffer()));
      haveSymbols = true;
    }
    if (haveSymbols) {
      await execFileAsync("unzip", ["-o", "-q", symZip, "-d", symRaw], {
        maxBuffer: 8 * 1024 * 1024,
      });
      const symFiles: string[] = [];
      const walk = async (d: string): Promise<void> => {
        for (const entry of await readdir(d, { withFileTypes: true })) {
          const full = join(d, entry.name);
          if (entry.isDirectory()) await walk(full);
          else if (entry.name.endsWith(".sym")) symFiles.push(full);
        }
      };
      await walk(symRaw);
      for (const symFile of symFiles) {
        // MODULE <os> <arch> <id> <name> — must be the first line.
        const head = (await readFile(symFile, "utf8")).slice(0, 4096).split("\n")[0]?.trim() ?? "";
        const m = /^MODULE\s+\S+\s+\S+\s+(\S+)\s+(.+)$/.exec(head);
        if (!m || !m[1] || !m[2]) continue;
        const debugId = m[1];
        const debugName = m[2].trim();
        const dest = join(symTree, debugName, debugId);
        await mkdir(dest, { recursive: true });
        await writeFile(join(dest, breakpadSymFileName(debugName)), await readFile(symFile));
        symbolCount++;
      }
    }

    const { stdout } = await execFileAsync(
      "minidump-stackwalk",
      ["--json", "--symbols-path", symTree, dmpPath],
      { maxBuffer: 32 * 1024 * 1024 },
    );
    const report = JSON.parse(stdout) as MinidumpReport;

    const crashing = report.crashing_thread;
    const frames = (crashing?.frames ?? []).map((f) => ({
      index: f.frame,
      module: f.module ?? null,
      function: f.function ?? null,
      file: f.file ?? null,
      line: f.line ?? null,
      offset: f.module_offset ?? f.offset ?? null,
      trust: f.trust ?? null,
    }));
    const textLines = frames.map((f) => {
      const loc = f.function
        ? `${f.function}${f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : ""}`
        : `${f.module ?? "?"}${f.offset ? ` + ${f.offset}` : ""}`;
      return `#${String(f.index).padStart(2, "0")} ${f.module ?? "?"} — ${loc}`;
    });

    return c.json({
      crash_reason: report.crash_info?.type ?? null,
      crash_address: report.crash_info?.address ?? null,
      crashing_thread: report.crash_info?.crashing_thread ?? crashing?.thread_index ?? null,
      symbol_modules: symbolCount,
      // The OS the dump was written on, from the dump's own system info stream:
      // Crashpad uploads carry no OS-version annotation.
      os: report.system_info?.os ?? null,
      os_version: report.system_info?.os_ver ?? null,
      frames,
      stack_text: textLines.join("\n"),
    });
  } catch (err) {
    return c.json(
      { error: `symbolicate-minidump failed: ${err instanceof Error ? err.message : String(err)}` },
      500,
    );
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

app.post("/parse", async (c) => {
  const ab = await c.req.arrayBuffer();
  if (ab.byteLength === 0) return c.json({ error: "empty body" }, 400);
  if (ab.byteLength > 200 * 1024 * 1024) {
    return c.json({ error: "file too large (>200MB)" }, 413);
  }

  const bytes = new Uint8Array(ab);
  const explicit =
    (c.req.query("parser_kind") as ParserKind | null) ??
    (c.req.header("X-Quiver-Parser-Kind") as ParserKind | null);
  const filename =
    c.req.header("X-Quiver-Filename") ??
    c.req.query("filename") ??
    null;

  const kind = detectParserKind({
    explicit: explicit ?? null,
    filename,
    bytes,
  });

  // For APK we keep the historical behavior of writing to tmpfile so
  // aapt/apksigner can exec on it. Other parsers read bytes directly.
  let tmpDir: string | null = null;
  let tmpPath: string | null = null;
  if (kind === "apk-aapt") {
    tmpDir = join(
      tmpdir(),
      `quiver-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    await mkdir(tmpDir, { recursive: true });
    tmpPath = join(tmpDir, "input.bin");
    await writeFile(tmpPath, bytes);
  }

  try {
    const metadata = await parseWithDispatcher({
      parserKind: kind,
      bytes,
      filename,
      filePath: tmpPath,
    });
    // Content inventory for installable mobile packages. Failure here must
    // never fail the parse itself.
    let inventoryFields: Record<string, unknown> = {};
    if (metadata.parser_kind === "apk-aapt" || metadata.parser_kind === "ipa-info") {
      try {
        const platform = metadata.parser_kind === "ipa-info" ? "ios" : "android";
        inventoryFields = {
          inventory: await withRequestMapping(
            platform === "android" ? c.req.header("x-mapping-url") : undefined,
            (mapping) => computeInventory(platform, bytes, tmpPath, mapping),
          ),
        };
      } catch (err) {
        inventoryFields = { inventory_error: err instanceof Error ? err.message : String(err) };
      }
    }
    // Backward compat: when parser_kind === 'apk-aapt' also surface the
    // historical flat keys (package_name, version_name, ...) so the
    // existing admin UI client doesn't break.
    if (metadata.parser_kind === "apk-aapt") {
      return c.json({
        ...metadata,
        package_name: metadata.package_id,
        version_name: metadata.version,
        signature_sha256: (metadata.raw.signature_sha256 as string) ?? "",
        min_sdk: metadata.raw.min_sdk ?? null,
        target_sdk: metadata.raw.target_sdk ?? null,
        ...inventoryFields,
      });
    }
    return c.json({ ...metadata, ...inventoryFields });
  } catch (err) {
    console.error("parse error:", err);
    return c.json(
      { error: err instanceof Error ? err.message : String(err) },
      500,
    );
  } finally {
    if (tmpPath) {
      await unlink(tmpPath).catch(() => {});
    }
  }
});

/**
 * POST /inventory?platform=android|ios — body = raw APK or IPA bytes.
 * Returns only the content inventory; no signature verification, so it also
 * works for packages the full /parse refuses (used to backfill old builds).
 */
const INVENTORY_MAX_BYTES = 1024 * 1024 * 1024;

app.post("/inventory", async (c) => {
  const platform = c.req.query("platform");
  if (platform !== "android" && platform !== "ios") {
    return c.json({ error: "platform must be android or ios" }, 400);
  }
  // IPAs with symbols and Swift support run to several hundred MB.
  const declared = Number(c.req.header("content-length") ?? "0");
  if (declared > INVENTORY_MAX_BYTES) return c.json({ error: "file too large (>1GiB)" }, 413);
  const ab = await c.req.arrayBuffer();
  if (ab.byteLength === 0) return c.json({ error: "empty body" }, 400);
  if (ab.byteLength > INVENTORY_MAX_BYTES) {
    return c.json({ error: "file too large (>1GiB)" }, 413);
  }
  try {
    const inventory = await withRequestMapping(
      platform === "android" ? c.req.header("x-mapping-url") : undefined,
      (mapping) => computeInventory(platform, new Uint8Array(ab), null, mapping),
    );
    return c.json({ inventory });
  } catch (err) {
    console.error("inventory error:", err);
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 422);
  }
});

const port = Number(process.env.PORT ?? 8080);
serve({ fetch: app.fetch, port }, (info) => {
  console.log(`multi-parser listening on :${info.port}`);
});
