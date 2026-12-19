import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  S3Client, CreateBucketCommand, ListBucketsCommand, PutObjectCommand, GetObjectCommand, HeadObjectCommand,
  ListObjectsV2Command, ListObjectsCommand, CopyObjectCommand, CreateMultipartUploadCommand, UploadPartCommand,
  CompleteMultipartUploadCommand, AbortMultipartUploadCommand, DeleteObjectsCommand, DeleteObjectCommand,
  HeadBucketCommand, DeleteBucketCommand, GetBucketLocationCommand, ListPartsCommand, ListMultipartUploadsCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { startServer, TEST_CREDS } from './support/harness.js';

const KB = 1024;
const MB = 1024 * KB;
let srv;
let s3;

before(async () => {
  srv = await startServer({ chunkSize: 1 * MB });
  s3 = new S3Client({ endpoint: srv.url, region: 'us-east-1', forcePathStyle: true, credentials: TEST_CREDS });
  await s3.send(new CreateBucketCommand({ Bucket: 'bkt' }));
});
after(async () => {
  s3.destroy();
  await srv.close();
});

const bytes = async (out) => Buffer.from(await out.Body.transformToByteArray());
const errName = (name) => (err) => { assert.equal(err.name, name, err.message); return true; };

test('bucket listing, head and location', async () => {
  const r = await s3.send(new ListBucketsCommand({}));
  assert.ok(r.Buckets.some((b) => b.Name === 'bkt'));
  await s3.send(new HeadBucketCommand({ Bucket: 'bkt' }));
  const loc = await s3.send(new GetBucketLocationCommand({ Bucket: 'bkt' }));
  assert.ok(loc.LocationConstraint === undefined || loc.LocationConstraint === '' || loc.LocationConstraint === null);
  await assert.rejects(s3.send(new HeadBucketCommand({ Bucket: 'missing-bucket' })));
});

test('put and get a key with awkward characters', async () => {
  const key = 'dir one/sub/a b+c%25#ü.txt';
  const data = randomBytes(300 * KB);
  await s3.send(new PutObjectCommand({ Bucket: 'bkt', Key: key, Body: data, ContentType: 'text/plain', Metadata: { mtime: '123' } }));
  const got = await s3.send(new GetObjectCommand({ Bucket: 'bkt', Key: key }));
  assert.ok((await bytes(got)).equals(data));
  assert.equal(got.ContentType, 'text/plain');
  const head = await s3.send(new HeadObjectCommand({ Bucket: 'bkt', Key: key }));
  assert.equal(head.ContentLength, 300 * KB);
  assert.deepEqual(head.Metadata, { mtime: '123' });
  assert.ok(head.ETag.startsWith('"'));
  assert.ok(head.LastModified instanceof Date);
});

test('streamed upload of unknown length (aws-chunked) is stored decoded', async () => {
  const { Readable } = await import('node:stream');
  const data = randomBytes(2 * MB + 5);
  const pieces = [];
  for (let i = 0; i < data.length; i += 100 * KB) pieces.push(data.subarray(i, i + 100 * KB));
  // A stream body makes the SDK send aws-chunked framing with a checksum trailer.
  await s3.send(new PutObjectCommand({ Bucket: 'bkt', Key: 'streamed.bin', Body: Readable.from(pieces), ContentLength: data.length }));
  const got = await s3.send(new GetObjectCommand({ Bucket: 'bkt', Key: 'streamed.bin' }));
  assert.ok((await bytes(got)).equals(data));
  assert.equal(srv.tmpFiles().length, 0);
});

test('ranges, suffix ranges and unsatisfiable ranges', async () => {
  const data = randomBytes(3 * MB);
  await s3.send(new PutObjectCommand({ Bucket: 'bkt', Key: 'range.bin', Body: data }));
  const mid = await s3.send(new GetObjectCommand({ Bucket: 'bkt', Key: 'range.bin', Range: `bytes=${MB - 5}-${MB + 5}` }));
  assert.ok((await bytes(mid)).equals(data.subarray(MB - 5, MB + 6)));
  assert.equal(mid.ContentRange, `bytes ${MB - 5}-${MB + 5}/${3 * MB}`);
  const tail = await s3.send(new GetObjectCommand({ Bucket: 'bkt', Key: 'range.bin', Range: 'bytes=-10' }));
  assert.ok((await bytes(tail)).equals(data.subarray(data.length - 10)));
  const open = await s3.send(new GetObjectCommand({ Bucket: 'bkt', Key: 'range.bin', Range: `bytes=${3 * MB - 3}-` }));
  assert.ok((await bytes(open)).equals(data.subarray(3 * MB - 3)));
  await assert.rejects(s3.send(new GetObjectCommand({ Bucket: 'bkt', Key: 'range.bin', Range: 'bytes=999999999-' })), errName('InvalidRange'));
});

test('missing keys are NoSuchKey', async () => {
  await assert.rejects(s3.send(new GetObjectCommand({ Bucket: 'bkt', Key: 'nope' })), errName('NoSuchKey'));
});

test('listing v2 with delimiter and pagination, and v1', async () => {
  await s3.send(new CreateBucketCommand({ Bucket: 'listing' }));
  for (const k of ['a/1', 'a/2', 'b/1', 'c', 'd']) await s3.send(new PutObjectCommand({ Bucket: 'listing', Key: k, Body: k }));
  const d = await s3.send(new ListObjectsV2Command({ Bucket: 'listing', Delimiter: '/' }));
  assert.deepEqual(d.CommonPrefixes.map((p) => p.Prefix), ['a/', 'b/']);
  assert.deepEqual(d.Contents.map((o) => o.Key), ['c', 'd']);
  assert.equal(d.KeyCount, 4);

  const keys = [];
  let token;
  do {
    const page = await s3.send(new ListObjectsV2Command({ Bucket: 'listing', MaxKeys: 2, ContinuationToken: token }));
    keys.push(...(page.Contents || []).map((o) => o.Key));
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  assert.deepEqual(keys, ['a/1', 'a/2', 'b/1', 'c', 'd']);

  const after = await s3.send(new ListObjectsV2Command({ Bucket: 'listing', StartAfter: 'b/1' }));
  assert.deepEqual(after.Contents.map((o) => o.Key), ['c', 'd']);

  const v1 = await s3.send(new ListObjectsCommand({ Bucket: 'listing', Prefix: 'a/', MaxKeys: 1 }));
  assert.deepEqual(v1.Contents.map((o) => o.Key), ['a/1']);
  assert.equal(v1.IsTruncated, true);
  const v1b = await s3.send(new ListObjectsCommand({ Bucket: 'listing', Prefix: 'a/', Marker: 'a/1' }));
  assert.deepEqual(v1b.Contents.map((o) => o.Key), ['a/2']);

  const sp = await s3.send(new ListObjectsV2Command({ Bucket: 'listing', Prefix: 'dir one/' }));
  assert.equal(sp.KeyCount, 0);
});

test('copy object', async () => {
  await s3.send(new PutObjectCommand({ Bucket: 'bkt', Key: 'src file.txt', Body: 'copy me', Metadata: { a: '1' } }));
  const r = await s3.send(new CopyObjectCommand({ Bucket: 'bkt', Key: 'dst/copy.txt', CopySource: 'bkt/src%20file.txt' }));
  assert.ok(r.CopyObjectResult.ETag);
  const got = await s3.send(new GetObjectCommand({ Bucket: 'bkt', Key: 'dst/copy.txt' }));
  assert.equal((await bytes(got)).toString(), 'copy me');
  assert.deepEqual(got.Metadata, { a: '1' });
  await s3.send(new CopyObjectCommand({
    Bucket: 'bkt', Key: 'dst/replaced.txt', CopySource: 'bkt/src%20file.txt', MetadataDirective: 'REPLACE', Metadata: { b: '2' },
  }));
  const h = await s3.send(new HeadObjectCommand({ Bucket: 'bkt', Key: 'dst/replaced.txt' }));
  assert.deepEqual(h.Metadata, { b: '2' });
});

test('multipart upload, list parts, complete and abort', async () => {
  const p1 = randomBytes(5 * MB);
  const p2 = randomBytes(KB);
  const { UploadId } = await s3.send(new CreateMultipartUploadCommand({ Bucket: 'bkt', Key: 'mp.bin', ContentType: 'video/mp4' }));
  const u = await s3.send(new ListMultipartUploadsCommand({ Bucket: 'bkt' }));
  assert.ok(u.Uploads.some((x) => x.UploadId === UploadId));
  const e1 = (await s3.send(new UploadPartCommand({ Bucket: 'bkt', Key: 'mp.bin', UploadId, PartNumber: 1, Body: p1 }))).ETag;
  const e2 = (await s3.send(new UploadPartCommand({ Bucket: 'bkt', Key: 'mp.bin', UploadId, PartNumber: 2, Body: p2 }))).ETag;
  const lp = await s3.send(new ListPartsCommand({ Bucket: 'bkt', Key: 'mp.bin', UploadId }));
  assert.deepEqual(lp.Parts.map((p) => p.PartNumber), [1, 2]);
  const done = await s3.send(new CompleteMultipartUploadCommand({
    Bucket: 'bkt', Key: 'mp.bin', UploadId, MultipartUpload: { Parts: [{ PartNumber: 1, ETag: e1 }, { PartNumber: 2, ETag: e2 }] },
  }));
  assert.match(done.ETag, /-2"$/);
  const got = await s3.send(new GetObjectCommand({ Bucket: 'bkt', Key: 'mp.bin' }));
  assert.ok((await bytes(got)).equals(Buffer.concat([p1, p2])));
  assert.equal(got.ContentType, 'video/mp4');

  const before = srv.backend.messages.size;
  const ab = await s3.send(new CreateMultipartUploadCommand({ Bucket: 'bkt', Key: 'aborted.bin' }));
  await s3.send(new UploadPartCommand({ Bucket: 'bkt', Key: 'aborted.bin', UploadId: ab.UploadId, PartNumber: 1, Body: randomBytes(KB) }));
  assert.equal(srv.backend.messages.size, before + 1);
  await s3.send(new AbortMultipartUploadCommand({ Bucket: 'bkt', Key: 'aborted.bin', UploadId: ab.UploadId }));
  assert.equal(srv.backend.messages.size, before);
});

test('delete objects in bulk and singly', async () => {
  await s3.send(new CreateBucketCommand({ Bucket: 'del' }));
  for (const k of ['x', 'y', 'z']) await s3.send(new PutObjectCommand({ Bucket: 'del', Key: k, Body: k }));
  const r = await s3.send(new DeleteObjectsCommand({ Bucket: 'del', Delete: { Objects: [{ Key: 'x' }, { Key: 'y' }] } }));
  assert.deepEqual(r.Deleted.map((d) => d.Key).sort(), ['x', 'y']);
  await s3.send(new DeleteObjectCommand({ Bucket: 'del', Key: 'z' }));
  await s3.send(new DeleteObjectCommand({ Bucket: 'del', Key: 'never-existed' }));
  const l = await s3.send(new ListObjectsV2Command({ Bucket: 'del' }));
  assert.equal(l.KeyCount, 0);
  await s3.send(new DeleteBucketCommand({ Bucket: 'del' }));
});

test('wrong secret is SignatureDoesNotMatch', async () => {
  const bad = new S3Client({
    endpoint: srv.url, region: 'us-east-1', forcePathStyle: true,
    credentials: { accessKeyId: TEST_CREDS.accessKeyId, secretAccessKey: 'wrong' },
  });
  await assert.rejects(bad.send(new ListBucketsCommand({})), errName('SignatureDoesNotMatch'));
  bad.destroy();
});

test('presigned GET works with plain fetch', async () => {
  await s3.send(new PutObjectCommand({ Bucket: 'bkt', Key: 'shared file.txt', Body: 'presigned!' }));
  const url = await getSignedUrl(s3, new GetObjectCommand({ Bucket: 'bkt', Key: 'shared file.txt' }), { expiresIn: 60 });
  const r = await fetch(url);
  assert.equal(r.status, 200);
  assert.equal(await r.text(), 'presigned!');
  // Stored content must never run as a page on the web UI's origin.
  assert.match(r.headers.get('content-security-policy') || '', /sandbox/);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
});

test('unsupported subresources are 501, unsigned writes are refused', async () => {
  const port = new URL(srv.url).port;
  const { SignatureV4 } = await import('@smithy/signature-v4');
  const { createHash, createHmac } = await import('node:crypto');
  class Sha256 { constructor(s) { this.h = s ? createHmac('sha256', s) : createHash('sha256'); } update(d) { this.h.update(d); } async digest() { return this.h.digest(); } }
  const signer = new SignatureV4({ credentials: TEST_CREDS, region: 'us-east-1', service: 's3', sha256: Sha256, uriEscapePath: false });
  const req = await signer.sign({
    method: 'GET', protocol: 'http:', hostname: '127.0.0.1', port: Number(port), path: '/bkt', query: { acl: '' },
    headers: { host: `127.0.0.1:${port}`, 'x-amz-content-sha256': 'UNSIGNED-PAYLOAD' },
  });
  const r2 = await fetch(`${srv.url}/bkt?acl`, { headers: req.headers });
  assert.equal(r2.status, 501);
  assert.match(await r2.text(), /<Code>NotImplemented<\/Code>/);

  const r3 = await fetch(`${srv.url}/bkt/x`, { method: 'PUT', body: 'x' });
  assert.ok(r3.status >= 400);
  await assert.rejects(s3.send(new HeadObjectCommand({ Bucket: 'bkt', Key: 'x' })));
});
