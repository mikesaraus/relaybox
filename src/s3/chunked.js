// Request body decoding: aws-chunked framing (used by AWS SDKs for streaming uploads with
// checksum trailers or per-chunk signatures) and x-amz-content-sha256 verification.
// Per-chunk signatures are stripped, not verified; the request's seed signature is verified.
import { createHash } from 'node:crypto';
import { PassThrough, Transform, pipeline } from 'node:stream';
import { Errors } from '../errors.js';

const CRLF = Buffer.from('\r\n');
const MAX_LINE = 8192;

export function createAwsChunkedDecoder() {
  let buf = Buffer.alloc(0);
  let state = 'size';
  let remaining = 0;

  const readLine = () => {
    const i = buf.indexOf(CRLF);
    if (i < 0) {
      if (buf.length > MAX_LINE) throw Errors.InvalidArgument('Malformed aws-chunked body.');
      return null;
    }
    const line = buf.subarray(0, i).toString('latin1');
    buf = buf.subarray(i + 2);
    return line;
  };

  return new Transform({
    transform(chunk, _enc, cb) {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      try {
        for (;;) {
          if (state === 'size') {
            const line = readLine();
            if (line === null) break;
            const n = parseInt(line.split(';')[0].trim(), 16);
            if (!Number.isFinite(n) || n < 0) throw Errors.InvalidArgument('Malformed aws-chunked chunk size.');
            if (n === 0) state = 'trailer';
            else { remaining = n; state = 'data'; }
          } else if (state === 'data') {
            if (!buf.length) break;
            const take = Math.min(remaining, buf.length);
            this.push(buf.subarray(0, take));
            buf = buf.subarray(take);
            remaining -= take;
            if (remaining === 0) state = 'crlf';
          } else if (state === 'crlf') {
            if (buf.length < 2) break;
            if (buf[0] !== 13 || buf[1] !== 10) throw Errors.InvalidArgument('Malformed aws-chunked framing.');
            buf = buf.subarray(2);
            state = 'size';
          } else if (state === 'trailer') {
            const line = readLine();
            if (line === null) break;
            if (line === '') state = 'done';
          } else {
            buf = Buffer.alloc(0);
            break;
          }
        }
        cb();
      } catch (err) {
        cb(err);
      }
    },
    flush(cb) {
      // Some clients omit the final empty line after the trailers.
      if (state === 'done' || (state === 'trailer' && buf.length === 0)) cb();
      else cb(Errors.InvalidArgument('Incomplete aws-chunked body.'));
    },
  });
}

export function createSha256Verifier(expectedHex) {
  const hash = createHash('sha256');
  return new Transform({
    transform(chunk, _enc, cb) {
      hash.update(chunk);
      cb(null, chunk);
    },
    flush(cb) {
      cb(hash.digest('hex') === expectedHex.toLowerCase() ? null : Errors.BadDigest());
    },
  });
}

/** Return the request body as the client meant it, decoded and verified. Errors (including client aborts) surface on the returned stream. */
export function decodeBody(req, payloadHash) {
  const stages = [req];
  if (String(payloadHash).startsWith('STREAMING-')) stages.push(createAwsChunkedDecoder());
  else if (/^[0-9a-fA-F]{64}$/.test(payloadHash)) stages.push(createSha256Verifier(payloadHash));
  else stages.push(new PassThrough());
  return pipeline(...stages, () => {});
}
