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

## Upgrade when you choose

The setup dashboard shows the version served by the running container. To upgrade, change the `image` tag in your Compose file to the version you want and run:

```sh
docker compose pull
docker compose up -d
```

## Publish a release

Update the root package version, its lockfile entry, and the image tag in `compose.yaml` together. Pushing the matching `v<version>` tag builds the image, verifies it with a fresh Compose volume, and publishes it to GitHub Container Registry. Set the GHCR package visibility to public before sharing the first release so owners can pull the image without a GitHub account.
