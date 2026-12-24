/**
 * Android dex metadata (`.dm`): a zip holding the compiled baseline profile of one APK
 * (`primary.prof`, `primary.profm`). Installed in the same session as that APK, Android compiles
 * the profiled code right away instead of when the phone is next idle and charging.
 *
 * Android accepts a `.dm` made for another build, or in a format this Android version does not
 * read, and silently compiles nothing. So both are checked here, before anything is uploaded.
 */
import { basename } from "node:path";
import { inflateSync } from "node:zlib";
import { listZipEntries, readZipEntry } from "./velopack.js";

/** Profile formats Hands serves, by the version in `primary.prof`, named as profgen names them. */
const PROFILE_FORMATS: Record<string, { name: string; android: string }> = {
  "015": { name: "v0_1_5_s", android: "Android 12 and newer" },
  "010": { name: "v0_1_0_p", android: "Android 9 to 11" },
};

export interface DexMetadataFile {
  path: string;
  /** profgen's name for the format, e.g. `v0_1_5_s`. */
  profileFormat: string;
}

/** The dex files a compiled profile covers, with the CRC32 each had when it was compiled. */
export function parseCompiledProfile(prof: Buffer): { profileFormat: string; dexFiles: Map<string, number> } {
  if (prof.length < 9 || prof.toString("latin1", 0, 4) !== "pro\0") throw new Error("primary.prof is not a compiled profile");
  const version = prof.toString("latin1", 4, 7);
  const format = PROFILE_FORMATS[version];
  if (!format) {
    const known = Object.values(PROFILE_FORMATS).map((f) => `${f.name} (${f.android})`).join(", ");
    throw new Error(`primary.prof has profile version ${JSON.stringify(version)}; use --profile-format ${known}`);
  }
  const dexFiles = new Map<string, number>();
  if (version === "010") {
    // u8 dex count, u32 inflated size, u32 deflated size, then every dex header in one zlib stream.
    const count = prof.readUInt8(8);
    const body = inflateSync(prof.subarray(17, 17 + prof.readUInt32LE(13)));
    for (let i = 0, p = 0; i < count; i++) {
      const keyLength = body.readUInt16LE(p);
      dexFiles.set(body.toString("utf8", p + 16, p + 16 + keyLength), body.readUInt32LE(p + 8));
      p += 16 + keyLength;
    }
  } else {
    // u32 section count, then {u32 type, offset, size, inflated size (0 = stored)}; type 0 lists the dex files.
    const sections = prof.readUInt32LE(8);
    for (let s = 0; s < sections; s++) {
      const at = 12 + s * 16;
      if (prof.readUInt32LE(at) !== 0) continue;
      const offset = prof.readUInt32LE(at + 4);
      const stored = prof.subarray(offset, offset + prof.readUInt32LE(at + 8));
      const body = prof.readUInt32LE(at + 12) === 0 ? stored : inflateSync(stored);
      const count = body.readUInt16LE(0);
      for (let i = 0, p = 2; i < count; i++) {
        const keyLength = body.readUInt16LE(p + 12);
        dexFiles.set(body.toString("utf8", p + 14, p + 14 + keyLength), body.readUInt32LE(p));
        p += 14 + keyLength;
      }
    }
  }
  if (dexFiles.size === 0) throw new Error("primary.prof covers no dex file");
  return { profileFormat: format.name, dexFiles };
}

/** Checks every `--dex-metadata` file against the APK it is published with. */
export async function preflightDexMetadata(apkPath: string, paths: string[] = []): Promise<DexMetadataFile[]> {
  if (paths.length === 0) return [];
  const apkDexFiles = new Map(
    (await listZipEntries(apkPath)).filter((e) => /^classes\d*\.dex$/.test(e.name)).map((e) => [e.name, e.crc32]),
  );
  const files: DexMetadataFile[] = [];
  for (const path of paths) {
    let profile;
    try {
      const entry = await readZipEntry(path, (name) => name === "primary.prof");
      if (!entry) throw new Error("it has no primary.prof");
      profile = parseCompiledProfile(entry.data);
    } catch (error) {
      throw new Error(`--dex-metadata ${path} cannot be used: ${error instanceof Error ? error.message : String(error)}`);
    }
    for (const [name, crc] of profile.dexFiles) {
      if (apkDexFiles.get(name) !== crc) {
        throw new Error(
          `--dex-metadata ${path} was not made from ${basename(apkPath)}: ${name} differs. ` +
            "Android would install it but compile nothing; run profgen extractProfile on this exact APK.",
        );
      }
    }
    if (files.some((f) => f.profileFormat === profile.profileFormat)) {
      throw new Error(`--dex-metadata: two files are in the ${profile.profileFormat} format; pass one per format`);
    }
    files.push({ path, profileFormat: profile.profileFormat });
  }
  return files;
}
