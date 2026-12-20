import { rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS buckets (name TEXT PRIMARY KEY, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS objects (
  id INTEGER PRIMARY KEY,
  bucket TEXT NOT NULL REFERENCES buckets(name),
  key TEXT NOT NULL,
  size INTEGER NOT NULL,
  etag TEXT NOT NULL,
  content_type TEXT NOT NULL,
  meta_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (bucket, key)
);
CREATE TABLE IF NOT EXISTS chunks (
  id INTEGER PRIMARY KEY,
  message_id INTEGER NOT NULL,
  size INTEGER NOT NULL,
  salt BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS object_chunks (
  object_id INTEGER NOT NULL REFERENCES objects(id) ON DELETE CASCADE,
  idx INTEGER NOT NULL,
  chunk_id INTEGER NOT NULL REFERENCES chunks(id),
  PRIMARY KEY (object_id, idx)
);
CREATE INDEX IF NOT EXISTS object_chunks_chunk ON object_chunks(chunk_id);
CREATE TABLE IF NOT EXISTS uploads (
  upload_id TEXT PRIMARY KEY,
  bucket TEXT NOT NULL REFERENCES buckets(name),
  key TEXT NOT NULL,
  content_type TEXT NOT NULL,
  meta_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS upload_parts (
  upload_id TEXT NOT NULL REFERENCES uploads(upload_id) ON DELETE CASCADE,
  part_number INTEGER NOT NULL,
  size INTEGER NOT NULL,
  etag TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (upload_id, part_number)
);
CREATE TABLE IF NOT EXISTS upload_part_chunks (
  upload_id TEXT NOT NULL,
  part_number INTEGER NOT NULL,
  idx INTEGER NOT NULL,
  chunk_id INTEGER NOT NULL REFERENCES chunks(id),
  PRIMARY KEY (upload_id, part_number, idx),
  FOREIGN KEY (upload_id, part_number) REFERENCES upload_parts(upload_id, part_number) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS upload_part_chunks_chunk ON upload_part_chunks(chunk_id);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL
);
`;

/** Write a consistent copy of the database at source to target, even while the server is writing to it. */
export function snapshotDatabase(source, target) {
  rmSync(target, { force: true });
  const db = new DatabaseSync(source);
  try {
    db.exec('PRAGMA busy_timeout = 10000');
    db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`); // unlike copying the file, never half-written
  } finally {
    db.close();
  }
  return target;
}

const OBJECT_COLS = 'id, bucket, key, size, etag, content_type, meta_json, created_at, updated_at';

/** Thin synchronous data-access layer over node:sqlite. Only Storage uses it. */
export class Db {
  constructor(path) {
    this.sql = new DatabaseSync(path);
    this.sql.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    this.sql.exec(SCHEMA);
    // Added in 0.1.5: pieces stored without encryption (ENCRYPT_FILES=off). Older pieces are all encrypted.
    if (!this.sql.prepare('PRAGMA table_info(chunks)').all().some((c) => c.name === 'encrypted')) {
      this.sql.exec('ALTER TABLE chunks ADD COLUMN encrypted INTEGER NOT NULL DEFAULT 1');
    }
    this.cache = new Map();
  }

  q(text) {
    let s = this.cache.get(text);
    if (!s) this.cache.set(text, (s = this.sql.prepare(text)));
    return s;
  }

  transaction(fn) {
    this.sql.exec('BEGIN IMMEDIATE');
    try {
      const r = fn();
      this.sql.exec('COMMIT');
      return r;
    } catch (err) {
      this.sql.exec('ROLLBACK');
      throw err;
    }
  }

  close() { this.sql.close(); }

  // settings
  getSetting(k) { return this.q('SELECT v FROM settings WHERE k = ?').get(k)?.v ?? null; }
  setSetting(k, v) { this.q('INSERT INTO settings (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, String(v)); }

  // web sessions (only a hash of each token is kept)
  insertSession(hash, now) { this.q('INSERT INTO sessions (token_hash, created_at, last_seen) VALUES (?, ?, ?)').run(hash, now, now); }
  getSession(hash) { return this.q('SELECT token_hash, created_at, last_seen FROM sessions WHERE token_hash = ?').get(hash); }
  touchSession(hash, now) { this.q('UPDATE sessions SET last_seen = ? WHERE token_hash = ?').run(now, hash); }
  deleteSession(hash) { this.q('DELETE FROM sessions WHERE token_hash = ?').run(hash); }
  deleteAllSessions() { this.q('DELETE FROM sessions').run(); }
  deleteStaleSessions(createdBefore, seenBefore) {
    this.q('DELETE FROM sessions WHERE created_at < ? OR last_seen < ?').run(createdBefore, seenBefore);
  }

  // buckets
  insertBucket(name, now) {
    const r = this.q('INSERT OR IGNORE INTO buckets (name, created_at) VALUES (?, ?)').run(name, now);
    return r.changes === 1;
  }
  getBucket(name) { return this.q('SELECT name, created_at FROM buckets WHERE name = ?').get(name); }
  listBuckets() { return this.q('SELECT name, created_at FROM buckets ORDER BY name').all(); }
  bucketIsEmpty(name) {
    return !this.q('SELECT 1 FROM objects WHERE bucket = ? LIMIT 1').get(name)
      && !this.q('SELECT 1 FROM uploads WHERE bucket = ? LIMIT 1').get(name);
  }
  deleteBucket(name) { this.q('DELETE FROM buckets WHERE name = ?').run(name); }
  bucketStats() {
    return this.q(`SELECT b.name, b.created_at, COUNT(o.id) AS objects, COALESCE(SUM(o.size), 0) AS bytes
                   FROM buckets b LEFT JOIN objects o ON o.bucket = b.name GROUP BY b.name ORDER BY b.name`).all();
  }

  // objects
  getObject(bucket, key) { return this.q(`SELECT ${OBJECT_COLS} FROM objects WHERE bucket = ? AND key = ?`).get(bucket, key); }
  objectChunks(objectId) {
    return this.q(`SELECT c.id, c.message_id, c.size, c.salt, c.encrypted FROM object_chunks oc JOIN chunks c ON c.id = oc.chunk_id
                   WHERE oc.object_id = ? ORDER BY oc.idx`).all(objectId);
  }
  /** Keys under `prefix` with at least one piece stored unencrypted (readable in Telegram). */
  plainKeys(bucket, prefix = '') {
    return this.q(`SELECT o.key FROM objects o WHERE o.bucket = ? AND substr(o.key, 1, ?) = ?
                   AND EXISTS (SELECT 1 FROM object_chunks oc JOIN chunks c ON c.id = oc.chunk_id
                               WHERE oc.object_id = o.id AND c.encrypted = 0)`)
      .all(bucket, [...prefix].length, prefix).map((r) => r.key);
  }
  insertChunk({ messageId, size, salt, encrypted = true }) {
    return Number(this.q('INSERT INTO chunks (message_id, size, salt, encrypted) VALUES (?, ?, ?, ?)')
      .run(messageId, size, salt, encrypted ? 1 : 0).lastInsertRowid);
  }

  /** Create or replace an object pointing at chunkIds. Returns chunk ids the old version used. Call inside transaction(). */
  putObjectRow({ bucket, key, size, etag, contentType, meta, chunkIds, now }) {
    const existing = this.getObject(bucket, key);
    let oldChunkIds = [];
    let id;
    if (existing) {
      id = existing.id;
      oldChunkIds = this.q('SELECT chunk_id FROM object_chunks WHERE object_id = ?').all(id).map((r) => r.chunk_id);
      this.q('DELETE FROM object_chunks WHERE object_id = ?').run(id);
      this.q('UPDATE objects SET size = ?, etag = ?, content_type = ?, meta_json = ?, updated_at = ? WHERE id = ?')
        .run(size, etag, contentType, JSON.stringify(meta), now, id);
    } else {
      id = Number(this.q(`INSERT INTO objects (bucket, key, size, etag, content_type, meta_json, created_at, updated_at)
                          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(bucket, key, size, etag, contentType, JSON.stringify(meta), now, now).lastInsertRowid);
    }
    const link = this.q('INSERT INTO object_chunks (object_id, idx, chunk_id) VALUES (?, ?, ?)');
    chunkIds.forEach((cid, idx) => link.run(id, idx, cid));
    return oldChunkIds;
  }

  /** Delete an object row. Returns the chunk ids it used. Call inside transaction(). */
  deleteObjectRow(bucket, key) {
    const existing = this.getObject(bucket, key);
    if (!existing) return [];
    const ids = this.q('SELECT chunk_id FROM object_chunks WHERE object_id = ?').all(existing.id).map((r) => r.chunk_id);
    this.q('DELETE FROM objects WHERE id = ?').run(existing.id);
    return ids;
  }

  /** Give an object a new key, and optionally a new bucket (its chunks stay where they are). */
  renameObjectRow(id, newKey, now, newBucket = null) {
    this.q('UPDATE objects SET key = ?, updated_at = ?, bucket = COALESCE(?, bucket) WHERE id = ?').run(newKey, now, newBucket, id);
  }

  /** Keys in a bucket in byte order, starting after `after`, restricted to `prefix`. */
  *iterateObjects(bucket, prefix, after) {
    const stmt = this.q(`SELECT ${OBJECT_COLS} FROM objects
                         WHERE bucket = ? AND key > ? AND key >= ? AND substr(key, 1, ?) = ?
                         ORDER BY key`);
    // SQLite substr() counts code points, not UTF-16 units.
    yield* stmt.iterate(bucket, after, prefix, [...prefix].length, prefix);
  }

  // multipart uploads
  insertUpload({ uploadId, bucket, key, contentType, meta, now }) {
    this.q('INSERT INTO uploads (upload_id, bucket, key, content_type, meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(uploadId, bucket, key, contentType, JSON.stringify(meta), now);
  }
  getUpload(uploadId) { return this.q('SELECT * FROM uploads WHERE upload_id = ?').get(uploadId); }
  listUploads(bucket) { return this.q('SELECT * FROM uploads WHERE bucket = ? ORDER BY key, created_at').all(bucket); }
  listParts(uploadId) { return this.q('SELECT * FROM upload_parts WHERE upload_id = ? ORDER BY part_number').all(uploadId); }
  partChunkIds(uploadId, partNumber) {
    return this.q('SELECT chunk_id FROM upload_part_chunks WHERE upload_id = ? AND part_number = ? ORDER BY idx')
      .all(uploadId, partNumber).map((r) => r.chunk_id);
  }
  uploadChunkIds(uploadId) {
    return this.q('SELECT chunk_id FROM upload_part_chunks WHERE upload_id = ?').all(uploadId).map((r) => r.chunk_id);
  }

  /** Create or replace one part. Returns the chunk ids the replaced part used. Call inside transaction(). */
  putPartRow({ uploadId, partNumber, size, etag, chunkIds, now }) {
    const old = this.partChunkIds(uploadId, partNumber);
    this.q('DELETE FROM upload_parts WHERE upload_id = ? AND part_number = ?').run(uploadId, partNumber);
    this.q('INSERT INTO upload_parts (upload_id, part_number, size, etag, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(uploadId, partNumber, size, etag, now);
    const link = this.q('INSERT INTO upload_part_chunks (upload_id, part_number, idx, chunk_id) VALUES (?, ?, ?, ?)');
    chunkIds.forEach((cid, idx) => link.run(uploadId, partNumber, idx, cid));
    return old;
  }

  /** Delete an upload and its parts. Returns every chunk id the parts used. Call inside transaction(). */
  deleteUpload(uploadId) {
    const ids = this.uploadChunkIds(uploadId);
    this.q('DELETE FROM uploads WHERE upload_id = ?').run(uploadId);
    return ids;
  }

  /** Remove chunk rows no longer referenced anywhere; returns their Telegram message ids. */
  collectChunks(chunkIds) {
    const unused = this.q(`SELECT message_id FROM chunks WHERE id = ?
                           AND NOT EXISTS (SELECT 1 FROM object_chunks WHERE chunk_id = ?)
                           AND NOT EXISTS (SELECT 1 FROM upload_part_chunks WHERE chunk_id = ?)`);
    const del = this.q('DELETE FROM chunks WHERE id = ?');
    const messageIds = [];
    for (const id of new Set(chunkIds)) {
      const row = unused.get(id, id, id);
      if (row) {
        messageIds.push(row.message_id);
        del.run(id);
      }
    }
    return messageIds;
  }
}

export const openDb = (path) => new Db(path);
