/**
 * Minimal Mach-O reader: finds the link-time __TEXT vmaddr of a dSYM's DWARF
 * binary so a frame's image-relative offset can be turned into the static
 * address llvm-symbolizer expects. The main executable links __TEXT at
 * 0x100000000, but frameworks/dylibs link it at 0, so one constant is wrong for
 * every framework frame.
 */
import { open } from "node:fs/promises";

const MH_MAGIC_64 = 0xfeedfacf;
const MH_MAGIC = 0xfeedface;
const FAT_MAGIC = 0xcafebabe;
const FAT_MAGIC_64 = 0xcafebabf;
const LC_SEGMENT = 0x1;
const LC_SEGMENT_64 = 0x19;
const CPU_TYPE_ARM64 = 0x0100000c;
const HEADER_READ = 64 * 1024;

export interface TextSegment {
  vmaddr: bigint;
  /** True when the file is a universal binary (llvm-symbolizer then needs an arch). */
  fat: boolean;
}

/** Parse __TEXT vmaddr from the start of a thin Mach-O (little-endian) buffer. */
export function textVmaddrFromThin(buf: Buffer): bigint | undefined {
  if (buf.length < 28) return undefined;
  const magic = buf.readUInt32LE(0);
  const is64 = magic === MH_MAGIC_64;
  if (!is64 && magic !== MH_MAGIC) return undefined;
  const ncmds = buf.readUInt32LE(16);
  let off = is64 ? 32 : 28;
  for (let i = 0; i < ncmds && off + 8 <= buf.length; i++) {
    const cmd = buf.readUInt32LE(off);
    const size = buf.readUInt32LE(off + 4);
    if (size < 8) return undefined;
    if ((cmd === LC_SEGMENT_64 || cmd === LC_SEGMENT) && off + 32 <= buf.length) {
      const name = buf.subarray(off + 8, off + 24).toString("latin1").replace(/\0.*$/s, "");
      if (name === "__TEXT") {
        return cmd === LC_SEGMENT_64 ? buf.readBigUInt64LE(off + 24) : BigInt(buf.readUInt32LE(off + 24));
      }
    }
    off += size;
  }
  return undefined;
}

/** Offset of the arm64 slice in a universal (fat) header buffer, else undefined. */
export function arm64SliceOffset(buf: Buffer): number | undefined {
  if (buf.length < 8) return undefined;
  const magic = buf.readUInt32BE(0);
  if (magic !== FAT_MAGIC && magic !== FAT_MAGIC_64) return undefined;
  const n = buf.readUInt32BE(4);
  const entry = magic === FAT_MAGIC_64 ? 32 : 20;
  for (let i = 0; i < n; i++) {
    const at = 8 + i * entry;
    if (at + entry > buf.length) return undefined;
    if (buf.readUInt32BE(at) !== CPU_TYPE_ARM64) continue;
    return magic === FAT_MAGIC_64 ? Number(buf.readBigUInt64BE(at + 8)) : buf.readUInt32BE(at + 8);
  }
  return undefined;
}

async function readAt(path: string, position: number, length: number): Promise<Buffer> {
  const fh = await open(path, "r");
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await fh.read(buf, 0, length, position);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

/** __TEXT vmaddr of a Mach-O file (arm64 slice of a universal binary), or undefined. */
export async function readTextSegment(path: string): Promise<TextSegment | undefined> {
  const head = await readAt(path, 0, HEADER_READ);
  const slice = arm64SliceOffset(head);
  if (slice !== undefined) {
    const vmaddr = textVmaddrFromThin(await readAt(path, slice, HEADER_READ));
    return vmaddr === undefined ? undefined : { vmaddr, fat: true };
  }
  const vmaddr = textVmaddrFromThin(head);
  return vmaddr === undefined ? undefined : { vmaddr, fat: false };
}
