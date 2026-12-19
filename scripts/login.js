// Interactive one-time Telegram sign-in: npm run login
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { openDb } from '../src/db.js';
import { createTelegramClient, saveSession, TelegramBackend } from '../src/backends/telegram.js';

process.umask(0o077); // the Telegram sign-in and the database are for this user only

let config;
try {
  config = loadConfig();
} catch (err) {
  console.error(err.message);
  console.error('\nCopy .env.example to .env and fill it in first.');
  process.exit(1);
}

const rl = createInterface({ input: stdin, output: stdout });
const ask = (q) => rl.question(q);
const client = createTelegramClient(config);

try {
  await client.start({
    phoneNumber: () => ask('Phone number (international format, e.g. +15551234567): '),
    phoneCode: () => ask('Code Telegram sent you: '),
    password: () => ask('Two-step verification password: '),
    onError: (err) => console.error(`Telegram: ${err.message}`),
  });
  saveSession(config, client);
  const me = await client.getMe();
  mkdirSync(config.dataDir, { recursive: true });
  const db = openDb(join(config.dataDir, 'relaybox.db'));
  const backend = new TelegramBackend(client, db, config);
  await backend.ensureChannel();
  db.close();
  const name = [me.firstName, me.lastName].filter(Boolean).join(' ') || me.username || 'your account';
  console.log(`\nSigned in as ${name}; storage channel "${config.channelTitle}" ready.`);
  console.log('Start the server with: npm start');
} catch (err) {
  console.error(`\nSign-in failed: ${err.message}`);
  process.exitCode = 1;
} finally {
  rl.close();
  await client.disconnect().catch(() => {});
  process.exit();
}
