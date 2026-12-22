# Configure, back up, and troubleshoot AudioStream

## Manage configuration from the host

The dashboard writes ordinary settings to `/app/data/config.json` and credentials to `/app/data/secrets.json`. To edit a named volume from the host, open a shell with `docker compose exec audiostream sh`. With a bind mount, edit those files from the mapped host directory instead. Preserve existing keys and keep `secrets.json` at permission mode `0600`.

| File | Keys |
| --- | --- |
| `config.json` | `listenerUrl`, `absUrl`, `absLibraryId`, `spokarrUrl` |
| `secrets.json` | `absApiKey`, `spokarrAdminUser`, `spokarrAdminPass`, optional `pushbulletApiKey`, and generated `sessionSecret` |

For the shared-network setup, merge values like these into `config.json`, using your own listener address and library ID.

```json
{
  "listenerUrl": "https://listen.example.com/",
  "absUrl": "http://audiobookshelf:80",
  "absLibraryId": "replace-with-your-library-id",
  "spokarrUrl": "http://spokarr:5057"
}
```

Merge the credentials into `secrets.json`, preserving the generated session secret.

```json
{
  "absApiKey": "replace-with-your-api-key",
  "spokarrAdminUser": "replace-with-your-service-username",
  "spokarrAdminPass": "replace-with-your-service-password"
}
```

To find `absLibraryId`, use the chosen library's `id` from Audiobookshelf's authenticated [list libraries endpoint](https://api.audiobookshelf.org/#get-all-libraries). Replace credentials together with their associated backend settings when moving a service. AudioStream validates edits and retains the last working settings when a candidate fails. Replacing the session secret takes effect after restart and requires listeners to sign in again.

After connecting Audiobookshelf, sign in to AudioStream on the web with an Audiobookshelf admin or root account. Select **Dashboard** at the top right of Home to reopen the connection settings.

To regain access to the owner dashboard, run this command from your AudioStream Compose project.

```sh
docker compose exec audiostream node server/dist/owner-cli.js code
```

Open `/setup` on your server and enter the private code within ten minutes. Redeeming it replaces previous owner access. For scripted access and legacy environment migration, see the [versioned operator reference](https://github.com/arah91-bit/audiostream/blob/v0.1.1/README.md#manage-the-installation-from-files).

## Enable multipart Spokarr imports

Configure a dedicated Spokarr instance with its own request database and import location for multipart acquisitions. Set its Audiobookshelf destination to a separate audiobook library and limit that library to service and administrative accounts. Keep the primary Spokarr connection in the AudioStream dashboard for discovery and single-part acquisitions.

On the host, create two directories inside one filesystem mount for AudioStream. Use one for the publisher's work files and the other for complete audiobooks. The work directory must be outside all Audiobookshelf library roots. Mount the complete-audiobook directory into Audiobookshelf and register it as a folder of the audiobook library selected in the AudioStream dashboard. In that library's scanner settings, give **Audiobookshelf metadata file** the highest precedence so Audiobookshelf reads the combined chapter list.

Add these settings to the AudioStream service's `environment` or a private `env_file`, then recreate the service. Pass the variables to the container even when Compose reads their values from a project `.env` file.

| Variable | Value |
| --- | --- |
| `MULTIPART_ABS_URL` | The same Audiobookshelf URL configured in the AudioStream dashboard |
| `MULTIPART_ABS_API_KEY` | A server API key with access to the staging and target libraries and permission to trigger scans |
| `MULTIPART_STAGING_LIBRARY_ID` | The separate audiobook library receiving multipart Spokarr imports |
| `MULTIPART_TARGET_LIBRARY_ID` | The audiobook library ID selected in the AudioStream dashboard |
| `MULTIPART_WORK_DIRECTORY` | The absolute work directory inside AudioStream, for example `/multipart/work` |
| `MULTIPART_TARGET_DIRECTORY` | The absolute complete-audiobook directory inside AudioStream, for example `/multipart/books` |
| `MULTIPART_ABS_TARGET_DIRECTORY` | The same complete-audiobook directory viewed from Audiobookshelf, for example `/audiobooks/multipart` |
| `MULTIPART_SPOKARR_URL` | The URL of the dedicated Spokarr instance |
| `MULTIPART_SPOKARR_USER`, `MULTIPART_SPOKARR_PASSWORD` | Its Spokarr administrator credentials |

Mount the common parent of the work and target directories into AudioStream as a single writable volume so the completed folder can be renamed atomically. AudioStream reads the staged tracks from Audiobookshelf and remuxes MP3, M4A, M4B, FLAC, Ogg, Opus, AAC and WAV without audio re-encoding. The container image includes FFmpeg, FFprobe and GNU Coreutils. To run the multipart tests outside the image, install these tools and use GNU Coreutils 9.4 or newer. Keep the hidden `.audiostream-publication.json` file with each published folder when backing up or restoring the library. It lets AudioStream recover the publication after a restart. The individual Spokarr staging imports remain in their own library.

## Enable Audnexus search

Under **Audnexus** in the owner dashboard, enable search and save the API URL for a deployment running Audnexus 1.15 or later. AudioStream queries the US Audible catalog through Audnexus. The default URL is `https://api.audnex.us`.

The hosted service returned HTTP 500 for title searches on December 7, 2026, citing an upstream Audible HTTP 503. An ASIN lookup succeeded on the same service. To verify search for your deployment, query `GET /books/search?q=Project%20Hail%20Mary&region=us` and look for Andy Weir’s recording narrated by Ray Porter, ASIN `B08G9PRS1K`. A self-hosted Audnexus 1.15.0 instance with working access to Audible returned that recording in AudioStream search, and AudioStream saved the selected edition. [Audnexus deployment instructions](https://github.com/laxamentumtech/audnexus#docker-swarm-deployment).

## Enable LibriVox imports

Enable **LibriVox search** in the owner dashboard. To let listeners import and play recordings, the Audiobookshelf API key used by AudioStream must have access to the selected audiobook library and permission to scan it.

Create a work directory outside every Audiobookshelf library and a publication directory registered in the selected audiobook library. Mount their common parent as one writable volume in AudioStream. Mount the publication directory in Audiobookshelf and give the scanner access to read it. Set these variables on AudioStream and recreate the container.

| Variable | Example |
| --- | --- |
| `LIBRIVOX_WORK_DIRECTORY` | `/librivox/work` inside AudioStream |
| `LIBRIVOX_TARGET_DIRECTORY` | `/librivox/books` inside AudioStream |
| `LIBRIVOX_ABS_TARGET_DIRECTORY` | `/audiobooks/librivox` inside Audiobookshelf |

Keep the hidden `.audiostream-publication.json` with each book when backing up or restoring Audiobookshelf. It records the exact recording and ordered tracks so AudioStream can verify the import after a restart.

## Back up and restore

The AudioStream volume contains the database, credentials, installation settings, and hidden configuration checkpoints. Back up Audiobookshelf and Spokarr separately. Run the following from the AudioStream Compose directory.

```sh
docker compose stop audiostream
(umask 077 && docker compose run --rm --no-deps -T --entrypoint tar audiostream \
  -czf - -C /app/data . > audiostream-data.tar.gz)
docker compose start audiostream
```

Keep the archive private. On the destination, use the matching image version and networking settings. Restore into an empty mount before starting AudioStream.

```sh
docker compose pull
docker compose run --rm --no-deps -T --entrypoint tar audiostream \
  -xzpf - -C /app/data < audiostream-data.tar.gz
docker compose up -d
```

Open the setup dashboard to verify both backends, then sign in as a listener and confirm playback. For updates, back up first, select a versioned image from [Releases](https://github.com/arah91-bit/audiostream/releases), edit the Compose image tag, and run `docker compose pull` and `docker compose up -d`.

## Troubleshoot a setup

| Symptom | What to check |
| --- | --- |
| Dashboard doesn't open | Run `docker compose ps` and `docker compose logs --tail=100 audiostream`. Verify the published port and try `/api/health`. |
| Audiobookshelf connection fails | Check the container-facing URL, verify the API key can list libraries, and select an audiobook library. |
| Spokarr connection fails | Confirm the service account can sign in and has request permissions. Existing Audiobookshelf books can still play during a Spokarr outage after setup. |
| Shared link works only on the host | Replace localhost in **Listener URL** with the domain or address your other devices can reach. |
| Offline download is unavailable | Open the player in a regular browser profile over HTTPS, check available browser storage, and finish downloading before disconnecting. |
| Owner code is rejected | Generate a fresh code from the correct Compose project and redeem it within 10 minutes. |

If you [file an issue](https://github.com/arah91-bit/audiostream/issues), include the image version, expected and actual behavior, and relevant log lines with credentials removed.

## Enable TorBox account acquisition

Set the TorBox API key under **Owner setup → Optional settings**, or set
`torboxApiKey` in `secrets.json`. Configure the Audiobookshelf API key and
three absolute paths on the AudioStream server:

- `TORBOX_WORK_DIRECTORY` holds downloads before publication.
- `TORBOX_TARGET_DIRECTORY` is the writable AudioStream mount for the destination.
- `TORBOX_ABS_TARGET_DIRECTORY` is the same destination as seen by Audiobookshelf,
  under the selected audiobook library.

Create the work and target directories on the same filesystem and keep the work
directory outside the watched library. On Play, AudioStream looks for a complete
account torrent with matching title, author and narrator credits. Label multipart
files in listening order, such as `Part 1 of 2.m4b` and `Part 2 of 2.m4b`. AudioStream checks the ordered Audiobookshelf tracks and each listener's access before playback.

## Enable personal NZB acquisition

Configure **Personal Prowlarr** and **SABnzbd** in the owner dashboard. Give AudioStream the
SABnzbd API key from **Config → General**, which allows it to track queue and history entries.

Set these paths in the AudioStream server environment, then restart it.

| Variable | Example |
| --- | --- |
| `PERSONAL_NZB_COMPLETED_DIRECTORY` | `/completed/usenet` inside AudioStream, mounted read-only |
| `PERSONAL_NZB_REMOTE_DIRECTORY` | `/downloads/complete` inside SABnzbd, mapped to the same completed directory |
| `PERSONAL_NZB_WORK_DIRECTORY` | `/acquisition/work` inside AudioStream, outside Audiobookshelf's watched folders |
| `PERSONAL_NZB_TARGET_DIRECTORY` | `/acquisition/books` inside AudioStream, writable |
| `PERSONAL_NZB_ABS_TARGET_DIRECTORY` | `/audiobooks/personal` inside Audiobookshelf, mapped to the same target directory |

Use separate completed, work and target directories. Keep work and target on the same
filesystem so AudioStream can publish a complete folder in one move. The Audiobookshelf API key
needs access to the selected audiobook library and permission to scan it. Personal NZBs are
uploaded as files to the configured local SABnzbd service. Keep SABnzbd queue and history entries
available until Audiobookshelf finishes importing the recording.

## Enable public Prowlarr acquisition through TorBox

Use the TorBox and Audiobookshelf keys and import directories above. In
`config.json`, set `publicProwlarrUrl` to the separate public Prowlarr
instance and `publicProwlarrIndexerIds` to a comma-separated list of explicitly
approved indexer IDs, such as `"4,5"`. Set `publicProwlarrApiKey` in
`secrets.json` using that instance's key. The public and personal connections
require different URLs and keys.

AudioStream verifies the selected recording against its catalog metadata
before looking up a matching complete recording on Play. Each approved
indexer must still be enabled, public, and configured for torrents. AudioStream
submits only a magnet built from a confirmed result's BitTorrent v1 hash. TorBox
can serve the cached recording or download it before AudioStream imports it.
Library and catalog search do not contact TorBox.

## Acquire personal torrents with qBittorrent

Save the personal Prowlarr URL and API key in **Owner setup → Personal Prowlarr and qBittorrent**. Release search is checked independently from the local qBittorrent Web API connection. Enter a local qBittorrent URL, username and password to use the downloader. Release searches run when listeners Play a verified catalog recording or the owner retries a matching request.

Set these environment variables on the AudioStream container and recreate it to enable torrent download and import.

| Setting | Value |
| --- | --- |
| `PERSONAL_TORRENT_REMOTE_DIRECTORY` | Absolute qBittorrent container path for the designated downloads directory |
| `PERSONAL_TORRENT_COMPLETED_DIRECTORY` | Same directory mounted read-only in the AudioStream container |
| `PERSONAL_TORRENT_WORK_DIRECTORY` | Writable AudioStream work directory outside the Audiobookshelf library |
| `PERSONAL_TORRENT_TARGET_DIRECTORY` | Writable AudioStream path to the folder where it publishes complete recordings |
| `PERSONAL_TORRENT_ABS_TARGET_DIRECTORY` | Corresponding target path in the Audiobookshelf container |

The completed mount must be separate from the work and target directories. Work and target need separate directories on the same filesystem. The target must be inside the selected Audiobookshelf audiobook library. Use an Audiobookshelf API key with access and scan permission for that library.

Personal release links and torrent data stay within the personal Prowlarr and local qBittorrent route. AudioStream watches the local download and imports the supported audio files after completion. It verifies the complete Audiobookshelf item and listener access before showing it as ready.
