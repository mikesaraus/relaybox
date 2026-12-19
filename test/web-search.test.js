import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, TEST_PASSWORD } from './support/harness.js';

let srv;
let cookie;
const q = (o) => new URLSearchParams(o).toString();
const call = (path, init = {}) => fetch(srv.url + path, { ...init, headers: { cookie, ...(init.headers || {}) } });
const put = (key, body = 'x') => call(`/api/object?${q({ bucket: 'docs', key })}`, { method: 'PUT', body });
const search = async (params) => {
  const r = await call(`/api/search?${q({ bucket: 'docs', ...params })}`);
  return { status: r.status, body: await r.json() };
};

before(async () => {
  srv = await startServer({ chunkSize: 64 * 1024 });
  const login = await fetch(srv.url + '/api/login', {
    method: 'POST', body: JSON.stringify({ password: TEST_PASSWORD }), headers: { 'content-type': 'application/json' },
  });
  cookie = login.headers.get('set-cookie').split(';')[0];
  await call('/api/buckets', { method: 'POST', body: JSON.stringify({ name: 'docs' }), headers: { 'content-type': 'application/json' } });
  for (const key of [
    'Invoice-2024.pdf',
    'tax/2024/invoice-march.pdf',
    'tax/2024/receipt.png',
    'tax/2023/INVOICE-old.pdf',
    'photos/invoices/scan.jpg',
    'photos/beach.jpg',
  ]) assert.equal((await put(key)).status, 201);
  await call('/api/folder', { method: 'POST', body: JSON.stringify({ bucket: 'docs', path: 'empty-invoices' }), headers: { 'content-type': 'application/json' } });
});
after(async () => srv.close());

test('search finds files in every subfolder, matching names without regard to case', async () => {
  const { status, body } = await search({ prefix: '', q: 'invoice' });
  assert.equal(status, 200);
  assert.deepEqual(body.files.map((f) => f.key).sort(), ['Invoice-2024.pdf', 'tax/2023/INVOICE-old.pdf', 'tax/2024/invoice-march.pdf']);
  const march = body.files.find((f) => f.key === 'tax/2024/invoice-march.pdf');
  assert.equal(march.name, 'invoice-march.pdf');
  assert.equal(march.dir, 'tax/2024/');
  assert.equal(march.size, 1);
  assert.ok(march.lastModified);
  assert.equal(body.truncated, false);
});

test('search matches folder names too, each folder once, and not the files inside them', async () => {
  const { body } = await search({ prefix: '', q: 'invoice' });
  assert.deepEqual(body.folders.map((f) => f.prefix).sort(), ['empty-invoices/', 'photos/invoices/']);
  const scans = body.folders.find((f) => f.prefix === 'photos/invoices/');
  assert.equal(scans.name, 'invoices');
  assert.equal(scans.dir, 'photos/');
  assert.ok(!body.files.some((f) => f.key === 'photos/invoices/scan.jpg'), 'scan.jpg does not match by its own name');
});

test('search stays inside the current folder and reports locations relative to it', async () => {
  const { body } = await search({ prefix: 'tax/', q: 'invoice' });
  assert.deepEqual(body.files.map((f) => [f.key, f.dir]).sort(), [['tax/2023/INVOICE-old.pdf', '2023/'], ['tax/2024/invoice-march.pdf', '2024/']]);
  assert.deepEqual(body.folders, []);
  const years = await search({ prefix: 'tax/', q: '202' });
  assert.deepEqual(years.body.folders.map((f) => [f.prefix, f.dir]).sort(), [['tax/2023/', ''], ['tax/2024/', '']]);
});

test('search caps the number of results and says so', async () => {
  const { body } = await search({ prefix: '', q: '.', limit: '2' });
  assert.equal(body.files.length + body.folders.length, 2);
  assert.equal(body.truncated, true);
});

test('search needs a query and a real bucket', async () => {
  assert.equal((await search({ prefix: '', q: '' })).status, 400);
  const missing = await call(`/api/search?${q({ bucket: 'nope', q: 'a' })}`);
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).error, 'NoSuchBucket');
});

test('folder listings include each folder\'s total size, file count and latest change', async () => {
  const r = await call(`/api/list?${q({ bucket: 'docs', prefix: '' })}`);
  const { folders } = await r.json();
  const by = Object.fromEntries(folders.map((f) => [f.name, f]));
  assert.deepEqual(Object.keys(by).sort(), ['empty-invoices', 'photos', 'tax']);
  assert.equal(by.tax.size, 3);
  assert.equal(by.tax.files, 3);
  assert.ok(Date.parse(by.tax.lastModified) > 0);
  assert.equal(by.photos.files, 2);
  assert.equal(by['empty-invoices'].files, 0);
  assert.equal(by['empty-invoices'].size, 0);
  const sub = await (await call(`/api/list?${q({ bucket: 'docs', prefix: 'tax/' })}`)).json();
  assert.deepEqual(sub.folders.map((f) => [f.name, f.files, f.size]).sort(), [['2023', 1, 1], ['2024', 2, 2]]);
});
