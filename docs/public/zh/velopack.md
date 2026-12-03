---
title: "Velopack 更新"
description: "在 Hands 上托管 Velopack 应用的更新源：用 hands builds publish-velopack 发布 vpk pack 的产物，UpdateManager 指向 /velopack/<app>/<channel>，支持跨版本的差量包。"
category: "SDKs & API"
order: 21
---

# Velopack 更新

[Velopack](https://velopack.io) 用来打包和更新 Windows、macOS、Linux 桌面应用，自带差量包。Hands 可以托管它的更新源：CI 把 `vpk pack` 的产物发布到 Hands，应用里的 `UpdateManager` 到 Hands 检查更新。

```
https://hands.build/velopack/<app slug>/<Hands 渠道>
```

是基础地址。Hands 在它下面提供 `releases.<Velopack 渠道>.json`（更新源）和更新源里列出的每个文件。Hands 渠道（`main`、`preview`、`nightly` 等）和 Velopack 渠道（`osx`、`win`、`linux`，或者用 `vpk pack --channel` 自己起的名字）互相独立：一个 Hands 版本包含你打包的每个 Velopack 渠道的这一版。

## 1. 应用

```bash
npm install velopack
```

```ts
import { UpdateManager, VelopackApp } from "velopack";

// 主进程里最先执行：处理安装、更新、卸载时的钩子。
VelopackApp.build().run();

const updates = new UpdateManager("https://hands.build/velopack/my-app/main");
const update = await updates.checkForUpdatesAsync();
if (update) {
  await updates.downloadUpdateAsync(update);
  updates.waitExitThenApplyUpdate(update);
}
```

Velopack 的其他 SDK（C#、Rust、C++、Python）把同一个地址作为 HTTP 更新源即可。

## 2. CI

每个 Velopack 渠道先从 Hands 下载上一版的完整包，`vpk pack` 才能生成差量包；然后打包、发布：

```bash
vpk download http --url https://hands.build/velopack/my-app/main --channel osx -o Releases
vpk pack --packId MyApp --packVersion 1.4.0 --packDir dist/MyApp.app --channel osx -o Releases
hands builds publish-velopack my-app --releases-dir Releases --version-code 10400 --channel main
```

`publish-velopack` 读取 `vpk pack` 留在目录里的每个 `assets.<channel>.json`（或者只读 `--velopack-channel` 指定的渠道），检查所有包是同一个包 id 的同一个版本，然后把完整包、差量包、安装包和便携包直接上传到存储。版本名取包里的版本；`--version-code` 和其他产品一样用来在 Hands 里给版本排序。各平台在不同的 job 里打包时，先把它们的 `Releases` 目录合到一起再发布，因为一个版本就是一个 Hands 版本记录。`--draft` 把版本建成草稿；agent 和部署 token 必须用它，由人来发布。

## 更新源里有什么

- 该渠道当前生效版本里这个 Velopack 渠道的**完整包**。
- 这个版本以及同一 Hands 渠道里之前版本的**差量包**（最多 20 个），落后好几个版本的客户端会按顺序应用。差量包缺失、需要的个数超过上限（默认 10 个）或者应用失败时，Velopack 会改为下载完整包。
- 草稿和已撤销的版本不会列出，也不会提供下载。撤销当前生效的版本后，会重新提供上一个版本；客户端不会降级。

更新源里的大小和 SHA256 是 Hands 在上传完成时自己测得的；SHA1 和更新说明来自包本身。包和安装包通过短期签名链接下载；更新源本身最多缓存一分钟。

安装包在各版本之间名字不变（`MyApp-osx-Setup.pkg`、`MyApp-win-Setup.exe`、`MyApp.AppImage`），所以像 `https://hands.build/velopack/my-app/main/MyApp-win-Setup.exe` 这样的下载链接总是给出最新的那个。

## 限制

- 版本对渠道里所有人生效；Velopack 更新源不按分阶段发布处理。
- Hands 不做签名和公证：照常在 `vpk pack` 里完成。
- 暂不统计 Velopack 文件的下载次数。
