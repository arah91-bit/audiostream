# AudioStream

AudioStream serves a local audiobook library to web, Android and iPhone listeners. Each login has separate reading and listening positions, bookmarks, a play queue, statistics and goals.

[Download Android 0.1.8](https://github.com/arah91-bit/audiostream/releases/download/android-v0.1.8/AudioStream-Android.apk) · [See the new player and library](docs/ui-implementation-2026-12-21.md) · [Install the server](#start-audiostream)

**Already using Audiobookshelf?** The [Audiobookshelf build](audiobookshelf/) retains HLS streaming, quality profiles, additional catalogs and its existing mobile clients. Build that version from `audiobookshelf/` if you depend on those features. Keep the same Compose project name, volume and environment file when moving an existing installation.

To switch to local playback, keep Audiobookshelf running and follow the [account and library upgrade guide](docs/standalone-upgrade.md). Rehearse with a copy of your data before changing a live server. Existing installations stay in migration mode until the final import.

## Download the mobile apps

- **Android 8.0 or newer** — [Signed APK](https://github.com/arah91-bit/audiostream/releases/download/android-v0.1.8/AudioStream-Android.apk) · [SHA-256 checksum](https://github.com/arah91-bit/audiostream/releases/download/android-v0.1.8/AudioStream-Android.apk.sha256) · [Android build guide](android/README.md)
- **iPhone** — [Build and sign the current app](ios/README.md). The [earlier iPhone prerelease](https://github.com/arah91-bit/audiostream/releases/tag/ios-v0.1.1) pairs with the Audiobookshelf build.

Use the same server URL after an update to keep access to your downloads. To connect a new phone, open the owner dashboard and scan its pairing QR code.

## Start AudioStream

For a new installation, set `AUDIOSTREAM_LIBRARY_PATH` in `.env` to your audiobook directory. Compose mounts this directory read-only. See [library layout, formats and read-along](docs/standalone-media.md).

The pinned release image predates standalone mode. Build the current checkout from the repository root. For subsequent commands in this guide, keep both Compose files selected with `COMPOSE_FILE`.

```sh
export COMPOSE_FILE=compose.yaml:compose.local.yaml
docker compose up -d --build
```

Open [the setup dashboard](http://localhost:5058/setup) from the Docker host. From another device, use the Docker host's address in place of `localhost`. Set `AUDIOSTREAM_PORT` in the Compose project's `.env` file to change the published port.

Compose creates the `audiostream-data` volume at `/app/data` in the container. Keep that volume when recreating the service.

## Establish owner access

Run this command on the Docker host from the directory containing the Compose file.

```sh
docker compose exec audiostream node server/dist/owner-cli.js code
```

Paste the code into the setup dashboard at `/setup`. A code expires after 10 minutes and can be used once. If you lose access, run the same command and redeem the new code. Redeeming it revokes the previous owner credential. Server settings, secrets, and listener data stay in place.

Run these commands to establish and verify access without opening the dashboard.

```sh
OWNER_TOKEN="$(docker compose exec -T audiostream node server/dist/owner-cli.js establish)"
curl --fail --silent --show-error \
  -H "Authorization: Bearer $OWNER_TOKEN" \
  http://localhost:5058/api/owner/session
```

A successful check returns HTTP 204. Use the published port from your Compose configuration. The `establish` command replaces any previous owner credential and clears any outstanding code. Keep the token private. In **Listener accounts**, create a username for each listener. Share the ten-minute setup code privately. On the sign-in screen, select **Set or reset password with a code**. Use a new password of at least 12 characters. To give an active listener dashboard access, run `docker compose exec audiostream node server/dist/owner-cli.js grant-admin USERNAME` and sign in again. Use a one-time owner code for initial setup or recovery. Use HTTPS when administering the installation over an untrusted network.

## Share the listener address

In the owner dashboard, save the full HTTP or HTTPS URL your listeners can reach on your LAN, VPN, or public domain. Share the pairing link or have a listener scan its QR code. Both open that address. Use HTTPS for offline playback in the web app on other devices.

In the installed Android app, enter that URL or choose **Scan pairing QR** to scan the dashboard code. You can also choose **Open in AudioStream for Android** from the dashboard on the phone. Confirm the displayed address, then sign in with your listener account. **Change server** lets you switch installations. Your downloads and pending listening progress follow the original server and listener account.

To configure the address from the Docker host, edit `/app/data/config.json` in the mounted data directory. Add or change `listenerUrl` in the JSON object, keeping any other settings.

```json
{
  "listenerUrl": "http://192.168.1.50:5058/"
}
```

AudioStream applies a valid file edit while it is running. If an edit fails validation, the dashboard and `docker compose logs audiostream` show which file and setting need attention. The last valid configuration stays in use across restarts. Keep the hidden protected configuration checkpoint with the rest of the data directory when backing it up.

## Audiobookshelf during migration only

Skip this section for standalone installations.

In the owner dashboard, enter the Audiobookshelf URL as seen by the AudioStream container and an API key. Click **Find libraries**, choose the audiobook library by name, then click **Verify and save Audiobookshelf**. Use an Audiobookshelf API key for a user who can read the selected library. AudioStream uses that key to verify the connection when you save and to check its status afterward. Listeners use their own Audiobookshelf accounts for playback and progress.

From the Docker host, add `absUrl` and `absLibraryId` to `/app/data/config.json` in the mounted data directory. Add `absApiKey` to `/app/data/secrets.json` and restrict it to the account running AudioStream (`chmod 600`). Keep other entries in both JSON objects.

```json
{
  "absUrl": "http://audiobookshelf:80",
  "absLibraryId": "your-library-id"
}
```

```json
{
  "absApiKey": "your-audiobookshelf-api-key"
}
```

For file setup, use the selected library’s `id` from Audiobookshelf’s `GET /api/libraries` response, authenticated with the same API key as a bearer token. The selected library must contain audiobooks. If verification fails, check the file and setting reported in the dashboard or in `docker compose logs audiostream`.

## Optional Spokarr acquisition

Standalone installations work without a request source. Spokarr 0.16.1 requires Audiobookshelf for setup. The integration stays off by default after cutover. Only if your source works independently and imports into the mounted library, set `AUDIOSTREAM_INDEPENDENT_SPOKARR=true` and recreate the service. Check local playback before enabling automatic series requests.

In the owner dashboard, enter the Spokarr URL as seen by the AudioStream container and a Spokarr account with permission to submit and approve requests. To replace the service credentials, enter the new values and save. The dashboard shows which credentials are configured.

From the Docker host, set `spokarrUrl` in `/app/data/config.json` in the mounted data directory. Set `spokarrAdminUser` and `spokarrAdminPass` in `/app/data/secrets.json` and keep its permissions at `0600`. Keep the other entries in both JSON objects.

The dashboard and `docker compose logs audiostream` report failed connection checks. During a Spokarr outage, listeners can still play existing audiobooks. AudioStream resumes polling existing requests when Spokarr returns, and listeners can retry GrabJobs that failed to start using their current sign-in.

## Connect local speech and Ollama

Open **/setup → Passage sync** to save a sync preference and verify optional local services. Audiobook playback and the reader work without either service. The reader pilot has its own sync settings. [Follow the local model setup guide](https://github.com/arah91-bit/audiostream/wiki/Connect-local-speech-and-Ollama).

## Manage the installation from files

The dashboard shows library and request availability separately. Standalone playback only needs a readable media directory. The ABS settings below apply only to migration. To check from the Docker host, use the bearer token from [Establish owner access](#establish-owner-access).

```sh
curl --fail --silent --show-error \
  -H "Authorization: Bearer $OWNER_TOKEN" \
  http://localhost:5058/api/owner/configuration
docker compose logs --tail=100 audiostream
```

The configuration response includes `ready`, per-service `connections`, a rejected edit's `diagnostic` and any `candidateConnections` from its checks, and any `restartRequired` fields. The service's `/api/health` endpoint reports whether AudioStream itself is running.

Edit the JSON objects in the mounted data directory. Use `docker compose exec audiostream sh` to access a named volume from inside the container, or edit the files on the host if you configured a bind mount. Keep existing keys when changing one setting. Keep `secrets.json` at mode `0600` and owned by the account running AudioStream. When replacing a URL and credentials together, save both files and wait for validation after the second save. You can also submit the related keys in a single authenticated `PATCH /api/owner/configuration` request. Once a connection has been configured, keep all its required fields and replace them as needed.

| File | Setting | Applies |
| --- | --- | --- |
| `config.json` | `listenerUrl` | Immediately after validation. Public-facing HTTP or HTTPS address for links and QR codes. |
| `config.json` | `absUrl` | After checking the Audiobookshelf URL as seen by the container. |
| `config.json` | `absLibraryId` | After verifying that the selected library contains audiobooks. |
| `secrets.json` | `absApiKey` | After verifying that the key can read the selected library. |
| `config.json` | `spokarrUrl` | After checking the Spokarr URL as seen by the container. |
| `secrets.json` | `spokarrAdminUser`, `spokarrAdminPass` | After verifying that the service account can sign in and read requests. Use an account that can submit and approve requests. |
| `secrets.json` | `pushbulletApiKey` | After verifying the optional Pushbullet access token. Use `""` or **Disable Pushbullet alerts** to turn off notifications. |
| `secrets.json` | `sessionSecret` | On restart. AudioStream generates a persistent secret on first setup. Use `openssl rand -hex 32` to generate a replacement. After restart, listeners sign in again. |

When validation rejects a candidate, correct the indicated file and field. For a session-secret replacement, wait until the dashboard, configuration response, or logs indicate that a restart is required, then run `docker compose restart audiostream`. Dashboard fields show which credentials are configured. The secret values themselves are in the protected file.

The Compose host controls the published `AUDIOSTREAM_PORT`, mounted storage, and image tag. The container's bootstrap environment sets `PORT` (internal HTTP port, default `5058`), `DB_PATH` (default `/app/data/audiostream.db` in the image, with installation files alongside it), and `NODE_ENV` (`production` in the image). Changes to that environment require recreating the service. Match the Compose port mapping if changing the internal port, and keep the database and installation files on persistent storage. Listener preferences are managed by each listener in the player.

## Ebook sources

With acquisition configured on web/PWA, **Import & Play** and **Import & Read** both start the existing
Spokarr audiobook grab and a companion ebook search for a new book. The chosen
format opens when ready if the listener is still on that book. Saved shows
both formats as they finish. For an audiobook already in the library,
**Import & Read** requests only the companion ebook. It checks the selected
local book folder first, including items without an ASIN. No automatic
backfill runs on the rest of the library.

During migration AudioStream checks the selected ABS item’s primary ebook or a
supplementary EPUB/PDF named for the book. It next searches configured Prowlarr
indexers for ebook category 7020. If no usable file arrives, AudioStream tries your configured
catalogs and [Project Gutenberg's OPDS catalog](https://www.gutenberg.org/ebooks/offline_catalogs).
The ebook can finish before Spokarr imports the audiobook. If Spokarr supplies an
audiobook later, AudioStream checks it for a companion too.

Set these variables in the server process environment or pass them to the
container's `environment`. See [the example environment](.env.example).

| Variable | Value |
| --- | --- |
| `EBOOK_CATALOGS` | JSON array of named OPDS 1 search endpoints with `name`, `searchUrl` and optional `downloadOrigins` array |
| `EBOOK_ANNA_OPDS` | Owner-operated OPDS 1 search endpoint for Anna’s Archive metadata |
| `EBOOK_ANNA_URL`, `EBOOK_ANNA_KEY` | HTTPS mirror origin and member key for direct search and downloads |
| `EBOOK_ANNA_INDEX` | Absolute path inside the server to the local SQLite metadata index |
| `EBOOK_ANNA_MEMBER_DELIVERY` | Opt in with `true` to accept public HTTPS delivery hosts returned by the member API |
| `EBOOK_ANNA_DOWNLOAD_ORIGINS` | Additional allowed download origins, comma-separated |
| `EBOOK_MOBILISM_OPDS` | Owner-operated OPDS 1 endpoint for Mobilism results with direct ebook links |
| `EBOOK_MOBILISM_DOWNLOAD_ORIGINS` | Additional allowed download origins, comma-separated |
| `EBOOK_GUTENBERG` | Set to `false` to disable the default Project Gutenberg source |

Each OPDS search URL uses `{query}` for the URL-encoded title and first author.
Return Atom entries with a stable ID, title, author and language. Supply EPUB
or PDF links as OPDS acquisition links with MIME type `application/epub+zip`
or `application/pdf`. Include volume and translator information when relevant.
Matching happens per listing. A conflicting listing does not disqualify other
editions. A translation without language information can still require review
if there is no better match.

### Automatic ebook downloads

The deployed server uses its existing personal and public Prowlarr settings,
indexer exclusions, priorities and completed-download mounts. The ebook search
runs independently of the audiobook. All enabled personal indexers can be used
unless excluded. Public searches are limited to approved public torrent indexers.
The server sends the title and first author to those services.

SABnzbd handles Usenet, and qBittorrent handles torrents, including public
magnets. Downloads use the clients' existing storage and seeding policies.
For a standalone installation set the connection URLs in `config.json`
(`personalProwlarrUrl`, `publicProwlarrUrl`, `publicProwlarrIndexerIds`,
`qBittorrentUrl`, `qBittorrentUsername`, `sabnzbdUrl`) and the corresponding
API keys and qBittorrent password in `secrets.json`. The public indexer IDs
are a comma-separated list. Only configure the services you want to use.
Pass `PERSONAL_TORRENT_REMOTE_DIRECTORY` and `PERSONAL_TORRENT_COMPLETED_DIRECTORY`
for torrents, or `PERSONAL_NZB_REMOTE_DIRECTORY` and `PERSONAL_NZB_COMPLETED_DIRECTORY`
for Usenet. The remote path is the downloader's directory. Bind-mount it
read-only at the completed path inside AudioStream.

The importer matches title and author, accepting the known series name in a
title and common variations in author order. Missing language defaults to
English. Explicit language or volume conflicts and multi-volume ranges are
rejected. Among compatible listings, the importer prefers EPUB, then a
confirmed volume number, then an explicit language match. Indexer priority
or catalog order breaks remaining ties. Missing series numbers are allowed.

The importer checks size, format and available EPUB metadata and rejects
ambiguous file sets. It checks up to three matching tags per downloader route
to reuse earlier jobs before submitting another download. It tries up to three
releases within a 20-minute window, then continues through the ebook catalogs.
Timeouts do not delete downloader jobs. Simultaneous requests for the same
title, subtitle, authors, series and language share the search. Completed
files are copied into the listener's ebook store.
Use only sources and files you are authorized to access.

### Anna’s Archive

Set `EBOOK_ANNA_URL` to the trusted HTTPS mirror origin (without a path)
and `EBOOK_ANNA_KEY` to an active member API key. Keep the key private.
Use only files you have permission to download.

#### Local metadata search

Build an index on the host using the EPUB and PDF metadata from the
[2023 Parquet snapshot](https://huggingface.co/datasets/P1ayer-1/annas-archive-index).
Download its 18 data shards into a staging directory. The snapshot has limited
coverage, especially for newer titles. It contains metadata, not ebook files.

```sh
mkdir -p data
uv run --with duckdb python scripts/build-anna-index.py data/anna.db /path/to/shards/*.parquet
```

Mount the output in the server's data directory. If you use the named
Compose volume, copy the file into that volume at `/app/data/anna.db`.

```dotenv
EBOOK_ANNA_INDEX=/app/data/anna.db
EBOOK_ANNA_MEMBER_DELIVERY=true
```

Leave `EBOOK_ANNA_OPDS` unset. Search uses the index without fetching HTML.
Rerun the builder with a complete set of compatible shards to replace the
database atomically. The next lookup opens the new file. The index does
not update itself.

An OPDS endpoint takes precedence over the index. Without either, AudioStream
searches HTML, which can be blocked by a browser challenge. For any of these
sources, AudioStream selects the best matching hash automatically. Each
catalog search makes at most one member request, which may consume quota.
The importer checks the file hash, format and available EPUB metadata
before saving.

By default list additional trusted delivery origins in
`EBOOK_ANNA_DOWNLOAD_ORIGINS` (comma-separated HTTPS origins). Opting into
member delivery also permits an API-provided HTTPS hostname on port 443,
using a public IPv4 address and no redirects. This does not authorize arbitrary
links from the local metadata. A 403 “Not a member” response requires an
active fast-download membership for the configured key.

To build this checkout as a separate standalone instance, use
`docker compose -f compose.yaml -f compose.local.yaml up -d --build`.
The base Compose file alone uses the pinned release image.

Mobilism requires an OPDS feed with resolved direct links. A forum thread or
file-host landing page cannot be imported as an ebook.

## Read a book on the web

Open a ready ebook with **Read**. Scroll through chapters or PDF pages, or choose **Auto-scroll** for hands-free reading. Tap the page to pause. Set the pace in the reader’s **Settings**. For an EPUB you can also choose **Horizontal pages**, search the book, bookmark a passage, and return after a jump. The browser remembers each listener’s appearance settings, EPUB position, bookmarks and PDF page.

Choose **Fullscreen** above the book for a clear page. Tap the page to show the chapter or page controls, **Settings** and **Exit fullscreen**. Tap again to hide the controls. Changing the type or margins keeps your place. **Speed Read** is available for EPUBs and for individual PDF pages with readable text in a reliable order.

### Recover a missing ebook

When a new search fails, finds no match, or needs an edition decision, AudioStream sends a note to the owner’s configured Pushbullet account. Set the Pushbullet access token in the owner dashboard’s **Optional settings**. Existing unresolved requests appear in **Ebook imports** without triggering old alerts.

In the owner dashboard at `/setup#ebooks`, select the request, check the title, edition and listener, then paste a direct download URL and choose **Import ebook**. Use a public HTTPS host on the standard port with a direct EPUB or PDF file up to 64 MiB. Redirects, sign-in pages and private network addresses are unsupported. AudioStream checks the file and makes it available to that listener. You choose the matching edition. A failed download leaves the request open for another attempt.

## Upgrade when you choose

The setup dashboard shows the version served by the running container. To upgrade, change the `image` tag in your Compose file to the version you want and run:

```sh
docker compose pull
docker compose up -d
```

### Migrate an environment-configured installation

Before upgrading, [back up the data mount](#back-up-and-restore). Keep the same mount and database path. Make sure your Compose service still passes any legacy backend variables into the container for its first start on the new version.

AudioStream imports `ABS_URL`, `ABS_LIBRARY_ID`, and `SPOKARR_URL` into `config.json`. It imports `SPOKARR_ADMIN_USER`, `SPOKARR_ADMIN_PASS`, `PUSHBULLET_API_KEY`, and `SESSION_SECRET` into `secrets.json`. The import runs only when there are no saved installation files or checkpoints. An existing listener database from an environment-configured release also keeps the former default library and backend addresses if their variables were unset. A fresh installation starts with blank backend settings and generates its session secret.

Open `/setup` after the upgrade. Add an Audiobookshelf API key to verify the imported library. Listeners can keep using the library while it awaits verification. A replacement Audiobookshelf URL or library ID requires an API key that can verify the candidate library. An existing listener cookie can continue on the imported Audiobookshelf server if the installation had a persistent `SESSION_SECRET`. Listeners sign in again if the previous process generated its own secret. Once the settings are saved, dashboard and file edits take precedence at restart. Remove the migrated backend variables from the Compose service when convenient.

### Back up and restore

Back up the entire mount at `/app/data`. It contains the listener database, owner access, configuration, secrets, and hidden checkpoints. Stop AudioStream before copying it and protect the backup as you would `secrets.json`.

```sh
docker compose stop audiostream
(umask 077 && docker compose run --rm --no-deps -T --entrypoint tar audiostream \
  -czf - -C /app/data . > audiostream-data.tar.gz)
docker compose start audiostream
```

On the destination host, use the matching image version and Compose settings, including any custom database path and networking needed to reach your backends. Copy the archive there and extract it into a new, empty mount before starting AudioStream. For a named volume, run the following from the destination Compose project.

```sh
docker compose pull
docker compose run --rm --no-deps -T --entrypoint tar audiostream \
  -xzpf - -C /app/data < audiostream-data.tar.gz
docker compose up -d
```

For a bind mount, copy or extract the whole directory on the host, including dotfiles, and preserve ownership and permissions so the container can read it. Back up your read-only media separately. Standalone listening progress lives in the AudioStream database. During migration keep ABS data too. Verify a listener can sign in and resume after restoration. A browser needs a new owner code or listener sign-in if its cookies don't apply to the destination address.

## Offline downloads

In **Settings**, choose a per-device storage limit to download the current and next queued audiobook automatically. This is off by default and can use mobile data. Existing downloads count toward the limit. Automatic downloads skip unknown sizes and never evict books. When connected, downloaded playback allows up to 150 ms to check for a newer position on the server.

Offline downloads save audio in bounded chunks. When the server supports byte ranges and supplies a strong ETag, a retry can start at the next missing chunk. If the server ignores ranges or supplies no strong ETag, retries read from byte zero and compare the incoming bytes with saved chunks before reusing them. The browser can reuse matching stored chunks, and the server has to retransmit those bytes for verification.

## Development

Use Node.js 22.13 or later and install FFmpeg. From the repository root, run `npm ci`, `npm run build`, `npm run typecheck` and `npm test`. To test the [Audiobookshelf build](audiobookshelf/), run the same commands inside `audiobookshelf/`. Each build has its own lockfile, server, web listener and native projects.

## Publish a release

Update the root package version, its lockfile entry, and the image tag in `compose.yaml` together. Pushing the matching `v<version>` tag builds the image, verifies it with a fresh Compose volume, and publishes it to GitHub Container Registry. Set the GHCR package visibility to public before sharing the first release so owners can pull the image without a GitHub account.
