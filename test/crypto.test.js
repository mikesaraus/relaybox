import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import {
  BLOCK, TAG, newSalt, deriveKey, encryptedSize, createEncryptStream, decryptRange,
} from '../src/crypto.js';

const master = randomBytes(32);

async function encrypt(key, plain) {
  // Feed in odd-sized pieces so block assembly is exercised.
  const pieces = [];
  for (let i = 0; i < plain.length; i += 7777) pieces.push(plain.subarray(i, i + 7777));
  return buffer(Readable.from(pieces).pipe(createEncryptStream(key)));
}

function fetcherFor(cipher) {
  return async function* (start, end) {
    // Return in uneven slices, like a network download would.
    for (let i = start; i < end; i += 50000) yield cipher.subarray(i, Math.min(end, i + 50000));
  };
}

async function decrypt(key, plainSize, cipher, start, end) {
  const out = [];
  for await (const b of decryptRange(key, plainSize, fetcherFor(cipher), start, end)) out.push(b);
  return Buffer.concat(out);
}

for (const n of [0, 1, BLOCK - 1, BLOCK, BLOCK + 1, 3 * BLOCK + 5]) {
  test(`round trip of ${n} bytes`, async () => {
    const key = deriveKey(master, newSalt());
    const plain = randomBytes(n);
    const cipher = await encrypt(key, plain);
    assert.equal(cipher.length, encryptedSize(n));
    assert.ok(!cipher.subarray(0, Math.min(n, 64)).equals(plain.subarray(0, 64)) || n === 0);
    const back = await decrypt(key, n, cipher, 0, n);
    assert.ok(back.equals(plain));
  });
}

test('empty input still produces one authenticated block', async () => {
  const key = deriveKey(master, newSalt());
  const cipher = await encrypt(key, Buffer.alloc(0));
  assert.equal(cipher.length, TAG);
});

test('arbitrary ranges decrypt to the matching slice', async () => {
  const key = deriveKey(master, newSalt());
  const n = 3 * BLOCK + 5;
  const plain = randomBytes(n);
  const cipher = await encrypt(key, plain);
  const ranges = [[BLOCK - 3, BLOCK + 3], [3 * BLOCK, 3 * BLOCK + 5], [0, 1], [n - 1, n]];
  for (let i = 0; i < 50; i++) {
    const a = Math.floor(Math.random() * n);
    const b = a + 1 + Math.floor(Math.random() * (n - a));
    ranges.push([a, b]);
  }
  for (const [a, b] of ranges) {
    const got = await decrypt(key, n, cipher, a, b);
    assert.ok(got.equals(plain.subarray(a, b)), `range ${a}-${b}`);
  }
});

test('a flipped ciphertext byte is rejected', async () => {
  const key = deriveKey(master, newSalt());
  const plain = randomBytes(BLOCK + 100);
  const cipher = await encrypt(key, plain);
  cipher[10] ^= 0xff;
  await assert.rejects(decrypt(key, plain.length, cipher, 0, plain.length));
});

test('dropping the final block is rejected', async () => {
  const key = deriveKey(master, newSalt());
  const plain = randomBytes(2 * BLOCK + 100);
  const cipher = await encrypt(key, plain);
  const truncated = cipher.subarray(0, 2 * (BLOCK + TAG));
  await assert.rejects(decrypt(key, 2 * BLOCK, truncated, 0, 2 * BLOCK));
});

test('different salts derive different keys', () => {
  assert.ok(!deriveKey(master, newSalt()).equals(deriveKey(master, newSalt())));
  assert.equal(newSalt().length, 16);
});
