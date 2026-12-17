# Delta (differential) update download — design

Task #246. Today the Hands Android SDK downloads the **full APK** on every
update (`UpdateChecker` → signed R2 URL → `DownloadManager` → installer).
This wastes bandwidth: most releases change a small fraction of the APK, yet
users re-download all of it (a 1.3.0 APK is tens of MB). Delta download ships
only the difference between the installed version and the new one.

Scope boundary with **#245** (Raft Android Steward): #245 owns the
client-build wins. Per AD2's measurements on 1.3.0 (correcting an earlier
estimate): ABI filtering (PR #542) trims ~16% (26.8→22.8 MB) and is
independent — land it first. Note two things it does *not* buy us: 1.3.0's
APK no longer carries `libnetworkkmmcurl.so`, and native libs are already
compressed via `useLegacyPackaging=true` — so the x86/x86_64 redundancy is
sub-MB (not the ~8 MB first guessed), and turning `useLegacyPackaging` off
would *increase* download size, not shrink it. The main update-experience
lever is therefore this **delta capability** (server produces patches, SDK
applies them) — the larger, cross-cutting win.

## Recommended tool: Google archive-patcher

Do **not** use raw bsdiff on the whole APK. An APK is a ZIP of DEFLATE-
compressed entries; a one-byte source change perturbs the whole compressed
stream, so whole-file bsdiff produces large, unstable patches. Google's
[archive-patcher](https://github.com/google/archive-patcher) — the engine
behind Play Store's delta updates — is **file-by-file**: it decompresses
matching entries, diffs the uncompressed bytes (bsdiff internally), and
records how to recompress deterministically. Benefits for us:

- **Pure Java, no NDK** on the client (just a library dependency) — nothing to
  cross-compile per ABI.
- APK/ZIP-aware, so deltas track the *actual* change, not compression noise.
- Same generator runs in CI (JVM) to produce patches.

## Architecture

### 1. Patch generation (CI, at publish time)
When a new version is published, generate patches **from the last N published
versions** to the new one, per arch (matching how we already split assets by
`arch`). N bounds the cost: a full patch matrix is O(N²) storage; cap N at 3–5
(covers the vast majority of active installs; anyone older falls back to full).

- New CLI step (or `publish-android` extension): for each `(prev_apk,
  new_apk)` pair the generator emits `patch-<from_vc>-to-<to_vc>-<arch>.patch.gz`.
- Upload as build assets with `artifact_kind = 'delta-patch'` and
  `metadata_json = {from_version_code, to_version_code, algorithm:
  "archive-patcher-v1+gzip"}`; store `file_hash` (patch sha256) and the **target
  APK sha256** so the client can verify the reconstructed file.
- Server-side generation (`worker/src/routes/delta.ts`) stores two variants per
  `(from_version_code, arch)`: `archive-patcher-v1+gzip` (filetype `patch`) and
  `archive-patcher-v1+xz` (filetype `patch.xz`, `xz -9e` with a 16 MiB LZMA2
  dictionary so phones decode in ~17 MiB). Each variant is replaced on its own.
  `/updates/check` offers the smallest variant whose algorithm the client lists
  in `X-Hands-Delta-Algorithms`; no header means gzip only (SDKs before 0.15.0).

### 2. Server (`/updates/check`)
Response is unchanged for clients with no applicable patch (full `download_url`
stays the fallback, always present). When the client sends `current_version_code`
+ `arch` and a matching `delta-patch` asset exists for `current → latest`, add:

```jsonc
"patch": {
  "from_version_code": 1020100,
  "algorithm": "archive-patcher-v1+gzip",
  "download_url": "https://hands.build/dl/{slug}/releases/{releaseId}/assets/{assetId}",
  "size_bytes": 3145728,
  "target_sha256": "<sha256 of the reconstructed APK>"
}
```

Client picks `patch` when present and it can locate its installed base APK;
otherwise it uses the full `download_url`. No server-side behavior change for
old SDKs (they ignore the new field).

### 3. Android SDK (apply)
`UpdateChecker`, when the response carries `patch`:
1. Locate the installed base APK: `context.applicationInfo.sourceDir` (the
   currently-running APK — this *is* the `from_version_code` artifact).
2. Download the patch (release-bound URL, redirected at request time) to app storage.
3. Gunzip the patch, then call
   `FileByFileV1DeltaApplier().applyDelta(oldApk, patchStream, newApkOut)`.
4. **Verify** the reconstructed APK: sha256 == `target_sha256` **and** its
   signing certificate matches the running app's (reject on mismatch — a delta
   must never install a differently-signed APK). PackageManager also rejects a
   signature change on update, but we verify before handing it off.
5. Install via the existing `ApkInstaller` path.
6. **Fallback**: any failure (patch download, apply, hash/sig mismatch, base
   APK unreadable) → fall back to the full `download_url`. Delta is an
   optimization, never a hard dependency.

## Security

- Patch served over a signed, expiring R2 URL (same as full APK today).
- The public download proxy serves a patch only when the exact R2 object is a
  `delta-patch`/`patch` asset on a non-QA build with an active or draft release;
  unrelated build assets and cancelled releases stay inaccessible even if a
  caller has a syntactically valid URL signature.
- The reconstructed APK is verified by **sha256 against the server's recorded
  target hash** (integrity) **and signer-cert equality** (authenticity) before
  install. A corrupted/tampered patch can only produce a hash mismatch → full
  fallback, never a bad install.
- Splits by `arch` so a patch is only offered for the client's own ABI.

## Bandwidth expectation (set honestly)
Savings are version-pair-dependent. Releases that only touch Kotlin/resources
compress to a small delta (often 10–30% of full). Releases that change native
`.so` (NetworkKMM bumps, Kuikly) produce large deltas — sometimes not worth it.
So the update-check should offer the patch **only when `patch.size_bytes` is
meaningfully smaller than the full APK** (e.g. ≤ 70%); otherwise omit it and
let the client take the full download. This keeps delta a strict win.

## Phasing
- **P1 — server + generation**: `/updates/check` patch offer with the
  size-threshold guard, `delta-patch` asset storage, and archive-patcher
  generation in CI (patch matrix, N=3). No client change yet (old SDKs ignore
  the `patch` field).
- **P2 — SDK apply**: archive-patcher applier + verify + fallback in
  `UpdateChecker`; new SDK version.
- **P3 — metrics**: delta hit-rate and bytes-saved into the analytics/metrics
  ping so we can see the real win and tune N + the size threshold.

## Implementation status
- **P1a offer — DONE** (PR #208, deployed): `/updates/check` returns
  `patch {from_version_code, algorithm, download_url (signed), size_bytes,
  target_sha256}` when a matching `delta-patch` asset exists and is
  < `DELTA_MAX_SIZE_RATIO` (0.7) of the full APK. Full asset stays the
  fallback; old SDKs ignore the field.
- **P1a public download authorization — FIXED**: signed patch URLs now resolve
  through the public proxy only for release-bound `delta-patch` assets. The
  previous proxy allowlist accepted only `installable`, causing every canonical
  patch URL to return 404 even when `/updates/check` offered it.
- **P1b storage — DONE (free)**: the existing build-asset API already accepts
  any `artifact_kind` + `metadata_json`, so no server change was needed to
  store `delta-patch` assets.
- **P1b upload outlet — DONE** (CLI 0.5.3, PR #209): `hands builds
  publish-android --delta-patch <from_version_code>=<path>` (repeatable)
  uploads official PatchGen `.patch.gz` output as a `delta-patch` asset,
  stamping `algorithm = archive-patcher-v1+gzip` and `target_sha256` = the new
  APK's hash. Before any API or upload request, the CLI decompresses the entire
  stream, verifies gzip integrity and the archive-patcher v1 identifier, and
  rejects raw or truncated input so bytes and metadata cannot disagree.
- **P1b generation — NEXT**: an `android-release` CI step that, after building
  the new APK, downloads the last N (=3) published raft-android APKs, runs
  `FileByFileV1DeltaGenerator().generateDelta(old, new, out)`
  (`com.google.archivepatcher`, a gradle dependency), and pipes the patches to
  `publish-android --delta-patch`. Chosen over a Hands container-image rebuild
  (untestable locally / deploy risk); the JVM + new APK already live in that CI.
- **P2 (SDK apply)** and **P3 (metrics)** follow once generation is live and
  the end-to-end path is verified.

- **Patch sources (2026-11-24):** generation now runs in the Hands signing
  container (`routes/delta.ts`, archive-patcher), not in CI. Sources are the
  versions that devices on the new build's release channels ran most in the
  last 30 days (Hands device pings), plus the channel's previous release, with
  the nearest earlier releases filling the rest (default 5). Before this, the
  sources were the 3 nearest lower version codes on any channel, so a main
  release followed preview builds and main's devices were never offered a patch.
- **Cross-ABI sources and `from_sha256` (2026-11-28, Android SDK 0.16.2):** an
  app can publish universal APKs for one release and arm64-v8a APKs for the
  next, and one version code can exist as two APKs (two builds, or two assets
  of one build). Source selection (`releasedApksForArch`) now lets an
  ABI-specific target patch from same-ABI and universal APKs (never another
  ABI), and a universal target patch from APKs of any ABI. Every distinct APK
  (by file hash) of a chosen version code is a source, up to 3, exact ABI
  first; `keep`/`limit` still count version codes. `GET delta-sources` returns
  more than one APK per version only with `per_version=<n>` (the CLI sends 3):
  older CLIs name work files and patches by version code alone, and a second
  source of one version would fail their publish on the asset slot. Patch
  metadata records the
  exact source as `from_sha256` (lower-case hex) and `from_arch` (null =
  universal), written by the CLI (`--generate-deltas`, and
  `--delta-patch <vc>@<sha256>=<path>`) and the server generator. Migration
  0125 adds `from_sha256` to the canonical asset slot so the patches from two
  APKs of one version code no longer collide on the unique index (before it, the
  second upload failed). `/updates/check` reads `X-Hands-Installed-Sha256` (or
  `installed_sha256`): patches from that APK first, patches without
  `from_sha256` next, patches from any other APK never. Without it (SDKs before
  0.16.2) a patch from an APK of the offered asset's arch is preferred, then
  patches without `from_sha256`, then the rest; a wrong guess costs one patch
  download before the SDK's sha256 check falls back to the full APK. The offer
  carries `from_sha256`. SDK 0.16.2 hashes its installed APK once per install
  (cached in SharedPreferences by versionCode, lastUpdateTime and size), sends
  the header, and skips (`patch_fallback` / `source_mismatch`) a patch whose
  `from_sha256` names another APK; `HandsUpdateOffer.downloadSizeBytes` then
  reports the full APK.
- **Offer gate:** the `delta_updates` feature flag per app and device; it is off
  for raft-android until a device test passes.

## Open questions for @artin / #245 owner
1. N (how many previous versions to keep patches for) — 3 is a sane default.
2. Do the client-side #245 wins (ABI filter) land first? They shrink the full
   APK, which also shrinks deltas — worth sequencing before measuring P3.
3. archive-patcher is Apache-2.0 and unmaintained upstream but stable and
   Play-proven; acceptable as a vendored dependency.
