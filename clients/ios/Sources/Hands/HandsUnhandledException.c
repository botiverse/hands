#include "HandsUnhandledException.h"

#include <pthread.h>
#include <signal.h>
#include <string.h>

static char gHandsUnhandledJSON[HandsUnhandledExceptionJSONMax];
static size_t gHandsUnhandledLength = 0;
static pthread_t gHandsUnhandledThread;
static long long gHandsUnhandledAt = 0;
// 1 only while every value above is complete; the signal handler reads them
// only then.
static volatile sig_atomic_t gHandsUnhandledReady = 0;
static pthread_mutex_t gHandsUnhandledLock = PTHREAD_MUTEX_INITIALIZER;

void HandsUnhandledExceptionStore(const char *json, size_t length, long long nowSeconds) {
    pthread_mutex_lock(&gHandsUnhandledLock);
    gHandsUnhandledReady = 0;
    __sync_synchronize();
    if (json && length > 0 && length < sizeof(gHandsUnhandledJSON)) {
        memcpy(gHandsUnhandledJSON, json, length);
        gHandsUnhandledJSON[length] = '\0';
        gHandsUnhandledLength = length;
        gHandsUnhandledThread = pthread_self();
        gHandsUnhandledAt = nowSeconds;
        __sync_synchronize();
        gHandsUnhandledReady = 1;
    }
    pthread_mutex_unlock(&gHandsUnhandledLock);
}

static int HandsIsAbort(const char *name) {
    static const char abortName[] = "SIGABRT";
    if (!name) return 0;
    for (size_t i = 0; i < sizeof(abortName); i++) {
        if (name[i] != abortName[i]) return 0;
    }
    return 1;
}

const char *HandsUnhandledExceptionJSONFields(const char *signalName, long long nowSeconds, size_t *length) {
    if (length) *length = 0;
    if (!gHandsUnhandledReady || !HandsIsAbort(signalName)) return "";
    __sync_synchronize();
    if (!pthread_equal(gHandsUnhandledThread, pthread_self())) return "";
    long long age = nowSeconds - gHandsUnhandledAt;
    if (age < 0 || age > HandsUnhandledExceptionMaxAgeSeconds) return "";
    if (length) *length = gHandsUnhandledLength;
    return gHandsUnhandledJSON;
}
