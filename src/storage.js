import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { once } from 'node:events';
import { Errors, S3Error } from './errors.js';
import { createEncryptStream, decryptRange, deriveKey, newSalt, openCaption, sealCaption } from './crypto.js';

const BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const CAPTION_MAX = 1024;
export const ENCRYPT_SETTING = 'encrypt_files'; // on/off, what new uploads use
export const ENCRYPT_ENV_SETTING = 'encrypt_files_env'; // ENCRYPT_FILES as seen at the last start

/**
 * The storage layer shared by the S3 API and the web UI. Object bytes live in a ChunkBackend
 * (Telegram), encrypted per chunk unless encrypt is false (ENCRYPT_FILES=off: then each piece is sent as it
 * is, under the file's own name, so the Telegram app can open it); everything else lives in SQLite. Each
 * piece records which it is, so files stored either way stay readable after the setting changes.
 */
export class Storage {
  constructor({ db, backend, masterKey, tmpDir, chunkSize, encrypt = true, log = console }) {
    this.db = db;
    this.backend = backend;
    this.masterKey = masterKey;
    this.encrypt = settleEncryption(db, encrypt);
    this.tmpDir = tmpDir;
    this.chunkSize = chunkSize;
    this.log = log;
  }

  /** The keys under `prefix` stored (at least partly) without encryption, as a Set. */
  plainKeys(bucket, prefix = '') {
    return new Set(this.db.plainKeys(bucket, prefix));
  }

  /** Switch encryption of new uploads (and of the daily backup) on or off, from the web page. */
  setEncrypt(on) {
    this.encrypt = Boolean(on);
    this.db.setSetting(ENCRYPT_SETTING, this.encrypt ? 'on' : 'off');
    return this.encrypt;
  }

  // ---------- presigned links ----------

  /** Presigned links signed before this time (ms since 1970) are refused; null when none were cancelled. */
  presignedNotBefore() {
    const v = this.db.getSetting('presigned_not_before');
    return v ? Number(v) : null;
  }

  /**
   * Cancel every presigned link made so far. Links carry their signing time to the second, so the cut-off
   * is the next whole second: a link made in the same second as the cancel is cancelled too.
   */
  cancelPresignedLinks(now = Date.now()) {
    const t = Math.ceil(now / 1000) * 1000;
    this.db.setSetting('presigned_not_before', t);
    return new Date(t);
  }

  // ---------- buckets ----------

  listBuckets() {
    return this.db.listBuckets().map((b) => ({ name: b.name, createdAt: new Date(b.created_at) }));
  }

  bucketStats() {
    return this.db.bucketStats().map((b) => ({ name: b.name, createdAt: new Date(b.created_at), objects: b.objects, bytes: b.bytes }));
  }

  createBucket(name) {
    if (typeof name !== 'string' || !BUCKET_RE.test(name) || name.includes('..') || /^\d+\.\d+\.\d+\.\d+$/.test(name)) {
      throw Errors.InvalidBucketName(`"${name}" is not a valid bucket name. Use 3-63 lowercase letters, numbers, dots or hyphens.`);
    }
    if (!this.db.insertBucket(name, Date.now())) throw Errors.BucketAlreadyOwnedByYou();
  }

  headBucket(name) {
    const b = this.db.getBucket(name);
    if (!b) throw Errors.NoSuchBucket(`Bucket "${name}" does not exist.`);
    return { name: b.name, createdAt: new Date(b.created_at) };
  }

  deleteBucket(name) {
    this.headBucket(name);
    if (!this.db.bucketIsEmpty(name)) throw Errors.BucketNotEmpty();
    this.db.deleteBucket(name);
  }

  // ---------- objects ----------

  async putObject(bucket, key, stream, { contentType, meta = {} } = {}) {
    this.headBucket(bucket);
    checkKey(key);
    const ing = await this.ingest(stream, { b: bucket, k: key, u: randomUUID(), p: 1 }, { contentType });
    const etag = ing.md5.toString('hex');
    const old = await this.commit(ing, () => {
      const chunkIds = ing.chunks.map((c) => this.db.insertChunk(c));
      return this.db.putObjectRow({
        bucket, key, size: ing.size, etag, contentType: contentType || 'application/octet-stream', meta, chunkIds, now: Date.now(),
      });
    });
    await this.collect(old);
    return { etag, size: ing.size };
  }

  headObject(bucket, key) {
    this.headBucket(bucket);
    const row = this.db.getObject(bucket, key);
    if (!row) throw Errors.NoSuchKey(`"${key}" does not exist in bucket "${bucket}".`);
    return toInfo(row);
  }

  /** @param range {{start:number,end:number}} end exclusive */
  async getObject(bucket, key, range) {
    const info = this.headObject(bucket, key);
    let start = 0;
    let end = info.size;
    if (range) {
      if (range.start >= info.size || range.start < 0) throw Errors.InvalidRange();
      start = range.start;
      end = Math.min(range.end, info.size);
    }
    const chunks = this.db.objectChunks(info.id);
    return { info, start, end, stream: Readable.from(this.readChunks(chunks, start, end)) };
  }

  async *readChunks(chunks, start, end) {
    let offset = 0;
    for (const c of chunks) {
      const cStart = offset;
      const cEnd = offset + c.size;
      offset = cEnd;
      if (cEnd <= start) continue;
      if (cStart >= end) break;
      const from = Math.max(start - cStart, 0);
      const to = Math.min(end, cEnd) - cStart;
      if (c.encrypted === 0 || c.encrypted === false) { yield* this.backend.downloadChunk(c.message_id, from, to); continue; }
      const key = deriveKey(this.masterKey, c.salt);
      const fetch = (a, b) => this.backend.downloadChunk(c.message_id, a, b);
      yield* decryptRange(key, c.size, fetch, from, to);
    }
  }

  async deleteObject(bucket, key) {
    this.headBucket(bucket);
    const old = this.db.transaction(() => this.db.deleteObjectRow(bucket, key));
    await this.collect(old);
  }

  async copyObject(srcBucket, srcKey, dstBucket, dstKey, { meta, contentType } = {}) {
    const src = this.headObject(srcBucket, srcKey);
    this.headBucket(dstBucket);
    checkKey(dstKey);
    const now = Date.now();
    const old = this.db.transaction(() => {
      const chunkIds = this.db.objectChunks(src.id).map((c) => c.id);
      return this.db.putObjectRow({
        bucket: dstBucket, key: dstKey, size: src.size, etag: src.etag,
        contentType: contentType || src.contentType, meta: meta || src.meta, chunkIds, now,
      });
    });
    await this.collect(old);
    return { etag: src.etag, lastModified: new Date(now) };
  }

  listObjects(bucket, { prefix = '', delimiter = '', after = '', maxKeys = 1000 } = {}) {
    this.headBucket(bucket);
    const contents = [];
    const commonPrefixes = [];
    let isTruncated = false;
    let next = null;
    let lastPrefix = null;
    const full = () => contents.length + commonPrefixes.length >= maxKeys;

    for (const row of this.db.iterateObjects(bucket, prefix, after)) {
      let cp = null;
      if (delimiter) {
        const i = row.key.indexOf(delimiter, prefix.length);
        if (i >= 0) cp = row.key.slice(0, i + delimiter.length);
      }
      if (cp !== null && (cp === lastPrefix || cp === after)) continue;
      if (full()) { isTruncated = true; break; }
      if (cp !== null) {
        commonPrefixes.push(cp);
        lastPrefix = cp;
        next = cp;
      } else {
        contents.push(toInfo(row));
        next = row.key;
      }
    }
    return { contents, commonPrefixes, isTruncated, next: isTruncated ? next : null };
  }

  // ---------- multipart uploads ----------

  createMultipartUpload(bucket, key, { contentType, meta = {} } = {}) {
    this.headBucket(bucket);
    checkKey(key);
    const uploadId = randomUUID();
    this.db.insertUpload({ uploadId, bucket, key, contentType: contentType || 'application/octet-stream', meta, now: Date.now() });
    return uploadId;
  }

  getUpload(uploadId) {
    const u = this.db.getUpload(uploadId);
    if (!u) throw Errors.NoSuchUpload();
    return { uploadId: u.upload_id, bucket: u.bucket, key: u.key, initiated: new Date(u.created_at) };
  }

  async uploadPart(uploadId, partNumber, stream) {
    const u = this.getUpload(uploadId);
    if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000) {
      throw Errors.InvalidArgument('Part number must be an integer between 1 and 10000.');
    }
    const ing = await this.ingest(stream, { b: u.bucket, k: u.key, u: uploadId, p: partNumber }, { multipart: true });
    const etag = ing.md5.toString('hex');
    const old = await this.commit(ing, () => {
      if (!this.db.getUpload(uploadId)) throw Errors.NoSuchUpload();
      const chunkIds = ing.chunks.map((c) => this.db.insertChunk(c));
      return this.db.putPartRow({ uploadId, partNumber, size: ing.size, etag, chunkIds, now: Date.now() });
    });
    await this.collect(old);
    return { etag };
  }

  listParts(uploadId) {
    this.getUpload(uploadId);
    return this.db.listParts(uploadId).map((p) => ({
      partNumber: p.part_number, size: p.size, etag: p.etag, lastModified: new Date(p.created_at),
    }));
  }

  listUploads(bucket) {
    this.headBucket(bucket);
    return this.db.listUploads(bucket).map((u) => ({ uploadId: u.upload_id, key: u.key, initiated: new Date(u.created_at) }));
  }

  async abortMultipartUpload(uploadId) {
    this.getUpload(uploadId);
    const ids = this.db.transaction(() => this.db.deleteUpload(uploadId));
    await this.collect(ids);
  }

  async completeMultipartUpload(uploadId, parts) {
    const u = this.db.getUpload(uploadId);
    if (!u) throw Errors.NoSuchUpload();
    if (!parts.length) throw Errors.InvalidPart('You must specify at least one part.');
    for (let i = 1; i < parts.length; i++) {
      if (parts[i].partNumber <= parts[i - 1].partNumber) throw Errors.InvalidPartOrder();
    }
    const stored = new Map(this.db.listParts(uploadId).map((p) => [p.part_number, p]));
    const chosen = parts.map(({ partNumber, etag }) => {
      const p = stored.get(partNumber);
      if (!p || p.etag !== String(etag).replace(/"/g, '')) throw Errors.InvalidPart(`Part ${partNumber} was not found or its ETag does not match.`);
      return p;
    });
    const size = chosen.reduce((n, p) => n + p.size, 0);
    const etag = createHash('md5').update(Buffer.concat(chosen.map((p) => Buffer.from(p.etag, 'hex')))).digest('hex') + `-${chosen.length}`;

    const garbage = this.db.transaction(() => {
      const chunkIds = chosen.flatMap((p) => this.db.partChunkIds(uploadId, p.part_number));
      const old = this.db.putObjectRow({
        bucket: u.bucket, key: u.key, size, etag, contentType: u.content_type,
        meta: JSON.parse(u.meta_json), chunkIds, now: Date.now(),
      });
      return [...old, ...this.db.deleteUpload(uploadId)];
    });
    await this.collect(garbage);
    return { bucket: u.bucket, key: u.key, etag, size };
  }

  // ---------- folder operations (web UI) ----------

  /** Rename one key, or every key under a folder prefix ending in "/". Database-only. */
  async renamePrefix(bucket, from, to, { overwrite = true } = {}) {
    this.headBucket(bucket);
    if (from === to) return;
    const plan = this.planRename(bucket, from, to);
    if (!overwrite && plan.conflict) {
      throw new S3Error('TargetExists', 409, plan.isFolder && plan.conflict === plan.to
        ? `A folder named "${plan.to.slice(0, -1).split('/').pop()}" already exists.`
        : `"${plan.conflict}" already exists.`);
    }
    await this.applyRename(bucket, plan);
  }

  /**
   * Work out a rename without changing anything. `conflict` is what it would replace: the target folder
   * itself when it already exists (renaming onto it merges the two), or the first file it would overwrite.
   */
  planRename(bucket, from, to, toBucket = bucket) {
    const isFolder = from.endsWith('/');
    if (isFolder && !to.endsWith('/')) to += '/';
    if (isFolder && toBucket === bucket && to.startsWith(from)) throw Errors.InvalidArgument('A folder cannot be moved into itself.');
    const rows = isFolder ? [...this.db.iterateObjects(bucket, from, '')] : [this.db.getObject(bucket, from)].filter(Boolean);
    if (!rows.length) throw Errors.NoSuchKey(`"${from}" does not exist.`);
    const moves = rows.map((r) => ({ id: r.id, newKey: to + r.key.slice(from.length) }));
    for (const m of moves) checkKey(m.newKey);
    let conflict = null;
    if (isFolder && !this.db.iterateObjects(toBucket, to, '').next().done) conflict = to;
    else conflict = moves.find((m) => this.db.getObject(toBucket, m.newKey))?.newKey ?? null;
    return { from, to, toBucket, isFolder, moves, conflict };
  }

  async applyRename(bucket, { moves, toBucket = bucket }) {
    const now = Date.now();
    const garbage = this.db.transaction(() => {
      // Two phases, so keys inside the moved set never collide with each other.
      for (const m of moves) this.db.renameObjectRow(m.id, `\u0000moving:${m.id}`, now);
      const old = [];
      for (const m of moves) {
        old.push(...this.db.deleteObjectRow(toBucket, m.newKey));
        this.db.renameObjectRow(m.id, m.newKey, now, toBucket === bucket ? null : toBucket);
      }
      return old;
    });
    await this.collect(garbage);
  }

  /**
   * Move files and folders into `dest` (a folder prefix, '' for the root) of `toBucket` (default: the same
   * bucket), keeping their names. Database-only, so moving between buckets re-uploads nothing.
   * Every item is checked first: a missing item, a folder moved into itself, or (unless overwrite) any
   * name already taken in `dest` stops the whole move before anything changes. Returns how many moved.
   */
  async moveItems(bucket, keys, dest, { overwrite = false, toBucket = bucket } = {}) {
    this.headBucket(bucket);
    this.headBucket(toBucket);
    if (dest && !dest.endsWith('/')) dest += '/';
    const plans = [];
    const targets = new Map();
    for (const key of withoutNested(keys)) {
      const to = dest + key.slice(key.lastIndexOf('/', key.length - 2) + 1);
      if (to === key && toBucket === bucket) continue; // already there
      if (targets.has(to)) throw Errors.InvalidArgument(`Two of the selected items are both named "${to.slice(dest.length)}".`);
      targets.set(to, key);
      plans.push(this.planRename(bucket, key, to, toBucket));
    }
    if (!overwrite) {
      const conflicts = plans.filter((p) => p.conflict).map((p) => p.from);
      if (conflicts.length) {
        const err = new S3Error('TargetExists', 409, `${conflicts.length} of the items already exist in the destination.`);
        err.conflicts = conflicts;
        throw err;
      }
    }
    for (const plan of plans) await this.applyRename(bucket, plan);
    return plans.length;
  }

  /** Delete files and folders (with everything inside them). Returns how many items were deleted. */
  async deleteItems(bucket, keys) {
    this.headBucket(bucket);
    const items = withoutNested(keys);
    for (const key of items) {
      if (key.endsWith('/')) await this.deletePrefix(bucket, key);
      else await this.deleteObject(bucket, key);
    }
    return items.length;
  }

  /** Delete every key starting with prefix (a folder and its contents). */
  async deletePrefix(bucket, prefix) {
    this.headBucket(bucket);
    if (!prefix) throw Errors.InvalidArgument('A folder prefix is required.');
    const keys = [...this.db.iterateObjects(bucket, prefix, '')].map((r) => r.key);
    const garbage = this.db.transaction(() => keys.flatMap((k) => this.db.deleteObjectRow(bucket, k)));
    await this.collect(garbage);
  }

  // ---------- internals ----------

  /** Run a DB commit for freshly uploaded chunks; if it fails, delete those chunks from Telegram. */
  async commit(ing, fn) {
    try {
      return this.db.transaction(fn);
    } catch (err) {
      await this.backend.deleteChunks(ing.chunks.map((c) => c.messageId)).catch((e) => this.log.warn?.('cleanup failed', e));
      throw err;
    }
  }

  /** Delete chunks nobody references any more, in the DB and in Telegram. */
  async collect(chunkIds) {
    if (!chunkIds.length) return;
    const messageIds = this.db.transaction(() => this.db.collectChunks(chunkIds));
    if (!messageIds.length) return;
    try {
      await this.backend.deleteChunks(messageIds);
    } catch (err) {
      this.log.warn?.(`Could not delete Telegram messages ${messageIds.join(',')}: ${err.message}`);
    }
  }

  /**
   * Stream a body into temp files of at most chunkSize plaintext bytes (encrypted unless this.encrypt is
   * false) and upload each one. At most one upload runs while the next chunk is being received. On any
   * failure every uploaded chunk and temp file is removed before the error is rethrown.
   * opts.contentType: the file's type, for the Telegram app (unencrypted only); opts.multipart: an S3 part.
   */
  async ingest(stream, caption, { contentType, multipart = false } = {}) {
    const encrypted = this.encrypt;
    const chunks = [];
    const md5 = createHash('md5');
    const tmpPaths = new Set();
    let size = 0;
    let cur = null;
    let inflight = null;
    let index = 0;

    const open = () => {
      const salt = encrypted ? newSalt() : Buffer.alloc(0);
      const path = join(this.tmpDir, `${randomUUID()}.part`);
      tmpPaths.add(path);
      const enc = encrypted ? createEncryptStream(deriveKey(this.masterKey, salt)) : new PassThrough();
      const done = pipeline(enc, createWriteStream(path));
      done.catch(() => {});
      cur = { salt, path, enc, done, size: 0, idx: index++ };
    };

    const upload = async (c) => {
      const details = { ...caption, i: c.idx, s: c.size };
      let messageId;
      if (encrypted) {
        messageId = await this.backend.uploadChunk(c.path, captionText(this.masterKey, c.salt, details));
      } else {
        // A full piece may have more after it: such pieces, and S3 parts, are numbered and carry no file type,
        // so the Telegram app does not offer to play half a video. A file in one piece keeps its own name.
        const single = c.idx === 0 && c.size < this.chunkSize; // the only piece of this upload or part
        const whole = single && !multipart;
        messageId = await this.backend.uploadChunk(c.path, plainCaptionText(details), {
          name: pieceName(caption.k, { piece: single ? null : c.idx + 1, part: multipart ? caption.p : null }),
          mimeType: whole && contentType && !/^application\/(octet-stream|x-directory)\b/i.test(contentType) ? contentType : undefined,
        });
      }
      chunks[c.idx] = { messageId, size: c.size, salt: c.salt, encrypted };
      await rm(c.path, { force: true });
      tmpPaths.delete(c.path);
    };

    const seal = async () => {
      const c = cur;
      cur = null;
      c.enc.end();
      await c.done;
      if (inflight) await inflight;
      inflight = upload(c);
      inflight.catch(() => {});
    };

    try {
      for await (const data of stream) {
        let piece = Buffer.isBuffer(data) ? data : Buffer.from(data);
        md5.update(piece);
        size += piece.length;
        while (piece.length) {
          if (!cur) open();
          const part = piece.subarray(0, this.chunkSize - cur.size);
          cur.size += part.length;
          piece = piece.subarray(part.length);
          await writePart(cur, part);
          if (cur.size === this.chunkSize) await seal();
        }
      }
      if (cur) await seal();
      if (inflight) await inflight;
    } catch (err) {
      if (cur) {
        cur.enc.destroy();
        await cur.done.catch(() => {});
      }
      if (inflight) await inflight.catch(() => {});
      await Promise.all([...tmpPaths].map((p) => rm(p, { force: true })));
      const uploaded = chunks.filter(Boolean).map((c) => c.messageId);
      if (uploaded.length) await this.backend.deleteChunks(uploaded).catch((e) => this.log.warn?.('cleanup failed', e));
      throw err;
    }
    return { chunks, size, md5: md5.digest() };
  }
}

/** Write to a chunk's encrypt stream; if its temp file fails, reject instead of waiting forever for 'drain'. */
async function writePart(c, part) {
  if (c.enc.destroyed) {
    await c.done;
    throw new Error('Temporary chunk file closed unexpectedly.');
  }
  if (!c.enc.write(part)) {
    await Promise.race([
      once(c.enc, 'drain'),
      c.done.then(() => { throw new Error('Temporary chunk file closed unexpectedly.'); }),
    ]);
  }
}

/**
 * Whether new uploads are encrypted. The web page's switch and ENCRYPT_FILES in .env both set it, and the
 * latest change wins: the switch's value is kept in the database, and ENCRYPT_FILES takes over again only
 * when its value differs from the one seen at the last start (someone changed .env, or the installer did).
 */
export function settleEncryption(db, fromEnv = true) {
  const env = fromEnv ? 'on' : 'off';
  if (db.getSetting(ENCRYPT_ENV_SETTING) !== env) {
    db.setSetting(ENCRYPT_ENV_SETTING, env);
    db.setSetting(ENCRYPT_SETTING, env);
  }
  return (db.getSetting(ENCRYPT_SETTING) ?? env) !== 'off';
}

/**
 * The file name an unencrypted piece gets in Telegram: the last part of the key ("Trip/clip.mp4" -> clip.mp4),
 * numbered when the file takes several pieces (clip.mp4.002) or was sent in S3 parts (clip.mp4.part3).
 */
export function pieceName(key, { piece = null, part = null } = {}) {
  // eslint-disable-next-line no-control-regex
  let name = String(key).replace(/\/+$/, '').split('/').pop().replace(/[\u0000-\u001f\u007f\\]/g, '_').trim() || 'file';
  if ([...name].length > 200) name = [...name].slice(-200).join('');
  if (part !== null) name += `.part${part}`;
  if (piece !== null) name += `.${String(piece).padStart(3, '0')}`;
  return name;
}

function checkKey(key) {
  if (typeof key !== 'string' || key.length === 0) throw Errors.InvalidArgument('Object key must not be empty.');
  if (Buffer.byteLength(key) > 1024) throw Errors.InvalidArgument('Object key is longer than 1024 bytes.');
}

/**
 * Caption stored with every Telegram message, so the database could be rebuilt from the channel by whoever
 * holds ENCRYPTION_KEY. The details (bucket, key, upload, piece) are encrypted: Telegram, and anyone who
 * gets into the Telegram account, sees only the version and the piece's salt.
 * Captions are limited to 1024 characters, so a very long key is shortened to fit.
 */
export function captionText(masterKey, salt, { b, k, u, p, i, s }) {
  const saltHex = salt.toString('hex');
  return fitCaption(k, (key) => JSON.stringify({ v: 2, salt: saltHex, c: sealCaption(masterKey, salt, JSON.stringify({ b, k: key, u, p, i, s })) }));
}

/** The caption of an unencrypted piece: its path to read in Telegram, then the same details in the open. */
export function plainCaptionText({ b, k, u, p, i, s }) {
  return fitCaption(k, (key) => `${b}/${key}\n${JSON.stringify({ v: 1, b, k: key, u, p, i, s })}`);
}

// make(key) builds a caption; a key too long for 1024 characters is cut to the longest start that fits.
function fitCaption(k, make) {
  const text = make(k);
  if (text.length <= CAPTION_MAX) return text;
  // The length grows with the key's length: find the longest start of the key that fits.
  const chars = [...k];
  let lo = 0;
  let hi = chars.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (make(chars.slice(0, mid).join('') + '…').length <= CAPTION_MAX) lo = mid;
    else hi = mid - 1;
  }
  return make(chars.slice(0, lo).join('') + '…');
}

/** The details of a caption made by captionText or plainCaptionText (or a version 1 caption). */
export function readCaption(masterKey, text) {
  const outer = JSON.parse(text.startsWith('{') ? text : text.slice(text.lastIndexOf('\n') + 1));
  if (outer.v === 1) return outer;
  return JSON.parse(openCaption(masterKey, Buffer.from(outer.salt, 'hex'), outer.c));
}

function toInfo(row) {
  return {
    id: row.id,
    bucket: row.bucket,
    key: row.key,
    size: row.size,
    etag: row.etag,
    contentType: row.content_type,
    meta: JSON.parse(row.meta_json),
    lastModified: new Date(row.updated_at),
  };
}

// Drop keys that sit inside another selected folder: the folder already carries them.
function withoutNested(keys) {
  const folders = keys.filter((k) => k.endsWith('/'));
  return [...new Set(keys)].filter((k) => !folders.some((f) => f !== k && k.startsWith(f)));
}
