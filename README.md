# AudioStream

AudioStream is a self-hosted web player for your Audiobookshelf library. Connect Spokarr to discover audiobooks and request titles you don't own. Each listener signs in with their own Audiobookshelf account.

**[Start with the illustrated Docker guide](docs/self-hosting/README.md)** · [GitHub Wiki](https://github.com/arah91-bit/audiostream/wiki) · [Download the published release](https://github.com/arah91-bit/audiostream/releases/latest) · [Report an issue](https://github.com/arah91-bit/audiostream/issues)

![AudioStream web player with chapter navigation and playback controls](docs/self-hosting/images/03-now-playing.png)

The guide uses the published AudioStream Web image, with examples for a LAN install, a shared Docker network, and HTTPS behind Caddy. See the guide for first playback, offline downloads, configuration, backups, and troubleshooting.

## Development

See the source-build instructions for [Android](android/README.md) and [iPhone](ios/README.md). For the server and web app, use Node.js 22 and run `npm ci`, `npm run build`, `npm run typecheck`, and `npm test`. Maintainers can follow the [image publishing instructions](https://github.com/arah91-bit/audiostream/blob/v0.1.1/README.md#publish-a-release).
