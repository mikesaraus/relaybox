// End-to-end checks of the protections added after the security review: each one is an attack sent over HTTP.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { S3Client, CreateBucketCommand, PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { startServer, TEST_CREDS, TEST_PASSWORD, body } from './support/harness.js';
import { captionText, readCaption } from '../src/storage.js';
import { createDecryptStream, createEncryptStream } from '../src/crypto.js';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';

let srv;
before(async () => { srv = await startServer(); });
after(async () => srv.close());

const login = (password, headers = {}) => fetch(`${srv.url}/api/login`, {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ password }),
});
const signIn = async () => (await login(TEST_PASSWORD)).headers.get('set-cookie').split(';')[0];

/** A raw request, so the Host header and timing can be anything. */
function raw({ method = 'GET', path = '/', headers = {}, body: data, keepOpen = false }) {
  return new Promise((resolve, reject) => {
    const port = new URL(srv.url).port;
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { text += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    if (data !== undefined) req.write(data);
    if (!keepOpen) req.end();
  });
}

test('the web page refuses host names that are not its own (DNS rebinding)', async () => {
  const port = new URL(srv.url).port;
  const r = await raw({ method: 'POST', path: '/api/login', headers: { host: `attacker.example:${port}`, origin: `http://attacker.example:${port}`, 'content-type': 'application/json' }, body: JSON.stringify({ password: TEST_PASSWORD }) });
  assert.equal(r.status, 421);
  assert.match(r.text, /ALLOWED_HOSTS/);
  assert.equal(r.headers['set-cookie'], undefined, 'no session for the attacker\'s page');
  const page = await raw({ headers: { host: `attacker.example:${port}` } });
  assert.equal(page.status, 421);
  assert.equal((await raw({ headers: { host: `localhost:${port}` } })).status, 200);
});

test('a login body sent a byte at a time is cut off instead of holding the connection open', { timeout: 20_000 }, async () => {
  const t0 = Date.now();
  const r = await raw({ method: 'POST', path: '/api/login', headers: { 'content-type': 'application/json', 'content-length': '200' }, body: '{"pass', keepOpen: true });
  assert.equal(r.status, 408);
  assert.ok(Date.now() - t0 < 15_000);
});

test('PDFs open inline only inside the preview frame, never as a page of their own', async () => {
  const cookie = await signIn();
  const h = { cookie, origin: srv.url, 'content-type': 'application/json' };
  await fetch(`${srv.url}/api/buckets`, { method: 'POST', headers: h, body: JSON.stringify({ name: 'docs' }) });
  await fetch(`${srv.url}/api/object?bucket=docs&key=a.pdf`, { method: 'PUT', headers: { cookie, origin: srv.url, 'content-type': 'application/pdf' }, body: '%PDF-1.4' });
  const get = (dest) => fetch(`${srv.url}/api/object?bucket=docs&key=a.pdf&inline=1`, { headers: { cookie, ...(dest ? { 'sec-fetch-dest': dest } : {}) } });
  const framed = await get('iframe');
  assert.match(framed.headers.get('content-disposition'), /^inline/);
  assert.match(framed.headers.get('content-security-policy'), /frame-ancestors 'self'/);
  assert.equal(framed.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.match((await get('document')).headers.get('content-disposition'), /^attachment/, 'opened in a tab: downloaded');
  const other = await fetch(`${srv.url}/api/object?bucket=docs&key=a.pdf`, { headers: { cookie } });
  assert.equal(other.headers.get('cross-origin-resource-policy'), 'same-origin');
});

test('presigned links can all be cancelled from the web page; new ones still work', async () => {
  const s3 = new S3Client({ endpoint: srv.url, region: 'us-east-1', forcePathStyle: true, credentials: TEST_CREDS });
  try {
    await s3.send(new CreateBucketCommand({ Bucket: 'shared' }));
    await s3.send(new PutObjectCommand({ Bucket: 'shared', Key: 'f.txt', Body: 'hi' }));
    const old = await getSignedUrl(s3, new GetObjectCommand({ Bucket: 'shared', Key: 'f.txt' }), { expiresIn: 3600, signingDate: new Date(Date.now() - 5000) });
    assert.equal((await fetch(old)).status, 200);

    const cookie = await signIn();
    const r = await fetch(`${srv.url}/api/links/cancel`, { method: 'POST', headers: { cookie, origin: srv.url } });
    assert.equal(r.status, 200);
    const refused = await fetch(old);
    assert.equal(refused.status, 403);
    assert.match(await refused.text(), /cancelled/);

    const fresh = await getSignedUrl(s3, new GetObjectCommand({ Bucket: 'shared', Key: 'f.txt' }), { expiresIn: 60, signingDate: new Date(Date.now() + 2000) });
    assert.equal((await fetch(fresh)).status, 200, 'links made afterwards work');
    await s3.send(new GetObjectCommand({ Bucket: 'shared', Key: 'f.txt' })); // header-signed requests are unaffected
    const info = await (await fetch(`${srv.url}/api/info`, { headers: { cookie } })).json();
    assert.ok(info.linksCancelledBefore);
  } finally {
    s3.destroy();
  }
});

test('"sign out everywhere" ends every session', async () => {
  const a = await signIn();
  const b = await signIn();
  const r = await fetch(`${srv.url}/api/logout?everywhere=1`, { method: 'POST', headers: { cookie: a, origin: srv.url } });
  assert.equal(r.status, 204);
  for (const c of [a, b]) assert.equal((await fetch(`${srv.url}/api/session`, { headers: { cookie: c } })).status, 401);
  // Without a session, "everywhere" does nothing.
  const c = await signIn();
  await fetch(`${srv.url}/api/logout?everywhere=1`, { method: 'POST', headers: { origin: srv.url } });
  assert.equal((await fetch(`${srv.url}/api/session`, { headers: { cookie: c } })).status, 200);
});

test('Telegram captions do not reveal bucket or file names', async () => {
  await srv.storage.createBucket('private');
  await srv.storage.putObject('private', 'Medical/results 2026.pdf', body(Buffer.from('x')));
  const captions = [...srv.backend.messages.values()].map((m) => m.caption);
  const last = captions.at(-1);
  assert.doesNotMatch(last, /Medical|results|private/);
  const outer = JSON.parse(last);
  assert.deepEqual(Object.keys(outer).sort(), ['c', 'salt', 'v']);
  const details = readCaption(srv.masterKey, last);
  assert.equal(details.b, 'private');
  assert.equal(details.k, 'Medical/results 2026.pdf');
  assert.throws(() => readCaption(randomBytes(32), last), 'another key cannot read it');
});

test('captions of very long keys stay within Telegram\'s 1024 characters', () => {
  const key = randomBytes(32);
  for (const k of ['a'.repeat(1024), 'é'.repeat(500), '😀'.repeat(250)]) {
    const text = captionText(key, randomBytes(16), { b: 'bucket', k, u: 'u', p: 1, i: 0, s: 5 });
    assert.ok(text.length <= 1024, `${k[0]}: ${text.length}`);
    assert.ok(readCaption(key, text).k.endsWith('…'));
  }
});

test('the decrypt stream reverses the encrypt stream, and refuses changed or cut data', async () => {
  const key = randomBytes(32);
  for (const size of [0, 1, 65536, 65537, 200_000]) {
    const plain = randomBytes(size);
    const sealed = await buffer(Readable.from([plain]).pipe(createEncryptStream(key)));
    const back = await buffer(Readable.from([sealed]).pipe(createDecryptStream(key)));
    assert.ok(back.equals(plain), `size ${size}`);
  }
  const sealed = await buffer(Readable.from([randomBytes(70_000)]).pipe(createEncryptStream(key)));
  await assert.rejects(buffer(Readable.from([sealed.subarray(0, 65536 + 16)]).pipe(createDecryptStream(key))), /cannot be decrypted/, 'cut after a block');
  const flipped = Buffer.from(sealed);
  flipped[100] ^= 1;
  await assert.rejects(buffer(Readable.from([flipped]).pipe(createDecryptStream(key))), /cannot be decrypted/);
});

// Last: it locks out the test address.
test('parallel password guessing is throttled, and even the right password waits', async () => {
  const statuses = await Promise.all(Array.from({ length: 40 }, (_, i) => login(`guess-${i}`).then((r) => r.status)));
  assert.ok(statuses.filter((s) => s === 429).length >= 30, `most guesses refused: ${statuses.join(',')}`);
  const right = await login(TEST_PASSWORD);
  assert.equal(right.status, 429);
  assert.ok(Number(right.headers.get('retry-after')) > 0);
  assert.match((await right.json()).message, /Try again/);
});

test('a short web password locks the web page but not the server', async () => {
  const weak = await startServer({ webPassword: 'short' });
  try {
    const r = await fetch(`${weak.url}/api/login`, { method: 'POST', body: JSON.stringify({ password: 'short' }) });
    assert.equal(r.status, 403);
    assert.match((await r.json()).message, /shorter than 12/);
  } finally {
    await weak.close();
  }
});
