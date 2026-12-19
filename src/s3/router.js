// S3 REST API (path-style) on top of Storage.
import { randomBytes } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { readLimited } from '../body.js';
import { Errors, S3Error } from '../errors.js';
import { verifySigV4, parseQuery } from './sigv4.js';
import { decodeBody } from './chunked.js';
import { doc, errorDoc, parseXml } from './xml.js';

const UNSUPPORTED = new Set([
  'acl', 'tagging', 'policy', 'lifecycle', 'cors', 'website', 'logging', 'notification', 'replication',
  'encryption', 'object-lock', 'legal-hold', 'retention', 'torrent', 'restore', 'select', 'accelerate',
  'analytics', 'inventory', 'metrics', 'ownershipControls', 'publicAccessBlock', 'requestPayment',
  'intelligent-tiering', 'attributes', 'versions', 'policyStatus', 'website',
]);
const MAX_XML_BODY = 4 * 1024 * 1024;

export async function handleS3(req, res, { storage, config, log = console }) {
  const requestId = randomBytes(8).toString('hex').toUpperCase();
  res.setHeader('x-amz-request-id', requestId);
  res.setHeader('Server', 'Relay Box');
  const rawPath = req.url.split('?')[0];
  try {
    const { payloadHash } = verifySigV4(req, {
      accessKey: config.s3AccessKey, secretKey: config.s3SecretKey, presignedNotBefore: storage.presignedNotBefore(),
    });
    const ctx = parseTarget(req, payloadHash);
    await route(ctx, req, res, storage);
  } catch (err) {
    const e = err instanceof S3Error ? err : null;
    if (!e) log.error?.(`S3 ${req.method} ${rawPath} failed:`, err);
    if (res.headersSent) {
      res.destroy(err);
      return;
    }
    const status = e ? e.status : 500;
    const code = e ? e.code : 'InternalError';
    const message = e ? e.message : 'We encountered an internal error. Please try again.';
    if (req.method === 'HEAD') {
      res.writeHead(status, { 'x-amz-error-code': code }).end();
    } else {
      const body = errorDoc(code, message, rawPath, requestId);
      res.writeHead(status, { 'Content-Type': 'application/xml', 'Content-Length': Buffer.byteLength(body) }).end(body);
    }
    // Don't keep reading a large upload we've already rejected.
    if (!req.complete) req.resume();
  }
}

function decode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    throw Errors.InvalidArgument('Malformed URL encoding in path.');
  }
}

function parseTarget(req, payloadHash) {
  const rawPath = req.url.split('?')[0];
  const rest = rawPath.slice(1);
  const slash = rest.indexOf('/');
  const bucket = decode(slash < 0 ? rest : rest.slice(0, slash));
  const key = slash < 0 ? '' : decode(rest.slice(slash + 1));
  const query = Object.fromEntries(parseQuery(req.url));
  return { bucket, key, query, payloadHash, method: req.method };
}

async function route(ctx, req, res, storage) {
  const { bucket, key, query, method } = ctx;
  for (const name of Object.keys(query)) {
    if (UNSUPPORTED.has(name)) throw Errors.NotImplemented(`The "${name}" feature is not supported by Relay Box.`);
  }

  if (!bucket) {
    if (method === 'GET') return listBuckets(res, storage);
    throw Errors.MethodNotAllowed();
  }

  if (!key) {
    switch (method) {
      case 'PUT': return createBucket(res, storage, bucket);
      case 'DELETE': storage.deleteBucket(bucket); return empty(res, 204);
      case 'HEAD': storage.headBucket(bucket); return empty(res, 200);
      case 'POST':
        if ('delete' in query) return deleteObjects(ctx, req, res, storage);
        throw Errors.NotImplemented();
      case 'GET':
        if ('location' in query) { storage.headBucket(bucket); return xml(res, 200, doc('LocationConstraint', {})); }
        if ('versioning' in query) { storage.headBucket(bucket); return xml(res, 200, doc('VersioningConfiguration', {})); }
        if ('uploads' in query) return listUploads(ctx, res, storage);
        return query['list-type'] === '2' ? listV2(ctx, res, storage) : listV1(ctx, res, storage);
      default: throw Errors.MethodNotAllowed();
    }
  }

  switch (method) {
    case 'PUT':
      if ('uploadId' in query || 'partNumber' in query) {
        if (req.headers['x-amz-copy-source']) throw Errors.NotImplemented('UploadPartCopy is not supported.');
        return uploadPart(ctx, req, res, storage);
      }
      if (req.headers['x-amz-copy-source']) return copyObject(ctx, req, res, storage);
      return putObject(ctx, req, res, storage);
    case 'GET':
      if ('uploadId' in query) return listParts(ctx, res, storage);
      return getObject(ctx, req, res, storage, false);
    case 'HEAD':
      return getObject(ctx, req, res, storage, true);
    case 'DELETE':
      if ('uploadId' in query) {
        checkUpload(storage, query.uploadId, bucket, key);
        await storage.abortMultipartUpload(query.uploadId);
        return empty(res, 204);
      }
      await storage.deleteObject(bucket, key);
      return empty(res, 204);
    case 'POST':
      if ('uploads' in query) return createUpload(ctx, req, res, storage);
      if ('uploadId' in query) return completeUpload(ctx, req, res, storage);
      throw Errors.NotImplemented();
    default:
      throw Errors.MethodNotAllowed();
  }
}

// ---------- helpers ----------

function xml(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/xml', 'Content-Length': Buffer.byteLength(body), ...headers });
  res.end(body);
}

function empty(res, status, headers = {}) {
  res.writeHead(status, { 'Content-Length': 0, ...headers });
  res.end();
}

const quote = (etag) => `"${etag}"`;

function userMeta(headers) {
  const meta = {};
  for (const [k, v] of Object.entries(headers)) {
    if (k.startsWith('x-amz-meta-')) meta[k.slice(11)] = Array.isArray(v) ? v.join(',') : v;
  }
  return meta;
}

async function readXmlBody(ctx, req) {
  const body = await readLimited(decodeBody(req, ctx.payloadHash), MAX_XML_BODY, req.headers['x-amz-decoded-content-length'] ?? req.headers['content-length']);
  return parseXml(body.toString('utf8'));
}

function checkUpload(storage, uploadId, bucket, key) {
  const u = storage.getUpload(uploadId);
  if (u.bucket !== bucket || u.key !== key) throw Errors.NoSuchUpload();
  return u;
}

/** S3's url encoding for listing responses (encoding-type=url). */
const urlEnc = (on) => (s) => (on && typeof s === 'string' ? encodeURIComponent(s).replace(/%2F/g, '/') : s);

function maxKeysOf(query) {
  if (query['max-keys'] === undefined) return 1000;
  const n = Number(query['max-keys']);
  if (!Number.isInteger(n) || n < 0) throw Errors.InvalidArgument('max-keys must be a non-negative integer.');
  return Math.min(n, 1000);
}

/** Parse a Range header against a size. Returns null for absent or ignorable ranges. */
export function parseRange(header, size) {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  if (m[1] === '') {
    const n = Number(m[2]);
    if (n === 0 || size === 0) throw Errors.InvalidRange();
    return { start: Math.max(0, size - n), end: size };
  }
  const start = Number(m[1]);
  if (m[2] !== '' && Number(m[2]) < start) return null;
  if (start >= size) throw Errors.InvalidRange();
  const end = m[2] === '' ? size : Math.min(Number(m[2]) + 1, size);
  return { start, end };
}

// ---------- operations ----------

function listBuckets(res, storage) {
  const buckets = storage.listBuckets().map((b) => ({ Name: b.name, CreationDate: b.createdAt }));
  return xml(res, 200, doc('ListAllMyBucketsResult', {
    Owner: { ID: 'relaybox', DisplayName: 'relaybox' },
    Buckets: { Bucket: buckets },
  }));
}

function createBucket(res, storage, bucket) {
  storage.createBucket(bucket);
  return empty(res, 200, { Location: `/${bucket}` });
}

function listV2({ bucket, query }, res, storage) {
  const enc = urlEnc(query['encoding-type'] === 'url');
  const maxKeys = maxKeysOf(query);
  let after = query['start-after'] || '';
  if (query['continuation-token']) after = Buffer.from(query['continuation-token'], 'base64url').toString('utf8');
  const prefix = query.prefix || '';
  const delimiter = query.delimiter || '';
  const r = storage.listObjects(bucket, { prefix, delimiter, after, maxKeys });
  return xml(res, 200, doc('ListBucketResult', {
    Name: bucket,
    Prefix: enc(prefix),
    Delimiter: delimiter ? enc(delimiter) : undefined,
    MaxKeys: maxKeys,
    KeyCount: r.contents.length + r.commonPrefixes.length,
    IsTruncated: r.isTruncated,
    ContinuationToken: query['continuation-token'],
    NextContinuationToken: r.isTruncated && r.next ? Buffer.from(r.next).toString('base64url') : undefined,
    StartAfter: query['start-after'] ? enc(query['start-after']) : undefined,
    EncodingType: query['encoding-type'] === 'url' ? 'url' : undefined,
    Contents: r.contents.map((o) => contentsEntry(o, enc)),
    CommonPrefixes: r.commonPrefixes.map((p) => ({ Prefix: enc(p) })),
  }));
}

function listV1({ bucket, query }, res, storage) {
  const enc = urlEnc(query['encoding-type'] === 'url');
  const maxKeys = maxKeysOf(query);
  const prefix = query.prefix || '';
  const delimiter = query.delimiter || '';
  const marker = query.marker || '';
  const r = storage.listObjects(bucket, { prefix, delimiter, after: marker, maxKeys });
  return xml(res, 200, doc('ListBucketResult', {
    Name: bucket,
    Prefix: enc(prefix),
    Marker: enc(marker),
    NextMarker: r.isTruncated && r.next ? enc(r.next) : undefined,
    MaxKeys: maxKeys,
    Delimiter: delimiter ? enc(delimiter) : undefined,
    IsTruncated: r.isTruncated,
    EncodingType: query['encoding-type'] === 'url' ? 'url' : undefined,
    Contents: r.contents.map((o) => contentsEntry(o, enc)),
    CommonPrefixes: r.commonPrefixes.map((p) => ({ Prefix: enc(p) })),
  }));
}

function contentsEntry(o, enc) {
  return { Key: enc(o.key), LastModified: o.lastModified, ETag: quote(o.etag), Size: o.size, StorageClass: 'STANDARD' };
}

async function putObject(ctx, req, res, storage) {
  const { etag } = await storage.putObject(ctx.bucket, ctx.key, decodeBody(req, ctx.payloadHash), {
    contentType: req.headers['content-type'],
    meta: userMeta(req.headers),
  });
  return empty(res, 200, { ETag: quote(etag) });
}

async function copyObject(ctx, req, res, storage) {
  let source = String(req.headers['x-amz-copy-source']).split('?')[0];
  source = decode(source).replace(/^\//, '');
  const slash = source.indexOf('/');
  if (slash <= 0) throw Errors.InvalidArgument('x-amz-copy-source must be "bucket/key".');
  const replace = String(req.headers['x-amz-metadata-directive'] || '').toUpperCase() === 'REPLACE';
  const r = await storage.copyObject(source.slice(0, slash), source.slice(slash + 1), ctx.bucket, ctx.key, replace
    ? { meta: userMeta(req.headers), contentType: req.headers['content-type'] }
    : {});
  req.resume();
  return xml(res, 200, doc('CopyObjectResult', { LastModified: r.lastModified, ETag: quote(r.etag) }));
}

async function getObject(ctx, req, res, storage, headOnly) {
  const info = storage.headObject(ctx.bucket, ctx.key);
  const range = parseRange(req.headers.range, info.size);
  const headers = {
    'Content-Type': ctx.query['response-content-type'] || info.contentType,
    'Last-Modified': info.lastModified.toUTCString(),
    ETag: quote(info.etag),
    'Accept-Ranges': 'bytes',
    // S3 clients ignore these; browsers opening a presigned link must never run stored content
    // on the web UI's origin.
    'Content-Security-Policy': 'sandbox',
    'X-Content-Type-Options': 'nosniff',
  };
  if (ctx.query['response-content-disposition']) headers['Content-Disposition'] = ctx.query['response-content-disposition'];
  if (ctx.query['response-cache-control']) headers['Cache-Control'] = ctx.query['response-cache-control'];
  for (const [k, v] of Object.entries(info.meta)) headers[`x-amz-meta-${k}`] = v;

  const etagMatch = (h) => h && h.split(',').some((t) => t.trim().replace(/^W\//, '').replace(/"/g, '') === info.etag || t.trim() === '*');
  if (req.headers['if-none-match'] && etagMatch(req.headers['if-none-match'])) return empty(res, 304, { ETag: headers.ETag });
  if (req.headers['if-match'] && !etagMatch(req.headers['if-match'])) {
    throw new S3Error('PreconditionFailed', 412, 'At least one of the preconditions you specified did not hold.');
  }

  if (headOnly) {
    res.writeHead(200, { ...headers, 'Content-Length': info.size });
    return res.end();
  }
  const { stream, start, end } = await storage.getObject(ctx.bucket, ctx.key, range || undefined);
  if (range) {
    headers['Content-Range'] = `bytes ${start}-${end - 1}/${info.size}`;
    res.writeHead(206, { ...headers, 'Content-Length': end - start });
  } else {
    res.writeHead(200, { ...headers, 'Content-Length': info.size });
  }
  await pipeline(stream, res);
}

async function deleteObjects(ctx, req, res, storage) {
  const parsed = await readXmlBody(ctx, req);
  const del = parsed.Delete;
  if (!del) throw Errors.MalformedXML();
  const quiet = String(del.Quiet).trim() === 'true';
  const objects = del.Object || [];
  if (objects.length > 1000) throw Errors.MalformedXML('At most 1000 keys can be deleted at once.');
  const deleted = [];
  const errors = [];
  for (const o of objects) {
    const key = String(o.Key ?? '');
    try {
      await storage.deleteObject(ctx.bucket, key);
      if (!quiet) deleted.push({ Key: key });
    } catch (err) {
      errors.push({ Key: key, Code: err.code || 'InternalError', Message: err.message });
    }
  }
  return xml(res, 200, doc('DeleteResult', { Deleted: deleted, Error: errors }));
}

function listUploads({ bucket }, res, storage) {
  const uploads = storage.listUploads(bucket).map((u) => ({
    Key: u.key, UploadId: u.uploadId, Initiated: u.initiated, StorageClass: 'STANDARD',
  }));
  return xml(res, 200, doc('ListMultipartUploadsResult', {
    Bucket: bucket, KeyMarker: '', UploadIdMarker: '', MaxUploads: 1000, IsTruncated: false, Upload: uploads,
  }));
}

function createUpload(ctx, req, res, storage) {
  const uploadId = storage.createMultipartUpload(ctx.bucket, ctx.key, {
    contentType: req.headers['content-type'],
    meta: userMeta(req.headers),
  });
  req.resume();
  return xml(res, 200, doc('InitiateMultipartUploadResult', { Bucket: ctx.bucket, Key: ctx.key, UploadId: uploadId }));
}

async function uploadPart(ctx, req, res, storage) {
  const { uploadId } = ctx.query;
  const partNumber = Number(ctx.query.partNumber);
  checkUpload(storage, uploadId, ctx.bucket, ctx.key);
  const { etag } = await storage.uploadPart(uploadId, partNumber, decodeBody(req, ctx.payloadHash));
  return empty(res, 200, { ETag: quote(etag) });
}

function listParts(ctx, res, storage) {
  const { uploadId } = ctx.query;
  checkUpload(storage, uploadId, ctx.bucket, ctx.key);
  const marker = Number(ctx.query['part-number-marker'] || 0);
  const maxParts = Math.min(Number(ctx.query['max-parts'] || 1000), 1000);
  const all = storage.listParts(uploadId).filter((p) => p.partNumber > marker);
  const parts = all.slice(0, maxParts);
  const truncated = all.length > parts.length;
  return xml(res, 200, doc('ListPartsResult', {
    Bucket: ctx.bucket,
    Key: ctx.key,
    UploadId: uploadId,
    PartNumberMarker: marker,
    NextPartNumberMarker: truncated ? parts.at(-1).partNumber : undefined,
    MaxParts: maxParts,
    IsTruncated: truncated,
    StorageClass: 'STANDARD',
    Part: parts.map((p) => ({ PartNumber: p.partNumber, LastModified: p.lastModified, ETag: quote(p.etag), Size: p.size })),
  }));
}

async function completeUpload(ctx, req, res, storage) {
  const { uploadId } = ctx.query;
  checkUpload(storage, uploadId, ctx.bucket, ctx.key);
  const parsed = await readXmlBody(ctx, req);
  const parts = parsed.CompleteMultipartUpload?.Part;
  if (!parts) throw Errors.MalformedXML();
  const list = parts.map((p) => ({ partNumber: Number(String(p.PartNumber).trim()), etag: String(p.ETag ?? '').trim() }));
  const r = await storage.completeMultipartUpload(uploadId, list);
  return xml(res, 200, doc('CompleteMultipartUploadResult', {
    Location: `/${ctx.bucket}/${ctx.key}`, Bucket: ctx.bucket, Key: ctx.key, ETag: quote(r.etag),
  }));
}
