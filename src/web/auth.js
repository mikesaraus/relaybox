// Single-password login with a stateless, HMAC-signed session cookie.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { deriveKey } from '../crypto.js';

export const COOKIE = 'rb_session';
const MAX_AGE_S = 30 * 24 * 3600;

// The password is part of the key, so changing WEB_PASSWORD signs out every existing session.
const sessionKey = (config) => deriveKey(config.encryptionKey, sha(`web-session:${config.webPassword}`), 'relaybox-web');
const sign = (config, payload) => createHmac('sha256', sessionKey(config)).update(payload).digest('hex');
const sha = (s) => createHash('sha256').update(String(s)).digest();

/** Returns a cookie value on success, null on a wrong password. */
export function login(password, config) {
  if (typeof password !== 'string' || !timingSafeEqual(sha(password), sha(config.webPassword))) return null;
  const exp = String(Date.now() + MAX_AGE_S * 1000);
  return `${exp}.${sign(config, exp)}`;
}

export function isAuthed(req, config) {
  const value = readCookie(req, COOKIE);
  if (!value) return false;
  const [exp, mac] = value.split('.');
  if (!exp || !mac || !/^\d+$/.test(exp) || Number(exp) < Date.now()) return false;
  const expected = Buffer.from(sign(config, exp));
  const given = Buffer.from(mac);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

export function sessionCookie(value, req) {
  const secure = req.headers['x-forwarded-proto'] === 'https' || req.socket?.encrypted ? '; Secure' : '';
  return `${COOKIE}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${MAX_AGE_S}${secure}`;
}

export const clearCookie = () => `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;

function readCookie(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}
