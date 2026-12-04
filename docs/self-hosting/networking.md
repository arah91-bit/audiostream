# Docker networking and HTTPS

AudioStream uses **backend URLs** to reach Audiobookshelf and Spokarr from its container. It uses the **listener URL** for the address you share with phones and browsers. Set both in the [owner dashboard](README.md#install-and-play-your-first-book).

## Use existing backends on your LAN

Start with the [LAN Compose file](examples/compose.lan.yaml). In the dashboard, enter backend addresses that the container can reach, such as `http://192.168.1.50:13378` for Audiobookshelf and `http://192.168.1.50:5057` for Spokarr, substituting your host and ports. Inside the AudioStream container, `localhost` refers to AudioStream itself. Keep the LAN mapping within your trusted network.

## Connect separate Compose projects on a shared network

Create a network once.

```sh
docker network create audiostream-backends
```

Add the network to the existing Audiobookshelf and Spokarr services. For example, apply this pattern to each project's existing Compose file, adding the new network alongside its existing networks.

```yaml
services:
  audiobookshelf:
    networks:
      default:
      audiostream-backends:
        aliases:
          - audiobookshelf

networks:
  audiostream-backends:
    external: true
```

For Spokarr, substitute its service name and the alias `spokarr`. Run `docker compose up -d` in each backend project so Compose attaches the services. Then save [compose.shared-network.yaml](examples/compose.shared-network.yaml) as AudioStream's `compose.yaml` and start it. In the dashboard, use the services' **internal** ports, for example `http://audiobookshelf:80` and `http://spokarr:5057`. The frontend in this example binds to host loopback. Use a host-installed reverse proxy for access from other devices.

## Serve AudioStream over HTTPS with host-installed Caddy

1. Point a domain you control at your proxy host and configure reachability for your chosen deployment. Caddy's public certificate flow needs DNS and access for certificate validation. [Caddy automatic HTTPS](https://caddyserver.com/docs/automatic-https)
2. Share the external Docker network with your backends as described above. Start AudioStream using the [loopback-only Compose example](examples/compose.shared-network.yaml).
3. Add the [Caddyfile example](examples/Caddyfile) to your host-installed Caddy configuration. Replace `listen.example.com` with your domain. Validate and reload using the commands for your Caddy installation.
4. Open `https://listen.example.com/setup` using your domain. Set **Listener URL** to that HTTPS origin and try the shared link on a second device.

If Caddy runs inside Docker, connect it to a network shared with AudioStream and proxy to `audiostream:5058` on that network. A containerized proxy's loopback address refers to the proxy container.
