// The admin login: one shared team password (the ADMIN_PASSWORD variable on Railway).
// It is only ever read here, on the server. A correct password sets a signed,
// HttpOnly session cookie "<expiry ms>.<hmac>"; the HMAC key derives from the
// password, so changing ADMIN_PASSWORD logs everyone out.

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

const COOKIE = 'sz_session';

export function createAuth({ password, sessionDays }) {
  const key = createHash('sha256').update(`solar-zine-session:${password}`).digest();
  const sign = (value) => createHmac('sha256', key).update(value).digest('base64url');
  const maxAgeSeconds = sessionDays * 24 * 60 * 60;

  function isAuthenticated(req) {
    if (!password) return false;
    const token = parseCookies(req.headers.cookie)[COOKIE];
    if (!token) return false;
    const [expires, mac] = token.split('.');
    if (!expires || !mac || !(Number(expires) > Date.now())) return false;
    return safeEqual(mac, sign(expires));
  }

  const checkPassword = (candidate) => Boolean(password) && safeEqual(candidate, password);

  function loginCookie(req) {
    const expires = String(Date.now() + maxAgeSeconds * 1000);
    return cookie(req, `${expires}.${sign(expires)}`, maxAgeSeconds);
  }

  const logoutCookie = (req) => cookie(req, '', 0);

  return { isAuthenticated, checkPassword, loginCookie, logoutCookie };
}

function safeEqual(a, b) {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

function parseCookies(header = '') {
  return Object.fromEntries(
    header
      .split(';')
      .map((part) => part.trim().split('='))
      .filter(([name, value]) => name && value !== undefined)
      .map(([name, ...rest]) => [name, safeDecode(rest.join('='))]),
  );
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return '';
  }
}

function cookie(req, value, maxAgeSeconds) {
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`;
}

/** Writes must come from our own pages. */
export function isSameOrigin(req) {
  const host = req.headers['x-forwarded-host'] ?? req.headers.host;
  const origin = req.headers.origin;
  if (origin) {
    try {
      return new URL(origin).host === host;
    } catch {
      return false;
    }
  }
  return req.headers['sec-fetch-site'] === 'same-origin';
}
