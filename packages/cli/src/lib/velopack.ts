/**
 * Reading `vpk pack` output for `hands builds publish-velopack`.
 *
 * `vpk pack` writes, per Velopack channel, an `assets.<channel>.json` listing the files
 * it made for this version (`[{ RelativeFileName, Type }]`, Type Full|Delta|Portable|
 * Installer|Msi). The feed entry of a package (PackageId, Version, release notes) is in
 * the `.nuspec` inside the `.nupkg`, which is a zip; SHA1 is computed here. Hands
 * measures size and SHA256 itself when the upload completes.
 */

import { createHash } from "node:crypto";
import { createReadStream, existsSync, readdirSync, readFileSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { basename, join } from "node:path";
import { inflateRawSync } from "node:zlib";

export const VELOPACK_ASSET_TYPES = ["Full", "Delta", "Portable", "Installer", "Msi"] as const;
export type VelopackAssetType = (typeof VELOPACK_ASSET_TYPES)[number];

export interface VelopackPackFile {
  path: string;
  channel: string;
  type: VelopackAssetType;
}

export interface Nuspec {
  id: string;
  version: string;
  releaseNotes: string;
  releaseNotesHtml: string;
}

/** Velopack channel names as `vpk pack` writes them (it lowercases the channel). */
const CHANNEL = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

function assetType(value: unknown): VelopackAssetType | null {
  if (typeof value === "number") return VELOPACK_ASSET_TYPES[value - 1] ?? null;
  if (typeof value !== "string") return null;
  return VELOPACK_ASSET_TYPES.find((t) => t.toLowerCase() === value.toLowerCase()) ?? null;
}

/** The Velopack channels `vpk pack` left in a release directory (one `assets.<channel>.json` each). */
export function packChannels(dir: string): string[] {
  return readdirSync(dir)
    .map((name) => /^assets\.(.+)\.json$/.exec(name)?.[1])
    .filter((ch): ch is string => ch !== undefined && CHANNEL.test(ch))
    .sort();
}

/** The files one `vpk pack` made for a channel, from its `assets.<channel>.json`. */
export function readPackAssets(dir: string, channel: string): VelopackPackFile[] {
  if (!CHANNEL.test(channel)) throw new Error(`invalid Velopack channel name: ${channel}`);
  const listing = join(dir, `assets.${channel}.json`);
  if (!existsSync(listing)) {
    throw new Error(`${listing} not found: run vpk pack with --channel ${channel} and --outputDir ${dir} first`);
  }
  const raw = JSON.parse(readFileSync(listing, "utf8")) as unknown;
  if (!Array.isArray(raw)) throw new Error(`${listing} is not a list of assets`);
  const files: VelopackPackFile[] = [];
  for (const entry of raw) {
    const rec = (entry ?? {}) as Record<string, unknown>;
    const name = rec.RelativeFileName ?? rec.relativeFileName;
    const type = assetType(rec.Type ?? rec.type);
    if (typeof name !== "string" || !name || type === null) {
      throw new Error(`${listing} has an entry without a file name or a known type: ${JSON.stringify(entry)}`);
    }
    if (name.includes("/") || name.includes("\\") || name.startsWith(".")) {
      throw new Error(`${listing} names a file outside the release directory: ${name}`);
    }
    const path = join(dir, name);
    if (!existsSync(path)) throw new Error(`${listing} lists ${name}, which is not in ${dir}`);
    files.push({ path, channel, type });
  }
  const fulls = files.filter((f) => f.type === "Full");
  if (fulls.length !== 1) throw new Error(`${listing} must list exactly one Full package, found ${fulls.length}`);
  if (files.filter((f) => f.type === "Delta").length > 1) throw new Error(`${listing} lists more than one Delta package`);
  return files;
}

export async function sha1File(path: string): Promise<string> {
  const hash = createHash("sha1");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex").toUpperCase();
}

interface ZipEntry { name: string; crc32: number; method: number; compressed: number; local: number }

async function readCentralDirectory(fh: FileHandle, path: string): Promise<ZipEntry[]> {
  const { size } = await fh.stat();
  const tailLen = Math.min(size, 22 + 0xffff);
  const tail = Buffer.alloc(tailLen);
  await fh.read(tail, 0, tailLen, size - tailLen);
  let eocd = -1;
  for (let i = tailLen - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error(`${basename(path)} is not a zip archive`);
  const count = tail.readUInt16LE(eocd + 10);
  const cdSize = tail.readUInt32LE(eocd + 12);
  const cdOffset = tail.readUInt32LE(eocd + 16);
  if (cdOffset === 0xffffffff || count === 0xffff) throw new Error(`${basename(path)} is a zip64 archive, which is not supported`);
  const cd = Buffer.alloc(cdSize);
  await fh.read(cd, 0, cdSize, cdOffset);
  const entries: ZipEntry[] = [];
  let p = 0;
  for (let n = 0; n < count; n++) {
    if (cd.readUInt32LE(p) !== 0x02014b50) throw new Error(`${basename(path)} has a damaged central directory`);
    const nameLen = cd.readUInt16LE(p + 28);
    entries.push({
      name: cd.toString("utf8", p + 46, p + 46 + nameLen),
      crc32: cd.readUInt32LE(p + 16),
      method: cd.readUInt16LE(p + 10),
      compressed: cd.readUInt32LE(p + 20),
      local: cd.readUInt32LE(p + 42),
    });
    p += 46 + nameLen + cd.readUInt16LE(p + 30) + cd.readUInt16LE(p + 32);
  }
  return entries;
}

/** Names and CRC32s of a zip's entries, from its central directory. */
export async function listZipEntries(path: string): Promise<Array<{ name: string; crc32: number }>> {
  const fh = await open(path, "r");
  try {
    return (await readCentralDirectory(fh, path)).map(({ name, crc32 }) => ({ name, crc32 }));
  } finally {
    await fh.close();
  }
}

/**
 * Read one entry of a zip without extracting the rest. Supports stored and deflated
 * entries, which is what NuGet packages use; zip64 archives are refused.
 */
export async function readZipEntry(path: string, match: (name: string) => boolean): Promise<{ name: string; data: Buffer } | null> {
  const fh = await open(path, "r");
  try {
    for (const { name, method, compressed, local } of await readCentralDirectory(fh, path)) {
      if (!match(name)) continue;
      const header = Buffer.alloc(30);
      await fh.read(header, 0, 30, local);
      if (header.readUInt32LE(0) !== 0x04034b50) throw new Error(`${basename(path)}: bad local header for ${name}`);
      const start = local + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
      const body = Buffer.alloc(compressed);
      await fh.read(body, 0, compressed, start);
      if (method === 0) return { name, data: body };
      if (method === 8) return { name, data: inflateRawSync(body) };
      throw new Error(`${basename(path)}: ${name} uses unsupported compression method ${method}`);
    }
    return null;
  } finally {
    await fh.close();
  }
}

function xmlText(xml: string, tag: string): string {
  const m = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`).exec(xml);
  if (!m) return "";
  const inner = (m[1] ?? "").trim();
  const cdata = /^<!\[CDATA\[([\s\S]*)\]\]>$/.exec(inner);
  // Velopack trims the notes when it reads a package; match what it would put in a feed.
  if (cdata) return (cdata[1] ?? "").trim();
  return inner
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, "&")
    .trim();
}

/** id, version and release notes of a Velopack package, from its `.nuspec`. */
export async function readNuspec(nupkg: string): Promise<Nuspec> {
  const entry = await readZipEntry(nupkg, (name) => !name.includes("/") && name.toLowerCase().endsWith(".nuspec"));
  if (!entry) throw new Error(`${basename(nupkg)} has no .nuspec: is it a Velopack package?`);
  const xml = entry.data.toString("utf8");
  const nuspec = {
    id: xmlText(xml, "id"),
    version: xmlText(xml, "version"),
    releaseNotes: xmlText(xml, "releaseNotes"),
    releaseNotesHtml: xmlText(xml, "releaseNotesHtml"),
  };
  if (!nuspec.id || !nuspec.version) throw new Error(`${basename(nupkg)}: .nuspec has no id or version`);
  return nuspec;
}

/** Hands platform for a Velopack channel name, from Velopack's default channel names. */
export function platformOfChannel(channel: string): string {
  const c = channel.toLowerCase();
  if (c.startsWith("osx") || c.startsWith("mac")) return "darwin";
  if (c.startsWith("win")) return "win32";
  if (c.startsWith("linux")) return "linux";
  return "any";
}

export function filetypeOf(path: string): string {
  const name = basename(path).toLowerCase();
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1) : "bin";
}
