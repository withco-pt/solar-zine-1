// Solar Zine — server (Railway). Node built-ins only, no dependencies.
//
// - `/` (and `/1`, `/2`… one per zine edition, as printed in the QR code):
//   the public page. People take a photo of the filled-in zine and send it.
//   POST /api/submissions stores it (see photos.mjs). Anyone can send; nobody
//   can see what was sent without logging in.
// - `/admin/`: the team's private gallery, behind one shared password
//   (ADMIN_PASSWORD, a Railway variable; see auth.mjs).
// - Nothing here may be indexed by search engines: X-Robots-Tag on every
//   response, robots meta tags in every page, robots.txt disallows everything.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { createAuth, isSameOrigin } from './auth.mjs';
import { createPhotoStore, dataDir, PHOTO_MAX_BYTES, quotaBytes, THUMB_MAX_BYTES, TYPES } from './photos.mjs';
import { splitParts, writeZip } from './zip.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PUBLIC_DIR = resolve(ROOT, 'public');
const ADMIN_DIR = resolve(ROOT, 'admin');
const LOGIN_TEMPLATE = readFileSync(join(ROOT, 'server', 'login.html'), 'utf8');

const PORT = Number(process.env.PORT) || 3000;
const PASSWORD = process.env.ADMIN_PASSWORD ?? '';
const SESSION_DAYS = Number(process.env.SESSION_DAYS) || 180;
const FAILED_LOGIN_DELAY_MS = 1000;

if (!PASSWORD) console.error('ADMIN_PASSWORD is not set — every login will be refused.');

const auth = createAuth({ password: PASSWORD, sessionDays: SESSION_DAYS });
const photos = createPhotoStore({ dir: dataDir(ROOT), quota: quotaBytes() });
console.log(`Photos are stored in ${photos.dir}`);
if (process.env.RAILWAY_ENVIRONMENT_NAME && !process.env.RAILWAY_VOLUME_MOUNT_PATH && !process.env.DATA_DIR) {
  console.error('No Railway volume attached — photos will be LOST on the next deploy.');
}

// ---- abuse limits for the public upload ------------------------------------------------
// Generous, because many phones share one address (mobile networks, a venue's Wi-Fi);
// they only stop scripted floods. The disk is protected by the quota and reserve anyway.
const RATE_LIMITS = [
  { windowMs: 60 * 1000, max: 10 },
  { windowMs: 60 * 60 * 1000, max: 120 },
];
const hits = new Map(); // ip → timestamps

function allowUpload(ip) {
  const now = Date.now();
  const longest = Math.max(...RATE_LIMITS.map((l) => l.windowMs));
  const recent = (hits.get(ip) ?? []).filter((t) => t > now - longest);
  const allowed = RATE_LIMITS.every((l) => recent.filter((t) => t > now - l.windowMs).length < l.max);
  if (allowed) recent.push(now);
  hits.set(ip, recent);
  return allowed;
}

// A phone that didn't get the answer (bad network) sends the same photo again with
// the same key: it gets the first answer instead of storing a duplicate.
const UPLOAD_KEY = /^[A-Za-z0-9-]{8,64}$/;
const recentUploads = new Map(); // key → { id, at }
const DEDUPE_MS = 60 * 60 * 1000;

setInterval(() => {
  const now = Date.now();
  for (const [ip, times] of hits) if (!times.some((t) => t > now - 60 * 60 * 1000)) hits.delete(ip);
  for (const [key, { at }] of recentUploads) if (at < now - DEDUPE_MS) recentUploads.delete(key);
}, 10 * 60 * 1000).unref();

const clientIp = (req) => String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress ?? '').split(',')[0].trim();

// ---- responses -----------------------------------------------------------------------------
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "img-src 'self' blob: data:",
  "style-src 'self' https://fonts.googleapis.com",
  'font-src https://fonts.gstatic.com',
  "connect-src 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "object-src 'none'",
].join('; ');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.mp4': 'video/mp4',
};
const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.svg', '.txt']);

/** A file inside `dir` for a URL path, or null (also refuses path traversal). */
function fileIn(dir, urlPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  const candidate = resolve(dir, '.' + normalize(decoded));
  if (!candidate.startsWith(dir + sep)) return null;
  try {
    return statSync(candidate).isFile() ? candidate : null;
  } catch {
    return null;
  }
}

/** Static files: small, revalidated on every load (ETag), so a deploy shows at once. */
function sendFile(req, res, file) {
  const ext = extname(file);
  let body = readFileSync(file);
  const etag = `"${createHash('sha1').update(body).digest('base64url')}"`;
  const headers = { 'Content-Type': MIME[ext] ?? 'application/octet-stream', 'Cache-Control': 'no-cache', ETag: etag };
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, headers);
    return res.end();
  }
  if (COMPRESSIBLE.has(ext)) {
    if (/\bgzip\b/.test(req.headers['accept-encoding'] ?? '')) {
      body = gzipSync(body);
      headers['Content-Encoding'] = 'gzip';
      headers.Vary = 'Accept-Encoding';
    }
  } else {
    // Byte ranges: Safari on iPhone only plays a video if the server answers them.
    headers['Accept-Ranges'] = 'bytes';
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
    if (range && (range[1] || range[2])) {
      const size = body.length;
      const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
      const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
      if (start > end || start >= size) {
        res.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}` });
        return res.end();
      }
      body = body.subarray(start, end + 1);
      headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
      headers['Content-Length'] = body.length;
      res.writeHead(206, headers);
      return res.end(req.method === 'HEAD' ? undefined : body);
    }
  }
  headers['Content-Length'] = body.length;
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

/** A stored photo or thumb (admin only). Ids never change, so the browser may keep it. */
function sendPhoto(req, res, file, downloadName) {
  const body = readFileSync(file);
  const headers = {
    'Content-Type': TYPES[extname(file).slice(1)],
    'Content-Length': body.length,
    'Cache-Control': 'private, max-age=31536000, immutable',
  };
  if (downloadName) headers['Content-Disposition'] = `attachment; filename="${downloadName}"`;
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
}

function sendText(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(text);
}

function redirect(res, location, extraHeaders = {}) {
  res.writeHead(303, { Location: location, 'Cache-Control': 'no-store', ...extraHeaders });
  res.end();
}

function sendLogin(res, { error = false } = {}) {
  const html = LOGIN_TEMPLATE.replace(
    '<!--ERROR-->',
    error ? '<p class="login__error" role="alert">Palavra-passe incorreta.</p>' : '',
  );
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(html);
}

/**
 * Reads the body up to `limit` bytes. Resolves null if it is larger (the rest is
 * read and dropped, so an answer can still be sent; huge bodies are cut off).
 */
function readBody(req, limit) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size <= limit) chunks.push(chunk);
      else if (size > limit * 10) req.destroy();
    });
    req.on('end', () => resolveBody(size <= limit ? Buffer.concat(chunks) : null));
    req.on('error', reject);
  });
}

const fileName = (item, ext = item.ext) => `solar-zine-${item.id}.${ext}`;

// ---- routes ----------------------------------------------------------------------------------
async function handleUpload(req, res) {
  if (!isSameOrigin(req)) return sendJson(res, 403, { error: 'forbidden' });
  const body = await readBody(req, PHOTO_MAX_BYTES + THUMB_MAX_BYTES);

  const key = String(req.headers['x-upload-key'] ?? '');
  const earlier = UPLOAD_KEY.test(key) ? recentUploads.get(key) : undefined;
  if (earlier) return sendJson(res, 201, { id: earlier.id });

  if (!allowUpload(clientIp(req))) return sendJson(res, 429, { error: 'tooMany' });
  if (!body) return sendJson(res, 413, { error: 'tooLarge' });

  const photoBytes = Number(req.headers['x-photo-bytes']);
  if (!Number.isInteger(photoBytes) || photoBytes <= 0 || photoBytes >= body.length) {
    return sendJson(res, 400, { error: 'invalid' });
  }
  const edition = Number(req.headers['x-edition']);
  const result = photos.save({
    photo: body.subarray(0, photoBytes),
    thumb: body.subarray(photoBytes),
    edition: Number.isInteger(edition) && edition >= 1 && edition <= 999 ? edition : 1,
  });
  if (result.status === 201 && UPLOAD_KEY.test(key)) recentUploads.set(key, { id: result.body.id, at: Date.now() });
  return sendJson(res, result.status, result.body);
}

/** /api/admin/… — the caller is logged in. */
async function handleAdminApi(req, res, path, url) {
  if (path === '/api/admin/submissions' && req.method === 'GET') {
    const items = photos.list().map(({ id, at, edition, bytes }) => ({ id, at, edition, bytes }));
    return sendJson(res, 200, { items, usedBytes: photos.usedBytes(), freeBytes: photos.diskFree() });
  }

  const deleteMatch = /^\/api\/admin\/submissions\/([^/]+)$/.exec(path);
  if (deleteMatch && req.method === 'DELETE') {
    if (!isSameOrigin(req)) return sendJson(res, 403, { error: 'forbidden' });
    return photos.remove(deleteMatch[1]) ? sendJson(res, 200, { ok: true }) : sendJson(res, 404, { error: 'notFound' });
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'method' });

  const photoMatch = /^\/api\/admin\/(photos|thumbs)\/([^/]+)$/.exec(path);
  if (photoMatch) {
    const [, kind, id] = photoMatch;
    const file = kind === 'photos' ? photos.photoFile(id) : photos.thumbFile(id);
    if (!file) return sendJson(res, 404, { error: 'notFound' });
    const item = photos.list().find((i) => i.id === id);
    return sendPhoto(req, res, file, kind === 'photos' && url.searchParams.has('download') ? fileName(item) : null);
  }

  if (path === '/api/admin/export') {
    const parts = splitParts(photos.list()).map((part, index) => ({
      part: index + 1,
      count: part.items.length,
      bytes: part.bytes,
      from: part.items[0].at,
      to: part.items[part.items.length - 1].at,
    }));
    return sendJson(res, 200, { parts });
  }

  const zipMatch = /^\/api\/admin\/export\/(\d+)\.zip$/.exec(path);
  if (zipMatch) {
    const parts = splitParts(photos.list());
    const index = Number(zipMatch[1]) - 1;
    const part = parts[index];
    if (!part) return sendJson(res, 404, { error: 'notFound' });
    const suffix = parts.length > 1 ? `-parte-${index + 1}-de-${parts.length}` : '';
    const today = new Date().toISOString().slice(0, 10);
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="solar-zine-fotografias-${today}${suffix}.zip"`,
      'Cache-Control': 'no-store',
    });
    if (req.method === 'HEAD') return res.end();
    const entries = part.items.map((item) => ({ name: fileName(item), file: photos.photoFile(item.id), at: item.at }));
    return writeZip(res, entries.filter((e) => e.file));
  }

  return sendJson(res, 404, { error: 'notFound' });
}

const isPublicPage = (path) => path === '/' || /^\/\d{1,3}\/?$/.test(path);

const server = createServer(async (req, res) => {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive, nosnippet, noimageindex');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', CONTENT_SECURITY_POLICY);
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=()');

  const url = new URL(req.url ?? '/', 'http://localhost');
  const path = url.pathname;

  try {
    if (path === '/healthz') return sendText(res, 200, 'ok');

    if (path === '/api/submissions' && req.method === 'POST') return await handleUpload(req, res);

    if (path === '/api/login' && req.method === 'POST') {
      const body = await readBody(req, 10_000);
      const password = new URLSearchParams(body?.toString('utf8') ?? '').get('password') ?? '';
      if (auth.checkPassword(password)) return redirect(res, '/admin/', { 'Set-Cookie': auth.loginCookie(req) });
      await new Promise((r) => setTimeout(r, FAILED_LOGIN_DELAY_MS)); // slow down guessing
      return redirect(res, '/admin/login?erro=1');
    }

    if (path === '/api/logout' && req.method === 'POST') {
      return redirect(res, '/admin/login', { 'Set-Cookie': auth.logoutCookie(req) });
    }

    if (path.startsWith('/api/admin/')) {
      if (!auth.isAuthenticated(req)) return sendJson(res, 401, { error: 'unauthorized' });
      return await handleAdminApi(req, res, path, url);
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' });
      return res.end();
    }

    // Admin pages and their files.
    if (path === '/admin') return redirect(res, '/admin/');
    if (path === '/admin/login') {
      if (auth.isAuthenticated(req)) return redirect(res, '/admin/');
      return sendLogin(res, { error: url.searchParams.has('erro') });
    }
    if (path.startsWith('/admin/')) {
      const isPage = path === '/admin/' || !extname(path);
      if (!auth.isAuthenticated(req)) return isPage ? redirect(res, '/admin/login') : sendText(res, 401, 'Unauthorized');
      const file = isPage ? join(ADMIN_DIR, 'index.html') : fileIn(ADMIN_DIR, path.slice('/admin'.length));
      return file ? sendFile(req, res, file) : sendText(res, 404, 'Not found');
    }

    // The public page.
    if (isPublicPage(path)) return sendFile(req, res, join(PUBLIC_DIR, 'index.html'));
    const file = fileIn(PUBLIC_DIR, path);
    if (file) return sendFile(req, res, file);
    if (!extname(path)) return redirect(res, '/'); // unknown page → the public page
    return sendText(res, 404, 'Not found');
  } catch (err) {
    console.error(err);
    if (!res.headersSent) sendText(res, 500, 'Server error');
    else res.destroy();
  }
});

server.listen(PORT, () => console.log(`Solar Zine listening on port ${PORT}`));

// Railway stops the old deployment with SIGTERM when a new one is ready. Exit
// cleanly (code 0) so that isn't reported as a crash.
function shutdown(signal) {
  console.log(`${signal} received — shutting down.`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

if (!existsSync(join(PUBLIC_DIR, 'index.html'))) console.error('public/index.html is missing.');
