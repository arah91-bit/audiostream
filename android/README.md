# AudioStream for Android

Build the same app for any AudioStream installation. Install Android SDK Platform 36, JDK 17 or newer, and Node.js with npm. The APK bundles the AudioStream web listener and uses the Android media service for playback.

```sh
npm ci
cd android
./gradlew testDebugUnitTest assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

Use an address reachable from Android. The Android emulator uses `10.0.2.2` to reach the build host. In the app, type the server address or scan the listener QR code from the owner dashboard. The dashboard's **Open in AudioStream for Android** link also opens the app's confirmation screen. The app accepts `audiostream://pair?url=<percent-encoded-listener-url>` for that link.

Use Audiobookshelf credentials to sign in. Open a LibraryItem, select **Play**, and verify that playback starts. Close and reopen the app to check session retention. For an isolation check, download a LibraryItem and pause playback while progress uploads are unavailable. Use **Change server** to select a second fixture installation, then sign in. Repeat with a second Audiobookshelf account on the original installation. The first account's downloads and pending progress are only available when returning to that account on the original server.

For background playback, start an audiobook, switch to another app, and lock the device. Verify that audio continues and the lock-screen media card shows the current audiobook. Pause and resume from the media card and a headset. Pause again, reopen AudioStream, and verify the player displays the paused position. From the player, return to the audiobook list and check that the media card disappears.
