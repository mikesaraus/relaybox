import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, TEST_PASSWORD } from './support/harness.js';

let srv;
let cookie;
before(async () => { srv = await startServer({ chunkSize: 64 * 1024 }); });
after(async () => srv.close());

const api = (path, { method = 'GET', body, headers = {}, auth = true } = {}) => fetch(srv.url + path, {
  method,
  body: body === undefined ? undefined : typeof body === 'string' || body instanceof Uint8Array ? body : JSON.stringify(body),
  headers: {
    ...(auth && cookie ? { cookie } : {}),
    ...(body !== undefined && !(body instanceof Uint8Array) && typeof body !== 'string' ? { 'content-type': 'application/json' } : {}),
    ...headers,
  },
});
const q = (o) => new URLSearchParams(o).toString();

test('the API requires a login', async () => {
  const r = await api('/api/buckets', { auth: false });
  assert.equal(r.status, 401);
  assert.equal((await r.json()).error, 'Unauthorized');
});

test('a wrong password is refused, the right one sets a session cookie', async () => {
  const bad = await api('/api/login', { method: 'POST', body: { password: 'nope' }, auth: false });
  assert.equal(bad.status, 401);
  const ok = await api('/api/login', { method: 'POST', body: { password: TEST_PASSWORD }, auth: false });
  assert.equal(ok.status, 204);
  const setCookie = ok.headers.get('set-cookie');
  assert.match(setCookie, /rb_session=/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  cookie = setCookie.split(';')[0];
  const me = await api('/api/session');
  assert.equal(me.status, 200);
});

test('a forged cookie is refused', async () => {
  const r = await api('/api/buckets', { auth: false, headers: { cookie: 'rb_session=9999999999999.deadbeef' } });
  assert.equal(r.status, 401);
});

test('buckets, folders, upload, list and ranged download', async () => {
  assert.equal((await api('/api/buckets', { method: 'POST', body: { name: 'photos' } })).status, 201);
  const bad = await api('/api/buckets', { method: 'POST', body: { name: 'No Good' } });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error, 'InvalidBucketName');

  const buckets = await (await api('/api/buckets')).json();
  assert.deepEqual(buckets.buckets.map((b) => b.name), ['photos']);

  assert.equal((await api('/api/folder', { method: 'POST', body: { bucket: 'photos', path: 'trip' } })).status, 201);
  const up = await api(`/api/object?${q({ bucket: 'photos', key: 'trip/a.txt' })}`, {
    method: 'PUT', body: 'hello', headers: { 'content-type': 'text/plain' },
  });
  assert.equal(up.status, 201);

  const root = await (await api(`/api/list?${q({ bucket: 'photos', prefix: '' })}`)).json();
  assert.deepEqual(root.folders.map(({ name, prefix, files, size }) => ({ name, prefix, files, size })), [{ name: 'trip', prefix: 'trip/', files: 1, size: 5 }]);
  assert.deepEqual(root.files, []);

  const list = await (await api(`/api/list?${q({ bucket: 'photos', prefix: 'trip/' })}`)).json();
  assert.equal(list.files.length, 1);
  assert.equal(list.files[0].name, 'a.txt');
  assert.equal(list.files[0].size, 5);
  assert.equal(list.files[0].contentType, 'text/plain');

  const stats = await (await api('/api/buckets')).json();
  assert.equal(stats.buckets[0].objects, 2);
  assert.equal(stats.buckets[0].bytes, 5);

  const part = await api(`/api/object?${q({ bucket: 'photos', key: 'trip/a.txt' })}`, { headers: { range: 'bytes=1-3' } });
  assert.equal(part.status, 206);
  assert.equal(await part.text(), 'ell');
  assert.equal(part.headers.get('content-range'), 'bytes 1-3/5');

  const dl = await api(`/api/object?${q({ bucket: 'photos', key: 'trip/a.txt' })}`);
  assert.match(dl.headers.get('content-disposition'), /^attachment; filename\*=UTF-8''a\.txt/);
  assert.match(dl.headers.get('content-security-policy'), /sandbox/);
  await dl.arrayBuffer();
  const inline = await api(`/api/object?${q({ bucket: 'photos', key: 'trip/a.txt', inline: '1' })}`);
  assert.match(inline.headers.get('content-disposition'), /^inline/);
  await inline.arrayBuffer();
});

test('html files are never served as html', async () => {
  await api(`/api/object?${q({ bucket: 'photos', key: 'evil.html' })}`, {
    method: 'PUT', body: '<script>alert(1)</script>', headers: { 'content-type': 'text/html' },
  });
  const r = await api(`/api/object?${q({ bucket: 'photos', key: 'evil.html', inline: '1' })}`);
  assert.equal(r.headers.get('content-type'), 'text/plain; charset=utf-8');
  await r.arrayBuffer();
});

test('rename and delete a folder', async () => {
  const r = await api('/api/rename', { method: 'POST', body: { bucket: 'photos', from: 'trip/', to: 'travel/' } });
  assert.equal(r.status, 204);
  const list = await (await api(`/api/list?${q({ bucket: 'photos', prefix: 'travel/' })}`)).json();
  assert.deepEqual(list.files.map((f) => f.name), ['a.txt']);
  const d = await api(`/api/object?${q({ bucket: 'photos', key: 'travel/' })}`, { method: 'DELETE' });
  assert.equal(d.status, 204);
  await api(`/api/object?${q({ bucket: 'photos', key: 'evil.html' })}`, { method: 'DELETE' });
  assert.equal(srv.backend.messages.size, 0);
});

test('renaming onto an existing name needs explicit overwrite', async () => {
  for (const [k, v] of [['a.txt', 'AAAA'], ['b.txt', 'BBBB'], ['trip/x.txt', 'x'], ['travel/x.txt', 'y']]) {
    await api(`/api/object?${q({ bucket: 'photos', key: k })}`, { method: 'PUT', body: v });
  }
  const r = await api('/api/rename', { method: 'POST', body: { bucket: 'photos', from: 'a.txt', to: 'b.txt' } });
  assert.equal(r.status, 409);
  assert.equal((await r.json()).error, 'TargetExists');
  assert.equal(await (await api(`/api/object?${q({ bucket: 'photos', key: 'b.txt' })}`)).text(), 'BBBB');
  const f = await api('/api/rename', { method: 'POST', body: { bucket: 'photos', from: 'trip/', to: 'travel/' } });
  assert.equal(f.status, 409);
  const ok = await api('/api/rename', { method: 'POST', body: { bucket: 'photos', from: 'a.txt', to: 'b.txt', overwrite: true } });
  assert.equal(ok.status, 204);
  assert.equal(await (await api(`/api/object?${q({ bucket: 'photos', key: 'b.txt' })}`)).text(), 'AAAA');
  for (const k of ['b.txt', 'trip/', 'travel/']) await api(`/api/object?${q({ bucket: 'photos', key: k })}`, { method: 'DELETE' });
});

test('oversized JSON bodies are refused before being read', async () => {
  const r = await api('/api/login', { method: 'POST', auth: false, body: 'x'.repeat(2 * 1024 * 1024), headers: { 'content-type': 'application/json' } });
  assert.equal(r.status, 413);
  const chunked = await fetch(srv.url + '/api/login', {
    method: 'POST', duplex: 'half', headers: { 'content-type': 'application/json' },
    body: new ReadableStream({ start(c) { for (let i = 0; i < 40; i++) c.enqueue(new Uint8Array(64 * 1024)); c.close(); } }),
  });
  assert.equal(chunked.status, 413);
});

test('cross-site writes are refused', async () => {
  const r = await api('/api/buckets', { method: 'POST', body: { name: 'csrf-bucket' }, headers: { origin: 'https://evil.example' } });
  assert.equal(r.status, 403);
});

test('missing things are JSON errors', async () => {
  const r = await api(`/api/object?${q({ bucket: 'photos', key: 'nope' })}`);
  assert.equal(r.status, 404);
  assert.equal((await r.json()).error, 'NoSuchKey');
});

test('the app shell is served without login', async () => {
  const r = await fetch(srv.url + '/');
  assert.equal(r.status, 200);
  assert.match(await r.text(), /<title>Relay Box<\/title>/);
  const js = await fetch(srv.url + '/app.js');
  assert.equal(js.status, 200);
  assert.match(js.headers.get('content-type'), /javascript/);
  const traversal = await fetch(srv.url + '/..%2Fpackage.json');
  assert.equal(traversal.status, 404);
});

test('the saved theme is applied by a blocking script in <head>, before the page draws', async () => {
  const html = await (await fetch(srv.url + '/')).text();
  const head = html.slice(0, html.indexOf('</head>'));
  assert.match(head, /<script src="\/theme\.js"><\/script>/, 'plain (blocking) script, not a module');
  const js = await fetch(srv.url + '/theme.js');
  assert.equal(js.status, 200);
  assert.match(js.headers.get('content-type'), /javascript/);
  assert.match(await js.text(), /localStorage/);
  const picker = /<div[^>]*id="theme-picker"[^>]*role="radiogroup"[^>]*>([\s\S]*?)<\/div>/.exec(html);
  assert.ok(picker, 'theme picker is a radio group');
  assert.deepEqual([...picker[1].matchAll(/data-theme-value="(\w+)"/g)].map((m) => m[1]), ['system', 'light', 'dark']);
});

test('logout ends the session on the server, so a copied cookie stops working', async () => {
  const r = await api('/api/logout', { method: 'POST' });
  assert.equal(r.status, 204);
  assert.match(r.headers.get('set-cookie'), /Max-Age=0/);
  assert.equal((await api('/api/buckets')).status, 401, 'the old cookie is refused');
  const ok = await api('/api/login', { method: 'POST', body: { password: TEST_PASSWORD }, auth: false });
  cookie = ok.headers.get('set-cookie').split(';')[0];
});

test('the S3 panel offers a region picker that defaults to us-east-1', async () => {
  const html = await (await fetch(srv.url + '/')).text();
  const select = /<select id="s3-region"[^>]*>([\s\S]*?)<\/select>/.exec(html);
  assert.ok(select, 'region is a <select>');
  const values = [...select[1].matchAll(/<option value="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(values.length >= 20, `offers the common AWS regions (got ${values.length})`);
  assert.equal(new Set(values).size, values.length, 'no duplicate regions');
  for (const r of ['us-east-1', 'us-west-2', 'eu-west-1', 'eu-central-1', 'ap-southeast-1', 'ap-northeast-1']) assert.ok(values.includes(r), r);
  assert.match(select[1], /<option value="us-east-1" selected>/);
});

test('renaming a folder onto an existing folder asks first, even when no file names collide', async () => {
  const put = (key) => api(`/api/object?${q({ bucket: 'photos', key })}`, { method: 'PUT', body: 'x' });
  assert.equal((await put('merge-a/one.txt')).status, 201);
  assert.equal((await put('merge-b/two.txt')).status, 201);
  const r = await api('/api/rename', { method: 'POST', body: { bucket: 'photos', from: 'merge-a/', to: 'merge-b/' } });
  assert.equal(r.status, 409);
  assert.equal((await r.json()).error, 'TargetExists');
  const ok = await api('/api/rename', { method: 'POST', body: { bucket: 'photos', from: 'merge-a/', to: 'merge-b/', overwrite: true } });
  assert.equal(ok.status, 204);
  const list = await (await api(`/api/list?${q({ bucket: 'photos', prefix: 'merge-b/' })}`)).json();
  assert.deepEqual(list.files.map((f) => f.name).sort(), ['one.txt', 'two.txt']);
});
