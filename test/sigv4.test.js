import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifySigV4, isS3Request } from '../src/s3/sigv4.js';
import { signedRequest, presignedRequest, CREDS } from './support/signer.js';

const KEYS = { accessKey: CREDS.accessKeyId, secretKey: CREDS.secretAccessKey };
const code = (c) => (err) => { assert.equal(err.code, c); return true; };

test('GET with a query that needs encoding verifies', async () => {
  const req = await signedRequest({ path: '/bkt', query: { 'list-type': '2', prefix: 'a b/ü+c', delimiter: '/' } });
  assert.equal(isS3Request(req), true);
  const r = verifySigV4(req, KEYS);
  assert.equal(r.payloadHash, 'UNSIGNED-PAYLOAD');
});

test('valueless subresource query verifies', async () => {
  const req = await signedRequest({ method: 'POST', path: '/bkt/k', query: { uploads: '' } });
  verifySigV4(req, KEYS);
});

test('PUT on an encoded key path verifies', async () => {
  const req = await signedRequest({
    method: 'PUT', path: '/bkt/dir%20one/a%2Bb%23%C3%BC', headers: { 'content-type': 'text/plain', 'x-amz-meta-mtime': '  12   3 ' },
    payloadHash: 'STREAMING-UNSIGNED-PAYLOAD-TRAILER',
  });
  assert.equal(verifySigV4(req, KEYS).payloadHash, 'STREAMING-UNSIGNED-PAYLOAD-TRAILER');
});

test('a tampered header fails', async () => {
  const req = await signedRequest({ method: 'PUT', path: '/bkt/k', headers: { 'content-type': 'text/plain' } });
  req.headers['content-type'] = 'text/html';
  assert.throws(() => verifySigV4(req, KEYS), code('SignatureDoesNotMatch'));
});

test('a tampered path fails', async () => {
  const req = await signedRequest({ path: '/bkt/a' });
  req.url = '/bkt/b';
  assert.throws(() => verifySigV4(req, KEYS), code('SignatureDoesNotMatch'));
});

test('a wrong secret fails', async () => {
  const req = await signedRequest({ path: '/', creds: { accessKeyId: CREDS.accessKeyId, secretAccessKey: 'wrong' } });
  assert.throws(() => verifySigV4(req, KEYS), code('SignatureDoesNotMatch'));
});

test('an unknown access key is denied', async () => {
  const req = await signedRequest({ path: '/', creds: { accessKeyId: 'OTHER', secretAccessKey: CREDS.secretAccessKey } });
  assert.throws(() => verifySigV4(req, KEYS), code('AccessDenied'));
});

test('a request 20 minutes old is rejected', async () => {
  const req = await signedRequest({ path: '/', signingDate: new Date(Date.now() - 20 * 60 * 1000) });
  assert.throws(() => verifySigV4(req, KEYS), code('RequestTimeTooSkewed'));
});

test('presigned URLs verify until they expire', async () => {
  const signingDate = new Date();
  const req = await presignedRequest({ path: '/bkt/a%20b.txt', expiresIn: 60, signingDate });
  assert.equal(isS3Request(req), true);
  assert.equal(verifySigV4(req, { ...KEYS, now: new Date(signingDate.getTime() + 1000) }).payloadHash, 'UNSIGNED-PAYLOAD');
  assert.throws(() => verifySigV4(req, { ...KEYS, now: new Date(signingDate.getTime() + 120000) }), code('AccessDenied'));
});

test('requests without SigV4 auth are not S3 requests', () => {
  assert.equal(isS3Request({ url: '/api/buckets', headers: {} }), false);
  assert.equal(isS3Request({ url: '/', headers: { authorization: 'Basic abc' } }), false);
});
