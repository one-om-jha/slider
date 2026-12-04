// Zero-dependency Node.js server for self-hosted Slider (Animal Crossing GC Web).
// - Pocket ID OIDC authentication (PKCE)
// - Server-side GameCube ROM (GAFE01 Rev 0) auto-discovery & CISO streaming
// - Persistent multi-slot GCI save storage with automatic rolling backups
// - Static serving of the Emscripten web bundle

import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPocketIdAuth } from './auth.mjs';
import { createRomStore } from './rom.mjs';
import { createSaveStore } from './saves.mjs';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.data': 'application/octet-stream',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function log(event) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), ...event }));
}

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

async function readBody(req, maxBytes) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        rejectBody(Object.assign(new Error('Request body too large'), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolveBody(Buffer.concat(chunks)));
    req.on('error', rejectBody);
  });
}

async function readJsonBody(req, maxBytes = 64 * 1024) {
  const buf = await readBody(req, maxBytes);
  if (buf.length === 0) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    throw Object.assign(new Error('Invalid JSON body'), { status: 400 });
  }
}

export function createSliderServer(options = {}) {
  const dataDir = options.dataDir || process.env.SLIDER_DATA_DIR || '/data';
  const romsDir = options.romsDir || process.env.SLIDER_ROMS_DIR || '/roms';
  const webDir = resolve(options.webDir || process.env.SLIDER_WEB_DIR || '/app/web');
  const publicUrl =
    options.publicUrl || process.env.SLIDER_PUBLIC_URL || 'https://slider.longhair-fahrenheit.ts.net';
  const oidcIssuer = options.oidcIssuer || process.env.SLIDER_OIDC_ISSUER || 'https://id.worsethan.com';
  const oidcInternalUrl =
    options.oidcInternalUrl ?? process.env.SLIDER_OIDC_INTERNAL_URL ?? '';
  const oidcClientId = options.oidcClientId ?? process.env.SLIDER_OIDC_CLIENT_ID ?? '';
  const disableAuth =
    options.disableAuth ?? (process.env.SLIDER_DISABLE_AUTH === '1' || process.env.SLIDER_DISABLE_AUTH === 'true');
  const logger = options.log || log;

  const auth = createPocketIdAuth({
    dataDir,
    publicUrl,
    issuer: oidcIssuer,
    internalUrl: oidcInternalUrl,
    clientIdEnv: oidcClientId,
    disableAuth,
    log: logger,
  });

  const romStore = createRomStore({
    romsDir,
    cacheDir: join(dataDir, 'rom-cache'),
    log: logger,
  });

  const saveStore = createSaveStore({
    savesDir: join(dataDir, 'saves'),
    log: logger,
  });

  // Trigger initial non-blocking ROM scan/conversion at startup.
  romStore.getInfo({ wait: false }).catch(() => {});

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      const method = req.method || 'GET';

      // Unauthenticated health endpoint for Docker/Unraid healthcheck.
      if (url.pathname === '/health' && (method === 'GET' || method === 'HEAD')) {
        const rom = await romStore.getInfo({ wait: false });
        const slots = saveStore.listSlots();
        sendJson(res, 200, {
          ok: true,
          romAvailable: !!rom.available,
          romPreparing: !!rom.preparing,
          slotCount: slots.slots.length,
        });
        return;
      }

      // Auth routes (/auth/login, /auth/callback, /auth/logout, /auth/signed-out, /auth/me)
      if (url.pathname.startsWith('/auth/')) {
        const handled = await auth.handleAuthRoute(req, res, url);
        if (handled) return;
      }

      // Require authenticated session for everything else.
      const session = auth.getSession(req);
      if (!session) {
        if (url.pathname.startsWith('/api/')) {
          sendJson(res, 401, { error: 'Unauthorized', loginUrl: '/auth/login' });
          return;
        }
        // Let manifest & icons load nicely or redirect browser navigations to Pocket ID.
        const next = encodeURIComponent(url.pathname + url.search);
        res.writeHead(302, {
          location: `/auth/login?next=${next}`,
          'cache-control': 'no-store',
        });
        res.end();
        return;
      }

      // CSRF protection for mutating requests.
      if (method !== 'GET' && method !== 'HEAD' && !auth.checkOrigin(req)) {
        sendJson(res, 403, { error: 'Cross-origin request refused.' });
        return;
      }

      // ---- API Routes ----
      if (url.pathname === '/api/status' && method === 'GET') {
        const rom = await romStore.getInfo({ wait: false });
        const { servePath, ...publicRom } = rom;
        sendJson(res, 200, {
          user: session.user,
          rom: publicRom,
          saves: saveStore.listSlots(),
        });
        return;
      }

      if (url.pathname === '/api/rom/info' && method === 'GET') {
        const wait = url.searchParams.get('wait') === '1';
        const rom = await romStore.getInfo({ wait });
        const { servePath, ...publicRom } = rom;
        sendJson(res, 200, publicRom);
        return;
      }

      if (url.pathname === '/api/rom' && (method === 'GET' || method === 'HEAD')) {
        const rom = await romStore.ensureReady();
        if (!rom.available || !rom.servePath) {
          sendJson(res, 404, { error: rom.error || 'ROM not available', hint: rom.hint });
          return;
        }
        const etag = `"${rom.etag}"`;
        if (req.headers['if-none-match'] === etag) {
          res.writeHead(304, { etag, 'cache-control': 'private, no-cache' });
          res.end();
          return;
        }
        const st = statSync(rom.servePath);
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': String(st.size),
          etag,
          'x-rom-filename': encodeURIComponent(rom.filename || 'ac-gafe01.ciso'),
          'cache-control': 'private, no-cache',
        });
        if (method === 'HEAD') {
          res.end();
          return;
        }
        const stream = createReadStream(rom.servePath);
        stream.on('error', (err) => {
          logger({ type: 'rom_stream_error', error: String(err) });
          if (!res.headersSent) sendJson(res, 500, { error: 'Failed to stream ROM' });
          else res.destroy();
        });
        stream.pipe(res);
        return;
      }

      if (url.pathname === '/api/slots' && method === 'GET') {
        sendJson(res, 200, saveStore.listSlots());
        return;
      }

      if (url.pathname === '/api/slots' && method === 'POST') {
        const body = await readJsonBody(req);
        const result = saveStore.createSlot(body.name);
        if (result.error) {
          sendJson(res, result.status, { error: result.error });
          return;
        }
        sendJson(res, 201, { slot: result.slot, ...result.list });
        return;
      }

      // /api/slots/:id/...
      const slotMatch = url.pathname.match(/^\/api\/slots\/([a-z0-9_-]+)(?:\/(.*))?$/);
      if (slotMatch) {
        const slotId = slotMatch[1];
        const tail = slotMatch[2] || '';

        if (tail === '' && method === 'PATCH') {
          const body = await readJsonBody(req);
          const result = saveStore.renameSlot(slotId, body.name);
          sendJson(res, result.status, result.error ? { error: result.error } : { slot: result.slot, ...result.list });
          return;
        }

        if (tail === '' && method === 'DELETE') {
          const result = saveStore.deleteSlot(slotId);
          sendJson(res, result.status, result.error ? { error: result.error } : result.list);
          return;
        }

        if (tail === 'activate' && method === 'POST') {
          const result = saveStore.activateSlot(slotId);
          sendJson(res, result.status, result.error ? { error: result.error } : result.list);
          return;
        }

        if (tail === 'duplicate' && method === 'POST') {
          const body = await readJsonBody(req);
          const result = saveStore.duplicateSlot(slotId, body.name);
          sendJson(res, result.status, result.error ? { error: result.error } : { slot: result.slot, ...result.list });
          return;
        }

        if (tail === 'copy-to-card-b' && method === 'POST') {
          const body = await readJsonBody(req);
          const result = saveStore.copySlotToCardB(slotId, body.sourceSlotId);
          sendJson(res, result.status, result.error ? { error: result.error } : { slot: result.slot, ...result.list });
          return;
        }

        const cardMatch = tail.match(/^card\/(a|b)$/);
        if (cardMatch) {
          const card = cardMatch[1];
          if (method === 'GET' || method === 'HEAD') {
            const result = saveStore.readCard(slotId, card);
            if (result.status !== 200) {
              sendJson(res, result.status, { error: result.error });
              return;
            }
            res.writeHead(200, {
              'content-type': 'application/octet-stream',
              'content-length': String(result.buffer.length),
              'x-gci-filename': encodeURIComponent(result.filename),
              'x-town-name': encodeURIComponent(result.townName || ''),
              'x-updated-at': result.updatedAt,
              'cache-control': 'no-store',
            });
            res.end(method === 'HEAD' ? undefined : result.buffer);
            return;
          }

          if (method === 'PUT') {
            const buf = await readBody(req, 2 * 1024 * 1024);
            const result = saveStore.writeCard(slotId, card, buf);
            sendJson(res, result.status, result.error ? { error: result.error } : { slot: result.slot, ...result.list });
            return;
          }

          if (method === 'DELETE') {
            const result = saveStore.clearCard(slotId, card);
            sendJson(res, result.status, result.error ? { error: result.error } : { slot: result.slot, ...result.list });
            return;
          }
        }
      }

      if (url.pathname.startsWith('/api/')) {
        sendJson(res, 404, { error: 'API route not found.' });
        return;
      }

      // ---- Static Emscripten web assets ----
      if (method !== 'GET' && method !== 'HEAD') {
        res.writeHead(405);
        res.end();
        return;
      }

      const relPath = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
      const candidate = resolve(webDir, normalize(relPath));
      if (!candidate.startsWith(webDir + '/') && candidate !== webDir) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }

      let filePath = candidate;
      if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Not found');
        return;
      }

      const ext = extname(filePath).toLowerCase();
      const st = statSync(filePath);
      const isSwOrHtml = relPath === 'sw.js' || ext === '.html';
      res.writeHead(200, {
        'content-type': MIME_TYPES[ext] || 'application/octet-stream',
        'content-length': String(st.size),
        'cache-control': isSwOrHtml ? 'no-cache' : 'private, max-age=3600',
      });
      if (method === 'HEAD') {
        res.end();
        return;
      }
      createReadStream(filePath).pipe(res);
    } catch (err) {
      const status = err?.status || 500;
      logger({ type: 'http_error', status, path: req.url, error: String(err?.message || err) });
      if (!res.headersSent) {
        sendJson(res, status, { error: err?.message || 'Internal server error' });
      }
    }
  });

  server.on('close', () => auth.close());
  return { server, romStore, saveStore, auth };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.SLIDER_PORT || 8080);
  const host = process.env.SLIDER_HOST || '0.0.0.0';
  const { server } = createSliderServer();
  server.listen(port, host, () => {
    log({
      type: 'server_started',
      host,
      port,
      publicUrl: process.env.SLIDER_PUBLIC_URL || 'https://slider.longhair-fahrenheit.ts.net',
      romsDir: process.env.SLIDER_ROMS_DIR || '/roms',
      dataDir: process.env.SLIDER_DATA_DIR || '/data',
    });
  });

  const shutdown = () => {
    log({ type: 'server_stopping' });
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
