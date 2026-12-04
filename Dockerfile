# Multi-stage build for self-hosted Slider on Unraid (underscore):
#   Stage 1: Compile Animal Crossing (GameCube) WebAssembly bundle with Emscripten 5.0.6
#   Stage 2: Slim Node.js 22 runtime with Unraid Tailscale hook deps (jq, wget, tini, setpriv)

FROM emscripten/emsdk:5.0.6 AS wasm-builder

WORKDIR /src
COPY . .

RUN emcmake cmake -S pc -B pc/build-web -DCMAKE_BUILD_TYPE=Release \
 && emmake make -C pc/build-web -j"$(nproc)" \
 && for f in index.html index.js index.wasm index.data shell-server.js sw.js; do \
      test -f "pc/build-web/web/$f" || { echo "Missing build output: $f"; exit 1; }; \
    done

FROM node:22-slim

ENV DEBIAN_FRONTEND=noninteractive \
    SLIDER_PORT=8080 \
    SLIDER_DATA_DIR=/data \
    SLIDER_ROMS_DIR=/roms \
    SLIDER_WEB_DIR=/app/web

# jq + wget: required by Unraid's built-in Tailscale container hook.
# tini: PID 1 signal/zombie reaper. util-linux: setpriv to drop from root to nobody:users (99:100).
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates jq wget tini util-linux \
 && rm -rf /var/lib/apt/lists/*

# Unraid Tailscale hook starts the container as root; deploy/start.sh drops to 99:100 (nobody:users).
RUN useradd --uid 99 --gid 100 --home-dir /data --no-create-home --shell /bin/sh slider \
 && mkdir -p /app /data /roms

COPY --from=wasm-builder /src/pc/build-web/web /app/web
COPY server /app/server
COPY deploy/start.sh /app/deploy/start.sh
RUN chmod +x /app/deploy/start.sh

WORKDIR /app
VOLUME ["/data", "/roms"]
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.SLIDER_PORT||8080)+'/health',{signal:AbortSignal.timeout(4000)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--", "/app/deploy/start.sh"]
