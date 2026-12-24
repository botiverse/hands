import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerBuildCommands } from "../commands/builds.js";
import { parseCompiledProfile, preflightDexMetadata } from "./dex_metadata.js";

type Dex = Array<[name: string, crc: number]>;

/** A stored-only zip whose entries claim the given CRC32s; nothing here verifies them. */
function zip(entries: Array<{ name: string; data: Buffer; crc?: number }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const { name, data, crc = 0 } of entries) {
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, Buffer.from(name), data);
    centrals.push(central, Buffer.from(name));
    offset += 30 + name.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

function profileS(dex: Dex, compress = false): Buffer {
  const count = Buffer.alloc(2);
  count.writeUInt16LE(dex.length);
  const raw = Buffer.concat([count, ...dex.map(([name, crc]) => {
    const h = Buffer.alloc(14);
    h.writeUInt32LE(crc, 0);
    h.writeUInt16LE(name.length, 12);
    return Buffer.concat([h, Buffer.from(name)]);
  })]);
  const body = compress ? deflateSync(raw) : raw;
  const head = Buffer.alloc(12 + 32);
  head.write("pro\0" + "015\0", 0, "latin1");
  head.writeUInt32LE(2, 8);
  head.writeUInt32LE(2, 12); // another section first
  head.writeUInt32LE(0, 28);
  head.writeUInt32LE(head.length, 32);
  head.writeUInt32LE(body.length, 36);
  head.writeUInt32LE(compress ? raw.length : 0, 40);
  return Buffer.concat([head, body]);
}

function profileP(dex: Dex): Buffer {
  const raw = Buffer.concat(dex.map(([name, crc]) => {
    const h = Buffer.alloc(16);
    h.writeUInt16LE(name.length, 0);
    h.writeUInt32LE(crc, 8);
    return Buffer.concat([h, Buffer.from(name)]);
  }));
  const body = deflateSync(raw);
  const head = Buffer.alloc(17);
  head.write("pro\0" + "010\0", 0, "latin1");
  head.writeUInt8(dex.length, 8);
  head.writeUInt32LE(raw.length, 9);
  head.writeUInt32LE(body.length, 13);
  return Buffer.concat([head, body]);
}

const DEX: Dex = [["classes.dex", 0xdd53d66a], ["classes2.dex", 0x9542bbb3]];

describe("dex metadata preflight", () => {
  let dir = "";
  let apk = "";
  const write = (name: string, data: Buffer) => { const p = join(dir, name); writeFileSync(p, data); return p; };
  const dm = (name: string, prof: Buffer) => write(name, zip([{ name: "primary.prof", data: prof }, { name: "primary.profm", data: Buffer.from("m") }]));
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "dm-"));
    apk = write("app.apk", zip([...DEX.map(([name, crc]) => ({ name, crc, data: Buffer.from("dex") })), { name: "res/a", data: Buffer.from("a") }]));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("reads both formats", () => {
    for (const prof of [profileS(DEX), profileS(DEX, true)]) {
      expect(parseCompiledProfile(prof)).toEqual({ profileFormat: "v0_1_5_s", dexFiles: new Map(DEX) });
    }
    expect(parseCompiledProfile(profileP(DEX))).toEqual({ profileFormat: "v0_1_0_p", dexFiles: new Map(DEX) });
  });

  it("accepts one file per format made from the APK", async () => {
    const s = dm("s.dm", profileS(DEX));
    const p = dm("p.dm", profileP(DEX));
    expect(await preflightDexMetadata(apk, [s, p])).toEqual([{ path: s, profileFormat: "v0_1_5_s" }, { path: p, profileFormat: "v0_1_0_p" }]);
    await expect(preflightDexMetadata(apk, [s, dm("s2.dm", profileS(DEX))])).rejects.toThrow("one per format");
  });

  it("refuses a profile made from another APK", async () => {
    for (const make of [profileS, profileP]) {
      await expect(preflightDexMetadata(apk, [dm("x.dm", make([DEX[0]!, ["classes2.dex", 1]]))])).rejects.toThrow("classes2.dex differs");
      await expect(preflightDexMetadata(apk, [dm("x.dm", make([...DEX, ["classes3.dex", 1]]))])).rejects.toThrow("classes3.dex differs");
    }
  });

  it("refuses files Android could not use", async () => {
    await expect(preflightDexMetadata(apk, [write("x.dm", Buffer.from("not a zip"))])).rejects.toThrow("cannot be used");
    await expect(preflightDexMetadata(apk, [write("x.dm", zip([{ name: "other", data: Buffer.from("x") }]))])).rejects.toThrow("no primary.prof");
    const old = profileS(DEX);
    old.write("001", 4, "latin1");
    await expect(preflightDexMetadata(apk, [dm("x.dm", old)])).rejects.toThrow("--profile-format");
  });

  it("publish-android registers each file under its format and the APK's hash", async () => {
    const assets: any[] = [];
    const server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => { raw += c; });
      req.on("end", () => {
        const route = `${req.method} ${(req.url ?? "").split("?")[0]}`;
        const body = route === "POST /api/apps/app-1/builds/build-1/assets" ? JSON.parse(raw) : null;
        if (body) assets.push(body);
        const answers: Record<string, unknown> = {
          "GET /api/apps": { apps: [{ id: "app-1", slug: "android-app" }] },
          "GET /api/apps/app-1/channels": { channels: [{ id: "channel-1", slug: "main" }] },
          "GET /api/apps/app-1/releases": { releases: [] },
          "POST /api/apps/app-1/builds": { id: "build-1" },
          "POST /api/apps/app-1/upload": { file_hash: "a".repeat(64), r2_key: "k", size_bytes: 3, original_filename: "f" },
          "POST /api/apps/app-1/builds/build-1/assets": { id: "asset-1" },
          "POST /api/apps/app-1/releases": { id: "rel-1" },
        };
        res.statusCode = answers[route] ? 200 : 404;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(answers[route] ?? { error: "nf" }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const old = { api: process.env.HANDS_API, token: process.env.HANDS_BEARER_TOKEN };
    process.env.HANDS_API = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    process.env.HANDS_BEARER_TOKEN = "t";
    try {
      const program = new Command().option("--json", "j", false);
      registerBuildCommands(program);
      await program.parseAsync(["node", "hands", "builds", "publish-android", "android-app", "--apk", apk, "--arch", "universal",
        "--dex-metadata", dm("s.dm", profileS(DEX)), "--dex-metadata", dm("p.dm", profileP(DEX)),
        "--version-name", "1.0.0", "--version-code", "1", "--draft"]);
    } finally {
      if (old.api === undefined) delete process.env.HANDS_API; else process.env.HANDS_API = old.api;
      if (old.token === undefined) delete process.env.HANDS_BEARER_TOKEN; else process.env.HANDS_BEARER_TOKEN = old.token;
      server.close();
    }
    expect(assets.slice(1).map((a) => [a.artifact_kind, a.platform, a.arch, a.variant, a.filetype, a.metadata_json.apk_sha256])).toEqual([
      ["dex-metadata", "android", null, "v0_1_5_s", "dm", "a".repeat(64)],
      ["dex-metadata", "android", null, "v0_1_0_p", "dm", "a".repeat(64)],
    ]);
  });
});
