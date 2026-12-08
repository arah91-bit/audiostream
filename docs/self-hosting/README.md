# Self-host AudioStream with Docker

Set up the published **AudioStream Web v0.3.0**, sign in, and play a book from your library. The screenshots show a clean installation connected to test services.

- [Install and play your first book](#install-and-play-your-first-book)
- [Choose a Docker network and enable HTTPS](networking.md)
- [Add an audiobook source and verify Import & Play](add-an-audiobook-source.md)
- [Listen, browse, and download books](listening.md)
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

2. Generate a one-time owner code, paste it into **One-time owner code**, and click **Open dashboard**. Redeem the code within 10 minutes.

   ```sh
   docker compose exec audiostream node server/dist/owner-cli.js code
   ```

   ![Owner sign-in showing the empty one-time code field and Open dashboard button](images/01-owner-access.png)

3. In **Listener URL**, enter the address your devices will open, for example `http://192.168.1.50:5058`. Click **Save listener URL**. Use your own server address. For phones and offline web downloads, see the [HTTPS example](networking.md#serve-audiostream-over-https-with-host-installed-caddy).

4. Under **Audiobookshelf**, enter its server URL **as seen from inside AudioStream**. Enter the API key, click **Find libraries**, select an audiobook library, and click **Verify and save Audiobookshelf**. For a separate Compose project, use a host address reachable from Docker or the [shared network example](networking.md#connect-separate-compose-projects-on-a-shared-network).

5. If you use Spokarr for on-demand imports, under **Spokarr**, enter its reachable server URL and service account credentials. Click **Save Spokarr connection**. When both checks pass, the dashboard shows **Setup ready**.

   ![Setup ready with a listener address, pairing QR, verified Audiobookshelf library, and connected Spokarr service](images/02-dashboard-ready.png)

6. Click **Continue to player**. Sign in with your Audiobookshelf account. In **Browse**, search for a title from your library, open its details, and click **Play**. Check that the playback timer advances.

Continue with the [listener guide](listening.md) or [back up your installation](operations.md#back-up-and-restore).
