# AudioStream for Android

[Download Android 0.1.8](https://github.com/arah91-bit/audiostream/releases/download/android-v0.1.8/AudioStream-Android.apk) · [Release notes and checksum](https://github.com/arah91-bit/audiostream/releases/tag/android-v0.1.8)

Android 8.0 or newer is required. Install the signed APK over an earlier release and keep the same server URL. The server and mobile build at the repository root support standalone libraries and Audiobookshelf during migration.

Build the same app for any AudioStream installation. Install Android SDK Platform 36, JDK 17 or newer, and Node.js with npm. The APK bundles the AudioStream web listener and uses the Android media service for playback.

```sh
npm ci
cd android
./gradlew testDebugUnitTest assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

Use an address reachable from Android. The Android emulator uses `10.0.2.2` to reach the build host. In the app, type the server address or scan the listener QR code from the owner dashboard. The dashboard's **Open in AudioStream** link also opens the app's confirmation screen. The app accepts `audiostream://pair?url=<percent-encoded-listener-url>` for that link.

Use your AudioStream username and password to sign in. For a new account or a forgotten password, ask the owner for a one-time code and select **Set or reset password with a code**. During migration, continue signing in with your Audiobookshelf credentials and select **Prepare my login** on Home when prompted. After the switch, sign in with the password you confirmed or chose. Keep the original server address to retain access to downloads.

Open a LibraryItem, select **Play**, and verify that playback starts. Close and reopen the app to check session retention. For an isolation check, download a LibraryItem and pause playback while progress uploads are unavailable. Use **Change server** to select a second fixture installation, then sign in. Repeat with a second listener on the original installation. The first account's downloads and pending progress are only available when returning to that account on the original server.

## Now Playing

Drag either timeline to preview a position. Release to jump. **Undo jump** returns to your previous position for eight seconds after a jump of at least five seconds. Tap the current chapter to see the chapter list. Books with more than six chapters also have search by title or number. Remaining times reflect the current playback speed.

**Bookmarks** holds the position where you opened the panel while you type a note. **Read ebook** opens a matching ready ebook from the server or your downloads. Use **More playback options** to see the narrator, lock the controls, or stop and close the player.

Android Back first dismisses an open panel, then minimizes Now Playing. Both skip buttons remain available on the mini-player. To end the session and remove the media card, choose **More playback options → Stop and close player**.

## Playback checks

1. Start a streamed LibraryItem. Check that the server receives one play request. Verify a skip within a file and a jump across files, then repeat with a download while offline.
2. Change the skip intervals in Settings. Verify the mini-player and lock-screen media controls use them. Pause and resume from a headset.
3. Set a nondefault speed and sleep timer. Switch apps and lock the device. Tap the media card to return to Now Playing. Check the speed, timer and position after rotating the device and after pausing.
4. Try **End of Chapter** on a chapter that ends at a file boundary. Playback should pause before continuing into the next chapter. Turn off the timer and resume.
5. Open a paired ebook and use Listen to switch back. Verify that reading and listening use the same place when timing data is available. A deliberate rewind should survive reopening the player.

## Build and verify a release APK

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
