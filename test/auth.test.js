import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createSessions, sessionCookie, clearCookies } from '../src/web/auth.js';
import { createLoginThrottle } from '../src/web/throttle.js';
import { hostAllowed, clientAddress, isSecureRequest, hstsHeaders } from '../src/web/security.js';
import { makeStorage } from './support/harness.js';

const reqWith = (token, name = 'rb_session') => ({ headers: { cookie: `${name}=${token}` } });

function setup(t, password = 'correct horse battery', clock = { t: Date.parse('2026-12-20T00:00:00Z') }) {
  const h = makeStorage();
  t.after(h.cleanup);
  const config = { encryptionKey: randomBytes(32), webPassword: password };
  const make = (cfg = config) => createSessions({ db: h.db, config: cfg, now: () => clock.t });
  return { h, config, clock, sessions: make(), make };
}

test('a session works until it is signed out, and only that session ends', (t) => {
  const { sessions } = setup(t);
  const a = sessions.create();
  const b = sessions.create();
  assert.ok(sessions.isAuthed(reqWith(a)));
  sessions.end(reqWith(a));
  assert.equal(sessions.isAuthed(reqWith(a)), false, 'a copied cookie stops working after sign-out');
  assert.ok(sessions.isAuthed(reqWith(b)), 'other devices stay signed in');
  sessions.endAll();
  assert.equal(sessions.isAuthed(reqWith(b)), false, 'sign out everywhere');
});

test('the database keeps only a hash of each session token', (t) => {
  const { h, sessions } = setup(t);
  const token = sessions.create();
  const rows = h.db.sql.prepare('SELECT token_hash FROM sessions').all();
  assert.equal(rows.length, 1);
  assert.notEqual(rows[0].token_hash, token);
  assert.ok(!rows[0].token_hash.includes(token));
});

test('sessions end after 7 idle days and 30 days at most', (t) => {
  const { sessions, clock } = setup(t);
  const idle = sessions.create();
  const busy = sessions.create();
  for (let day = 1; day <= 29; day++) {
    clock.t += 24 * 3600 * 1000;
    if (day <= 6) assert.ok(sessions.isAuthed(reqWith(busy)));
    else assert.ok(sessions.isAuthed(reqWith(busy)), `used daily: still valid on day ${day}`);
    if (day === 8) assert.equal(sessions.isAuthed(reqWith(idle)), false, 'unused for over 7 days');
  }
  clock.t += 2 * 24 * 3600 * 1000;
  assert.equal(sessions.isAuthed(reqWith(busy)), false, 'over 30 days old');
});

test('changing the web password signs out every session', (t) => {
  const { sessions, make, config } = setup(t);
  const token = sessions.create();
  assert.ok(make().isAuthed(reqWith(token)), 'a restart with the same password keeps sessions');
  const changed = make({ ...config, webPassword: 'a different password' });
  assert.equal(changed.isAuthed(reqWith(token)), false);
});

test('forged and malformed cookies are refused; the password is checked exactly', (t) => {
  const { sessions } = setup(t);
  for (const v of ['', 'x', 'a'.repeat(43), '1800294746249.a9f98d47d0478360']) assert.equal(sessions.isAuthed(reqWith(v)), false, v);
  assert.ok(sessions.checkPassword('correct horse battery'));
  assert.equal(sessions.checkPassword('correct horse batter'), false);
  assert.equal(sessions.checkPassword(undefined), false);
});

test('over HTTPS the cookie is Secure with the __Host- prefix, and is read under either name', (t) => {
  const { sessions } = setup(t);
  const https = { headers: { 'x-forwarded-proto': 'https', host: 'files.example.com' } };
  const plain = { headers: { host: '127.0.0.1:8080' } };
  assert.match(sessionCookie('tok', https, {}), /^__Host-rb_session=tok;.*Secure/);
  assert.doesNotMatch(sessionCookie('tok', plain, {}), /Secure/);
  assert.match(sessionCookie('tok', { headers: { host: 'files.example.com' } }, { secureCookies: 'on' }), /Secure/, 'SECURE_COOKIES=on');
  assert.doesNotMatch(sessionCookie('tok', { headers: { host: '127.0.0.1:8080' } }, { secureCookies: 'on' }), /Secure/, 'not for direct local visits');
  assert.equal(isSecureRequest(https, { secureCookies: 'off' }), false);
  assert.equal(clearCookies(https, {}).length, 2);
  const token = sessions.create();
  assert.ok(sessions.isAuthed(reqWith(token, '__Host-rb_session')));
});

test('HSTS is sent over HTTPS on real host names only', () => {
  assert.deepEqual(hstsHeaders({ headers: { 'x-forwarded-proto': 'https', host: 'files.example.com' } }, {}), { 'Strict-Transport-Security': 'max-age=31536000' });
  assert.deepEqual(hstsHeaders({ headers: { host: 'files.example.com' } }, {}), {});
  assert.deepEqual(hstsHeaders({ headers: { 'x-forwarded-proto': 'https', host: '127.0.0.1:8080' } }, {}), {});
});

test('the login throttle slows each address after 5 wrong passwords, doubling up to 15 minutes', () => {
  const clock = { t: 0 };
  const th = createLoginThrottle({ now: () => clock.t });
  for (let i = 0; i < 4; i++) { th.failed('1.1.1.1'); assert.equal(th.wait('1.1.1.1'), 0); }
  th.failed('1.1.1.1');
  assert.equal(th.wait('1.1.1.1'), 1000);
  th.failed('1.1.1.1');
  assert.equal(th.wait('1.1.1.1'), 2000);
  for (let i = 0; i < 20; i++) th.failed('1.1.1.1');
  assert.equal(th.wait('1.1.1.1'), 15 * 60_000);
  assert.equal(th.wait('2.2.2.2'), 0, 'other addresses are not affected');
  th.succeeded('1.1.1.1');
  assert.equal(th.wait('1.1.1.1'), 0, 'the right password clears the count');
});

test('the login throttle limits wrong passwords from all addresses together', () => {
  const clock = { t: 0 };
  const th = createLoginThrottle({ now: () => clock.t, globalLimit: 10, globalWindowMs: 60_000 });
  for (let i = 0; i < 10; i++) th.failed(`10.0.0.${i}`);
  assert.ok(th.wait('9.9.9.9') > 0, 'a fresh address must wait too');
  clock.t = 60_001;
  assert.equal(th.wait('9.9.9.9'), 0, 'the window passes');
});

test('only IP addresses, localhost, Tailscale names and listed names are answered (no DNS rebinding)', () => {
  for (const h of ['127.0.0.1:8080', 'localhost:8080', '[::1]:8080', '192.168.1.5', 'box.tail1234.ts.net', 'files.example.com', 'FILES.example.com:443']) {
    assert.ok(hostAllowed(h, ['files.example.com']), h);
  }
  for (const h of ['attacker.example:8080', 'example.com.attacker.net', '', 'files.example.com.evil.net']) {
    assert.equal(hostAllowed(h, ['files.example.com']), false, h);
  }
});

test('the client address comes from X-Forwarded-For only behind a local or private proxy', () => {
  const req = (remote, xff) => ({ socket: { remoteAddress: remote }, headers: xff ? { 'x-forwarded-for': xff } : {} });
  assert.equal(clientAddress(req('127.0.0.1', '6.6.6.6, 203.0.113.9')), '203.0.113.9', 'the entry Caddy added');
  assert.equal(clientAddress(req('172.18.0.3', '203.0.113.9')), '203.0.113.9', 'Docker network');
  assert.equal(clientAddress(req('203.0.113.50', '1.2.3.4')), '203.0.113.50', 'not trusted from the internet');
  assert.equal(clientAddress(req('::ffff:127.0.0.1')), '127.0.0.1');
});
