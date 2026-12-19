import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { createAwsChunkedDecoder, createSha256Verifier, decodeBody } from '../src/s3/chunked.js';

const decode = (input, pieceSize = input.length) => {
  const pieces = [];
  for (let i = 0; i < input.length; i += pieceSize) pieces.push(input.subarray(i, i + pieceSize));
  return buffer(Readable.from(pieces).pipe(createAwsChunkedDecoder()));
};

test('signed chunk framing is removed', async () => {
  const input = Buffer.from('5;chunk-signature=ab\r\nhello\r\n0;chunk-signature=cd\r\n\r\n');
  assert.equal((await decode(input)).toString(), 'hello');
});

test('trailer framing is removed', async () => {
  const input = Buffer.from('5\r\nhello\r\n6\r\n world\r\n0\r\nx-amz-checksum-crc32:AAAA\r\n\r\n');
  assert.equal((await decode(input)).toString(), 'hello world');
});

test('byte-at-a-time input decodes the same', async () => {
  const input = Buffer.from('5\r\nhello\r\n6\r\n world\r\n0\r\nx-amz-checksum-crc32:AAAA\r\n\r\n');
  assert.equal((await decode(input, 1)).toString(), 'hello world');
});

test('binary payload with CRLF bytes inside survives', async () => {
  const data = Buffer.from([13, 10, 0, 255, 13, 10, 48, 13, 10]);
  const input = Buffer.concat([Buffer.from(`${data.length.toString(16)}\r\n`), data, Buffer.from('\r\n0\r\n\r\n')]);
  assert.ok((await decode(input, 2)).equals(data));
});

test('truncated framing is an error', async () => {
  await assert.rejects(decode(Buffer.from('a\r\nhello')));
});

test('sha256 verifier rejects a mismatch', async () => {
  const s = Readable.from([Buffer.from('data')]).pipe(createSha256Verifier('0'.repeat(64)));
  await assert.rejects(buffer(s), (e) => e.code === 'BadDigest');
});

test('sha256 verifier passes a match', async () => {
  const hash = createHash('sha256').update('data').digest('hex');
  const s = Readable.from([Buffer.from('data')]).pipe(createSha256Verifier(hash));
  assert.equal((await buffer(s)).toString(), 'data');
});

test('decodeBody picks the right decoding', async () => {
  const framed = Readable.from([Buffer.from('2\r\nhi\r\n0\r\n\r\n')]);
  assert.equal((await buffer(decodeBody(framed, 'STREAMING-UNSIGNED-PAYLOAD-TRAILER'))).toString(), 'hi');
  const plain = Readable.from([Buffer.from('raw')]);
  assert.equal((await buffer(decodeBody(plain, 'UNSIGNED-PAYLOAD'))).toString(), 'raw');
  const bad = Readable.from([Buffer.from('raw')]);
  await assert.rejects(buffer(decodeBody(bad, 'f'.repeat(64))));
});
