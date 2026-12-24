---
title: "命令行参考"
description: "在本地脚本或 CI 中安装和使用 @botiverse/hands-cli。"
category: "SDKs & API"
order: 9
---

# 命令行参考

发布和安装自包含的 Node 命令行二进制文件，请参阅[发布 Node 命令行工具](node-cli.md)。

`@botiverse/hands-cli` 是 Hands 的命令行客户端，可在本地脚本或 CI 中用于查看应用、上传 Android 构建和发布版本。

## 安装

全局安装：

```bash
npm install -g @botiverse/hands-cli
```

也可以不永久安装而直接运行：

```bash
npm exec --package @botiverse/hands-cli@0.5.15 -- hands --help
```

在 CI 中应固定版本，使发布脚本可复现。

## 认证

命令行从环境变量读取 Hands API 服务器和 Bearer 令牌：

```bash
export HANDS_API=https://hands.build
export HANDS_BEARER_TOKEN=<deploy-token>
```

未设置 `HANDS_API` 时默认使用 `https://hands.build`。`HANDS_AUTH_TOKEN` 也可作为 `HANDS_BEARER_TOKEN` 的别名。

使用部署令牌时，`hands whoami` 会显示令牌的名称、所属应用、角色和权限（`--json` 时放在 `deploy_token` 下，`account` 为 `null`），方便流水线在执行前先检查凭据。按应用名称（slug）指定应用的命令会直接从令牌识别它所属的应用，所以只限一个应用的部署令牌也能运行 `hands releases show`、`cancel` 和 `restore`。

旧版 `QUIVER_*` 名称仍可使用：每个变量先读取 `HANDS_<name>`，再读取 `QUIVER_<name>`，因此现有 CI 无需更改。

CI 应使用限定于应用的部署令牌。通过下文的 `hands deploy-tokens create` 或应用设置页创建，选择所需的最低角色，并将原始令牌存入 CI 密钥存储。

Raft Agent Login 会话不会导出给此命令行。`raft integration login` 用于认证 `raft integration invoke`，不会填充 `HANDS_AUTH_TOKEN`。需要为 CI 初始化凭据的管理员智能体应先运行 `hands login`，再用 `hands deploy-tokens create` 创建令牌，将只返回一次的令牌直接写入 CI 密钥存储，随后由命令行使用该部署令牌。

## 部署令牌

限定于应用的令牌供 CI 发布（`publisher`）或读取（`viewer`）。管理令牌需要**应用管理员**权限；没有权限时，命令行会打印可操作的错误，说明所需角色、谁可以授予，以及管理员可以代为操作。

```bash
# 为 CI 创建发布者令牌（仅显示一次，请立即保存）
hands deploy-tokens create raft-android --name github-ci --role publisher

# 可选过期时间，并输出供脚本使用的机器可读结果
hands deploy-tokens create raft-android --name github-ci --expires-in-days 90 --json

# 列出应用令牌（仅元数据，绝不包含秘密）
hands deploy-tokens list raft-android

# 按 ID 撤销
hands deploy-tokens revoke raft-android <tokenId>
```

创建的令牌应在 CI 中设置为 `HANDS_BEARER_TOKEN`。服务端只保存哈希，因此令牌丢失后只能撤销并重新创建，无法恢复原值。

### 把令牌限定到渠道

`--channel`（可重复，填渠道 slug）把令牌或下面的可信发布者限定到这些渠道：

```bash
hands deploy-tokens create raft-desktop --name canary-ci --channel canary --channel canary-frontend
```

这样的凭证仍可读取应用，但只能做服务端在改动前就能对应到它某个渠道的写操作：

- 上传文件和桌面内容；
- 在它的渠道上创建构建；修改构建或为构建上传资源时，构建本身和它的所有 release 都必须在它的渠道上；
- 在它的渠道上创建 release（请求里没指定渠道时，以构建所在渠道为准）；
- 更新、发布、取消、推进灰度和回滚它渠道上的 release。

其他写操作一律返回 `403`，code 为 `channel_scope_denied`。包括其他渠道的 release、已发布到其他渠道的构建，以及设备组、功能开关、分享、令牌等应用级修改。列表会显示每个凭证的渠道（不限制时显示 `all`）。限制只约束令牌自己能改的东西：它发布的构建仍可能被权限更大的人发布到其他渠道，届时会带上该令牌加进去的全部内容，所以推广构建前请先检查。一次运行同时匹配多个可信发布者时，优先使用有渠道限制的那个（如果 `hands github-oidc-login --role` 指定了角色，先只保留该角色的发布者）。

## 不存令牌的 GitHub Actions（可信发布者）

应用管理员可以信任某个 GitHub workflow 发布应用。匹配的运行用它的 GitHub OIDC 令牌换取一小时有效的部署令牌，仓库里不存放任何 Hands 密钥。

```bash
# 信任 botiverse/raft-deck 的 desktop.yml，限 main 分支和 desktop-v* tag
hands trusted-publishers add raft-deck --repository botiverse/raft-deck \
  --workflow .github/workflows/desktop.yml --ref refs/heads/main 'refs/tags/desktop-v*'

# 只允许 staging 上的 workflow 发布到 canary 渠道
hands trusted-publishers add raft-desktop --repository botiverse/slock \
  --workflow .github/workflows/desktop-preview.yml --ref refs/heads/staging \
  --environment desktop-canary --channel canary --channel canary-frontend

hands trusted-publishers list raft-deck
hands trusted-publishers remove raft-deck <publisherId>   # 它签发的令牌随即失效
```

在 workflow 中：

```yaml
permissions:
  id-token: write
  contents: read
steps:
  - run: npm install -g @botiverse/hands-cli
  - run: hands github-oidc-login --app raft-deck
  - run: hands builds publish-electron raft-deck ...   # 使用 HANDS_BEARER_TOKEN
```

只需读取的 job（例如查询最新 release）可以申请查看者令牌：`hands github-oidc-login --app raft-deck --role viewer`。

`hands github-oidc-login` 会屏蔽令牌并以 `HANDS_BEARER_TOKEN` 导出给后续步骤；运行它的那个步骤本身读不到这个变量，所以发布要放在单独的步骤里（`--print` 改为把令牌输出到 stdout）。输出只包含应用、角色和过期时间，不打印令牌的任何部分。运行必须来自指定的仓库和 workflow 文件，ref 匹配其中一个模式（`*` 只匹配一个路径段内的字符），设置了 GitHub environment 时还必须在该 environment 中。只有 `push`、`workflow_dispatch`、`release` 和 `schedule` 触发的运行会匹配：`pull_request_target`、`workflow_run`、`issue_comment` 等事件报告的是默认分支却处理外部输入，一律拒绝。workflow 路径区分大小写。`add` 会在 GitHub 上查询仓库的数字 ID（私有仓库需设置 `GH_TOKEN`）；否则仓库和所有者的数字 ID 在首次被接受的运行时固定，删除后重建的同名仓库或所有者会被拒绝。建议配合受保护的 GitHub environment（`--environment`）。受信任 job 调用的第三方 action 和可复用 workflow 拥有同样的身份，应视为受信任代码。设置了 `--channel` 时，它签发的每个令牌都带同样的渠道限制（见上文「把令牌限定到渠道」）。如果应用同时有能匹配同一次运行的发布者（publisher）和查看者（viewer）可信发布者（例如没有设置 `--environment` 的 viewer，有无 environment 的运行都能匹配），请传 `--role publisher` 或 `--role viewer`（CLI 0.5.102 及以上），让 job 拿到它需要的角色：只考虑该角色的可信发布者，若其中没有匹配的，兑换会像其他不匹配一样返回 `403 github_oidc_no_trusted_publisher`。不传 `--role` 时，优先使用有渠道限制的匹配，否则使用最早创建的那个。每个 GitHub 令牌只能兑换一次，每次兑换都会以运行 ID、commit 和 ref 记入应用审计日志。同样的设置也在应用设置 › 访问 › 可信发布者中。

## 签名（安卓、macOS、iOS）

Hands 以组织为单位加密保存签名密钥和证书，为被授权的应用签名。密钥不会发到 CI：命令行上传未签名的文件，Hands 签名（macOS 还会向 Apple 公证并 staple 票据），命令行再下载签好的文件并核对 SHA-256。

组织管理员在 组织 › 签名 中管理，或用命令行。Apple 证书的上传表单会列出每个文件从哪里来：用钥匙串访问创建证书签名请求、在 Apple Developer 网站创建证书、从钥匙串访问导出 `.p12`，以及 App Store Connect API key。API key 不必重新填写：可以复用同一组织内某个应用已为 TestFlight 保存的 key，表单按 Key ID 列出这些应用。

Hands 也可以自己生成 Apple 密钥，不用经过钥匙串。iOS 用“新建 Apple 分发证书”，由 App Store Connect 直接签发证书（API key 需要 Admin 角色）。Developer ID 证书只有 Account Holder 能在 Apple Developer 网站创建，所以“新建 Developer ID 证书”会给出一个证书请求文件，下载后到网站上创建证书，再把签发的 `.cer` 传回来。私钥始终不离开 Hands。30 天内到期的证书会在页面上标出。

```bash
# 在 Hands 内新建安卓密钥（RSA 4096，有效期 30 年）
hands signing identities generate-android "Deck release" --common-name "Raft Deck" --organization Botiverse
# 或上传已有 keystore（PKCS12），密码从环境变量读取
HANDS_KEYSTORE_PASSWORD=... hands signing identities upload-android "Raft release" release.p12 --alias release
# Developer ID Application 证书，加上用于公证的 App Store Connect API key
HANDS_P12_PASSWORD=... hands signing identities upload-apple "Developer ID" devid.p12 \
  --notary-key-id ABC123 --notary-issuer-id <issuer> --notary-key AuthKey_ABC123.p8
# 或直接复用组织内某个应用已为 TestFlight 保存的 API key
HANDS_P12_PASSWORD=... hands signing identities upload-apple "Developer ID" devid.p12 --notary-from-app raft-ios
# iOS 的 Apple Distribution 证书：带 API key（App Manager 或 Admin 权限）时由 Hands 管理
# App Store 描述文件；也可以用 --profile 上传描述文件
HANDS_P12_PASSWORD=... hands signing identities upload-apple-ios "Apple Distribution" dist.p12 --asc-from-app raft-ios
# 也可以让 Hands 生成 Apple 密钥，不用钥匙串、不用导出 .p12。
# iOS 一步完成（API key 需要 Admin 角色，由 App Store Connect 签发证书）：
hands signing identities generate-apple-ios "Apple Distribution" --asc-from-app raft-ios
# Developer ID（只有 Account Holder 能在 Apple Developer 网站创建）：
hands signing identities request-apple "Developer ID" devid.certSigningRequest --kind developer-id --notary-from-app raft-ios
hands signing identities complete-request <requestId> developerID_application.cer

hands signing identities grant <identityId> raft-deck-android
hands signing identities list
hands signing identities backup <identityId> deck-release.p12   # 仅限在 Hands 内生成的密钥，只能一次
```

在 CI 中（先运行 `hands github-oidc-login`，或使用该应用的任意发布者令牌）：

```bash
hands sign app-release-unsigned.apk --app raft-deck-android            # 原地替换；--out 写到别处
hands sign app-release.aab --app raft-deck-android
hands sign "dist/mac-arm64/Raft Deck.app" --app raft-deck --notarize --entitlements entitlements.mac.plist
hands sign build/Deck.ipa --app raft-deck-ios --entitlements ios/Deck/Deck.entitlements
```

APK 用 apksigner 签名（按需使用 v1–v4 方案，native 库按 16 KB 页对齐），AAB 用 jarsigner。macOS 的 `.app`（目录或 `.app.zip`）以 hardened runtime 和安全时间戳签名，可选公证；签名后再打包成 dmg 或 zip。

iOS 的 `.ipa` 先不签名构建（`CODE_SIGNING_ALLOWED=NO`），再用 Apple Distribution 身份和 App Store 描述文件重新签名，可直接上传 TestFlight 和 App Store。身份带 App Store Connect API key 时，Hands 从应用里读出 bundle ID，复用该 App ID 和证书下剩余一周以上的有效 App Store 描述文件，没有就新建一个。App ID 需要已注册并打开应用用到的能力；用 `hands signing app-id` 注册（见下文），签名过程本身不会注册。没有 API key 时，Hands 使用已上传、覆盖该 bundle ID 的描述文件。`--entitlements` 传入 Xcode 工程里的 entitlements 文件（会展开 `$(AppIdentifierPrefix)`）；每一项都必须被描述文件允许，缺少的能力会让任务失败并写明名称。`application-identifier`、团队标识和 `get-task-allow = false` 取自描述文件。暂不支持带扩展的应用（`PlugIns`、手表应用、App Clip）。在 Hands 内生成的密钥可以下载一次备份，之后 Hands 是唯一持有者。每次身份变更和签名任务都会连同文件哈希和密钥指纹记入审计日志。


### Apple App ID

```bash
hands signing app-id raft-deck-ios build.raft.deck --entitlements ios/App/App/App.entitlements          # 只显示会改什么
hands signing app-id raft-deck-ios build.raft.deck --entitlements ios/App/App/App.entitlements --apply  # 执行
```

用授权给该应用的 Apple Distribution 身份里的 App Store Connect key，在 Apple 注册 iOS App ID，并打开 entitlements 文件要求的能力（例如 `com.apple.developer.associated-domains` 对应 Associated Domains，`aps-environment` 对应推送）。需要应用管理员权限，人和 agent 都可以执行，CI 的部署 token 不行。不加 `--apply` 不会做任何改动。能力只从 entitlements 读取，不能在命令行指定。需要另一个 API 无法分配的 Apple 对象的能力（App Group、iCloud 容器、Merchant ID、Pass Type ID）会打开，并列为需要手动完成的步骤。改动后，Hands 为该 App ID 创建的 App Store 描述文件会被删除，下次签名时生成带新能力的描述文件。agent 也可以通过 `register-apple-app-id` action 调用。每次改动都记入审计日志。
## 组织访问令牌

面向单个组织的只读细粒度令牌：选择应用（或使用 `--all-apps`，同时覆盖之后创建的应用）和权限范围（`app:read`、`feedback:read`）。令牌可以选择该组织拥有的应用，或以所有者服务器（owner server）身份共同拥有的应用（即所有者服务器授权指向该组织 Raft 服务器的应用）；`--all-apps` 两者都覆盖。共同所有权一旦被移除，对该应用的访问立即终止。共同拥有的应用只对这样的令牌生效：创建者是该组织成员，且本人的 Raft 账号属于共同拥有的服务器（与成员访问这些应用的规则相同）；创建者离开组织后，这些应用随即从令牌中移除。令牌只能用于其覆盖应用的 `/api/apps/<appId>/...`。管理令牌需要通过已登录会话且具备**组织管理员**权限；`--org` 默认为当前组织。

`app:read` 授予应用 **viewer** 能读取的全部内容，包括构建及其公开分享链接、成员、审计日志，以及经由 Hands 的只读 Google Play 调用；`feedback:read` 只授予反馈工单（含内部备注，以 `internal` 标记）。如果使用方只需要反馈，优先只给 `feedback:read`。一个令牌最多覆盖 200 个应用，有效期最长 3650 天。

```bash
# 为两个应用创建反馈读取令牌（仅显示一次，请立即保存）
hands org-tokens create --name feedback-sync --scope feedback:read --app raft-android raft-ios

# 组织内全部应用、两个权限范围、90 天后过期
hands org-tokens create --org <orgId> --name dashboard --scope app:read feedback:read --all-apps --expires-in-days 90

hands org-tokens list [--include-revoked]
hands org-tokens revoke <tokenId>
```

## 基本命令

显示安装版本：

```bash
hands version
```

在当前 Hands 组织中创建应用，需要组织成员或更高角色：

```bash
hands apps create \
  --slug hands-example-web \
  --name "Hands Example Web" \
  --platform web \
  --description "Hands web app example"
```

`--platform` 取 `android`、`ios`、`ohos`、`electron`、`node`、`web` 或 `desktop`。`desktop` 应用可以用 `--runtime` 记录构建所用的运行时（`jvm`、`electron`、`native`、`tauri` 或 `other`），运行时只用于描述。见[发布桌面应用](desktop-apps.md)。

列出当前令牌可见的应用。列表恰好包含你能打开的应用：当前组织的全部应用，以及通过应用角色或你所属的附加所有者服务器可访问的其他组织应用。

```bash
hands apps list
```

明确读取应用公开 SDK 客户端密钥，需要应用管理员权限；不会轮换密钥，也不会返回部署令牌：

```bash
hands apps client-key hands-example-web
```

设置应用的 App Store Connect API key，用于 TestFlight 上传、App Store 和 iOS 描述文件（需要应用管理员权限）。`--from-app` 复用组织里另一个应用已有的 key，需要两个应用的管理员权限；key 不会被返回：

```bash
hands apps asc-key raft-deck-ios --from-app raft-ios
hands apps asc-key raft-deck-ios --key-id ABC123 --issuer-id <issuer> --p8 AuthKey_ABC123.p8
hands apps asc-key raft-deck-ios   # 查看当前 key id
```

列出应用的构建：

```bash
hands builds list raft-android
```

### 构建内容与版本差异

查看构建的 APK 或 IPA 包含什么：按类别的大小、已识别的 SDK、库（带估算大小的 Java/Kotlin 包、按 ABI 的原生库、带版本的 iOS 框架）、权限和组件：

```bash
hands builds inventory raft-android <build-id>
hands builds inventory raft-android <build-id> --libraries 50   # 列出更多库
hands builds inventory raft-android <build-id> --json
```

将构建与同一产品类型的上一个构建（版本号 version code 紧邻的较小者）或指定构建比较：总大小和各类别的变化、新增/移除/大小变化的 SDK 和库（按大小影响排序）、新增或移除的权限、服务、广播接收器、内容提供者、Activity、后台模式和权利，以及增长最多的文件：

```bash
hands builds diff raft-android <build-id>
hands builds diff raft-android <build-id> --against <other-build-id>
hands builds diff raft-android <build-id> --json
```

上传 APK 或 IPA 时会自动计算内容清单。更早的构建可用 `--refresh` 根据已存储的安装包计算（需要发布者角色）；当一侧还没有清单时，`diff` 会提示这条命令：

```bash
hands builds inventory raft-android <build-id> --refresh
```

对于经过 R8 混淆的 Android 构建，清单会先用构建的 R8 mapping（`mapping.txt`）还原类名，再对 Java/Kotlin 包分组，并输出 `(names restored with the R8 mapping: N classes mapped, M not in the mapping)`；`--json` 的 `inventory.mapping` 中有同样的计数。在 APK 之后附加的 mapping（`hands builds attach-symbols <app> <build-id> mapping.txt`）会触发重新计算清单。dex 看起来已混淆但未使用 mapping 时，输出会提示上传 `mapping.txt`（`inventory.dex.obfuscated` 为 `true`）。

## 注册外部 Node / CLI 文件

对于平台为 `node` 的应用，`builds publish-version` 记录一个外部托管目标，不会将文件复制到 Hands 存储：

```bash
hands builds publish-version raft-computer \
  --version-name 0.72.13 \
  --target linux-x64 \
  --source-url https://cdn.raft.build/computer/0.72.13/linux-x64 \
  --raw-sha256 "$RAW_SHA256" --raw-size "$RAW_SIZE" \
  --gzip-sha256 "$GZIP_SHA256" --gzip-size "$GZIP_SIZE" \
  --node-version 22.23.1 \
  --source-commit "$GIT_COMMIT"
```

每个目标运行一次命令。Hands 在同一应用和版本的构建下保存 URL、原始及 gzip 哈希与大小、Node 版本和来源信息。完全相同的声明会成功重放；修改版本级或目标级不可变字段会返回冲突。此命令不会上传字节或激活版本、渠道指向。

## 发布 Hands 托管的命令行二进制文件

`builds publish-cli-binary` 将一个或多个平台二进制文件直接上传到 Hands 存储，只有每个声明的文件均通过验证后才创建一个版本：

```bash
hands builds publish-cli-binary raft-computer \
  --version-name 1.0.33 \
  --channel main \
  --target darwin-arm64 --binary ./raft-computer-darwin-arm64 \
  --target linux-x64 --binary ./raft-computer-linux-x64
```

`--target` 与 `--binary` 按位置配对。使用可选的 `--runner` 和 `--sha256sums` 时，也要为每个目标依次重复提供。

命令创建待处理构建，冻结其完整文件槽位集合，将各文件流式传至短期单对象上传 URL，并请求 Hands 验证精确 SHA-256 摘要和字节大小。所有冻结槽位均就绪后，Hands 才将构建标记为成功并创建版本。中断后可以重放相同声明：待处理文件保留声明的摘要和大小，已就绪文件不再返回上传 URL。客户端不会收到 R2 存储桶凭据。

配置 R2 签名后，`/dl/:slug/releases/:releaseId/:file` 下的托管版本 URL 会重定向到短期、对象级 R2 下载 URL。渠道 URL `/dl/:slug/:channel/:file` 首先重定向到不可变版本 URL。下载客户端必须跟随重定向，例如使用 `curl -L`，并照常验证声明的摘要。请保留 Hands 版本 URL 供后续下载；最终 R2 URL 会过期。HEAD 请求获得针对 HEAD 签名的 URL，GET 请求获得针对 GET 签名的 URL。重定向使用 `Cache-Control: no-store`。在 hands.build 上，对 500 MB 以内托管文件的 GET 请求，如果接收请求的数据中心已缓存该文件，会直接由 Cloudflare 缓存返回文件内容（响应头 `X-Hands-Edge-Cache: HIT`），支持 `Range` 请求，下载中断后可以续传。尚未缓存时仍返回重定向（`X-Hands-Edge-Cache: MISS`），同时在后台填充缓存。更大的文件和 HEAD 请求始终返回重定向。未配置 R2 签名的自托管实例继续通过 Hands 流式传输。

## 发布 Android

使用 `builds publish-android` 上传 APK 并创建版本。根据发布规则，CI 应传入 `--draft`，使用户或智能体在版本上线前审核更新说明。

只有已登录的真人能直接创建上线状态的版本。智能体会话或部署令牌运行任意 `builds publish-*` 命令而没有带 `--draft` 时，CLI 会在上传任何文件之前停下并提示加上 `--draft`；之后用 `hands releases publish` 发布这个草稿。

```bash
hands builds publish-android raft-android \
  --apk ./androidApp-release.apk \
  --channel preview \
  --version-name 1.0.0 \
  --version-code 1000000 \
  --changelog-file ./changelog.txt \
  --draft
```

服务端自动从 APK 提取包 ID、SDK 级别和启动图标，无需额外参数。

`--arch` 是 APK 的 ABI，默认 `arm64-v8a`。设备会先要与自己 ABI 相同的 APK，没有时退回到不带 ABI 的 APK。如果 APK 是包含所有 ABI 原生代码的通用包，传 `--arch universal`，Hands 会把它发给所有设备，包括 x86_64 模拟器。使用 `--generate-deltas` 时，特定 ABI 的 APK 从相同 ABI 和通用（universal）的旧 APK 生成补丁，通用 APK 从任意 ABI 的旧 APK 生成补丁，所以在通用包和 arm64-v8a 包之间切换仍能使用小补丁。同一版本号有多个 APK 时，每个（最多 3 个）各生成一份补丁，每份补丁都记录它所适用 APK 的 sha256（`from_sha256`）。手动补丁可用 `--delta-patch <version_code>@<源 APK sha256>=<path>` 记录。

`--dex-metadata <path>`（CLI 0.5.111+）附带 APK 的编译后 baseline profile，使通过安装会话安装的更新立即得到编译。请用最终签名后的 APK 生成，每种格式一份，两份都传：

```bash
profgen extractProfile --apk "$PWD/app.apk" --output-dex-metadata "$PWD/app-s.dm" --profile-format v0_1_5_s  # Android 12+
profgen extractProfile --apk "$PWD/app.apk" --output-dex-metadata "$PWD/app-p.dm" --profile-format v0_1_0_p  # Android 9-11
hands builds publish-android my-app --apk ./app.apk \
  --dex-metadata ./app-s.dm --dex-metadata ./app-p.dm \
  --version-name 1.0.0 --version-code 1000000 --draft
```

`profgen` 在 Android SDK 命令行工具中，需要使用绝对路径。CLI 从文件中读取格式；如果 profile 不是由这个 APK 生成的，会在上传前停止。

应用开启「智能体发布需真人审批」时，部署令牌或智能体会话运行 `hands releases publish` 不会直接发布：Hands 返回 HTTP 202，带 `"status": "pending_approval"` 和 `approval_request_id`，版本保持草稿，直到应用或组织管理员批准。请检查 `--json` 输出里的 `status`。

有辅助文件时一并添加：

```bash
hands builds publish-android raft-android \
  --apk ./androidApp-release.apk \
  --mapping ./mapping.txt \
  --symbols ./native-symbols.zip \
  --metadata ./metadata.json \
  --channel preview \
  --version-name 1.0.0 \
  --version-code 1000000
```

公开更新检查只使用可安装文件。映射文件、原生符号和元数据仍可通过已认证的管理 API 获取。

向已有构建添加符号时，使用 `hands builds attach-symbols <app> <build-id> <file> --kind <kind>`。类型为 `proguard-mapping`、`native-symbols`、`dsym` 或 `breakpad-symbols`；命令也会根据文件名推断类型。原生符号压缩包根据构建的 Android、HarmonyOS 或 iOS 产品类型选择平台；产品类型未知时必须明确传入 `--platform`。Breakpad 压缩包（`dump_syms` 生成的 `.sym` 文件打成 zip，目录结构不限）对应一个桌面目标，需要 `--platform` 和 `--arch`（例如 `--platform darwin --arch arm64`）：minidump 会用版本名、平台和架构都与它一致的那份符号解析。附件只能新增，不会替换同一槽位的已有文件。

## Google Play 轨道

`--track` 直接使用 Google Play 自己的轨道名：`internal`（内部测试）、`alpha`（封闭测试，或应用配置的封闭测试轨道）、`beta`（开放测试）和 `production`（正式版）。原来的 `closed` 和 `open` 仍然可用。分阶段发布（`--rollout-percent` 小于 100）可用于 `production` 和 `beta`：

```bash
hands releases play-promote raft-android <release> --track beta \
  --rollout-percent 20 --note "1.28.0 preview to open testing"
```

## Google Play：现在上传，稍后送审

Google Play 一次审核一组变更。应用的另一版本正在审核时，`hands releases play-promote` 在 `stage=commit_edit` 失败：Hands 对每个 Play 编辑使用 `changesInReviewBehavior=ERROR_IF_IN_REVIEW` 提交，绝不会取消正在进行的审核。若仍需将下一版本上传到 Play，可将上传与送审分开：

```bash
# 1. 上传：将应用包、轨道版本、更新说明和映射或符号保存到 Play，
#    设置 changesNotSentForReview=true，不送审
hands releases play-promote raft-android <release> --track production \
  --rollout-percent 100 --note "upload 1.17.0" --changes-not-sent-for-review

# 2. 另一审核结束后：将待处理变更送审
hands releases play-send-for-review raft-android <release> --track production \
  --note "1.16.1 review done"
```

- 两步均需要应用 **publisher** 角色，并使用与推送和 `hands store-listing push` 相同的按包 Play 编辑锁。
- 推送回执记录 `review: {requested: false, changes_not_sent_for_review: true}`；普通推送为 `requested: true`。如果服务端无法确认该标记（较旧 Play 适配器），回执为 `requested: null, reason: "not_acknowledged"`，命令行会警告版本可能已经送审。
- `play-send-for-review` 只适用于 Hands 曾推送到该轨道的版本。它检查 Play 是否持有已接受的 AAB（SHA-256）以及轨道是否包含该版本号，然后提交不带 `changesNotSentForReview` 的编辑。回执（`play-promotion` / `send-for-review`）记录前后的发布生命周期，例如 `RELEASE_LIFECYCLE_STATE_NOT_SENT_FOR_REVIEW → RELEASE_LIFECYCLE_STATE_IN_REVIEW`。Google 没有文档保证此类提交会送审先前保存的变更；如果生命周期没有进入审核，请在 Play Console 中送审。
- 如果另一变更仍在审核，任一步骤都会以 `edit_in_review` / `play_edit_in_review` 失败，不会自动重试；应等待后再次运行。Hands 无法分类的响应以 `edit_state_unknown` 失败，请先检查 Play Console。

API：`POST /api/apps/:appId/releases/:releaseId/distributions/play/promote`，传入 `changes_not_sent_for_review: true`；以及 `POST /api/apps/:appId/releases/:releaseId/distributions/play/send-for-review`，传入 `{track, expected_revision, approval: {note}}`。参阅 OpenAPI。

之后再次推送同一版本时，如果先前成功回执确认精确文件且 Play 仍持有相同 AAB，Hands 可以省略映射上传。新回执引用旧回执作为历史证据；Play 不提供映射文件回读，因此这不能验证其当前内容。没有该证据时 Hands 会继续尝试上传。要明确替换映射，请使用下文的 `play-upload-symbols`。

## Google Play：查看审核状态

推广前，先看 Play 上这个应用每个轨道的情况：

```bash
hands play review-status raft-android
```

输出当前在审核中的内容（轨道和 versionCode）、生产轨道的 versionCode，以及每个轨道上各个版本的状态：`IN_REVIEW`、`APPROVED_NOT_PUBLISHED`、`NOT_APPROVED`、`PUBLISHED`、`DRAFT`。Google 每个应用每小时只允许读取大约 12 次（每条轨道算一次），所以默认显示 Hands 最近一次从 Play 读到的结果（每小时的轮询或任何人的实时读取）和读取时间；加 `--live` 会立即读取 Play，并把结果存下来供其他人使用。推送前的检查仍然实时读取。实时读取失败时，显示最近一次存下的结果并注明原因。如果某条轨道没有存下的结果、实时读取又失败，会改为显示轮询记录的最近状态和记录时间，并注明；同时通过 Play edit（推送用的同一套接口，不做任何改动）读取该轨道当前的内容，在「On the track now」下列出每个版本的发布状态（`draft`、带放量比例的 `inProgress`、`halted`、`completed`）和 versionCode。这部分不含审核状态：`completed` 不代表已过审或已发布。`--json` 输出同样内容的 JSON（`track_contents`）。viewer 角色即可。

实时读取从该应用共享的读取配额中扣除（见下一节）。配额没有余量时，Hands 不会为该轨道调用 Google，而是像读取失败一样显示存下的结果，注明 `play_quota_exceeded`，并用一行配额说明已用的次数、重置时间，以及是 Hands 自己的预算还是 Google 表示已用完（`--json` 中 `quota.source` 为 `hands_budget` 或 `google`）。

## Google Play：读取配额

Google 允许每个应用每小时调用约 12 次 `tracks.releases.list`（读取轨道上的版本及其审核状态），这是 2026-11-22 实测的数值；计数在每小时第 10 分钟左右重置。Hands 有多处会用到这些读取：每小时的轮询、`play review-status --live`、统计页面、带 `--cancel-in-review` 的推送前审核检查，以及 `play-send-for-review`（它会读取两次轨道，记录提交前后的版本状态）。Hands 为每个应用维护一份共同的计数，避免一处用完另一处需要的次数：

- 推送前的检查最多可以用满 12 次；
- 由人或 agent 发起的读取（`review-status --live`、统计页面首次读取某条轨道）最多用到 8 次，为推送留出 4 次；
- 每小时轮询最多用到 4 次（每条轨道一次），没有余量时跳过该应用，在重置后不久再读取。

`play-send-for-review` 在执行之后计数，Hands 无法提前拦住它。如果 Google 自己回答配额已用完，Hands 在重置前不再为该应用读取，因为 Google 的计数可能包含不是 Hands 发出的读取。推送前的审核检查因配额而无法完成时，推送按失败关闭处理（`review_state_unreadable`），错误中带有 `reset_at`。

查看已用和剩余的次数：

```bash
hands quota raft-android
```

```text
QUOTA                             SCOPE           USED  GATE  INTERACTIVE  BACKGROUND  RESETS
google_play tracks.releases.list  build.raft.app  5/12  7     3            0           2026-11-22T14:10:00.000Z
```

`GATE`、`INTERACTIVE` 和 `BACKGROUND` 分别是推送检查、主动发起的读取和轮询还剩的次数。`--json` 输出 API 的原始回答（`GET /api/apps/:appId/quota`）：`quotas[]`，包含 `key`、`service`、`operation`、`scope`、`scope_key`、`limit`、`used`、`remaining.{gate,interactive,background}`、`reset_at`、`exhausted_until` 和 `source`。只列出适用于该应用的配额：已验证 Google Play 连接的 Android 应用。viewer 角色即可；这个命令不会调用 Google。

### App Store Connect 配额

Apple 给每个 App Store Connect API 密钥一个「滚动一小时内」的请求上限（默认 3,600 次），并在每次响应里告诉还剩多少。这个数字包含用同一个密钥在 Hands 之外发出的请求，所以 Hands 记录的是 Apple 报告的剩余量，而不是自己数。配置了 ASC 密钥的应用，`hands quota` 会多一行：

```text
app_store_connect API key ABC123DEFG: 3412/3600 requests left in Apple's rolling hour (reported 2026-11-23T19:40:00.000Z).
```

`--json` 里是 `quotas[]` 中 `window: "rolling_hour"` 的一项，带 `limit`、`remaining` 和 `observed_at`（Apple 最近一小时没有报告时，`limit` 和 `remaining` 为 null）。剩余不足 10%，或 Apple 因配额拒绝（HTTP 429，`exhausted_until`）后的 5 分钟内，定时导入 App Store 分析报表会暂停，30 分钟后再试。人或 agent 发起的请求不受限制；Apple 拒绝时，错误里会带上 Apple 的原话。

## Google Play：Play 写操作没有响应时

CLI 放弃等待（`fetch failed`）之后，Play 写操作仍可能在 Google Play 上完成。此时 CLI 会报告 `no response from Hands`，且不会自动重试。再次运行前，先用 `hands releases receipts <app> <release>` 和 `hands releases play-status <app> <release>` 检查，并与 Play Console 对照。

- 客户端断开后，服务端会在短暂的宽限期内继续执行写操作；在此期间落地的提交仍会写入回执。如果请求在此之前被取消，Play 可能领先于 Hands：没有回执，`play-status` 仍显示之前的轨道。
- 原请求仍在执行时，重试会返回 `edit_conflict`。如果原请求已被取消，它持有的按包 Play edit 锁会在 30 分钟后失效，之后该包的 Play 写操作即可恢复。

## Google Play：为线上版本补传映射或原生符号

`hands releases play-promote` 只接受高于轨道最大值的版本号，因此不能为已经在 Play 上的版本附加映射。`play-upload-symbols` 为版本对应的版本号上传构建中已封存的 R8/ProGuard 映射（`proguard`）和（或）原生调试符号 zip（`nativeCode`）；该版本号必须已经存在于 Google Play。它不会更改轨道、发布比例、应用包或更新说明。

```bash
# 预演（默认）：打开临时 Play 编辑并检查版本号，
# 删除编辑并打印将要上传的内容，不会上传文件。
hands releases play-upload-symbols raft-android <release> --note "backfill mapping"

# 上传并提交（此示例仅上传映射）
hands releases play-upload-symbols raft-android <release> --kinds proguard \
  --note "backfill mapping" --commit
```

- 需要以已登录用户或智能体身份拥有应用 **publisher** 角色；部署令牌会被拒绝。使用与推送相同的按包 Play 编辑锁。
- `--kinds` 默认包括映射及 Android 发布包声明的原生压缩包。使用 `builds attach-symbols` 添加的通用原生压缩包仅在明确指定 `--kinds nativeCode` 时选中；此类压缩包可能只覆盖应用的一部分。推送同样排除通用原生附件；没有随包声明的压缩包时记录 `attached_native_requires_explicit_selection`。
- 上传原生压缩包会**替换**该版本已有的 Play 原生符号。明确选择前，请检查其覆盖所有需要符号化的原生库和 ABI，否则可能丢失覆盖。Hands 无法回读已有 Play 符号文件进行比较。
- 明确选择原生符号时，如果构建上存在内容不同的多个原生压缩包，会以 `symbols_ambiguous` 失败，而不是任选一个。`--kinds proguard` 不受影响。没有选中文件时返回 `no_symbols`；只有通用原生附件时返回 `native_symbols_selection_required`。
- Play 必须已经持有该版本号及该版本的 AAB，否则上传以 `version_not_on_play` 失败。即使 AAB 存在，Play 仍可能拒绝文件；请检查返回的错误，不要假设重试会成功。
- 失败时适配器会尝试删除尚未提交的 Play 编辑。响应丢失或清理失败时，结果可能不确定，包括提交是否完成；重试前先检查 Play 和 Hands 回执。再次上传会替换该版本号相同类型的文件。
- `--commit` 写入回执（`play-promotion` / `upload-symbols`）；预演不写回执，也不改变版本修订号。但即使不提交，创建临时 Play 编辑也可能使同一 Google 用户已有的编辑失效。

API：`POST /api/apps/:appId/releases/:releaseId/distributions/play/upload-symbols`，请求体 `{mode?: "dry_run" | "commit", kinds?, expected_revision, approval: {note}}`。参阅 OpenAPI。

## 撤回有问题的版本

版本发出去后发现有问题，各渠道能做的止损：

| 发到哪里 | 怎么停 | 用户会怎样 |
|---|---|---|
| Hands 渠道（main、beta 等） | `hands releases cancel <app> <release>` | 客户端下次检查更新时重新拿到被它替换的上一个版本。 |
| Google Play | `hands releases play-halt <app> <release>` | 不再有新安装或更新拿到它；Play 改为提供该轨道的上一个版本。 |
| App Store，上线前 | `hands app-store withdraw <app> --version-name <v> --commit` | 没有影响：用户还拿不到它。 |
| App Store，上线后，开了分阶段发布 | `hands app-store phased-release <app> --version-name <v> --pause --commit` | 自动更新不再推送它（最多暂停 30 天）。新下载和手动更新仍然拿到它。 |
| App Store，上线后，没开分阶段发布 | App Store Connect | 没有可以暂停的东西：发修复版（可申请加急审核），或者把应用下架。 |
| AppGallery | AppGallery Connect | Hands 还不做 AppGallery 正式上架。 |

没有任何商店能把已经装到设备上的版本收回，这些设备只能等更新的版本。

### Google Play：暂停和恢复发布

```bash
# 停止分发（分阶段发布中或已 100% 全量都可以）
hands releases play-halt raft-android <release> --note "启动崩溃"

# 照常发布修复版，它会替换轨道上被暂停的版本
hands releases play-promote raft-android <fixed-release> --track production --note "1.39.1 修复"

# 或者把暂停的版本恢复（沿用原比例，或指定新比例）
hands releases play-resume raft-android <release> --rollout-percent 10 --note "误报"
```

- `play-halt` 作用在 Hands 推送该版本时用的轨道上。分阶段发布会停在当前比例。100% 全量的版本也能暂停：之后还没更新的用户会拿到该轨道上一个全量版本，命令输出里的 `now serving` 会给出它的 versionCode。
- Google 不允许暂停 **internal** 内部测试轨道上的全量版本（Hands 会先拒绝，返回 `rollout_state_conflict`），也不允许暂停某个轨道的**第一个**版本，因为没有可以回退的版本（Hands 原样转告 Google 的错误）。
- 如果命令返回 `edit_state_unknown`，更改可能已经生效。再次执行前请先用 `play-status` 或 Play Console 确认。对已经暂停的版本执行暂停，Hands 会把它记为已暂停，不会改动 Play。
- 提交方式是 `ERROR_IF_IN_REVIEW`：该应用有其他更改正在审核时会失败并返回 `edit_in_review`，Hands 不会取消那个审核。这种情况请在 Play Console 里暂停。
- 暂停不经过推送版本时的验收和分发冻结检查，但仍需要已登录的人或 agent 具有 **publisher** 角色，并使用按包名加的 Play 编辑锁。`play-resume` 会把版本重新发出去，所以还要求验收通过、没有未关闭的分发冻结。
- 每次执行都会写一条 `play-promotion` 回执（`halt` / `resume`）并发一张卡片。在恢复之前，该版本的 `play-status` 会显示 `state: halted`；修复版替换它之后也仍然这样显示。
- 轨道上有已暂停的版本时，`play-promote` 照常可以推送，并把暂停的版本替换掉，所以修复版按平时的方式发布即可。轨道上有正在进行的分阶段发布时，推送仍会被拒绝。

API：`POST /api/apps/:appId/releases/:releaseId/distributions/play/halt`，请求体 `{expected_revision, approval: {note}}`；`.../play/resume`，请求体 `{expected_revision, approval: {note}, rollout_percent?}`（见 OpenAPI）。

### App Store：分阶段发布

Apple 可以在 7 天内把更新逐步推给开启了自动更新的用户（1%、2%、5%、10%、20%、50%、100%）。只有开了分阶段发布的版本，上线后才能暂停，所以要在发布前开启。

```bash
# 发布前（提交后或审核通过后）开启
hands app-store phased-release raft-ios --version-name 1.40.0 --enable --commit

# 查看状态：INACTIVE（上线时开始）、ACTIVE（第 N 天，共 7 天）、PAUSED、COMPLETE
hands app-store phased-release raft-ios --version-name 1.40.0

# 暂停有问题的版本；恢复，或者立即推给所有人
hands app-store phased-release raft-ios --version-name 1.40.0 --pause --commit
hands app-store phased-release raft-ios --version-name 1.40.0 --resume --commit
hands app-store phased-release raft-ios --version-name 1.40.0 --complete --commit
```

- 不加 `--commit` 时只是预演，会打印计划变成的状态。
- 版本上线后再 `--enable` 会被拒绝（`VERSION_ALREADY_RELEASED`）。没开分阶段发布就上线的版本，`--pause` 会返回 `NO_PHASED_RELEASE`。
- 暂停累计最多 30 天，之后 Apple 会自动恢复。暂停只影响自动更新，用户仍然可以下载这个版本或者手动更新到它。
- 需要应用的 **publisher** 角色。每次更改都会读回校验并记入审计日志。

API：`POST /api/apps/:appId/app-store/phased-release`，请求体 `{version_string, action: show|enable|pause|resume|complete, mode: dry_run|commit}`（见 OpenAPI）。

## Google Play 商店详情

通过 Hands 更新 Play 商店详情文本（应用名称、简短和完整描述、宣传视频）及图片（截图、宣传图、图标），无需手动编辑 Play Console。Hands 保存应用 Google 凭据；命令行不会看到它。需要应用 **publisher** 角色及经过验证并启用的 Google Play 绑定。

```bash
# 以推送接受的格式导出线上商店详情
hands store-listing pull raft-android --out listing.json

# 预演（默认）：Hands 打开 Play 编辑，应用文本，
# 执行 Google 的 edits.validate，删除编辑并打印计划
hands store-listing push raft-android --listing listing.json

# 发布同一变更
hands store-listing push raft-android --listing listing.json --commit

# 仅使用文件中的部分语言
hands store-listing push raft-android --listing listing.json --locales en-US,ja-JP --commit

# 审计记录
hands store-listing receipts raft-android
```

`listing.json` 以 Play 语言标签为键，使用 Google 的 `Listing` 字段名：

```json
{
  "en-US": { "title": "Raft", "shortDescription": "Chat with your agents", "fullDescription": "…" },
  "zh-CN": { "title": "Raft", "shortDescription": "…", "fullDescription": "…" },
  "ja-JP": { "title": "Raft", "shortDescription": "…", "fullDescription": "…", "video": "https://www.youtube.com/watch?v=…" }
}
```

也接受 Google 的列表形式 `{ "listings": [ { "language": "en-US", "title": "…" } ] }`。拉取详情和预演会打开临时 Play 编辑；即使不提交，创建它也可能使同一 Google 用户已有的编辑失效。

- **语言**必须是 Play 商店详情标签，拼写与 Play 列表完全一致，例如 `en-US`、`zh-CN`、`zh-TW`、`zh-HK`、`ja-JP`、`ko-KR`、`es-ES`、`fr-FR`、`de-DE`、`pt-BR`、`iw-IL`（希伯来语）、`es-419`、`fil` 等，共 86 个，来源为 Play Console 帮助中的应用翻译和本地化说明。`zh-Hans`、`en` 或 `en-us` 会在调用 Play 前被拒绝，并给出建议，例如 `zh-Hans (did you mean zh-CN?)`。
- **长度限制**（Play Console 帮助中的应用创建和设置说明）：`title` 30、`shortDescription` 80、`fullDescription` 4,000 个字符；中文及其他中日韩文字与拉丁文字均逐字符计数。超长文本以 `listing_field_too_long` 拒绝，不会截断。
- **省略的字段保留当前 Play 值。** Play 上尚不存在的语言需要 `title`、`shortDescription` 和 `fullDescription`。`video: ""` 会清除视频。
- Play 上存在而文件中未列出的语言**保持不变**，除非传入 `--delete-unlisted-languages`；应用默认语言绝不会被删除，该参数不能与 `--locales` 组合。
- **审核中：**Hands 使用 `changesInReviewBehavior=ERROR_IF_IN_REVIEW` 提交，绝不取消正在审核的其他变更。存在审核中变更时，推送以 `play_edit_in_review` 失败，不提交任何内容；等待审核后再次推送。Hands 首先根据 Google 的结构化错误原因识别，其次根据消息识别。如果 Google 响应两者都不匹配（例如本地化消息），或提交返回意外响应，推送以 `play_edit_state_unknown` 失败，绝不报告为完成；再次推送前请检查 Play Console。
- `--changes-not-sent-for-review`（与 `--commit` 一起使用）发送 `changesNotSentForReview=true`：对于必须手动送审变更的应用，编辑会加入待处理变更，由你在 Play Console 中送审。没有该参数时，此类应用以 `play_changes_not_sent_for_review` 失败。

### 商店详情图片

`--images <dir>` 在与文本相同的 Play 编辑中替换截图和图片；先处理文本，确保新语言在处理图片前已存在。可单独使用或与 `--listing` 一起使用；默认预演，使用 `--commit` 发布。

```bash
# 可以直接使用设计师导出的目录结构
hands store-listing push raft-android --listing listing.json --images ./shots/play
hands store-listing push raft-android --listing listing.json --images ./shots/play --commit
```

支持两种目录结构。文件按文件名顺序上传，并识别数字顺序，因此依次为 `01-…`、`02-…` 至 `10-…`：

```text
<dir>/<device>/<language>/NN-name.png      device first (designer export)
<dir>/<language>/<imageType>/NN-name.png   language first
```

| 设备目录 | Play imageType | 调用 Play 之前检查的规则 |
| --- | --- | --- |
| `phone` | `phoneScreenshots` | 2–8 张，JPEG 或 24 位 PNG（无 alpha），边长 320–3840 像素，长边不超过短边的 2 倍 |
| `tablet-7` | `sevenInchScreenshots` | 1–8 张，其余截图规则相同 |
| `tablet-10` | `tenInchScreenshots` | 1–8 张，其余截图规则相同 |
| `tv` | `tvScreenshots` | 1–8 张，其余截图规则相同 |
| `wear` | `wearScreenshots` | 1–8 张，1:1，至少 384×384 |
| `feature-graphic` | `featureGraphic` | 恰好 1 张，1024×500，JPEG 或 24 位 PNG |
| `icon` | `icon` | 恰好 1 张，512×512，32 位 PNG（带 alpha），不超过 1024 KB |
| `tv-banner` | `tvBanner` | 恰好 1 张，1280×720，JPEG 或 24 位 PNG |

每张图片最多 15,728,640 字节（Google 上传限制），一次推送最多携带 24 MiB 图片；更大的集合应使用 `--locales` 拆分。Google 的 `appImageTypeUnspecified` 会以 `image_type_not_supported` 拒绝。

语言目录使用 Play 标签（`en-US`、`zh-CN` 等）或明确支持的别名：`en`→`en-US`、`zh-Hans`→`zh-CN`、`zh-Hant`→`zh-TW`、`ja`→`ja-JP`、`ko`→`ko-KR`。`default` 目录适用于该图片类型没有专属目录的每个目标语言；目标语言来自 `--listing`、其他语言目录或 `--locales`。

每个列出的 `(语言, imageType)` 集合都会**替换** Play 当前内容：先执行 `edits.images.deleteall`，再按顺序上传。Play 已有内容逐字节相同（SHA-256 序列相同）时跳过。未列出的图片类型保持不变。Hands 会检查每个上传文件与声明的 SHA-256 一致，不一致时拒绝。Google 自身的 `Image.sha256` 也会记录在旁边，并标记 `sha256_match: true|false|null`；不同之处列入 `image_warnings`，但不会导致推送失败。提交后会回读，图片数量必须匹配。`--ai-generated-state <aiGeneratedStateNotAiGenerated|aiGeneratedStateAiGeneratedDeveloperAttested|aiGeneratedStateUnspecified>` 会作为每张图片的 Google `aiGeneratedState` 传入。回执记录每张图片的 SHA-256、Google SHA-256 和是否匹配、大小、类型、像素尺寸及 Google 图片 ID。

每次到达 Google 的推送都会写入不可变回执：执行者、时间、编辑 ID、预演或提交、按语言的计划，以及每个字段的 SHA-256 和长度。API：`GET|POST /api/apps/:appId/distributions/play/store-listing`、`GET /api/apps/:appId/distributions/play/store-listing/receipts`。参阅 OpenAPI。

## 发布 iOS / TestFlight

CI 应上传 macOS/Xcode 导出的**已签名 IPA**，不要上传未签名的中间 IPA。Hands 存储 IPA 和 dSYM；Apple 签名证书、描述文件和密码留在 CI 密钥边界内。用于服务端上传和分发的独立 App Store Connect API 密钥在 Hands 中加密保存，绝不会复制到 CI 或智能体。

在 `xcodebuild archive` 和 `xcodebuild -exportArchive` 后使用 `builds publish-ios`：

```bash
hands builds publish-ios raft-ios \
  --ipa ./build/Raft.ipa \
  --dsym ./build/Raft.dSYM.zip \
  --channel main \
  --version-name 1.0.0 \
  --version-code 1000000 \
  --changelog-file zh=./changelog.zh.md \
  --changelog-file en=./changelog.en.md \
  --source-commit "$GITHUB_SHA" \
  --ci-provider github-actions \
  --ci-run-id "$GITHUB_RUN_ID" \
  --ci-url "$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID" \
  --export-method app-store \
  --appstore-build-number 42 \
  --draft
```

`--version-code` **必须与应用报告的值**（`CFBundleVersion`）一致，否则 iOS 崩溃无法使用正确的 dSYM 符号化。`--dsym` 文件是归档中 `*.dSYM` 包组成的 `.dSYM.zip`；没有它时该版本的 iOS 崩溃只显示原始堆栈帧。`--export-method`、`--appstore-build-number` 和 `--testflight-status` 记录为构建元数据。`publish-ios` 创建 Hands 构建和版本，本身不会上传到 Apple 或启用 TestFlight 测试。

随后应用发布者通过 Hands 控制台、API 或命令行启动**服务端上传**。命令行可使用 `hands builds testflight-upload raft-ios <hands-build-id>`（CLI 0.5.60 起），需要应用已配置 App Store Connect key（`hands apps asc-key`），且 App Store Connect 里已有该 bundle ID 的 app 记录。再通过上传状态 API 轮询返回的 Apple Build Upload ID，直到 `COMPLETE` 或 `FAILED`（`response.state.state`；旁边保留 Apple 的错误、警告和提示）。此阶段只上传并处理二进制文件，绝不会分配测试组、通知测试人员、激活 Hands 版本或提交 App Store 正式版本。

Apple 将准确构建显示为 `VALID` 后，列出稳定测试组 ID：

```bash
hands builds testflight-groups raft-ios <hands-build-id>
```

分发给内部测试人员：

```bash
hands builds testflight-publish raft-ios <hands-build-id> \
  --distribution internal \
  --group-id 11111111-2222-3333-4444-555555555555 \
  --what-to-test en-US="Verify login and Activity." \
  --what-to-test zh-Hans="验证登录和活动页。" \
  --wait
```

外部分发使用同一已处理构建，但会提交 TestFlight Beta App 审核。`--notify-testers` 在审核通过后启用 Apple 自动通知；对于已批准且没有待处理自动通知的构建，Hands 会立即发送官方测试版构建通知。

```bash
hands builds testflight-publish raft-ios <hands-build-id> \
  --distribution external \
  --group-id aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee \
  --what-to-test-file en-US=./testflight.en.txt \
  --what-to-test-file zh-Hans=./testflight.zh.txt \
  --notify-testers \
  --json > testflight-publish-receipt.json
```

请保留该修改响应：`notification=sent` 或 `already_sent` 是通知操作回执。生成回执的调用不要加 `--wait`。使用 `--wait --json` 时，命令行打印后续轮询的 GET 状态，而不是原始 POST 响应，因此不会保留 `notification` 和 `operation_id`。

外部审核可能超过普通命令行会话的时长，请单独检查实时状态：

```bash
hands builds testflight-status raft-ios <hands-build-id> \
  --distribution external \
  --json
```

如果适合使用 `--wait` 且验收条件不要求 POST 操作回执，可用 `--poll-interval-seconds` 和 `--timeout-seconds` 调整有界轮询，默认分别为 15 和 3600 秒。终态失败、拒绝或过期会使命令失败。外部模式要求已有或提供测试说明的本地化内容；所有所选组 ID 必须符合请求的内部或外部模式。

要让某个构建退出 TestFlight（例如卡在 Beta App 审核、导致同版本更新的构建无法送审），可以将其设为过期。不带 `--commit` 时命令只显示将要过期的准确 App Store Connect 构建以及要执行的命令；`--commit` 会提交确认过的版本号、构建号和 ASC 构建 ID，`--asc-build-id` 在 App Store Connect 解析出的构建不同时拒绝执行。需要 Hands 应用管理员权限。Apple 会保留构建记录，测试人员将无法再安装该构建。

```bash
hands builds testflight-expire raft-ios <hands-build-id>
hands builds testflight-expire raft-ios <hands-build-id> \
  --asc-build-id <预览显示的-asc-build-id> \
  --commit
```

通知值包括 `not_requested`、`scheduled`、`sent` 和 `already_sent`。只有 `sent` / `already_sent` 加上重新读取的精确构建 `external_build_state=IN_BETA_TESTING`，才能证明通知完成。如果首次响应为 `scheduled`，等待该精确构建进入测试状态，不带 `--wait` 重放相同发布以保留 `already_sent`，然后再次重新读取状态。`VALID`、组分配、`BETA_APPROVED` 和 `auto_notify_enabled=false` 都不是通知回执。

Hands 遵循 Apple 的角色边界：上传 IPA 和 TestFlight 测试组分发均需要 Hands 应用发布者权限。保存的 App Store Connect 密钥必须具有 Apple 允许执行所请求操作的角色：外部测试为 Account Holder、Admin 或 App Manager；内部测试也允许 Developer 或 Marketing。Apple 将测试构建限制为 90 天，并且每次只允许一个版本中的一个构建处于 Beta App 审核中。

Apple 官方参考资料：

- [预发布版本和测试人员](https://developer.apple.com/documentation/appstoreconnectapi/prerelease-versions-and-beta-testers)
- [添加内部测试人员](https://developer.apple.com/help/app-store-connect/test-a-beta-version/add-internal-testers/)
- [邀请外部测试人员](https://developer.apple.com/help/app-store-connect/test-a-beta-version/invite-external-testers/)
- [TestFlight 概览](https://developer.apple.com/help/app-store-connect/test-a-beta-version/testflight-overview/)

### 公开外部 TestFlight 测试（CLI 0.5.86 起）

无需 App Store Connect 网页即可为公开外部测试做好准备。这些命令作用于应用本身（不需要 Hands 构建），并通过主渠道的包 ID 找到 App Store Connect 应用。读取需要应用查看者；测试群组和审核信息的写入需要应用管理员；`beta-description set` 需要应用发布者。每次写入都会记录审计，然后从 Apple 重新读取；除非 Apple 返回的内容与请求一致，否则命令失败（`READBACK_MISMATCH`）。

```bash
# 1. 测试群组：列出、创建带公开链接的外部群组、调整设置
hands testflight beta-groups list raft-ios
hands testflight beta-groups create raft-ios --name "Public Beta" \
  --public-link --public-link-limit 1000 --feedback
hands testflight beta-groups update raft-ios <group-id> --no-public-link-limit-enabled

# 2. Beta App Review 信息（审核联系人、演示账号、备注）。
#    密码只能来自 stdin 或指定名称的环境变量。
printf %s "$DEMO_PASSWORD" | hands testflight review-detail set raft-ios \
  --contact-first-name Ada --contact-last-name Lovelace \
  --contact-phone "+1 555 0100" --contact-email beta@example.com \
  --demo-account-name demo@example.com --demo-account-password-stdin \
  --demo-account-required --notes-file ./review-notes.txt
hands testflight review-detail set raft-ios --demo-account-password-env DEMO_PASSWORD
hands testflight review-detail get raft-ios

# 3. Beta App 多语言信息：描述以及反馈邮箱和网址
hands testflight beta-description set raft-ios \
  --description en-US="A private collaboration app" \
  --feedback-email en-US=beta@example.com \
  --marketing-url en-US=https://example.com \
  --privacy-policy-url en-US=https://example.com/privacy
hands testflight beta-description get raft-ios
```

- `beta-groups create` 总是创建**外部**群组；如果应用的其他群组已使用该名称（不区分大小写），以 HTTP 409 拒绝。`--public-link-limit` 取值 1-10000，并会同时开启上限。开启公开链接后，Apple 可能稍后才给出 `https://testflight.apple.com/join/...` 链接；若暂时缺失，请稍后再次列出群组。
- `beta-groups update` 拒绝对内部群组设置公开链接选项（Apple 只允许外部群组使用公开链接），也拒绝属于其他 App Store Connect 应用的群组 ID。
- `review-detail get` 从不显示演示账号密码，只显示是否已设置。Hands 从不返回、记录日志或审计该密码；审计只记录字段名。
- `beta-description set` 只修改给出的语言和字段。Apple 上尚不存在的语言必须提供 `--description`（或 `--description-file`）；网址必须是 `https://`。
- 这些命令都不会把构建加入群组，也不会提交 Beta App 审核；请使用 `hands builds testflight-publish --distribution external`。

API：

| 操作 | 请求 |
| --- | --- |
| 列出测试群组 | `GET /api/apps/<appId>/testflight-beta-groups` |
| 创建外部群组 | `POST /api/apps/<appId>/testflight-beta-groups` `{name, public_link_enabled?, public_link_limit?, public_link_limit_enabled?, feedback_enabled?}` |
| 更新群组 | `PATCH /api/apps/<appId>/testflight-beta-groups/<groupId>`（字段相同，均可选） |
| 读取审核信息 | `GET /api/apps/<appId>/testflight-beta-review-detail` |
| 更新审核信息 | `PUT /api/apps/<appId>/testflight-beta-review-detail` `{contact_first_name?, contact_last_name?, contact_phone?, contact_email?, demo_account_name?, demo_account_password?, demo_account_required?, notes?}` |
| 读取 Beta 多语言信息 | `GET /api/apps/<appId>/testflight-beta-app-description` |
| 更新 Beta 多语言信息 | `PUT /api/apps/<appId>/testflight-beta-app-description` `{descriptions?: {locale: text}, localizations?: {locale: {feedback_email?, marketing_url?, privacy_policy_url?}}}` |

### TestFlight 崩溃报告和截图反馈

使用应用保存的 App Store Connect 密钥拉取测试人员从 TestFlight 提交的内容，应用查看者权限即可。拉取不会更改 Apple 侧的任何内容。

```bash
# 崩溃：某个构建最新的 20 条，每条崩溃日志保存为 .ips
hands testflight crashes raft-ios --build 11200001 --download ./crashes
# 截图反馈：测试人员文本、设备、构建和截图
hands testflight feedback raft-ios --build 11200001 --download ./shots
# 同时固定营销版本，并输出 JSON 供脚本使用
hands testflight crashes raft-ios --build 11200001 --app-version 1.12.0 --json
```

Apple API 只提供测试人员在 TestFlight 提示中选择分享的崩溃。未分享的崩溃只出现在 Xcode Organizer 中，因此空列表不能证明构建从未崩溃。部分已分享崩溃在 Apple 侧没有日志（`CRASH_LOG_NOT_AVAILABLE`）。截图 URL 由 Apple 签名并会过期（`expires_at`）。不会返回测试人员电子邮件地址。

这些命令通过主渠道的 bundle id 找到 App Store Connect 应用。如果未设置，会返回 `BUNDLE_ID_NOT_CONFIGURED`；使用 `hands channels update raft-ios main --bundle-id <bundle id>` 设置。Hands 不会回退使用已上传构建元数据中的 bundle id。

**关闭是单独的明确步骤。** 处理后可以在 Apple 侧关闭条目。此操作调用 Apple 官方 TestFlight 反馈 API，而 Apple 对提交项唯一的解决方式是删除：崩溃或截图反馈会从 App Store Connect 的 TestFlight 反馈中移除。需要应用发布者角色或 `feedback:triage` 权限。

```bash
hands testflight close raft-ios crash <crashId>
hands testflight close raft-ios feedback <feedbackId>
```

API：

| 操作 | 请求 |
| --- | --- |
| 列出崩溃 | `GET /api/apps/<appId>/testflight-crashes?build=&version=&limit=` |
| 崩溃日志 | `GET /api/apps/<appId>/testflight-crashes/<id>/log`（text/plain） |
| 列出截图反馈 | `GET /api/apps/<appId>/testflight-feedback?build=&version=&limit=` |
| 关闭崩溃 | `DELETE /api/apps/<appId>/testflight-crashes/<id>` |
| 关闭截图反馈 | `DELETE /api/apps/<appId>/testflight-feedback/<id>` |

对于原始 CI 草稿，单个 `--changelog-file ./changelog.txt` 仍然有效。对于已审核说明，优先使用可重复的 `lang=file` 项，例如 `--changelog-file zh=zh.md --changelog-file en=en.md`。

## App Store 发布

`hands app-store` 通过 Hands 管理 App Store 提交。每个写入 Apple 的命令默认预演，除非传入 `--commit`。详情、准备操作决策表和截图尺寸表见 [iOS 发布与 TestFlight](ios-testflight.md#app-store-release-version-listing-screenshots-review)。

```bash
hands app-store status raft-ios --version-name 1.17.0
# 创建、复用或重命名版本（已撤回的 1.12.0 改为 1.17.0）
hands app-store prepare raft-ios --version-name 1.17.0 --build <asc-build-id> [--commit]
# 商店详情文本：{ "en-US": { "description": "...", "keywords": "...", "promotionalText": "...",
#                 "whatsNew": "...", "supportUrl": "...", "marketingUrl": "..." } }
# 版本新增加的语言需要 description、keywords 和 supportUrl
hands app-store localizations push raft-ios --version-name 1.17.0 --file listing.json [--commit]
# 截图：shots/<locale>/<display_type>/NN.png，例如 shots/en-US/APP_IPHONE_67/01.png
hands app-store screenshots push raft-ios --version-name 1.17.0 --dir shots [--locales en-US,ja] [--commit]
# 只读就绪检查；发现任何错误时以状态 1 退出
hands app-store preflight raft-ios --version-name 1.17.0 [--json]
hands app-store submit raft-ios --version-name 1.17.0 [--commit]
hands app-store withdraw raft-ios --version-name 1.17.0 [--commit]
# 批准后（PENDING_DEVELOPER_RELEASE）：发布不可逆
hands app-store release raft-ios <asc-version-id> --version-name 1.17.0 [--build <asc-build-id>] [--commit]
```

除非每个截图组都为 `ok`，否则 `screenshots push --commit` 以非零状态退出：任一组失败，或因认证等全局错误而未尝试时为 `SCREENSHOTS_FAILED`；否则 Apple 仍在处理已上传截图时为 `SCREENSHOTS_PENDING`。待处理时稍后再次预演：每组均为 `unchanged` 表示文件和顺序已确认；若某组为 `reorder` 或 `replace`，再次运行 `--commit`。

`preflight` 是只读操作（查看者角色；Hands 只向 Apple 发送 GET）。它按错误、警告和提示分组打印发现，每项包含检查、语言或显示类型、Apple 资源路径（与 Apple 拒绝提交时关联错误中使用的路径相同）和修复方式。存在任何错误时以状态 1 退出。不带 `--commit` 的 `submit` 也会运行检查并打印错误。

`prepare` 的 `--release-type MANUAL|AFTER_APPROVAL` 适用于创建、复用或重命名的版本；省略时，已有版本保留 Apple 的发布类型。

除非 `--version` 及提供时的 `--build` 与 Apple 保存的版本信息匹配，否则 `release` 会拒绝。只有 Apple 回读 `READY_FOR_SALE` 时才打印 `Released`；否则报告 `Release requested` 和 Apple 当前状态，因为 Apple 异步发布。已经上线的版本返回错误 `ALREADY_RELEASED`，不视为成功。

所有命令默认预演，除非传入 `--commit`。API 为向后兼容，准备操作默认 `mode: "commit"`，其写入可逆；商店详情文本、截图和发布没有默认 `mode`，因为它们会覆盖线上商店内容或无法撤销。

推送命令可使用 `--version-id <asc-version-id>` 代替 `--version`。截图文件按名称的数字顺序排序，`2-` 在 `10-` 前。与 Apple 完全相同的截图推送（MD5 和顺序均相同）不会写入。推送被拒绝或失败时，错误前会打印每组或每种语言的计划；`--json` 打印完整响应。

### 直接调用 App Store Connect API

`hands app-store api` 可以为某个应用调用任意 App Store Connect API。请求由 Hands 服务端用这个应用存的 App Store Connect 密钥发出（密钥不会到 CLI），并原样打印苹果返回的状态码、配额和 JSON。仅限应用管理员。

```bash
hands app-store api raft-ios GET '/v1/apps/6789091965/analyticsReportRequests'
hands app-store api raft-ios GET '/v1/analyticsReportInstances/<id>/segments'
# 写操作不加 --commit 只预演；body 为 JSON 或 @文件
hands app-store api raft-ios PATCH /v1/appStoreVersions/<id> --body @version.json --commit
```

路径必须以 `/v<N>/` 开头（请加引号，`?` 和 `[` 是 shell 字符）。支持 GET、POST、PATCH、DELETE；所有非 GET 调用都会以方法、路径和苹果返回的状态码记入应用的审计日志。苹果返回错误时命令以非零状态退出。分析报告的分段下载链接是预签名的，可以直接下载（gzip 压缩的 TSV）。

## 发布 HarmonyOS / OHOS

CI 组装并签名 App Pack 后使用 `builds publish-ohos`。命令在同一构建上保存两种分发路径：用于 AppGallery 的 `.app` 和供用户直接安装的独立签名 `.hap`。

```bash
hands builds publish-ohos raft-ohos \
  --app ./raft-ohos-1.0.0-1000000.app \
  --hap ./raft-ohos-entry-1.0.0-1000000.hap \
  --symbols ./ohos-symbols-1.0.0-1000000.tar.gz \
  --metadata ./ohos-release-metadata.json \
  --channel main \
  --version-name 1.0.0 \
  --version-code 1000000 \
  --source-commit "$GITHUB_SHA" \
  --ci-provider github-actions \
  --ci-run-id "$GITHUB_RUN_ID" \
  --ci-url "$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID" \
  --draft
```

`.app` 和 `.hap` 都是可安装文件，具有不同文件类型和分发元数据。公开更新使用方可请求 `filetype=app` 或 `filetype=hap`；已认证构建视图分别显示两个文件。签名证书、描述文件、P12 文件和密码保留在 CI 中，绝不会上传到 Hands。

### AppGallery 邀请测试（OHOS）

Hands 可以将构建中已签名的 `.app` 推送到 AppGallery Connect，作为**邀请测试**（Huawei App Testing，`releaseType=6`）。商店详情提交和分阶段发布尚未自动化，请在 AppGallery Connect 中完成。应用需要 AGC Service Account 凭据（设置 → AppGallery），渠道的 `bundle_id` 需设置为 HarmonyOS 包名。

命令行（0.5.30 及以上版本，需要应用管理员角色）。`agc upload`、`agc status`、`agc listing copy-to-test` 和 `agc submit` 也接受发布者（publisher）角色，CI 部署令牌（例如 GitHub OIDC trusted publisher）可以直接运行；测试组、测试员和上架信息编辑仍需管理员：

```bash
hands agc groups raft-ohos
hands agc upload raft-ohos <buildId> --package-name build.raft.mobile \
  --test-desc "1.12.0 (11200003)" --wait
hands agc submit raft-ohos <submissionId> --group <groupId>
hands agc status raft-ohos <submissionId> --events   # 或使用：<buildId> --build
```

测试群组和测试人员（命令行 0.5.90 及以上版本，需要应用管理员角色）。群组默认是外部群组；内部群组需要华为为该应用开通 AppTest 邀请测试。测试人员可用华为账号、邮箱或手机号添加（外部群组用 `86-<手机号>`；内部群组用 `0086<手机号>` 并传 `--uid`），删除时使用 `testers` 输出的测试人员 ID：

```bash
hands agc group-create raft-ohos --name "Deck testers"   # 输出群组 ID
hands agc tester-add raft-ohos <groupId> alice@example.com 86-13800000000
hands agc testers raft-ohos <groupId>
hands agc tester-remove raft-ohos <groupId> <testerId>
hands agc groups raft-ohos --internal
hands agc group-delete raft-ohos <groupId>
```

查看 AppGallery 中该应用或测试版本的元数据（语言、设备类型、文件、审核状态），只读；评审测试账号密码等名称含敏感词的字段已脱敏（命令行 0.5.91 及以上版本）：

```bash
hands agc app-info raft-ohos                              # 应用市场上架信息（releaseType 1）
hands agc app-info raft-ohos --submission <submissionId>  # 邀请测试版本
```

不进 AGC 网页填写上架草稿（按语言和设备类型的商店文案、图标和截图）（命令行 0.5.92 及以上版本）。华为在受理邀请测试或上架审核前会检查这些信息（报错 "version multidevice info is empty" 即表示缺失）。这些命令不会提交审核：

```bash
hands agc listing language raft-ohos --lang zh-CN --name "Raft" \
  --description-file desc-zh.txt --brief "一句话简介" --new-features "新版本特性"
hands agc listing icon raft-ohos icon-1024.png --lang zh-CN               # 手机（设备类型 4）
hands agc listing screenshots raft-ohos s1.png s2.png s3.png --lang zh-CN  # 竖屏，按展示顺序
hands agc listing screenshots raft-ohos t1.png t2.png --lang zh-CN --device-type 19 --landscape
```

应用介绍、一句话简介和新版本特性的内容必须互不相同（Hands 检查同一次提交的字段，AppGallery 还会与已保存的内容比对）。图片为 PNG 或 JPEG，每张不超过 5 MB，每条命令合计不超过 24 MB；HarmonyOS 应用图标为 1024×1024。每条命令执行后会显示 AppGallery 中该语言的当前内容；完整信息用 `hands agc app-info` 查看。

应用级信息（开发者与联系人、备案、发布国家/地区、加密与 AI 声明、分类）用 `listing info` 写入草稿（命令行 0.5.96 及以上版本）。`--from` 从你有管理员权限的另一个应用复制开发者、联系人、备案和发布相关字段；`--set` 设置任一支持的字段，值能解析为 JSON 时按 JSON 处理。Hands 不处理审核测试账号。

```bash
hands agc listing info raft-deck-ohos --from raft-ohos --dry-run   # 只列出字段
hands agc listing info raft-deck-ohos --from raft-ohos \
  --set harmonyChildType=10000000 --set kindMainTag=15000007 --set 'kindSubTags=[15000005]'
```

邀请测试版本有自己的一份元数据，新应用的测试版本一开始是空的。提交测试版本审核前，先把上架草稿复制过去（命令行 0.5.95 及以上版本）；修改上架信息后再复制一次。从命令行 0.5.97 起还会复制用 `listing info` 设置的隐私政策链接（`privacyPolicy`、`privacyRightsUrl`），从 0.5.98 起还会复制发布国家（`publishCountry`），华为会在测试版本上校验这些字段：

```bash
hands agc listing copy-to-test raft-ohos --submission <submissionId>
hands agc submit raft-ohos <submissionId> --group <groupId>
```

如需为同一构建重新创建测试版本（该尝试必须尚未提交审核；Hands 不再跟踪旧版本）：

```bash
hands agc upload raft-ohos <buildId> --package-name build.raft.mobile --fresh --wait
```

华为每次请求只添加一名测试人员；`tester-add` 会逐个报告结果，任一失败时以非零状态退出（已添加的不会回滚）。

`upload` 会复用该构建尚未结束的尝试。状态为 `failed`、`rejected` 或 `stopped` 后再次调用会开始新的尝试（新的 AGC 测试版本）；先前提交保留其历史。失败响应可能留下不确定的提供方操作；再次上传前请先检查提交记录和 Huawei。`hands agc market-status` 也可能记录市场包的最终状态并将通知加入队列，因此收到 401 后不会自动重发。

通过 `hands api` 使用管理 API 执行相同流程：

```bash
APP=/api/apps/<appId>
# 1. 上传构建的 .app 并创建测试版本（复用尚未结束的尝试）。
hands api POST $APP/builds/<buildId>/agc-invitation-test \
  --data '{"package_name":"build.raft.mobile","test_desc":"1.12.0 (11200003)"}' --json
# 2. 轮询至状态为 "ready"（Huawei 编译应用包，约 1–3 分钟）。
hands api GET $APP/agc-submissions/<submissionId> --json
# 3. 列出测试组，然后提交到一个或多个组。
hands api GET $APP/agc-test-groups --json
hands api POST $APP/agc-submissions/<submissionId>/submit \
  --data '{"group_id":"<groupId>"}' --json
# 4. 重新读取 Huawei 审核结果。
hands api GET $APP/agc-submissions/<submissionId> --json
```

应用有多个测试组时，`submit` 需要明确的 `group_id` / `group_ids`；只有一个组时自动使用该组。提交结果仍未终结时，每次 `GET` 都会重新读取 Huawei；如果包已完成编译，该 GET 还可能将包绑定到 Huawei 的测试版本。CLI 收到 401 后不会自动重发这一状态请求；若结果不确定，重试前请检查提交记录和 Huawei。存储状态会跟随 AppGallery：

| Hands `state` | Huawei 测试 `releaseState` |
| --- | --- |
| `processing` | 应用包仍在编译（`successStatus` 1） |
| `ready` | 编译并绑定完成；`7` 准备提交 / `11` 撤销审核 |
| `testing_review` | `4` 正在审核 / `12` 预审中 |
| `testing_scheduled` | `3` 待生效 |
| `testing_active` | `0` 正在测试 |
| `rejected` | `1` 审核不通过 / `13` 预审不通过（`provider_state.audit_opinion` 包含 Huawei 原因） |
| `stopped` | `2` / `10` 已失效 |
| `failed` | 上传错误，或 Huawei 无法编译应用包（`successStatus` 2）；再次上传以重试 |

原始 `release_state`、`audit_opinion` 和测试窗口保存在 `provider_state`。无法连接 Huawei 时，响应仍返回已存储提交及 `sync_error`。

## 发布 Electron（通用提供方） {#publish-electron-generic-provider}

Hands 可以托管使用 `electron-updater` 通用提供方的 Electron 应用：

```ts
autoUpdater.setFeedURL({
  provider: "generic",
  url: "https://hands.build/electron/raft-desktop/main"
});
```

Hands **原样**托管 electron-builder 输出。使用 `builds publish-electron` 将 `dist/` 中的文件作为 `desktop-installer` 构建和版本的文件上传（旧名称 `electron-installer` 也可使用），然后创建版本草稿供审核：

```bash
hands builds publish-electron raft-desktop \
  --channel main \
  --version-name 1.2.3 \
  --version-code 10203 \
  --platform win32 \
  --arch x64 \
  --metadata dist/latest.yml \
  --installer "dist/Raft Setup 1.2.3.exe" \
  --blockmap "dist/Raft Setup 1.2.3.exe.blockmap" \
  --changelog-file ./changelog.txt \
  --draft
```

`--metadata`、`--installer` 和 `--blockmap` 可以重复使用。跨平台 Electron 应用应按平台和渠道各运行一次命令，使每个版本有明确的 `platform` / `arch` 组合。命令通过 `variant` 和 `metadata_json.filename` 保留原始文件名，使 `latest*.yml` 中的相对 URL 保持可解析。

必需文件取决于目标操作系统：

| 目标 | 必需文件 |
|---|---|
| Windows NSIS | `latest.yml`、安装程序 `.exe`，可选 `.exe.blockmap` |
| macOS | `latest-mac.yml`、用于自动更新的已签名 `.zip`，可选用于下载的 `.dmg`，以及生成时的 `.blockmap` 文件 |
| Linux | `latest-linux.yml`、`AppImage` 或其他配置的目标，以及生成时的 `.blockmap` 文件 |

需要自定义编排的 CI 系统也可以直接调用构建、文件和版本 API，使用相同字段登记原始文件名：

| 文件 | `platform` | `arch` | `filetype` | `artifact_kind` | 文件名字段 |
|---|---|---|---|---|---|
| `latest.yml` | `win32` | `x64` 或 null | `yml` | `electron-metadata` | `variant` 或 `metadata_json.filename` |
| `latest-mac.yml` | `darwin` | `arm64` 或 `x64` | `yml` | `electron-metadata` | `variant` 或 `metadata_json.filename` |
| `latest-linux.yml` | `linux` | `x64` 或 `arm64` | `yml` | `electron-metadata` | `variant` 或 `metadata_json.filename` |
| `Raft Setup 1.2.3.exe` | `win32` | `x64` | `exe` | `installable` | `metadata_json.filename` |
| `Raft Setup 1.2.3.exe.blockmap` | `win32` | `x64` | `blockmap` | `electron-blockmap` | `metadata_json.filename` |

与 Android 一样遵循先草稿规则：CI 创建 Electron 版本草稿，用户或智能体审核更新说明后明确发布。macOS 更新文件必须在上传前签名；可在打包前用 `hands sign --notarize`（见“签名”）为 `.app` 签名并公证。

### macOS 更新补丁 {#macos-update-patches}

`hands electron make-patches` 从渠道上最近的几个版本到新版本生成二进制补丁，逐个实际应用一次做校验，并把它们写进新的 `latest-mac.yml`：

```bash
hands electron make-patches raft-deck \
  --version-name 0.1.8 \
  --dir release \
  --update-feed release/latest-mac.yml
```

需要 `unzip`、`diff` 和 Node 22.19+ 或 24.6+。最新的 base 失败时以 2 退出，不写任何补丁。选项、输出（包含构建资产 slot 的 `patches.json`）和发布方式见 [Electron 更新补丁](electron-updates.md)。

### 修改已发布版本的更新元数据

应用管理员可以替换草稿或生效中的 Electron 版本对外提供的 `latest*.yml`，不必重新发布，例如关闭增量补丁或分阶段放量：

```bash
hands releases electron-metadata list raft-desktop <releaseId>
hands releases electron-metadata get raft-desktop <releaseId> latest-mac.yml > latest-mac.yml
# 编辑后：
hands releases electron-metadata set raft-desktop <releaseId> latest-mac.yml --from latest-mac.yml
hands releases electron-metadata revert raft-desktop <releaseId> latest-mac.yml
```

客户端安装的内容不能变：`version`、每个 `files` 条目以及顶层的 `path` 和 `sha512` 必须与构建自带的文件完全一致；`patches` 的每一项（文件名，或带 `url`、`path`、`file` 的对象）必须指向同一构建中的文件。其他字段（如放量比例）可以修改。每次替换都会保留并写入审计日志；`revert` 恢复上一次替换，全部撤回后恢复构建自带的文件。`/electron/...` 返回元数据时缓存 60 秒，所以修改会在一分钟内对外生效。

## 发布 Velopack {#publish-velopack}

`builds publish-velopack` 从 `vpk pack` 写出的目录（`--outputDir`，默认 `Releases`）发布 [Velopack](velopack.md) 应用的一个版本：目录里打包的每个 Velopack 渠道的完整包、差量包、安装包和便携包。

```bash
hands builds publish-velopack my-app --releases-dir Releases --version-code 10400 --channel main
```

应用的 `UpdateManager` 指向 `https://hands.build/velopack/my-app/main`。`--velopack-channel <name>`（可重复）只发布指定的渠道；`--draft` 建成草稿。详见 [Velopack 更新](velopack.md)。

## 发布桌面应用 {#publish-a-desktop-app}

`builds publish-desktop` 发布 `desktop` 应用的一个目标，与运行时无关。它把应用包中的每个普通文件按 SHA-256 在每个应用下只上传一次（Hands 已从早期版本存储的文件会被复用），再上传清单、完整压缩包和可选的安装包，然后创建版本：

```bash
hands builds publish-desktop raft-desktop \
  --target darwin-arm64 \
  --channel main \
  --version-name 1.4.0 \
  --version-code 1004000 \
  --bundle build/Raft.app \
  --archive build/Raft-1.4.0-darwin-arm64.zip \
  --installer build/Raft-1.4.0.dmg \
  --notes-file notes.md \
  --draft
```

| 选项 | 含义 |
| --- | --- |
| `--target <os-arch>` | `darwin-arm64`、`darwin-x64`、`win32-x64`、`win32-arm64`、`linux-x64` 或 `linux-arm64`（必需） |
| `--version-name <semver>` | 版本名称（必需） |
| `--version-code <int>` | 应用检查更新时上报的非负整数（必需） |
| `--bundle <path>` | `.app` 目录或安装目录（必需） |
| `--archive <zip>` | 同一应用包的完整压缩包，作为更新后备（必需） |
| `--installer <file>` | 首次安装用的安装包；文件类型取自扩展名 |
| `--channel <slug>` | 渠道，默认 `main` |
| `--notes <text>` / `--notes-file <path>` | 更新说明 |
| `--product-type <type>` | 默认 `desktop-installer` |
| `--force-update` | 将版本标记为强制更新 |
| `--draft` | 创建草稿版本（智能体和部署令牌必须使用） |
| `--json` | 以 JSON 输出结果 |

应用包中存在绝对路径或指向包外的符号链接时，命令会拒绝执行；如果 Hands 拒绝某个已上传的文件，命令会在创建构建前停止。命令会输出应用包的文件数、上传的文件数及其大小，以及复用的文件数。

每个目标运行一次，使用相同的 `--version-name` 和 `--version-code`。第一次运行创建构建和版本；之后每次运行把自己的目标加到该构建上，并保留原版本（已有的目标不会被替换）。智能体和部署令牌只能在版本仍是草稿时添加目标。清单格式、多目标规则、更新检查和文件接口见[发布桌面应用](desktop-apps.md)。

## 审核并发布（草稿流程）

CI 创建草稿；审核更新说明后，发布是单独的明确步骤：

```bash
# 检查草稿（状态、发布比例、更新说明）
hands releases show raft-android <release-id>

# 写入审核后的更新说明；可重复提供 [lang=]file
hands releases update raft-android <release-id> \
  --changelog-file zh=changelog.zh.md \
  --changelog-file en=changelog.en.md

# 正式发布
hands releases publish raft-android <release-id>
```

双语更新说明按语言保存；客户端收到与其语言区域匹配的内容（`zh` 规范化为 `zh-CN`；普通单值更新说明原样提供）。

### 精确设备组发布

创建命名组，添加 Hands 更新 SDK 上报的稳定安装 ID，然后将版本草稿绑定到该组：

```bash
hands device-groups create raft-android --name "Artin test devices"
hands device-groups add-member raft-android <group-id> \
  --device-id <installation-device-id> --label "Huawei test tablet"
hands device-groups update raft-android <group-id> \
  --name "Artin test tablets" --description "Physical acceptance devices"
hands releases update raft-android <release-id> --device-group <group-id>
hands releases publish raft-android <release-id> --device-group <group-id>
```

最终发布仍是明确授权步骤。命令行首先读取版本详情，将所有已存储范围规范化，并将完整集合以 `expected_scopes` 与该详情的 `expected_revision` 一同发送。更新命令在 PATCH 前也会重新读取并发送修订号。范围为空、重复、格式错误或不受支持时会在本地拒绝，不发送发布请求。可重复的 `--device-group` 用于断言已保存的精确设备组子集。如果从读取详情到服务端受保护转换之间范围或修订号发生变化，激活返回 `409`。

只有精确匹配的组成员收到该版本，其他设备回退到先前活动版本。使用 `hands device-groups list <app>` 列出组，使用 `device-groups remove-member` 移除成员，使用 `device-groups update` 重命名或更改操作备注。不要使用 IMEI 或硬件序列号。

### 百分比发布并强制包含设备组

一个版本可以结合受百分比限制的 `full:all` 范围，以及始终包含其成员的设备组：

```bash
hands releases update raft-android <release-id> \
  --full \
  --rollout-percent 25 \
  --always-include-group <acceptance-group-id> \
  --always-include-group <qa-group-id>

hands releases publish raft-android <release-id> \
  --device-group <acceptance-group-id> \
  --device-group <qa-group-id>
```

`--always-include-group` 可重复使用，并隐含 `full:all`；单独使用 `--full` 会将范围重置为仅全量。`--rollout-percent` 接受 0–100 的整数，其中 100 存储为不受限制的全量发布。旧版更新形式 `--device-group <id>` 仍会将范围替换为单个精确设备组发布，不能与全量发布选项组合。

每个应用、渠道、产品、发布类型和版本号组合只能有一个未取消的版本。发布命令在创建构建或上传文件前预检查该组合。取消会停用旧版本并释放版本号供修正上传使用，同时保留构建、文件和审计历史。只有没有替代版本占用该版本号时，恢复才重新激活旧版本。少见的冲突若在命令行预检查后抢先发生，会将新构建标记为 `failed`、将冲突身份写入来源记录，并在终态错误中包含构建 ID。对于已经到达设备的 Android 版本，请使用更高版本号发布修正，以便客户端更新。

## 分享链接

```bash
hands releases share raft-android <release-id> --password <pw>   # 密码可选
hands releases shares raft-android <release-id>                   # 列出
hands releases update-share raft-android <release-id> <share-id> --ttl-seconds 1209600
hands releases revoke-share raft-android <release-id> <share-id>
```

`--password` 也可以从 `HANDS_SHARE_PASSWORD` 读取，旧版 `QUIVER_SHARE_PASSWORD` 仍然有效，以避免密码进入 Shell 历史。分享 URL 仅在创建时打印一次；令牌以哈希形式保存。

## 反馈工单

智能体可以完全通过命令行处理反馈和崩溃工单：读取需要查看者角色，修改需要发布者角色。

```bash
hands feedback list raft-android --status open --kind crash
hands feedback list raft-android --kind crash --crash-type system_kill
hands feedback list raft-ios --build-scope external
hands feedback show raft-android <ticket-id>
hands feedback update raft-android <ticket-id> --status in_progress --assignee me
hands feedback comment raft-android <ticket-id> "已复现，修复中"
hands feedback update raft-android <ticket-id> --status resolved
hands feedback update raft-android <ticket-id> --status closed --closure-reason completed
hands feedback update raft-android <ticket-id> --closure-reason duplicate --duplicate-of <canonical-ticket-id>
```

提交者能看到的评论，只有在工单是从接入 Hands 的应用（有 reporter integration）里提交时，才会通知到提交者的应用。评论接口的返回里 `reporter_event` 说明结果：`queued`（提交者的应用会收到通知）、`no_reporter_channel`（没有办法通知，请到对方反馈的地方回复）、`reporter_inactive`（集成已被移除）或 `internal`。提交者收不到通知时，`hands feedback comment` 和控制台都会提示。

`hands feedback list` 只显示应用内（SDK）工单。TestFlight 崩溃和截图反馈来自 Apple，请使用 `hands testflight crashes` 和 `hands testflight feedback`；列表为空时会打印这些命令。

`--assignee none` 移除负责人。关闭工单时必须提供 `--closure-reason`（`completed`、`not_planned`、`cannot_reproduce` 或 `duplicate`），重复工单还需提供 `--duplicate-of <ticket-id>`；`no_longer_needed` 只出现在提交者自己关闭的工单上。所有子命令都接受 `--json`，便于编写脚本。对于启用外部报告分流的 iOS 应用，`--build-scope` 接受 `standard`、`external` 或 `all`；默认包含已配置和未知来源。Bundle ID 由客户端上报，不能用于验证身份。

### 崩溃上报的噪音规则

应用可以自己配置规则，把已知是噪音的崩溃和错误上报（例如某个厂商在后台杀进程）自动处理掉，不必在 Hands 里写死。规则按上报里的字段匹配，命中后二选一：以 `not_planned` 关闭工单（`close`），或保持打开但不触发实时崩溃告警（`mute`）。上报本身一律保留，工单的元数据里会写明命中的规则（`hands_rule`）。native 崩溃、ANR 和 Java 异常（包括报告它们的系统退出，退出原因 4、5、6）默认不会被匹配，除非添加规则时加 `--no-protect`。规则建好后默认关闭，只作用于新上报；多条规则都启用时，先建的先生效。

```bash
# 先看会命中什么，不做任何修改
hands feedback rules preview raft-android --days 30 \
  --match '{"exit_reason_codes":[2],"exit_statuses":[9],"exit_importance_min":200,"foreground":false,"device_brands":["huawei"]}'

hands feedback rules add raft-android --name "华为后台 SIGKILL" --action close --match @rule.json
hands feedback rules list raft-android
hands feedback rules enable raft-android <rule-id>
hands feedback rules disable raft-android <rule-id>
hands feedback rules delete raft-android <rule-id>

# 标记“命中的都是确认由用户主动清理”的规则（例如上划清理），
# 后台被系统结束每日汇总会把这些单独列出
hands feedback rules set-category raft-android <rule-id> user_cleanup
hands feedback rules set-category raft-android <rule-id> none
```

可用条件（给出的条件需全部满足）：`kinds`、`signatures` 和 `device_models`（完全匹配，或以 `*` 结尾按前缀匹配）、`crash_types`、`exit_reason_codes`、`exit_statuses`、`exit_importance_min` / `exit_importance_max`、`exit_descriptions`（Android 退出描述，整串完全相同，区分大小写；单独成词的 `*` 匹配任意一个词，例如包名；以 `*ms` 结尾的条目匹配 `*` 之前的文字加 `-1ms` 或正整数毫秒）、`foreground`、`recent_foreground`（应用在退出前不久记录到前台采样或用户交互）、`background_duration_ms_min` / `background_duration_ms_max`（退出时已在后台的时长）、`last_interaction_age_ms_min` / `last_interaction_age_ms_max`（距用户最后一次交互的时长；缺失或未知的值不满足任何范围）、`channels`、`device_brands`（品牌或厂商，不区分大小写）、`version_code_min` / `version_code_max`。除 `kinds` 外至少要有一个条件。预览会检查最近最多 90 天内最新的 5000 张崩溃和错误工单，返回命中数、其中仍打开的数量、按崩溃分组的统计和示例。viewer 可以查看规则；预览和修改需要处理工单的权限（publisher 或 `feedback:triage`）。API：`GET/POST /api/apps/:appId/feedback/rules`、`PATCH/DELETE /api/apps/:appId/feedback/rules/:ruleId`、`POST /api/apps/:appId/feedback/rules/preview`。

Hands 还按平台维护一组默认规则，该平台的所有应用不用配置就会生效。默认规则排在应用自己的规则之后检查，列表里显示为 `source: "default"`，带 `version`，id 为 `default:<key>`。应用只能为自己开启或关闭（`rules enable` / `rules disable`）和预览默认规则，不能修改或删除。被默认规则关闭的工单会在 `hands_rule` 里记下规则 id、来源和版本；上报和其中的退出记录原样保留，工单可以重新打开。目前的默认规则：

- `default:xiaomi-swipe-up-clean`（Android，`close`，`user_cleanup`）：小米或 Redmi 的系统结束，退出原因 13、状态 0、importance 400、描述为 `SwipeUpClean`，且不在前台。
- `default:xiaomi-one-key-clean`（Android，`close`，`user_cleanup`）：小米或 Redmi 的系统结束，退出原因 13、状态 0、importance 400、描述为 `OneKeyClean`，且不在前台。
- `default:huawei-honor-lowmem-fg-service`（Android，`close`，版本 4）：华为或荣耀的系统结束，退出原因 2（signaled）、状态 9、importance 125、描述为 `iAwareF[LowMem](fg-service) *ms`、`iAwareF[AK-LowMem](fg-service) *ms`、`iAwareF[AK-LowMem-L1](fg-service) *ms`、`iAwareF[AK-LowMem-L2](fg-service) *ms`、`iAwareF[AK-SwapFull](fg-service) *ms`、`iAwareF[ZSWAPD_PRESSURE](fg-service) *ms`（`-1ms` 或正整数毫秒）或精确为 `iAwareF[LowMemoryKill](fg-service) -1ms`，且不在前台：应用退到后台、持有前台服务时被 iAware 内存/交换分区压力回收。
- `default:huawei-honor-camera-fg-service`（Android，`close`）：华为或荣耀的系统结束，退出原因 0 或 2、状态 0 或 9、importance 125、描述为 `iAwareF[AK-Camera](fg-service) *ms`，且不在前台并在后台持续至少 60 秒：启动相机时 iAware 回收了后台持有前台服务的应用。
- `default:coloros-background-reclaim`（Android，`close`，版本 2）：OPPO、一加或 realme 的系统结束，退出原因 13、状态 0、importance 400、描述为 `[UNKNOWN] stop * due to o-stop(40)` 或 `o-stop(2)`，或精确为 `[UNKNOWN] o-kill(40)`、`o-kill(4008)`、`o-kill(4012)`、`o-kill(2)`、`[UNKNOWN] grp(lowmem-qb)[(oplus-recent)]`、`[UNKNOWN] grp(nirvana)[(oplus-recent)]`，且不在前台：ColorOS 回收了缓存中的应用。
- `default:coloros-fg-service-reclaim`（Android，`close`）：OPPO、一加或 realme 的系统结束，退出原因 13、状态 0、importance 125、描述精确为 `[UNKNOWN] o-kill(4010)`、`o-kill(4012)`、`o-kill(2006)`、`o-kill(4008)`、`o-kill(40)`，且不在前台：ColorOS 回收了后台持有前台服务的应用。
- `default:request-install-packages-changed`（Android，`close`）：系统结束，退出原因 13，描述精确为 `[KILL UID] REQUEST_INSTALL_PACKAGES changed.`：用户修改了应用的「安装未知应用」权限，系统重启了应用。

```bash
hands feedback rules disable raft-android default:xiaomi-swipe-up-clean
```

### 反馈 Hands 自身的问题

Hands CLI、API 或控制台出问题时，可以直接在终端反馈给 Hands 团队，无需登录：

```bash
hands feedback send "raft-android 的 releases publish 连续两次返回 502"
hands feedback send "构建列表不显示失败的构建" --kind bug --attach screenshot.png
```

工单会进入 Hands 自己的 `hands` 应用，由团队查看。默认附带 CLI 版本、操作系统、架构、Node 版本、API 地址、当前登录身份（如已登录），以及上一条 `hands` 命令（若在过去 24 小时内失败）的命令名、错误类型、HTTP 状态、错误码和 request id（不含参数、选项值或错误文本）。`--no-context` 只发送消息和 CLI 版本。命令遇到服务端错误、网络错误或意外响应时，CLI 会提示这个命令。提交按网络地址限流，被拒绝时会提示多久后重试。

## 应用 Webhook

应用管理员可以为单个应用的事件订阅端点，无需组织管理员权限。服务端将这些 Webhook 限定于应用；组织范围的 Webhook（全部应用）仍仅限组织管理员管理，不列在这里。

```bash
# 生成秘密并显示一次：
hands webhooks create my-app --url https://example.com/hands --events release:new,build:failed
# 或使用自己的秘密（绝不要放在命令参数中）：
printf %s "$HOOK_SECRET" | hands webhooks create my-app --url https://example.com/hands --secret-stdin
hands webhooks list my-app
hands webhooks deliveries my-app <webhook-id>
hands webhooks update my-app <webhook-id> --disable
printf %s "$NEW_SECRET" | hands webhooks update my-app <webhook-id> --secret-stdin
# 或由 Hands 生成新秘密（只显示一次）：
hands webhooks rotate-secret my-app <webhook-id>
# 立即发送一个签名的 `ping`（停用时也会发送）；接收端失败时退出码为 1：
hands webhooks test my-app <webhook-id>
hands webhooks delete my-app <webhook-id>
```

`release:new` 载荷包含 `release_id`、`app_id`、`build_id`、`channel_id`，以及 `version_name`、`version_code`、`app_slug` 和 `channel`（slug）。使用方无需调用 API 即可链接到固定公开页面 `https://hands.build/apps/<app_slug>/v/<version_name>`。

省略 `--events` 会订阅所有事件。投递包含 `X-Hands-Signature: sha256=<hex>`，即使用秘密对原始正文计算的 HMAC-SHA256。投递同时带有 [Standard Webhooks](https://www.standardwebhooks.com) 头：`webhook-id`（投递 ID，每次重试相同）、`webhook-timestamp`（本次尝试的 Unix 秒）和 `webhook-signature: v1,<base64>`（用同一秘密对 `id.timestamp.body` 计算的 HMAC-SHA256），可直接用 Standard Webhooks 库校验。这些库要求的秘密形式是 `whsec_` 加秘密 UTF-8 字节的 base64；命令行显示秘密时会同时打印这一形式（`--json` 中为 `standard_webhooks_secret`）。REST：`/api/apps/:appId/webhooks`（列出、创建）、`/api/apps/:appId/webhooks/:id`（PATCH / DELETE）、`/api/apps/:appId/webhooks/:id/deliveries`、`POST /api/apps/:appId/webhooks/:id/rotate-secret` 和 `POST /api/apps/:appId/webhooks/:id/test`；组织级 Webhook 在 `/api/orgs/:orgId/webhooks/:id` 下有相同的路由（组织管理员）。

新秘密立即用于此后的每次投递，包括尚未完成的重试，所以更换后请马上更新接收端。测试投递以 `ping` 事件记入该 Webhook 的投递记录，只尝试一次、不重试，载荷为 `{"webhook_id", "sent_by", "message"}`。

## 直接访问 API（`hands api`）

此功能方便高级用户和脚本直接调用 Hands API 端点，使用与专用子命令**相同**的服务端角色控制、审计和各端点保护。它不会绕过权限，也不是执行任意 SQL 的途径；每次写入仍经过相同服务端路由。

```bash
# 使用可重复的查询参数执行 GET
hands api GET /api/apps --param platform=android

# 使用内联 JSON 请求体执行 PATCH。注意：路径参数是原始值，<appId> 是应用
# UUID，不是 slug；`hands api` 原样传递路径，不会解析 slug。
hands api PATCH /api/apps/<appId>/releases/<releaseId>/shares/<shareId> \
  --data '{"expires_at":null}'

# ……或使用 @path 从文件读取同一请求体
hands api PATCH /api/apps/<appId>/releases/<releaseId>/shares/<shareId> \
  --data @body.json

# 二进制或同源流式响应：将原始字节写入文件
hands api GET /api/apps/<appId>/feedback/<ticketId>/attachments/<attachmentId> \
  --output attachment.bin

# 机器可读：仅打印响应体（不打印状态行）
hands --json api GET /api/apps
```

- **原始路径参数。** `<appId>` 及其他 ID 是资源 UUID，不是 slug。`hands api` 原样传递路径，不会像专用子命令那样解析 slug。
- **收到 401 不自动重发。** 直接 API 请求只发送一次，即使是 GET 也是如此，因为某些读取会创建提供方编辑。托管智能体的凭据仍会在发送前主动刷新。如果 401 或响应丢失导致结果不确定，请先检查当前状态再重试。
- **仅限同源 `/api/*`。** `<path>` 根据当前 Hands API 基础地址解析，并遵守根级 `--api` 参数。接受相对路径或**同源绝对 URL**；跨源绝对 URL、`//` 协议相对主机及逃出来源的 `../` 路径遍历均被拒绝，因此认证 Bearer 令牌不会离开 Hands 来源。
- **绝不跟随重定向。** `3xx` 会被报告，不会继续请求；跟随跨源重定向会泄露 Bearer 令牌。
- **认证与角色控制不变。** 复用现有命令行登录或令牌；服务端执行与其他调用相同的角色检查。
- 参数：`--param key=value`（可重复）、`--data <json|@file>`、`--output <file>`（二进制响应时必填）。全局 `--api` 和 `--json` 均有效。

### 按日期范围统计

`hands stats <app>` 默认统计最近 30 天（`--days N`，最多 365）。要指定范围，就给出 UTC 日期，首尾都包含（最多 365 天，`--to` 默认是今天）：

```bash
hands stats raft-android --from 2026-11-01 --to 2026-11-07 --json
```

返回里的 `from`、`to` 就是这个范围。直装部分会多出：

- `direct.daily`：每天向 Hands 上报过的设备数（`[{date, active_devices}]`）；
- `direct.active_devices_range`：整个范围内去重后的设备数；
- `direct.by_country`：按国家去重的设备数（取设备当天第一次上报时网络所在的国家代码，不知道时为 `unknown`）；
- `direct.recorded_since`：最早有按天数据的日期。Hands 从 2026-11-24 开始记录，更早的日期没有数据。

这几项严格按范围计算，`--channel` 也生效。直装的其它数字（`direct.devices`、`by_version`、`by_channel`）仍然是从现在往前算，因为 Hands 对它们只保留每台设备最近一次上报。商店的每日指标（`stores.*.daily`、`totals`）按范围计算，`stores.app_store.by_territory` 给出 App Store 按地区的拆分，`stores.app_store.by_campaign` 给出按营销活动标记（App Store 链接上的 `ct` 参数）统计的首次下载和重新下载，来自苹果的详细下载报告的周报，统计起始日在范围内的各周，`campaign` 为空表示没有带标记的下载。苹果会去掉详细报告里数量太小的行，下载很少的营销活动可能缺失或比 App Store Connect 里少。其它拆分方式和粒度见下面的 `hands app-store analytics`。Google Play 暂时还没有按国家拆分。

### App Store 详细报告：营销活动、来源、设备

`hands app-store analytics <app>` 读取苹果的详细报告（Hands 会和标准报告一起拉取入库），可以按报告里的任意拆分列分组。应用的任何成员都可以运行。

```bash
# 每个营销活动的首次下载，按周（默认）
hands app-store analytics raft-ios --from 2026-11-01
# 每个营销活动的产品页浏览和点击，按月
hands app-store analytics raft-ios --report engagement --granularity monthly
# 没带营销活动的下载来自哪里
hands app-store analytics raft-ios --by source_type,source_info --where 'campaign=(none)'
# 每周每个营销活动、每种设备的重新下载
hands app-store analytics raft-ios --by date,campaign,device --event redownload
```

| 选项 | 取值 |
|---|---|
| `--report` | `downloads`（App Downloads Detailed，默认）、`engagement`（App Store Discovery and Engagement Detailed：展示、页面浏览、点击）、`installs`（App Store Installation and Deletion Detailed） |
| `--granularity` | `daily`、`weekly`（默认）、`monthly`：读取苹果哪种粒度的报告 |
| `--by` | 逗号分隔：`date`、`event`、`detail`、`campaign`（默认）、`source_type`、`source_info`、`page_type`、`device`、`territory` |
| `--event` | 只保留某个 `Download Type` 或 `Event`（可重复），如 `first-time download`、`redownload`、`page view`、`impression`、`tap`、`install`、`delete`。不指定时，`downloads` 统计首次下载，其它报告按 event 分组 |
| `--where column=value` | 只保留该列等于该值的行（可重复）；`(none)` 匹配苹果给出的空值 |
| `--from` / `--to` | 第一个和最后一个周期的起始日期；默认是到今天为止的 90 天 |
| `--limit` | 返回行数，1-1000（默认 100） |

`date` 是每个周期（日、周或月）的第一天。`detail` 是 Engagement Type（`engagement`）或 Download Type（`installs`）。`unique_counts` 是苹果每行唯一数的合计，同一台设备可能被算多次。苹果会去掉低于隐私门槛的行，日报比周报、月报更严格，也比 App Store Connect 网页更严格：所有数字都是下限，小的营销活动可能只出现在周报或月报里。苹果还会把之后的更新下载（`auto-update`、`manual update`）记到当初带来这台设备的营销活动上，所以要最全面地看一个营销活动，可以用 `--by campaign,event` 且不加 `--event`。周报在每周结束几天后生成，月报在每月结束后生成。同样的数据也可以通过 `GET /api/apps/<appId>/stats/app-store/breakdown` 获取，查询参数与选项同名（每个要筛选的列一个参数，如 `campaign=website_download`）。


### App Store 分析报表

Apple 只有在应用存在「分析报表请求」后才会生成 App Store 分析报表（安装、删除、会话、活跃设备），而请求只能通过 API 创建。应用管理员执行一次即可：

```bash
hands api POST /api/apps/<appId>/stats/app-store/analytics-report-requests
```

Hands 按 main 渠道的 bundle id 找到对应的 App Store Connect 应用，创建持续每日生成的 `ONGOING` 请求和回溯历史的 `ONE_TIME_SNAPSHOT` 请求。已有的请求会直接复用，重复执行是安全的；被 Apple 因长期未下载而停止的 `ONGOING` 请求会重新创建。返回结果列出每个请求以及是否新建。Apple 一般在一到两天内生成第一批报表。App Store Connect API 密钥需要能读取分析报表的角色，例如「管理」。

报表生成后，Hands 会自动下载：定时任务每隔几小时检查一次配置了 App Store Connect 密钥的应用，每份新的每日报表只读取一次。应用管理员也可以立即执行一次同样有上限的读取：

```bash
hands api POST /api/apps/<appId>/stats/app-store/ingest
```

之后 `hands stats <app>` 会显示一行 App Store Analytics 汇总以及最近若干天的表格；`hands stats <app> --json`（或 `GET /api/apps/<appId>/stats`）在 `stores.app_store.daily`、`stores.app_store.totals`、`stores.app_store.analytics_ingest` 和 `stores.app_store.analytics_note` 中返回这些数据。数据来自 Hands 自己的存储，所以使用 `--no-live` 时同样会返回。

| 字段 | Apple 报表 | 含义 |
|---|---|---|
| `downloads_first_time` | App Downloads Standard | 首次下载（`Download Type` 为 First-time download） |
| `downloads_redownload` | App Downloads Standard | 曾经拥有该应用的用户重新下载。更新和恢复不计入 |
| `installations` / `deletions` | App Store Installation and Deletion Standard | 安装与删除事件 |
| `sessions` | App Sessions Standard | 应用会话数 |
| `active_devices` | App Sessions Standard | 报表各行 Apple `Unique Devices` 的合计 |

这些数字的含义与局限：

- **数字偏低。** 安装、删除、会话和设备数只包含同意与开发者共享分析数据的用户；低于 Apple 隐私阈值的行（如小地区、少见版本）会被 Apple 去掉。因此会低于 App Store Connect 自己显示的总数。
- **数据有延迟。** Apple 在一到两天后才发布某一天的报表，最近几天一开始会缺失。
- **`active_devices` 是估计值。** 同一天出现在多行中的设备（例如使用了两个应用版本）会被重复计算，且不能跨天相加。因此 `totals` 给出的是单日最高值 `active_devices_peak_daily`，而不是合计。需要集成了 Hands SDK 的构建的精确活跃设备数时，请看 `direct.devices`。
- **缺失值是 `null` 而不是 0**：表示当天没有报表覆盖该指标。
- 如果 Apple 改变了报表的列，Hands 会在 `analytics_ingest.warnings` 中记录警告（例如 `missing_column Unique Devices`），并让该指标留空，而不是猜测。缺少必需列或含有无法识别取值的报表计入 `analytics_ingest.instances_incomplete`，每六小时重新读取一次，Hands 支持新格式后会自动补全。下载失败的报表（`instances_failed`）按同样的间隔重试。超过 Hands 单次读取上限的报表（同一天超过 50 个文件或压缩后超过 32 MiB）计入 `instances_over_limit`，原因见 `last_error_code`，同样每六小时重新检查一次。
- 每个下载的文件都会与 Apple 提供的校验值比对，不一致即拒绝。如果 Apple 没有提供校验值，或格式无法校验，文件仍会使用，并显示警告 `checksum_missing` 或 `checksum_unverified`。

### Google Play 统计报表

Play Console 会把每月的统计 CSV 导出到 Google 自有的 Cloud Storage 存储桶。Hands 读取应用包名对应的安装与商店表现**概览（overview）**文件：

- `stats/installs/installs_<package>_<YYYYMM>_overview.csv`
- `stats/store_performance/store_performance_<package>_<YYYYMM>_overview.csv`

需要满足两点：

1. 应用能读取报表。Google 账号连接：在 Google Play 集成页「统计报表」一栏点「授权读取统计报表」。这是单独的只读授权（`devstorage.read_only`），即使组织设置让它过期，也只影响统计，发布不受影响。授权之前，Hands 会先尝试用发布连接读取。服务账号需要在 Play Console 中授予下载报表的权限。
2. 应用管理员设置一次报表存储桶。在 Play Console「下载报告 > 统计信息」中复制 Cloud Storage URI，形如 `gs://pubsite_prod_rev_<数字>/`（较早的开发者账号为 `gs://pubsite_prod_<数字>/`）。`gs://` URI 或纯存储桶名都可以：

```bash
hands api PUT /api/apps/<appId>/google-play/stats-bucket --data '{"stats_bucket":"pubsite_prod_rev_0123456789"}'
hands api GET /api/apps/<appId>/google-play/stats-bucket
hands api PUT /api/apps/<appId>/google-play/stats-bucket --data '{"stats_bucket":null}'   # 停止读取
```

之后 Hands 会自动下载：定时任务每隔几小时检查一次 Google Play 连接已验证、已启用并设置了存储桶的应用。应用管理员也可以立即执行一次同样有上限的读取：

```bash
hands api POST /api/apps/<appId>/stats/google-play/ingest
```

`hands stats <app>` 会显示一行 Play 统计汇总以及最近若干天的表格；`--json`（或 `GET /api/apps/<appId>/stats`）在 `stores.google_play.daily`、`stores.google_play.totals`、`stores.google_play.reports_ingest` 和 `stores.google_play.reports_note` 中返回这些数据。数据来自 Hands 自己的存储，使用 `--no-live` 时同样会返回。

| 字段 | Play 列 | 含义 |
|---|---|---|
| `user_installs` / `user_uninstalls` | Daily User Installs / Uninstalls | 当天安装 / 卸载应用的 Google 账号数 |
| `device_installs` / `device_uninstalls` | Daily Device Installs / Uninstalls | 当天安装 / 卸载应用的设备数 |
| `device_upgrades` | Daily Device Upgrades | 更新应用的设备数 |
| `install_events` / `update_events` / `uninstall_events` | Install / Update / Uninstall events | 所有事件，包括重复 |
| `active_device_installs` | Active Device Installs | 已安装且近期在线的设备数（时点值） |
| `total_user_installs` | Total User Installs | 累计安装过的 Google 账号数（时点值） |
| `store_listing_visitors` / `store_listing_acquisitions` | Store listing visitors / acquisitions | 来自商店表现报表 |

`totals` 对窗口内的每日计数求和；`active_device_installs_latest`（附日期）和 `total_user_installs_latest` 取最新值而不是求和；`store_listing_conversion_rate` 为窗口内获客数除以访客数。

这些数字的含义与局限：

- **延迟 3 到 7 天。** Google 每天重写当月文件，最近几天可能缺失或变化。Hands 对每个文件版本只读取一次，新版本会**替换**该月的数据，不会重复计数。
- **口径与 Play Console 统计页面不同**，后者有自己的过滤和新口径，数字可能略有差异。
- **缺失值是 `null` 而不是 0。**
- 列按名称精确映射。如果缺少 Hands 需要的列（例如 Google 改了列名），该指标留空，文件计入 `reports_ingest.files_incomplete` 并带 `missing_column` 警告，之后会重新读取（6 小时后，逐次翻倍，最长 4 天），Google 写入新版本时会立即读取。Hands 不认识的列以 `unknown_column` 警告列出。日期无法解析或不在文件所属月份的行计为 `invalid_rows`，文件同样保持未完成。
- 每个文件都会与 Cloud Storage 列出的 MD5 比对，不一致即拒绝（`md5_mismatch`）。超过 2 MiB 的文件不读取（`files_over_limit`）。
- 如果 Google 对存储桶返回 403 或 404，`reports_ingest.last_error_code` 为 `play_reports_bucket_forbidden` 或 `play_reports_bucket_not_found`，`reports_ingest.hint` 说明需要检查什么。Hands 不会自行改用其他存储桶名；如果配置的名称不含 `rev_`，提示会建议确认账号是否使用 `pubsite_prod_rev_<数字>`。
- Hands 只用只读令牌列出和读取绑定包名下 `stats/installs/` 与 `stats/store_performance/` 的 CSV。国家等细分文件暂不读取。

## CI 环境变量

每个变量先读取 `HANDS_<name>`，再读取旧版 `QUIVER_<name>`，因此现有 CI 无需更改。

| 变量 | 必填 | 用途 |
|---|---|---|
| `HANDS_API` | 否 | Hands 业务 API 基础 URL，默认为 `https://hands.build`。如果设置了 `HANDS_CLI_API`，后者优先。 |
| `HANDS_BEARER_TOKEN` | 是 | 限定于应用的 CI 部署令牌。 |
| `HANDS_AUTH_TOKEN` | 否 | `HANDS_BEARER_TOKEN` 的别名，优先尝试。 |
| `HANDS_NO_UPDATE_CHECK` | 否 | 设置任意值即关闭新版本提示。 |

不在 CI 中时，命令行每天最多向 npm 查询一次是否有新版本；有新版本时向 stderr 输出一行升级命令（`npm i -g @botiverse/hands-cli@latest`）。查询最多让命令多等一秒，不会改变 stdout。设置了 `CI` 时不查询。

旧版对应变量 `QUIVER_API`、`QUIVER_BEARER_TOKEN` 和 `QUIVER_AUTH_TOKEN` 仍可使用。

## CI 示例

Hands 仓库的 [`examples/`](https://github.com/botiverse/hands/tree/main/examples) 提供基于这些命令、可直接复制的流水线：

- 可复用 GitHub Action：`uses: botiverse/hands/examples/publish-android@examples-v1`。
- Android、iOS（发布及服务端 [TestFlight 上传](ios-testflight.md)）和 Electron（通用提供方按平台使用渠道）的完整 GitHub Actions 与 GitLab CI 工作流。
- 适用于 Jenkins、Buildkite 或任何拥有 Bash 和 npm 的运行器的纯 Bash 脚本。

## 版本编号建议

Android 发布中，APK `versionCode` 和 Hands `version_code` 应保持一致。只有服务端版本号高于已安装应用时，客户端才会更新。

一种常见方案：

```text
versionCode = major * 1_000_000 + minor * 10_000 + patch * 100 + build
versionName = major.minor.patch[-suffix]
```

例如：`1.0.3-rc2` 转为 `versionName=1.0.3-rc2` 和 `versionCode=1000302`。

## 安全

不要将部署令牌、包令牌、签名密码或密钥库数据粘贴到公开聊天、问题评论、日志或更新说明中。应存入 CI 密钥存储，并通过环境变量传给 Hands。

## 商店订阅商品

使用 `hands store-products apply <app> --file products.json` 预览订阅变更，审核后添加 `--commit`。文件格式、价格及激活行为和恢复步骤见[商店订阅商品](./store-products.md)。
