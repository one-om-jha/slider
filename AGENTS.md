# Slider (Self-Hosted Fork)

Fork of `turtlekiosk/slider` (`web-release` branch) hosted on `underscore` (Unraid) behind Unraid's built-in Tailscale Funnel (`https://slider.longhair-fahrenheit.ts.net`) with Pocket ID OIDC authentication.

## Layout

- `pc/web/shell-server.js` — Client integration for server ROM download/ETag cache (`/api/rom`), persistent save slot UI (launch screen + Settings), and auto-upload on `window._stampSave(slot)`.
- `server/server.mjs` — Zero-dependency Node.js 22 HTTP server serving static Emscripten output, Pocket ID OIDC auth, ROM API, and Save Slots API.
- `server/auth.mjs` — Pocket ID public PKCE OIDC client (30-day session cookie, refresh renewal, Origin CSRF check).
- `server/rom.mjs` — Scans `/roms` (`/mnt/user/games/roms/ngc`) for Animal Crossing USA Rev 0 (`GAFE01`) `.iso`/`.gcm`/`.ciso`, converts ISO/GCM to CISO once into `/data/rom-cache/`, and serves with ETag.
- `server/saves.mjs` — Persistent multi-slot `.gci` storage in `/data/saves/` with atomic writes and rolling backups (last 10 per card).
- `server/test.mjs` — Unit and HTTP integration tests (`node server/test.mjs`).
- `Dockerfile` — Multi-stage build (`emscripten/emsdk:5.0.6` -> `node:22-slim`).
- `deploy/start.sh` — Container entrypoint (runs as root for Unraid Tailscale hook, drops to `99:100`).
- `deploy/slider.xml` — Unraid Docker template (`my-Slider.xml`).

## Build and Deploy on `underscore`

```sh
node server/test.mjs
rsync -az --delete --exclude .git --exclude pc/build-web ~/Developer/slider/ root@underscore:/mnt/cache/appdata/slider-src/
ssh root@underscore 'docker build -t slider:local /mnt/cache/appdata/slider-src'
ssh root@underscore '/usr/local/emhttp/plugins/dynamix.docker.manager/scripts/update_container Slider'
```
