// Restore the file index (data/relaybox.db) from a backup: npm run restore -- <backup file>
// Reads a Telegram backup (relaybox-….db.gz.enc, encrypted with ENCRYPTION_KEY from .env), an older
// unencrypted one (relaybox-….db.gz), or a copy from data/backups (relaybox-….db).
// Stop Relay Box first. The database it replaces is kept next to it as relaybox.db.before-restore-<time>.
import { existsSync, renameSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { decodeBackupFile } from '../src/telegram-backup.js';

/** Decode `file` into `dataDir/relaybox.db`; returns { target, previous, files } (previous: where the old one went). */
export async function restoreBackup(file, dataDir, masterKey, { now = new Date() } = {}) {
  if (!existsSync(file)) throw new Error(`No such file: ${file}`);
  const target = join(dataDir, 'relaybox.db');
  const temp = `${target}.restoring`;
  rmSync(temp, { force: true });
  try {
    await decodeBackupFile(masterKey, file, temp);
    const db = new DatabaseSync(temp, { readOnly: true });
    let files;
    try {
      files = db.prepare('SELECT COUNT(*) AS n FROM objects').get().n;
    } catch {
      throw new Error('That file is not a Relay Box database.');
    } finally {
      db.close();
    }
    let previous = null;
    if (existsSync(target)) {
      previous = `${target}.before-restore-${now.toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/:/g, '-')}`;
      renameSync(target, previous);
    }
    // Leftovers of the old database's write-ahead log would be applied to the restored one.
    for (const ext of ['-wal', '-shm']) rmSync(target + ext, { force: true });
    renameSync(temp, target);
    return { target, previous, files };
  } finally {
    rmSync(temp, { force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.umask(0o077);
  if (existsSync('.env')) process.loadEnvFile('.env');
  const file = process.argv[2];
  const key = String(process.env.ENCRYPTION_KEY || '').trim();
  if (!file) {
    console.error('Usage: npm run restore -- <backup file>\n(Stop Relay Box first.)');
    process.exit(1);
  }
  if (!/^[0-9a-fA-F]{64}$/.test(key)) {
    console.error('ENCRYPTION_KEY is missing from .env (or is not 64 hex characters). It must be the key the backup was made with.');
    process.exit(1);
  }
  try {
    const dataDir = resolve(process.env.DATA_DIR || './data');
    const r = await restoreBackup(resolve(file), dataDir, Buffer.from(key, 'hex'));
    console.log(`Restored ${r.files} file${r.files === 1 ? '' : 's'} into ${r.target}.`);
    if (r.previous) console.log(`The database it replaced is kept as ${r.previous}.`);
    console.log('Start Relay Box again.');
  } catch (err) {
    console.error(`Restore failed: ${err.message}`);
    process.exitCode = 1;
  }
}
