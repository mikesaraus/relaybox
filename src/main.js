// Production entry point: npm start
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { Storage } from './storage.js';
import { TelegramBackend } from './backends/telegram.js';
import { createServer } from './server.js';
import { createBackupSchedule, lastBackupRun, runTelegramBackup } from './telegram-backup.js';

let config;
try {
  config = loadConfig();
} catch (err) {
  console.error(err.message);
  process.exit(1);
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

const storage = new Storage({ db, backend, masterKey: config.encryptionKey, tmpDir, chunkSize: config.chunkSize });
const server = createServer({ config, storage });
server.listen(config.port, config.host, () => {
  const url = `http://${config.host.includes(':') ? `[${config.host}]` : config.host}:${config.port}`;
  console.log(`Relay Box is running.\n  Web:          ${url}\n  S3 endpoint:  ${url}  (path-style, region us-east-1)`);
  if (config.tgBackup.enabled) {
    console.log(`  Backups:      the file index goes to the Telegram channel "[BACKUP] ${config.channelTitle}" daily at ${config.tgBackup.time}`);
  }
});

// Daily backup of the file index to Telegram, on this server's own Telegram connection. A missed one
// (the machine was off) runs a minute after the next start.
const backups = config.tgBackup.enabled
  ? createBackupSchedule({
    time: config.tgBackup,
    lastRun: () => lastBackupRun(db),
    run: async () => runTelegramBackup({
      db, dataDir: config.dataDir, tmpDir, target: await backend.backupTarget(), keep: config.tgBackup.keep,
    }),
  }).start()
  : null;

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
