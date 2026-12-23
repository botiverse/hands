---
title: "iOS SDK"
description: "Feedback tickets and store-then-send crash reporting for iOS (the Hands CocoaPod)."
category: "SDKs & API"
order: 11
---

# iOS SDK

`Hands` is the iOS SDK for Hands: in-app **feedback tickets** and
**crash reporting** posted to a Hands server's public
feedback endpoint. Objective-C, no dependencies, iOS 14.1+.

## Install (CocoaPods, via git)

```ruby
pod 'Hands', :git => 'https://github.com/botiverse/hands.git', :tag => 'ios-v0.3.1'
```

## Configure & start

All configuration is runtime parameters — the SDK ships nothing
app-specific. Get the client key from your app's **Settings** tab in the
Hands console (Sentry-DSN model: it identifies the app and ships in the
bundle; rotate it from the console if it leaks).

```swift
import Hands

Hands.install(with: HandsConfig(
    baseUrl: "https://hands.build",
    appSlug: "my-app",
    channel: "main",          // Hands release-channel routing field
    clientKey: "qk_…"
))
```

`install(with:)` installs the crash handlers and uploads any pending crash
reports a few seconds after launch. Call it as early as possible (app init).

## Feedback

```swift
Hands.submitFeedback(
    "Feed doesn't refresh after login.",
    kind: "bug",                      // "feedback" | "bug" | "crash"
    attachmentPaths: [logFilePath],   // up to 3 files, 10 MB each
    extras: nil
) { ticketId, error in … }
```

Device metadata (version, model, OS, arch, locale, per-install device id) is
attached automatically.

`Hands.install(with:)` also sends a throttled launch/install metrics ping for
active-device and version-distribution analytics. It carries no PII beyond the
random per-install Hands device id and build/OS metadata, and should not be
treated as a true online heartbeat.

## Crash reporting

`Hands.install(with:)` captures uncaught `NSException`s and fatal signals
and uploads them as `kind=crash` tickets, grouped by signature in the
console. Nothing else to wire.

A crash ticket's version, build number and commit are those of the build that
crashed, recorded when it crashed, even though the report is uploaded by a
later launch (possibly an updated build). Reports stored by SDK versions
before 0.2.2 have no recorded build; they upload without version fields
instead of borrowing the uploading build's.

An uncaught `NSException` is one ticket. SDK versions before 0.3.1 also
uploaded the `SIGABRT` of the abort that ends it as a second ticket; Hands
closes that one as a duplicate of the exception's ticket.

## Unhandled Kotlin exceptions

When Kotlin/Native code throws and nothing catches it, the runtime aborts, and
the crash report only shows `SIGABRT` with the runtime's own frames. Since
0.3.0 the app can record the exception first. The ticket is then titled with
the exception and grouped by its type and your function nearest to the throw:

```kotlin
@OptIn(ExperimentalNativeApi::class, ExperimentalForeignApi::class)
setUnhandledExceptionHook { e ->
    // The innermost cause is where the failure started.
    val root = generateSequence(e) { it.cause }.take(16).last()
    Hands.recordUnhandledExceptionWithType(
        type = root::class.qualifiedName ?: "kotlin.Throwable",
        message = root.message,
        stackAddresses = root.getStackTraceAddresses(),
    )
    // Then abort as your hook does today.
}
```

- Call it on the thread that is about to abort, right before the abort. The
  exception is added to the report only if the abort follows on that thread
  within 5 seconds, so recording one the app survives does no harm.
- The message is cut to 200 characters and uploaded as given. Remove user
  content before passing it.
- The first 96 stack addresses are kept. They are symbolicated with the build's
  dSYM, like the crash itself.

## Deferring uploads

Since 0.2.3, an app that must not send anything until it knows reporting is
allowed (for example a privacy mode set by the user's server) installs with
`uploadOnLaunch: false`. Crashes are still written to disk; nothing is sent
until the app asks:

```swift
Hands.install(with: config, uploadOnLaunch: false)

// Later, once reporting is allowed:
Hands.uploadPending(afterDelay: 0)
Hands.reportDevice()
```

Unsent reports stay on the device, up to the five most recent crashes.

## Notes

- The client key (`qk_…`) authenticates feedback/crash submissions. It ships
  inside the app bundle (Sentry-DSN model — app identifier, not a user
  secret); it is never logged or included in diagnostics exports.
- The device id is a random UUID, not a hardware id; it resets on reinstall.
