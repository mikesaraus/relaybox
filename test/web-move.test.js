import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, TEST_PASSWORD } from './support/harness.js';

let srv;
let cookie;
const q = (o) => new URLSearchParams(o).toString();
const call = (path, { method = 'GET', body } = {}) => fetch(srv.url + path, {
  method,
  body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  headers: { cookie, ...(body !== undefined && typeof body !== 'string' ? { 'content-type': 'application/json' } : {}) },
});
const put = (key, body = key) => call(`/api/object?${q({ bucket: 'moves', key })}`, { method: 'PUT', body });
const read = async (key) => {
  const r = await call(`/api/object?${q({ bucket: 'moves', key })}`);
  return r.status === 200 ? r.text() : null;
};
const move = (keys, dest, extra = {}) => call('/api/move', { method: 'POST', body: { bucket: 'moves', keys, dest, ...extra } });
const remove = (keys) => call('/api/delete', { method: 'POST', body: { bucket: 'moves', keys } });
const names = async (prefix) => {
  const l = await (await call(`/api/list?${q({ bucket: 'moves', prefix })}`)).json();
  return [...l.folders.map((f) => `${f.name}/`), ...l.files.map((f) => f.name)].sort();
};

before(async () => {
  srv = await startServer({ chunkSize: 64 * 1024 });
  const login = await fetch(srv.url + '/api/login', {
    method: 'POST', body: JSON.stringify({ password: TEST_PASSWORD }), headers: { 'content-type': 'application/json' },
  });
  cookie = login.headers.get('set-cookie').split(';')[0];
  await call('/api/buckets', { method: 'POST', body: { name: 'moves' } });
});
after(async () => srv.close());

test('files and folders move into another folder, contents intact', async () => {
  for (const k of ['a.txt', 'b.txt', 'trip/day1.jpg', 'trip/inner/day2.jpg', 'archive/old.txt']) await put(k);
  const r = await move(['a.txt', 'trip/'], 'archive/');
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { moved: 2 });
  assert.deepEqual(await names(''), ['archive/', 'b.txt']);
  assert.deepEqual(await names('archive/'), ['a.txt', 'old.txt', 'trip/']);
  assert.equal(await read('archive/trip/inner/day2.jpg'), 'trip/inner/day2.jpg');
  assert.equal(await read('trip/day1.jpg'), null);
});

test('items move up to the bucket root too', async () => {
  const r = await move(['archive/a.txt'], '');
  assert.equal(r.status, 200);
  assert.equal(await read('a.txt'), 'a.txt');
});

test('name collisions are all reported and nothing moves until overwrite is confirmed', async () => {
  await put('dest/b.txt', 'old b');
  await put('dest/trip/other.jpg', 'other');
  const r = await move(['b.txt', 'a.txt', 'archive/trip/'], 'dest/');
  assert.equal(r.status, 409);
  const body = await r.json();
  assert.equal(body.error, 'TargetExists');
  assert.deepEqual(body.conflicts.sort(), ['archive/trip/', 'b.txt']);
  assert.equal(await read('a.txt'), 'a.txt', 'a.txt did not move either');
  assert.equal(await read('dest/b.txt'), 'old b');

  const ok = await move(['b.txt', 'a.txt', 'archive/trip/'], 'dest/', { overwrite: true });
  assert.equal(ok.status, 200);
  assert.equal(await read('dest/b.txt'), 'b.txt');
  assert.deepEqual(await names('dest/trip/'), ['day1.jpg', 'inner/', 'other.jpg']);
});

test('a folder cannot move into itself or one of its own subfolders', async () => {
  for (const dest of ['dest/trip/', 'dest/trip/inner/']) {
    const r = await move(['dest/trip/'], dest);
    assert.equal(r.status, 400, dest);
    assert.equal((await r.json()).error, 'InvalidArgument');
  }
  assert.deepEqual(await names('dest/'), ['a.txt', 'b.txt', 'trip/']);
});

test('moving to where an item already is changes nothing', async () => {
  const r = await move(['dest/a.txt'], 'dest/');
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { moved: 0 });
  assert.equal(await read('dest/a.txt'), 'a.txt');
});

test('a missing item stops the whole move', async () => {
  const r = await move(['dest/a.txt', 'nope.txt'], 'archive/');
  assert.equal(r.status, 404);
  assert.equal(await read('dest/a.txt'), 'a.txt');
});

test('several files and folders are deleted in one go', async () => {
  const r = await remove(['dest/a.txt', 'dest/trip/']);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { deleted: 2 });
  assert.deepEqual(await names('dest/'), ['b.txt']);
  const stats = (await (await call('/api/buckets')).json()).buckets.find((b) => b.name === 'moves');
  assert.equal(stats.objects, 2); // dest/b.txt and archive/old.txt
});

test('batch requests need a list of keys', async () => {
  assert.equal((await move([], 'dest/')).status, 400);
  assert.equal((await remove('dest/b.txt')).status, 400);
});

test('two selected items with the same name cannot land in one folder', async () => {
  await put('x/same.txt');
  await put('y/same.txt');
  const r = await move(['x/same.txt', 'y/same.txt'], 'archive/');
  assert.equal(r.status, 400);
  assert.equal(await read('x/same.txt'), 'x/same.txt');
});

test('an item inside a selected folder travels with its folder', async () => {
  await put('x/inner/deep.txt');
  const r = await move(['x/', 'x/inner/deep.txt'], 'archive/');
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { moved: 1 });
  assert.equal(await read('archive/x/inner/deep.txt'), 'x/inner/deep.txt');
  const d = await remove(['archive/x/', 'archive/x/same.txt']);
  assert.deepEqual(await d.json(), { deleted: 1 });
  assert.equal(await read('archive/x/same.txt'), null);
});

test('files and folders move to another bucket, contents and sizes intact', async () => {
  await call('/api/buckets', { method: 'POST', body: { name: 'other' } });
  await put('cross/one.txt', 'one');
  await put('cross/sub/two.txt', 'two!');
  await put('loose.txt', 'loose');
  const r = await move(['cross/', 'loose.txt'], 'inbox/', { destBucket: 'other' });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { moved: 2 });
  const inOther = async (key) => {
    const res = await call(`/api/object?${q({ bucket: 'other', key })}`);
    return res.status === 200 ? res.text() : null;
  };
  assert.equal(await inOther('inbox/cross/sub/two.txt'), 'two!');
  assert.equal(await inOther('inbox/loose.txt'), 'loose');
  assert.equal(await read('cross/one.txt'), null);
  const stats = Object.fromEntries((await (await call('/api/buckets')).json()).buckets.map((b) => [b.name, b]));
  assert.equal(stats.other.objects, 3);
  assert.equal(stats.other.bytes, 3 + 4 + 5);
});

test('moving to another bucket checks names there, and the bucket must exist', async () => {
  await put('loose.txt', 'new loose');
  const clash = await move(['loose.txt'], 'inbox/', { destBucket: 'other' });
  assert.equal(clash.status, 409);
  assert.deepEqual((await clash.json()).conflicts, ['loose.txt']);
  const missing = await move(['loose.txt'], '', { destBucket: 'nope-bucket' });
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).error, 'NoSuchBucket');
  // A folder may go to a same-named path in another bucket: that is not "into itself".
  await put('same/a.txt', 'a');
  const ok = await move(['same/'], 'same/', { destBucket: 'other' });
  assert.equal(ok.status, 200);
  const res = await call(`/api/object?${q({ bucket: 'other', key: 'same/same/a.txt' })}`);
  assert.equal(await res.text(), 'a');
});
