// Production entry point: npm start
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { Storage } from './storage.js';
import { TelegramBackend } from './backends/telegram.js';
import { createServer } from './server.js';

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
});

async function shutdown() {
  console.log('\nShutting down…');
  server.close();
  server.closeAllConnections();
  await backend.close();
  db.close();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
