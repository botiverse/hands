#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

/// Runtime configuration for Hands reporting. All values are init
/// parameters — nothing is compiled into the SDK; the host app owns its
/// slug, channel, and client key (Sentry-DSN model: the key identifies the
/// app and ships in the app bundle, it is not a user secret).
@interface HandsConfig : NSObject

@property (nonatomic, copy, readonly) NSString *baseUrl;
@property (nonatomic, copy, readonly) NSString *appSlug;
@property (nonatomic, copy, readonly) NSString *channel;
@property (nonatomic, copy, readonly) NSString *clientKey;

- (instancetype)initWithBaseUrl:(NSString *)baseUrl
                        appSlug:(NSString *)appSlug
                        channel:(NSString *)channel
                      clientKey:(NSString *)clientKey NS_DESIGNATED_INITIALIZER;

+ (instancetype)configWithBaseUrl:(NSString *)baseUrl
                          appSlug:(NSString *)appSlug
                          channel:(NSString *)channel
                        clientKey:(NSString *)clientKey;

- (instancetype)init NS_UNAVAILABLE;
+ (instancetype)new NS_UNAVAILABLE;

@end

/// Entry point: feedback tickets and store-then-send crash reporting for
/// iOS, posting to a Hands server's public feedback endpoint.
///
///   [Hands installWithConfig:
///       [HandsConfig configWithBaseUrl:@"https://your-hands-origin.example"
///                                     appSlug:@"my-app"
///                                     channel:@"main"
///                                   clientKey:@"qk_…"]];
///
/// installWithConfig: installs the crash handlers (uncaught NSExceptions and
/// fatal signals, written to disk at crash time), schedules the upload of
/// pending crash reports a few seconds after launch, and sends the device
/// ping (see reportDevice).
@interface Hands : NSObject

/// Same as installWithConfig:uploadOnLaunch:YES.
+ (void)installWithConfig:(HandsConfig *)config;

/// Install the crash handlers and store the config. With uploadOnLaunch NO,
/// nothing is sent at launch: crashes are still written to disk, but pending
/// reports stay on disk and no device ping is sent until the app calls
/// uploadPendingAfterDelay: and reportDevice itself (for example once a
/// privacy setting allows reporting). Call once, as early as possible.
+ (void)installWithConfig:(HandsConfig *)config uploadOnLaunch:(BOOL)uploadOnLaunch;

/// Upload pending crash reports after a delay (off the launch critical
/// path). Safe to call repeatedly; no-op when nothing is pending or before
/// installWithConfig:. installWithConfig: calls this unless uploadOnLaunch
/// is NO.
+ (void)uploadPendingAfterDelay:(NSTimeInterval)delay;

/// The active config, or nil before installWithConfig:.
+ (nullable HandsConfig *)config;

/// Record the exception a language runtime is about to abort the app for, so
/// the crash is named and grouped by it instead of by SIGABRT. Call from the
/// runtime's unhandled-exception hook, on the thread that runs it, right
/// before the runtime aborts (for Kotlin/Native, setUnhandledExceptionHook).
/// Nothing is sent or written by this call: the crash report includes the
/// exception only when the abort follows on the same thread within a few
/// seconds, so calling it for an exception the app survives does no harm.
///
/// For an exception with a cause, pass the innermost cause: that is where the
/// failure started. type is the full class name. message is cut to 200
/// characters and uploaded as given; remove user content first.
/// stackAddresses are the raw addresses of its stack trace, innermost first
/// (Kotlin/Native: Throwable.getStackTraceAddresses()); the first 96 are kept.
+ (void)recordUnhandledExceptionWithType:(NSString *)type
                                 message:(nullable NSString *)message
                          stackAddresses:(NSArray<NSNumber *> *)stackAddresses
    NS_SWIFT_NAME(recordUnhandledException(type:message:stackAddresses:));

/// Submit a feedback / bug / crash ticket. kind is "feedback", "bug", or
/// "crash". Completion runs on an arbitrary queue with the created ticket
/// id, or an error.
+ (void)submitFeedback:(NSString *)message
                  kind:(NSString *)kind
       attachmentPaths:(nullable NSArray<NSString *> *)attachmentPaths
                extras:(nullable NSDictionary<NSString *, NSString *> *)extras
            completion:(void (^)(NSString *_Nullable ticketId, NSError *_Nullable error))completion;

/// Capture a handled exception and submit it as kind "error" with structured
/// metadata and the current breadcrumb trail. Completion runs on an arbitrary
/// queue with the created ticket id, or an error.
+ (void)captureException:(NSException *)exception
              completion:(nullable void (^)(NSString *_Nullable ticketId, NSError *_Nullable error))completion;

/// Capture a handled NSError and submit it as kind "error".
+ (void)captureError:(NSError *)error
          completion:(nullable void (^)(NSString *_Nullable ticketId, NSError *_Nullable error))completion;

/// Record a breadcrumb (max 100, ring buffer). Breadcrumbs are attached to
/// both captureException/captureError submissions and fatal crash reports.
+ (void)addBreadcrumbWithCategory:(NSString *)category
                          message:(NSString *)message
                            level:(nullable NSString *)level;

/// Snapshot current breadcrumbs as a JSON string (for crash persistence).
+ (NSString *)snapshotBreadcrumbs;

/// Clear all breadcrumbs (e.g. on logout / session boundary).
+ (void)clearBreadcrumbs;

/// Stable per-install device id (random UUID persisted in NSUserDefaults).
+ (NSString *)deviceId;

/// Lightweight launch ping for active-device / version-distribution
/// analytics. Throttled to once per 24h per install; safe to call every
/// launch. installWithConfig: already calls this unless uploadOnLaunch is
/// NO; then the app calls it once reporting is allowed. No PII: device id +
/// build/OS metadata only. No-op before installWithConfig:.
+ (void)reportDevice;

@end

NS_ASSUME_NONNULL_END
