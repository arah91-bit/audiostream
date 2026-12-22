# AudioStream for iPhone

The iPhone app bundles the same React listener as the web and Android apps. It connects to your paired AudioStream server and uses the iPhone media player for streaming and local playback.

## Read a companion ebook

Connect to a [reader-enabled server](../../docs/self-hosting/ereader.md) and choose **Import & Read** from a book’s details. The app can open EPUBs and PDFs while online. [Read and listen to the same book](https://github.com/arah91-bit/audiostream/wiki/Read-and-listen) covers the controls, available volumes and EPUB position sync.

## Build and install

On macOS with Xcode and Node.js installed, run these commands from the `audiobookshelf/` directory.

```sh
npm ci
xcodebuild -project ios/AudioStream.xcodeproj -scheme AudioStream \
  -sdk iphonesimulator -configuration Debug CODE_SIGN_IDENTITY=- build
```

The [iPhone build workflow](../../.github/workflows/ios-audiobookshelf.yml) produces a simulator app and an unsigned device IPA. Use `AudioStream-iPhone-Unsigned.ipa` in a sideloading tool that can sign an IPA for your iPhone. The simulator app runs in Xcode’s iOS Simulator.

## Pair with your server

Open the app, then type the listener URL, scan the owner’s pairing QR code, or tap **Open in AudioStream** in the owner dashboard. Confirm the address and sign in with your Audiobookshelf account. To select a different server, open **Settings** and tap **Change server**.
