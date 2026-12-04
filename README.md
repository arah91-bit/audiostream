# AudioStream

**Find your next audiobook and start listening from the same screen.**

AudioStream is a lightweight, self-hosted web player for Audiobookshelf. It brings the feel of an on-demand streaming app to the library you already run. Browse for something new, see which editions you already own, and pick up where you left off with your Audiobookshelf account.

**[Install with Docker](docs/self-hosting/README.md)** · [GitHub Wiki](https://github.com/arah91-bit/audiostream/wiki) · [Releases](https://github.com/arah91-bit/audiostream/releases/latest)

## From “what should I listen to?” to pressing play

Say you finish a book and want the next one in the series. Search for it in AudioStream. If it’s already in your library, open it and press **Play**. If it’s missing, **Import & Play** sends the request through Spokarr. You can follow its progress in **Saved** and start listening once the book is available in Audiobookshelf.

- **One place to browse and listen.** Search, compare editions, save books for later, and build a queue from the player.
- **Your existing Audiobookshelf setup.** Keep your library, listener accounts, and listening progress in Audiobookshelf. AudioStream gives them a browser-based listening interface.
- **Listening controls for long books.** Jump between chapters, adjust playback speed, add bookmarks, or set a sleep timer. Download a book before leaving Wi-Fi for offline listening in the web player.

## A look at the app

### Browse for your next book

![AudioStream Browse showing search, genre filters, and a shelf of audiobook covers](docs/self-hosting/images/04-browse.png)

### Request a title you don’t own yet

![Book details for an on-demand audiobook with Import and Play and Import and Save controls](docs/self-hosting/images/05-on-demand.png)

### Settle in and listen

![AudioStream Now Playing showing chapter and book progress, playback controls, speed, sleep timer, and bookmarks](docs/self-hosting/images/03-now-playing.png)

Screenshots show the released web app with sample books.

## Self-host it

The Docker guide walks you through connecting Audiobookshelf and Spokarr, choosing a library, and playing your first book. It includes copyable Compose files for a LAN or shared Docker network and an HTTPS example for Caddy. [Open the illustrated setup guide](docs/self-hosting/README.md).

## Development

See the source-build instructions for [Android](android/README.md) and [iPhone](ios/README.md). For the server and web app, use Node.js 22 and run `npm ci`, `npm run build`, `npm run typecheck`, and `npm test`. Maintainers can follow the [image publishing instructions](https://github.com/arah91-bit/audiostream/blob/v0.1.1/README.md#publish-a-release).


[Report an issue](https://github.com/arah91-bit/audiostream/issues)
