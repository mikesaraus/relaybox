// AWS Signature Version 4 verification for incoming S3 requests (header and presigned-URL forms).
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { Errors } from '../errors.js';

const ALGO = 'AWS4-HMAC-SHA256';
const MAX_SKEW_MS = 15 * 60 * 1000;
const MAX_EXPIRES = 7 * 24 * 3600;

export function isS3Request(req) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith(`${ALGO} `) || auth.startsWith('AWS ')) return true;
  const q = (req.url || '').split('?')[1] || '';
  return /(^|&)X-Amz-Algorithm=/.test(q) || /(^|&)AWSAccessKeyId=/.test(q);
}

const rfc3986 = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const sha256hex = (s) => createHash('sha256').update(s).digest('hex');
const hmac = (key, s) => createHmac('sha256', key).update(s).digest();

function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    throw Errors.InvalidArgument('Malformed URL encoding.');
  }
}

/** Parse the raw query string into [name, value] pairs, decoded. */
export function parseQuery(url) {
  const i = url.indexOf('?');
  if (i < 0) return [];
  return url.slice(i + 1).split('&').filter(Boolean).map((part) => {
    const eq = part.indexOf('=');
    return eq < 0 ? [safeDecode(part), ''] : [safeDecode(part.slice(0, eq)), safeDecode(part.slice(eq + 1))];
  });
}

function canonicalQuery(pairs) {
  return pairs
    .map(([k, v]) => [rfc3986(k), rfc3986(v)])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
}

function parseAmzDate(s) {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(s || '');
  if (!m) throw Errors.AccessDenied('Missing or malformed X-Amz-Date.');
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]));
}

function parseCredential(cred) {
  const parts = (cred || '').split('/');
  if (parts.length !== 5 || parts[4] !== 'aws4_request') throw Errors.AccessDenied('Malformed credential scope.');
  const [accessKey, date, region, service] = parts;
  if (service !== 's3') throw Errors.AccessDenied('Credential scope service must be "s3".');
  return { accessKey, date, region, service, scope: parts.slice(1).join('/') };
}

/**
 * Verify a request's SigV4 signature. Throws S3Error on failure.
 * @returns {{payloadHash: string, accessKey: string, scope: string, signingKey: Buffer, signature: string, amzDate: string}}
 */
export function verifySigV4(req, { accessKey, secretKey, now = new Date(), presignedNotBefore = null }) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('AWS ') || /(^|[?&])AWSAccessKeyId=/.test(req.url)) {
    throw Errors.AccessDenied('Signature Version 2 is not supported. Configure your client to use SigV4.');
  }
  const query = parseQuery(req.url);
  const path = req.url.split('?')[0] || '/';
  let credential, signedHeaders, signature, amzDate, payloadHash, signedAt;
  const presigned = !auth;

  if (!presigned) {
    if (!auth.startsWith(`${ALGO} `)) throw Errors.AccessDenied('Unsupported authorization type.');
    const fields = {};
    for (const part of auth.slice(ALGO.length + 1).split(',')) {
      const eq = part.indexOf('=');
      if (eq > 0) fields[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
    }
    credential = fields.Credential;
    signedHeaders = fields.SignedHeaders;
    signature = fields.Signature;
    amzDate = req.headers['x-amz-date'];
    if (!amzDate && req.headers.date) amzDate = toAmzDate(new Date(req.headers.date));
    payloadHash = req.headers['x-amz-content-sha256'] || 'UNSIGNED-PAYLOAD';
    const date = parseAmzDate(amzDate);
    if (Math.abs(now - date) > MAX_SKEW_MS) throw Errors.RequestTimeTooSkewed();
  } else {
    const q = Object.fromEntries(query);
    if (q['X-Amz-Algorithm'] !== ALGO) throw Errors.AccessDenied('Unsupported signing algorithm.');
    credential = q['X-Amz-Credential'];
    signedHeaders = q['X-Amz-SignedHeaders'];
    signature = q['X-Amz-Signature'];
    amzDate = q['X-Amz-Date'];
    payloadHash = q['X-Amz-Content-Sha256'] || 'UNSIGNED-PAYLOAD';
    const expires = Number(q['X-Amz-Expires']);
    if (!Number.isInteger(expires) || expires < 1 || expires > MAX_EXPIRES) throw Errors.AccessDenied('X-Amz-Expires is invalid.');
    const date = parseAmzDate(amzDate);
    signedAt = date.getTime();
    if (now < date.getTime() - MAX_SKEW_MS) throw Errors.AccessDenied('Request is not valid yet.');
    if (now > date.getTime() + expires * 1000) throw Errors.AccessDenied('Request has expired.');
  }

  if (!credential || !signedHeaders || !signature) throw Errors.AccessDenied('Incomplete authorization.');
  const cred = parseCredential(credential);
  if (cred.accessKey !== accessKey) throw Errors.AccessDenied('The access key is not recognised.');
  if (cred.date !== amzDate.slice(0, 8)) throw Errors.SignatureDoesNotMatch('Credential date does not match X-Amz-Date.');

  const names = signedHeaders.split(';');
  if (!names.includes('host')) throw Errors.AccessDenied('The host header must be signed.');
  const canonicalHeaders = names.map((n) => {
    const v = req.headers[n];
    const value = Array.isArray(v) ? v.join(',') : (v ?? '');
    return `${n}:${String(value).trim().replace(/\s+/g, ' ')}\n`;
  }).join('');

  const canonicalRequest = [
    req.method,
    path,
    canonicalQuery(presigned ? query.filter(([k]) => k !== 'X-Amz-Signature') : query),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const stringToSign = [ALGO, amzDate, cred.scope, sha256hex(canonicalRequest)].join('\n');
  const signingKey = ['s3', 'aws4_request'].reduce(
    (k, s) => hmac(k, s),
    hmac(hmac(`AWS4${secretKey}`, cred.date), cred.region),
  );
  const expected = createHmac('sha256', signingKey).update(stringToSign).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature));
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw Errors.SignatureDoesNotMatch();
  // Checked after the signature, so only a holder of a genuine link learns that it was cancelled.
  if (presigned && presignedNotBefore && signedAt < presignedNotBefore) {
    throw Errors.AccessDenied('This link was cancelled. Ask for a new one.');
  }

  return { payloadHash, accessKey, scope: cred.scope, signingKey, signature, amzDate };
}

function toAmzDate(d) {
  return d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}
