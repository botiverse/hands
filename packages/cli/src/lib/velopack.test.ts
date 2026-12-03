import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { packChannels, platformOfChannel, readNuspec, readPackAssets, readZipEntry } from "./velopack.js";
import { planVelopackPublish } from "../commands/publish_velopack.js";

/** A zip with the given entries, deflated unless `stored`. Enough of the format for these tests. */
function zip(entries: Array<{ name: string; data: string; stored?: boolean }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const raw = Buffer.from(e.data, "utf8");
    const body = e.stored ? raw : deflateRawSync(raw);
    const name = Buffer.from(e.name, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(e.stored ? 0 : 8, 8);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(e.stored ? 0 : 8, 10);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, body);
    centrals.push(central, name);
    offset += 30 + name.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

const nuspec = (id: string, version: string, notes = "") => `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://schemas.microsoft.com/packaging/2010/07/nuspec.xsd">
  <metadata>
    <id>${id}</id>
    <title>${id}</title>
    <version>${version}</version>
    <releaseNotes><![CDATA[
${notes}
]]></releaseNotes>
    <releaseNotesHtml><![CDATA[<p>${notes}</p>]]></releaseNotesHtml>
  </metadata>
</package>`;

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "hands-velopack-"));
  dirs.push(d);
  return d;
}

/** A release directory as `vpk pack` leaves it for one version and channel. */
function packDir(dir: string, channel: string, version: string, opts: { delta?: boolean; id?: string } = {}) {
  const id = opts.id ?? "Demo";
  const assets: Array<{ RelativeFileName: string; Type: string }> = [];
  const full = `${id}-${version}-${channel}-full.nupkg`;
  writeFileSync(join(dir, full), zip([
    { name: "[Content_Types].xml", data: "<Types/>" },
    { name: `${id}.nuspec`, data: nuspec(id, version, `notes for ${version} & <more>`) },
    { name: "lib/app/data.bin", data: "x".repeat(2000) },
  ]));
  assets.push({ RelativeFileName: full, Type: "Full" });
  if (opts.delta) {
    const delta = `${id}-${version}-${channel}-delta.nupkg`;
    writeFileSync(join(dir, delta), zip([{ name: `${id}.nuspec`, data: nuspec(id, version), stored: true }]));
    assets.push({ RelativeFileName: delta, Type: "Delta" });
  }
  const setup = `${id}-${channel}-Setup.pkg`;
  writeFileSync(join(dir, setup), "installer");
  assets.push({ RelativeFileName: setup, Type: "Installer" });
  writeFileSync(join(dir, `assets.${channel}.json`), JSON.stringify(assets));
}

describe("vpk pack output", () => {
  it("reads deflated and stored zip entries and the package's nuspec", async () => {
    const dir = tmp();
    packDir(dir, "osx", "1.2.3", { delta: true });
    const full = join(dir, "Demo-1.2.3-osx-full.nupkg");
    expect((await readZipEntry(full, (n) => n === "lib/app/data.bin"))?.data.toString()).toBe("x".repeat(2000));
    expect(await readZipEntry(full, (n) => n === "missing")).toBeNull();
    // Notes are trimmed, as Velopack does when it reads a package.
    expect(await readNuspec(full)).toEqual({
      id: "Demo", version: "1.2.3", releaseNotes: "notes for 1.2.3 & <more>", releaseNotesHtml: "<p>notes for 1.2.3 & <more></p>",
    });
    expect((await readNuspec(join(dir, "Demo-1.2.3-osx-delta.nupkg"))).version).toBe("1.2.3");
    await expect(readNuspec(join(dir, "Demo-osx-Setup.pkg"))).rejects.toThrow(/not a zip/);
  });

  it("plans one release across channels, with SHA1 and notes from the packages", async () => {
    const dir = tmp();
    packDir(dir, "osx", "1.2.3", { delta: true });
    packDir(dir, "win", "1.2.3");
    expect(packChannels(dir)).toEqual(["osx", "win"]);
    const plan = await planVelopackPublish(dir, []);
    expect(plan.version).toBe("1.2.3");
    expect(plan.packageId).toBe("Demo");
    expect(plan.assets.map((a) => [a.variant, a.artifact_kind, a.filetype, a.platform])).toEqual([
      ["osx/full", "velopack-package", "nupkg", "darwin"],
      ["osx/delta", "velopack-package", "nupkg", "darwin"],
      ["osx/installer", "installable", "pkg", "darwin"],
      ["win/full", "velopack-package", "nupkg", "win32"],
      ["win/installer", "installable", "pkg", "win32"],
    ]);
    const full = plan.assets[0]!;
    const bytes = readFileSync(full.path);
    expect(full.metadata_json).toEqual({
      filename: "Demo-1.2.3-osx-full.nupkg",
      velopack_channel: "osx",
      velopack_type: "Full",
      asset: {
        PackageId: "Demo", Version: "1.2.3", Type: "Full", FileName: "Demo-1.2.3-osx-full.nupkg",
        SHA1: createHash("sha1").update(bytes).digest("hex").toUpperCase(),
        NotesMarkdown: "notes for 1.2.3 & <more>", NotesHtml: "<p>notes for 1.2.3 & <more></p>",
      },
    });
    expect(plan.assets[2]!.metadata_json).toEqual({ filename: "Demo-osx-Setup.pkg", velopack_channel: "osx", velopack_type: "Installer" });
    expect((await planVelopackPublish(dir, ["win"])).assets.map((a) => a.variant)).toEqual(["win/full", "win/installer"]);
  });

  it("refuses mixed versions, mixed package ids, a missing listing or file, and paths outside the directory", async () => {
    const mixed = tmp();
    packDir(mixed, "osx", "1.2.3");
    packDir(mixed, "win", "1.2.4");
    await expect(planVelopackPublish(mixed, [])).rejects.toThrow(/one version at a time/);

    const ids = tmp();
    packDir(ids, "osx", "1.2.3");
    packDir(ids, "win", "1.2.3", { id: "Other" });
    await expect(planVelopackPublish(ids, [])).rejects.toThrow(/is package Other/);

    const empty = tmp();
    await expect(planVelopackPublish(empty, [])).rejects.toThrow(/no assets/);
    expect(() => readPackAssets(empty, "osx")).toThrow(/assets\.osx\.json not found/);

    const missing = tmp();
    writeFileSync(join(missing, "assets.osx.json"), JSON.stringify([{ RelativeFileName: "gone.nupkg", Type: "Full" }]));
    expect(() => readPackAssets(missing, "osx")).toThrow(/not in/);

    const escape = tmp();
    writeFileSync(join(escape, "assets.osx.json"), JSON.stringify([{ RelativeFileName: "../x.nupkg", Type: "Full" }]));
    expect(() => readPackAssets(escape, "osx")).toThrow(/outside the release directory/);
    expect(() => readPackAssets(escape, "../osx")).toThrow(/invalid Velopack channel/);
  });

  it("maps Velopack's default channel names to Hands platforms", () => {
    expect(["osx", "osx-arm64", "win", "win-x64", "linux", "beta"].map(platformOfChannel))
      .toEqual(["darwin", "darwin", "win32", "win32", "linux", "any"]);
  });
});
