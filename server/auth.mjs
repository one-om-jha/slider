// Pocket ID OIDC authentication (public client + PKCE S256) for Slider.
// Matches the underscore / arise / hootle Pocket ID session pattern:
//   - Browser session cookie (HttpOnly, Secure, SameSite=Lax, 30 days)
//   - Server-stored tokens with background refresh renewal
//   - Optional internal Pocket ID URL (e.g. http://pocket-id:1411 on the
//     underscore Docker network) for server-to-server token & JWKS fetches,
//     while keeping the public issuer (https://id.worsethan.com) for browser
//     redirects and ID-token `iss` verification.

import { createHash, randomBytes, webcrypto } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

const SESSION_DAYS = 30;
const SESSION_MAX_AGE = SESSION_DAYS * 86400;
const STATE_MAX_AGE = 600;

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const randomToken = (n) => b64url(randomBytes(n));
const unpackJwtPart = (part) => JSON.parse(Buffer.from(part || '', 'base64url').toString('utf8'));

function parseCookies(req) {
  const out = {};
  const header = req.headers.cookie || '';
  for (const piece of header.split(';')) {
    const idx = piece.indexOf('=');
    if (idx <= 0) continue;
    const k = piece.slice(0, idx).trim();
    const v = piece.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

function safeNext(raw) {
  if (typeof raw !== 'string') return '/';
  return /^\/(?![/\\])/.test(raw) ? raw : '/';
}

function makeCookie(name, value, { path = '/', maxAge, secure }) {
  const parts = [`${name}=${value}`, `Path=${path}`, 'HttpOnly', 'SameSite=Lax'];
  if (secure) parts.push('Secure');
  if (maxAge !== undefined) parts.push(`Max-Age=${maxAge}`);
  return parts.join('; ');
}

function renderSignedOutHtml(errorText = '') {
  const safeErr = errorText
    ? `<p class="err">${errorText.replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]))}</p>`
    : '';
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Slider — Sign in</title>
  <style>
    body {
      margin: 0; min-height: 100dvh; display: flex; align-items: center; justify-content: center;
      background: #0e1116; color: #e6edf3; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    .card {
      width: 100%; max-width: 380px; margin: 20px; padding: 28px; border-radius: 12px;
      background: #161b22; border: 1px solid #30363d; text-align: center;
    }
    h1 { margin: 0 0 8px; font-size: 20px; }
    p { margin: 0 0 20px; font-size: 14px; color: #8b949e; line-height: 1.5; }
    .err { color: #ff7b72; background: rgba(255,123,114,0.1); border: 1px solid rgba(255,123,114,0.3); padding: 10px 12px; border-radius: 6px; }
    a.btn {
      display: inline-block; padding: 10px 20px; border-radius: 8px; text-decoration: none;
      background: #2f81f7; color: #fff; font-weight: 600; font-size: 14px;
    }
    a.btn:hover { background: #388bfd; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Slider</h1>
    <p>Sign in with Pocket ID to play Animal Crossing and access your persistent save slots.</p>
    ${safeErr}
    <a class="btn" href="/auth/login">Sign in with Pocket ID</a>
  </div>
</body>
</html>`;
}

export function createPocketIdAuth({
  dataDir,
  publicUrl,
  issuer,
  internalUrl,
  clientIdEnv,
  disableAuth = false,
  log,
}) {
  const cleanPublicUrl = publicUrl.replace(/\/+$/, '');
  const cleanIssuer = issuer.replace(/\/+$/, '');
  const cleanInternal = (internalUrl || '').replace(/\/+$/, '');
  const secureCookie = cleanPublicUrl.startsWith('https://');
  const expectedHost = new URL(cleanPublicUrl).host;

  const sessionsPath = join(dataDir, 'sessions.json');
  const clientIdPath = join(dataDir, 'secrets', 'oidc-client-id');

  function getClientId() {
    if (clientIdEnv && clientIdEnv.trim()) return clientIdEnv.trim();
    try {
      return readFileSync(clientIdPath, 'utf8').trim();
    } catch {
      return '';
    }
  }

  function toServerUrl(u) {
    if (cleanInternal && u.startsWith(cleanIssuer)) {
      return cleanInternal + u.slice(cleanIssuer.length);
    }
    return u;
  }

  let discoveryCache = null;
  async function discover() {
    if (discoveryCache && discoveryCache.until > Date.now()) return discoveryCache;
    const url = toServerUrl(`${cleanIssuer}/.well-known/openid-configuration`);
    const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`Pocket ID discovery failed: HTTP ${res.status}`);
    const d = await res.json();
    if (String(d.issuer || '').replace(/\/+$/, '') !== cleanIssuer) {
      throw new Error(`Pocket ID issuer mismatch: got ${d.issuer}`);
    }
    discoveryCache = {
      authorization: d.authorization_endpoint,
      token: toServerUrl(d.token_endpoint),
      jwks: toServerUrl(d.jwks_uri),
      keys: new Map(),
      until: Date.now() + 3600_000,
    };
    return discoveryCache;
  }

  async function getSigningKey(kid) {
    const d = await discover();
    if (!d.keys.has(kid)) {
      const res = await fetch(d.jwks, { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error(`Pocket ID JWKS failed: HTTP ${res.status}`);
      const { keys = [] } = await res.json();
      for (const k of keys) {
        if (k.kty === 'RSA' && k.kid) {
          const imported = await webcrypto.subtle.importKey(
            'jwk',
            { kty: 'RSA', n: k.n, e: k.e },
            { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
            false,
            ['verify']
          );
          d.keys.set(k.kid, imported);
        }
      }
    }
    return d.keys.get(kid);
  }

  async function verifyIdToken(token) {
    try {
      const parts = String(token || '').split('.');
      if (parts.length !== 3) return null;
      const [h, c, sig] = parts;
      const header = unpackJwtPart(h);
      const claims = unpackJwtPart(c);
      if (header.alg !== 'RS256' || !header.kid) return null;
      const key = await getSigningKey(header.kid);
      if (!key) return null;
      const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
      if (String(claims.iss || '').replace(/\/+$/, '') !== cleanIssuer) return null;
      if (!aud.includes(getClientId())) return null;
      if (typeof claims.exp !== 'number' || claims.exp <= Date.now() / 1000) return null;
      const valid = await webcrypto.subtle.verify(
        'RSASSA-PKCS1-v1_5',
        key,
        Buffer.from(sig, 'base64url'),
        Buffer.from(`${h}.${c}`, 'utf8')
      );
      return valid ? claims : null;
    } catch {
      return null;
    }
  }

  async function tokenRequest(fields) {
    const d = await discover();
    const res = await fetch(d.token, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: getClientId(), ...fields }),
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 400 || res.status === 401) return null;
    if (!res.ok) throw new Error(`Pocket ID token endpoint answered HTTP ${res.status}`);
    const t = await res.json();
    const claims = t.id_token ? await verifyIdToken(t.id_token) : null;
    if (!claims) throw new Error('Pocket ID returned an ID token that failed verification');
    return {
      idToken: t.id_token,
      refreshToken: t.refresh_token || undefined,
      exp: claims.exp,
      user: {
        sub: claims.sub,
        name: claims.name || claims.preferred_username || claims.email || claims.sub,
        username: claims.preferred_username || '',
        email: claims.email || '',
      },
    };
  }

  // Persistent sessions map
  const sessions = new Map();
  const pendingStates = new Map(); // state -> { verifier, next, exp }

  function loadSessions() {
    if (!existsSync(sessionsPath)) return;
    try {
      const raw = JSON.parse(readFileSync(sessionsPath, 'utf8'));
      const now = Date.now();
      for (const [sid, s] of Object.entries(raw)) {
        if (s && s.until > now && !s.signedOut) sessions.set(sid, s);
      }
    } catch (err) {
      log?.({ type: 'auth_sessions_unreadable', error: String(err) });
    }
  }

  function saveSessions() {
    try {
      mkdirSync(dirname(sessionsPath), { recursive: true });
      const tmp = `${sessionsPath}.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify(Object.fromEntries(sessions)), { mode: 0o600 });
      renameSync(tmp, sessionsPath);
    } catch (err) {
      log?.({ type: 'auth_sessions_save_error', error: String(err) });
    }
  }

  loadSessions();

  const renewing = new Map();
  async function renewSession(sid, s) {
    if (!s.refreshToken) {
      // If Pocket ID didn't issue a refresh token, keep the 30-day browser session valid
      // unless explicitly revoked; only sign out on explicit refresh refusal.
      return;
    }
    const updated = await tokenRequest({
      grant_type: 'refresh_token',
      refresh_token: s.refreshToken,
    }).catch(() => undefined);
    if (updated === undefined) return; // Pocket ID temporarily unreachable
    if (!updated) {
      s.signedOut = true;
      sessions.delete(sid);
      saveSessions();
      log?.({ type: 'auth_session_revoked', user: s.user?.username || s.user?.sub });
      return;
    }
    s.idToken = updated.idToken;
    s.exp = updated.exp;
    if (updated.refreshToken) s.refreshToken = updated.refreshToken;
    if (updated.user) s.user = updated.user;
    saveSessions();
  }

  function maybeRenew(sid, s) {
    if (!s || s.signedOut || !s.refreshToken) return;
    if (s.exp - Date.now() / 1000 < 600 && !renewing.has(sid)) {
      const p = renewSession(sid, s).finally(() => renewing.delete(sid));
      renewing.set(sid, p);
    }
  }

  const renewTimer = setInterval(() => {
    const now = Date.now();
    let changed = false;
    for (const [sid, s] of sessions) {
      if (s.until < now || s.signedOut) {
        sessions.delete(sid);
        changed = true;
      } else {
        maybeRenew(sid, s);
      }
    }
    if (changed) saveSessions();
    for (const [st, v] of pendingStates) {
      if (v.exp < now) pendingStates.delete(st);
    }
  }, 5 * 60_000);
  renewTimer.unref();

  function getSession(req) {
    if (disableAuth) {
      return {
        sid: 'local-dev',
        user: { sub: 'local', name: 'Local Dev', username: 'dev', email: '' },
      };
    }
    const cookies = parseCookies(req);
    const sid = cookies.slider_session;
    if (!sid) return null;
    const s = sessions.get(sid);
    if (!s || s.until < Date.now() || s.signedOut) {
      if (s) {
        sessions.delete(sid);
        saveSessions();
      }
      return null;
    }
    maybeRenew(sid, s);
    return { sid, user: s.user };
  }

  function checkOrigin(req) {
    if (disableAuth) return true;
    const origin = req.headers.origin;
    if (!origin) return true; // non-CORS same-origin navigations or curl
    try {
      const originHost = new URL(origin).host;
      const reqHost = req.headers['x-forwarded-host'] || req.headers.host || '';
      return originHost === expectedHost || originHost === reqHost;
    } catch {
      return false;
    }
  }

  async function handleAuthRoute(req, res, url) {
    if (url.pathname === '/auth/me' && req.method === 'GET') {
      const s = getSession(req);
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(
        JSON.stringify({
          authenticated: !!s,
          authDisabled: !!disableAuth,
          user: s ? s.user : null,
        })
      );
      return true;
    }

    if (url.pathname === '/auth/signed-out' && req.method === 'GET') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(renderSignedOutHtml());
      return true;
    }

    if (url.pathname === '/auth/logout' && (req.method === 'GET' || req.method === 'POST')) {
      const cookies = parseCookies(req);
      if (cookies.slider_session && sessions.delete(cookies.slider_session)) {
        saveSessions();
      }
      res.writeHead(302, {
        location: '/auth/signed-out',
        'set-cookie': makeCookie('slider_session', '', { path: '/', maxAge: 0, secure: secureCookie }),
        'cache-control': 'no-store',
      });
      res.end();
      return true;
    }

    if (url.pathname === '/auth/login' && req.method === 'GET') {
      if (disableAuth) {
        res.writeHead(302, { location: safeNext(url.searchParams.get('next')) });
        res.end();
        return true;
      }
      const clientId = getClientId();
      if (!clientId) {
        res.writeHead(500, { 'content-type': 'text/html; charset=utf-8' });
        res.end(renderSignedOutHtml('OIDC client ID is not configured on this server.'));
        return true;
      }
      try {
        const d = await discover();
        const state = randomToken(24);
        const verifier = randomToken(32);
        const challenge = b64url(createHash('sha256').update(verifier).digest());
        const next = safeNext(url.searchParams.get('next'));
        pendingStates.set(state, { verifier, next, exp: Date.now() + STATE_MAX_AGE * 1000 });

        const authUrl = new URL(d.authorization);
        authUrl.search = new URLSearchParams({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: `${cleanPublicUrl}/auth/callback`,
          scope: 'openid email profile groups',
          state,
          code_challenge: challenge,
          code_challenge_method: 'S256',
        }).toString();

        res.writeHead(302, {
          location: authUrl.toString(),
          'set-cookie': makeCookie('slider_state', state, {
            path: '/auth',
            maxAge: STATE_MAX_AGE,
            secure: secureCookie,
          }),
          'cache-control': 'no-store',
        });
        res.end();
      } catch (err) {
        log?.({ type: 'auth_login_error', error: String(err) });
        res.writeHead(502, { 'content-type': 'text/html; charset=utf-8' });
        res.end(renderSignedOutHtml(`Could not reach Pocket ID: ${err?.message || err}`));
      }
      return true;
    }

    if (url.pathname === '/auth/callback' && req.method === 'GET') {
      const errParam = url.searchParams.get('error');
      if (errParam) {
        const desc = url.searchParams.get('error_description') || errParam;
        res.writeHead(403, { 'content-type': 'text/html; charset=utf-8' });
        res.end(renderSignedOutHtml(`Sign-in refused by Pocket ID: ${desc}`));
        return true;
      }
      const code = url.searchParams.get('code') || '';
      const state = url.searchParams.get('state') || '';
      const cookies = parseCookies(req);
      const pending = state && pendingStates.get(state);
      pendingStates.delete(state);

      if (!code || !state || !pending || pending.exp < Date.now() || cookies.slider_state !== state) {
        res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
        res.end(renderSignedOutHtml('Sign-in state expired or invalid. Please try again.'));
        return true;
      }

      try {
        const tokens = await tokenRequest({
          grant_type: 'authorization_code',
          code,
          redirect_uri: `${cleanPublicUrl}/auth/callback`,
          code_verifier: pending.verifier,
        });
        if (!tokens) {
          res.writeHead(403, { 'content-type': 'text/html; charset=utf-8' });
          res.end(renderSignedOutHtml('Pocket ID rejected the sign-in code. Please try again.'));
          return true;
        }
        const sid = randomToken(32);
        sessions.set(sid, {
          ...tokens,
          until: Date.now() + SESSION_MAX_AGE * 1000,
        });
        saveSessions();
        log?.({
          type: 'auth_signed_in',
          user: tokens.user?.username || tokens.user?.email || tokens.user?.sub,
        });
        res.writeHead(302, {
          location: pending.next,
          'set-cookie': [
            makeCookie('slider_session', sid, {
              path: '/',
              maxAge: SESSION_MAX_AGE,
              secure: secureCookie,
            }),
            makeCookie('slider_state', '', { path: '/auth', maxAge: 0, secure: secureCookie }),
          ],
          'cache-control': 'no-store',
        });
        res.end();
      } catch (err) {
        log?.({ type: 'auth_callback_error', error: String(err) });
        res.writeHead(502, { 'content-type': 'text/html; charset=utf-8' });
        res.end(renderSignedOutHtml(`Sign-in error: ${err?.message || err}`));
      }
      return true;
    }

    return false;
  }

  function close() {
    clearInterval(renewTimer);
  }

  return { getSession, checkOrigin, handleAuthRoute, close };
}
