#!/usr/bin/env bash
# Starts an Android phone with a microphone that hears a 1000 Hz tone, and keeps what its loudspeaker plays.
# Usage: emulator.sh <system image> <out>
set -euo pipefail
trap 'echo "broke off in line $LINENO"' ERR
image="$1"; out="$2"
mkdir -p "$out"
sudo chmod 666 /dev/kvm
sudo apt-get update -qq || true
sudo apt-get install -y --no-install-recommends pulseaudio pulseaudio-utils libpulse0 sox xvfb >/dev/null
pulseaudio --start --exit-idle-time=-1
pactl load-module module-null-sink sink_name=mouth >/dev/null
pactl load-module module-null-sink sink_name=ear >/dev/null
pactl set-default-source mouth.monitor
pactl set-default-sink ear
# What the microphone hears: a file of the caller (a voice), or a tone.
if [ -n "${MOUTH:-}" ]; then cp "$MOUTH" "$RUNNER_TEMP/tone.wav"; else sox -n -r 48000 -c 2 -b 16 "$RUNNER_TEMP/tone.wav" synth 30 sine 1000 vol 0.3; fi
(while :; do paplay --device=mouth "$RUNNER_TEMP/tone.wav" || sleep 1; done) >/dev/null 2>&1 &
parec --device=ear.monitor --rate=16000 --channels=1 --format=s16le > "$out/ear.raw" 2>/dev/null &
date +%s%3N > "$out/ear.start"
manager="$ANDROID_HOME/cmdline-tools/latest/bin"
yes | "$manager/sdkmanager" --licenses >/dev/null 2>&1 || true
"$manager/sdkmanager" --list 2>/dev/null | grep -oE 'system-images;android-3[5-9][^ ]*;google_apis_playstore;x86_64' | sort -u | tail -8
(yes || true) | "$manager/sdkmanager" emulator platform-tools "$image" 2>&1 | tr '\r' '\n' | grep -vE '^\[|^$' | tail -15
echo no | "$manager/avdmanager" create avd -n phone -k "$image" -d pixel_7 --force | tail -5
export ANDROID_AVD_HOME="$(dirname "$(find "$HOME" -maxdepth 6 -name 'phone.avd' -type d 2>/dev/null | head -1)")"
echo "the phone is in $ANDROID_AVD_HOME"
echo "hw.audioInput=yes" >> "$ANDROID_AVD_HOME/phone.avd/config.ini"
sed -i 's/^hw.ramSize=.*/hw.ramSize=4096M/' "$ANDROID_AVD_HOME/phone.avd/config.ini"
# The key of this machine first: a phone that starts without it answers nobody.
"$ANDROID_HOME/platform-tools/adb" start-server
export ADB_VENDOR_KEYS="$HOME/.android/adbkey"
server="$(pactl info | sed -n 's/^Server String: //p')"
echo "sound over $server"
export PULSE_SERVER="unix:$server" QEMU_PA_SERVER="unix:$server" QEMU_PA_SOURCE=mouth.monitor QEMU_PA_SINK=ear
# The emulator without a window has no way to the sound at all: it gets a screen nobody sees.
QEMU_AUDIO_DRV=pa nohup xvfb-run -a "$ANDROID_HOME/emulator/emulator" -avd phone -no-snapshot -no-boot-anim -gpu swiftshader_indirect -allow-host-audio -audio pa >"$out/emulator.log" 2>&1 &
adb="$ANDROID_HOME/platform-tools/adb"
timeout 300 "$adb" wait-for-device
for _ in $(seq 150); do [ "$("$adb" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = 1 ] && break; sleep 2; done
"$adb" shell settings put global window_animation_scale 0
"$adb" shell settings put global transition_animation_scale 0
"$adb" shell settings put global animator_duration_scale 0
"$adb" shell svc power stayon false
"$adb" shell settings put system screen_off_timeout 1800000
"$adb" reverse tcp:8090 tcp:8090
"$adb" emu avd hostmicon || true
grep -iE "audio|microphone" "$out/emulator.log" | head -5 || true
pactl list short clients | tail -4; pactl list short source-outputs; pactl list short sink-inputs
"$adb" shell "echo 'chrome --disable-fre --no-default-browser-check --no-first-run' > /data/local/tmp/chrome-command-line"
"$adb" shell am set-debug-app --persistent com.android.chrome
{ "$adb" shell getprop ro.build.fingerprint; for app in com.android.chrome com.google.android.webview; do echo "$app $("$adb" shell dumpsys package "$app" | grep -m1 versionName)"; done; "$adb" shell dumpsys webviewupdate | grep -i "current webview"; } | tee "$out/phone.txt"
