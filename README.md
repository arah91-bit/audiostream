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

To configure the address from the Docker host, edit `/app/data/config.json` in the mounted data directory. Add or change `listenerUrl` in the JSON object, keeping any other settings.

```json
{
  "listenerUrl": "http://192.168.1.50:5058/"
}
```

AudioStream applies a valid file edit while it is running. If an edit fails validation, the dashboard and `docker compose logs audiostream` show which file and setting need attention. The last valid configuration stays in use across restarts. Keep the hidden last-valid files with the rest of the data directory when backing it up.

## Connect Audiobookshelf

In the owner dashboard, enter the Audiobookshelf URL as seen by the AudioStream container and the audiobook library ID. The library ID is the part after `/library/` in the Audiobookshelf web address when you open that library. Use an Audiobookshelf API key for a user who can read the selected library. AudioStream uses that key to verify the connection when you save and to check its status afterward. Listeners use their own Audiobookshelf accounts for playback and progress.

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

The selected library must contain audiobooks. If verification fails, check the file and setting reported in the dashboard or in `docker compose logs audiostream`.

## Connect Spokarr

In the owner dashboard, enter the Spokarr URL as seen by the AudioStream container and a Spokarr account with permission to submit and approve requests. To replace the service credentials, enter the new values and save. The dashboard shows which credentials are configured.

From the Docker host, set `spokarrUrl` in `/app/data/config.json` in the mounted data directory. Set `spokarrAdminUser` and `spokarrAdminPass` in `/app/data/secrets.json` and keep its permissions at `0600`. Keep the other entries in both JSON objects.

The dashboard and `docker compose logs audiostream` report failed connection checks. During a Spokarr outage, listeners can still play audiobooks from Audiobookshelf. AudioStream resumes polling existing requests when Spokarr returns, and listeners can retry GrabJobs that failed to start using their current sign-in.

## Upgrade when you choose

The setup dashboard shows the version served by the running container. To upgrade, change the `image` tag in your Compose file to the version you want and run:

```sh
docker compose pull
docker compose up -d
```

## Publish a release

Update the root package version, its lockfile entry, and the image tag in `compose.yaml` together. Pushing the matching `v<version>` tag builds the image, verifies it with a fresh Compose volume, and publishes it to GitHub Container Registry. Set the GHCR package visibility to public before sharing the first release so owners can pull the image without a GitHub account.
