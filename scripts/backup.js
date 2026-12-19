// Safe copy of the file index (data/relaybox.db) while Relay Box keeps running: npm run backup
// Writes DATA_DIR/backups/relaybox-<UTC time>.db and keeps the newest BACKUP_KEEP (default 14).
// Without this database, the files in Telegram cannot be found or decrypted, so copy backups off the server too.
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { snapshotDatabase } from '../src/db.js';

const NAME = /^relaybox-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z\.db$/;

/** How many local backups to keep: BACKUP_KEEP, or KEEP (its old name), else 14. */
export function backupKeep(env = process.env) {
  const n = Number(env.BACKUP_KEEP ?? env.KEEP);
  return Number.isInteger(n) && n >= 1 ? n : 14;
}

export function backupDatabase(dataDir, { keep = 14, now = new Date() } = {}) {
  const source = join(dataDir, 'relaybox.db');
  if (!existsSync(source)) throw new Error(`No database at ${source}. Run Relay Box (or npm run login) first.`);
  const dir = join(dataDir, 'backups');
  mkdirSync(dir, { recursive: true });
  const stamp = now.toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/:/g, '-');
  const target = join(dir, `relaybox-${stamp}.db`);
  snapshotDatabase(source, target);
  const old = readdirSync(dir).filter((f) => NAME.test(f)).sort().slice(0, -keep);
  for (const f of old) rmSync(join(dir, f));
  return target;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.umask(0o077); // backups are for this user only
  if (existsSync('.env')) process.loadEnvFile('.env');
  const dataDir = resolve(process.env.DATA_DIR || './data');
  try {
    const file = backupDatabase(dataDir, { keep: backupKeep() });
    console.log(`Backup written: ${file}`);
  } catch (err) {
    console.error(`Backup failed: ${err.message}`);
    process.exitCode = 1;
  }
}
