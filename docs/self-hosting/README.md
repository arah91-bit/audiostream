# Self-host AudioStream with Docker

This guide covers the [Audiobookshelf build](../../audiobookshelf/). To use a local audiobook folder with the new web and Android listener, follow [Start AudioStream](../../README.md#start-audiostream).

Set up the published **AudioStream Web v0.3.1**, sign in, and play a book from your library. The screenshots show a clean installation connected to test services.

- [Install and play your first book](#install-and-play-your-first-book)
- [Choose a Docker network and enable HTTPS](networking.md)
- [Add an audiobook source and verify Import & Play](add-an-audiobook-source.md)
- [Listen, browse, and download books](listening.md)
- [Set up the ebook reader and passage sync on a source build](ereader.md)
- [Configure, back up, and troubleshoot your installation](operations.md)
- [Verify the unified audiobook release](release-validation.md)

## Before you start

Use a Linux x86-64 Docker host for the published image. You need Docker with the Compose plugin, and a running Audiobookshelf server with a scanned audiobook library. Have an Audiobookshelf API key that can read your chosen library for setup. To enable Spokarr imports, also have a Spokarr service account that can submit and approve requests. To play books, use a regular Audiobookshelf listener login. [Audiobookshelf documentation](https://www.audiobookshelf.org/docs/) · [Spokarr project](https://github.com/BlugDeg/Spokarr)

## Install and play your first book

1. On the Docker host, open a new directory and save the [LAN Compose example](examples/compose.lan.yaml) as `compose.yaml`. It publishes port 5058 and keeps AudioStream data in a named volume.

   ```sh
   docker compose config
   docker compose pull
   docker compose up -d
   curl --fail http://localhost:5058/api/health
   ```

   Expect `{"ok":true}`. Open [the setup dashboard](http://localhost:5058/setup) on the Docker host. From another computer, use the Docker host's LAN address. If port 5058 is in use, set `AUDIOSTREAM_PORT=5059` in a `.env` file alongside Compose and use port 5059 in your browser.

**After Docker starts**, follow the [illustrated setup guide for Docker Desktop or an AI assistant](https://github.com/arah91-bit/audiostream/wiki/Docker-Quick-Start). It covers owner sign-in, connecting a library, optional audiobook sources, and checking playback.
