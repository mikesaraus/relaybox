import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { makeStorage, body, read } from './support/harness.js';

const KB = 1024;
let h;
beforeEach(() => {
  h = makeStorage({ chunkSize: 100 * KB });
  h.storage.createBucket('bkt');
});
afterEach(() => h.cleanup());

const code = (c) => (err) => { assert.equal(err.code, c); return true; };
const getAll = async (key) => read((await h.storage.getObject('bkt', key)).stream);

test('three parts complete into one object without re-uploading', async () => {
  const s = h.storage;
  const id = s.createMultipartUpload('bkt', 'big', { contentType: 'video/mp4', meta: { a: '1' } });
  const parts = [randomBytes(120 * KB), randomBytes(120 * KB), randomBytes(30 * KB)];
  const etags = [];
  for (let i = 0; i < parts.length; i++) etags.push((await s.uploadPart(id, i + 1, body(parts[i]))).etag);
  assert.deepEqual(s.listParts(id).map((p) => p.partNumber), [1, 2, 3]);
  assert.deepEqual(s.listUploads('bkt').map((u) => u.key), ['big']);
  const uploadsBefore = h.backend.uploadCount;

  const r = await s.completeMultipartUpload(id, etags.map((etag, i) => ({ partNumber: i + 1, etag: `"${etag}"` })));
  assert.match(r.etag, /^[0-9a-f]{32}-3$/);
  const expected = createHash('md5')
    .update(Buffer.concat(parts.map((p) => createHash('md5').update(p).digest())))
    .digest('hex') + '-3';
  assert.equal(r.etag, expected);
  assert.equal(r.size, 270 * KB);
  assert.equal(h.backend.uploadCount, uploadsBefore);
  assert.ok((await getAll('big')).equals(Buffer.concat(parts)));
  assert.equal(s.headObject('bkt', 'big').contentType, 'video/mp4');
  assert.deepEqual(s.listUploads('bkt'), []);
  assert.throws(() => s.listParts(id), code('NoSuchUpload'));
});

test('parts out of order or with the wrong etag are rejected', async () => {
  const s = h.storage;
  const id = s.createMultipartUpload('bkt', 'k', {});
  const e1 = (await s.uploadPart(id, 1, body(randomBytes(KB)))).etag;
  const e2 = (await s.uploadPart(id, 2, body(randomBytes(KB)))).etag;
  await assert.rejects(s.completeMultipartUpload(id, [{ partNumber: 2, etag: e2 }, { partNumber: 1, etag: e1 }]), code('InvalidPartOrder'));
  await assert.rejects(s.completeMultipartUpload(id, [{ partNumber: 1, etag: 'nope' }]), code('InvalidPart'));
  await assert.rejects(s.completeMultipartUpload(id, [{ partNumber: 3, etag: e1 }]), code('InvalidPart'));
});

test('parts left out of the completion are deleted', async () => {
  const s = h.storage;
  const id = s.createMultipartUpload('bkt', 'k', {});
  const e1 = (await s.uploadPart(id, 1, body(randomBytes(KB)))).etag;
  await s.uploadPart(id, 2, body(randomBytes(KB)));
  await s.completeMultipartUpload(id, [{ partNumber: 1, etag: e1 }]);
  assert.equal(h.backend.messages.size, 1);
});

test('abort removes every uploaded part', async () => {
  const s = h.storage;
  const id = s.createMultipartUpload('bkt', 'k', {});
  await s.uploadPart(id, 1, body(randomBytes(150 * KB)));
  await s.abortMultipartUpload(id);
  assert.equal(h.backend.messages.size, 0);
  await assert.rejects(s.abortMultipartUpload(id), code('NoSuchUpload'));
  await assert.rejects(s.uploadPart(id, 1, body(randomBytes(1))), code('NoSuchUpload'));
});

test('re-uploading a part replaces it', async () => {
  const s = h.storage;
  const id = s.createMultipartUpload('bkt', 'k', {});
  await s.uploadPart(id, 1, body(randomBytes(50 * KB)));
  const second = randomBytes(50 * KB);
  const e = (await s.uploadPart(id, 1, body(second))).etag;
  assert.equal(h.backend.messages.size, 1);
  await s.completeMultipartUpload(id, [{ partNumber: 1, etag: e }]);
  assert.ok((await getAll('k')).equals(second));
});

test('part numbers outside 1..10000 are rejected', async () => {
  const s = h.storage;
  const id = s.createMultipartUpload('bkt', 'k', {});
  await assert.rejects(s.uploadPart(id, 0, body(randomBytes(1))), code('InvalidArgument'));
  await assert.rejects(s.uploadPart(id, 10001, body(randomBytes(1))), code('InvalidArgument'));
});

test('a bucket with an open upload is not empty', async () => {
  h.storage.createMultipartUpload('bkt', 'k', {});
  assert.throws(() => h.storage.deleteBucket('bkt'), code('BucketNotEmpty'));
});

test('renaming a folder moves every key under it', async () => {
  const s = h.storage;
  const x = randomBytes(5 * KB);
  await s.putObject('bkt', 'dir/', body(Buffer.alloc(0)));
  await s.putObject('bkt', 'dir/x', body(x));
  await s.putObject('bkt', 'dir/sub/y', body(Buffer.from('y')));
  await s.putObject('bkt', 'dirt', body(Buffer.from('not in dir')));
  await s.renamePrefix('bkt', 'dir/', 'new/');
  assert.ok((await getAll('new/x')).equals(x));
  assert.equal(s.headObject('bkt', 'new/sub/y').size, 1);
  assert.equal(s.headObject('bkt', 'new/').size, 0);
  assert.throws(() => s.headObject('bkt', 'dir/x'), code('NoSuchKey'));
  assert.equal(s.headObject('bkt', 'dirt').size, 10);
});

test('renaming a single file, overwriting the target', async () => {
  const s = h.storage;
  await s.putObject('bkt', 'a.txt', body(Buffer.from('aaa')));
  await s.putObject('bkt', 'b.txt', body(Buffer.from('bbbb')));
  await s.renamePrefix('bkt', 'a.txt', 'b.txt');
  assert.equal((await getAll('b.txt')).toString(), 'aaa');
  assert.throws(() => s.headObject('bkt', 'a.txt'), code('NoSuchKey'));
  assert.equal(h.backend.messages.size, 1);
  await assert.rejects(s.renamePrefix('bkt', 'missing', 'x'), code('NoSuchKey'));
});

test('deleting a folder removes everything under it', async () => {
  const s = h.storage;
  await s.putObject('bkt', 'dir/x', body(randomBytes(150 * KB)));
  await s.putObject('bkt', 'dir/sub/y', body(Buffer.from('y')));
  await s.putObject('bkt', 'keep', body(Buffer.from('k')));
  await s.deletePrefix('bkt', 'dir/');
  assert.deepEqual(s.listObjects('bkt').contents.map((o) => o.key), ['keep']);
  assert.equal(h.backend.messages.size, 1);
});
