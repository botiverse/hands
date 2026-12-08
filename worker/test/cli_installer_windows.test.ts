// Runs the generated install.ps1 on a real Windows machine (the windows CI job):
// architecture detection, the user PATH in the registry, and replacing a running
// executable, in both Windows PowerShell 5.1 and PowerShell 7.
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { renderPowerShellInstaller } from "../src/routes/cli_installer";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const onWindows = process.platform === "win32";

// Invoke-WebRequest is replaced by a function, which PowerShell resolves before the
// cmdlet; everything else, including the registry, is real.
const mockWebRequest = `
function Invoke-WebRequest {
  param([switch]$UseBasicParsing, [Nullable[int]]$MaximumRedirection, [string]$Uri, [string]$OutFile)
  if ($Uri -like '*/installer/*') { return [pscustomobject]@{ Content = [IO.File]::ReadAllText($env:TEST_METADATA) } }
  if ($Uri -like '*/releases/*') { Copy-Item -LiteralPath $env:TEST_BINARY -Destination $OutFile; return }
  throw "unexpected request $Uri"
}`;

let scriptCounter = 0;
// Commands go through a .ps1 file and -File: -Command re-parses quotes differently in
// Windows PowerShell 5.1, and it keeps running (and exits 0) after a thrown error.
function powershell(shell: string, command: string, env: Record<string, string> = {}) {
  const file = join(tmpdir(), `hands-ps-win-${process.pid}-${scriptCounter++}.ps1`);
  writeFileSync(file, `$ErrorActionPreference = 'Stop'
try {
${command}
} catch {
  [Console]::Error.WriteLine("FAILED: $($_.Exception.Message)\`n$($_.ScriptStackTrace)")
  exit 1
}
exit 0
`);
  try {
    const result = spawnSync(shell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file], {
      encoding: "utf8", env: { ...childEnv(), ...env },
    });
    if (result.status !== 0) throw new Error(`${shell} exited ${result.status}: ${result.stderr}\n${result.stdout}`);
    return result.stdout.trim();
  } finally {
    rmSync(file, { force: true });
  }
}

// Children must not inherit vitest's IPC channel: a node.exe that sees NODE_CHANNEL_FD
// attaches to the worker's pipe and takes the worker down with it.
function childEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("NODE_CHANNEL_")) delete env[key];
  // The CI step runs under pwsh 7, whose module path makes Windows PowerShell 5.1 load
  // incompatible modules (no Get-FileHash); each shell must use its own default.
  for (const key of Object.keys(env)) if (key.toLowerCase() === "psmodulepath") delete env[key];
  return env;
}

const readUserPath = `$k = Get-Item -LiteralPath 'HKCU:\\Environment'
if ($k.GetValueNames() -notcontains 'Path') { Write-Output 'missing|'; return }
Write-Output ("{0}|{1}" -f $k.GetValueKind('Path'), $k.GetValue('Path', '', 'DoNotExpandEnvironmentNames'))`;

describe.runIf(onWindows).each(["powershell", "pwsh"])("install.ps1 on Windows in %s", (shell) => {
  let originalPath: string;
  let root: string;
  let destination: string;
  let fixture: string;
  let metadataPath: string;
  beforeAll(() => {
    originalPath = powershell(shell, readUserPath);
  });
  afterAll(() => {
    const [kind, value] = [originalPath.slice(0, originalPath.indexOf("|")), originalPath.slice(originalPath.indexOf("|") + 1)];
    powershell(shell, kind === "missing"
      ? "Remove-ItemProperty -LiteralPath 'HKCU:\\Environment' -Name Path -ErrorAction SilentlyContinue"
      : `Set-ItemProperty -LiteralPath 'HKCU:\\Environment' -Name Path -Type ${kind} -Value $env:TEST_VALUE`, { TEST_VALUE: value });
  });
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "hands-ps-win-"));
    destination = join(root, "install with spaces");
    fixture = join(root, "binary");
    metadataPath = join(root, "metadata");
    writeFileSync(fixture, "binary");
    writeFileSync(metadataPath, `release-1 ${hash("binary")} 6\n`);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function install(extra: Record<string, string> = {}) {
    const script = join(root, "install.ps1");
    writeFileSync(script, renderPowerShellInstaller("https://hands.example", "my-cli", "main"));
    return powershell(shell, `${mockWebRequest}
Get-Content -Raw -LiteralPath $env:TEST_SCRIPT | Invoke-Expression
Write-Output "session=$env:Path"`, {
      HANDS_INSTALL_DIR: destination, TEST_SCRIPT: script, TEST_BINARY: fixture, TEST_METADATA: metadataPath, ...extra,
    });
  }

  it("detects the architecture and adds the directory to the user PATH once", () => {
    const out = install();
    expect(out).toContain(`Installed ${join(destination, "my-cli.exe")}`);
    expect(out).toContain(`;${destination}`);
    expect(readFileSync(join(destination, "my-cli.exe"), "utf8")).toBe("binary");
    const after = powershell(shell, readUserPath);
    expect(after.startsWith("ExpandString|")).toBe(true);
    expect(after.split(";").filter((entry) => entry === destination || entry.endsWith(`|${destination}`))).toHaveLength(1);
    // Entries such as %USERPROFILE% stay unexpanded.
    if (originalPath.includes("%")) expect(after).toContain("%");
    install();
    expect(powershell(shell, readUserPath)).toBe(after);
  });

  it("replaces a running executable and later removes the renamed copy", { timeout: 30000 }, async () => {
    mkdirSync(destination);
    const target = join(destination, "my-cli.exe");
    copyFileSync(process.execPath, target);
    const child = spawn(target, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore", env: childEnv() });
    await new Promise((resolve) => setTimeout(resolve, 1000));
    try {
      install({ HANDS_NO_MODIFY_PATH: "1" });
      expect(readFileSync(target, "utf8")).toBe("binary");
    } finally {
      child.kill();
      await new Promise((resolve) => child.once("exit", resolve));
      // Give Windows a moment to release the image before the next run deletes it.
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    install({ HANDS_NO_MODIFY_PATH: "1" });
    expect(readdirSync(destination)).toEqual(["my-cli.exe"]);
  });
});
