# AudioStream for Android

Build the same app for any AudioStream installation. Install Android SDK Platform 36, JDK 17 or newer, and Node.js with npm. The APK bundles the AudioStream web listener and uses the Android media service for playback.

```sh
cd audiobookshelf
npm ci
cd android
./gradlew testDebugUnitTest assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

Use an address reachable from Android. The Android emulator uses `10.0.2.2` to reach the build host. In the app, type the server address or scan the listener QR code from the owner dashboard. The dashboard's **Open in AudioStream** link also opens the app's confirmation screen. The app accepts `audiostream://pair?url=<percent-encoded-listener-url>` for that link.

Use Audiobookshelf credentials to sign in. Open a LibraryItem, select **Play**, and verify that playback starts. Close and reopen the app to check session retention. For an isolation check, download a LibraryItem and pause playback while progress uploads are unavailable. Use **Change server** to select a second fixture installation, then sign in. Repeat with a second Audiobookshelf account on the original installation. The first account's downloads and pending progress are only available when returning to that account on the original server.

For background playback, start an audiobook, switch to another app, and lock the device. Verify that audio continues and the lock-screen media card shows the current audiobook. Pause and resume from the media card and a headset. Pause again, reopen AudioStream, and verify the player displays the paused position. From the player, return to the audiobook list and check that the media card disappears.

## Read a companion ebook

Connect to a [reader-enabled server](../../docs/self-hosting/ereader.md) and choose **Import & Read** from a book’s details. The app can open EPUBs and PDFs while online. [Read and listen to the same book](https://github.com/arah91-bit/audiostream/wiki/Read-and-listen) covers the controls, available volumes and EPUB position sync.

## Release verification

### Phone verification for issue #56

On December 9, 2026, a tester used their installed AudioStream app and their own server on a Samsung Galaxy S26 Ultra running Android 17 and One UI 9.0 (OS build `CP2A.260605.016.S948U1UES6BZK4`). During online streaming, audio continued after they locked the screen. The lock screen offered play and pause, and both controls worked. It had no seek control.

The tester confirmed that both the headset’s own button and the lock-screen controls paused and resumed playback. Reopening the player showed the expected position. The app build, headset model, and exact playback timestamps were unreported.

### Offline phone verification for issue #57

On the same Galaxy S26 Ultra running Android 17 and One UI 9.0, the tester downloaded a new book, went offline, closed AudioStream, and reopened it. The downloaded book played and chapter seeking worked. After interrupting a download and reconnecting, the tester tapped **Resume download** and it finished. Reconnecting alone left it paused. The app build was unspecified.

On a clean Android 16 emulator, the published 0.1.1 APK (version code 2) installed, opened the dashboard pairing link, and signed in to a disposable server. After the server expired the session, the app reopened and played a downloaded three-minute book. The tester sought to chapter 3 at 2:00, paused, and rewound to 1:45. A second account on the original server and the original account on a second server had no copy or pending update. Signing back in to the original account and server synchronized 105.898 seconds. After another session expiry, playback reached 3:00 and stopped. Signing back in synchronized 180 seconds with the finished flag set.

On the same Android 16 emulator with WebView 133, a 7,223,614-byte track paused at 57% after the fixture interrupted its second range. Android 0.1.1 could request that range again but failed to save it. After an in-place upgrade to the signed 0.1.2 APK (version code 3), tapping **Resume download** fetched only bytes 4,194,304 through 7,223,613 and the book showed **Available offline**. After the session expired and the app restarted, the tester played the saved book and sought to chapter 3, where playback advanced past 2:03.

### Build and verify a release APK

From the `audiobookshelf/` directory, run `npm ci`. In the Android directory, build and test the release variant. These commands use Android SDK Build Tools 36.0.0 and an existing project release keystore. Set `ANDROID_HOME`, `RELEASE_KEYSTORE` (absolute path), and `RELEASE_KEY_ALIAS` in your shell. The signer prompts for passwords.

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

The [public 0.1.2 APK](https://github.com/arah91-bit/audiostream/releases/tag/android-v0.1.2) downloaded through the installation-page link matched SHA-256 `010cbbefa27d18c1ae9ea6c80164bd194c4aeed9dfdc36aa614658eb6ba60a7a`. On a clean Android 16 emulator it upgraded the public 0.1.1 APK in place. The installed package reported version code 3, opened the server pairing link, signed in, and displayed both fixture books.
