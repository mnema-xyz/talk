#!/usr/bin/env bash
# Builds two apps without Gradle: test.phone, and test.phone.nokey, which never says that it wants the microphone.
set -euo pipefail
cd "$(dirname "$0")"
tools="$ANDROID_HOME/build-tools/36.0.0"
platform="$ANDROID_HOME/platforms/android-36/android.jar"
rm -rf build; mkdir -p build/classes
javac --release 11 -cp "$platform" -d build/classes src/test/phone/Main.java
"$tools/d8" --lib "$platform" --output build $(find build/classes -name '*.class')
keytool -genkeypair -keystore build/key.jks -storepass android -alias key -keyalg RSA -dname CN=test 2>/dev/null
for id in test.phone test.phone.nokey; do
  microphone='<uses-permission android:name="android.permission.RECORD_AUDIO"/><uses-permission android:name="android.permission.MODIFY_AUDIO_SETTINGS"/>'
  [ "$id" = test.phone ] || microphone=''
  cat > build/AndroidManifest.xml <<XML
<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="$id">
  <uses-permission android:name="android.permission.INTERNET"/>$microphone
  <queries><package android:name="com.android.chrome"/></queries>
  <application android:label="$id" android:usesCleartextTraffic="true" android:hasCode="true" android:theme="@android:style/Theme.DeviceDefault.NoActionBar">
    <activity android:name="test.phone.Main" android:exported="true" android:configChanges="orientation|screenSize|keyboardHidden"><intent-filter><action android:name="android.intent.action.MAIN"/><category android:name="android.intent.category.LAUNCHER"/></intent-filter></activity>
  </application>
</manifest>
XML
  "$tools/aapt2" link -o "build/$id.zip" --manifest build/AndroidManifest.xml -I "$platform" --min-sdk-version 29 --target-sdk-version 35
  (cd build && zip -q "$id.zip" classes.dex)
  "$tools/zipalign" -f 4 "build/$id.zip" "build/$id.apk"
  "$tools/apksigner" sign --ks build/key.jks --ks-pass pass:android "build/$id.apk"
done
ls -la build/*.apk
