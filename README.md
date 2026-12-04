# AudioStream

AudioStream provides a web player for your Audiobookshelf library and uses Spokarr for on-demand acquisition.

## Start AudioStream

Save [compose.yaml](compose.yaml) from the release you want to run in a new directory. From that directory, run:

```sh
docker compose pull
docker compose up -d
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

A successful check returns HTTP 204. Use the published port from your Compose configuration. The `establish` command replaces any previous owner credential and clears any outstanding code. Keep the token private. Browser sessions use one-time codes and are independent of Audiobookshelf listener sign-in. Use HTTPS when administering the installation over an untrusted network.

## Share the listener address

In the owner dashboard, save the full HTTP or HTTPS URL your listeners can reach on your LAN, VPN, or public domain. Share the pairing link or have a listener scan its QR code. Both open that address. Use HTTPS for offline playback in the web app on other devices.

In the installed Android or iPhone app, enter the URL or scan the listener QR code. You can also tap **Open in AudioStream** in the dashboard on your phone. Confirm the address and sign in with your Audiobookshelf account. Use **Change server** to switch installations. Your downloads and pending listening progress follow the original server and Audiobookshelf account.

For development builds, see the [Android build and install instructions](android/README.md) and the [iPhone build and sideload instructions](ios/README.md).

To configure the address from the Docker host, edit `/app/data/config.json` in the mounted data directory. Add or change `listenerUrl` in the JSON object, keeping any other settings.

```json
{
  "listenerUrl": "http://192.168.1.50:5058/"
}
```

AudioStream applies a valid file edit while it is running. If an edit fails validation, the dashboard and `docker compose logs audiostream` show which file and setting need attention. The last valid configuration stays in use across restarts. Keep the hidden protected configuration checkpoint with the rest of the data directory when backing it up.

## Connect Audiobookshelf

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

## Connect Spokarr

In the owner dashboard, enter the Spokarr URL as seen by the AudioStream container and a Spokarr account with permission to submit and approve requests. To replace the service credentials, enter the new values and save. The dashboard shows which credentials are configured.

From the Docker host, set `spokarrUrl` in `/app/data/config.json` in the mounted data directory. Set `spokarrAdminUser` and `spokarrAdminPass` in `/app/data/secrets.json` and keep its permissions at `0600`. Keep the other entries in both JSON objects.

The dashboard and `docker compose logs audiostream` report failed connection checks. During a Spokarr outage, listeners can still play audiobooks from Audiobookshelf. AudioStream resumes polling existing requests when Spokarr returns, and listeners can retry GrabJobs that failed to start using their current sign-in.

## Manage the installation from files

The dashboard reports Audiobookshelf and Spokarr separately. Setup is ready after both checks pass. To check from the Docker host, use the bearer token from [Establish owner access](#establish-owner-access).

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

For a bind mount, copy or extract the whole directory on the host, including dotfiles, and preserve ownership and permissions so the container can read it. Audiobookshelf retains books and listening progress, and Spokarr retains acquisition data. Connect the restored installation to those servers and verify both connection checks and listener resume. A browser needs a new owner code or listener sign-in if its cookies don't apply to the destination address.

## Offline downloads

Offline downloads save audio in bounded chunks. When the server supports byte ranges and supplies a strong ETag, a retry can start at the next missing chunk. If the server ignores ranges or supplies no strong ETag, retries read from byte zero and compare the incoming bytes with saved chunks before reusing them. The browser can reuse matching stored chunks, and the server has to retransmit those bytes for verification.

## Publish a release

Update the root package version, its lockfile entry, and the image tag in `compose.yaml` together. Pushing the matching `v<version>` tag builds the image, verifies it with a fresh Compose volume, and publishes it to GitHub Container Registry. Set the GHCR package visibility to public before sharing the first release so owners can pull the image without a GitHub account.
