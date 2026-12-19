// Produce requests signed by the AWS SDK's own SigV4 implementation, as fake IncomingMessages.
import { createHash, createHmac } from 'node:crypto';
import { SignatureV4 } from '@smithy/signature-v4';

class Sha256 {
  constructor(secret) { this.h = secret ? createHmac('sha256', secret) : createHash('sha256'); }
  update(d) { this.h.update(d); }
  async digest() { return this.h.digest(); }
}

export const CREDS = { accessKeyId: 'AKIDTEST', secretAccessKey: 'test-secret' };

const signer = (creds = CREDS) => new SignatureV4({
  credentials: creds, region: 'us-east-1', service: 's3', sha256: Sha256, uriEscapePath: false,
});

const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());

function toUrl(path, query) {
  const qs = Object.entries(query || {}).map(([k, v]) => (v === '' ? enc(k) : `${enc(k)}=${enc(v)}`)).join('&');
  return qs ? `${path}?${qs}` : path;
}

/** path must already be URI-encoded (as an S3 client sends it). */
export async function signedRequest({ method = 'GET', path = '/', query, headers = {}, payloadHash = 'UNSIGNED-PAYLOAD', creds, signingDate } = {}) {
  const req = {
    method, protocol: 'http:', hostname: 'localhost', port: 8080, path, query: query || {},
    headers: { host: 'localhost:8080', 'x-amz-content-sha256': payloadHash, ...headers },
  };
  const signed = await signer(creds).sign(req, { signingDate });
  const h = {};
  for (const [k, v] of Object.entries(signed.headers)) h[k.toLowerCase()] = v;
  return { method, url: toUrl(path, query), headers: h };
}

export async function presignedRequest({ method = 'GET', path = '/', expiresIn = 60, signingDate, creds } = {}) {
  const req = {
    method, protocol: 'http:', hostname: 'localhost', port: 8080, path, query: {},
    // Same as @aws-sdk/s3-request-presigner: the payload is declared unsigned.
    headers: { host: 'localhost:8080', 'x-amz-content-sha256': 'UNSIGNED-PAYLOAD' },
  };
  const signed = await signer(creds).presign(req, { expiresIn, signingDate });
  return { method, url: toUrl(path, signed.query), headers: { host: 'localhost:8080' } };
}
