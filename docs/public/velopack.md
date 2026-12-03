---
title: "Velopack updates"
description: "Host a Velopack app's update feed on Hands: publish vpk pack output with hands builds publish-velopack and point UpdateManager at /velopack/<app>/<channel>, with delta packages across versions."
category: "SDKs & API"
order: 21
---

# Velopack updates

[Velopack](https://velopack.io) packages and updates desktop apps on Windows,
macOS and Linux, with delta packages built in. Hands can host its update feed:
CI publishes what `vpk pack` made, and the app's `UpdateManager` checks Hands.

```
https://hands.build/velopack/<app slug>/<Hands channel>
```

is the base URL. Under it Hands serves `releases.<Velopack channel>.json` (the
feed) and every file the feed lists. The Hands channel (`main`, `preview`,
`nightly`, ...) and the Velopack channel (`osx`, `win`, `linux`, or one you name
with `vpk pack --channel`) are independent: one Hands release carries the
version for each Velopack channel you packed.

## 1. The app

```bash
npm install velopack
```

```ts
import { UpdateManager, VelopackApp } from "velopack";

// First thing in the main process: handles install, update and uninstall hooks.
VelopackApp.build().run();

const updates = new UpdateManager("https://hands.build/velopack/my-app/main");
const update = await updates.checkForUpdatesAsync();
if (update) {
  await updates.downloadUpdateAsync(update);
  updates.waitExitThenApplyUpdate(update);
}
```

Other Velopack SDKs (C#, Rust, C++, Python) take the same URL as their HTTP
source.

## 2. CI

For each Velopack channel, fetch the previous full package from Hands so `vpk pack`
can make a delta, pack, then publish:

```bash
vpk download http --url https://hands.build/velopack/my-app/main --channel osx -o Releases
vpk pack --packId MyApp --packVersion 1.4.0 --packDir dist/MyApp.app --channel osx -o Releases
hands builds publish-velopack my-app --releases-dir Releases --version-code 10400 --channel main
```

`publish-velopack` reads each `assets.<channel>.json` that `vpk pack` left in the
directory (or only the channels given with `--velopack-channel`), checks that every
package is the same version of the same package id, and uploads the full and delta
packages, installers and portable archives straight to storage. The version name is
the packages' version; `--version-code` orders releases in Hands as for other
products. When the platforms are packed in separate jobs, collect their `Releases`
directories into one before publishing, since one version is one Hands release.
`--draft` creates the release as a draft; agents and deploy tokens must use it and
a person publishes it.

## What the feed lists

- The **full** package of the channel's active release for that Velopack channel.
- The **delta** packages of that release and of the releases before it in the same
  Hands channel (up to 20), so a client several versions behind applies the deltas
  in order. Velopack falls back to the full package when a delta is missing, more
  than its limit (10 by default) would be needed, or one fails.
- Draft and cancelled releases are never listed or served. Cancelling the active
  release serves the previous one again; a client never downgrades.

Size and SHA256 in the feed are what Hands measured when the upload completed; SHA1
and release notes come from the package. Packages and installers are downloaded
through short-lived signed URLs; the feed itself is cached for at most a minute.

Installers keep one name across versions (`MyApp-osx-Setup.pkg`,
`MyApp-win-Setup.exe`, `MyApp.AppImage`), so a download link such as
`https://hands.build/velopack/my-app/main/MyApp-win-Setup.exe` always gives the
newest one.

## Limits

- Releases are served to everyone in the channel; staged rollouts are not applied
  to the Velopack feed.
- Hands does not sign or notarize: do that in `vpk pack` as usual.
- Download statistics are not counted for Velopack files yet.
