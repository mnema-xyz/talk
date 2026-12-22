# Multi-Platform Deployment Templates

Ready-to-use, security-hardened Docker Compose stacks for platforms beyond the
main interactive wizard (`mnema-talk setup`) and the Unraid Community Apps
templates (`github.com/mnema-xyz/unraid-templates`).

Every container image used here publishes native `linux/amd64` and `linux/arm64`
manifests:
- `ghcr.io/mnema-xyz/mnema-talk:3.3`
- `postgres:18-alpine`
- `chrislusf/seaweedfs:4.57`

## Image tags and digests

The templates pin a minor version tag (`mnema-talk:3.3`, `postgres:18-alpine`,
`caddy:2-alpine`, `seaweedfs:4.57`), which moves when a patch release is
published. Run `docker compose pull && docker compose up -d` to update. To
freeze an image, pin it by digest: `docker buildx imagetools inspect <image>`
prints the digest, and `image: <image>@sha256:<digest>` (or `MNEMA_IMAGE` for
Mnema Talk) keeps that exact build until you change it. Mnema Talk release
images are signed with cosign and carry SLSA provenance, so you can verify a
digest before you pin it (see `SECURITY.md`).

## Available Templates

| Platform | Folder | Notes |
|---|---|---|
| **Bare VPS / Linux + Caddy (Auto-TLS)** | [vps-caddy/](vps-caddy/) | Includes Caddy 2 with automatic Let's Encrypt HTTPS and WebSocket proxying |
| **Portainer** | [portainer/](portainer/) | Ready for Portainer Stacks (Web editor or Git repository) with named volumes |
| **Synology DSM (Container Manager)** | [synology/](synology/) | Bind mounts under `/volume1/docker/mnema-talk/` and DSM Reverse Proxy setup |
| **Coolify / Dokploy** | [coolify/](coolify/) | Ready for PaaS Compose stacks with proxy-managed HTTPS |

Platform guides (including **Umbrel**, **CasaOS / ZimaOS**, and **TrueNAS**):
[doc/platform-notes.md](../../doc/platform-notes.md).

## Required Environment Variables

Every template expects the same five required values:

| Variable | Requirement | How to generate |
|---|---|---|
| `PUBLIC_URL` | Full HTTPS URL members open, e.g. `https://chat.example.com` | Your domain |
| `JWT_SECRET` | Random secret, at least 32 characters | `openssl rand -hex 32` |
| `POSTGRES_PASSWORD` | Random database password | `openssl rand -hex 16` |
| `S3_SECRET_KEY` | At least 8 chars (`A-Za-z0-9._~+/=-` only) | `openssl rand -hex 16` |
| `ADMIN_INITIAL_PASSWORD` | First-start Owner password, at least 14 chars (delete after first sign-in) | `openssl rand -base64 18` |

## Inbound Ports

Forward or open only these three entries (never expose `8080`, `5432`, or `8333`):

- `443/tcp` (and `80/tcp` for HTTP-01 TLS issuance) to your reverse proxy
- `50000-50050/udp` directly to the host (voice, video, screen share)
- `3479/udp` and `3479/tcp` directly to the host (built-in TURN relay)

After startup, verify the installation inside the app container:

```sh
docker compose exec app mnema-talk doctor
```
