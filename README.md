# AudioStream

AudioStream lets you find, save, and play audiobooks and read their companion ebooks in a browser or on a phone. Audiobookshelf holds your library and remembers where you stopped.

## Get started

- **Joining someone’s server?** Open the listener link from your server owner and sign in with your Audiobookshelf account. [Find and play your first audiobook](https://github.com/arah91-bit/audiostream/wiki/Find-and-play-your-first-audiobook).
- **Setting up a server?** Start with [Install with Docker](docs/self-hosting/README.md). Have your Audiobookshelf address handy. The guide also covers connecting Spokarr for on-demand imports.
- **Adding an audiobook source?** [Enable LibriVox and verify Import & Play](docs/self-hosting/add-an-audiobook-source.md).
- **Using a phone?** Open the listener link in your browser, or [download a mobile app](#download-the-mobile-apps) and connect it to the same AudioStream server.

## Find the recording you want

Search by title to find recordings in your library and any catalogs your owner has enabled. Choose the narrator or edition you want, then save it, play a library copy, or import an available recording. If the discovery feed is empty, Browse can show a **Your library** shelf from Audiobookshelf.

Unified discovery is included in **AudioStream Web v0.3.1**. Follow the [Docker quick start](docs/self-hosting/README.md) to install it, or [find and play your first audiobook](https://github.com/arah91-bit/audiostream/wiki/Find-and-play-your-first-audiobook) on an existing server.

## From Browse to Now Playing

### 1. Find the book you want

![AudioStream Browse showing The Lantern Map in a shelf of audiobooks](docs/self-hosting/images/04-browse.png)

### 2. Click Import & Play

![The Lantern Map marked On Demand with the Import and Play button](docs/self-hosting/images/05-on-demand.png)

### 3. Listen as soon as it’s ready

![The Lantern Map playing in AudioStream with chapter and book progress](docs/self-hosting/images/06-on-demand-playing.png)

Screenshots show the released web app with a sample book, a simulated import, and a short audio clip. Keep the book’s details open while it imports. If your browser blocks autoplay, the player will prompt you to tap **Play**.

## Read an ebook

Open a book and choose **Import & Read**. If you already have its audiobook, AudioStream searches just for the ebook. Open it again under **Settings → Saved → Ebooks**. For a paired EPUB, choose **Listen** in the reader or **Read ebook** in the player to switch formats. Each available volume of a collection keeps its own place.

| Format | Reader features |
| --- | --- |
| EPUB | Chapters, search, bookmarks, adjustable type, horizontal pages, auto-scroll, Speed Read and audiobook sync |
| PDF | Page navigation, zoom, auto-scroll and Speed Read on pages with readable text |

The reader needs a connection to a server built from this source. The published **v0.3.1** server image predates ebook support. [Build the server and set up ebook sources](docs/self-hosting/ereader.md) or [learn how to read and listen](https://github.com/arah91-bit/audiostream/wiki/Read-and-listen).

## Self-host it

AudioStream is a lightweight web app you run alongside Audiobookshelf and Spokarr. The illustrated guide includes Docker Compose examples for a LAN or shared Docker network, plus an HTTPS example for Caddy.

**[Install with Docker](docs/self-hosting/README.md)** · [GitHub Wiki](https://github.com/arah91-bit/audiostream/wiki) · [Releases](https://github.com/arah91-bit/audiostream/releases/latest)

## Download the mobile apps

The [Android prerelease](https://github.com/arah91-bit/audiostream/releases/tag/android-v0.1.3) includes the release-signed APK and its checksum. The [iPhone preview](https://github.com/arah91-bit/audiostream/releases/tag/mobile-preview-0.1.0) includes the unsigned device and simulator builds. Both apps live in this repository alongside the shared web and server code, and connect to the AudioStream server you host.

| Platform | Download | Source and build instructions |
| --- | --- | --- |
| Android | [APK for sideloading](https://github.com/arah91-bit/audiostream/releases/download/android-v0.1.3/AudioStream-Android.apk) (0.1.3, release-signed, Android 8.0+) | [Android source](android/) · [Build instructions](android/README.md) |
| iPhone | [Unsigned IPA](https://github.com/arah91-bit/audiostream/releases/download/mobile-preview-0.1.0/AudioStream-iPhone-Unsigned.ipa) (sign before installing, iOS 17+) · [Xcode Simulator ZIP](https://github.com/arah91-bit/audiostream/releases/download/mobile-preview-0.1.0/AudioStream-iPhone-Simulator.zip) | [iPhone source](ios/) · [Build and signing instructions](ios/README.md) |

## Development

For the server and web app, use Node.js 22.13 or later and run `npm ci`, `npm run build`, `npm run typecheck`, and `npm test`. Maintainers can follow the [image publishing instructions](https://github.com/arah91-bit/audiostream/blob/v0.1.1/README.md#publish-a-release).


[Report an issue](https://github.com/arah91-bit/audiostream/issues)


### Series metadata sources

Series pages combine enabled audiobook catalogs by default. To select providers installation-wide, set `seriesMetadataSources` in the installation's `config.json` or through the owner configuration API. Use `"all"`, one provider such as `"audible"`, or a comma-separated selection such as `"audiobookshelf,audible,audnexus"`. Supported names are `audiobookshelf`, `audible`, `spokarr`, `audiobookdb`, `audnexus`, `hardcover`, and `librivox`. Each provider's existing enablement and credential settings still apply. Include `audiobookshelf` for listener-specific library and progress metadata. Google Books provides supplemental metadata for ordinary search.
