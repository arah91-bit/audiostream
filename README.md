# AudioStream

AudioStream lets you find, save, and play audiobooks from a browser or phone. Audiobookshelf holds your library and remembers where you stopped.

## Get started

- **Joining someone’s server?** Open the listener link from your server owner and sign in with your Audiobookshelf account. [Find and play your first audiobook](https://github.com/arah91-bit/audiostream/wiki/Find-and-play-your-first-audiobook).
- **Setting up a server?** Start with [Install with Docker](docs/self-hosting/README.md). Have your Audiobookshelf address handy. The guide also covers connecting Spokarr for on-demand imports.
- **Using a phone?** Open the listener link in your browser, or [download a mobile app](#download-the-mobile-apps) and connect it to the same AudioStream server.

## What’s in the unified discovery preview?

On a server running the preview, search by title to find recordings in your library and any catalogs your owner has enabled. Choose the narrator or edition you want, then save it, play a library copy, or import an available recording. If the discovery feed is empty, Browse can show a **Your library** shelf from Audiobookshelf.

The published Docker release is **v0.1.1**. The unified discovery changes are available to test in [pull request #100](https://github.com/arah91-bit/audiostream/pull/100). The [preview walkthrough](https://github.com/arah91-bit/audiostream/wiki/Find-and-play-your-first-audiobook) explains which actions you’ll see.

## From Browse to Now Playing

### 1. Find the book you want

![AudioStream Browse showing The Lantern Map in a shelf of audiobooks](docs/self-hosting/images/04-browse.png)

### 2. Click Import & Play

![The Lantern Map marked On Demand with the Import and Play button](docs/self-hosting/images/05-on-demand.png)

### 3. Listen as soon as it’s ready

![The Lantern Map playing in AudioStream with chapter and book progress](docs/self-hosting/images/06-on-demand-playing.png)

Screenshots show the released web app with a sample book, a simulated import, and a short audio clip. Keep the book’s details open while it imports. If your browser blocks autoplay, the player will prompt you to tap **Play**.

## Self-host it

AudioStream is a lightweight web app you run alongside Audiobookshelf and Spokarr. The illustrated guide includes Docker Compose examples for a LAN or shared Docker network, plus an HTTPS example for Caddy.

**[Install with Docker](docs/self-hosting/README.md)** · [GitHub Wiki](https://github.com/arah91-bit/audiostream/wiki) · [Releases](https://github.com/arah91-bit/audiostream/releases/latest)

## Download the mobile apps

The [mobile preview release](https://github.com/arah91-bit/audiostream/releases/tag/mobile-preview-0.1.0) includes Android and iPhone builds and checksums. Both apps live in this repository alongside the shared web and server code, and connect to the AudioStream server you host.

| Platform | Download | Source and build instructions |
| --- | --- | --- |
| Android | [APK for sideloading](https://github.com/arah91-bit/audiostream/releases/download/mobile-preview-0.1.0/AudioStream-Android-Debug.apk) (debug-signed, Android 8.0+) | [Android source](android/) · [Build instructions](android/README.md) |
| iPhone | [Unsigned IPA](https://github.com/arah91-bit/audiostream/releases/download/mobile-preview-0.1.0/AudioStream-iPhone-Unsigned.ipa) (sign before installing, iOS 17+) · [Xcode Simulator ZIP](https://github.com/arah91-bit/audiostream/releases/download/mobile-preview-0.1.0/AudioStream-iPhone-Simulator.zip) | [iPhone source](ios/) · [Build and signing instructions](ios/README.md) |

## Development

For the server and web app, use Node.js 22 and run `npm ci`, `npm run build`, `npm run typecheck`, and `npm test`. Maintainers can follow the [image publishing instructions](https://github.com/arah91-bit/audiostream/blob/v0.1.1/README.md#publish-a-release).


[Report an issue](https://github.com/arah91-bit/audiostream/issues)
