# syntax=docker/dockerfile:1.7
# ==========================================================
# Mnema Talk - transcriber: text for voice messages (optional)
#   docker build -f deploy/transcriber/Dockerfile -t mnema-talk-transcriber:local .
#
#   1. program:    the Go program (cmd/transcriber), cross-compiled, pure Go
#   2. sherpa-*:   sherpa-onnx's own release build for the target
#   3. recognizer: 130 lines of C around it, cross-compiled
#   4. model:      Parakeet TDT 0.6B v3 (NVIDIA, CC BY 4.0), about 670 MB
#   5. checked:    the model against model.sha256
#   6. runtime:    distroless, no shell, no package manager, uid 65532
#
# Everything that is downloaded is pinned by version and sha256. No step runs
# code of the target platform, so linux/amd64 and linux/arm64 need no emulation.
# A model that is already on this computer saves the download, and is checked
# all the same: --build-context model=/path/to/its/folder
# ==========================================================

FROM --platform=$BUILDPLATFORM golang:1.27.5-alpine@sha256:116c17d8c68fa18fe4d06e6701246279c4640780f2b45d91282fa33b3bc8e3b1 AS program
WORKDIR /src
COPY go.mod go.sum ./
COPY cmd/transcriber/ ./cmd/transcriber/
COPY internal/ ./internal/
ARG TARGETOS TARGETARCH
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 GOOS="${TARGETOS}" GOARCH="${TARGETARCH}" \
    go build -trimpath -ldflags="-w -s" -o /out/mnema-transcriber ./cmd/transcriber

FROM scratch AS sherpa-amd64
ADD --checksum=sha256:aa6c181dc00285bb56ad0c9d7dcce77e536d44e265f96cb87da29cc8761ab242 https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.4/sherpa-onnx-v2.0.4-linux-x64-shared-lib.tar.bz2 /sherpa.tar.bz2

FROM scratch AS sherpa-arm64
ADD --checksum=sha256:1d2aa0aa974438cca101bb7cbf54995bf305ac0f6992d058f2b3fe29b5c2008c https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.4/sherpa-onnx-v2.0.4-linux-aarch64-shared-cpu-lib.tar.bz2 /sherpa.tar.bz2

FROM sherpa-${TARGETARCH} AS sherpa

FROM --platform=$BUILDPLATFORM debian:13-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979 AS recognizer
RUN apt-get update -qq && \
    apt-get install -y -qq --no-install-recommends bzip2 binutils libc6-dev \
      gcc-aarch64-linux-gnu libc6-dev-arm64-cross \
      gcc-x86-64-linux-gnu libc6-dev-amd64-cross >/dev/null
WORKDIR /build
ADD --checksum=sha256:584fab7e0a2e5efc2655fcf181f5949bf2fb506fbec0994c042cdf57b3ed277b https://raw.githubusercontent.com/k2-fsa/sherpa-onnx/v2.0.4/sherpa-onnx/c-api/c-api.h ./c-api.h
COPY --from=sherpa /sherpa.tar.bz2 ./
COPY deploy/transcriber/recognizer.c ./
ARG TARGETARCH
# --allow-shlib-undefined: the libraries want the C++ runtime of the target,
# which is in the runtime image and not here.
RUN case "${TARGETARCH}" in amd64) cc=x86_64-linux-gnu-gcc;; arm64) cc=aarch64-linux-gnu-gcc;; *) echo "unsupported ${TARGETARCH}" >&2; exit 1;; esac && \
    mkdir -p lib /out/bin /out/lib && \
    tar -xjf sherpa.tar.bz2 --strip-components=2 -C lib && \
    cp lib/libsherpa-onnx-c-api.so lib/libonnxruntime.so /out/lib/ && \
    chmod 0555 /out/lib/*.so && \
    "$cc" -std=gnu11 -O2 -Wall -Wextra -Werror -fstack-protector-strong -D_FORTIFY_SOURCE=2 \
      -fPIE -pie -Wl,-z,relro,-z,now -Wl,--allow-shlib-undefined -Wl,-rpath,/usr/local/lib \
      -I. -o /out/bin/recognizer recognizer.c -L/out/lib -lsherpa-onnx-c-api

# The sherpa-onnx project's int8 export. The commit pins it: the files on its
# release page keep their name when their content changes.
FROM scratch AS model
ADD https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/resolve/1b9656b62082e659d631466eedad15e7fa75b2e0/encoder.int8.onnx \
    https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/resolve/1b9656b62082e659d631466eedad15e7fa75b2e0/decoder.int8.onnx \
    https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/resolve/1b9656b62082e659d631466eedad15e7fa75b2e0/joiner.int8.onnx \
    https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/resolve/1b9656b62082e659d631466eedad15e7fa75b2e0/tokens.txt \
    /

# Fixed dates make this the same layer in every build: a new version of the
# program does not make anybody download the model again.
FROM --platform=$BUILDPLATFORM debian:13-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979 AS checked
COPY deploy/transcriber/model.sha256 /model.sha256
RUN --mount=type=bind,from=model,target=/in \
    cd /in && sha256sum -c --strict /model.sha256 && \
    install -D -m 0444 -t /model encoder.int8.onnx decoder.int8.onnx joiner.int8.onnx tokens.txt && \
    touch -d @0 /model/* /model

FROM scratch AS licenses
ADD --checksum=sha256:cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30 https://raw.githubusercontent.com/k2-fsa/sherpa-onnx/v2.0.4/LICENSE /sherpa-onnx.txt
ADD --checksum=sha256:2f07c72751aed99790b8a4869cf2311df85a860b22ded05fa22803587a48922c https://raw.githubusercontent.com/microsoft/onnxruntime/v1.28.2/LICENSE /onnxruntime.txt
ADD --checksum=sha256:0e07b95f3a8d6230037707c5c4a2b554d12c4cb67369669ac255635528ffcee2 https://raw.githubusercontent.com/microsoft/onnxruntime/v1.28.2/ThirdPartyNotices.txt /onnxruntime-third-party.txt
COPY LICENSE /mnema-talk.txt
COPY deploy/transcriber/NOTICE /NOTICE

FROM gcr.io/distroless/cc-debian13:nonroot@sha256:147226966a55b5d45e282d5c504872f2b0abcc2ef2a3a7eba44f8e175f872bdd
# The model first: it stays the same layer when only the program changes.
COPY --from=checked /model/ /model/
COPY --from=licenses --chmod=0444 / /licenses/
COPY --from=recognizer /out/lib/ /usr/local/lib/
COPY --from=recognizer /out/bin/recognizer /usr/local/bin/recognizer
COPY --from=program /out/mnema-transcriber /usr/local/bin/mnema-transcriber
EXPOSE 8080
USER 65532:65532
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD ["/usr/local/bin/mnema-transcriber", "health"]
ENTRYPOINT ["/usr/local/bin/mnema-transcriber"]
