import { mkdtempSync, mkdirSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { openDb } from '../../src/db.js';
import { Storage } from '../../src/storage.js';
import { MemoryBackend } from './memory-backend.js';

export function makeStorage({ chunkSize = 100 * 1024, encrypt = true } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'relaybox-test-'));
  const tmpDir = join(dataDir, 'tmp');
  mkdirSync(tmpDir);
  const db = openDb(join(dataDir, 'relaybox.db'));
  const backend = new MemoryBackend();
  const masterKey = randomBytes(32);
  const storage = new Storage({ db, backend, masterKey, tmpDir, chunkSize, encrypt });
  const cleanup = () => {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  };
  return { storage, backend, db, tmpDir, dataDir, masterKey, cleanup, tmpFiles: () => readdirSync(tmpDir) };
}

export const body = (buf) => Readable.from([buf]);
export const read = (stream) => buffer(stream);

export const TEST_CREDS = { accessKeyId: 'AKIDTEST', secretAccessKey: 'test-secret' };
export const TEST_PASSWORD = 'correct horse';

/** Start the full HTTP server on a random port against the in-memory backend. */
export async function startServer(opts = {}) {
  const { createServer } = await import('../../src/server.js');
  const h = makeStorage(opts);
  const config = {
    s3AccessKey: TEST_CREDS.accessKeyId,
    s3SecretKey: TEST_CREDS.secretAccessKey,
    webPassword: opts.webPassword ?? TEST_PASSWORD,
    webPasswordTooShort: [...(opts.webPassword ?? TEST_PASSWORD)].length < 12,
    encryptionKey: h.masterKey,
    dataDir: h.dataDir,
    corsOrigins: opts.corsOrigins || [],
    encryptFiles: opts.encrypt !== false,
  };
  const server = createServer({ config, storage: h.storage, backup: opts.backup ?? null, log: { info() {}, warn() {}, error() {} } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  const close = async () => {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    h.cleanup();
  };
  return { ...h, server, url, config, close };
}
