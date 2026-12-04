# AudioStream

**See a book you want? Click once and it plays.**

Search beyond your Audiobookshelf library. When you find a book you want, click **Import & Play**. AudioStream uses your Spokarr setup to get the book into Audiobookshelf and starts playback as soon as it’s ready, without leaving AudioStream. Books already in your library play immediately.

On the maintainer’s setup, new books typically started playing **20–30 seconds after the click** across a handful of titles. The wait depends on how quickly your setup finds, downloads, and imports the book.

Connect Audiobookshelf and Spokarr once. Then anyone with an Audiobookshelf account on your server can browse the wider catalog and go from finding a book to hearing it with a single click.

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

The [mobile preview release](https://github.com/arah91-bit/audiostream/releases/tag/mobile-preview-0.1.0) includes Android and iPhone builds, checksums, and the matching source archive. The apps connect to the AudioStream server you host.

| Platform | Download | Source and build instructions |
| --- | --- | --- |
| Android | [APK for sideloading](https://github.com/arah91-bit/audiostream/releases/download/mobile-preview-0.1.0/AudioStream-Android-Debug.apk) (debug-signed, Android 8.0+) | [Android source](android/) · [Build instructions](android/README.md) |
| iPhone | [Unsigned IPA](https://github.com/arah91-bit/audiostream/releases/download/mobile-preview-0.1.0/AudioStream-iPhone-Unsigned.ipa) (sign before installing, iOS 17+) · [Xcode Simulator ZIP](https://github.com/arah91-bit/audiostream/releases/download/mobile-preview-0.1.0/AudioStream-iPhone-Simulator.zip) | [iPhone source](ios/) · [Build and signing instructions](ios/README.md) |

[Download the full source ZIP](https://github.com/arah91-bit/audiostream/archive/refs/tags/mobile-preview-0.1.0.zip)

## Development

For the server and web app, use Node.js 22 and run `npm ci`, `npm run build`, `npm run typecheck`, and `npm test`. Maintainers can follow the [image publishing instructions](https://github.com/arah91-bit/audiostream/blob/v0.1.1/README.md#publish-a-release).


[Report an issue](https://github.com/arah91-bit/audiostream/issues)
