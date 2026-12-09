# AudioStream for Android

Build the same app for any AudioStream installation. Install Android SDK Platform 36, JDK 17 or newer, and Node.js with npm. The APK bundles the AudioStream web listener and uses the Android media service for playback.

```sh
npm ci
cd android
./gradlew testDebugUnitTest assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

Use an address reachable from Android. The Android emulator uses `10.0.2.2` to reach the build host. In the app, type the server address or scan the listener QR code from the owner dashboard. The dashboard's **Open in AudioStream** link also opens the app's confirmation screen. The app accepts `audiostream://pair?url=<percent-encoded-listener-url>` for that link.

Use Audiobookshelf credentials to sign in. Open a LibraryItem, select **Play**, and verify that playback starts. Close and reopen the app to check session retention. For an isolation check, download a LibraryItem and pause playback while progress uploads are unavailable. Use **Change server** to select a second fixture installation, then sign in. Repeat with a second Audiobookshelf account on the original installation. The first account's downloads and pending progress are only available when returning to that account on the original server.

For background playback, start an audiobook, switch to another app, and lock the device. Verify that audio continues and the lock-screen media card shows the current audiobook. Pause and resume from the media card and a headset. Pause again, reopen AudioStream, and verify the player displays the paused position. From the player, return to the audiobook list and check that the media card disappears.

### Phone verification for issue #56

On December 9, 2026, a tester used their installed AudioStream app and their own server on a Samsung Galaxy S26 Ultra running Android 17 and One UI 9.0 (OS build `CP2A.260605.016.S948U1UES6BZK4`). During online streaming, audio continued after they locked the screen. The lock screen offered play and pause, and both controls worked. It had no seek control.

The tester replied “yes they do” when asked together about lock-screen controls, headset controls if a headset was handy, and reopening the player at the correct position. They confirmed the lock-screen controls separately. Headset use remained implicit in the combined reply. The tester did not specify the app build, headset model, or playback timestamps.

### Build and verify a release APK

From the repository root, run `npm ci`. In the Android directory, build and test the release variant. These commands use Android SDK Build Tools 36.0.0 and an existing project release keystore. Set `ANDROID_HOME`, `RELEASE_KEYSTORE` (absolute path), and `RELEASE_KEY_ALIAS` in your shell. The signer prompts for passwords.

```sh
cd android
./gradlew testReleaseUnitTest assembleRelease
build_tools="$ANDROID_HOME/build-tools/36.0.0"
out=app/build/outputs/apk/release
"$build_tools/zipalign" -c -P 16 4 "$out/app-release-unsigned.apk"
"$build_tools/apksigner" sign --ks "$RELEASE_KEYSTORE" --ks-key-alias "$RELEASE_KEY_ALIAS" \
  --out "$out/AudioStream-Android.apk" "$out/app-release-unsigned.apk"
"$build_tools/apksigner" verify --verbose --print-certs "$out/AudioStream-Android.apk"
sha256sum "$out/AudioStream-Android.apk"
```

Compare the reported signer certificate SHA-256 with the maintainer's release certificate. Attach the verified APK to the intended GitHub release, then update the Android link in the project installation table to that asset. On a phone, follow the installation link, install, open the app, and pair with the owner dashboard QR code. Android requires matching signing certificates for an in-place update. Use a separate test device for verification if the debug preview is already in use.
