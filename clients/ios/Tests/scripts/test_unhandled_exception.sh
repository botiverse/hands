#!/usr/bin/env bash
# Host test for +[Hands recordUnhandledExceptionWithType:…]: crashes real
# processes and checks what the next launch uploads. macOS with the command
# line tools; no Xcode or simulator.
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
tmp="$(mktemp -d)"
cleanup() {
  rm -rf "${tmp:?}"
}
trap cleanup EXIT

cc -std=c11 -Wall -Wextra -Werror -c -I"$root/Sources/Hands" \
  "$root/Sources/Hands/HandsUnhandledException.c" -o "$tmp/unhandled.o"
cc -std=c11 -c -I"$root/Sources/Hands" "$root/Sources/Hands/HandsCrashBuild.c" -o "$tmp/build.o"
cc -fobjc-arc -Wall -Werror -I"$root/Sources/Hands" \
  "$root/Sources/Hands/HandsCrashReporter.m" \
  "$root/Tests/host/unhandled_exception_host_test.m" \
  "$tmp/unhandled.o" "$tmp/build.o" \
  -framework Foundation -o "$tmp/host_test"

# Crash in one process, upload from the next; each case has its own home.
run() {
  mkdir -p "$tmp/$1"
  CFFIXED_USER_HOME="$tmp/$1" "$tmp/host_test" "$1" >/dev/null 2>&1 || true
  CFFIXED_USER_HOME="$tmp/$1" "$tmp/host_test" upload >"$tmp/$1.json" 2>/dev/null
}
for mode in abort long plain stale thread segv nsexception; do run "$mode" & done
wait

python3 - "$tmp" <<'PY'
import json, sys

def sent(mode):
    lines = open(f"{sys.argv[1]}/{mode}.json", encoding="utf-8").read().splitlines()
    assert len(lines) == 1, f"{mode}: {len(lines)} reports uploaded"
    return json.loads(lines[0])

r = sent("abort")
assert r["crash_exception_class"] == "SIGABRT" and r["crash_reason"] == "signal", r
assert r["crash_unhandled_type"] == "kotlin.IllegalStateException", r
assert r["crash_unhandled_message"] == 'bad "state" \\ 节点\n2', r
assert json.loads(r["crash_unhandled_frames"]) == [
    {"index": 0, "address": "0x0000000100001003"}, {"index": 1, "address": "0x0000000100001013"}], r
assert r["message"].startswith('Crash: kotlin.IllegalStateException: bad "state"'), r
assert len(json.loads(r["crash_frames"])) > 2, r

r = sent("long")
assert r["crash_unhandled_message"] == "a" * 199, r["crash_unhandled_message"]
assert len(r["crash_unhandled_type"]) == 256, len(r["crash_unhandled_type"])
assert len(json.loads(r["crash_unhandled_frames"])) == 96

for mode, signal in (("plain", "SIGABRT"), ("stale", "SIGABRT"), ("thread", "SIGABRT"), ("segv", "SIGSEGV")):
    r = sent(mode)
    assert not [k for k in r if k.startswith("crash_unhandled")], (mode, r)
    assert r["message"].startswith(f"Crash: {signal}"), (mode, r)
# One uncaught NSException is one report: the SIGABRT of the abort() that
# ends it is not recorded again.
r = sent("nsexception")
assert r["crash_reason"] == "uncaught_exception" and r["crash_exception_class"] == "NSGenericException", r
print("test_unhandled_exception: ok")
PY
