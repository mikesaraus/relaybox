// Production entry point: npm start
import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { Storage } from './storage.js';
import { TelegramBackend } from './backends/telegram.js';
import { createServer } from './server.js';
import { createBackupSchedule, lastBackupRun, runTelegramBackup } from './telegram-backup.js';

// Everything Relay Box writes (the file index, the Telegram sign-in, temporary chunks, backups) is for
// its own user only.
process.umask(0o077);

let config;
try {
  config = loadConfig();
} catch (err) {
  console.error(err.message);
  process.exit(1);
}

mkdirSync(config.dataDir, { recursive: true });
try { chmodSync(config.dataDir, 0o700); } catch { /* not ours to change (or Windows): leave it */ }
if (config.webPasswordTooShort) {
  console.warn('WARNING: WEB_PASSWORD is shorter than 12 characters, so the web page is locked (S3 and the drive still work).\n'
    + '         Set a longer one in .env, or run the install command again, then restart Relay Box.');
}
const tmpDir = join(config.dataDir, 'tmp');
rmSync(tmpDir, { recursive: true, force: true }); // leftovers from an interrupted run
mkdirSync(tmpDir, { recursive: true });
const db = openDb(join(config.dataDir, 'relaybox.db'));

let backend;
try {
  backend = await TelegramBackend.connect(config, db);
} catch (err) {
  console.error(err.message);
  process.exit(1);
}

const storage = new Storage({ db, backend, masterKey: config.encryptionKey, tmpDir, chunkSize: config.chunkSize, encrypt: config.encryptFiles });

// Daily backup of the file index to Telegram, on this server's own Telegram connection. A missed one
// (the machine was off) runs a minute after the next start.
const backups = config.tgBackup.enabled
  ? createBackupSchedule({
    time: config.tgBackup,
    lastRun: () => lastBackupRun(db),
    run: async () => runTelegramBackup({
      db, dataDir: config.dataDir, tmpDir, target: await backend.backupTarget(), keep: config.tgBackup.keep, masterKey: config.encryptionKey, encrypt: storage.encrypt,
    }),
  }).start()
  : null;

const server = createServer({ config, storage, backup: backups });
server.listen(config.port, config.host, () => {
  const url = `http://${config.host.includes(':') ? `[${config.host}]` : config.host}:${config.port}`;
  console.log(`Relay Box is running.\n  Web:          ${url}\n  S3 endpoint:  ${url}  (path-style, region us-east-1)`);
  const how = storage.encrypt === config.encryptFiles ? '' : ' (set by the switch on the web page)';
  console.log(storage.encrypt
    ? `  Files:        encrypted before they go to Telegram${how}`
    : `  Files:        NOT encrypted: new files go to Telegram as they are, readable there${how}`);
  if (config.tgBackup.enabled) {
    console.log(`  Backups:      the file index goes to the Telegram channel "[BACKUP] ${config.channelTitle}" daily at ${config.tgBackup.time}`);
  }
});

async function shutdown() {
  console.log('\nShutting down…');
  backups?.stop();
  server.close();
  server.closeAllConnections();
  await backend.close();
  db.close();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
