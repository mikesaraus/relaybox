// Single-password login with server-side sessions. The cookie holds a random token; the database keeps
// only its SHA-256, so a copy of the database (or a backup) holds no usable session. Signing out deletes
// the session, so a copied cookie stops working at once.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { deriveKey } from '../crypto.js';
import { isSecureRequest } from './security.js';

export const COOKIE = 'rb_session';
// Over HTTPS the cookie gets the __Host- prefix: the browser then only accepts it with Secure, Path=/ and no Domain.
export const SECURE_COOKIE = '__Host-rb_session';
const MAX_AGE_S = 30 * 24 * 3600; // a session ends 30 days after sign-in at the latest
const IDLE_MS = 7 * 24 * 3600 * 1000; // or after 7 days without use
const TOUCH_MS = 3600 * 1000; // last use is recorded at most once an hour
const sha = (s) => createHash('sha256').update(String(s)).digest();
const tokenHash = (token) => sha(`relaybox-session:${token}`).toString('hex');

/**
 * Sessions for the web page, kept in the database.
 * Changing WEB_PASSWORD signs out every session: a keyed fingerprint of the password is stored, and a
 * different one at start-up clears the sessions.
 */
export function createSessions({ db, config, now = Date.now }) {
  const fpKey = deriveKey(config.encryptionKey, sha('web-password'), 'relaybox-web-password');
  const fingerprint = createHmac('sha256', fpKey).update(String(config.webPassword)).digest('hex');
  if (db.getSetting('web_password_fp') !== fingerprint) {
    db.deleteAllSessions();
    db.setSetting('web_password_fp', fingerprint);
  }

  const lookup = (req) => {
    const token = readCookie(req, SECURE_COOKIE) || readCookie(req, COOKIE);
    if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const hash = tokenHash(token);
    const row = db.getSession(hash);
    if (!row) return null;
    const t = now();
    if (row.created_at + MAX_AGE_S * 1000 < t || row.last_seen + IDLE_MS < t) {
      db.deleteSession(hash);
      return null;
    }
    if (t - row.last_seen > TOUCH_MS) db.touchSession(hash, t);
    return hash;
  };

  return {
    /** True for the right password, compared in constant time. */
    checkPassword(password) {
      return typeof password === 'string' && timingSafeEqual(sha(password), sha(config.webPassword));
    },
    /** Start a session; returns the token for the cookie. */
    create() {
      const t = now();
      db.deleteStaleSessions(t - MAX_AGE_S * 1000, t - IDLE_MS);
      const token = randomBytes(32).toString('base64url');
      db.insertSession(tokenHash(token), t);
      return token;
    },
    isAuthed: (req) => lookup(req) !== null,
    /** End the session this request belongs to. */
    end(req) {
      const hash = lookup(req);
      if (hash) db.deleteSession(hash);
    },
    /** End every session, on every device. */
    endAll() { db.deleteAllSessions(); },
  };
}

export function sessionCookie(token, req, config) {
  if (isSecureRequest(req, config)) return `${SECURE_COOKIE}=${token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${MAX_AGE_S}`;
  return `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${MAX_AGE_S}`;
}

/** Remove the session cookie under both names. */
export function clearCookies(req, config) {
  const cookies = [`${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`];
  if (isSecureRequest(req, config)) cookies.push(`${SECURE_COOKIE}=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0`);
  return cookies;
}

function readCookie(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}
