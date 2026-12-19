// ENCRYPT_FILES=off: files go to Telegram as they are, under their own names, so the Telegram app can open them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { loadConfig } from '../src/config.js';
import { openDb } from '../src/db.js';
import { pieceName, readCaption } from '../src/storage.js';
import { decodeBackupFile, runTelegramBackup } from '../src/telegram-backup.js';
import { makeStorage, startServer, body, read } from './support/harness.js';
import { MemoryBackupTarget } from './support/memory-backend.js';

const KB = 1024;
const BASE_ENV = {
  TG_API_ID: '1', TG_API_HASH: 'h', S3_ACCESS_KEY: 'a', S3_SECRET_KEY: 's'.repeat(40),
  ENCRYPTION_KEY: '0'.repeat(64), WEB_PASSWORD: 'a long web password',
};
const plain = (t, opts = {}) => { const h = makeStorage({ encrypt: false, ...opts }); t.after(h.cleanup); return h; };
const messages = (h) => [...h.backend.messages.values()];
const getAll = async (s, b, k, range) => read((await s.getObject(b, k, range)).stream);

test('ENCRYPT_FILES: on unless set to off (or no, false, 0)', () => {
  assert.equal(loadConfig(BASE_ENV, { envFile: null }).encryptFiles, true);
  for (const v of ['off', 'OFF', 'no', 'false', '0']) assert.equal(loadConfig({ ...BASE_ENV, ENCRYPT_FILES: v }, { envFile: null }).encryptFiles, false, v);
  for (const v of ['on', 'yes', 'true', '1', '']) assert.equal(loadConfig({ ...BASE_ENV, ENCRYPT_FILES: v }, { envFile: null }).encryptFiles, true, v);
  assert.throws(() => loadConfig({ ...BASE_ENV, ENCRYPT_FILES: 'maybe' }, { envFile: null }), /ENCRYPT_FILES must be on or off/);
});

test('an unencrypted file is sent as it is, under its own name and type, with a readable caption', async (t) => {
  const h = plain(t);
  h.storage.createBucket('bkt');
  const data = randomBytes(40 * KB);
  await h.storage.putObject('bkt', 'Trip 2026/clip.mp4', body(data), { contentType: 'video/mp4' });
  const [m] = messages(h);
  assert.ok(m.data.equals(data), 'Telegram gets the exact bytes');
  assert.equal(m.name, 'clip.mp4');
  assert.equal(m.mimeType, 'video/mp4');
  assert.equal(m.caption.split('\n')[0], 'bkt/Trip 2026/clip.mp4');
  assert.deepEqual(readCaption(null, m.caption), { v: 1, b: 'bkt', k: 'Trip 2026/clip.mp4', u: readCaption(null, m.caption).u, p: 1, i: 0, s: data.length });
  assert.ok((await getAll(h.storage, 'bkt', 'Trip 2026/clip.mp4')).equals(data));
  assert.ok((await getAll(h.storage, 'bkt', 'Trip 2026/clip.mp4', { start: 1000, end: 30000 })).equals(data.subarray(1000, 30000)));
  assert.deepEqual(h.tmpFiles(), []);
});

test('a generic type is left out, so Telegram goes by the file name', async (t) => {
  const h = plain(t);
  h.storage.createBucket('bkt');
  await h.storage.putObject('bkt', 'photo.jpg', body(Buffer.from('x')), { contentType: 'application/octet-stream' });
  await h.storage.putObject('bkt', 'notes.txt', body(Buffer.from('y')));
  assert.deepEqual(messages(h).map((m) => [m.name, m.mimeType]), [['photo.jpg', undefined], ['notes.txt', undefined]]);
});

test('a file bigger than one piece is sent as numbered pieces with no file type', async (t) => {
  const h = plain(t);
  h.storage.createBucket('bkt');
  const data = randomBytes(250 * KB);
  await h.storage.putObject('bkt', 'movie.mkv', body(data), { contentType: 'video/x-matroska' });
  assert.deepEqual(messages(h).map((m) => [m.name, m.mimeType]), [['movie.mkv.001', undefined], ['movie.mkv.002', undefined], ['movie.mkv.003', undefined]]);
  assert.ok(Buffer.concat(messages(h).map((m) => m.data)).equals(data), 'joined, the pieces are the file');
  assert.ok((await getAll(h.storage, 'bkt', 'movie.mkv')).equals(data));
  assert.ok((await getAll(h.storage, 'bkt', 'movie.mkv', { start: 99 * KB, end: 201 * KB })).equals(data.subarray(99 * KB, 201 * KB)));
});

test('S3 multipart parts are sent as name.partN and read back as one file', async (t) => {
  const h = plain(t);
  const s = h.storage;
  s.createBucket('bkt');
  const parts = [randomBytes(60 * KB), randomBytes(130 * KB), randomBytes(10 * KB)];
  const id = s.createMultipartUpload('bkt', 'big.zip', { contentType: 'application/zip' });
  const etags = [];
  for (const [i, p] of parts.entries()) etags.push((await s.uploadPart(id, i + 1, body(p))).etag);
  await s.completeMultipartUpload(id, etags.map((etag, i) => ({ partNumber: i + 1, etag })));
  assert.deepEqual(messages(h).map((m) => m.name), ['big.zip.part1', 'big.zip.part2.001', 'big.zip.part2.002', 'big.zip.part3']);
  assert.ok((await getAll(s, 'bkt', 'big.zip')).equals(Buffer.concat(parts)));
});

test('turning encryption off or on later: every file stays readable, each the way it was stored', async (t) => {
  const h = makeStorage();
  t.after(h.cleanup);
  const s = h.storage;
  s.createBucket('bkt');
  const a = randomBytes(30 * KB);
  const b = randomBytes(150 * KB);
  const c = randomBytes(20 * KB);
  await s.putObject('bkt', 'a.bin', body(a));
  s.encrypt = false;
  await s.putObject('bkt', 'b.bin', body(b));
  s.encrypt = true;
  await s.putObject('bkt', 'c.bin', body(c));
  const [ma, mb1, mb2, mc] = messages(h);
  assert.equal(ma.name, 'chunk.bin');
  assert.ok(!ma.data.includes(a.subarray(0, 64)), 'encrypted');
  assert.ok(Buffer.concat([mb1.data, mb2.data]).equals(b), 'plain');
  assert.equal(mc.name, 'chunk.bin');
  for (const [k, d] of [['a.bin', a], ['b.bin', b], ['c.bin', c]]) assert.ok((await getAll(s, 'bkt', k)).equals(d), k);
  // A copy shares the pieces, so it reads the same way.
  await s.copyObject('bkt', 'b.bin', 'bkt', 'b-copy.bin');
  assert.ok((await getAll(s, 'bkt', 'b-copy.bin')).equals(b));
});

test('a file index from before 0.1.5 opens with every piece marked encrypted', (t) => {
  const h = makeStorage();
  t.after(h.cleanup);
  const file = join(h.dataDir, 'old.db');
  openDb(file).close();
  const raw = new DatabaseSync(file);
  raw.exec('ALTER TABLE chunks DROP COLUMN encrypted');
  raw.prepare('INSERT INTO chunks (message_id, size, salt) VALUES (7, 10, ?)').run(Buffer.alloc(16));
  raw.close();
  const db = openDb(file);
  const row = new DatabaseSync(file, { readOnly: true });
  assert.deepEqual({ ...row.prepare('SELECT message_id, encrypted FROM chunks').get() }, { message_id: 7, encrypted: 1 });
  row.close();
  db.close();
});

test('with encryption off the Telegram backup is a plain gzip, and restore reads it', async (t) => {
  const h = plain(t);
  h.storage.createBucket('bkt');
  await h.storage.putObject('bkt', 'a.jpg', body(Buffer.from('jpeg')));
  const target = new MemoryBackupTarget();
  await runTelegramBackup({ db: h.db, dataDir: h.dataDir, tmpDir: h.tmpDir, target, keep: 14, masterKey: h.masterKey, encrypt: false, now: new Date('2026-12-20T03:00:00Z') });
  const [sent] = target.messages;
  assert.equal(sent.name, 'relaybox-2026-12-20T03-00-00Z.db.gz');
  assert.match(sent.caption, /Not encrypted \(ENCRYPT_FILES=off\)/);
  assert.ok(gunzipSync(sent.data).subarray(0, 15).equals(Buffer.from('SQLite format 3')));
  const packed = join(h.dataDir, sent.name);
  writeFileSync(packed, sent.data);
  await decodeBackupFile(h.masterKey, packed, join(h.dataDir, 'restored.db'));
  const copy = new DatabaseSync(join(h.dataDir, 'restored.db'), { readOnly: true });
  assert.deepEqual(copy.prepare('SELECT key FROM objects').all().map((r) => r.key), ['a.jpg']);
  copy.close();
  assert.deepEqual(h.tmpFiles(), []);
});

test('piece names: the last part of the key, made safe, numbered when needed', () => {
  assert.equal(pieceName('a/b/Photo 1.JPG'), 'Photo 1.JPG');
  assert.equal(pieceName('folder/'), 'folder');
  assert.equal(pieceName(''), 'file');
  assert.equal(pieceName('x\u0000y\\z\n.txt'), 'x_y_z_.txt');
  assert.equal(pieceName('v.mp4', { piece: 2 }), 'v.mp4.002');
  assert.equal(pieceName('v.mp4', { part: 3, piece: 12 }), 'v.mp4.part3.012');
  const long = `${'n'.repeat(300)}.mp4`;
  assert.equal(pieceName(long).length, 200);
  assert.ok(pieceName(long).endsWith('.mp4'), 'the extension is kept');
});

test('the web page is told whether files are encrypted', async (t) => {
  for (const encrypt of [true, false]) {
    const srv = await startServer({ encrypt });
    t.after(srv.close);
    const login = await fetch(`${srv.url}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'correct horse' }) });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const info = await (await fetch(`${srv.url}/api/info`, { headers: { cookie } })).json();
    assert.equal(info.encryptFiles, encrypt);
  }
});

test('an unencrypted upload that fails removes what it sent', async (t) => {
  const h = plain(t);
  h.storage.createBucket('bkt');
  h.backend.failOnUpload = 2;
  await assert.rejects(h.storage.putObject('bkt', 'x.bin', body(randomBytes(250 * KB))), /simulated/);
  assert.equal(h.backend.messages.size, 0);
  assert.deepEqual(h.tmpFiles(), []);
});
