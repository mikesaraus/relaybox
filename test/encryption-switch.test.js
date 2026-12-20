// The "Encrypt new files" switch on the web page, ENCRYPT_FILES in .env, and the installers' helper.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Storage, settleEncryption } from '../src/storage.js';
import { openDb } from '../src/db.js';
import { encryptionState } from '../scripts/encryption.js';
import { makeStorage, startServer, body, read, TEST_PASSWORD } from './support/harness.js';

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

async function signIn(url) {
  const res = await fetch(`${url}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: TEST_PASSWORD }) });
  return res.headers.get('set-cookie').split(';')[0];
}
const post = (url, cookie, payload, headers = {}) => fetch(`${url}/api/settings/encryption`, {
  method: 'POST', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...headers }, body: JSON.stringify(payload),
});

test('the switch: the latest change wins, between the web page and ENCRYPT_FILES', (t) => {
  const h = makeStorage();
  t.after(h.cleanup);
  const { db } = h;
  assert.equal(settleEncryption(db, true), true, 'first start: .env decides');
  db.setSetting('encrypt_files', 'off'); // the switch on the web page
  assert.equal(settleEncryption(db, true), false, 'restart with .env unchanged: the switch holds');
  assert.equal(settleEncryption(db, false), false, '.env changed to off: off');
  assert.equal(settleEncryption(db, true), true, '.env changed back to on: on');
  db.setSetting('encrypt_files', 'off');
  assert.equal(settleEncryption(db, true), false);
});

test('switching on the web page applies to the very next upload, and lasts after a restart', async (t) => {
  const srv = await startServer();
  t.after(srv.close);
  const cookie = await signIn(srv.url);
  const info = async () => (await fetch(`${srv.url}/api/info`, { headers: { cookie } })).json();
  assert.equal((await info()).encryptFiles, true);

  const off = await post(srv.url, cookie, { encrypt: false, password: TEST_PASSWORD });
  assert.equal(off.status, 200);
  assert.deepEqual(await off.json(), { encryptFiles: false });
  assert.equal((await info()).encryptFiles, false);

  srv.storage.createBucket('bkt');
  const data = randomBytes(5000);
  await srv.storage.putObject('bkt', 'photo.jpg', body(data));
  const [m] = [...srv.backend.messages.values()];
  assert.equal(m.name, 'photo.jpg');
  assert.ok(m.data.equals(data), 'sent as it is');

  // A restart (a new Storage on the same database, .env still saying on) keeps the switch's value.
  const again = new Storage({ db: srv.db, backend: srv.backend, masterKey: srv.masterKey, tmpDir: srv.tmpDir, chunkSize: 100 * 1024, encrypt: true });
  assert.equal(again.encrypt, false);
  assert.ok((await read((await again.getObject('bkt', 'photo.jpg')).stream)).equals(data));

  assert.deepEqual(await (await post(srv.url, cookie, { encrypt: true })).json(), { encryptFiles: true });
  await srv.storage.putObject('bkt', 'next.jpg', body(data));
  assert.equal([...srv.backend.messages.values()].at(-1).name, 'chunk.bin', 'encrypted again');
});

test('turning encryption off takes the password again; turning it on does not', async (t) => {
  const srv = await startServer();
  t.after(srv.close);
  const cookie = await signIn(srv.url);
  const noPw = await post(srv.url, cookie, { encrypt: false });
  assert.equal(noPw.status, 403);
  assert.match((await noPw.json()).message, /Enter your password/);
  const wrong = await post(srv.url, cookie, { encrypt: false, password: 'not the password' });
  assert.equal(wrong.status, 403);
  assert.match((await wrong.json()).message, /not right/);
  assert.equal(srv.storage.encrypt, true, 'still on');
  assert.equal((await post(srv.url, cookie, { encrypt: false, password: TEST_PASSWORD })).status, 200);
  assert.equal(srv.storage.encrypt, false);
  assert.equal((await post(srv.url, cookie, { encrypt: true })).status, 200, 'on: no password needed');
  assert.equal(srv.storage.encrypt, true);
});

test('wrong passwords at the switch count toward the sign-in lockout', async (t) => {
  const srv = await startServer();
  t.after(srv.close);
  const cookie = await signIn(srv.url);
  for (let i = 0; i < 5; i++) assert.equal((await post(srv.url, cookie, { encrypt: false, password: `guess ${i}` })).status, 403);
  const locked = await post(srv.url, cookie, { encrypt: false, password: TEST_PASSWORD });
  assert.equal(locked.status, 429, 'even the right password waits');
  assert.ok(Number(locked.headers.get('retry-after')) >= 1);
  const login = await fetch(`${srv.url}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: TEST_PASSWORD }) });
  assert.equal(login.status, 429, 'the sign-in page shares the lockout');
  assert.equal(srv.storage.encrypt, true);
});

test('only a signed-in page can change it, and only with true or false', async (t) => {
  const srv = await startServer();
  t.after(srv.close);
  assert.equal((await post(srv.url, null, { encrypt: false })).status, 401);
  const cookie = await signIn(srv.url);
  for (const bad of [{}, { encrypt: 'off' }, { encrypt: 0 }]) assert.equal((await post(srv.url, cookie, bad)).status, 400, JSON.stringify(bad));
  assert.equal((await post(srv.url, cookie, { encrypt: false }, { origin: 'https://evil.example' })).status, 403, 'another website cannot flip it');
  assert.equal(srv.storage.encrypt, true);
});

test('the web page is told which version is running', async (t) => {
  const srv = await startServer();
  t.after(srv.close);
  const cookie = await signIn(srv.url);
  assert.equal((await (await fetch(`${srv.url}/api/info`, { headers: { cookie } })).json()).version, VERSION);
  assert.equal((await fetch(`${srv.url}/api/info`)).status, 401, 'not before signing in');
});

test('the installers\' helper reads the value in force and sets it so .env and the switch agree', (t) => {
  const h = makeStorage();
  t.after(h.cleanup);
  const dir = h.dataDir; // a second connection to the same database, as the installer's would be
  assert.equal(encryptionState(join(dir, 'missing'), 'off'), 'off', 'no database yet: .env decides');
  assert.equal(encryptionState(join(dir, 'missing'), undefined), 'on');
  assert.equal(encryptionState(dir, 'on'), 'on');
  const db = openDb(join(dir, 'relaybox.db'));
  db.setSetting('encrypt_files', 'off'); // switched off on the web page
  db.close();
  assert.equal(encryptionState(dir, 'on'), 'off', 'the switch, not the stale .env value');
  assert.equal(encryptionState(dir, 'on', 'on'), 'on', 'the installer sets it');
  assert.equal(encryptionState(dir, 'on'), 'on', 'and the next start agrees');
});

test('files stored without encryption are marked in folder lists and search results', async (t) => {
  const srv = await startServer();
  t.after(srv.close);
  const cookie = await signIn(srv.url);
  srv.storage.createBucket('bkt');
  await srv.storage.putObject('bkt', 'Trip/locked.jpg', body(Buffer.from('a')));
  srv.storage.setEncrypt(false);
  await srv.storage.putObject('bkt', 'Trip/open.jpg', body(Buffer.from('b')));
  await srv.storage.putObject('bkt', 'top.txt', body(Buffer.from('c')));
  const get = async (path) => (await fetch(`${srv.url}${path}`, { headers: { cookie } })).json();
  const list = await get('/api/list?bucket=bkt&prefix=Trip%2F');
  assert.deepEqual(list.files.map((f) => [f.name, f.plain ?? false]), [['locked.jpg', false], ['open.jpg', true]]);
  assert.deepEqual((await get('/api/list?bucket=bkt')).files.map((f) => [f.name, f.plain ?? false]), [['top.txt', true]]);
  const found = await get('/api/search?bucket=bkt&q=.jpg');
  assert.deepEqual(found.files.map((f) => [f.name, f.plain ?? false]), [['locked.jpg', false], ['open.jpg', true]]);
});

test('Back up now: runs a backup through the schedule and reports how it went', async (t) => {
  const { createBackupSchedule } = await import('../src/telegram-backup.js');
  let last = null;
  let fail = false;
  let release;
  const backup = createBackupSchedule({
    time: { hour: 3, minute: 0 }, lastRun: () => last, log: { info() {}, warn() {}, error() {} },
    run: () => new Promise((resolve, reject) => { release = () => (fail ? reject(new Error('Telegram is down')) : (last = new Date(), resolve({ title: 'x', name: 'y' }))); }),
  });
  const srv = await startServer({ backup });
  t.after(srv.close);
  const cookie = await signIn(srv.url);
  const status = async () => (await fetch(`${srv.url}/api/backup`, { headers: { cookie } })).json();
  const now = () => fetch(`${srv.url}/api/backup`, { method: 'POST', headers: { cookie } });

  assert.deepEqual(await status(), { enabled: true, time: null, running: false, lastRun: null, lastError: null });
  const started = await now();
  assert.equal(started.status, 202);
  assert.equal((await started.json()).running, true);
  assert.equal((await now()).status, 202, 'a second press joins the running one');
  release();
  await backup.runNow(); // the running one: resolves when it has finished
  const done = await status();
  assert.equal(done.running, false);
  assert.ok(done.lastRun && done.lastError === null);

  fail = true;
  await now();
  release();
  await backup.runNow();
  assert.equal((await status()).lastError.message, 'Telegram is down');
  assert.equal((await fetch(`${srv.url}/api/backup`, { method: 'POST' })).status, 401, 'signed-in only');
});

test('Back up now when the Telegram backup is off', async (t) => {
  const srv = await startServer();
  t.after(srv.close);
  const cookie = await signIn(srv.url);
  assert.deepEqual(await (await fetch(`${srv.url}/api/backup`, { headers: { cookie } })).json(), { enabled: false });
  assert.equal((await fetch(`${srv.url}/api/backup`, { method: 'POST', headers: { cookie } })).status, 409);
});
