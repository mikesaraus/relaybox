import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { S3Client, CreateBucketCommand, PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { startServer, TEST_CREDS } from './support/harness.js';

const APP = 'https://myapp.example';
let srv;
let s3;
before(async () => {
  srv = await startServer({ corsOrigins: [APP] });
  s3 = new S3Client({ endpoint: srv.url, region: 'us-east-1', forcePathStyle: true, credentials: TEST_CREDS });
  await s3.send(new CreateBucketCommand({ Bucket: 'myapp' }));
});
after(async () => srv.close());

const preflight = (url, origin, method = 'PUT', headers = 'content-type,x-amz-date') => fetch(url, {
  method: 'OPTIONS',
  headers: { origin, 'access-control-request-method': method, 'access-control-request-headers': headers },
});

test('a browser on an allowed website may upload with a presigned link', async () => {
  const url = await getSignedUrl(s3, new PutObjectCommand({ Bucket: 'myapp', Key: 'photo.jpg', ContentType: 'image/jpeg' }), { expiresIn: 600 });
  const pre = await preflight(url, APP);
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), APP);
  assert.match(pre.headers.get('access-control-allow-methods'), /PUT/);
  assert.equal(pre.headers.get('access-control-allow-headers'), 'content-type,x-amz-date');
  assert.ok(Number(pre.headers.get('access-control-max-age')) > 0);
  assert.match(pre.headers.get('vary'), /Origin/);

  const put = await fetch(url, { method: 'PUT', body: 'jpeg-bytes', headers: { origin: APP, 'content-type': 'image/jpeg' } });
  assert.equal(put.status, 200);
  assert.equal(put.headers.get('access-control-allow-origin'), APP);
  assert.match(put.headers.get('access-control-expose-headers'), /ETag/);
});

test('a browser on an allowed website may read with a presigned link, including partial reads', async () => {
  const url = await getSignedUrl(s3, new GetObjectCommand({ Bucket: 'myapp', Key: 'photo.jpg' }), { expiresIn: 600 });
  const get = await fetch(url, { headers: { origin: APP, range: 'bytes=0-3' } });
  assert.equal(get.status, 206);
  assert.equal(await get.text(), 'jpeg');
  assert.equal(get.headers.get('access-control-allow-origin'), APP);
  assert.match(get.headers.get('access-control-expose-headers'), /Content-Range/);
});

test('errors carry CORS headers too, so the app can read why a request failed', async () => {
  const r = await fetch(`${srv.url}/myapp/photo.jpg?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIDTEST%2F20200101%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20200101T000000Z&X-Amz-Expires=60&X-Amz-SignedHeaders=host&X-Amz-Signature=00`, { headers: { origin: APP } });
  assert.equal(r.status, 403);
  assert.equal(r.headers.get('access-control-allow-origin'), APP);
});

test('other websites get no CORS permission', async () => {
  const pre = await preflight(`${srv.url}/myapp/photo.jpg`, 'https://evil.example');
  assert.equal(pre.status, 403);
  assert.equal(pre.headers.get('access-control-allow-origin'), null);
  const url = await getSignedUrl(s3, new GetObjectCommand({ Bucket: 'myapp', Key: 'photo.jpg' }), { expiresIn: 600 });
  const get = await fetch(url, { headers: { origin: 'https://evil.example' } });
  assert.equal(get.headers.get('access-control-allow-origin'), null);
});

test('the web interface API is never opened to other websites', async () => {
  const pre = await preflight(`${srv.url}/api/login`, APP, 'POST', 'content-type');
  assert.equal(pre.headers.get('access-control-allow-origin'), null);
  const r = await fetch(`${srv.url}/api/session`, { headers: { origin: APP } });
  assert.equal(r.headers.get('access-control-allow-origin'), null);
});

test('with CORS off, preflights are refused', async () => {
  const off = await startServer();
  try {
    const pre = await preflight(`${off.url}/myapp/photo.jpg`, APP);
    assert.equal(pre.status, 403);
    assert.equal(pre.headers.get('access-control-allow-origin'), null);
  } finally { await off.close(); }
});

test('"*" allows any website', async () => {
  const any = await startServer({ corsOrigins: ['*'] });
  try {
    const pre = await preflight(`${any.url}/myapp/photo.jpg`, 'https://anything.example', 'GET', '');
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get('access-control-allow-origin'), '*');
  } finally { await any.close(); }
});
