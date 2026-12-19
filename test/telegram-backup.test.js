import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { loadConfig } from '../src/config.js';
import { isBackupDue, runTelegramBackup as runBackup, createBackupSchedule, decodeBackupFile } from '../src/telegram-backup.js';
import { restoreBackup } from '../scripts/restore.js';
import { makeStorage, body } from './support/harness.js';
import { MemoryBackupTarget } from './support/memory-backend.js';

const BASE_ENV = {
  TG_API_ID: '1', TG_API_HASH: 'h', S3_ACCESS_KEY: 'a', S3_SECRET_KEY: 's'.repeat(40),
  ENCRYPTION_KEY: '0'.repeat(64), WEB_PASSWORD: 'a long web password',
};
const KEY = randomBytes(32);
const runTelegramBackup = (opts) => runBackup({ masterKey: KEY, ...opts });
const conf = (extra) => loadConfig({ ...BASE_ENV, ...extra }, { envFile: null });
const at = (iso) => new Date(iso); // local time, as the schedule is

test('Telegram backup settings: on at 03:00 keeping 14 unless set otherwise', () => {
  assert.deepEqual(conf({}).tgBackup, { enabled: true, time: '03:00', hour: 3, minute: 0, keep: 14 });
  assert.deepEqual(conf({ TG_BACKUP: 'off', TG_BACKUP_TIME: '21:30', TG_BACKUP_KEEP: '30' }).tgBackup,
    { enabled: false, time: '21:30', hour: 21, minute: 30, keep: 30 });
  assert.equal(conf({ TG_BACKUP_TIME: '7:05' }).tgBackup.time, '07:05');
  for (const v of ['no', 'false', '0', 'OFF']) assert.equal(conf({ TG_BACKUP: v }).tgBackup.enabled, false);
  for (const v of ['yes', 'true', '1', 'on']) assert.equal(conf({ TG_BACKUP: v }).tgBackup.enabled, true);
  assert.throws(() => conf({ TG_BACKUP_TIME: '25:00' }), /TG_BACKUP_TIME/);
  assert.throws(() => conf({ TG_BACKUP_TIME: '3pm' }), /TG_BACKUP_TIME/);
  assert.throws(() => conf({ TG_BACKUP_KEEP: '0' }), /TG_BACKUP_KEEP/);
  assert.throws(() => conf({ TG_BACKUP: 'maybe' }), /TG_BACKUP/);
});

test('a backup is due once per day after its time, and catches up after the machine was off', () => {
  const time = { hour: 3, minute: 0 };
  assert.equal(isBackupDue(at('2026-12-20T10:00'), time, null), true, 'never backed up: due now');
  assert.equal(isBackupDue(at('2026-12-20T10:00'), time, at('2026-12-20T03:00')), false, 'done today');
  assert.equal(isBackupDue(at('2026-12-20T02:59'), time, at('2026-12-19T03:00')), false, 'before today\'s time');
  assert.equal(isBackupDue(at('2026-12-20T03:00'), time, at('2026-12-19T03:00')), true, 'at the time');
  assert.equal(isBackupDue(at('2026-12-20T08:15'), time, at('2026-12-18T03:00')), true, 'missed while off: catch up');
});

async function storageWithFiles(t) {
  const h = makeStorage();
  t.after(h.cleanup);
  await h.storage.createBucket('photos');
  await h.storage.putObject('photos', 'a.jpg', body(Buffer.alloc(1500, 1)));
  await h.storage.putObject('photos', 'b.jpg', body(Buffer.alloc(500, 2)));
  writeFileSync(join(h.dataDir, 'session.txt'), 'SECRET-SESSION');
  return h;
}

test('a Telegram backup is an encrypted copy of the file index, without the sign-in', async (t) => {
  const h = await storageWithFiles(t);
  const target = new MemoryBackupTarget();
  const result = await runTelegramBackup({ db: h.db, dataDir: h.dataDir, tmpDir: h.tmpDir, target, keep: 14, now: new Date('2026-12-20T03:00:00Z') });

  assert.equal(target.messages.length, 1);
  const sent = target.messages[0];
  assert.equal(sent.name, 'relaybox-2026-12-20T03-00-00Z.db.gz.enc');
  assert.match(sent.caption, /2 files in 1 bucket/);
  assert.match(sent.caption, /2\.0 KB/);
  assert.match(sent.caption, /npm run restore/, 'caption says how to restore');
  assert.equal(result.name, sent.name);

  assert.ok(sent.data.subarray(0, 4).equals(Buffer.from('RBK1')), 'encrypted format');
  assert.throws(() => gunzipSync(sent.data), 'not a readable gzip');
  assert.ok(!sent.data.includes('a.jpg') && !sent.data.includes('SQLite format'), 'Telegram cannot read file names');

  const packed = join(h.dataDir, sent.name);
  writeFileSync(packed, sent.data);
  const restored = join(h.dataDir, 'restored.db');
  await decodeBackupFile(KEY, packed, restored);
  const copy = new DatabaseSync(restored, { readOnly: true });
  assert.deepEqual(copy.prepare('SELECT key FROM objects ORDER BY key').all().map((r) => r.key), ['a.jpg', 'b.jpg']);
  copy.close();
  assert.ok(!readFileSync(restored).includes('SECRET-SESSION'), 'no sign-in inside');
  await assert.rejects(decodeBackupFile(randomBytes(32), packed, join(h.dataDir, 'wrong.db')), /cannot be decrypted/, 'wrong key');
  assert.deepEqual(h.tmpFiles(), [], 'temporary files removed');
  assert.ok(h.db.getSetting('tg_backup_last_run'), 'last run recorded');
});

test('only the newest backups stay in the channel; other messages are left alone', async (t) => {
  const h = await storageWithFiles(t);
  const target = new MemoryBackupTarget();
  target.messages.push({ id: target.nextId++, name: 'notes.txt', caption: 'mine', data: Buffer.from('x') });
  for (const day of ['16', '17', '18']) {
    await runTelegramBackup({ db: h.db, dataDir: h.dataDir, tmpDir: h.tmpDir, target, keep: 2, now: new Date(`2026-12-${day}T03:00:00Z`) });
  }
  assert.deepEqual(target.messages.map((m) => m.name), ['notes.txt', 'relaybox-2026-12-17T03-00-00Z.db.gz.enc', 'relaybox-2026-12-18T03-00-00Z.db.gz.enc']);
});

test('older unencrypted backups are pruned along with the new ones', async (t) => {
  const h = await storageWithFiles(t);
  const target = new MemoryBackupTarget();
  target.messages.push({ id: target.nextId++, name: 'relaybox-2026-12-01T03-00-00Z.db.gz', caption: '', data: Buffer.from('x') });
  await runTelegramBackup({ db: h.db, dataDir: h.dataDir, tmpDir: h.tmpDir, target, keep: 1, now: new Date('2026-12-20T03:00:00Z') });
  assert.deepEqual(target.messages.map((m) => m.name), ['relaybox-2026-12-20T03-00-00Z.db.gz.enc']);
});

test('npm run restore puts a backup (encrypted, old gzip, or plain copy) back as the file index', async (t) => {
  const h = await storageWithFiles(t);
  const target = new MemoryBackupTarget();
  await runTelegramBackup({ db: h.db, dataDir: h.dataDir, tmpDir: h.tmpDir, target, keep: 14 });
  const enc = join(h.tmpDir, 'b.db.gz.enc');
  writeFileSync(enc, target.messages[0].data);
  const out = join(h.dataDir, 'restore-here');
  (await import('node:fs')).mkdirSync(out);
  writeFileSync(join(out, 'relaybox.db'), 'old database');
  const r = await restoreBackup(enc, out, KEY, { now: new Date('2026-12-20T05:00:00Z') });
  assert.equal(r.files, 2);
  assert.equal(readFileSync(r.previous, 'utf8'), 'old database', 'the replaced database is kept');
  const db = new DatabaseSync(r.target, { readOnly: true });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM objects').get().n, 2);
  db.close();

  const plain = readFileSync(r.target);
  const gz = join(h.tmpDir, 'old.db.gz');
  writeFileSync(gz, gzipSync(plain));
  assert.equal((await restoreBackup(gz, out, KEY)).files, 2, 'older unencrypted backup');
  await assert.rejects(restoreBackup(enc, out, randomBytes(32)), /cannot be decrypted/);
  const junk = join(h.tmpDir, 'junk.db');
  writeFileSync(junk, 'not a database');
  await assert.rejects(restoreBackup(junk, out, KEY), /not a Relay Box database|file is not a database/);
  assert.ok(existsSync(r.target), 'a failed restore leaves the database in place');
});

test('a failed send leaves no temporary files and records no run', async (t) => {
  const h = await storageWithFiles(t);
  const target = new MemoryBackupTarget();
  target.failSend = true;
  await assert.rejects(runTelegramBackup({ db: h.db, dataDir: h.dataDir, tmpDir: h.tmpDir, target, keep: 14 }), /simulated/);
  assert.deepEqual(h.tmpFiles(), []);
  assert.equal(h.db.getSetting('tg_backup_last_run'), null);
});

test('the schedule runs a due backup once, never two at a time, and waits for the next day after a failure', async () => {
  let now = at('2026-12-20T10:00');
  let lastRun = null;
  let runs = 0;
  let fail = false;
  let release;
  const logs = [];
  const schedule = createBackupSchedule({
    time: { hour: 3, minute: 0 },
    now: () => now,
    lastRun: () => lastRun,
    run: async () => {
      runs++;
      await new Promise((r) => { release = r; });
      if (fail) throw new Error('Telegram is busy');
      lastRun = now;
      return { name: 'b.db.gz', title: '[BACKUP] Relay Box Storage' };
    },
    log: { info: (m) => logs.push(m), error: (m) => logs.push(m) },
  });

  const first = schedule.tick();
  schedule.tick(); // still running: no second backup
  release();
  await first;
  assert.equal(runs, 1);
  assert.match(logs.at(-1), /Backup sent to \[BACKUP\] Relay Box Storage/);
  await schedule.tick();
  assert.equal(runs, 1, 'done for today');

  now = at('2026-12-21T03:01');
  fail = true;
  const second = schedule.tick();
  release();
  await second;
  assert.equal(runs, 2);
  assert.match(logs.at(-1), /Telegram backup failed: Telegram is busy/);
  now = at('2026-12-21T03:02');
  await schedule.tick();
  assert.equal(runs, 2, 'no retry every minute after a failure');

  now = at('2026-12-22T03:00');
  fail = false;
  const third = schedule.tick();
  release();
  await third;
  assert.equal(runs, 3, 'tried again the next day');
  schedule.stop();
});

test('a sent backup still counts when removing old ones fails', async (t) => {
  const h = await storageWithFiles(t);
  const target = new MemoryBackupTarget();
  target.list = async () => { throw new Error('Telegram is busy'); };
  const result = await runTelegramBackup({ db: h.db, dataDir: h.dataDir, tmpDir: h.tmpDir, target, keep: 1 });
  assert.equal(target.messages.length, 1);
  assert.match(result.pruneError, /Telegram is busy/);
  assert.ok(h.db.getSetting('tg_backup_last_run'));

  const logs = [];
  const schedule = createBackupSchedule({
    time: { hour: 3, minute: 0 }, lastRun: () => null,
    run: async () => ({ name: 'b.db.gz', title: '[BACKUP] X', pruneError: 'Telegram is busy' }),
    log: { info: (m) => logs.push(['info', m]), warn: (m) => logs.push(['warn', m]), error: (m) => logs.push(['error', m]) },
  });
  await schedule.tick();
  assert.deepEqual(logs.map(([level]) => level), ['info', 'warn']);
  assert.match(logs[1][1], /old backups.*Telegram is busy/);
});
