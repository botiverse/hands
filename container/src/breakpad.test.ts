import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { breakpadSymFileName } from "./breakpad.js";

describe("breakpadSymFileName", () => {
  it("drops .pdb from Windows debug names", () => {
    assert.equal(breakpadSymFileName("electron.exe.pdb"), "electron.exe.sym");
    assert.equal(breakpadSymFileName("ffmpeg.dll.PDB"), "ffmpeg.dll.sym");
  });

  it("keeps macOS and Linux debug names", () => {
    assert.equal(breakpadSymFileName("Electron Framework"), "Electron Framework.sym");
    assert.equal(breakpadSymFileName("libffmpeg.so"), "libffmpeg.so.sym");
  });
});
