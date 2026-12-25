#!/usr/bin/env bash
# Tries the ways from the emulator to the sound of this machine, without waiting for a phone: the sound starts first.
set -uo pipefail
sudo chmod 666 /dev/kvm
sudo apt-get update -qq; sudo apt-get install -y --no-install-recommends pulseaudio pulseaudio-utils libpulse0 libasound2-plugins alsa-utils strace >/dev/null 2>&1
pulseaudio --start --exit-idle-time=-1
pactl load-module module-null-sink sink_name=mouth; pactl load-module module-null-sink sink_name=ear
pactl load-module module-native-protocol-tcp auth-anonymous=1 listen=127.0.0.1
pactl set-default-source mouth.monitor; pactl set-default-sink ear
manager="$ANDROID_HOME/cmdline-tools/latest/bin"
image="system-images;android-37.0;google_apis_playstore;x86_64"
(yes || true) | "$manager/sdkmanager" emulator platform-tools "$image" >/dev/null 2>&1
echo no | "$manager/avdmanager" create avd -n phone -k "$image" -d pixel_7 --force >/dev/null
ANDROID_AVD_HOME="$(dirname "$(find "$HOME" -maxdepth 6 -name 'phone.avd' -type d | head -1)")"; export ANDROID_AVD_HOME
echo "hw.audioInput=yes" >> "$ANDROID_AVD_HOME/phone.avd/config.ini"
"$ANDROID_HOME/platform-tools/adb" start-server
cat /etc/os-release | head -2; "$ANDROID_HOME/emulator/emulator" -version | head -1
find "$ANDROID_HOME/emulator" -iname '*pulse*' -o -iname '*asound*' | head
for q in "$ANDROID_HOME"/emulator/qemu/linux-x86_64/qemu-system-x86_64*; do echo "$q"; strings -a "$q" | grep -iE '^lib(pulse|asound)|QEMU_PA|QEMU_ALSA|audio driver' | sort -u | head -12; done
printf 'pcm.!default { type pulse }\nctl.!default { type pulse }\n' > "$HOME/.asoundrc"
server="$(pactl info | sed -n 's/^Server String: //p')"
attempt() {
  local name="$1"; shift
  echo "=== $name"
  env "$@" timeout -s KILL 45 "$ANDROID_HOME/emulator/emulator" -avd phone -no-window -no-snapshot -no-boot-anim -gpu swiftshader_indirect -allow-host-audio $flags > "$name.log" 2>&1 & 
  sleep 38
  grep -iE "audio|pulse|alsa" "$name.log" | sort | uniq -c | head -8
  pactl list short clients; pactl list short source-outputs; pactl list short sink-inputs
  wait; sleep 2; rm -f "$ANDROID_AVD_HOME"/phone.avd/*.lock
}
flags="-audio pa"; attempt pa-plain A=1
flags="-audio pa"; attempt pa-tcp PULSE_SERVER=tcp:127.0.0.1 QEMU_PA_SERVER=127.0.0.1
flags="-audio alsa"; attempt alsa A=1
flags=""; attempt default A=1
flags="-audio sdl"; attempt sdl SDL_AUDIODRIVER=pulseaudio
flags="-audio pa"
echo "=== what it opens"
timeout -s KILL 40 strace -f -e trace=openat,connect -o trace.txt "$ANDROID_HOME/emulator/emulator" -avd phone -no-window -no-snapshot -no-boot-anim -gpu swiftshader_indirect -allow-host-audio -audio pa >/dev/null 2>&1
grep -iE "pulse|asound" trace.txt | head -20
