import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { makeStorage, body, read } from './support/harness.js';

const KB = 1024;
let h;
beforeEach(() => { h = makeStorage({ chunkSize: 100 * KB }); });
afterEach(() => h.cleanup());

const code = (c) => (err) => { assert.equal(err.code, c); return true; };

test('bucket create, list, delete and errors', async () => {
  const s = h.storage;
  s.createBucket('photos');
  assert.deepEqual(s.listBuckets().map((b) => b.name), ['photos']);
  assert.throws(() => s.createBucket('photos'), code('BucketAlreadyOwnedByYou'));
  for (const bad of ['ab', 'Upper', '-start', 'end-', 'has space', 'a'.repeat(64)]) {
    assert.throws(() => s.createBucket(bad), code('InvalidBucketName'), bad);
  }
  await s.putObject('photos', 'x', body(Buffer.from('1')));
  assert.throws(() => s.deleteBucket('photos'), code('BucketNotEmpty'));
  await s.deleteObject('photos', 'x');
  s.deleteBucket('photos');
  assert.deepEqual(s.listBuckets(), []);
  assert.throws(() => s.headBucket('photos'), code('NoSuchBucket'));
  await assert.rejects(s.putObject('nope', 'x', body(Buffer.from('1'))), code('NoSuchBucket'));
});

test('multi-chunk put and get round trip', async () => {
  const s = h.storage;
  s.createBucket('bkt');
  const data = randomBytes(350 * KB);
  const { etag, size } = await s.putObject('bkt', 'big.bin', body(data), { contentType: 'application/x-test', meta: { mtime: '1' } });
  assert.equal(size, data.length);
  assert.equal(etag, createHash('md5').update(data).digest('hex'));
  assert.equal(h.backend.messages.size, 4);
  const { info, stream } = await s.getObject('bkt', 'big.bin');
  assert.equal(info.contentType, 'application/x-test');
  assert.deepEqual(info.meta, { mtime: '1' });
  assert.ok((await read(stream)).equals(data));
  // Nothing stored in Telegram is plaintext.
  for (const m of h.backend.messages.values()) assert.ok(!m.data.includes(data.subarray(0, 32)));
  assert.deepEqual(h.tmpFiles(), []);
});

test('ranges across chunk boundaries and unsatisfiable ranges', async () => {
  const s = h.storage;
  s.createBucket('bkt');
  const data = randomBytes(350 * KB);
  await s.putObject('bkt', 'k', body(data));
  const a = 100 * KB - 10, z = 100 * KB + 10;
  const { stream } = await s.getObject('bkt', 'k', { start: a, end: z });
  assert.ok((await read(stream)).equals(data.subarray(a, z)));
  const r2 = await s.getObject('bkt', 'k', { start: 0, end: 350 * KB });
  assert.ok((await read(r2.stream)).equals(data));
  await assert.rejects(s.getObject('bkt', 'k', { start: data.length, end: data.length + 5 }), code('InvalidRange'));
});

test('zero-byte object round trip', async () => {
  const s = h.storage;
  s.createBucket('bkt');
  const r = await s.putObject('bkt', 'folder/', body(Buffer.alloc(0)));
  assert.equal(r.size, 0);
  const { info, stream } = await s.getObject('bkt', 'folder/');
  assert.equal(info.size, 0);
  assert.equal((await read(stream)).length, 0);
});

test('overwrite removes the old chunks from Telegram', async () => {
  const s = h.storage;
  s.createBucket('bkt');
  await s.putObject('bkt', 'k', body(randomBytes(350 * KB)));
  const small = randomBytes(50 * KB);
  await s.putObject('bkt', 'k', body(small));
  assert.equal(h.backend.messages.size, 1);
  assert.ok((await read((await s.getObject('bkt', 'k')).stream)).equals(small));
});

test('Telegram failing on the 2nd chunk leaves nothing behind', async () => {
  const s = h.storage;
  s.createBucket('bkt');
  h.backend.failOnUpload = 2;
  await assert.rejects(s.putObject('bkt', 'k', body(randomBytes(250 * KB))));
  assert.throws(() => s.headObject('bkt', 'k'), code('NoSuchKey'));
  assert.equal(h.backend.messages.size, 0);
  assert.deepEqual(h.tmpFiles(), []);
});

test('client abort mid-upload leaves nothing behind', async () => {
  const s = h.storage;
  s.createBucket('bkt');
  async function* broken() {
    yield randomBytes(150 * KB);
    throw new Error('client went away');
  }
  await assert.rejects(s.putObject('bkt', 'k', Readable.from(broken())));
  assert.throws(() => s.headObject('bkt', 'k'), code('NoSuchKey'));
  assert.equal(h.backend.messages.size, 0);
  assert.deepEqual(h.tmpFiles(), []);
});

test('a failing temp disk rejects the upload instead of hanging', { timeout: 5000 }, async () => {
  const { rmSync } = await import('node:fs');
  const s = h.storage;
  s.createBucket('bkt');
  await s.putObject('bkt', 'first', body(randomBytes(250 * KB)));
  const before = h.backend.messages.size;
  rmSync(h.tmpDir, { recursive: true, force: true });
  // Pieces arrive with gaps, like a network body, so the temp file fails between writes.
  async function* slow() { for (let i = 0; i < 300; i++) { yield randomBytes(KB); await new Promise((r) => setTimeout(r, 2)); } }
  await assert.rejects(s.putObject('bkt', 'k', Readable.from(slow())));
  assert.equal(h.backend.messages.size, before);
  (await import('node:fs')).mkdirSync(h.tmpDir);
});

test('a failed overwrite keeps the previous version', async () => {
  const s = h.storage;
  s.createBucket('bkt');
  const v1 = randomBytes(10 * KB);
  await s.putObject('bkt', 'k', body(v1));
  h.backend.failOnUpload = h.backend.uploadCount + 1;
  await assert.rejects(s.putObject('bkt', 'k', body(randomBytes(10 * KB))));
  assert.ok((await read((await s.getObject('bkt', 'k')).stream)).equals(v1));
});

test('copy shares chunks and survives deleting the source', async () => {
  const s = h.storage;
  s.createBucket('bkt');
  s.createBucket('cpy');
  const data = randomBytes(150 * KB);
  await s.putObject('bkt', 'a', body(data), { meta: { x: '1' } });
  const before = h.backend.uploadCount;
  const r = await s.copyObject('bkt', 'a', 'cpy', 'copied');
  assert.ok(r.etag && r.lastModified instanceof Date);
  assert.equal(h.backend.uploadCount, before);
  assert.deepEqual(s.headObject('cpy', 'copied').meta, { x: '1' });
  await s.deleteObject('bkt', 'a');
  assert.ok((await read((await s.getObject('cpy', 'copied')).stream)).equals(data));
  await s.deleteObject('cpy', 'copied');
  assert.equal(h.backend.messages.size, 0);
});

test('deleting a missing key is a no-op', async () => {
  h.storage.createBucket('bkt');
  await h.storage.deleteObject('bkt', 'missing');
});

test('list with prefix, delimiter and pagination', async () => {
  const s = h.storage;
  s.createBucket('bkt');
  for (const k of ['a/1', 'a/2', 'a/b/3', 'c']) await s.putObject('bkt', k, body(Buffer.from(k)));
  const r = s.listObjects('bkt', { prefix: 'a/', delimiter: '/' });
  assert.deepEqual(r.contents.map((o) => o.key), ['a/1', 'a/2']);
  assert.deepEqual(r.commonPrefixes, ['a/b/']);
  assert.equal(r.isTruncated, false);

  const top = s.listObjects('bkt', { delimiter: '/' });
  assert.deepEqual(top.contents.map((o) => o.key), ['c']);
  assert.deepEqual(top.commonPrefixes, ['a/']);

  const p1 = s.listObjects('bkt', { maxKeys: 2 });
  assert.equal(p1.isTruncated, true);
  assert.deepEqual(p1.contents.map((o) => o.key), ['a/1', 'a/2']);
  const p2 = s.listObjects('bkt', { maxKeys: 2, after: p1.next });
  assert.deepEqual(p2.contents.map((o) => o.key), ['a/b/3', 'c']);
  assert.equal(p2.isTruncated, false);

  // Paging through common prefixes does not repeat them.
  const d1 = s.listObjects('bkt', { delimiter: '/', maxKeys: 1 });
  assert.deepEqual(d1.commonPrefixes, ['a/']);
  const d2 = s.listObjects('bkt', { delimiter: '/', maxKeys: 1, after: d1.next });
  assert.deepEqual(d2.contents.map((o) => o.key), ['c']);
  assert.deepEqual(d2.commonPrefixes, []);
});

test('keys with special characters and unicode', async () => {
  const s = h.storage;
  s.createBucket('bkt');
  const key = 'dir one/sub/a b+c%25#ü.txt';
  await s.putObject('bkt', key, body(Buffer.from('hi')));
  assert.equal(s.headObject('bkt', key).size, 2);
  assert.deepEqual(s.listObjects('bkt', { prefix: 'dir one/' }).contents.map((o) => o.key), [key]);
  // LIKE wildcards in a prefix must not match other keys.
  await s.putObject('bkt', 'dirXone/z', body(Buffer.from('z')));
  assert.deepEqual(s.listObjects('bkt', { prefix: 'dir_one/' }).contents, []);
  assert.deepEqual(s.listObjects('bkt', { prefix: 'dir%' }).contents, []);
});
