/** Public bootstrap for published, self-contained CLI binaries. */
import type { Context } from "hono";
import { businessOrigin } from "../lib/origin";
import { resolvePublicChannelSlug } from "../lib/public_channel";
import { loadActiveReleaseCandidates, usesHostedAssets } from "../lib/release_resolver";

const safeName = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u;
const safeRelease = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/u;
const targets = new Set(["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64", "win32-x64", "win32-arm64"]);
const noStore = { "cache-control": "no-store", "x-content-type-options": "nosniff" };

function validNames(slug: string, channel: string): boolean {
  return safeName.test(slug) && safeName.test(channel) && channel !== "releases";
}

// Shell single-quote escaping is kept even for validated inputs so that changes to
// origin/name validation cannot silently become shell-code injection.
function shellQuote(value: string): string {
  return `'${value.replace(/'/gu, `'\\''`)}'`;
}

// PowerShell treats the typographic single quotes as quote characters too.
function powershellQuote(value: string): string {
  return `'${value.replace(/['\u2018\u2019\u201a\u201b]/gu, (quote) => quote + quote)}'`;
}

export function renderCliInstaller(origin: string, slug: string, channel: string): string {
  const metadataBase = `${origin}/public/v2/apps/${encodeURIComponent(slug)}/installer/${encodeURIComponent(channel)}`;
  const releaseBase = `${origin}/dl/${encodeURIComponent(slug)}/releases`;
  return `#!/bin/sh
# Hands CLI installer. Only public, fully rolled-out CLI releases are eligible.
set -eu
fail() { printf '%s\\n' "hands installer: $*" >&2; exit 1; }
command -v curl >/dev/null 2>&1 || fail 'curl is required'
case "$(uname -s)" in
  Linux) platform=linux ;;
  Darwin) platform=darwin ;;
  *) fail 'only Linux and macOS are supported' ;;
esac
case "$(uname -m)" in
  x86_64|amd64) arch=x64 ;;
  aarch64|arm64) arch=arm64 ;;
  *) fail 'unsupported CPU architecture' ;;
esac
target="$platform-$arch"
metadata_base=${shellQuote(metadataBase)}
release_base=${shellQuote(releaseBase)}
metadata=$(curl --proto '=https' --proto-redir '=https' -fsSL "$metadata_base/$target") || fail 'could not resolve a public release for this target'
# The endpoint returns exactly three space-delimited fields, all validated again
# before they are used. Disable globbing before intentionally splitting fields.
set -f
set -- $metadata
[ "$#" -eq 3 ] || fail 'invalid release metadata'
release=$1
expected_hash=$2
expected_size=$3
case "$release" in ''|*[!a-zA-Z0-9_-]*) fail 'invalid release id' ;; esac
case "$expected_hash" in ''|*[!a-f0-9]*) fail 'invalid SHA-256' ;; esac
[ "\${#expected_hash}" -eq 64 ] || fail 'invalid SHA-256'
case "$expected_size" in ''|0|0*|*[!0-9]*) fail 'invalid byte size' ;; esac
if command -v sha256sum >/dev/null 2>&1; then
  hash_tool=sha256sum
elif command -v shasum >/dev/null 2>&1; then
  hash_tool=shasum
else
  fail 'sha256sum or shasum is required'
fi
install_dir=\${HANDS_INSTALL_DIR:-"$HOME/.local/bin"}
install_name=\${HANDS_INSTALL_NAME:-${shellQuote(slug)}}
case "$install_dir" in /*) ;; *) fail 'HANDS_INSTALL_DIR must be an absolute path' ;; esac
case "$install_name" in ''|.|..|*[!a-zA-Z0-9._-]*) fail 'invalid HANDS_INSTALL_NAME' ;; esac
mkdir -p "$install_dir" || fail 'could not create the install directory'
destination="$install_dir/$install_name"
[ ! -d "$destination" ] || fail 'destination is a directory'
umask 077
tmp=$(mktemp "$install_dir/.hands-install.XXXXXXXX") || fail 'could not create a temporary file'
trap 'rm -f "$tmp"' EXIT
trap 'exit 1' HUP INT TERM
curl --proto '=https' --proto-redir '=https' -fsSL -o "$tmp" "$release_base/$release/$target" || fail 'binary download failed'
actual_size=$(wc -c < "$tmp" | tr -d '[:space:]')
[ "$actual_size" = "$expected_size" ] || fail 'binary size does not match the release'
if [ "$hash_tool" = sha256sum ]; then
  hash_line=$(sha256sum "$tmp") || fail 'could not hash the binary'
else
  hash_line=$(shasum -a 256 "$tmp") || fail 'could not hash the binary'
fi
actual_hash=\${hash_line%% *}
[ "$actual_hash" = "$expected_hash" ] || fail 'binary SHA-256 does not match the release'
chmod 755 "$tmp" || fail 'could not make the binary executable'
mv -f "$tmp" "$destination" || fail 'could not install the binary'
trap - EXIT HUP INT TERM
printf 'Installed %s\\n' "$destination"
`;
}

/**
 * Windows counterpart of the shell installer. It works both downloaded and run
 * with -File and piped into Invoke-Expression, so it runs inside a script block,
 * reports failures with throw (never exit, which would close the caller's
 * shell) and leaves no variables behind in the caller's session.
 */
export function renderPowerShellInstaller(origin: string, slug: string, channel: string): string {
  const metadataBase = `${origin}/public/v2/apps/${encodeURIComponent(slug)}/installer/${encodeURIComponent(channel)}`;
  const releaseBase = `${origin}/dl/${encodeURIComponent(slug)}/releases`;
  return `# Hands CLI installer for Windows. Only public, fully rolled-out CLI releases are eligible.
# Usage: irm ${origin}/dl/${encodeURIComponent(slug)}/${encodeURIComponent(channel)}/install.ps1 | iex
& {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  function Fail([string]$message) { throw "hands installer: $message" }
  function Test-FullPath([string]$path) {
    if ([System.IO.Path].GetMethod('IsPathFullyQualified', [type[]]@([string]))) {
      return [System.IO.Path]::IsPathFullyQualified($path)
    }
    return $path -match '^([A-Za-z]:[\\\\/]|\\\\\\\\[^\\\\/])'
  }
  $metadataBase = ${powershellQuote(metadataBase)}
  $releaseBase = ${powershellQuote(releaseBase)}
  $appName = ${powershellQuote(slug)}
  if ($env:OS -ne 'Windows_NT') { Fail 'only Windows is supported; use install.sh on Linux and macOS' }
  if ($env:HANDS_INSTALL_ARCH) {
    $arch = $env:HANDS_INSTALL_ARCH
  } else {
    $arch = $env:PROCESSOR_ARCHITEW6432
    if (-not $arch) { $arch = $env:PROCESSOR_ARCHITECTURE }
    try {
      if ([System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString() -eq 'Arm64') { $arch = 'ARM64' }
    } catch {}
  }
  switch -Regex ($arch) {
    '^(AMD64|x64)$' { $arch = 'x64'; break }
    '^(ARM64|arm64)$' { $arch = 'arm64'; break }
    default { Fail 'unsupported CPU architecture' }
  }
  $target = "win32-$arch"
  # Windows PowerShell 5.1 may not offer TLS 1.2 by default.
  try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  } catch {}

  $installDir = $env:HANDS_INSTALL_DIR
  if (-not $installDir) {
    if (-not $env:LOCALAPPDATA) { Fail 'LOCALAPPDATA is not set; set HANDS_INSTALL_DIR' }
    $installDir = Join-Path (Join-Path $env:LOCALAPPDATA 'Programs') $appName
  }
  if (-not (Test-FullPath $installDir)) { Fail 'HANDS_INSTALL_DIR must be an absolute path' }
  if ($installDir.Contains(';')) { Fail 'HANDS_INSTALL_DIR must not contain ;' }
  $installName = $env:HANDS_INSTALL_NAME
  if (-not $installName) { $installName = $appName }
  if ($installName -notmatch '^[A-Za-z0-9._-]+$' -or $installName -eq '.' -or $installName -eq '..') { Fail 'invalid HANDS_INSTALL_NAME' }
  if ($installName -notmatch '\\.exe$') { $installName = "$installName.exe" }

  # Metadata comes straight from Hands over HTTPS, with no redirect accepted.
  try {
    $response = Invoke-WebRequest -UseBasicParsing -MaximumRedirection 0 -Uri "$metadataBase/$target"
  } catch {
    Fail "could not resolve a public release for $target"
  }
  $metadata = $response.Content
  if ($metadata -is [byte[]]) { $metadata = [System.Text.Encoding]::UTF8.GetString($metadata) }
  if ([string]$metadata -notmatch '^([A-Za-z0-9][A-Za-z0-9_-]{0,127}) ([a-f0-9]{64}) ([1-9][0-9]{0,15})\\r?\\n?$') { Fail 'invalid release metadata' }
  $release = $Matches[1]
  $expectedHash = $Matches[2]
  $expectedSize = [long]$Matches[3]

  try { $null = New-Item -ItemType Directory -Force -Path $installDir } catch { Fail 'could not create the install directory' }
  $destination = Join-Path $installDir $installName
  if (Test-Path -LiteralPath $destination -PathType Container) { Fail 'destination is a directory' }
  $tmp = Join-Path $installDir (".hands-install-" + [guid]::NewGuid().ToString('N') + '.tmp')
  try {
    try {
      Invoke-WebRequest -UseBasicParsing -Uri "$releaseBase/$release/$target" -OutFile $tmp
    } catch {
      Fail 'binary download failed'
    }
    if ((Get-Item -Force -LiteralPath $tmp).Length -ne $expectedSize) { Fail 'binary size does not match the release' }
    if ((Get-FileHash -LiteralPath $tmp -Algorithm SHA256).Hash.ToLowerInvariant() -ne $expectedHash) {
      Fail 'binary SHA-256 does not match the release'
    }
    # A running executable cannot be overwritten on Windows, but it can be renamed.
    $previous = $null
    if (Test-Path -LiteralPath $destination) {
      $previous = "$destination." + [guid]::NewGuid().ToString('N') + '.old'
      try { Move-Item -LiteralPath $destination -Destination $previous } catch { Fail 'could not replace the existing binary' }
    }
    try {
      Move-Item -LiteralPath $tmp -Destination $destination
    } catch {
      if ($previous) { Move-Item -LiteralPath $previous -Destination $destination -ErrorAction SilentlyContinue }
      Fail 'could not install the binary'
    }
    if ($previous) { Remove-Item -LiteralPath $previous -Force -ErrorAction SilentlyContinue }
    Get-ChildItem -Force -LiteralPath $installDir -Filter "$installName.*.old" -ErrorAction SilentlyContinue |
      Remove-Item -Force -ErrorAction SilentlyContinue
  } finally {
    if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
  }
  Write-Host "Installed $destination"

  if ($env:HANDS_NO_MODIFY_PATH -eq '1') { return }
  $normalized = $installDir.TrimEnd('\\', '/')
  # Read and write the raw registry value so entries such as %USERPROFILE% stay unexpanded.
  $key = Get-Item -LiteralPath 'HKCU:\\Environment'
  $userPath = [string]$key.GetValue('Path', '', 'DoNotExpandEnvironmentNames')
  $entries = @($userPath -split ';' | Where-Object { $_ })
  $present = @($entries | Where-Object { [Environment]::ExpandEnvironmentVariables($_).TrimEnd('\\', '/') -ieq $normalized }).Count -gt 0
  if (-not $present) {
    Set-ItemProperty -LiteralPath 'HKCU:\\Environment' -Name 'Path' -Type ExpandString -Value (($entries + $installDir) -join ';')
    # Setting a user variable through .NET broadcasts the change to Explorer and new terminals.
    [Environment]::SetEnvironmentVariable('HANDS_INSTALLER_PATH_REFRESH', '1', 'User')
    [Environment]::SetEnvironmentVariable('HANDS_INSTALLER_PATH_REFRESH', $null, 'User')
    Write-Host "Added $installDir to your user PATH. Open a new terminal to use it."
  }
  $sessionEntries = @($env:Path -split ';' | Where-Object { $_ })
  if (-not (@($sessionEntries | Where-Object { $_.TrimEnd('\\', '/') -ieq $normalized }).Count -gt 0)) {
    $env:Path = (($sessionEntries + $installDir) -join ';')
  }
}
`;
}

function installerOrigin(env: Env): string | null {
  try {
    const origin = businessOrigin(env);
    return new URL(origin).protocol === "https:" ? origin : null;
  } catch {
    return null;
  }
}

export async function handlePowerShellInstaller(c: Context<{ Bindings: Env }>): Promise<Response> {
  const slug = c.req.param("slug") ?? "";
  const channel = c.req.param("channel") ?? "";
  if (!validNames(slug, channel)) return c.text("invalid installer parameters", 400, noStore);
  const origin = installerOrigin(c.env);
  if (!origin) return c.text("installer unavailable", 503, noStore);
  return c.text(renderPowerShellInstaller(origin, slug, channel), 200, {
    ...noStore,
    "content-type": "text/plain; charset=utf-8",
  });
}

export async function handleCliInstaller(c: Context<{ Bindings: Env }>): Promise<Response> {
  const slug = c.req.param("slug") ?? "";
  const channel = c.req.param("channel") ?? "";
  if (!validNames(slug, channel)) return c.text("invalid installer parameters", 400, noStore);
  const origin = installerOrigin(c.env);
  if (!origin) return c.text("installer unavailable", 503, noStore);
  return c.text(renderCliInstaller(origin, slug, channel), 200, {
    ...noStore,
    "content-type": "text/x-shellscript; charset=utf-8",
  });
}

type PlacementRow = { artifact_mode: string | null; has_hosted_assets: number };
type AssetRow = { file_hash: string; size_bytes: number; filetype: string; artifact_kind: string };

/** Resolve a target once, then make the bootstrap fetch this immutable release. */
export async function handleCliInstallerMetadata(c: Context<{ Bindings: Env }>): Promise<Response> {
  const slug = c.req.param("slug") ?? "";
  const requestedChannel = c.req.param("channel") ?? "";
  const target = c.req.param("target") ?? "";
  if (!validNames(slug, requestedChannel) || !targets.has(target)) {
    return c.text("invalid installer parameters", 400, noStore);
  }
  const app = await c.env.DB.prepare("SELECT id FROM apps WHERE slug = ?1")
    .bind(slug).first<{ id: string }>();
  if (!app) return c.text("no compatible public release", 404, noStore);
  const channel = await resolvePublicChannelSlug(c.env.DB, app.id, requestedChannel);
  const channelRow = await c.env.DB.prepare("SELECT id FROM channels WHERE app_id = ?1 AND slug = ?2")
    .bind(app.id, channel).first<{ id: string }>();
  if (!channelRow) return c.text("no compatible public release", 404, noStore);
  const [release] = await loadActiveReleaseCandidates(c.env.DB, {
    appId: app.id, channelId: channelRow.id, productType: "cli-binary", fullPublicAt: Date.now(), mostRecentOnly: true,
  });
  if (!release || !safeRelease.test(release.id)) return c.text("no compatible public release", 404, noStore);
  const placement = await c.env.DB.prepare(
    `SELECT b.artifact_mode,
            EXISTS (SELECT 1 FROM build_assets ba WHERE ba.build_id = b.id AND ba.artifact_kind = 'installable') AS has_hosted_assets
       FROM builds b WHERE b.id = ?1 AND b.status = 'succeeded'`,
  ).bind(release.build_id).first<PlacementRow>();
  if (!placement) return c.text("no compatible public release", 404, noStore);

  let identity: { hash: string; size: number } | null = null;
  if (usesHostedAssets(placement.artifact_mode, placement.has_hosted_assets === 1)) {
    // Match the release download handler's exact primary-row ordering. Reject
    // another kind of asset instead of hashing a different row than it serves.
    const asset = await c.env.DB.prepare(
      `SELECT file_hash, size_bytes, filetype, artifact_kind FROM build_assets
        WHERE build_id = ?1 AND variant IS NULL
          AND (platform || '-' || COALESCE(arch, '')) = ?2
        ORDER BY created_at ASC LIMIT 1`,
    ).bind(release.build_id, target).first<AssetRow>();
    if (asset && asset.filetype === "binary" && asset.artifact_kind === "installable") {
      identity = { hash: asset.file_hash, size: asset.size_bytes };
    }
  } else {
    const asset = await c.env.DB.prepare(
      "SELECT raw_sha256, raw_size_bytes FROM external_build_targets WHERE build_id = ?1 AND target = ?2",
    ).bind(release.build_id, target).first<{ raw_sha256: string; raw_size_bytes: number }>();
    if (asset) identity = { hash: asset.raw_sha256, size: asset.raw_size_bytes };
  }
  if (!identity) return c.text("no compatible public release", 404, noStore);
  if (!/^[a-f0-9]{64}$/u.test(identity.hash) || !Number.isSafeInteger(identity.size) || identity.size <= 0) {
    return c.text("invalid artifact identity", 409, noStore);
  }
  return c.text(`${release.id} ${identity.hash} ${identity.size}\n`, 200, noStore);
}
