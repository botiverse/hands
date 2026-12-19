#ifndef HANDS_UNHANDLED_EXCEPTION_H
#define HANDS_UNHANDLED_EXCEPTION_H

// The exception a language runtime (Kotlin/Native) is about to abort() for.
//
// The signal handler only sees SIGABRT from the runtime's own code. The app
// records the exception from its unhandled-exception hook; the handler copies
// it into the .meta.json sidecar when the abort follows. The handler only
// reads static buffers: no ObjC, no malloc, no locks.
//
// Pure C so the host test (clients/ios/Tests/scripts/test_unhandled_exception.sh)
// can compile it without Xcode.

#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

enum {
    HandsUnhandledExceptionJSONMax = 16 * 1024,
    /// An abort later than this is not about the recorded exception.
    HandsUnhandledExceptionMaxAgeSeconds = 5,
};

/// Stores the sidecar fields, `"unhandled_exception":{…},` with the trailing
/// comma, for the calling thread at nowSeconds. Replaces an earlier record.
/// Fields that do not fit clear the record. Not async-signal-safe.
void HandsUnhandledExceptionStore(const char *json, size_t length, long long nowSeconds);

/// Async-signal-safe. The stored fields when this crash is the recorded
/// exception's: SIGABRT, on the thread that recorded it, at most
/// HandsUnhandledExceptionMaxAgeSeconds later. Otherwise "" (length 0): an
/// app's hook may also run for an exception the app survives.
const char *HandsUnhandledExceptionJSONFields(const char *signalName, long long nowSeconds, size_t *length);

#ifdef __cplusplus
}
#endif

#endif
