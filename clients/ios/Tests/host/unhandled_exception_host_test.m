// Host test for +[Hands recordUnhandledExceptionWithType:…]: each mode runs the
// real crash reporter in its own process. The crash modes die by a signal; the
// upload mode is the next launch, with HandsFeedbackClient replaced by one that
// prints what would be sent. Driven by Tests/scripts/test_unhandled_exception.sh.

#import <Foundation/Foundation.h>
#import <pthread.h>

#import "HandsCrashReporter.h"
#import "HandsFeedbackClient.h"

@implementation HandsFeedbackClient
+ (NSDictionary<NSString *, id> *)metadataWithExtras:(NSDictionary<NSString *, id> *)extras {
    return extras ?: @{};
}

+ (void)submitWithMessage:(NSString *)message
                     kind:(NSString *)kind
          attachmentPaths:(NSArray<NSString *> *)attachmentPaths
                   extras:(NSDictionary<NSString *, id> *)extras
               completion:(void (^)(NSString *, NSError *))completion {
    NSMutableDictionary *sent = [@{ @"message" : message, @"kind" : kind } mutableCopy];
    for (NSString *key in extras) {
        if ([key hasPrefix:@"crash_"] && ![key isEqualToString:@"crash_binary_images"]) sent[key] = extras[key];
    }
    NSData *json = [NSJSONSerialization dataWithJSONObject:sent options:0 error:nil];
    printf("%s\n", [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding].UTF8String);
    fflush(stdout);
    completion(@"ticket-id", nil);
}
@end

NSString *HandsBuildCommit(NSDictionary *info) {
    return nil;
}

static NSArray<NSNumber *> *Addresses(int count) {
    NSMutableArray *addresses = [NSMutableArray array];
    for (int i = 0; i < count; i++) [addresses addObject:@(0x100001003LL + i * 16)];
    return addresses;
}

static void Record(NSString *type, NSString *message, int frames) {
    [HandsCrashReporter recordUnhandledExceptionWithType:type message:message stackAddresses:Addresses(frames)];
}

static void *RecordOnThread(void *unused) {
    @autoreleasepool {
        Record(@"kotlin.Survived", @"other thread", 2);
    }
    return NULL;
}

int main(int argc, const char **argv) {
    @autoreleasepool {
        NSString *mode = argc > 1 ? @(argv[1]) : @"";
        [HandsCrashReporter install];
        if ([mode isEqualToString:@"abort"]) {
            Record(@"kotlin.Survived", @"an earlier one the app survived", 3);
            Record(@"kotlin.IllegalStateException", @"bad \"state\" \\ 节点\n2", 2);
            abort();
        }
        if ([mode isEqualToString:@"long"]) {
            // 199 letters, then an emoji that would straddle the 200 limit.
            NSString *message = [[@"" stringByPaddingToLength:199 withString:@"a" startingAtIndex:0] stringByAppendingString:@"😀tail"];
            Record([@"" stringByPaddingToLength:999 withString:@"\x01" startingAtIndex:0], message, 500);
            abort();
        }
        if ([mode isEqualToString:@"plain"]) abort();
        if ([mode isEqualToString:@"nsexception"]) {
            [[NSException exceptionWithName:@"NSGenericException" reason:@"mutated while being enumerated" userInfo:nil] raise];
        }
        if ([mode isEqualToString:@"stale"]) {
            Record(@"kotlin.Survived", @"long ago", 2);
            sleep(7);
            abort();
        }
        if ([mode isEqualToString:@"thread"]) {
            pthread_t thread;
            pthread_create(&thread, NULL, RecordOnThread, NULL);
            pthread_join(thread, NULL);
            abort();
        }
        if ([mode isEqualToString:@"segv"]) {
            Record(@"kotlin.Survived", @"then a segfault", 2);
            raise(SIGSEGV);
        }
        if ([mode isEqualToString:@"upload"]) {
            [HandsCrashReporter uploadPendingAfterDelay:0];
            [NSThread sleepForTimeInterval:1.0];
            return 0;
        }
    }
    return 2;
}
