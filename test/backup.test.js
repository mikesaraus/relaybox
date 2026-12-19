import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb } from '../src/db.js';
import { backupDatabase, backupKeep } from '../scripts/backup.js';

const tempDataDir = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'relaybox-backup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('a backup is a complete, readable copy of the database, made while it is open', (t) => {
  const dataDir = tempDataDir(t);
  const db = openDb(join(dataDir, 'relaybox.db'));
  db.setSetting('channel_id', '12345');
  const file = backupDatabase(dataDir, { now: new Date('2026-12-19T03:00:00Z') });
  assert.equal(file, join(dataDir, 'backups', 'relaybox-2026-12-19T03-00-00Z.db'));
  const copy = new DatabaseSync(file, { readOnly: true });
  assert.equal(copy.prepare("SELECT v FROM settings WHERE k = 'channel_id'").get().v, '12345');
  copy.close();
  db.close();
});

test('only the newest backups are kept', (t) => {
  const dataDir = tempDataDir(t);
  openDb(join(dataDir, 'relaybox.db')).close();
  for (let day = 1; day <= 5; day++) {
    backupDatabase(dataDir, { keep: 3, now: new Date(`2026-12-0${day}T03:00:00Z`) });
  }
  writeFileSync(join(dataDir, 'backups', 'notes.txt'), 'not a backup');
  backupDatabase(dataDir, { keep: 3, now: new Date('2026-12-06T03:00:00Z') });
  assert.deepEqual(readdirSync(join(dataDir, 'backups')).sort(), [
    'notes.txt',
    'relaybox-2026-12-04T03-00-00Z.db',
    'relaybox-2026-12-05T03-00-00Z.db',
    'relaybox-2026-12-06T03-00-00Z.db',
  ]);
});

test('backing up without a database explains what is wrong', (t) => {
  const dataDir = tempDataDir(t);
  assert.throws(() => backupDatabase(dataDir), /No database at .*relaybox\.db/);
});

test('BACKUP_KEEP sets how many local backups stay; the old name KEEP still works', () => {
  assert.equal(backupKeep({}), 14);
  assert.equal(backupKeep({ BACKUP_KEEP: '7' }), 7);
  assert.equal(backupKeep({ KEEP: '5' }), 5);
  assert.equal(backupKeep({ BACKUP_KEEP: '7', KEEP: '5' }), 7);
  for (const bad of ['0', '-3', '2.5', 'ten', '']) assert.equal(backupKeep({ BACKUP_KEEP: bad }), 14);
});
