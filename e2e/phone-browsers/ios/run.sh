#!/usr/bin/env bash
# Runs the cases in an iPhone simulator. Usage: ios/run.sh <out> [case ...]
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
out="$1"; shift
cases=("$@")
[ "${#cases[@]}" -gt 0 ] || cases=(Safari SafariView WebOpen WebReal WebRealRefused Web)
mkdir -p "$out"
# The log lies with the results: the one of the machine comes late or never.
exec > >(tee "$out/run.log") 2>&1
trap 'echo "broke off in line $LINENO"' ERR
export TEST_RUNNER_PHONE_OUT="$out"
xcodebuild -version
runtime="$(xcrun simctl list runtimes -j | jq -r '[.runtimes[] | select(.isAvailable and (.identifier | contains("iOS")))] | sort_by(.version | split(".") | map(tonumber)) | last | .identifier')"
model="$(xcrun simctl list devicetypes -j | jq -r '[.devicetypes[] | select(.name | test("^iPhone 1[67]( Pro)?$"))] | last | .identifier')"
echo "simulator: $runtime $model" | tee "$out/simulator.txt"
phone="$(xcrun simctl create phone "$model" "$runtime")"
xcrun simctl boot "$phone"
ruby "$here/project.rb"
xcodebuild build-for-testing -project "$here/Phone.xcodeproj" -scheme Phone -destination "generic/platform=iOS Simulator" -derivedDataPath "$here/build" -quiet ARCHS="$(uname -m)" ONLY_ACTIVE_ARCH=NO
echo "built"
time xcrun simctl bootstatus "$phone" -b >/dev/null
xcrun simctl install "$phone" "$here/build/Build/Products/Debug-iphonesimulator/NoKey.app"
node "$here/../server.mjs" "$out" 8090 & server=$!
trap 'kill $server; xcrun simctl shutdown "$phone" || true' EXIT
# Safari's very first start takes long; it shall be over before anything is measured.
xcrun simctl openurl "$phone" "http://127.0.0.1:8090/phone?as=warm" || true
sleep 45
xcrun simctl terminate "$phone" com.apple.mobilesafari || true
if [ -n "${CALL:-}" ]; then
  # shellcheck disable=SC2086
  ENTER=stay node "$here/../talk/call.ts" "$out" $CALL & call=$!
  for _ in $(seq 120); do [ -f "$out/enter.txt" ] && break; sleep 1; done
fi
for case in "${cases[@]}"; do
  echo "::group::$case"
  # Every case begins as on a phone that was never asked.
  xcrun simctl privacy "$phone" reset microphone || true
  case "$case" in WebRefused | WebRealRefused) xcrun simctl privacy "$phone" revoke microphone test.phone ;; esac
  xcodebuild test-without-building -project "$here/Phone.xcodeproj" -scheme Phone -destination "id=$phone" -derivedDataPath "$here/build" \
    -only-testing:"PhoneTests/PhoneTests/test$case" 2>&1 | grep -E "NOTE|error|failed|passed|Crash" || true
  echo "::endgroup::"
done
if [ -n "${call:-}" ]; then kill "$call"; wait "$call" || true; rm -f "$out/enter.txt" "$out"/*.wav; fi
