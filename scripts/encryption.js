// Whether Relay Box encrypts new uploads, for the installers: node scripts/encryption.js [on|off]
// Prints on or off: the value in force. The switch on the web page and ENCRYPT_FILES in .env both set it, and
// the latest change wins (see settleEncryption in src/storage.js). With on or off it sets that value; the
// installers write the same to ENCRYPT_FILES in .env, so the two agree. Run it in the folder holding .env, as
// the user Relay Box runs as. Before Relay Box's first start there is no database yet: then .env decides.
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db.js';
import { ENCRYPT_ENV_SETTING, ENCRYPT_SETTING, settleEncryption } from '../src/storage.js';

const onOff = (v) => {
  const s = String(v ?? '').trim().toLowerCase();
  if (['on', 'yes', 'true', '1'].includes(s)) return 'on';
  if (['off', 'no', 'false', '0'].includes(s)) return 'off';
  return null;
};

/** The value in force for the database in dataDir (null: none yet), after setting it to `value` if given. */
export function encryptionState(dataDir, envValue, value = null) {
  const file = join(dataDir, 'relaybox.db');
  if (!existsSync(file)) return value ?? onOff(envValue) ?? 'on';
  const db = openDb(file);
  try {
    if (value) {
      db.setSetting(ENCRYPT_SETTING, value);
      db.setSetting(ENCRYPT_ENV_SETTING, value);
      return value;
    }
    return settleEncryption(db, (onOff(envValue) ?? 'on') === 'on') ? 'on' : 'off';
  } finally {
    db.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (existsSync('.env')) process.loadEnvFile('.env');
  const arg = process.argv[2];
  const value = arg === undefined ? null : onOff(arg);
  if (arg !== undefined && !value) {
    console.error('Usage: node scripts/encryption.js [on|off]');
    process.exitCode = 2;
  } else {
    process.umask(0o077);
    console.log(encryptionState(resolve(process.env.DATA_DIR || './data'), process.env.ENCRYPT_FILES, value));
  }
}
