import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { encryptedSize } from './crypto.js';

const REQUIRED = ['TG_API_ID', 'TG_API_HASH', 'S3_ACCESS_KEY', 'S3_SECRET_KEY', 'ENCRYPTION_KEY', 'WEB_PASSWORD'];
const TELEGRAM_MAX = 4000 * 512 * 1024;

/**
 * Load and validate configuration.
 * @param {Record<string,string|undefined>} env  variables to read (defaults to process.env)
 * @param {{envFile?: string|null}} opts  .env file loaded into process.env first; null skips it
 */
export function loadConfig(env = process.env, { envFile = '.env' } = {}) {
  if (envFile && env === process.env && existsSync(envFile)) process.loadEnvFile(envFile);

  const problems = [];
  for (const name of REQUIRED) {
    if (!env[name] || !String(env[name]).trim()) problems.push(`${name} is missing`);
  }
  if (env.ENCRYPTION_KEY && !/^[0-9a-fA-F]{64}$/.test(env.ENCRYPTION_KEY)) {
    problems.push('ENCRYPTION_KEY must be exactly 64 hex characters (generate with: openssl rand -hex 32)');
  }
  if (env.TG_API_ID && !/^\d+$/.test(env.TG_API_ID)) problems.push('TG_API_ID must be a number');

  const port = intOr(env.PORT, 8080);
  if (!(port > 0 && port < 65536)) problems.push('PORT must be between 1 and 65535');
  const chunkSize = intOr(env.CHUNK_SIZE, 1992294400);
  // Telegram accepts at most 4000 upload parts of 512 KiB per file, measured after encryption.
  if (!(chunkSize >= 65536 && encryptedSize(chunkSize) <= TELEGRAM_MAX)) {
    problems.push('CHUNK_SIZE must be between 65536 and 2096000000 bytes');
  }

  const corsOrigins = parseCorsOrigins(env.CORS_ORIGINS, problems);
  const tgBackup = parseBackup(env, problems);

  if (problems.length) {
    throw new Error(`Invalid configuration (check your .env file):\n  - ${problems.join('\n  - ')}`);
  }

  return Object.freeze({
    tgApiId: Number(env.TG_API_ID),
    tgApiHash: env.TG_API_HASH.trim(),
    s3AccessKey: env.S3_ACCESS_KEY.trim(),
    s3SecretKey: env.S3_SECRET_KEY.trim(),
    encryptionKey: Buffer.from(env.ENCRYPTION_KEY, 'hex'),
    webPassword: env.WEB_PASSWORD,
    port,
    host: env.HOST?.trim() || '127.0.0.1',
    dataDir: resolve(env.DATA_DIR?.trim() || './data'),
    chunkSize,
    channelTitle: env.TG_CHANNEL_TITLE?.trim() || 'Relay Box Storage',
    corsOrigins,
    tgBackup,
  });
}

// Nightly backup of the file index to the "[BACKUP] <channel>" Telegram channel.
function parseBackup(env, problems) {
  const flag = String(env.TG_BACKUP ?? '').trim().toLowerCase();
  let enabled = true;
  if (['off', 'no', 'false', '0'].includes(flag)) enabled = false;
  else if (!['', 'on', 'yes', 'true', '1'].includes(flag)) problems.push('TG_BACKUP must be on or off');

  const rawTime = String(env.TG_BACKUP_TIME ?? '').trim() || '03:00';
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(rawTime);
  if (!m) problems.push(`TG_BACKUP_TIME must be a time like 03:00 (24-hour clock), not "${rawTime}"`);
  const hour = m ? Number(m[1]) : 3;
  const minute = m ? Number(m[2]) : 0;

  const keep = intOr(env.TG_BACKUP_KEEP, 14);
  if (!(keep >= 1 && keep <= 1000)) problems.push('TG_BACKUP_KEEP must be a number from 1 to 1000');

  const pad = (n) => String(n).padStart(2, '0');
  return { enabled, time: `${pad(hour)}:${pad(minute)}`, hour, minute, keep };
}

// Websites whose pages may use the S3 API from the browser: "https://myapp.com,https://www.myapp.com", or "*".
function parseCorsOrigins(value, problems) {
  const origins = [];
  for (const raw of String(value || '').split(',').map((s) => s.trim()).filter(Boolean)) {
    if (raw === '*') { origins.push('*'); continue; }
    let url = null;
    try { url = new URL(raw); } catch { /* reported below */ }
    const plain = url && /^https?:$/.test(url.protocol) && url.pathname === '/' && !url.search && !url.hash
      && !url.username && !raw.includes('*');
    if (plain) origins.push(url.origin);
    else problems.push(`CORS_ORIGINS: "${raw}" must be a website address such as https://myapp.com (no path), or *`);
  }
  return [...new Set(origins)];
}

function intOr(value, fallback) {
  if (value === undefined || value === '') return fallback;
  return /^\d+$/.test(String(value).trim()) ? Number(value) : NaN;
}
