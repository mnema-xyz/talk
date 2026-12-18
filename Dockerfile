# syntax=docker/dockerfile:1.7
# ==========================================================
# Mnema Talk - multi-stage build
#   1. web:     build the Vue 3 SPA (npm ci, reproducible from package-lock.json)
#   2. builder: compile the static Go binary with the SPA embedded (go:embed)
#   3. rootfs:  CA bundle, tzdata and the app user, prepared on the build machine
#   4. patched: the base image's vulnerable packages upgraded, still without emulation
#   5. runtime: minimal Alpine, non-root, no shell tools beyond busybox
# Database migrations are embedded in the binary (internal/db/migrations).
# Base images are pinned by tag and digest; Dependabot refreshes both weekly.
#
# Multi-arch (docker buildx --platform linux/amd64,linux/arm64): every build
# stage runs on the build machine ($BUILDPLATFORM). The web app is built once,
# the Go binary is cross-compiled per target (pure Go), and the runtime stage
# has no RUN step, so no target-platform emulation (QEMU) is needed.
# ==========================================================

# --- Stage 1: frontend ---
FROM --platform=$BUILDPLATFORM node:26-alpine@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5 AS web
WORKDIR /web

COPY web/package.json web/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm ci --ignore-scripts --no-audit --no-fund

COPY web/ ./
# The web app embeds the same version as the binary (vite define
# __APP_VERSION__): VERSION, else version.txt. The browser compares it with
# the server's to offer a reload after an update.
ARG VERSION=
COPY version.txt /version.txt
RUN MNEMA_VERSION="${VERSION}" npm run build

# --- Stage 2: Go binary ---
FROM --platform=$BUILDPLATFORM golang:1.27.5-alpine@sha256:116c17d8c68fa18fe4d06e6701246279c4640780f2b45d91282fa33b3bc8e3b1 AS builder
WORKDIR /src

COPY go.mod go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod \
    go mod download

COPY cmd/ ./cmd/
COPY internal/ ./internal/
COPY api/ ./api/
COPY web/web.go ./web/web.go
COPY --from=web /web/dist ./web/dist

# Release version and source revision baked into the binary
# (internal/version). The release workflow passes the release, e.g.
# --build-arg VERSION=1.2.3 --build-arg REVISION=<commit>; without VERSION
# the version from version.txt is used, the same one the web stage embedded.
ARG VERSION=
ARG REVISION=
# Set by buildx per target platform, e.g. linux/arm64 or linux/arm/v7 (GOARM=7).
ARG TARGETOS TARGETARCH TARGETVARIANT
COPY version.txt ./version.txt
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    v="${VERSION:-$(cat version.txt)}" && \
    CGO_ENABLED=0 GOOS="${TARGETOS:-linux}" GOARCH="${TARGETARCH:-amd64}" GOARM="${TARGETVARIANT#v}" \
    go build -trimpath \
      -ldflags="-w -s -X github.com/mnema-xyz/talk/internal/version.Version=${v} -X github.com/mnema-xyz/talk/internal/version.Revision=${REVISION}" \
      -o /out/mnema-talk ./cmd/server && \
    CGO_ENABLED=0 GOOS="${TARGETOS:-linux}" GOARCH="${TARGETARCH:-amd64}" GOARM="${TARGETVARIANT#v}" \
    go build -trimpath -ldflags="-w -s" -o /out/mnema-updater ./cmd/updater

# --- Stage 3: runtime files, prepared on the build machine ---
# CA bundle, time zone data and /etc/passwd are the same on every
# architecture, so they are assembled here and copied into the target image.
FROM --platform=$BUILDPLATFORM alpine:3.25.0@sha256:69447917796609cfd4bc55d0e4989e311549510ca3c5ee4eb768e25dce5f78bc AS rootfs
RUN apk add --no-cache ca-certificates tzdata
# Least-privilege runtime user. The binary writes nothing to disk except
# multipart upload temp files in /tmp; media lives in S3, data in PostgreSQL.
RUN adduser -D -H -u 10001 app

# --- Stage 4: security patches for the base image's own packages ---
# The pinned base can lag behind Alpine's package repository. The target
# platform's base image root is copied in (a plain COPY, no emulation) and the
# build machine's apk upgrades only the named packages inside it, with
# --no-scripts (nothing of the target architecture runs). Drop a package from
# the list once the pinned base ships its fixed version.
FROM --platform=$TARGETPLATFORM alpine:3.25.0@sha256:69447917796609cfd4bc55d0e4989e311549510ca3c5ee4eb768e25dce5f78bc AS targetbase
FROM --platform=$BUILDPLATFORM alpine:3.25.0@sha256:69447917796609cfd4bc55d0e4989e311549510ca3c5ee4eb768e25dce5f78bc AS patched
ARG TARGETARCH
# Bump this date whenever a scan flags a package the list below should already
# have upgraded: it is part of the layer's cache key, so a cached layer built
# before Alpine published the fix cannot be reused (CI restores BuildKit layers
# from earlier runs, which is how busybox 1.38.0-r9 outlived its r13 fix).
ARG APK_PATCH_DATE=2026-12-18
COPY --from=targetbase / /newroot/
RUN echo "apk patch date ${APK_PATCH_DATE}" && \
    case "${TARGETARCH}" in amd64) a=x86_64;; arm64) a=aarch64;; *) echo "unsupported ${TARGETARCH}" >&2; exit 1;; esac && \
    apk --root /newroot --arch "$a" --no-scripts --no-cache upgrade \
      busybox busybox-binsh ssl_client libssl3 libcrypto3

# --- Stage 5: runtime ---
FROM alpine:3.25.0@sha256:69447917796609cfd4bc55d0e4989e311549510ca3c5ee4eb768e25dce5f78bc
COPY --from=patched /newroot/ /
COPY --from=rootfs /etc/passwd /etc/group /etc/shadow /etc/
COPY --from=rootfs /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=rootfs /usr/share/zoneinfo /usr/share/zoneinfo

COPY --from=builder /out/mnema-talk /usr/local/bin/mnema-talk
# The self-update sidecar (compose profile autoupdate) runs from this same
# image with another entrypoint: it checks a new image's signature and
# provenance before the app is restarted on it.
COPY --from=builder /out/mnema-updater /usr/local/bin/mnema-updater

# The compose file of this release, for `mnema-talk setup` to derive the one
# it writes for a new installation.
COPY docker-compose.yml /usr/share/mnema/docker-compose.yml

ENV PORT=8080 \
    BIND_ADDR=0.0.0.0 \
    APP_ENV=production

# HTTP / WebSocket, and the WebRTC media port range (keep in sync with
# WEBRTC_UDP_PORT_MIN/MAX).
EXPOSE 8080
EXPOSE 50000-50050/udp

USER 10001
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/api/health >/dev/null || exit 1

ENTRYPOINT ["/usr/local/bin/mnema-talk"]
