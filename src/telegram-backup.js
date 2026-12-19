// Nightly backup of the file index (data/relaybox.db) to a second Telegram channel, "[BACKUP] <channel name>".
// It runs inside the server, on the server's own Telegram connection: a second program using the same
// sign-in at the same time can make Telegram cancel it (AUTH_KEY_DUPLICATED).
//
// What is sent: a gzip of a consistent snapshot of relaybox.db, not encrypted. It holds file names,
// folders, sizes and per-file salts, but not ENCRYPTION_KEY, so it cannot unlock the files on its own.
// The Telegram sign-in (session.txt) and .env are never sent.
import { createReadStream, createWriteStream, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { snapshotDatabase } from './db.js';

export const BACKUP_NAME = /^relaybox-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z\.db\.gz$/;
const LAST_RUN = 'tg_backup_last_run';

/** The most recent scheduled time (local) at or before now. */
function latestSlot(now, { hour, minute }) {
  const slot = new Date(now);
  slot.setHours(hour, minute, 0, 0);
  if (slot > now) slot.setDate(slot.getDate() - 1);
  return slot;
}

/** True when no backup has run since the latest scheduled time (so a missed night is caught up). */
export function isBackupDue(now, time, lastRun) {
  return !lastRun || lastRun < latestSlot(now, time);
}

function formatSize(bytes) {
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let n = bytes;
  let u = 0;
  while (n >= 1024 && u < units.length - 1) { n /= 1024; u++; }
  return u === 0 ? `${n} bytes` : `${n.toFixed(1)} ${units[u]}`;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * Snapshot, compress and send the file index to target, then keep only the newest `keep` backups there.
 * target: { send(path, name, caption) -> id, list() -> [{ id, name }], remove(ids), title }
 */
export async function runTelegramBackup({ db, dataDir, tmpDir, target, keep, now = new Date() }) {
  const stamp = now.toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/:/g, '-');
  const name = `relaybox-${stamp}.db.gz`;
  const snapshot = join(tmpDir, `backup-${stamp}.db`);
  const packed = join(tmpDir, name);
  try {
    snapshotDatabase(join(dataDir, 'relaybox.db'), snapshot);
    const copy = new DatabaseSync(snapshot, { readOnly: true });
    let totals;
    try {
      totals = copy.prepare(`SELECT (SELECT COUNT(*) FROM buckets) AS buckets, COUNT(*) AS files,
                             COALESCE(SUM(size), 0) AS bytes FROM objects`).get();
    } finally {
      copy.close();
    }
    await pipeline(createReadStream(snapshot), createGzip({ level: 9 }), createWriteStream(packed));
    const when = now.toISOString().replace('T', ' ').replace(/:\d{2}\.\d{3}Z$/, ' UTC');
    const caption = [
      `Relay Box backup, ${when}`,
      `${plural(totals.files, 'file')} in ${plural(totals.buckets, 'bucket')}, ${formatSize(totals.bytes)}`,
      'To restore: unzip it, save it as data/relaybox.db, and restart Relay Box.',
    ].join('\n');
    await target.send(packed, name, caption);
    db.setSetting(LAST_RUN, now.toISOString());

    // The backup is safe in Telegram now; failing to tidy up older ones is only worth a warning.
    let pruneError = null;
    try {
      const old = (await target.list()).filter((m) => BACKUP_NAME.test(m.name))
        .sort((a, b) => b.name.localeCompare(a.name)).slice(keep);
      if (old.length) await target.remove(old.map((m) => m.id));
    } catch (err) {
      pruneError = err.message;
    }
    return { name, size: statSync(packed).size, title: target.title, pruneError, ...totals };
  } finally {
    rmSync(snapshot, { force: true });
    rmSync(packed, { force: true });
  }
}

export function lastBackupRun(db) {
  const v = db.getSetting(LAST_RUN);
  return v ? new Date(v) : null;
}

/**
 * Checks every minute whether a backup is due and runs it. A failure is logged and tried again at the
 * next scheduled time, not every minute. tick() is exposed for tests.
 */
export function createBackupSchedule({ time, run, lastRun, now = () => new Date(), log = console, everyMs = 60_000 }) {
  let running = null;
  let failedAt = null;
  let timer = null;

  async function tick() {
    if (running) return running;
    const t = now();
    const last = lastRun();
    const since = failedAt && (!last || failedAt > last) ? failedAt : last;
    if (!isBackupDue(t, time, since)) return undefined;
    running = (async () => {
      try {
        const r = await run();
        log.info(`Backup sent to ${r.title}: ${r.name}`);
        if (r.pruneError) log.warn(`Could not remove old backups from ${r.title} (${r.pruneError}); trying again next time.`);
      } catch (err) {
        failedAt = t;
        log.error(`Telegram backup failed: ${err.message}. It will be tried again at the next backup time.`);
      } finally {
        running = null;
      }
    })();
    return running;
  }

  return {
    tick,
    start(firstDelayMs = everyMs) {
      timer = setTimeout(function loop() {
        Promise.resolve(tick()).finally(() => { timer = setTimeout(loop, everyMs); timer.unref?.(); });
      }, firstDelayMs);
      timer.unref?.();
      return this;
    },
    stop() { clearTimeout(timer); timer = null; },
    get running() { return running; },
  };
}
