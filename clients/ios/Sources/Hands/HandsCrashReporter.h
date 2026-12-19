#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

/// Store-then-send crash reporting for the iOS host (mirrors the Android
/// SDK's QuiverCrash and the OHOS QuiverCrashUploader): at crash time the
/// handler only writes crash-<ts>.txt plus a .meta.json signature sidecar to
/// disk; the next launch uploads each pending crash as a kind=crash Hands
/// ticket and deletes local files on success. Captures uncaught NSExceptions
/// and fatal signals (SIGABRT/SIGSEGV/SIGBUS/SIGILL/SIGFPE/SIGTRAP).

/// Supplies the host app's own diagnostics log files to attach alongside a
/// crash. Invoked on a background queue at crash-upload time (next launch),
/// once per pending crash. `crashAtMillis` is the crash time in Unix epoch
/// milliseconds (matching the ticket's crash_at and the on-disk crash log
/// name), or 0 when unknown — use it to return a per-crash snapshot/slice of
/// the app's logs. Return the absolute paths of the app-owned diagnostics
/// files to attach (e.g. a rolling slock-diagnostics.jsonl plus a
/// slock-diagnostics-summary.txt). Missing paths are skipped; return nil or an
/// empty array to attach nothing. The app only writes and hands over raw file
/// paths — the SDK owns packaging: it bundles the returned files into a single
/// diagnostics-<ts>.zip, caps the total size, and attaches it to the crash
/// ticket. The block must be cheap and non-blocking; do not do heavy work in it.
typedef NSArray<NSString *> *_Nullable (^HandsDiagnosticsProvider)(int64_t crashAtMillis);

@interface HandsCrashReporter : NSObject

/// Install the exception and signal handlers. Call once, as early as
/// possible (app init). Previous NSException handlers are chained.
+ (void)install;

/// Register the app diagnostics provider (see HandsDiagnosticsProvider).
/// Call once during app init, BEFORE -uploadPendingAfterDelay: so pending
/// crashes pick it up. Pass nil to clear. The SDK zips whatever the provider
/// returns and attaches it to each crash ticket; the app never zips.
+ (void)setDiagnosticsProvider:(nullable HandsDiagnosticsProvider)provider;

/// See +[Hands recordUnhandledExceptionWithType:message:stackAddresses:].
+ (void)recordUnhandledExceptionWithType:(NSString *)type
                                 message:(nullable NSString *)message
                          stackAddresses:(NSArray<NSNumber *> *)stackAddresses;

/// Upload pending crash reports after a delay (off the launch critical
/// path). Safe to call every launch; no-op when nothing is pending.
+ (void)uploadPendingAfterDelay:(NSTimeInterval)delay;

@end

// ---- SDK-internal, exposed for tests ----

/// The crashed-build fields the NSException path puts in its sidecar, same
/// shape as Android #587: "" for an unknown name or commit, NSNull (JSON
/// null) for an unknown code. Empty before +install captured the build.
FOUNDATION_EXTERN NSDictionary<NSString *, id> *HandsCrashBuildSidecarFields(void);

/// Writes the fatal-signal .meta.json sidecar at metaPath. Async-signal-safe
/// (open/write/close only); includes the build captured at install.
FOUNDATION_EXTERN void HandsWriteSignalMetaFile(const char *metaPath, const char *signalName, long long crashAtMillis);

/// Ticket metadata for the crashed build recorded in a sidecar:
/// version_name / version_code / commit. A missing, empty or invalid value
/// maps to NSNull, which removes the key, so the uploading launch's build is
/// never stamped onto an older crash (Android #587 behaviour).
FOUNDATION_EXTERN NSDictionary<NSString *, id> *HandsCrashBuildExtras(NSDictionary *meta);

/// Ticket metadata for the unhandled exception recorded in a sidecar:
/// crash_unhandled_type / _message / _frames. Empty when there is none.
FOUNDATION_EXTERN NSDictionary<NSString *, id> *HandsUnhandledExceptionExtras(NSDictionary *meta);

NS_ASSUME_NONNULL_END
