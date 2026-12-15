import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { arm64SliceOffset, readTextSegment, textVmaddrFromThin } from "./macho.js";

/** Thin 64-bit Mach-O with __PAGEZERO (optional) then __TEXT at `vmaddr`. */
function thin64(vmaddr: bigint, withPageZero: boolean): Buffer {
  const seg = (name: string, addr: bigint) => {
    const b = Buffer.alloc(72);
    b.writeUInt32LE(0x19, 0);
    b.writeUInt32LE(72, 4);
    b.write(name, 8, "latin1");
    b.writeBigUInt64LE(addr, 24);
    return b;
  };
  const cmds = withPageZero ? [seg("__PAGEZERO", 0n), seg("__TEXT", vmaddr)] : [seg("__TEXT", vmaddr)];
  const header = Buffer.alloc(32);
  header.writeUInt32LE(0xfeedfacf, 0);
  header.writeUInt32LE(0x0100000c, 4);
  header.writeUInt32LE(cmds.length, 16);
  header.writeUInt32LE(cmds.length * 72, 20);
  return Buffer.concat([header, ...cmds]);
}

function fat(slices: Array<{ cpu: number; body: Buffer }>): Buffer {
  const head = Buffer.alloc(4096);
  head.writeUInt32BE(0xcafebabe, 0);
  head.writeUInt32BE(slices.length, 4);
  const bodies: Buffer[] = [];
  let off = 4096;
  slices.forEach((s, i) => {
    const at = 8 + i * 20;
    head.writeUInt32BE(s.cpu, at);
    head.writeUInt32BE(off, at + 8);
    head.writeUInt32BE(s.body.length, at + 12);
    const padded = Buffer.alloc(4096);
    s.body.copy(padded);
    bodies.push(padded);
    off += 4096;
  });
  return Buffer.concat([head, ...bodies]);
}

test("main executable __TEXT sits after __PAGEZERO at 0x100000000", () => {
  assert.equal(textVmaddrFromThin(thin64(0x100000000n, true)), 0x100000000n);
});

test("framework __TEXT is linked at 0", () => {
  assert.equal(textVmaddrFromThin(thin64(0n, false)), 0n);
});

test("non-Mach-O input yields undefined", () => {
  assert.equal(textVmaddrFromThin(Buffer.from("PK\x03\x04not a mach-o file at all....")), undefined);
  assert.equal(arm64SliceOffset(thin64(0n, false)), undefined);
});

test("reads the arm64 slice of a universal binary", async () => {
  const dir = await mkdtemp(join(tmpdir(), "macho-"));
  try {
    const p = join(dir, "Hands");
    await writeFile(
      p,
      fat([
        { cpu: 0x01000007, body: thin64(0x100000000n, true) },
        { cpu: 0x0100000c, body: thin64(0x4000n, false) },
      ]),
    );
    assert.deepEqual(await readTextSegment(p), { vmaddr: 0x4000n, fat: true });
    const thinPath = join(dir, "iosApp");
    await writeFile(thinPath, thin64(0x100000000n, true));
    assert.deepEqual(await readTextSegment(thinPath), { vmaddr: 0x100000000n, fat: false });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
