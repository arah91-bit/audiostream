# AudioStream for iPhone

The iPhone app bundles the same React listener as the web and Android apps. It connects to your paired AudioStream server and uses the iPhone media player for streaming and local playback.

## Build and install

On macOS with Xcode and Node.js installed, run these commands from the repository root.

```sh
npm ci
xcodebuild -project ios/AudioStream.xcodeproj -scheme AudioStream \
  -sdk iphonesimulator -configuration Debug CODE_SIGNING_ALLOWED=NO build
```

The [iPhone build workflow](../.github/workflows/ios.yml) produces a simulator app and an unsigned device IPA. Use `AudioStream-iPhone-Unsigned.ipa` in a sideloading tool that can sign an IPA for your iPhone. The simulator app runs in Xcode’s iOS Simulator.

## Pair with your server

Open the app, then type the listener URL, scan the owner’s pairing QR code, or tap **Open in AudioStream** in the owner dashboard. Confirm the address and sign in with your Audiobookshelf account. To select a different server, open **Settings** and tap **Change server**.
